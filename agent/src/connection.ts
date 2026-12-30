/**
 * The connection to the coordinator: one WebSocket, reopened when it drops.
 *
 * Coming back is deliberately dull. There is no message log to replay and no sequence number:
 * the first frame is always `Hello`, which is idempotent, and the answer is the whole truth.
 * The member id goes back out with it, because a room that still holds it gives the same place
 * back — the name, the matched copies and the alignments included.
 */
import { decodeServerFrame, encode, ProtocolError, type ClientFrame, type ServerFrame } from './proto.ts';
import type { Logger } from './log.ts';

export interface ConnectionEvents {
    /** A frame arrived. */
    frame(frame: ServerFrame): void;
    /** The socket opened; the agent must send its `Hello` now. */
    open(): void;
    /** The socket closed and will be reopened. */
    closed(attempt: number, nextDelayMs: number): void;
}

export interface ConnectionOptions {
    url: string;
    logger: Logger;
    /** Injected in tests. */
    create?(url: string): WebSocketLike;
    retryBaseMs?: number;
    retryMaxMs?: number;
    /** How long one attempt may spend opening before it is given up on. */
    connectMs?: number;
}

/** The part of a WebSocket this uses, so a fake is one object and not a library. */
export interface WebSocketLike {
    send(data: string): void;
    close(code?: number, reason?: string): void;
    addEventListener(type: 'open' | 'close' | 'error', listener: () => void): void;
    addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
}

export class Connection {
    private socket: WebSocketLike | null = null;
    /**
     * The socket that has been created but has not opened yet.
     *
     * Held because `socket` is only set once the socket is open, which left a window of a few
     * milliseconds in which this object looked closed and was not: leaving in that window let
     * the socket open anyway, send its `Hello`, and rejoin the room that had just been left.
     * The same blindness also let a second `open()` create a second socket.
     */
    private pending: WebSocketLike | null = null;
    private attempt = 0;
    private retryTimer: NodeJS.Timeout | null = null;
    private stopped = false;
    private readonly handlers: Partial<ConnectionEvents> = {};
    private readonly options: Required<Pick<ConnectionOptions, 'retryBaseMs' | 'retryMaxMs' | 'connectMs'>> &
        ConnectionOptions;

    constructor(options: ConnectionOptions) {
        this.options = { retryBaseMs: 500, retryMaxMs: 15_000, connectMs: 20_000, ...options };
    }

    on<K extends keyof ConnectionEvents>(event: K, handler: ConnectionEvents[K]): void {
        this.handlers[event] = handler;
    }

    get isOpen(): boolean {
        return this.socket !== null;
    }

    open(): void {
        if (this.stopped || this.socket !== null || this.pending !== null) return;
        const create = this.options.create ?? ((url: string) => new WebSocket(url) as unknown as WebSocketLike);
        let socket: WebSocketLike;
        try {
            socket = create(this.options.url);
        } catch (err) {
            this.options.logger.warn('could not open the connection', err);
            this.scheduleRetry();
            return;
        }
        this.pending = socket;
        let opened = false;
        let settled = false;
        // An attempt that neither opens nor fails holds `pending` for ever, and `open()` above
        // returns early while anything is pending -- so one socket stuck in its handshake used
        // to stop this object retrying at all, for the life of the process. A name that stops
        // resolving or a route that has gone away while the machine slept does exactly that.
        const giveUp = setTimeout(() => {
            if (settled || opened) return;
            settled = true;
            this.options.logger.warn('the connection did not open in time');
            if (this.pending === socket) this.pending = null;
            try {
                socket.close(1000, 'too slow');
            } catch {
                // Closing one that never opened is allowed to fail; it is being abandoned either
                // way, and its late events are ignored because this attempt is settled.
            }
            if (!this.stopped) this.scheduleRetry();
        }, this.options.connectMs);
        giveUp.unref?.();
        socket.addEventListener('open', () => {
            if (settled) {
                // Opened after it was given up on: it is nobody's socket now.
                socket.close(1000, 'too slow');
                return;
            }
            clearTimeout(giveUp);
            opened = true;
            if (this.pending === socket) this.pending = null;
            // Left while this was still opening: the room is not to be rejoined, and nothing
            // here may announce itself. Hanging up is the whole of the answer.
            if (this.stopped) {
                socket.close(1000, 'leaving');
                return;
            }
            this.socket = socket;
            this.attempt = 0;
            this.handlers.open?.();
        });
        socket.addEventListener('message', (event: { data: unknown }) => {
            const text = typeof event.data === 'string' ? event.data : String(event.data);
            try {
                this.handlers.frame?.(decodeServerFrame(text));
            } catch (err) {
                // A frame this agent cannot read is the coordinator's business, not a reason to
                // drop the room: it is said out loud and the next frame is read as usual.
                if (err instanceof ProtocolError) this.options.logger.warn('unreadable frame', err.message);
                else this.options.logger.warn('frame', err);
            }
        });
        const onGone = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(giveUp);
            if (this.pending === socket) this.pending = null;
            if (this.socket !== socket && opened) return;
            // Only ever let go of this attempt's own socket: a late event from one that was
            // displaced must not null the live one and send this object retrying over the top
            // of a connection that is working.
            if (this.socket === socket) this.socket = null;
            if (this.stopped) return;
            this.scheduleRetry();
        };
        socket.addEventListener('close', onGone);
        socket.addEventListener('error', onGone);
    }

    send(frame: ClientFrame): void {
        const socket = this.socket;
        if (!socket) return; // Nothing is queued: the snapshot after Hello is the truth anyway.
        try {
            socket.send(encode(frame));
        } catch (err) {
            this.options.logger.warn('could not send', frame.Type, err);
        }
    }

    /** Says goodbye on purpose: off the list at once, with no grace. */
    leave(): void {
        this.send({ Type: 'Leave' });
        this.stop();
    }

    stop(): void {
        this.stopped = true;
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
        const socket = this.socket;
        const pending = this.pending;
        this.socket = null;
        this.pending = null;
        socket?.close(1000, 'leaving');
        // A socket still opening is closed too. It may refuse -- some implementations will not
        // close before they are open -- which is why `stopped` is checked again when it opens.
        if (pending !== socket) {
            try {
                pending?.close(1000, 'leaving');
            } catch {
                // Closing one that is not open yet is allowed to fail; the guard above covers it.
            }
        }
    }

    private scheduleRetry(): void {
        if (this.stopped || this.retryTimer) return;
        this.attempt++;
        const delay = Math.min(this.options.retryBaseMs * 2 ** (this.attempt - 1), this.options.retryMaxMs);
        this.handlers.closed?.(this.attempt, delay);
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.open();
        }, delay);
        this.retryTimer.unref?.();
    }
}
