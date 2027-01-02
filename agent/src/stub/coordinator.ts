/**
 * A stub coordinator: enough of a room for a client to be developed and tested against.
 *
 * **It is not the coordinator.** The real one is Rust, it lives in `coordinator/`, and every
 * decision belongs to it: the election with its hysteresis and epochs, the scoring, the
 * correlation of audio features, the room's lifetime. What is here is the smallest thing that
 * speaks the wire correctly, so that an agent (and the room in the browser) can be exercised
 * before the server exists. Where it has to choose, it chooses the dullest possible thing and
 * says so.
 *
 * What it does honour, because a client that gets these wrong is broken:
 *
 * - `Hello` is idempotent, and a member id it still holds gives the same place back;
 * - a second connection of the same kind replaces the first rather than adding a member;
 * - an id from another room is not honoured;
 * - commands carry no epoch — the room is the authority — and a heartbeat at a stale epoch is
 *   answered with `Rejected { StaleEpoch }`;
 * - `Play` announces the moment it starts, and that moment is what a client schedules against;
 * - an entry is not `alignable` until its feature track has been uploaded.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import {
    decodeClientFrame,
    encode,
    ProtocolError,
    type AttachmentKind,
    type ChatLine,
    type ClientFrame,
    type EntryId,
    type EntryInfo,
    type Holder,
    type Holding,
    type MemberId,
    type MemberInfo,
    type Playback,
    type RoomSnapshot,
    type ServerFrame,
} from '../proto.ts';
import { contentTicks, TICKS_PER_MS, type ContentTicks, type SourceMap } from '../ticks.ts';

/** `core::source::MAX_ATTEMPTS`: after this many measurements with nothing in them, it gives up. */
const MAX_ALIGNMENT_ATTEMPTS = 3;

/**
 * `core::source::SCALES`: the frame-rate conversions a copy of the same film is allowed to be
 * off by, so a PAL transfer running four per cent short is still recognised as the same film.
 */
const SCALES = [1, 25 / 23.976, 23.976 / 25, 24 / 23.976, 23.976 / 24, 25 / 24] as const;
import { accept, type WsConnection } from './ws.ts';

export interface StubOptions {
    port?: number;
    host?: string;
    roomId?: string;
    token?: string;
    /** How often every attachment is pinged. 0 turns pinging off, which tests usually want. */
    pingMs?: number;
    /** How often a `Sync` goes out while the room is playing. 0 turns it off. */
    syncMs?: number;
    /** How long after a `Play` is asked for it actually starts. */
    leadMs?: number;
    /**
     * What a correlation would have answered. The stub decodes nothing and correlates nothing:
     * it hands back whatever this says, so a test can describe a PAL copy without having one.
     */
    align?(sample: { entry: EntryId; localStartTicks: number; features: number[] }): SourceMap | null;
    onLog?(message: string): void;
}

interface Attachment {
    id: number;
    kind: AttachmentKind;
    connection: WsConnection;
    member: MemberId;
}

interface Member {
    id: MemberId;
    name: string;
    attachments: Map<AttachmentKind, Attachment>;
    rttMs: number;
    jitterMs: number;
    onBattery: boolean;
    buffering: boolean;
    /** Their own measurement, relayed: positive is ahead. */
    driftMs: number;
    toleranceMs: number;
    /** What they asked to put up with, if they asked; the real coordinator clamps it. */
    manualToleranceMs: number | null;
    smooth: boolean;
}

interface Entry {
    info: EntryInfo;
    /** Whether the feature track has arrived. */
    track: Float32Array | null;
}

