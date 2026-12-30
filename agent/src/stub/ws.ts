/**
 * Just enough of RFC 6455 to be a WebSocket server.
 *
 * This exists so the stub coordinator is a file and not a dependency: the agent ships with no
 * runtime dependencies at all, and a test fixture is a poor reason to break that. It speaks
 * what Node's own `WebSocket` client and every browser speak — the handshake, text and binary
 * frames, continuation, ping, pong and close — and nothing else: no compression, no
 * extensions, no subprotocols.
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const OPCODE = {
    continuation: 0x0,
    text: 0x1,
    binary: 0x2,
    close: 0x8,
    ping: 0x9,
    pong: 0xa,
} as const;

/** The value of `Sec-WebSocket-Accept` for a client's key. */
export function acceptKey(key: string): string {
    return createHash('sha1').update(key + GUID).digest('base64');
}

/** Builds one unmasked frame, as a server must send them. */
export function frame(opcode: number, payload: Buffer): Buffer {
    const length = payload.length;
    let header: Buffer;
    if (length < 126) {
        header = Buffer.alloc(2);
        header[1] = length;
    } else if (length < 65536) {
        header = Buffer.alloc(4);
        header[1] = 126;
        header.writeUInt16BE(length, 2);
    } else {
        header = Buffer.alloc(10);
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(length), 2);
    }
    header[0] = 0x80 | opcode; // FIN, one fragment
    return Buffer.concat([header, payload]);
}

export interface ParsedFrame {
    fin: boolean;
    opcode: number;
    payload: Buffer;
    /** How many bytes of the buffer this frame took. */
    size: number;
}

/** Reads one frame, or null when there is not a whole one in the buffer yet. */
export function parseFrame(buffer: Buffer): ParsedFrame | null {
    if (buffer.length < 2) return null;
    const first = buffer[0] as number;
    const second = buffer[1] as number;
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let at = 2;
    if (length === 126) {
        if (buffer.length < at + 2) return null;
        length = buffer.readUInt16BE(at);
        at += 2;
    } else if (length === 127) {
        if (buffer.length < at + 8) return null;
        const big = buffer.readBigUInt64BE(at);
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('frame too large');
        length = Number(big);
        at += 8;
    }
    let mask: Buffer | null = null;
    if (masked) {
        if (buffer.length < at + 4) return null;
        mask = buffer.subarray(at, at + 4);
        at += 4;
    }
    if (buffer.length < at + length) return null;
    const payload = Buffer.from(buffer.subarray(at, at + length));
    if (mask) {
        for (let i = 0; i < payload.length; i++) {
            payload[i] = (payload[i] as number) ^ (mask[i % 4] as number);
        }
    }
    return { fin, opcode, payload, size: at + length };
}

export interface WsConnection {
    /** Sends a text frame. */
    send(text: string): void;
    /** Sends a close frame and ends the socket. */
    close(code?: number, reason?: string): void;
    readonly closed: boolean;
    onMessage(listener: (text: string) => void): void;
    onClose(listener: () => void): void;
    readonly remote: string;
}

/**
 * Completes the handshake on a socket an HTTP server handed over, and returns the connection.
 * Returns null when the request is not a WebSocket upgrade, having answered 400.
 */
export function accept(request: IncomingMessage, socket: Duplex): WsConnection | null {
    const key = request.headers['sec-websocket-key'];
    if (request.headers.upgrade?.toLowerCase() !== 'websocket' || typeof key !== 'string') {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return null;
    }
    socket.write(
        [
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Accept: ${acceptKey(key)}`,
            '',
            '',
        ].join('\r\n'),
    );
    (socket as Duplex & { setNoDelay?(on: boolean): void }).setNoDelay?.(true);

    const messageListeners: Array<(text: string) => void> = [];
    const closeListeners: Array<() => void> = [];
    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let fragments: Array<Buffer<ArrayBufferLike>> = [];
    let fragmentOpcode = 0;
    let closed = false;

    const finish = (): void => {
        if (closed) return;
        closed = true;
        for (const listener of [...closeListeners]) listener();
    };

    const deliver = (opcode: number, payload: Buffer): void => {
        if (opcode === OPCODE.text) {
            const text = payload.toString('utf8');
            for (const listener of [...messageListeners]) listener(text);
        }
        // A binary frame is not part of this protocol; the wire is JSON text.
    };

    socket.on('data', (chunk: Buffer) => {
        buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
        for (;;) {
            let parsed: ParsedFrame | null;
            try {
                parsed = parseFrame(buffer);
            } catch {
                socket.destroy();
                finish();
                return;
            }
            if (!parsed) return;
            buffer = Buffer.from(buffer.subarray(parsed.size));

            if (parsed.opcode === OPCODE.close) {
                if (!closed) socket.end(frame(OPCODE.close, Buffer.alloc(0)));
                finish();
                return;
            }
            if (parsed.opcode === OPCODE.ping) {
                socket.write(frame(OPCODE.pong, parsed.payload));
                continue;
            }
            if (parsed.opcode === OPCODE.pong) continue;

            if (parsed.opcode === OPCODE.continuation) {
                fragments.push(parsed.payload);
                if (parsed.fin) {
                    deliver(fragmentOpcode, Buffer.concat(fragments));
                    fragments = [];
                    fragmentOpcode = 0;
                }
                continue;
            }
            if (parsed.fin) {
                deliver(parsed.opcode, parsed.payload);
            } else {
                fragmentOpcode = parsed.opcode;
                fragments = [parsed.payload];
            }
        }
    });
    socket.on('close', finish);
    socket.on('end', finish);
    socket.on('error', finish);

    return {
        send(text: string) {
            if (closed) return;
            socket.write(frame(OPCODE.text, Buffer.from(text, 'utf8')));
        },
        close(code = 1000, reason = '') {
            if (closed) return;
            const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
            payload.writeUInt16BE(code, 0);
            payload.write(reason, 2, 'utf8');
            socket.end(frame(OPCODE.close, payload));
            finish();
        },
        get closed() {
            return closed;
        },
        onMessage(listener) {
            messageListeners.push(listener);
        },
        onClose(listener) {
            closeListeners.push(listener);
        },
        remote: `${request.socket.remoteAddress ?? '?'}:${request.socket.remotePort ?? 0}`,
    };
}
