/**
 * The wire, in TypeScript.
 *
 * This is a mirror of `coordinator/proto/src/`, and it is a mirror on purpose: the shapes, the
 * spelling of every tag and every field, and which variants carry no `Data` at all are decided
 * there and copied here. `coordinator/proto/tests/wire.rs` pins the JSON; `test/wire.test.ts`
 * checks this file against vectors generated from the Rust itself (`test/wire-vectors.tsv`).
 *
 * Nothing here may be added to, renamed or reinterpreted. A frame the agent needs and the
 * protocol does not have is a conversation, not a patch.
 */

import {
    contentTicks,
    localTicks,
    type ContentTicks,
    type LocalTicks,
    type SourceMap,
    type WireTime,
} from './ticks.ts';

// ---------- identifiers ----------

export type RoomId = string;
export type RoomToken = string;
export type MemberId = string;
export type EntryId = string;
export type ThumbnailId = string;
export type AttachmentId = number;
export type Epoch = number;

export type AttachmentKind = 'Room' | 'Agent';
export type Presence = 'Here' | 'Abandoned';
export type Holding =
    | 'Exact'
    | 'NeedsAlignment'
    | 'Aligning'
    | 'Aligned'
    // Two ways of *not* holding it, listed rather than left out. The coordinator used to
    // drop such a holder from the entry altogether, which told the one person who can do
    // something about it -- find the right file -- nothing at all.
    | 'DurationMismatch'
    | 'AlignmentFailed';
export type Rejection =
    | 'UnknownRoom'
    | 'UnknownEntry'
    | 'UnknownMember'
    | 'Superseded'
    | 'StaleEpoch'
    | 'TooFast';
export type LeaderChangeReason =
    | 'initial'
    | 'left'
    | 'ineligible'
    | 'heartbeat-timeout'
    | 'stalled'
    | 'better-candidate';

// ---------- room ----------

export interface MemberInfo {
    Id: MemberId;
    Name: string;
    Presence: Presence;
    HasAgent: boolean;
    Score: number;
    RttMs: number;
    /** The measurement, or what they asked to put up with, whichever is more forgiving. */
    ToleranceMs: number;
    /** What they asked to put up with, if they asked; null leaves it to the measurement. */
    ManualToleranceMs: number | null;
    /** Whether this member asked for fluency over being in step: their player is never moved. */
    Smooth: boolean;
    Buffering: boolean;
    OnBattery: boolean;
    /** Their own measurement of how far they are from where the room said, relayed. */
    DriftMs: number;
}

export interface Holder {
    Member: MemberId;
    Holding: Holding;
    Map: SourceMap | null;
    /** Where the file is on *their* machine. The room shows it; that is the point. */
    Path: string;
    /** A shift they set by hand, which no measurement overrules. `null` when they set none. */
    Manual: ContentTicks | null;
}

export interface EntryInfo {
    Id: EntryId;
    Title: string;
    Duration: ContentTicks;
    QuickHash: string;
    Thumbnail: ThumbnailId | null;
    AddedBy: MemberId;
    Alignable: boolean;
    Holders: Holder[];
}

export interface LeaderInfo {
    Member: MemberId;
    Epoch: Epoch;
    Reason: LeaderChangeReason;
    Since: WireTime;
}

export type Playback =
    | { State: 'Idle' }
    | { State: 'Playing'; Entry: EntryId; Position: ContentTicks; At: WireTime }
    | { State: 'Paused'; Entry: EntryId; Position: ContentTicks }
    | { State: 'Waiting'; Entry: EntryId; Position: ContentTicks };

export interface ChatLine {
    /**
     * Who said it, or nobody when the room is narrating.
     *
     * A client looks `Text` up in its catalogue **only** when this is null. Otherwise anybody
     * could type `room.memberLeft` and the room would appear to have said it.
     */
    From: MemberId | null;
    Text: string;
    /** Who the room is narrating about, in a field a member's own line cannot reach. */
    About: MemberId | null;
    At: WireTime;
}

