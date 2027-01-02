/**
 * A room that behaves like the coordinator will, with nothing underneath it.
 *
 * The coordinator does not exist yet, so this is what the room is built against. It is
 * deliberately not a mock: it holds real state, answers `Hello` idempotently, mints member ids,
 * keeps `Abandoned` members listed, ends a room the way `docs/coordinator.md` §8.5.1 says it
 * ends, and emits frames that are byte-identical to `serde`'s (`test/codec.test.ts` checks that
 * against a corpus generated from the Rust itself).
 *
 * It has no sockets and no clock of its own: a connection is anything with `send` and `close`,
 * and the time is a parameter. That is what makes it usable from a test as well as from
 * `stub/server.ts`, and it is why the server front can take it as it is.
 */

import { COMPANIONS, ENTRIES, PICKABLE, type FixtureEntry } from './fixtures.js';
import { encodeServerFrame } from './encode.js';
import type { ServerFrame } from '../src/wire/frames.js';
import type {
    AttachmentId,
    AttachmentKind,
    ContentTicks,
    EntryId,
    MemberId,
    RoomId,
    RoomToken,
    WireTime,
} from '../src/wire/ids.js';
import { TICKS_PER_MS, contentTicks } from '../src/wire/ids.js';
import type {
    ChatLine,
    EntryInfo,
    Holder,
    MemberInfo,
    Playback,
    Rejection,
    RoomSnapshot,
} from '../src/wire/types.js';

/** How long a room whose last member simply went dark is kept: twenty minutes. */
export const SETTLE_MS = 20 * 60 * 1000;

/** How many chat lines a room remembers. */
export const CHAT_KEPT = 200;

/** The least this stub needs of a socket. */
export interface Sink {
    send(text: string): void;
    close(): void;
}

/** One connection. */
export interface Conn {
    readonly id: AttachmentId;
    kind: AttachmentKind;
    member: MemberId | null;
    readonly sink: Sink;
}

interface StubMember {
    readonly id: MemberId;
    name: string;
    room: AttachmentId | null;
    agent: AttachmentId | null;
    score: number;
    rttMs: number;
    buffering: boolean;
    onBattery: boolean;
    /** Whether they ever pressed leave, which is the one thing that shortens the list. */
    left: boolean;
    /** Its own measurement of how far its playback sits from the reference. */
    driftMs: number;
    /** What they asked to put up with, if they asked. */
    manualToleranceMs: number | null;
}

/** Why a room has nobody reachable in it. */
export type Vacancy = 'occupied' | 'abandoned' | 'closed';

export interface StubRoomOptions {
    readonly token: RoomToken;
    readonly now?: () => number;
    /** How long an abandoned room is kept. */
    readonly settleMs?: number;
    /** Whether to put the invented playlist and companions in it. */
    readonly furnished?: boolean;
}

/** One room, held in memory. */
export class StubRoom {
    public readonly token: RoomToken;
    public readonly id: RoomId;
    private readonly now: () => number;
    private readonly settleMs: number;
    private readonly members = new Map<string, StubMember>();
    private readonly conns = new Map<AttachmentId, Conn>();
    private order: EntryId[] = [];
    private readonly details = new Map<string, EntryInfo>();
    private playback: Playback = { State: 'Idle' };
    private chat: ChatLine[] = [];
    private leader: RoomSnapshot['Leader'] = null;
    private epoch = 0;
    private nextMember = 1;
    private nextAttachment = 1;
    private nextEntry = 1;
    private picked = 0;

    /** What somebody called the room, or nothing. Anybody may set it and anybody may clear it. */
    private name: string | null = null;
    private firstMember: MemberId | null = null;
    private closedAt: number | null = null;
    private abandonedSince: number | null = null;

    public constructor(options: StubRoomOptions) {
        this.token = options.token;
        this.id = `r-${options.token}` as RoomId;
        this.now = options.now ?? Date.now;
        this.settleMs = options.settleMs ?? SETTLE_MS;
        if (options.furnished !== false) this.furnish();
        this.abandonedSince = this.now();
    }

    // ── what the server asks it ───────────────────────────────────────────────────────────

    /** Takes a new connection. It is nobody's until it says `Hello`. */
    public open(sink: Sink): Conn {
        const conn: Conn = { id: this.nextAttachment++, kind: 'Room', member: null, sink };
        this.conns.set(conn.id, conn);
        return conn;
    }

