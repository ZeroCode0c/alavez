/**
 * The socket, which drops constantly in real life and must be dull about it.
 *
 * Coming back is one idempotent `Hello` carrying the id this browser kept, and the answer is
 * the whole truth: no sequence number to get wrong, no log to replay, no incremental catch-up
 * to debug (`docs/coordinator.md` §8.8). Three rules follow and they are the whole of this
 * file:
 *
 * 1. **Losing the socket never loses the room.** The last snapshot stays on screen, dimmed,
 *    until a new one replaces it.
 * 2. **Coming back never produces a second you.** The room is told the id it already gave,
 *    and a `MemberChanged` for an id already in the roster replaces it in place.
 * 3. **Not every ending is worth retrying.** A room that does not exist, a tab that has been
 *    superseded by another of yours, and a leave somebody pressed are over; everything else
 *    is a network and gets backed off and tried again.
 *
 * The socket, the timers and the randomness are all parameters, so the behaviour above is
 * tested without a browser, a server or a clock.
 */

import { Clock, GREEDY_INTERVAL_MS, GREEDY_REQUESTS, SETTLED_INTERVAL_MS, sampleOf } from './clock.js';
import { EMPTY_ROOM, reduce, type RoomState } from './reducer.js';
import { documentJar, forgetMember, recallMember, rememberMember, type CookieJar } from './identity.js';
import { WireError, decodeServerFrame, encodeClientFrame } from '../wire/codec.js';
import type { ClientFrame, ServerFrame } from '../wire/frames.js';
import type { MemberId, RoomToken, WireTime } from '../wire/ids.js';
import type { Rejection } from '../wire/types.js';

/** The little of a `WebSocket` this needs, so a test can be one. */
export interface RoomSocket {
    send(data: string): void;
    close(): void;
    onopen: (() => void) | null;
    onclose: (() => void) | null;
    onerror: (() => void) | null;
    onmessage: ((event: { data: unknown }) => void) | null;
}

/** Timers, as a parameter. */
export interface Timers {
    set(fn: () => void, ms: number): number;
    clear(handle: number): void;
}

/** How the room stands with the coordinator. */
export type Phase =
    /** Nothing has been tried yet. */
    | 'idle'
    /** A socket is opening. */
    | 'connecting'
    /** Open, and `Hello` is out; waiting to be told who we are. */
    | 'greeting'
    /** In the room. */
    | 'here'
    /** The socket went; the room is still on screen and another attempt is scheduled. */
    | 'waiting'
    /** Over, and not worth retrying. */
    | 'over';

/** Why a connection is over for good. */
export type Ending =
    /** Somebody pressed leave. Off the list at once; they meant it. */
    | 'left'
    /** The token opens no room: last night's link, or a room that has been wiped. */
    | 'unknown-room'
    /** Another tab of yours has the room now. Reconnecting would only fight it. */
    | 'superseded';

/** Everything the interface draws, room and connection together. */
export interface LinkState {
    /** How the room stands with the coordinator. */
    readonly phase: Phase;
    /** Why it is over, when it is. */
    readonly ending: Ending | null;
    /** The room itself, which survives the socket. */
    readonly room: RoomState;
    /**
     * Whether the id this browser offered was not honoured, so this is a first arrival: a new
     * room asks who you are and a reload never does (`docs/coordinator.md` §8.5.2).
     */
    readonly freshIdentity: boolean;
    /** How many attempts in a row have failed. */
    readonly attempt: number;
    /** When the next attempt is due, by this machine's clock. */
    readonly retryAt: number | null;
    /** Frames that did not parse. A growing count means the protocol has drifted. */
    readonly malformed: number;
}

/** What the connection needs to exist. */
export interface LinkOptions {
    /** The bearer of the room, out of the address bar. */
    readonly token: RoomToken;
    /** Where the wire is. */
    readonly url: string;
    /** How to open a socket. */
    readonly open: (url: string) => RoomSocket;
    /** Called whenever anything on screen would change. {@link RoomLink.subscribe} replaces it. */
    readonly onState?: (state: LinkState) => void;
    /** Where the member id is kept. */
    readonly jar?: CookieJar;
    readonly timers?: Timers;
    /** This machine's clock. */
    readonly now?: () => number;
    /** For the backoff's jitter. */
    readonly random?: () => number;
    /** Somewhere to put a frame that did not parse. */
    readonly onWireError?: (error: WireError) => void;
    /**
     * What to call this person when the room has never heard of them.
     *
     * `Hello.Name` is "what to call them, when they have no name yet", and the room is the
     * side that knows which language the person reads, so the suggestion comes from here and
     * arrives already filled in. It is offered on a first arrival only: somebody coming back
     * already has a name and typing it again would be bureaucracy.
     */
    readonly suggestName?: () => string;
}