export interface RoomSnapshot {
    Room: RoomId;
    /** What the room is called, when somebody has named it. */
    Name: string | null;
    Members: MemberInfo[];
    Entries: EntryId[];
    Details: EntryInfo[];
    Leader: LeaderInfo | null;
    Playback: Playback;
    Chat: ChatLine[];
    Now: WireTime;
}

// ---------- payloads ----------

export interface NewEntry {
    Title: string;
    Duration: ContentTicks;
    QuickHash: string;
    Path: string;
    Thumbnail: ThumbnailId | null;
}

export interface SourceDeclaration {
    Entry: EntryId;
    QuickHash: string;
    Duration: LocalTicks;
    Path: string;
}

export interface Metrics {
    RttMs: number;
    JitterMs: number;
    BufferingEvents: number;
    OnBattery: boolean;
    /**
     * How far this member's playback sits from where the room said, in milliseconds; positive
     * is ahead. Measured against the reference, never computed from anything guessed. Zero
     * when nothing is playing.
     */
    DriftMs: number;
}

export type Command =
    | { Command: 'Play'; Entry: EntryId; Position: ContentTicks; At: WireTime }
    | { Command: 'Pause'; Entry: EntryId; Position: ContentTicks }
    | { Command: 'Seek'; Entry: EntryId; Position: ContentTicks; At: WireTime }
    | { Command: 'Sync'; Entry: EntryId; Position: ContentTicks; At: WireTime }
    | { Command: 'Stop' };

// ---------- frames ----------

export type ClientFrame =
    | {
          Type: 'Hello';
          Data: { Room: RoomToken; Member: MemberId | null; Kind: AttachmentKind; Name: string | null };
      }
    | { Type: 'Leave' }
    | { Type: 'Pong' }
    | { Type: 'Resync' }
    /**
     * Asks this member's own agent to open its desktop file dialog.
     *
     * Sent by the room half, relayed to the agent half of the same member and to nobody else.
     * It carries nothing: the agent owns the dialog, the paths, the hashes and the frames, and
     * answers with `AddEntries`.
     */
    | { Type: 'PickFiles' }
    /** Ask my own agent which of my files *this entry* is. Answered with `Declare`. */
    | { Type: 'PickFor'; Data: { Entry: EntryId } }
    /** Something to show this person on their own room page, and nobody else's. */
    | { Type: 'Notice'; Data: { Text: string } }
    /** Names the room. Anybody may; there is nobody to ask. */
    | { Type: 'SetRoomName'; Data: { Name: string } }
    | { Type: 'TimeRequest'; Data: { Sent: WireTime } }
    | { Type: 'SetName'; Data: { Name: string } }
    | { Type: 'AddEntries'; Data: { Entries: NewEntry[] } }
    | { Type: 'RemoveEntry'; Data: { Entry: EntryId } }
    | { Type: 'MoveEntry'; Data: { Entry: EntryId; To: number } }
    | { Type: 'Play'; Data: { Entry: EntryId; From: ContentTicks | null } }
    | { Type: 'Pause' }
    | { Type: 'Resume' }
    | { Type: 'Seek'; Data: { Position: ContentTicks } }
    | { Type: 'Declare'; Data: SourceDeclaration }
    | {
          Type: 'AlignmentSample';
          Data: { Entry: EntryId; LocalStart: LocalTicks; Features: number[] };
      }
    | { Type: 'SetManualOffset'; Data: { Entry: EntryId; Offset: ContentTicks } }
    | { Type: 'SetTolerance'; Data: { Ms: number | null } }
    | { Type: 'SetSmooth'; Data: { On: boolean } }
    | {
          Type: 'Heartbeat';
          Data: {
              Epoch: Epoch;
              Entry: EntryId;
              Position: ContentTicks;
              IsPlaying: boolean;
              At: WireTime;
          };
      }
    | { Type: 'Report'; Data: Metrics }
    | { Type: 'Buffering'; Data: { Entry: EntryId; Position: ContentTicks } }
    | { Type: 'Ready'; Data: { Entry: EntryId; Position: ContentTicks; IsPlaying: boolean } }
    | { Type: 'Say'; Data: { Text: string } };