    /** Reads one frame from a connection. Unknown tags are ignored, as a tolerant peer would. */
    public receive(conn: Conn, text: string): void {
        let frame: { Type?: unknown; Data?: Record<string, unknown> };
        try {
            frame = JSON.parse(text) as typeof frame;
        } catch {
            return;
        }
        const data = (frame.Data ?? {}) as Record<string, unknown>;
        const of = <T>(key: string): T => data[key] as T;
        switch (frame.Type) {
            case 'Hello':
                this.hello(conn, data);
                return;
            case 'Leave':
                this.leave(conn);
                return;
            case 'Pong':
                return;
            case 'Resync':
                this.to(conn, { Type: 'Snapshot', Data: { Snapshot: this.snapshot() } });
                return;
            case 'TimeRequest': {
                const received = this.wireNow();
                this.to(conn, {
                    Type: 'TimeReply',
                    Data: { Sent: of<WireTime>('Sent'), Received: received, Replied: this.wireNow() },
                });
                return;
            }
            case 'SetName':
                this.rename(conn, String(data['Name']));
                return;
            case 'SetRoomName': {
                const wanted = String(data['Name']).trim();
                this.name = wanted === '' ? null : wanted;
                this.broadcast({ Type: 'Snapshot', Data: { Snapshot: this.snapshot() } });
                return;
            }
            case 'PickFiles':
                this.relayPick(conn);
                return;
            case 'AddEntries':
                this.add(conn, of<readonly Record<string, unknown>[]>('Entries'));
                return;
            case 'RemoveEntry':
                this.remove(conn, of<EntryId>('Entry'));
                return;
            case 'MoveEntry':
                this.moveEntry(of<EntryId>('Entry'), Number(data['To']));
                return;
            case 'Play':
                this.play(of<EntryId>('Entry'), (data['From'] ?? null) as ContentTicks | null);
                return;
            case 'Pause':
                this.pause();
                return;
            case 'Resume':
                this.resume();
                return;
            case 'Seek':
                this.seek(of<ContentTicks>('Position'));
                return;
            case 'Say':
                this.say(conn, String(data['Text']));
                return;
            case 'Declare':
                this.declare(conn, { Entry: of<EntryId>('Entry'), Path: String(data['Path']) });
                return;
            default:
                return;
        }
    }

    /** A connection went away. Detaching recomputes presence; nothing is marked by hand. */
    public close(conn: Conn): void {
        this.conns.delete(conn.id);
        const member = conn.member === null ? undefined : this.members.get(conn.member);
        if (member !== undefined) {
            // Only the current connection of its kind detaches: a socket that was already
            // replaced detaches nothing, so reconnecting never flickers to `Abandoned`.
            let changed = false;
            if (member.room === conn.id) {
                member.room = null;
                changed = true;
            }
            if (member.agent === conn.id) {
                member.agent = null;
                changed = true;
            }
            if (changed) {
                if (!this.isHere(member)) this.narrate('room.memberAbandoned');
                this.broadcast({ Type: 'MemberChanged', Data: { Member: this.wireMember(member) } });
                this.elect();
            }
        }
        this.noteVacancy();
    }

    /** Sends a `Ping` on every connection, as the coordinator does every ten seconds. */
    public ping(): void {
        for (const conn of this.conns.values()) this.to(conn, { Type: 'Ping' });
    }

    /** Sends the whole truth to everybody, as the coordinator does every five seconds. */
    public broadcastSnapshot(): void {
        this.broadcast({ Type: 'Snapshot', Data: { Snapshot: this.snapshot() } });
    }

    /** Whether the room should be wiped, and why it would be. */
    public vacancy(): Vacancy {
        // Occupied always wins: somebody arriving makes the record irrelevant rather than
        // contradicting it.
        //
        // Reachability is a real connection, not the `Presence` the roster shows. The invented
        // companions are drawn as present so the demo room is not empty, and they are no more
        // reachable than a painting: if they counted, the room could never end.
        for (const conn of this.conns.values()) if (conn.member !== null) return 'occupied';
        if (this.closedAt !== null) return 'closed';
        return 'abandoned';
    }

    /**
     * Whether the room is over.
     *
     * Closed is immediate, because somebody said they were done. Abandoned waits, because
     * nobody said anything and the router may yet come back.
     */
    public isOver(): boolean {
        const vacancy = this.vacancy();
        if (vacancy === 'occupied') return false;
        if (vacancy === 'closed') return true;
        return this.abandonedSince !== null && this.now() - this.abandonedSince >= this.settleMs;
    }

