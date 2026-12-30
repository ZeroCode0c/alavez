/**
 * Coming back has to be dull.
 *
 * The socket drops constantly in real life, so the interesting assertions are all about what
 * does **not** happen: the room is not lost, a second you is not created, a dead room is not
 * retried for ever, and a tab that has been replaced does not fight the one that replaced it.
 *
 * No browser and no server: the socket, the timers and the randomness are all parameters.
 */

import { describe, expect, it } from 'vitest';
import {
    FIRST_BACKOFF_MS,
    MAX_BACKOFF_MS,
    RoomLink,
    backoffMs,
    wireUrl,
    type LinkState,
    type RoomSocket,
    type Timers,
} from '../src/room/connection.js';
import { GREEDY_INTERVAL_MS, GREEDY_REQUESTS, SETTLED_INTERVAL_MS } from '../src/room/clock.js';
import { recallMember, type CookieJar } from '../src/room/identity.js';
import { encodeServerFrame } from '../stub/encode.js';
import type { ClientFrame, ServerFrame } from '../src/wire/frames.js';
import type { MemberId, RoomToken } from '../src/wire/ids.js';
import { member, snapshot, who } from './make.js';

const TOKEN = 'tok-9f3' as RoomToken;

class FakeSocket implements RoomSocket {
    public readonly sent: string[] = [];
    public closed = false;
    public onopen: (() => void) | null = null;
    public onclose: (() => void) | null = null;
    public onerror: (() => void) | null = null;
    public onmessage: ((event: { data: unknown }) => void) | null = null;

    public send(data: string): void {
        if (this.closed) throw new Error('sent on a closed socket');
        this.sent.push(data);
    }

    public close(): void {
        this.closed = true;
    }

    /** The server accepted the connection. */
    public accept(): void {
        this.onopen?.();
    }

    /** The server said something. */
    public deliver(frame: ServerFrame): void {
        this.onmessage?.({ data: encodeServerFrame(frame) });
    }

    /** The network went. */
    public drop(): void {
        this.closed = true;
        this.onclose?.();
    }

    /** The frames this socket sent, decoded. */
    public frames(): ClientFrame[] {
        return this.sent.map((text) => JSON.parse(text) as ClientFrame);
    }

    /** The frames of one kind this socket sent. */
    public of<T extends ClientFrame['Type']>(type: T): Extract<ClientFrame, { Type: T }>[] {
        return this.frames().filter((f): f is Extract<ClientFrame, { Type: T }> => f.Type === type);
    }
}

const fakeTimers = (): Timers & { advance: (ms: number) => void; readonly at: number } => {
    let at = 0;
    let next = 1;
    const due = new Map<number, { fn: () => void; when: number }>();
    return {
        get at() {
            return at;
        },
        set: (fn, ms) => {
            const id = next++;
            due.set(id, { fn, when: at + ms });
            return id;
        },
        clear: (id) => void due.delete(id),
        advance: (ms) => {
            const until = at + ms;
            for (;;) {
                let soonest: [number, { fn: () => void; when: number }] | null = null;
                for (const pair of due) {
                    if (pair[1].when > until) continue;
                    if (soonest === null || pair[1].when < soonest[1].when) soonest = pair;
                }
                if (soonest === null) break;
                due.delete(soonest[0]);
                at = soonest[1].when;
                soonest[1].fn();
            }
            at = until;
        },
    };
};

const jarWith = (initial = ''): CookieJar => {
    let value = initial;
    return {
        read: () => value,
        write: (cookie) => {
            const [pair = ''] = cookie.split(';');
            value = /Max-Age=0(\b|;|$)/.test(cookie) ? '' : pair;
        },
    };
};

interface Rig {
    readonly link: RoomLink;
    readonly sockets: FakeSocket[];
    readonly states: LinkState[];
    readonly timers: ReturnType<typeof fakeTimers>;
    readonly jar: CookieJar;
    /** The socket most recently opened. */
    readonly live: () => FakeSocket;
}

const rig = (options: { jar?: CookieJar; name?: string } = {}): Rig => {
    const sockets: FakeSocket[] = [];
    const states: LinkState[] = [];
    const timers = fakeTimers();
    const jar = options.jar ?? jarWith();
    const link = new RoomLink({
        token: TOKEN,
        url: 'ws://stub/ws',
        open: () => {
            const socket = new FakeSocket();
            sockets.push(socket);
            return socket;
        },
        onState: (state) => states.push(state),
        jar,
        timers,
        now: () => 1_000_000 + timers.at,
        random: () => 0.5,
        suggestName: () => options.name ?? 'Guest',
    });
    return { link, sockets, states, timers, jar, live: () => sockets[sockets.length - 1]! };
};