export type ServerFrame =
    | {
          Type: 'Welcome';
          Data: { Member: MemberId; Attachment: AttachmentId; Snapshot: RoomSnapshot };
      }
    | { Type: 'Snapshot'; Data: { Snapshot: RoomSnapshot } }
    | { Type: 'Ping' }
    /** Open the file dialog: the other half of this member asked for it. Carries no epoch. */
    | { Type: 'Pick' }
    /** Open the file dialog to say which of this member's files is `Entry`. */
    | { Type: 'PickFor'; Data: { Entry: EntryId } }
    /** What this member's own agent had to say. Shown to them and to nobody else. */
    | { Type: 'Noticed'; Data: { Text: string } }
    | { Type: 'TimeReply'; Data: { Sent: WireTime; Received: WireTime; Replied: WireTime } }
    | { Type: 'MemberChanged'; Data: { Member: MemberInfo } }
    | { Type: 'MemberGone'; Data: { Member: MemberId } }
    | { Type: 'PlaylistChanged'; Data: { Entries: EntryId[]; Details: EntryInfo[] } }
    | { Type: 'EntryChanged'; Data: { Entry: EntryInfo } }
    | { Type: 'SourceStatus'; Data: { Entry: EntryId; Holder: Holder } }
    | { Type: 'LeaderChanged'; Data: { Leader: LeaderInfo | null } }
    | { Type: 'Act'; Data: Command }
    | { Type: 'Said'; Data: { Line: ChatLine } }
    | { Type: 'Rejected'; Data: { Reason: Rejection } };

// ---------- codec ----------

/** A frame that is not one, or one whose shape does not hold. */
export class ProtocolError extends Error {
    readonly path: string;
    constructor(path: string, message: string) {
        super(`${path}: ${message}`);
        this.name = 'ProtocolError';
        this.path = path;
    }
}

export function encode(frame: ClientFrame | ServerFrame): string {
    return JSON.stringify(frame);
}

function fail(path: string, message: string): never {
    throw new ProtocolError(path, message);
}

function obj(v: unknown, path: string): Record<string, unknown> {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) fail(path, 'expected an object');
    return v as Record<string, unknown>;
}

function str(v: unknown, path: string): string {
    if (typeof v !== 'string') fail(path, `expected a string, got ${typeof v}`);
    return v;
}

function num(v: unknown, path: string): number {
    if (typeof v !== 'number' || !Number.isFinite(v)) fail(path, `expected a number, got ${JSON.stringify(v)}`);
    return v;
}

function int(v: unknown, path: string): number {
    const n = num(v, path);
    if (!Number.isInteger(n)) fail(path, `expected an integer, got ${n}`);
    return n;
}

function bool(v: unknown, path: string): boolean {
    if (typeof v !== 'boolean') fail(path, `expected a boolean, got ${typeof v}`);
    return v;
}

function nullable<T>(v: unknown, path: string, f: (v: unknown, path: string) => T): T | null {
    return v === null || v === undefined ? null : f(v, path);
}

function list<T>(v: unknown, path: string, f: (v: unknown, path: string) => T): T[] {
    if (!Array.isArray(v)) fail(path, 'expected an array');
    return v.map((item, i) => f(item, `${path}[${i}]`));
}

function oneOf<T extends string>(v: unknown, path: string, allowed: readonly T[]): T {
    const s = str(v, path);
    if (!(allowed as readonly string[]).includes(s)) {
        fail(path, `expected one of ${allowed.join(', ')}, got ${JSON.stringify(s)}`);
    }
    return s as T;
}

