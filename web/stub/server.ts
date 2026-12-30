/**
 * The stub coordinator: a WebSocket endpoint, the two HTTP routes the room uses, and nothing
 * else.
 *
 * It exists because the real coordinator does not yet, and the room had to be built against
 * something that behaves like one. `StubRoom` holds the state and this file holds the sockets,
 * so the server front can take either half on its own.
 *
 * It is not a coordinator: there is no alignment, no correlation, no scoring and no
 * persistence. It is the shape of the wire, with a furnished room behind it.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { StubRoom, type Conn, type Sink } from './room.js';
import type { MemberId, RoomToken } from '../src/wire/ids.js';

/** How often every connection is pinged, as in `docs/coordinator.md` §8.4. */
export const PING_EVERY_MS = 10_000;

/** How often the whole truth goes out. */
export const SNAPSHOT_EVERY_MS = 5_000;

/** How often rooms that nobody is in are swept. */
export const SWEEP_EVERY_MS = 30_000;

export interface StubOptions {
    /** Which port to listen on. */
    readonly port?: number;
    /** Which addresses to listen on. Loopback by default: a stub is not for a network. */
    readonly host?: string;
    /** The tokens that open a room. Any other token is answered `UnknownRoom`. */
    readonly tokens?: readonly string[];
    /** Whether any token at all opens a room. */
    readonly openRooms?: boolean;
    /** Whether the invented people occasionally say something and drop out. */
    readonly theatre?: boolean;
    /** How long an abandoned room is kept. */
    readonly settleMs?: number;
    /** Somewhere to say what happened. */
    readonly log?: (message: string) => void;
}

/** A running stub. */
export interface RunningStub {
    /** The port it ended up on. */
    readonly port: number;
    /** The rooms it holds, by token. */
    readonly rooms: ReadonlyMap<string, StubRoom>;
    /** Shuts it down. */
    readonly stop: () => Promise<void>;
    /** The HTTP server, for anything else that wants to hang off it. */
    readonly http: Server;
}

const SAYINGS = [
    'got it, same folder as yours',
    'mine is the 25 fps rip, give me a second',
    'no rush, it lines itself up',
    'I do not have the third one, I will sit that one out',
];

/** A small deterministic picture, so the thumbnail path is exercised without any ffmpeg. */
const placeholderFrame = (id: string): string => {
    let hash = 0;
    for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
    const hue = hash % 360;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180">
<rect width="320" height="180" fill="hsl(${hue} 24% 18%)"/>
<rect x="18" y="18" width="284" height="144" fill="none" stroke="hsl(${hue} 40% 42%)" stroke-width="2"/>
</svg>`;
};

/** Starts the stub. */
export const startStub = async (options: StubOptions = {}): Promise<RunningStub> => {
    const log = options.log ?? ((message: string) => process.stdout.write(`${message}\n`));
    const allowed = new Set(options.tokens ?? ['demo']);
    const rooms = new Map<string, StubRoom>();

    const roomFor = (token: string): StubRoom | null => {
        const existing = rooms.get(token);
        if (existing !== undefined) return existing;
        if (!(options.openRooms === true || allowed.has(token))) return null;
        const settle = options.settleMs;
        const room = new StubRoom(
            settle === undefined
                ? { token: token as RoomToken }
                : { token: token as RoomToken, settleMs: settle },
        );
        rooms.set(token, room);
        log(`room ${token} opened`);
        return room;
    };

    const http = createServer((request: IncomingMessage, response: ServerResponse) => {
        const url = new URL(request.url ?? '/', 'http://localhost');
        if (request.method === 'GET' && url.pathname.startsWith('/thumb/')) {
            const id = decodeURIComponent(url.pathname.slice('/thumb/'.length));
            response.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'max-age=60' });
            response.end(placeholderFrame(id));
            return;
        }
        response.writeHead(404, { 'content-type': 'text/plain' }).end('alavez stub coordinator\n');
    });

    const sockets = new WebSocketServer({ server: http, path: '/ws' });

    sockets.on('connection', (socket: WebSocket) => {
        let room: StubRoom | null = null;
        let conn: Conn | null = null;
        const sink: Sink = {
            send: (text) => {
                if (socket.readyState === socket.OPEN) socket.send(text);
            },
            close: () => socket.close(),
        };

        socket.on('message', (raw) => {
            const text = String(raw);
            if (room === null) {
                // The token only arrives in `Hello`, so the connection belongs to nobody until
                // then. Anything else first is ignored, as the coordinator would.
                let tag: { Type?: unknown; Data?: { Room?: unknown } };
                try {
                    tag = JSON.parse(text) as typeof tag;
                } catch {
                    return;
                }
                if (tag.Type !== 'Hello') return;
                const token = String(tag.Data?.Room ?? '');
                const found = roomFor(token);
                if (found === null) {
                    // A link for a room that no longer exists, or never did.
                    sink.send(JSON.stringify({ Type: 'Rejected', Data: { Reason: 'UnknownRoom' } }));
                    socket.close();
                    return;
                }
                room = found;
                conn = found.open(sink);
            }
            if (conn !== null) room.receive(conn, text);
        });

        socket.on('close', () => {
            if (room !== null && conn !== null) room.close(conn);
        });
        socket.on('error', () => socket.close());
    });

    const timers = [
        setInterval(() => {
            for (const room of rooms.values()) room.ping();
        }, PING_EVERY_MS),
        setInterval(() => {
            for (const room of rooms.values()) room.broadcastSnapshot();
        }, SNAPSHOT_EVERY_MS),
        setInterval(() => {
            for (const [token, room] of rooms) {
                if (!room.isOver()) continue;
                // Wiped, playlist and all. A link for it opens nothing afterwards.
                rooms.delete(token);
                log(`room ${token} wiped (${room.vacancy()})`);
            }
        }, SWEEP_EVERY_MS),
    ];

    if (options.theatre === true) {
        let beat = 0;
        timers.push(
            setInterval(() => {
                const room = [...rooms.values()][0];
                if (room === undefined) return;
                const who = ['m-pilar', 'm-wren', 'm-niko'][beat % 3] as MemberId;
                if (beat % 4 === 3) room.pretendPresence(who, beat % 8 !== 3);
                else room.pretendSay(who, SAYINGS[beat % SAYINGS.length] as string);
                beat += 1;
            }, 20_000),
        );
    }

    const port = await new Promise<number>((resolve) => {
        http.listen(options.port ?? 8787, options.host ?? '127.0.0.1', () => {
            const address = http.address();
            resolve(typeof address === 'object' && address !== null ? address.port : 0);
        });
    });

    return {
        port,
        rooms,
        http,
        stop: async () => {
            for (const timer of timers) clearInterval(timer);
            sockets.close();
            await new Promise<void>((resolve) => http.close(() => resolve()));
        },
    };
};
