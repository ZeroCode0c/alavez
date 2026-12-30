/**
 * mpv's JSON IPC, over the socket it opens with `--input-ipc-server`.
 *
 * One JSON object per line in each direction, replies matched by `request_id`, events and
 * `observe_property` changes dispatched to listeners. Nothing is demanded of mpv beyond this:
 * no script, no patch, no protocol of its own.
 *
 * The quirks this knows about, which cost the fork real debugging: a reply is told from an
 * event by having `request_id` **and** `error` and no `event`; a property change arrives as an
 * `event` with the observe id, not the name; and a socket that closes has to reject every
 * request still waiting, or a caller hangs for ever on a player that is already gone.
 */
import net from 'node:net';
import type { Duplex } from 'node:stream';

export interface MpvEvent {
    event: string;
    [key: string]: unknown;
}

export class MpvError extends Error {
    readonly command: unknown[];
    readonly mpvError: string;
    constructor(command: unknown[], mpvError: string) {
        super(`mpv command ${JSON.stringify(command[0])} failed: ${mpvError}`);
        this.name = 'MpvError';
        this.command = command;
        this.mpvError = mpvError;
    }
}

interface Pending {
    resolve(value: unknown): void;
    reject(error: Error): void;
    command: unknown[];
    timer: NodeJS.Timeout;
}

export class MpvIpc {
    private nextRequestId = 1;
    private nextObserveId = 1;
    private buffer = '';
    private readonly pending = new Map<number, Pending>();
    private readonly observers = new Map<number, (value: unknown) => void>();
    private readonly eventListeners = new Map<string, Set<(event: MpvEvent) => void>>();
    private readonly closeListeners = new Set<() => void>();
    private closedValue = false;

    private readonly socket: Duplex;
    private readonly requestTimeoutMs: number;

    constructor(socket: Duplex, requestTimeoutMs = 10_000) {
        this.socket = socket;
        this.requestTimeoutMs = requestTimeoutMs;
        socket.setEncoding?.('utf8');
        socket.on('data', (chunk: string | Buffer) => this.onData(chunk.toString()));
        socket.on('close', () => this.onClosed());
        socket.on('end', () => this.onClosed());
        socket.on('error', () => this.onClosed());
    }

    /** Connects to the socket, retrying: mpv creates it a moment after it starts. */
    static async connect(
        socketPath: string,
        options: { timeoutMs?: number; requestTimeoutMs?: number; isAlive?(): boolean } = {},
    ): Promise<MpvIpc> {
        const deadline = Date.now() + (options.timeoutMs ?? 10_000);
        let lastError: unknown;
        while (Date.now() < deadline) {
            if (options.isAlive && !options.isAlive()) break;
            try {
                const socket = await new Promise<net.Socket>((resolve, reject) => {
                    const s = net.createConnection(socketPath);
                    s.once('connect', () => {
                        s.removeAllListeners('error');
                        resolve(s);
                    });
                    s.once('error', reject);
                });
                return new MpvIpc(socket, options.requestTimeoutMs);
            } catch (err) {
                lastError = err;
                await new Promise(resolve => setTimeout(resolve, 50));
            }
        }
        const why = (lastError as Error | undefined)?.message ?? 'mpv exited';
        throw new Error(`could not reach mpv on ${socketPath}: ${why}`);
    }

    get closed(): boolean {
        return this.closedValue;
    }

    command(...command: unknown[]): Promise<unknown> {
        if (this.closedValue) return Promise.reject(new Error('mpv is not there any more'));
        const id = this.nextRequestId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`mpv command ${JSON.stringify(command[0])} timed out`));
            }, this.requestTimeoutMs);
            this.pending.set(id, { resolve, reject, command, timer });
            this.socket.write(`${JSON.stringify({ command, request_id: id })}\n`);
        });
    }

    getProperty<T = unknown>(name: string): Promise<T> {
        return this.command('get_property', name) as Promise<T>;
    }

    setProperty(name: string, value: unknown): Promise<unknown> {
        return this.command('set_property', name, value);
    }

    /** Observes a property. mpv sends the current value first, then every change. */
    async observe(name: string, onValue: (value: unknown) => void): Promise<() => void> {
        const id = this.nextObserveId++;
        this.observers.set(id, onValue);
        try {
            await this.command('observe_property', id, name);
        } catch (err) {
            this.observers.delete(id);
            throw err;
        }
        return () => {
            this.observers.delete(id);
            if (!this.closedValue) this.command('unobserve_property', id).catch(() => undefined);
        };
    }

    on(event: string, listener: (event: MpvEvent) => void): () => void {
        let set = this.eventListeners.get(event);
        if (!set) this.eventListeners.set(event, (set = new Set()));
        set.add(listener);
        return () => {
            set.delete(listener);
        };
    }

    /** The next `event` for which `filter` holds. Rejects when it times out or mpv goes away. */
    waitFor(
        event: string,
        timeoutMs: number,
        filter: (event: MpvEvent) => boolean = () => true,
    ): Promise<MpvEvent> {
        return new Promise((resolve, reject) => {
            const done = (settle: () => void): void => {
                clearTimeout(timer);
                off();
                offClose();
                settle();
            };
            const off = this.on(event, e => {
                if (filter(e)) done(() => resolve(e));
            });
            const offClose = this.onClose(() => done(() => reject(new Error('mpv is not there any more'))));
            const timer = setTimeout(
                () => done(() => reject(new Error(`timed out waiting for mpv's ${event}`))),
                timeoutMs,
            );
        });
    }

    onClose(listener: () => void): () => void {
        this.closeListeners.add(listener);
        return () => {
            this.closeListeners.delete(listener);
        };
    }

    close(): void {
        this.socket.end();
        this.socket.destroy();
        this.onClosed();
    }

    private onData(chunk: string): void {
        this.buffer += chunk;
        let newline: number;
        while ((newline = this.buffer.indexOf('\n')) >= 0) {
            const line = this.buffer.slice(0, newline).trim();
            this.buffer = this.buffer.slice(newline + 1);
            if (line) this.onLine(line);
        }
    }

    private onLine(line: string): void {
        let message: Record<string, unknown>;
        try {
            message = JSON.parse(line);
        } catch {
            return; // mpv has been known to write a stray line; it is not worth dying for.
        }
        if (typeof message.request_id === 'number' && 'error' in message && !('event' in message)) {
            const pending = this.pending.get(message.request_id);
            if (!pending) return;
            this.pending.delete(message.request_id);
            clearTimeout(pending.timer);
            if (message.error === 'success') pending.resolve(message.data);
            else pending.reject(new MpvError(pending.command, String(message.error)));
            return;
        }
        if (typeof message.event === 'string') {
            if (message.event === 'property-change' && typeof message.id === 'number') {
                this.observers.get(message.id)?.(message.data);
            }
            for (const listener of [...(this.eventListeners.get(message.event) ?? [])]) {
                listener(message as MpvEvent);
            }
        }
    }

    private onClosed(): void {
        if (this.closedValue) return;
        this.closedValue = true;
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(new Error('mpv is not there any more'));
        }
        this.pending.clear();
        for (const listener of [...this.closeListeners]) listener();
    }
}