const welcome = (id: MemberId = who(1)): ServerFrame => ({
    Type: 'Welcome',
    Data: { Member: id, Attachment: 1, Snapshot: snapshot() },
});

/** Opens a connection and lands in the room. */
const arrive = (r: Rig, id: MemberId = who(1)): void => {
    r.link.connect();
    r.live().accept();
    r.live().deliver(welcome(id));
};

describe('arriving', () => {
    it('says Hello first, and nothing before it', () => {
        const r = rig();
        r.link.connect();
        r.live().accept();
        expect(r.live().frames()[0]?.Type).toBe('Hello');
    });

    it('offers a name on a first arrival, because the room has never heard of you', () => {
        const r = rig({ name: 'Invitado' });
        r.link.connect();
        r.live().accept();
        const hello = r.live().of('Hello')[0];
        expect(hello?.Data).toMatchObject({ Room: TOKEN, Member: null, Kind: 'Room', Name: 'Invitado' });
    });

    it('asks who you are on a first arrival', () => {
        const r = rig();
        arrive(r);
        expect(r.link.state.freshIdentity).toBe(true);
        expect(r.link.state.phase).toBe('here');
    });

    it('keeps the id it was given, scoped to this room', () => {
        const r = rig();
        arrive(r);
        expect(recallMember(r.jar, TOKEN)).toBe(who(1));
    });
});

describe('coming back', () => {
    it('presents the id it kept and offers no name', () => {
        const jar = jarWith();
        arrive(rig({ jar }));
        const again = rig({ jar });
        again.link.connect();
        again.live().accept();
        expect(again.live().of('Hello')[0]?.Data).toMatchObject({ Member: who(1), Name: null });
    });

    it('does not ask who you are again', () => {
        const jar = jarWith();
        arrive(rig({ jar }));
        const again = rig({ jar });
        arrive(again, who(1));
        expect(again.link.state.freshIdentity).toBe(false);
    });

    it('asks again when the room has been wiped and minted a new id', () => {
        // The cookie was for a room that no longer exists, so this is a first arrival after
        // all, however much the browser remembers.
        const jar = jarWith();
        arrive(rig({ jar }));
        const again = rig({ jar });
        arrive(again, who(7));
        expect(again.link.state.freshIdentity).toBe(true);
        expect(recallMember(jar, TOKEN)).toBe(who(7));
    });
});

describe('losing the socket', () => {
    it('does not lose the room', () => {
        const r = rig();
        arrive(r);
        r.live().drop();
        expect(r.link.state.phase).toBe('waiting');
        expect(r.link.state.room.snapshot?.Members).toHaveLength(2);
        expect(r.link.state.room.me).toBe(who(1));
    });

    it('tries again, with a wait that grows and is capped', () => {
        const r = rig();
        arrive(r);
        const waits: number[] = [];
        for (let attempt = 1; attempt <= 6; attempt += 1) {
            const before = 1_000_000 + r.timers.at;
            r.live().drop();
            expect(r.link.state.attempt).toBe(attempt);
            const wait = (r.link.state.retryAt ?? 0) - before;
            waits.push(wait);
            // Opens a socket that is never accepted, so the next failure is the next attempt.
            r.timers.advance(wait);
        }
        expect(waits).toEqual([500, 1000, 2000, 4000, 8000, MAX_BACKOFF_MS]);
        expect(backoffMs(1, () => 0.5)).toBe(FIRST_BACKOFF_MS);
        expect(backoffMs(20, () => 0.5)).toBe(MAX_BACKOFF_MS);
    });

    it('starts the wait over once it is back in the room', () => {
        const r = rig();
        arrive(r);
        r.live().drop();
        r.timers.advance(MAX_BACKOFF_MS);
        r.live().drop();
        expect(r.link.state.attempt).toBe(2);
        r.timers.advance(MAX_BACKOFF_MS);
        r.live().accept();
        r.live().deliver(welcome());
        expect(r.link.state.attempt).toBe(0);
    });

    it('scatters the wait, so a room full of people does not reconnect in lockstep', () => {
        expect(backoffMs(3, () => 0)).toBeLessThan(backoffMs(3, () => 1));
        expect(backoffMs(3, () => 0)).toBeGreaterThan(0);
    });

    it('never produces a second you in the member list', () => {
        const r = rig();
        arrive(r);
        for (let i = 0; i < 5; i += 1) {
            r.live().drop();
            r.timers.advance(MAX_BACKOFF_MS);
            r.live().accept();
            r.live().deliver(welcome());
            r.live().deliver({ Type: 'MemberChanged', Data: { Member: member(1) } });
        }
        const ids = r.link.state.room.snapshot?.Members.map((m) => m.Id) ?? [];
        expect(ids).toEqual([who(1), who(2)]);
    });

    it('cannot send anything while it is away', () => {
        const r = rig();
        arrive(r);
        r.live().drop();
        expect(r.link.send({ Type: 'Pause' })).toBe(false);
    });
});