const PRESENCE = ['Here', 'Abandoned'] as const;
const HOLDING = [
    'Exact',
    'NeedsAlignment',
    'Aligning',
    'Aligned',
    'DurationMismatch',
    'AlignmentFailed',
] as const;
const REJECTION = [
    'UnknownRoom',
    'UnknownEntry',
    'UnknownMember',
    'Superseded',
    'StaleEpoch',
    'TooFast',
] as const;
const REASON = [
    'initial',
    'left',
    'ineligible',
    'heartbeat-timeout',
    'stalled',
    'better-candidate',
] as const;
const ATTACHMENT_KIND = ['Room', 'Agent'] as const;

function sourceMap(v: unknown, path: string): SourceMap {
    const o = obj(v, path);
    const scale = num(o.Scale, `${path}.Scale`);
    if (scale <= 0) fail(`${path}.Scale`, `expected a positive scale, got ${scale}`);
    return { Scale: scale, Offset: contentTicks(int(o.Offset, `${path}.Offset`)) };
}

function holder(v: unknown, path: string): Holder {
    const o = obj(v, path);
    return {
        Member: str(o.Member, `${path}.Member`),
        Holding: oneOf(o.Holding, `${path}.Holding`, HOLDING),
        Map: nullable(o.Map, `${path}.Map`, sourceMap),
        Path: str(o.Path, `${path}.Path`),
        // A shift the person set by hand, which no measurement overrules. Explicit null when
        // they set none: this agent re-encodes what it reads, so a dropped key is a changed
        // frame.
        Manual: nullable(o.Manual, `${path}.Manual`, (x, p) => contentTicks(int(x, p))),
    };
}

function memberInfo(v: unknown, path: string): MemberInfo {
    const o = obj(v, path);
    return {
        Id: str(o.Id, `${path}.Id`),
        Name: str(o.Name, `${path}.Name`),
        Presence: oneOf(o.Presence, `${path}.Presence`, PRESENCE),
        HasAgent: bool(o.HasAgent, `${path}.HasAgent`),
        Score: num(o.Score, `${path}.Score`),
        RttMs: num(o.RttMs, `${path}.RttMs`),
        ToleranceMs: num(o.ToleranceMs, `${path}.ToleranceMs`),
        ManualToleranceMs: nullable(o.ManualToleranceMs, `${path}.ManualToleranceMs`, int),
        Smooth: bool(o.Smooth, `${path}.Smooth`),
        Buffering: bool(o.Buffering, `${path}.Buffering`),
        OnBattery: bool(o.OnBattery, `${path}.OnBattery`),
        DriftMs: num(o.DriftMs, `${path}.DriftMs`),
    };
}

function entryInfo(v: unknown, path: string): EntryInfo {
    const o = obj(v, path);
    return {
        Id: str(o.Id, `${path}.Id`),
        Title: str(o.Title, `${path}.Title`),
        Duration: contentTicks(int(o.Duration, `${path}.Duration`)),
        QuickHash: str(o.QuickHash, `${path}.QuickHash`),
        Thumbnail: nullable(o.Thumbnail, `${path}.Thumbnail`, str),
        AddedBy: str(o.AddedBy, `${path}.AddedBy`),
        Alignable: bool(o.Alignable, `${path}.Alignable`),
        Holders: list(o.Holders, `${path}.Holders`, holder),
    };
}

function leaderInfo(v: unknown, path: string): LeaderInfo {
    const o = obj(v, path);
    return {
        Member: str(o.Member, `${path}.Member`),
        Epoch: int(o.Epoch, `${path}.Epoch`),
        Reason: oneOf(o.Reason, `${path}.Reason`, REASON),
        Since: int(o.Since, `${path}.Since`),
    };
}

function chatLine(v: unknown, path: string): ChatLine {
    const o = obj(v, path);
    return {
        From: nullable(o.From, `${path}.From`, str),
        Text: str(o.Text, `${path}.Text`),
        About: nullable(o.About, `${path}.About`, str),
        At: int(o.At, `${path}.At`),
    };
}