    /**
     * Pretends somebody picked a file in their desktop's dialog.
     *
     * The room cannot ask for this over the wire — there is no frame for it — so in
     * development it arrives as an HTTP call and comes out here as the `AddEntries` the agent
     * would have sent.
     */
    public pretendPick(member: MemberId | null): boolean {
        const who = member ?? this.firstMember;
        if (who === null) return false;
        const file = PICKABLE[this.picked % PICKABLE.length];
        this.picked += 1;
        if (file === undefined) return false;
        const id = `e-${this.nextEntry++}` as EntryId;
        this.details.set(id, {
            Id: id,
            Title: file.title,
            Duration: file.duration,
            QuickHash: file.quickHash,
            Thumbnail: null,
            AddedBy: who,
            Alignable: false,
            Holders: [
                {
                    Member: who,
                    Holding: 'Exact',
                    Map: { Scale: 1, Offset: contentTicks(0) },
                    Path: file.path,
                    Manual: null,
                },
            ],
        });
        this.order = [...this.order, id];
        this.playlistChanged();
        return true;
    }

    /** Makes one of the invented people say something, so the chat has something in it. */
    public pretendSay(member: MemberId, text: string): void {
        const line: ChatLine = { From: member, Text: text, At: this.wireNow() };
        this.chat = [...this.chat, line].slice(-CHAT_KEPT);
        this.broadcast({ Type: 'Said', Data: { Line: line } });
    }

    /**
     * Makes one of the invented people drop out or come back.
     *
     * Worth exercising: an `Abandoned` member keeps their place and their copies, and the
     * playlist's colours must not change when somebody's wifi does.
     */
    public pretendPresence(member: MemberId, here: boolean): void {
        const who = this.members.get(member);
        if (who === undefined) return;
        const was = this.isHere(who);
        who.agent = here ? -1 : null;
        if (was !== here) this.narrate(here ? 'room.memberReturned' : 'room.memberAbandoned');
        this.broadcast({ Type: 'MemberChanged', Data: { Member: this.wireMember(who) } });
        this.elect();
        this.noteVacancy();
    }

    /**
     * Passes a request for the file dialog to the same member's agent, and to nobody else.
     *
     * The coordinator does exactly this: the room half asks, the agent half answers with
     * `AddEntries`. A member with no agent attached gets nothing, because there is nothing to
     * ask. This stub then pretends somebody picked something, which is the agent's part.
     */
    private relayPick(conn: Conn): void {
        if (conn.member === null) return;
        const agent = [...this.conns.values()].find(
            (c) => c.kind === 'Agent' && c.member === conn.member,
        );
        if (agent === undefined) return;
        this.to(agent, { Type: 'Pick' });
        this.pretendPick(conn.member);
    }

    /** Who the most recent room attachment belongs to, for the stub's pretend file dialog. */
    public lastRoomMember(): MemberId | null {
        let latest: Conn | null = null;
        for (const conn of this.conns.values()) {
            if (conn.kind !== 'Room' || conn.member === null) continue;
            if (latest === null || conn.id > latest.id) latest = conn;
        }
        return latest?.member ?? this.firstMember;
    }

    /** The room as anybody in it sees it. The same for everybody: no colours, only holders. */
    public snapshot(): RoomSnapshot {
        return {
            Room: this.id,
            Name: this.name,
            Members: [...this.members.values()].map((m) => this.wireMember(m)),
            Entries: [...this.order],
            Details: this.order
                .map((id) => this.details.get(id))
                .filter((d): d is EntryInfo => d !== undefined),
            Leader: this.leader,
            Playback: this.playback,
            Chat: [...this.chat],
            Now: this.wireNow(),
        };
    }

    // ── the frames ────────────────────────────────────────────────────────────────────────