export interface Stub {
    readonly socketUrl: string;
    readonly baseUrl: string;
    readonly token: string;
    readonly roomId: string;
    /** The invite link, which is all a client needs. */
    readonly link: string;
    snapshot(): RoomSnapshot;
    /** Everything a client has sent, in order, for a test to assert on. */
    readonly received: Array<{ member: MemberId | null; frame: ClientFrame }>;
    /** Pretends somebody in the browser pressed play. */
    play(entry: EntryId, from?: ContentTicks): void;
    pause(): void;
    resume(): void;
    seek(position: ContentTicks): void;
    /**
     * Pretends the room moved this member's copy to another state.
     *
     * The real coordinator does this on its own clock — a minute per attempt, three attempts,
     * then the copy is incompatible — which is far too slow for a test to sit through.
     */
    setHolding(entry: EntryId, member: MemberId, holding: Holding): void;
    /**
     * Takes a member off an entry's holders without a word, which is what the coordinator does
     * with a copy it decides is incompatible: there is no `Holding` for that, so the holder
     * simply is not there.
     */
    forget(entry: EntryId, member: MemberId): void;
    /** Pretends the room elected this member. */
    electLeader(member: MemberId | null): void;
    /** Pretends the room said something. */
    narrate(text: string, about?: MemberId | null): void;
    /**
     * Pretends this member's browser half pressed Add videos.
     *
     * Goes to the agent half of that member and to nobody else: another member's agent would
     * be a way to open a file dialog on somebody else's machine.
     */
    pick(member: MemberId): void;
    /** Drops a member's attachment without them leaving: a dropped wifi. */
    dropAttachment(member: MemberId, kind: AttachmentKind): void;
    close(): Promise<void>;
}