function playback(v: unknown, path: string): Playback {
    const o = obj(v, path);
    const state = str(o.State, `${path}.State`);
    switch (state) {
        case 'Idle':
            return { State: 'Idle' };
        case 'Playing':
            return {
                State: 'Playing',
                Entry: str(o.Entry, `${path}.Entry`),
                Position: contentTicks(int(o.Position, `${path}.Position`)),
                At: int(o.At, `${path}.At`),
            };
        case 'Paused':
        case 'Waiting':
            return {
                State: state,
                Entry: str(o.Entry, `${path}.Entry`),
                Position: contentTicks(int(o.Position, `${path}.Position`)),
            };
        default:
            return fail(`${path}.State`, `unknown playback state ${JSON.stringify(state)}`);
    }
}

function snapshot(v: unknown, path: string): RoomSnapshot {
    const o = obj(v, path);
    return {
        Room: str(o.Room, `${path}.Room`),
        Members: list(o.Members, `${path}.Members`, memberInfo),
        Entries: list(o.Entries, `${path}.Entries`, str),
        Details: list(o.Details, `${path}.Details`, entryInfo),
        Leader: nullable(o.Leader, `${path}.Leader`, leaderInfo),
        Playback: playback(o.Playback, `${path}.Playback`),
        Name: nullable(o.Name, `${path}.Name`, str),
        Chat: list(o.Chat, `${path}.Chat`, chatLine),
        Now: int(o.Now, `${path}.Now`),
    };
}

function command(v: unknown, path: string): Command {
    const o = obj(v, path);
    const name = str(o.Command, `${path}.Command`);
    switch (name) {
        case 'Play':
        case 'Seek':
        case 'Sync':
            return {
                Command: name,
                Entry: str(o.Entry, `${path}.Entry`),
                Position: contentTicks(int(o.Position, `${path}.Position`)),
                At: int(o.At, `${path}.At`),
            };
        case 'Pause':
            return {
                Command: 'Pause',
                Entry: str(o.Entry, `${path}.Entry`),
                Position: contentTicks(int(o.Position, `${path}.Position`)),
            };
        case 'Stop':
            return { Command: 'Stop' };
        default:
            return fail(`${path}.Command`, `unknown command ${JSON.stringify(name)}`);
    }
}

/** Parses a frame the coordinator sent. Throws {@link ProtocolError} on anything it is not. */
export function decodeServerFrame(text: string): ServerFrame {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch (err) {
        throw new ProtocolError('', `not JSON: ${(err as Error).message}`);
    }
    const o = obj(parsed, '');
    const type = str(o.Type, '.Type');
    const d = (): Record<string, unknown> => obj(o.Data, '.Data');
    switch (type) {
        case 'Welcome': {
            const data = d();
            return {
                Type: 'Welcome',
                Data: {
                    Member: str(data.Member, '.Data.Member'),
                    Attachment: int(data.Attachment, '.Data.Attachment'),
                    Snapshot: snapshot(data.Snapshot, '.Data.Snapshot'),
                },
            };
        }
        case 'Snapshot':
            return { Type: 'Snapshot', Data: { Snapshot: snapshot(d().Snapshot, '.Data.Snapshot') } };
        case 'Ping':
            return { Type: 'Ping' };
        case 'Pick':
            return { Type: 'Pick' };
        case 'PickFor':
            return { Type: 'PickFor', Data: { Entry: str(d().Entry, '.Data.Entry') as EntryId } };
        case 'Noticed':
            return { Type: 'Noticed', Data: { Text: str(d().Text, '.Data.Text') } };
        case 'TimeReply': {
            const data = d();
            return {
                Type: 'TimeReply',
                Data: {
                    Sent: int(data.Sent, '.Data.Sent'),
                    Received: int(data.Received, '.Data.Received'),
                    Replied: int(data.Replied, '.Data.Replied'),
                },
            };
        }
        case 'MemberChanged':
            return { Type: 'MemberChanged', Data: { Member: memberInfo(d().Member, '.Data.Member') } };
        case 'MemberGone':
            return { Type: 'MemberGone', Data: { Member: str(d().Member, '.Data.Member') } };
        case 'PlaylistChanged': {
            const data = d();
            return {
                Type: 'PlaylistChanged',
                Data: {
                    Entries: list(data.Entries, '.Data.Entries', str),
                    Details: list(data.Details, '.Data.Details', entryInfo),
                },
            };
        }
        case 'EntryChanged':
            return { Type: 'EntryChanged', Data: { Entry: entryInfo(d().Entry, '.Data.Entry') } };
        case 'SourceStatus': {
            const data = d();
            return {
                Type: 'SourceStatus',
                Data: {
                    Entry: str(data.Entry, '.Data.Entry'),
                    Holder: holder(data.Holder, '.Data.Holder'),
                },
            };
        }
        case 'LeaderChanged':
            return {
                Type: 'LeaderChanged',
                Data: { Leader: nullable(d().Leader, '.Data.Leader', leaderInfo) },
            };
        case 'Act':
            return { Type: 'Act', Data: command(o.Data, '.Data') };
        case 'Said':
            return { Type: 'Said', Data: { Line: chatLine(d().Line, '.Data.Line') } };
        case 'Rejected':
            return { Type: 'Rejected', Data: { Reason: oneOf(d().Reason, '.Data.Reason', REJECTION) } };
        default:
            return fail('.Type', `unknown server frame ${JSON.stringify(type)}`);
    }
}