    private hello(conn: Conn, data: Record<string, unknown>): void {
        if (String(data['Room']) !== this.token) {
            this.reject(conn, 'UnknownRoom');
            return;
        }
        const kind: AttachmentKind = data['Kind'] === 'Agent' ? 'Agent' : 'Room';
        const offered = (data['Member'] ?? null) as MemberId | null;
        // A known member is honoured when the room still holds it, and otherwise treated as a
        // new join that happens to know an old name.
        const known = offered === null ? undefined : this.members.get(offered);
        const returning = known !== undefined && !this.isHere(known);
        const member = known ?? this.mint(data['Name'] === undefined ? null : String(data['Name']));

        conn.kind = kind;
        conn.member = member.id;
        // At most one attachment of each kind: a second tab replaces, never adds.
        const displaced = kind === 'Room' ? member.room : member.agent;
        if (kind === 'Room') member.room = conn.id;
        else member.agent = conn.id;
        if (displaced !== null && displaced !== conn.id) {
            const old = this.conns.get(displaced);
            if (old !== undefined) {
                this.to(old, { Type: 'Rejected', Data: { Reason: 'Superseded' } });
                this.conns.delete(displaced);
                old.sink.close();
            }
        }

        this.to(conn, {
            Type: 'Welcome',
            Data: { Member: member.id, Attachment: conn.id, Snapshot: this.snapshot() },
        });
        if (known === undefined) this.narrate('room.memberJoined');
        else if (returning) this.narrate('room.memberReturned');
        this.broadcast({ Type: 'MemberChanged', Data: { Member: this.wireMember(member) } });
        this.abandonedSince = null;
        this.closedAt = null;
        this.elect();
    }

    private leave(conn: Conn): void {
        const member = conn.member === null ? null : this.members.get(conn.member);
        if (member === null || member === undefined) return;
        member.left = true;
        this.members.delete(member.id);
        for (const id of [member.room, member.agent]) {
            if (id === null) continue;
            const other = this.conns.get(id);
            this.conns.delete(id);
            if (other !== undefined && other.id !== conn.id) other.sink.close();
        }
        this.conns.delete(conn.id);
        this.narrate('room.memberLeft');
        this.broadcast({ Type: 'MemberGone', Data: { Member: member.id } });
        this.elect();
        // The last reachable member pressed leave, so the room is over at once: somebody said
        // so. It does not need the roster to be empty.
        if (this.vacancy() !== 'occupied') this.closedAt = this.now();
    }

    private rename(conn: Conn, name: string): void {
        const member = conn.member === null ? undefined : this.members.get(conn.member);
        if (member === undefined || name.trim() === '') return;
        member.name = name.trim().slice(0, 48);
        this.broadcast({ Type: 'MemberChanged', Data: { Member: this.wireMember(member) } });
    }

    private add(conn: Conn, entries: readonly Record<string, unknown>[] | undefined): void {
        if (!Array.isArray(entries)) return;
        const who = conn.member ?? this.firstMember;
        if (who === null) return;
        for (const raw of entries) {
            const id = `e-${this.nextEntry++}` as EntryId;
            this.details.set(id, {
                Id: id,
                Title: String(raw['Title']),
                Duration: Number(raw['Duration']) as ContentTicks,
                QuickHash: String(raw['QuickHash']),
                Thumbnail: (raw['Thumbnail'] ?? null) as EntryInfo['Thumbnail'],
                AddedBy: who,
                Alignable: false,
                Holders: [
                    {
                        Member: who,
                        Holding: 'Exact',
                        Map: { Scale: 1, Offset: contentTicks(0) },
                        Manual: null,
                        Path: String(raw['Path']),
                    },
                ],
            });
            this.order = [...this.order, id];
        }
        this.playlistChanged();
    }

    private remove(conn: Conn, entry: EntryId): void {
        if (!this.details.has(entry)) {
            this.reject(conn, 'UnknownEntry');
            return;
        }
        this.details.delete(entry);
        this.order = this.order.filter((id) => id !== entry);
        if (this.playback.State !== 'Idle' && this.playback.Entry === entry) {
            this.playback = { State: 'Idle' };
            this.broadcast({ Type: 'Act', Data: { Command: 'Stop' } });
        }
        this.playlistChanged();
    }

    private moveEntry(entry: EntryId, to: number): void {
        const from = this.order.indexOf(entry);
        if (from === -1) return;
        const rest = this.order.filter((id) => id !== entry);
        const at = Math.max(0, Math.min(rest.length, to));
        this.order = [...rest.slice(0, at), entry, ...rest.slice(at)];
        this.playlistChanged();
    }

    private play(entry: EntryId, from: ContentTicks | null): void {
        if (!this.details.has(entry)) return;
        const position = from ?? contentTicks(0);
        const at = this.wireNow();
        this.playback = { State: 'Playing', Entry: entry, Position: position, At: at };
        this.broadcast({ Type: 'Act', Data: { Command: 'Play', Entry: entry, Position: position, At: at } });
        this.elect();
    }

