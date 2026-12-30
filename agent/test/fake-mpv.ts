/**
 * A fake mpv, speaking its JSON IPC over a pair of streams.
 *
 * Real mpv is driven in `test/mpv.test.ts` when it is installed; this is for everything that
 * needs a player to be *somewhere* without a window, a file and a few hundred milliseconds —
 * which is most of what the agent does. It answers the commands the agent sends, keeps the
 * handful of properties the player observes, and lets a test push events in.
 */
import { PassThrough, type Duplex } from 'node:stream';

export interface FakeMpv {
    /** The stream the client talks on. */
    client: Duplex;
    /** Every command the client has sent, in order. */
    readonly commands: unknown[][];
    /** Sets a property and tells whoever is observing it. */
    set(name: string, value: unknown): void;
    get(name: string): unknown;
    /** Pushes an mpv event. */
    emit(event: string, extra?: Record<string, unknown>): void;
    /** What `loadfile` was last called with. */
    readonly loaded: string | null;
    /** Behaves as mpv does when it cannot open a file. */
    failNextLoad(reason?: string): void;
    close(): void;
}

export function fakeMpv(initial: Record<string, unknown> = {}): FakeMpv {
    const toClient = new PassThrough();
    const fromClient = new PassThrough();
    const commands: unknown[][] = [];
    const observers = new Map<string, number[]>();
    const properties = new Map<string, unknown>(
        Object.entries({
            'time-pos': 0,
            pause: true,
            'paused-for-cache': false,
            seeking: false,
            'eof-reached': false,
            duration: 0,
            speed: 1,
            ...initial,
        }),
    );
    let loaded: string | null = null;
    let failLoad: string | null = null;
    let buffer = '';

    const write = (message: unknown): void => {
        toClient.write(`${JSON.stringify(message)}\n`);
    };

    const emit = (event: string, extra: Record<string, unknown> = {}): void => {
        write({ event, ...extra });
    };

    const set = (name: string, value: unknown): void => {
        properties.set(name, value);
        for (const id of observers.get(name) ?? []) {
            write({ event: 'property-change', id, name, data: value });
        }
    };

    fromClient.on('data', (chunk: Buffer) => {
        buffer += chunk.toString();
        let newline: number;
        while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (!line) continue;
            const message = JSON.parse(line) as { command: unknown[]; request_id: number };
            commands.push(message.command);
            const [verb, a, b] = message.command as [string, unknown, unknown];
            const reply = (data: unknown = null, error = 'success'): void =>
                write({ request_id: message.request_id, error, data });

            switch (verb) {
                case 'get_property':
                    if (properties.has(String(a))) reply(properties.get(String(a)));
                    else reply(null, 'property unavailable');
                    return;
                case 'set_property':
                    set(String(a), b);
                    reply();
                    return;
                case 'observe_property': {
                    const id = Number(a);
                    const name = String(b);
                    observers.set(name, [...(observers.get(name) ?? []), id]);
                    reply();
                    // mpv sends the current value straight away.
                    write({ event: 'property-change', id, name, data: properties.get(name) ?? null });
                    return;
                }
                case 'unobserve_property':
                    reply();
                    return;
                case 'loadfile': {
                    reply();
                    if (failLoad !== null) {
                        const why = failLoad;
                        failLoad = null;
                        setImmediate(() => emit('end-file', { reason: 'error', file_error: why }));
                        return;
                    }
                    loaded = String(a);
                    setImmediate(() => {
                        set('duration', properties.get('duration') || 7200);
                        emit('file-loaded');
                        emit('playback-restart');
                    });
                    return;
                }
                case 'seek': {
                    reply();
                    const target = Number(a);
                    setImmediate(() => {
                        emit('seek');
                        set('time-pos', target);
                        emit('playback-restart');
                    });
                    return;
                }
                case 'stop':
                    loaded = null;
                    reply();
                    return;
                default:
                    reply();
            }
        }
    });

    // A duplex whose reads come from the fake and whose writes go to it.
    const duplex = new (class extends PassThrough {
        override _write(
            chunk: Buffer,
            encoding: BufferEncoding,
            callback: (error?: Error | null) => void,
        ): void {
            fromClient.write(chunk, encoding, callback);
        }
    })();
    toClient.on('data', (chunk: Buffer) => duplex.push(chunk));

    return {
        client: duplex as unknown as Duplex,
        commands,
        set,
        get: name => properties.get(name),
        emit,
        get loaded() {
            return loaded;
        },
        failNextLoad(reason = 'loading failed') {
            failLoad = reason;
        },
        close() {
            duplex.end();
            toClient.end();
            fromClient.end();
        },
    };
}