/** The first wait, doubling to {@link MAX_BACKOFF_MS}. */
export const FIRST_BACKOFF_MS = 500;

/** The longest this ever waits before trying again. */
export const MAX_BACKOFF_MS = 10_000;

/** How much the wait is scattered, so a room full of people does not reconnect in lockstep. */
export const BACKOFF_JITTER = 0.25;

/** How long to wait before the attempt after `attempt` failures. */
export const backoffMs = (attempt: number, random = Math.random): number => {
    const base = Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** Math.max(0, attempt - 1));
    const spread = base * BACKOFF_JITTER;
    return Math.round(base - spread + random() * 2 * spread);
};

const realTimers: Timers = {
    set: (fn, ms) => setTimeout(fn, ms) as unknown as number,
    clear: (handle) => clearTimeout(handle),
};

/** The room's end of the wire. */
export class RoomLink {
    private readonly o: Required<Omit<LinkOptions, 'onWireError' | 'onState' | 'suggestName'>> &
        Pick<LinkOptions, 'onWireError' | 'suggestName'>;
    private listener: (state: LinkState) => void;
    private socket: RoomSocket | null = null;
    private retry: number | null = null;
    private timeSync: number | null = null;
    private timeRequests = 0;
    private phase: Phase = 'idle';
    private ending: Ending | null = null;
    private room: RoomState = EMPTY_ROOM;
    private offered: MemberId | null = null;
    private freshIdentity = false;
    private attempt = 0;
    private retryAt: number | null = null;
    private malformed = 0;

    /** The coordinator's clock, as measured over this connection. */
    public readonly clock: Clock;

    public constructor(options: LinkOptions) {
        this.o = {
            jar: documentJar,
            timers: realTimers,
            now: Date.now,
            random: Math.random,
            ...options,
        };
        this.listener = options.onState ?? ((): void => {});
        this.clock = new Clock(this.o.now);
    }

    /** What the interface should draw. */
    public get state(): LinkState {
        return {
            phase: this.phase,
            ending: this.ending,
            room: this.room,
            freshIdentity: this.freshIdentity,
            attempt: this.attempt,
            retryAt: this.retryAt,
            malformed: this.malformed,
        };
    }

    /**
     * Takes over as the one thing told when anything changes, and tells it at once.
     *
     * One listener, not a list: the whole of this is a single render.
     */
    public subscribe(listener: (state: LinkState) => void): void {
        this.listener = listener;
        listener(this.state);
    }

    /** Opens the socket, and keeps opening it. */
    public connect(): void {
        if (this.phase === 'over') return;
        this.clearRetry();
        this.phase = 'connecting';
        this.retryAt = null;
        this.announce();

        const socket = this.o.open(this.o.url);
        this.socket = socket;
        socket.onopen = () => this.greet();
        socket.onmessage = (event) => this.receive(event.data);
        socket.onerror = () => {
            /* a close always follows, and that is where the retry lives */
        };
        socket.onclose = () => this.dropped(socket);
    }

    /**
     * Going on purpose: off the list at once, with no grace. Closing a tab is not this
     * (`PHILOSOPHY.md`, *a room ends when everybody has abandoned it*).
     */
    public leave(): void {
        this.send({ Type: 'Leave' });
        this.finish('left');
    }

    /** Sends a frame, if there is a socket to send it on. */
    public send(frame: ClientFrame): boolean {
        if (this.socket === null || (this.phase !== 'here' && this.phase !== 'greeting')) return false;
        try {
            this.socket.send(encodeClientFrame(frame));
            return true;
        } catch {
            return false;
        }
    }

    /** Asks for the whole truth again. */
    public resync(): boolean {
        return this.send({ Type: 'Resync' });
    }

    /** Stops everything, for a page that is going away. */
    public dispose(): void {
        this.clearRetry();
        this.clearTimeSync();
        const socket = this.socket;
        this.socket = null;
        socket?.close();
    }

    private greet(): void {
        // Left before this opened. A browser aborts a handshake rather than finishing one it
        // was told to close, so this is a guard and not an observed failure -- but announcing
        // yourself in a room you have left is the one thing that must never happen, and it is
        // cheaper to refuse here than to trust every socket implementation to agree.
        if (this.phase === 'over') return;
        this.attempt = 0;
        this.phase = 'greeting';
        this.offered = recallMember(this.o.jar, this.o.token);
        // Idempotent, so this is the whole of joining and the whole of coming back. A name is
        // offered only when there is nothing to come back as: otherwise the room already knows
        // what this person calls themselves and typing it again would be bureaucracy.
        this.send({
            Type: 'Hello',
            Data: {
                Room: this.o.token,
                Member: this.offered,
                Kind: 'Room',
                Name: this.offered === null ? (this.o.suggestName?.() ?? null) : null,
            },
        });
        // The round-trip estimate is about a path through the network this socket no longer
        // takes, so it starts again, greedily (§8.8).
        this.clock.restart();
        this.timeRequests = 0;
        this.askTheTime();
        this.announce();
    }

