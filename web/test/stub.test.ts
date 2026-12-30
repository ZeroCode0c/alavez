/**
 * The stub coordinator, held to the behaviour the real one is specified to have.
 *
 * Two reasons to test a stub. First, the room is built against it, so a stub that is wrong in
 * the same direction as the room hides a bug in both. Second, these are the rules of
 * `docs/coordinator.md` §8 written as assertions — closing a tab is abandoning, leaving is
 * leaving, and a room is wiped only once nobody is reachable — which is worth having written
 * down somewhere executable before the Rust is.
 *
 * Every frame it emits is read back through the room's own codec, so the stub cannot be more
 * forgiving than `serde` will be.
 */

import { describe, expect, it } from 'vitest';
import { SETTLE_MS, StubRoom, type Conn, type Sink } from '../stub/room.js';
import { decodeServerFrame } from '../src/wire/codec.js';
import { describeAvailability } from '../src/room/availability.js';
import type { ClientFrame, ServerFrame } from '../src/wire/frames.js';
import type { MemberId, RoomToken } from '../src/wire/ids.js';

const TOKEN = 'demo' as RoomToken;

class Wire implements Sink {
    public readonly heard: ServerFrame[] = [];
    public closed = false;

    public send(text: string): void {
        // Decoded through the room's own reader: if the stub ever emits something the room
        // cannot read, the test that uses it fails here rather than mysteriously later.
        this.heard.push(decodeServerFrame(text));
    }

    public close(): void {
        this.closed = true;
    }

    public of<T extends ServerFrame['Type']>(type: T): Extract<ServerFrame, { Type: T }>[] {
        return this.heard.filter((f): f is Extract<ServerFrame, { Type: T }> => f.Type === type);
    }

    public last<T extends ServerFrame['Type']>(type: T): Extract<ServerFrame, { Type: T }> | undefined {
        const all = this.of(type);
        return all[all.length - 1];
    }
}

interface Clock {
    now: number;
}

const roomWith = (clock: Clock = { now: 1_767_000_000_000 }): StubRoom =>
    new StubRoom({ token: TOKEN, now: () => clock.now });

const hello = (member: MemberId | null, kind: 'Room' | 'Agent' = 'Room', name = 'Guest'): string =>
    JSON.stringify({
        Type: 'Hello',
        Data: { Room: TOKEN, Member: member, Kind: kind, Name: name },
    } satisfies ClientFrame);

const join = (room: StubRoom, member: MemberId | null = null): { wire: Wire; conn: Conn; id: MemberId } => {
    const wire = new Wire();
    const conn = room.open(wire);
    room.receive(conn, hello(member));
    const welcome = wire.last('Welcome');
    if (welcome === undefined) throw new Error('no Welcome');
    return { wire, conn, id: welcome.Data.Member };
};

const send = (room: StubRoom, conn: Conn, frame: ClientFrame): void =>
    room.receive(conn, JSON.stringify(frame));