describe('endings that are not worth retrying', () => {
    it('stops when the token opens no room', () => {
        const r = rig();
        r.link.connect();
        r.live().accept();
        r.live().deliver({ Type: 'Rejected', Data: { Reason: 'UnknownRoom' } });
        expect(r.link.state.phase).toBe('over');
        expect(r.link.state.ending).toBe('unknown-room');
        r.timers.advance(MAX_BACKOFF_MS * 10);
        expect(r.sockets).toHaveLength(1);
    });

    it('stops when another tab of yours has taken the room', () => {
        const r = rig();
        arrive(r);
        r.live().deliver({ Type: 'Rejected', Data: { Reason: 'Superseded' } });
        expect(r.link.state.ending).toBe('superseded');
        r.timers.advance(MAX_BACKOFF_MS * 10);
        expect(r.sockets).toHaveLength(1);
    });

    it('stops when somebody pressed leave, and says so on the way out', () => {
        const r = rig();
        arrive(r);
        r.link.leave();
        expect(r.sockets[0]?.of('Leave')).toHaveLength(1);
        expect(r.link.state.ending).toBe('left');
        r.timers.advance(MAX_BACKOFF_MS * 10);
        expect(r.sockets).toHaveLength(1);
    });

    // A browser aborts a handshake it was told to close rather than finishing one, so this is
    // a socket no browser should produce. It is tested because the agent had the same shape of
    // bug for real -- it left the room and rejoined it milliseconds later -- and the thing that
    // must never happen is announcing yourself in a room you have left.
    it('says nothing when a socket opens after leaving', () => {
        const r = rig();
        r.link.connect();
        r.link.leave();
        r.live().accept();
        expect(r.live().of('Hello')).toHaveLength(0);
        expect(r.link.state.phase).toBe('over');
        expect(r.link.state.ending).toBe('left');
    });
});

describe('an id the room does not know', () => {
    it('is let go of, and the client comes back as somebody new', () => {
        const jar = jarWith();
        arrive(rig({ jar }));
        const again = rig({ jar });
        again.link.connect();
        again.live().accept();
        again.live().deliver({ Type: 'Rejected', Data: { Reason: 'UnknownMember' } });
        expect(again.sockets).toHaveLength(2);
        again.live().accept();
        expect(again.live().of('Hello')[0]?.Data.Member).toBeNull();
    });
});

describe('staying alive and keeping time', () => {
    it('answers every Ping', () => {
        const r = rig();
        arrive(r);
        r.live().deliver({ Type: 'Ping' });
        r.live().deliver({ Type: 'Ping' });
        expect(r.live().of('Pong')).toHaveLength(2);
    });

    it('measures the clock greedily at first, then slowly', () => {
        const r = rig();
        arrive(r);
        expect(r.live().of('TimeRequest')).toHaveLength(1);
        r.timers.advance(GREEDY_INTERVAL_MS * GREEDY_REQUESTS);
        expect(r.live().of('TimeRequest')).toHaveLength(GREEDY_REQUESTS);
        r.timers.advance(SETTLED_INTERVAL_MS);
        expect(r.live().of('TimeRequest')).toHaveLength(GREEDY_REQUESTS + 1);
    });

    it('starts measuring again on a new socket, because the old estimate is stale', () => {
        const r = rig();
        arrive(r);
        const sent = r.live().of('TimeRequest')[0]!.Data.Sent;
        r.live().deliver({
            Type: 'TimeReply',
            Data: { Sent: sent, Received: sent + 5000, Replied: sent + 5000 },
        });
        expect(r.link.clock.offset).toBeGreaterThan(4000);
        r.live().drop();
        r.timers.advance(MAX_BACKOFF_MS);
        r.live().accept();
        expect(r.link.clock.taken).toBe(0);
    });
});

describe('a frame this room cannot read', () => {
    it('is counted, and the room carries on', () => {
        const r = rig();
        arrive(r);
        r.live().onmessage?.({ data: '{"Type":"Bienvenido"}' });
        r.live().onmessage?.({ data: 'not json' });
        expect(r.link.state.malformed).toBe(2);
        expect(r.link.state.phase).toBe('here');
        expect(r.link.state.room.snapshot).not.toBeNull();
    });
});

describe('where the wire is', () => {
    it('follows the page it was served from', () => {
        expect(wireUrl({ protocol: 'http:', host: 'box.invalid:8080' })).toBe('ws://box.invalid:8080/ws');
        expect(wireUrl({ protocol: 'https:', host: 'box.invalid' })).toBe('wss://box.invalid/ws');
    });
});