/** Parses a frame a client sent. The stub coordinator needs this; the agent does not. */
export function decodeClientFrame(text: string): ClientFrame {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch (err) {
        throw new ProtocolError('', `not JSON: ${(err as Error).message}`);
    }
    const o = obj(parsed, '');
    const type = str(o.Type, '.Type');
    const d = (): Record<string, unknown> => obj(o.Data, '.Data');
    switch (type) {
        case 'Hello': {
            const data = d();
            return {
                Type: 'Hello',
                Data: {
                    Room: str(data.Room, '.Data.Room'),
                    Member: nullable(data.Member, '.Data.Member', str),
                    Kind: oneOf(data.Kind, '.Data.Kind', ATTACHMENT_KIND),
                    Name: nullable(data.Name, '.Data.Name', str),
                },
            };
        }
        case 'Leave':
            return { Type: 'Leave' };
        case 'Pong':
            return { Type: 'Pong' };
        case 'Resync':
            return { Type: 'Resync' };
        case 'PickFiles':
            return { Type: 'PickFiles' };
        case 'PickFor':
            return { Type: 'PickFor', Data: { Entry: str(d().Entry, '.Data.Entry') as EntryId } };
        case 'SetRoomName':
            return { Type: 'SetRoomName', Data: { Name: str(d().Name, '.Data.Name') } };
        case 'TimeRequest':
            return { Type: 'TimeRequest', Data: { Sent: int(d().Sent, '.Data.Sent') } };
        case 'SetName':
            return { Type: 'SetName', Data: { Name: str(d().Name, '.Data.Name') } };
        case 'AddEntries':
            return {
                Type: 'AddEntries',
                Data: {
                    Entries: list(d().Entries, '.Data.Entries', (v, path) => {
                        const e = obj(v, path);
                        return {
                            Title: str(e.Title, `${path}.Title`),
                            Duration: contentTicks(int(e.Duration, `${path}.Duration`)),
                            QuickHash: str(e.QuickHash, `${path}.QuickHash`),
                            Path: str(e.Path, `${path}.Path`),
                            Thumbnail: nullable(e.Thumbnail, `${path}.Thumbnail`, str),
                        };
                    }),
                },
            };
        case 'RemoveEntry':
            return { Type: 'RemoveEntry', Data: { Entry: str(d().Entry, '.Data.Entry') } };
        case 'MoveEntry': {
            const data = d();
            return {
                Type: 'MoveEntry',
                Data: { Entry: str(data.Entry, '.Data.Entry'), To: int(data.To, '.Data.To') },
            };
        }
        case 'Play': {
            const data = d();
            return {
                Type: 'Play',
                Data: {
                    Entry: str(data.Entry, '.Data.Entry'),
                    From: data.From === null || data.From === undefined
                        ? null
                        : contentTicks(int(data.From, '.Data.From')),
                },
            };
        }
        case 'Pause':
            return { Type: 'Pause' };
        case 'Resume':
            return { Type: 'Resume' };
        case 'Seek':
            return { Type: 'Seek', Data: { Position: contentTicks(int(d().Position, '.Data.Position')) } };
        case 'Declare': {
            const data = d();
            return {
                Type: 'Declare',
                Data: {
                    Entry: str(data.Entry, '.Data.Entry'),
                    QuickHash: str(data.QuickHash, '.Data.QuickHash'),
                    Duration: localTicks(int(data.Duration, '.Data.Duration')),
                    Path: str(data.Path, '.Data.Path'),
                },
            };
        }
        case 'AlignmentSample': {
            const data = d();
            return {
                Type: 'AlignmentSample',
                Data: {
                    Entry: str(data.Entry, '.Data.Entry'),
                    LocalStart: localTicks(int(data.LocalStart, '.Data.LocalStart')),
                    Features: list(data.Features, '.Data.Features', num),
                },
            };
        }
        case 'SetManualOffset': {
            const data = d();
            return {
                Type: 'SetManualOffset',
                Data: {
                    Entry: str(data.Entry, '.Data.Entry'),
                    Offset: contentTicks(int(data.Offset, '.Data.Offset')),
                },
            };
        }
        case 'SetTolerance': {
            const data = d();
            return {
                Type: 'SetTolerance',
                Data: { Ms: nullable(data.Ms, '.Data.Ms', int) },
            };
        }
        case 'SetSmooth': {
            const data = d();
            return {
                Type: 'SetSmooth',
                Data: { On: bool(data.On, '.Data.On') },
            };
        }
        case 'Heartbeat': {
            const data = d();
            return {
                Type: 'Heartbeat',
                Data: {
                    Epoch: int(data.Epoch, '.Data.Epoch'),
                    Entry: str(data.Entry, '.Data.Entry'),
                    Position: contentTicks(int(data.Position, '.Data.Position')),
                    IsPlaying: bool(data.IsPlaying, '.Data.IsPlaying'),
                    At: int(data.At, '.Data.At'),
                },
            };
        }
        case 'Report': {
            const data = d();
            return {
                Type: 'Report',
                Data: {
                    RttMs: num(data.RttMs, '.Data.RttMs'),
                    JitterMs: num(data.JitterMs, '.Data.JitterMs'),
                    BufferingEvents: int(data.BufferingEvents, '.Data.BufferingEvents'),
                    OnBattery: bool(data.OnBattery, '.Data.OnBattery'),
                    DriftMs: num(data.DriftMs, '.Data.DriftMs'),
                },
            };
        }
        case 'Buffering': {
            const data = d();
            return {
                Type: 'Buffering',
                Data: {
                    Entry: str(data.Entry, '.Data.Entry'),
                    Position: contentTicks(int(data.Position, '.Data.Position')),
                },
            };
        }
        case 'Ready': {
            const data = d();
            return {
                Type: 'Ready',
                Data: {
                    Entry: str(data.Entry, '.Data.Entry'),
                    Position: contentTicks(int(data.Position, '.Data.Position')),
                    IsPlaying: bool(data.IsPlaying, '.Data.IsPlaying'),
                },
            };
        }
        case 'Say':
            return { Type: 'Say', Data: { Text: str(d().Text, '.Data.Text') } };
        case 'Notice':
            return { Type: 'Notice', Data: { Text: str(d().Text, '.Data.Text') } };
        default:
            return fail('.Type', `unknown client frame ${JSON.stringify(type)}`);
    }
}

/** The holder entry for one member inside an entry, or null when they do not hold it. */
export function holderOf(entry: EntryInfo, member: MemberId): Holder | null {
    return entry.Holders.find(h => h.Member === member) ?? null;
}

/** The entry details for an id, or null. */
export function entryOf(details: readonly EntryInfo[], id: EntryId): EntryInfo | null {
    return details.find(e => e.Id === id) ?? null;
}