export async function startStub(options: StubOptions = {}): Promise<Stub> {
    const roomId = options.roomId ?? 'r-stub';
    const token = options.token ?? 'tok-stub';
    const pingMs = options.pingMs ?? 0;
    const syncMs = options.syncMs ?? 0;
    const leadMs = options.leadMs ?? 120;
    const log = options.onLog ?? (() => {});

    const members = new Map<MemberId, Member>();
    const attachments = new Map<number, Attachment>();
    const entries: EntryId[] = [];
    const details = new Map<EntryId, Entry>();
    const thumbnails = new Map<string, Buffer>();
    const chat: ChatLine[] = [];
    const received: Array<{ member: MemberId | null; frame: ClientFrame }> = [];
    let playback: Playback = { State: 'Idle' };
    let leader: { member: MemberId; epoch: number; since: number } | null = null;
    let nextAttachment = 1;
    let nextMember = 1;
    let roomName: string | null = null;
    /** The latest sample each member sent for each entry, kept until it is used or replaced. */
    const samples = new Map<string, { localStartTicks: number; features: number[] }>();
    /** The measurements that began before their sample arrived, as the coordinator's do. */
    const awaiting = new Set<string>();
    /** How many measurements of each copy have come back with nothing. */
    const attempts = new Map<string, number>();
    const sampleKey = (member: MemberId, entry: EntryId): string => `${member}\u0000${entry}`;
    let nextEntry = 1;
    let nextThumb = 1;
    let epoch = 0;

    const now = (): number => Date.now();

    // ---------- the snapshot ----------

    const memberInfo = (member: Member): MemberInfo => ({
        Id: member.id,
        Name: member.name,
        Presence: member.attachments.size > 0 ? 'Here' : 'Abandoned',
        HasAgent: member.attachments.has('Agent'),
        Score: 100 - member.rttMs - (member.onBattery ? 10 : 0),
        RttMs: member.rttMs,
        ToleranceMs: Math.max(member.toleranceMs, member.manualToleranceMs ?? 0),
        ManualToleranceMs: member.manualToleranceMs,
        Smooth: member.smooth,
        Buffering: member.buffering,
        OnBattery: member.onBattery,
        DriftMs: member.driftMs,
    });

    const snapshot = (): RoomSnapshot => ({
        Room: roomId,
        Name: roomName,
        Members: [...members.values()].map(memberInfo),
        Entries: [...entries],
        Details: entries.map(id => (details.get(id) as Entry).info),
        Leader: leader
            ? { Member: leader.member, Epoch: leader.epoch, Reason: 'initial', Since: leader.since }
            : null,
        Playback: playback,
        Chat: chat.slice(-200),
        Now: now(),
    });

    // ---------- sending ----------

    const sendTo = (attachment: Attachment, frame: ServerFrame): void => {
        attachment.connection.send(encode(frame));
    };

    const broadcast = (frame: ServerFrame): void => {
        for (const attachment of attachments.values()) sendTo(attachment, frame);
    };

    const sendToMember = (id: MemberId, frame: ServerFrame): void => {
        const member = members.get(id);
        if (!member) return;
        for (const attachment of member.attachments.values()) sendTo(attachment, frame);
    };

    const entryChanged = (id: EntryId): void => {
        const entry = details.get(id);
        if (entry) broadcast({ Type: 'EntryChanged', Data: { Entry: entry.info } });
    };

    const playlistChanged = (): void => {
        broadcast({
            Type: 'PlaylistChanged',
            Data: { Entries: [...entries], Details: entries.map(id => (details.get(id) as Entry).info) },
        });
    };

    // The room's own lines are the ones with no `From`. Who they are about goes in `About`,
    // which is the only slot their text has, so a member cannot put words in the room's mouth.
    const narrate = (text: string, about: MemberId | null = null): void => {
        const line: ChatLine = { From: null, Text: text, About: about, At: now() };
        chat.push(line);
        broadcast({ Type: 'Said', Data: { Line: line } });
    };

    /**
     * Measures a copy, or waits for the sample it needs.
     *
     * The stub decodes nothing and correlates nothing: it hands the sample to `align` and
     * believes the answer. What it does faithfully is the *order* — a measurement may begin
     * with no sample in hand, in which case it waits for one rather than failing, which is the
     * whole reason an agent has to volunteer samples.
     */
    /**
     * Whether two copies are plausibly the same film, by length alone.
     *
     * The same rule as `core::source::duration_matches`: within 2 % or ten seconds, whichever
     * is kinder, or within 1 % once one of the usual frame-rate conversions is allowed for.
     */
    const durationMatches = (declared: number, reference: number): boolean => {
        if (declared <= 0 || reference <= 0) return false;
        if (Math.abs(declared - reference) <= Math.max(0.02 * reference, 10 * 1000 * TICKS_PER_MS)) {
            return true;
        }
        return SCALES.some(scale => Math.abs(declared * scale - reference) <= 0.01 * reference);
    };

    const correlate = (entryId: EntryId, member: MemberId): void => {
        const entry = details.get(entryId);
        const holder = entry && holderFor(entry, member);
        if (!entry || !holder) return;
        const sample = samples.get(sampleKey(member, entryId));
        if (!entry.track || !sample) {
            awaiting.add(sampleKey(member, entryId));
            return;
        }
        const path = holder.Path;
        setHolder(entryId, { Member: member, Holding: 'Aligning', Map: null, Path: path, Manual: null,});
        // `null` from the hook means measured and found nothing, which is a different thing
        // from there being no hook at all. `??` would quietly turn the first into the second.
        const found: SourceMap | null = options.align
            ? options.align({
                  entry: entryId,
                  localStartTicks: sample.localStartTicks,
                  features: sample.features,
              })
            : { Scale: 1, Offset: contentTicks(0) };
        // The real coordinator correlates on a worker and answers when it is done; a stub
        // answers on the next turn of the loop, which is close enough to not now.
        setImmediate(() => {
            if (!details.has(entryId) || !members.has(member)) return;
            if (found === null) {
                // Measured and found nothing. The coordinator counts the attempt and comes back
                // to NeedsAlignment, which is where a fresh sample is wanted -- until the third,
                // after which it gives up and says so. Saying so is the point: the holder stays
                // on the entry as `AlignmentFailed` rather than disappearing from it.
                const key = sampleKey(member, entryId);
                const attempt = (attempts.get(key) ?? 0) + 1;
                attempts.set(key, attempt);
                const holding: Holding = attempt >= MAX_ALIGNMENT_ATTEMPTS ? 'AlignmentFailed' : 'NeedsAlignment';
                setHolder(entryId, { Member: member, Holding: holding, Map: null, Path: path, Manual: null,});
                return;
            }
            attempts.delete(sampleKey(member, entryId));
            setHolder(entryId, { Member: member, Holding: 'Aligned', Map: found, Path: path, Manual: null,});
        });
    };

    // ---------- who keeps the time ----------

    /**
     * The dullest election there is: the first member with an agent that holds what is playing.
     * The real coordinator scores, hesitates and cools down; this one does not pretend to.
     */
    const evaluateLeader = (): void => {
        const playingEntry = playback.State === 'Idle' ? null : playback.Entry;
        const eligible = [...members.values()].find(member => {
            if (!member.attachments.has('Agent')) return false;
            if (!playingEntry) return false;
            const entry = details.get(playingEntry);
            return entry?.info.Holders.some(h => h.Member === member.id) ?? false;
        });
        const wanted = eligible?.id ?? null;
        if (wanted === (leader?.member ?? null)) return;
        if (wanted === null) {
            leader = null;
            broadcast({ Type: 'LeaderChanged', Data: { Leader: null } });
            return;
        }
        epoch++;
        leader = { member: wanted, epoch, since: now() };
        broadcast({
            Type: 'LeaderChanged',
            Data: { Leader: { Member: wanted, Epoch: epoch, Reason: 'initial', Since: leader.since } },
        });
    };

    // ---------- playback ----------

    const startPlaying = (entry: EntryId, from: ContentTicks): void => {
        const at = now() + leadMs;
        playback = { State: 'Playing', Entry: entry, Position: from, At: at };
        evaluateLeader();
        broadcast({ Type: 'Act', Data: { Command: 'Play', Entry: entry, Position: from, At: at } });
    };

    const positionNow = (): ContentTicks => {
        if (playback.State === 'Playing') {
            return contentTicks(playback.Position + Math.max(0, now() - playback.At) * TICKS_PER_MS);
        }
        return playback.State === 'Idle' ? contentTicks(0) : playback.Position;
    };

    const pauseRoom = (): void => {
        if (playback.State === 'Idle') return;
        const position = positionNow();
        playback = { State: 'Paused', Entry: playback.Entry, Position: position };
        broadcast({ Type: 'Act', Data: { Command: 'Pause', Entry: playback.Entry, Position: position } });
    };

    const resumeRoom = (): void => {
        if (playback.State === 'Idle') return;
        startPlaying(playback.Entry, playback.Position);
    };

    const seekRoom = (position: ContentTicks): void => {
        if (playback.State === 'Idle') return;
        const at = now() + leadMs;
        const entry = playback.Entry;
        playback = { State: 'Waiting', Entry: entry, Position: position };
        broadcast({ Type: 'Act', Data: { Command: 'Seek', Entry: entry, Position: position, At: at } });
    };

    // ---------- holders ----------

    const holderFor = (entry: Entry, member: MemberId): Holder | null =>
        entry.info.Holders.find(h => h.Member === member) ?? null;

    const setHolder = (id: EntryId, holder: Holder): void => {
        const entry = details.get(id);
        if (!entry) return;
        const holders = entry.info.Holders.filter(h => h.Member !== holder.Member);
        holders.push(holder);
        entry.info = { ...entry.info, Holders: holders };
        sendToMember(holder.Member, { Type: 'SourceStatus', Data: { Entry: id, Holder: holder } });
        entryChanged(id);
    };

    // ---------- frames from clients ----------

    const onFrame = (attachment: Attachment, frame: ClientFrame): void => {
        received.push({ member: attachment.member, frame });
        const member = members.get(attachment.member);
        if (!member) {
            sendTo(attachment, { Type: 'Rejected', Data: { Reason: 'UnknownMember' } });
            return;
        }
        // A frame from a connection the member has already replaced changes nothing.
        if (member.attachments.get(attachment.kind)?.id !== attachment.id) {
            sendTo(attachment, { Type: 'Rejected', Data: { Reason: 'Superseded' } });
            return;
        }

        switch (frame.Type) {
            case 'Hello':
                // Idempotent: saying it twice changes nothing.
                sendTo(attachment, {
                    Type: 'Welcome',
                    Data: { Member: member.id, Attachment: attachment.id, Snapshot: snapshot() },
                });
                return;
            case 'Leave':
                members.delete(member.id);
                for (const [id, other] of attachments) {
                    if (other.member === member.id) attachments.delete(id);
                }
                broadcast({ Type: 'MemberGone', Data: { Member: member.id } });
                narrate('room.memberLeft', member.id);
                evaluateLeader();
                attachment.connection.close(1000, 'left');
                return;
            case 'Pong':
                return;
            case 'PickFiles': {
                // To the agent half of this member and to nobody else. Another member's agent
                // would be a way to open a dialog on somebody else's machine.
                const own = [...attachments.values()].find(
                    a => a.member === member.id && a.kind === 'Agent',
                );
                if (own) sendTo(own, { Type: 'Pick' });
                return;
            }
            case 'TimeRequest': {
                const receivedAt = now();
                sendTo(attachment, {
                    Type: 'TimeReply',
                    Data: { Sent: frame.Data.Sent, Received: receivedAt, Replied: now() },
                });
                return;
            }
            case 'Resync':
                sendTo(attachment, { Type: 'Snapshot', Data: { Snapshot: snapshot() } });
                return;
            case 'SetName':
                member.name = frame.Data.Name;
                broadcast({ Type: 'MemberChanged', Data: { Member: memberInfo(member) } });
                return;
            case 'SetRoomName':
                roomName = frame.Data.Name;
                broadcast({ Type: 'Snapshot', Data: { Snapshot: snapshot() } });
                return;
            case 'AddEntries': {
                for (const fresh of frame.Data.Entries) {
                    const id = `e${nextEntry++}`;
                    details.set(id, {
                        track: null,
                        info: {
                            Id: id,
                            Title: fresh.Title,
                            Duration: fresh.Duration,
                            QuickHash: fresh.QuickHash,
                            Thumbnail: fresh.Thumbnail,
                            AddedBy: member.id,
                            Alignable: false,
                            // Whoever brought it holds it, and their copy is the timeline.
                            Holders: [{ Member: member.id, Holding: 'Exact', Map: null, Path: fresh.Path, Manual: null,}],
                        },
                    });
                    entries.push(id);
                }
                playlistChanged();
                return;
            }
            case 'RemoveEntry': {
                const at = entries.indexOf(frame.Data.Entry);
                if (at < 0) {
                    sendTo(attachment, { Type: 'Rejected', Data: { Reason: 'UnknownEntry' } });
                    return;
                }
                entries.splice(at, 1);
                details.delete(frame.Data.Entry);
                playlistChanged();
                return;
            }
            case 'MoveEntry': {
                const at = entries.indexOf(frame.Data.Entry);
                if (at < 0) {
                    sendTo(attachment, { Type: 'Rejected', Data: { Reason: 'UnknownEntry' } });
                    return;
                }
                entries.splice(at, 1);
                entries.splice(Math.min(frame.Data.To, entries.length), 0, frame.Data.Entry);
                playlistChanged();
                return;
            }
            case 'Play':
                if (!details.has(frame.Data.Entry)) {
                    sendTo(attachment, { Type: 'Rejected', Data: { Reason: 'UnknownEntry' } });
                    return;
                }
                startPlaying(frame.Data.Entry, frame.Data.From ?? contentTicks(0));
                return;
            case 'Pause':
                pauseRoom();
                return;
            case 'Resume':
                resumeRoom();
                return;
            case 'Seek':
                seekRoom(frame.Data.Position);
                return;
            case 'Declare': {
                const entry = details.get(frame.Data.Entry);
                if (!entry) {
                    sendTo(attachment, { Type: 'Rejected', Data: { Reason: 'UnknownEntry' } });
                    return;
                }
                const same = entry.info.QuickHash === frame.Data.QuickHash;
                // Byte-identical needs no measuring; anything else has to be the same length
                // before its audio is worth decoding. A copy that is not is refused by name,
                // not dropped: the person is told it is not this film.
                const holding: Holding = same
                    ? 'Exact'
                    : durationMatches(frame.Data.Duration, entry.info.Duration)
                      ? 'NeedsAlignment'
                      : 'DurationMismatch';
                setHolder(frame.Data.Entry, {
                    Member: member.id,
                    Holding: holding,
                    Map: same ? { Scale: 1, Offset: contentTicks(0) } : null,
                    Path: frame.Data.Path,
                    Manual: null,
                });
                evaluateLeader();
                // A copy that needs aligning on an entry that already has a track: the room
                // begins measuring at once, which is what `core::begin_alignment` does.
                if (holding === 'NeedsAlignment' && entry.track) correlate(frame.Data.Entry, member.id);
                return;
            }
            case 'AlignmentSample': {
                const entry = details.get(frame.Data.Entry);
                if (!entry) {
                    sendTo(attachment, { Type: 'Rejected', Data: { Reason: 'UnknownEntry' } });
                    return;
                }
                if (!holderFor(entry, member.id)) return;
                // Kept, whatever state the copy is in, and the newest replaces the last: the
                // sample is not what starts a measurement, the room decides that, and it may
                // have decided before any sample arrived. The coordinator does exactly this.
                samples.set(sampleKey(member.id, frame.Data.Entry), {
                    localStartTicks: frame.Data.LocalStart,
                    features: frame.Data.Features,
                });
                if (awaiting.delete(sampleKey(member.id, frame.Data.Entry))) {
                    correlate(frame.Data.Entry, member.id);
                }
                return;
            }
            case 'SetManualOffset': {
                const entry = details.get(frame.Data.Entry);
                const existing = entry && holderFor(entry, member.id);
                if (!entry || !existing) {
                    sendTo(attachment, { Type: 'Rejected', Data: { Reason: 'UnknownEntry' } });
                    return;
                }
                setHolder(frame.Data.Entry, {
                    Member: member.id,
                    Holding: 'Aligned',
                    Map: { Scale: 1, Offset: frame.Data.Offset },
                    Path: existing.Path,
                    // The stub keeps no shift of its own; the real coordinator does.
                    Manual: null,
                });
                return;
            }
            case 'Heartbeat': {
                if (!leader || leader.member !== member.id || frame.Data.Epoch !== leader.epoch) {
                    sendTo(attachment, { Type: 'Rejected', Data: { Reason: 'StaleEpoch' } });
                    return;
                }
                if (playback.State === 'Playing' && frame.Data.IsPlaying) {
                    playback = {
                        State: 'Playing',
                        Entry: frame.Data.Entry,
                        Position: frame.Data.Position,
                        At: frame.Data.At,
                    };
                }
                return;
            }
            case 'SetTolerance': {
                // The stub keeps the wish and nothing else; the real coordinator bounds it and
                // keeps the larger of it and the measurement.
                member.manualToleranceMs = frame.Data.Ms;
                broadcast({ Type: 'MemberChanged', Data: { Member: memberInfo(member) } });
                return;
            }
            case 'SetSmooth': {
                member.smooth = frame.Data.On;
                broadcast({ Type: 'MemberChanged', Data: { Member: memberInfo(member) } });
                return;
            }
            case 'Report':
                member.rttMs = frame.Data.RttMs;
                member.jitterMs = frame.Data.JitterMs;
                member.onBattery = frame.Data.OnBattery;
                // Relayed, never computed: the member is the only one who can measure it.
                member.driftMs = frame.Data.DriftMs;
                broadcast({ Type: 'MemberChanged', Data: { Member: memberInfo(member) } });
                return;
            case 'Buffering':
                member.buffering = true;
                broadcast({ Type: 'MemberChanged', Data: { Member: memberInfo(member) } });
                return;
            case 'Ready':
                member.buffering = false;
                broadcast({ Type: 'MemberChanged', Data: { Member: memberInfo(member) } });
                return;
            case 'Say': {
                // Not `narrate`: a member's own line carries their id in `From`, which is what
                // tells a client to show it verbatim instead of looking it up in a catalogue.
                const line: ChatLine = {
                    From: member.id,
                    Text: frame.Data.Text,
                    About: null,
                    At: now(),
                };
                chat.push(line);
                broadcast({ Type: 'Said', Data: { Line: line } });
                return;
            }
        }
    };

    // ---------- connections ----------

    const onConnection = (connection: WsConnection): void => {
        let attachment: Attachment | null = null;

        connection.onMessage(text => {
            let frame: ClientFrame;
            try {
                frame = decodeClientFrame(text);
            } catch (err) {
                log(`unreadable frame: ${err instanceof ProtocolError ? err.message : String(err)}`);
                return;
            }

            if (attachment === null) {
                // The first frame on any connection must be Hello; anything else has no member.
                if (frame.Type !== 'Hello') {
                    connection.send(encode({ Type: 'Rejected', Data: { Reason: 'UnknownMember' } }));
                    return;
                }
                if (frame.Data.Room !== token) {
                    connection.send(encode({ Type: 'Rejected', Data: { Reason: 'UnknownRoom' } }));
                    connection.close(1008, 'unknown room');
                    return;
                }
                // An id this room still holds gives the same place back; one it has never heard
                // of — last night's room, or a wiped one — is not honoured.
                const claimed = frame.Data.Member;
                const revived = claimed !== null && members.has(claimed) ? members.get(claimed) : undefined;
                const member: Member = revived ?? {
                    id: `m-${nextMember++}`,
                    name: frame.Data.Name ?? 'somebody',
                    attachments: new Map(),
                    rttMs: 0,
                    jitterMs: 0,
                    onBattery: false,
                    buffering: false,
                    driftMs: 0,
                    toleranceMs: 250,
                    manualToleranceMs: null,
                    smooth: false,
                };
                if (!revived) {
                    members.set(member.id, member);
                    if (frame.Data.Name) member.name = frame.Data.Name;
                }

                // A second connection of the same kind replaces the first; it does not add a
                // member. Showing up twice is a shape this does not have.
                const previous = member.attachments.get(frame.Data.Kind);
                if (previous) {
                    attachments.delete(previous.id);
                    previous.connection.send(encode({ Type: 'Rejected', Data: { Reason: 'Superseded' } }));
                    previous.connection.close(1000, 'superseded');
                }

                attachment = {
                    id: nextAttachment++,
                    kind: frame.Data.Kind,
                    connection,
                    member: member.id,
                };
                member.attachments.set(frame.Data.Kind, attachment);
                attachments.set(attachment.id, attachment);

                received.push({ member: member.id, frame });
                connection.send(
                    encode({
                        Type: 'Welcome',
                        Data: { Member: member.id, Attachment: attachment.id, Snapshot: snapshot() },
                    }),
                );
                broadcast({ Type: 'MemberChanged', Data: { Member: memberInfo(member) } });
                if (!revived) narrate('room.memberJoined', member.id);
                else narrate('room.memberReturned', member.id);
                evaluateLeader();
                return;
            }

            onFrame(attachment, frame);
        });

        connection.onClose(() => {
            if (!attachment) return;
            const member = members.get(attachment.member);
            attachments.delete(attachment.id);
            if (member && member.attachments.get(attachment.kind)?.id === attachment.id) {
                member.attachments.delete(attachment.kind);
                // Nobody is collected by a timer: an unreachable member keeps its place.
                broadcast({ Type: 'MemberChanged', Data: { Member: memberInfo(member) } });
                if (member.attachments.size === 0) narrate('room.memberAbandoned', member.id);
                evaluateLeader();
            }
        });
    };

    // ---------- HTTP ----------

    const readBody = (request: IncomingMessage): Promise<Buffer> =>
        new Promise((resolve, reject) => {
            const chunks: Buffer[] = [];
            request.on('data', (chunk: Buffer) => chunks.push(chunk));
            request.once('end', () => resolve(Buffer.concat(chunks)));
            request.once('error', reject);
        });

    const onRequest = (request: IncomingMessage, response: ServerResponse): void => {
        const url = new URL(request.url ?? '/', 'http://stub');
        void (async () => {
            if (request.method === 'POST' && url.pathname === '/thumb') {
                const body = await readBody(request);
                const id = `t-${nextThumb++}`;
                thumbnails.set(id, body);
                // The same answer the coordinator gives: JSON, in the wire's own PascalCase.
                response.writeHead(200, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ Thumbnail: id }));
                return;
            }
            if (request.method === 'GET' && url.pathname.startsWith('/thumb/')) {
                const jpeg = thumbnails.get(decodeURIComponent(url.pathname.slice('/thumb/'.length)));
                if (!jpeg) {
                    response.writeHead(404).end();
                    return;
                }
                response.writeHead(200, { 'content-type': 'image/jpeg' });
                response.end(jpeg);
                return;
            }
            if (request.method === 'POST' && url.pathname.startsWith('/track/')) {
                const id = decodeURIComponent(url.pathname.slice('/track/'.length));
                const entry = details.get(id);
                if (!entry) {
                    response.writeHead(404).end();
                    return;
                }
                const body = await readBody(request);
                const features = new Float32Array(body.length / 4);
                for (let i = 0; i < features.length; i++) features[i] = body.readFloatLE(i * 4);
                entry.track = features;
                // Now, and only now, anybody with another rip can be measured against it.
                entry.info = { ...entry.info, Alignable: true };
                entryChanged(id);
                // `core` begins aligning every copy that needs it the moment the entry becomes
                // alignable, whether or not a sample exists. That is the behaviour the agent
                // has to keep up with, so the stub does it too.
                for (const holder of entry.info.Holders) {
                    if (holder.Holding === 'NeedsAlignment') correlate(id, holder.Member);
                }
                // 204, as the coordinator answers: there is nothing to say, and the room will
                // announce the entry's new state itself.
                response.writeHead(204).end();
                return;
            }
            response.writeHead(404).end();
        })().catch(err => {
            log(`http: ${String(err)}`);
            if (!response.headersSent) response.writeHead(500).end();
        });
    };

    const server: Server = createServer(onRequest);
    server.on('upgrade', (request: IncomingMessage, socket: Duplex) => {
        const url = new URL(request.url ?? '/', 'http://stub');
        if (url.pathname !== '/ws') {
            socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
            return;
        }
        const connection = accept(request, socket);
        if (connection) onConnection(connection);
    });

    await new Promise<void>(resolve => server.listen(options.port ?? 0, options.host ?? '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    const authority = `${options.host ?? '127.0.0.1'}:${address.port}`;

    const pinger = pingMs > 0 ? setInterval(() => broadcast({ Type: 'Ping' }), pingMs) : null;
    const syncer =
        syncMs > 0
            ? setInterval(() => {
                  if (playback.State !== 'Playing') return;
                  broadcast({
                      Type: 'Act',
                      Data: {
                          Command: 'Sync',
                          Entry: playback.Entry,
                          Position: positionNow(),
                          At: now(),
                      },
                  });
              }, syncMs)
            : null;
    pinger?.unref?.();
    syncer?.unref?.();

    return {
        socketUrl: `ws://${authority}/ws?room=${encodeURIComponent(token)}`,
        baseUrl: `http://${authority}`,
        link: `ws://${authority}/ws?room=${encodeURIComponent(token)}`,
        token,
        roomId,
        received,
        snapshot,
        play: (entry, from) => startPlaying(entry, from ?? contentTicks(0)),
        pause: pauseRoom,
        resume: resumeRoom,
        seek: seekRoom,
        electLeader(member) {
            if (member === null) {
                leader = null;
                broadcast({ Type: 'LeaderChanged', Data: { Leader: null } });
                return;
            }
            epoch++;
            leader = { member, epoch, since: now() };
            broadcast({
                Type: 'LeaderChanged',
                Data: {
                    Leader: { Member: member, Epoch: epoch, Reason: 'better-candidate', Since: leader.since },
                },
            });
        },
        forget(entry, member) {
            const found = details.get(entry);
            if (!found) return;
            found.info = {
                ...found.info,
                Holders: found.info.Holders.filter(h => h.Member !== member),
            };
            entryChanged(entry);
        },
        setHolding(entry, member, holding) {
            const found = details.get(entry);
            const holder = found?.info.Holders.find(h => h.Member === member);
            if (!found || !holder) return;
            if (holding === 'Aligning') {
                // What the coordinator actually does: begin measuring, with or without a
                // sample in hand, and wait for one if there is none.
                correlate(entry, member);
                return;
            }
            holder.Holding = holding;
            holder.Map = holding === 'Aligned' ? (holder.Map ?? { Scale: 1, Offset: contentTicks(0) }) : null;
            broadcast({ Type: 'SourceStatus', Data: { Entry: entry, Holder: { ...holder } } });
        },
        narrate: (text, about) => narrate(text, about ?? null),
        pick(member) {
            const own = members.get(member)?.attachments.get('Agent');
            if (own) sendTo(own, { Type: 'Pick' });
        },
        dropAttachment(member, kind) {
            members.get(member)?.attachments.get(kind)?.connection.close(1006, 'dropped');
        },
        async close() {
            if (pinger) clearInterval(pinger);
            if (syncer) clearInterval(syncer);
            for (const attachment of attachments.values()) attachment.connection.close(1001, 'going away');
            await new Promise<void>(resolve => server.close(() => resolve()));
        },
    };
}