    private pause(): void {
        if (this.playback.State === 'Idle') return;
        const position = this.positionNow();
        this.playback = { State: 'Paused', Entry: this.playback.Entry, Position: position };
        this.broadcast({
            Type: 'Act',
            Data: { Command: 'Pause', Entry: this.playback.Entry, Position: position },
        });
    }

    private resume(): void {
        if (this.playback.State === 'Idle' || this.playback.State === 'Playing') return;
        const at = this.wireNow();
        const { Entry, Position } = this.playback;
        this.playback = { State: 'Playing', Entry, Position, At: at };
        this.broadcast({ Type: 'Act', Data: { Command: 'Play', Entry, Position, At: at } });
    }

    private seek(position: ContentTicks): void {
        if (this.playback.State === 'Idle') return;
        const entry = this.playback.Entry;
        const at = this.wireNow();
        this.playback =
            this.playback.State === 'Paused'
                ? { State: 'Paused', Entry: entry, Position: position }
                : { State: 'Playing', Entry: entry, Position: position, At: at };
        this.broadcast({ Type: 'Act', Data: { Command: 'Seek', Entry: entry, Position: position, At: at } });
    }

    private say(conn: Conn, text: string): void {
        if (conn.member === null || text.trim() === '') return;
        const line: ChatLine = { From: conn.member, Text: text.slice(0, 500), At: this.wireNow() };
        this.chat = [...this.chat, line].slice(-CHAT_KEPT);
        this.broadcast({ Type: 'Said', Data: { Line: line } });
    }

    private declare(conn: Conn, data: { Entry: EntryId; Path: string }): void {
        const entry = this.details.get(data.Entry);
        if (entry === undefined || conn.member === null) return;
        const holder: Holder = {
            Member: conn.member,
            Holding: 'Exact',
            Map: { Scale: 1, Offset: contentTicks(0) },
            Manual: null,
            Path: String(data.Path),
        };
        const holders = entry.Holders.some((h) => h.Member === holder.Member)
            ? entry.Holders.map((h) => (h.Member === holder.Member ? holder : h))
            : [...entry.Holders, holder];
        this.details.set(entry.Id, { ...entry, Holders: holders });
        this.broadcast({ Type: 'SourceStatus', Data: { Entry: entry.Id, Holder: holder } });
    }

    // ── the bits in between ───────────────────────────────────────────────────────────────

    private mint(suggested: string | null): StubMember {
        const id = `m-${this.nextMember++}` as MemberId;
        const member: StubMember = {
            id,
            // The name the client offered, which is what `Hello.Name` is for: the room knows
            // which language the person reads and the coordinator does not.
            name: suggested === null || suggested.trim() === '' ? `Guest ${this.nextMember - 1}` : suggested.trim(),
            room: null,
            agent: null,
            score: 100,
            rttMs: 0,
            buffering: false,
            onBattery: false,
            driftMs: 0,
            manualToleranceMs: null,
            left: false,
        };
        this.members.set(id, member);
        this.firstMember ??= id;
        // Everybody who joins the furnished room is given the copies it says they have, so the
        // five availability cases hold however many people turn up.
        this.adopt(id);
        return member;
    }

    /** Gives a newly minted member the copies the invented playlist says they have. */
    private adopt(member: MemberId): void {
        for (const fixture of ENTRIES) {
            const entry = this.details.get(fixture.id);
            if (entry === undefined) continue;
            const next: EntryInfo = {
                ...entry,
                AddedBy: entry.AddedBy === ('you' as MemberId) ? member : entry.AddedBy,
                Holders:
                    fixture.you === null
                        ? entry.Holders
                        : [
                              ...entry.Holders,
                              {
                                  Member: member,
                                  Holding: fixture.you.holding,
                                  Map: { Scale: 1, Offset: contentTicks(0) },
                                  Path: fixture.you.path,
                                  Manual: null,
                              },
                          ],
            };
            this.details.set(fixture.id, next);
        }
    }