describe('saying Hello', () => {
    it('mints an id and hands back the whole room', () => {
        const room = roomWith();
        const { wire, id } = join(room);
        const welcome = wire.last('Welcome')!;
        expect(id).toMatch(/^m-\d+$/);
        expect(welcome.Data.Snapshot.Room).toBe('r-demo');
        expect(welcome.Data.Snapshot.Entries.length).toBeGreaterThan(0);
    });

    it('takes the name the client offered, because the room knows the language', () => {
        const room = roomWith();
        const wire = new Wire();
        const conn = room.open(wire);
        room.receive(conn, hello(null, 'Room', 'Invitado'));
        const me = wire.last('Welcome')!.Data.Member;
        expect(wire.last('Welcome')!.Data.Snapshot.Members.find((m) => m.Id === me)?.Name).toBe('Invitado');
    });

    it('is idempotent: saying it twice changes nothing', () => {
        const room = roomWith();
        const { wire, conn, id } = join(room);
        room.receive(conn, hello(id));
        room.receive(conn, hello(id));
        const members = wire.last('Welcome')!.Data.Snapshot.Members.filter((m) => m.Id === id);
        expect(members).toHaveLength(1);
    });

    it('refuses a token that opens no room', () => {
        const room = roomWith();
        const wire = new Wire();
        const conn = room.open(wire);
        room.receive(conn, JSON.stringify({ Type: 'Hello', Data: { Room: 'other', Member: null, Kind: 'Room', Name: null } }));
        expect(wire.last('Rejected')?.Data.Reason).toBe('UnknownRoom');
        expect(wire.of('Welcome')).toHaveLength(0);
    });

    it('gives a newly minted member the copies the room says they have', () => {
        const room = roomWith();
        const { wire, id } = join(room);
        const snapshot = wire.last('Welcome')!.Data.Snapshot;
        const mine = snapshot.Details.filter((d) => d.Holders.some((h) => h.Member === id));
        expect(mine.length).toBeGreaterThan(1);
        for (const holder of snapshot.Details.flatMap((d) => d.Holders)) {
            expect(holder.Path).toMatch(/^\//);
        }
    });

    it('furnishes a room whose five entries cover every colour', () => {
        const room = roomWith();
        const { wire, id } = join(room);
        const snapshot = wire.last('Welcome')!.Data.Snapshot;
        const colours = snapshot.Details.map(
            (d) => describeAvailability(d, snapshot.Members, id).outline,
        );
        expect(colours).toEqual(['green', 'green', 'red', 'yellow', 'yellow']);
        // The last one is the case that was got wrong before: only you have it.
        const last = snapshot.Details[4]!;
        expect(describeAvailability(last, snapshot.Members, id).onlyYou).toBe(true);
    });
});

describe('a second tab of the same person', () => {
    it('replaces their room attachment instead of becoming a second member', () => {
        const room = roomWith();
        const first = join(room);
        const second = join(room, first.id);
        expect(second.id).toBe(first.id);
        expect(first.wire.last('Rejected')?.Data.Reason).toBe('Superseded');
        expect(first.wire.closed).toBe(true);
        const members = second.wire.last('Welcome')!.Data.Snapshot.Members.filter((m) => m.Id === first.id);
        expect(members).toHaveLength(1);
    });
});

describe('closing a tab', () => {
    it('is abandoning, not leaving: they stay listed and keep their copies', () => {
        const room = roomWith();
        const { conn, id } = join(room);
        room.close(conn);
        const me = room.snapshot().Members.find((m) => m.Id === id);
        expect(me?.Presence).toBe('Abandoned');
        expect(room.snapshot().Details.some((d) => d.Holders.some((h) => h.Member === id))).toBe(true);
    });

    it('says so in the chat, once', () => {
        const room = roomWith();
        const other = join(room);
        const going = join(room, null);
        room.close(going.conn);
        const narration = other.wire
            .of('Said')
            .filter((s) => s.Data.Line.From === null)
            .map((s) => s.Data.Line.Text);
        expect(narration).toContain('room.memberAbandoned');
    });

    it('lets them be themselves again when they come back', () => {
        const room = roomWith();
        const first = join(room);
        room.close(first.conn);
        const again = join(room, first.id);
        expect(again.id).toBe(first.id);
        expect(room.snapshot().Members.filter((m) => m.Id === first.id)).toHaveLength(1);
        expect(room.snapshot().Members.find((m) => m.Id === first.id)?.Presence).toBe('Here');
    });
});

describe('pressing leave', () => {
    it('takes them off the list at once', () => {
        const room = roomWith();
        const staying = join(room);
        const going = join(room, null);
        send(room, going.conn, { Type: 'Leave' });
        expect(room.snapshot().Members.some((m) => m.Id === going.id)).toBe(false);
        expect(staying.wire.last('MemberGone')?.Data.Member).toBe(going.id);
    });
});

describe('when a room ends', () => {
    it('is not over while anybody is still reachable', () => {
        const room = roomWith();
        join(room);
        expect(room.vacancy()).toBe('occupied');
        expect(room.isOver()).toBe(false);
    });

    it('is over at once when the last reachable member pressed leave', () => {
        // Somebody said they were done. Nobody is coming back, and waiting would only leave a
        // dead room holding a playlist.
        const room = roomWith();
        const { conn } = join(room);
        send(room, conn, { Type: 'Leave' });
        expect(room.vacancy()).toBe('closed');
        expect(room.isOver()).toBe(true);
    });

    it('is over at once even with other members still listed', () => {
        // `Closed` does not need the roster to be empty: the only person who could say
        // anything said they were done.
        const room = roomWith();
        const dropped = join(room);
        const leaving = join(room, null);
        room.close(dropped.conn);
        send(room, leaving.conn, { Type: 'Leave' });
        expect(room.snapshot().Members.some((m) => m.Id === dropped.id)).toBe(true);
        expect(room.isOver()).toBe(true);
    });

    it('is kept twenty minutes when the last member simply went dark', () => {
        // Nobody said anything. A router reboot takes every member out at the same instant and
        // is over long before anybody has given up on the film.
        const clock = { now: 1_767_000_000_000 };
        const room = roomWith(clock);
        const { conn } = join(room);
        room.close(conn);
        expect(room.vacancy()).toBe('abandoned');
        clock.now += SETTLE_MS - 1000;
        expect(room.isOver()).toBe(false);
        clock.now += 2000;
        expect(room.isOver()).toBe(true);
    });

    it('is saved for everybody by one person coming back inside that window', () => {
        const clock = { now: 1_767_000_000_000 };
        const room = roomWith(clock);
        const first = join(room);
        room.close(first.conn);
        clock.now += SETTLE_MS / 2;
        join(room, first.id);
        clock.now += SETTLE_MS;
        expect(room.isOver()).toBe(false);
    });

    it('counts a room nobody ever joined as abandoned from the moment it was made', () => {
        // A link nobody opened does not leave a room behind for ever.
        const clock = { now: 1_767_000_000_000 };
        const room = roomWith(clock);
        expect(room.vacancy()).toBe('abandoned');
        clock.now += SETTLE_MS + 1;
        expect(room.isOver()).toBe(true);
    });
});

describe('doing things in a room', () => {
    it('starts an entry for everybody, whoever asked', () => {
        const room = roomWith();
        const watcher = join(room);
        const other = join(room, null);
        const entry = room.snapshot().Entries[0]!;
        send(room, watcher.conn, { Type: 'Play', Data: { Entry: entry, From: null } });
        expect(other.wire.last('Act')?.Data).toMatchObject({ Command: 'Play', Entry: entry });
        expect(room.snapshot().Playback).toMatchObject({ State: 'Playing', Entry: entry });
    });

    it('holds everybody, and carries on from where it was held', () => {
        const clock = { now: 1_767_000_000_000 };
        const room = roomWith(clock);
        const { conn, wire } = join(room);
        const entry = room.snapshot().Entries[0]!;
        send(room, conn, { Type: 'Play', Data: { Entry: entry, From: null } });
        clock.now += 30_000;
        send(room, conn, { Type: 'Pause' });
        const paused = room.snapshot().Playback;
        expect(paused).toMatchObject({ State: 'Paused' });
        expect(paused.State === 'Paused' ? paused.Position : 0).toBe(30_000 * 10_000);
        send(room, conn, { Type: 'Resume' });
        expect(room.snapshot().Playback).toMatchObject({ State: 'Playing', Position: 30_000 * 10_000 });
        expect(wire.of('Act').map((a) => a.Data.Command)).toEqual(['Play', 'Pause', 'Play']);
    });

    it('lets anybody reorder and remove, because nobody owns a room', () => {
        const room = roomWith();
        const { conn } = join(room);
        const [first, second] = room.snapshot().Entries;
        send(room, conn, { Type: 'MoveEntry', Data: { Entry: first!, To: 1 } });
        expect(room.snapshot().Entries.slice(0, 2)).toEqual([second, first]);
        send(room, conn, { Type: 'RemoveEntry', Data: { Entry: first! } });
        expect(room.snapshot().Entries).not.toContain(first);
    });

    it('refuses an entry that was removed while the message was in flight', () => {
        const room = roomWith();
        const { conn, wire } = join(room);
        const entry = room.snapshot().Entries[0]!;
        send(room, conn, { Type: 'RemoveEntry', Data: { Entry: entry } });
        send(room, conn, { Type: 'RemoveEntry', Data: { Entry: entry } });
        expect(wire.last('Rejected')?.Data.Reason).toBe('UnknownEntry');
    });

    it('puts the player away when the entry being played is removed', () => {
        const room = roomWith();
        const { conn, wire } = join(room);
        const entry = room.snapshot().Entries[0]!;
        send(room, conn, { Type: 'Play', Data: { Entry: entry, From: null } });
        send(room, conn, { Type: 'RemoveEntry', Data: { Entry: entry } });
        expect(wire.last('Act')?.Data.Command).toBe('Stop');
        expect(room.snapshot().Playback).toEqual({ State: 'Idle' });
    });

    it('relays the chat, and keeps who said it', () => {
        const room = roomWith();
        const speaking = join(room);
        const listening = join(room, null);
        send(room, speaking.conn, { Type: 'Say', Data: { Text: 'two minutes' } });
        expect(listening.wire.last('Said')?.Data.Line).toMatchObject({
            From: speaking.id,
            Text: 'two minutes',
        });
    });

    it('lets somebody type over the name they were given', () => {
        const room = roomWith();
        const { conn, id } = join(room);
        send(room, conn, { Type: 'SetName', Data: { Name: 'Pilar' } });
        expect(room.snapshot().Members.find((m) => m.Id === id)?.Name).toBe('Pilar');
    });

    it('answers the clock with enough to work out the offset', () => {
        const room = roomWith();
        const { conn, wire } = join(room);
        send(room, conn, { Type: 'TimeRequest', Data: { Sent: 42 } });
        expect(wire.last('TimeReply')?.Data.Sent).toBe(42);
        expect(wire.last('TimeReply')?.Data.Received).toBeGreaterThan(0);
    });

    it('hands the whole truth back on request', () => {
        const room = roomWith();
        const { conn, wire } = join(room);
        send(room, conn, { Type: 'Resync' });
        expect(wire.last('Snapshot')?.Data.Snapshot.Members.length).toBeGreaterThan(0);
    });

    it('adds what an agent says somebody picked', () => {
        const room = roomWith();
        const { conn, wire } = join(room);
        const before = room.snapshot().Entries.length;
        send(room, conn, {
            Type: 'AddEntries',
            Data: {
                Entries: [
                    {
                        Title: 'Salt and Paper',
                        Duration: 960_000_000 as never,
                        QuickHash: '5b2e9071c4ad3318',
                        Path: '/media/library/films/salt-and-paper.mkv',
                        Thumbnail: null,
                    },
                ],
            },
        });
        expect(room.snapshot().Entries).toHaveLength(before + 1);
        const added = wire.last('PlaylistChanged')!.Data.Details.at(-1)!;
        expect(added.Holders[0]?.Path).toBe('/media/library/films/salt-and-paper.mkv');
    });

    it('ignores a frame it does not know, as a tolerant peer would', () => {
        const room = roomWith();
        const { conn } = join(room);
        expect(() => room.receive(conn, '{"Type":"Nope"}')).not.toThrow();
        expect(() => room.receive(conn, 'not json')).not.toThrow();
    });
});

describe('who keeps the time', () => {
    it('is elected, and said out loud so it is not mysterious', () => {
        const room = roomWith();
        const { wire } = join(room);
        const leader = wire.last('LeaderChanged')?.Data.Leader;
        expect(leader).not.toBeNull();
        expect(leader?.Reason).toBe('initial');
        expect(leader?.Epoch).toBeGreaterThan(0);
    });
});