    private askTheTime(): void {
        const sent = this.o.now();
        if (this.send({ Type: 'TimeRequest', Data: { Sent: sent as WireTime } })) {
            this.timeRequests += 1;
        }
        const wait = this.timeRequests < GREEDY_REQUESTS ? GREEDY_INTERVAL_MS : SETTLED_INTERVAL_MS;
        this.clearTimeSync();
        this.timeSync = this.o.timers.set(() => this.askTheTime(), wait);
    }

    private receive(data: unknown): void {
        if (typeof data !== 'string') return;
        let frame: ServerFrame;
        try {
            frame = decodeServerFrame(data);
        } catch (error) {
            // One frame this room cannot read is not a reason to leave the room. It is counted,
            // because a count that climbs is the protocol having drifted, and that is worth
            // seeing.
            this.malformed += 1;
            if (error instanceof WireError) this.o.onWireError?.(error);
            this.announce();
            return;
        }
        this.handle(frame);
    }

    private handle(frame: ServerFrame): void {
        switch (frame.Type) {
            case 'Ping':
                this.send({ Type: 'Pong' });
                return;
            case 'TimeReply': {
                const { Sent, Received, Replied } = frame.Data;
                this.clock.observe(sampleOf(Sent, Received, Replied, this.o.now() as WireTime));
                return;
            }
            case 'Welcome': {
                const given = frame.Data.Member;
                // Either we offered nothing, or what we offered was not honoured: a cookie
                // from a room that has been wiped, or from another room entirely. Either way
                // we are somebody new here, so the room asks who we are — once.
                this.freshIdentity = this.offered !== given;
                rememberMember(this.o.jar, this.o.token, given);
                this.phase = 'here';
                this.room = reduce(this.room, frame);
                this.announce();
                return;
            }
            case 'Rejected':
                this.rejected(frame.Data.Reason);
                return;
            default:
                this.room = reduce(this.room, frame);
                this.announce();
        }
    }

    private rejected(reason: Rejection): void {
        this.room = { ...this.room, rejection: reason };
        switch (reason) {
            case 'UnknownRoom':
                // The token opens no room. Retrying cannot make one exist, and a wiped room
                // cannot be re-entered with an old link.
                this.finish('unknown-room');
                return;
            case 'UnknownMember':
                // The id we offered is not in this room's roster. Let go of it and come back
                // as somebody new rather than arguing.
                forgetMember(this.o.jar, this.o.token);
                this.offered = null;
                this.freshIdentity = true;
                this.restart();
                return;
            case 'Superseded':
                this.finish('superseded');
                return;
            default:
                this.announce();
        }
    }

    private dropped(socket: RoomSocket): void {
        if (this.socket !== socket) return;
        this.socket = null;
        this.clearTimeSync();
        if (this.phase === 'over') return;
        // The room stays exactly as it was. Nothing is cleared, nothing is forgotten, and the
        // member list is not emptied: the person is `Abandoned` as far as the coordinator is
        // concerned, and `Abandoned` keeps its place.
        this.attempt += 1;
        const wait = backoffMs(this.attempt, this.o.random);
        this.phase = 'waiting';
        this.retryAt = this.o.now() + wait;
        this.retry = this.o.timers.set(() => this.connect(), wait);
        this.announce();
    }

    private restart(): void {
        const socket = this.socket;
        this.socket = null;
        socket?.close();
        this.clearTimeSync();
        this.connect();
    }

    private finish(ending: Ending): void {
        this.clearRetry();
        this.clearTimeSync();
        this.phase = 'over';
        this.ending = ending;
        this.retryAt = null;
        const socket = this.socket;
        this.socket = null;
        socket?.close();
        this.announce();
    }

    private clearRetry(): void {
        if (this.retry !== null) this.o.timers.clear(this.retry);
        this.retry = null;
    }

    private clearTimeSync(): void {
        if (this.timeSync !== null) this.o.timers.clear(this.timeSync);
        this.timeSync = null;
    }

    private announce(): void {
        this.listener(this.state);
    }
}

/** Wraps the browser's own `WebSocket` as a {@link RoomSocket}. */
export const browserSocket = (url: string): RoomSocket => new WebSocket(url) as unknown as RoomSocket;

/** Where the wire is, for a page served by the coordinator. */
export const wireUrl = (location: { protocol: string; host: string }): string =>
    `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`;