    private furnish(): void {
        for (const companion of COMPANIONS) {
            this.members.set(companion.id, {
                id: companion.id as MemberId,
                name: companion.name,
                room: null,
                agent: -1,
                score: companion.score,
                driftMs: 0,
                manualToleranceMs: null,
                rttMs: companion.rttMs,
                buffering: false,
                onBattery: companion.onBattery,
                left: false,
            });
        }
        for (const fixture of ENTRIES) this.details.set(fixture.id, this.entryOf(fixture));
        this.order = ENTRIES.map((e) => e.id as EntryId);
        this.nextEntry = ENTRIES.length + 1;
    }

    private entryOf(fixture: FixtureEntry): EntryInfo {
        return {
            Id: fixture.id as EntryId,
            Title: fixture.title,
            Duration: fixture.duration,
            QuickHash: fixture.quickHash,
            Thumbnail: null,
            AddedBy: fixture.addedBy as MemberId,
            Alignable: fixture.alignable,
            Holders: fixture.holders.map((h) => ({
                Member: h.member as MemberId,
                Holding: h.holding,
                Map:
                    h.holding === 'Exact'
                        ? { Scale: 1, Offset: contentTicks(0) }
                        : h.holding === 'Aligned'
                          ? { Scale: 25 / 23.976, Offset: contentTicks(-32_500_000) }
                          : null,
                Path: h.path,
                Manual: null,
            })),
        };
    }

    private isHere(member: StubMember): boolean {
        return member.room !== null || member.agent !== null;
    }

    private wireMember(member: StubMember): MemberInfo {
        return {
            Id: member.id,
            Name: member.name,
            // Derived, never stored: a boolean somebody has to remember to clear is how a
            // ghost is born.
            Presence: this.isHere(member) ? 'Here' : 'Abandoned',
            DriftMs: member.driftMs,
            ManualToleranceMs: member.manualToleranceMs,
            Smooth: false,
            HasAgent: member.agent !== null,
            Score: member.score,
            RttMs: member.rttMs,
            ToleranceMs: Math.max(150 + member.rttMs, member.manualToleranceMs ?? 0),
            Buffering: member.buffering,
            OnBattery: member.onBattery,
        };
    }

    private elect(): void {
        const eligible = [...this.members.values()]
            .filter((m) => this.isHere(m) && m.agent !== null)
            .sort((a, b) => b.score - a.score);
        const best = eligible[0] ?? null;
        if (best === null) {
            if (this.leader !== null) {
                this.leader = null;
                this.broadcast({ Type: 'LeaderChanged', Data: { Leader: null } });
            }
            return;
        }
        if (this.leader?.Member === best.id) return;
        this.epoch += 1;
        this.leader = {
            Member: best.id,
            Epoch: this.epoch,
            Reason: this.leader === null ? 'initial' : 'better-candidate',
            Since: this.wireNow(),
        };
        this.broadcast({ Type: 'LeaderChanged', Data: { Leader: this.leader } });
    }

    private noteVacancy(): void {
        if (this.vacancy() === 'abandoned' && this.abandonedSince === null) {
            this.abandonedSince = this.now();
        }
    }

    /** One line in the chat, as a catalogue key: the room narrates its own losses. */
    private narrate(key: string): void {
        const line: ChatLine = { From: null, Text: key, At: this.wireNow() };
        this.chat = [...this.chat, line].slice(-CHAT_KEPT);
        this.broadcast({ Type: 'Said', Data: { Line: line } });
    }

    private playlistChanged(): void {
        this.broadcast({
            Type: 'PlaylistChanged',
            Data: {
                Entries: [...this.order],
                Details: this.order
                    .map((id) => this.details.get(id))
                    .filter((d): d is EntryInfo => d !== undefined),
            },
        });
    }

    private positionNow(): ContentTicks {
        if (this.playback.State !== 'Playing') {
            return this.playback.State === 'Idle' ? contentTicks(0) : this.playback.Position;
        }
        const elapsed = Math.max(0, this.wireNow() - this.playback.At) * TICKS_PER_MS;
        return contentTicks(this.playback.Position + elapsed);
    }

    private reject(conn: Conn, reason: Rejection): void {
        this.to(conn, { Type: 'Rejected', Data: { Reason: reason } });
    }

    private wireNow(): WireTime {
        return Math.round(this.now());
    }

    private to(conn: Conn, frame: ServerFrame): void {
        conn.sink.send(encodeServerFrame(frame));
    }

    private broadcast(frame: ServerFrame): void {
        const text = encodeServerFrame(frame);
        for (const conn of this.conns.values()) conn.sink.send(text);
    }
}
