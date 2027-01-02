/**
 * The frames themselves. Mirrors `coordinator/proto/src/frames.rs`.
 *
 * Both directions are adjacently tagged unions — `{ "Type": …, "Data": … }` — because that is
 * what `#[serde(tag = "Type", content = "Data")]` produces. A variant that carries nothing is
 * the tag alone, with no `Data` key at all; a variant that wraps one value (`Declare`,
 * `Report`, `Act`) has that value as `Data` directly.
 *
 * Two things deliberately do **not** travel here: the representative frame and the feature
 * track, both of which go over HTTP (see `docs/coordinator.md` §4.1).
 */

import type {
    AttachmentId,
    AttachmentKind,
    ContentTicks,
    EntryId,
    Epoch,
    LocalTicks,
    MemberId,
    RoomToken,
    WireTime,
} from './ids.js';
import type {
    ChatLine,
    Command,
    EntryInfo,
    Holder,
    LeaderInfo,
    MemberInfo,
    Metrics,
    NewEntry,
    Rejection,
    RoomSnapshot,
    SourceDeclaration,
} from './types.js';

/** Everything a client can say. */
export type ClientFrame =
    /**
     * The first frame on any connection, and the whole of joining or coming back.
     *
     * Idempotent: sending it twice changes nothing, which is what makes reconnection dull. A
     * known `Member` is honoured when the room still holds it, and otherwise treated as a new
     * join that happens to know an old name.
     */
    | {
          readonly Type: 'Hello';
          readonly Data: {
              readonly Room: RoomToken;
              readonly Member: MemberId | null;
              readonly Kind: AttachmentKind;
              readonly Name: string | null;
          };
      }
    /** Going on purpose. Immediate, with no grace: closing a tab is not this. */
    | { readonly Type: 'Leave' }
    | { readonly Type: 'Pong' }
    | { readonly Type: 'TimeRequest'; readonly Data: { readonly Sent: WireTime } }
    | { readonly Type: 'Resync' }
    | { readonly Type: 'PickFiles' }
    /** Ask my own agent which of my files this entry is. Answered with a `Declare`. */
    | { readonly Type: 'PickFor'; readonly Data: { readonly Entry: EntryId } }
    /**
     * Something an agent needs to show the person whose agent it is.
     *
     * Only an agent sends it; the room is where it arrives, as `Noticed`. It is in this union
     * because both halves of this program read one corpus, so a frame has one spelling.
     */
    | { readonly Type: 'Notice'; readonly Data: { readonly Text: string } }
    | { readonly Type: 'SetName'; readonly Data: { readonly Name: string } }
    | { readonly Type: 'SetRoomName'; readonly Data: { readonly Name: string } }
    | { readonly Type: 'AddEntries'; readonly Data: { readonly Entries: readonly NewEntry[] } }
    | { readonly Type: 'RemoveEntry'; readonly Data: { readonly Entry: EntryId } }
    | { readonly Type: 'MoveEntry'; readonly Data: { readonly Entry: EntryId; readonly To: number } }
    | {
          readonly Type: 'Play';
          readonly Data: { readonly Entry: EntryId; readonly From: ContentTicks | null };
      }
    | { readonly Type: 'Pause' }
    | { readonly Type: 'Resume' }
    | { readonly Type: 'Seek'; readonly Data: { readonly Position: ContentTicks } }
    | { readonly Type: 'Declare'; readonly Data: SourceDeclaration }
    | {
          readonly Type: 'AlignmentSample';
          readonly Data: {
              readonly Entry: EntryId;
              readonly LocalStart: LocalTicks;
              readonly Features: readonly number[];
          };
      }
    | {
          readonly Type: 'SetManualOffset';
          readonly Data: { readonly Entry: EntryId; readonly Offset: ContentTicks };
      }
    | {
          /** More room to drift than the line asks for, or null to go back to the measurement. */
          readonly Type: 'SetTolerance';
          readonly Data: { readonly Ms: number | null };
      }
    | {
          /** Fluency over being in step: this member's picture is never to be moved. */
          readonly Type: 'SetSmooth';
          readonly Data: { readonly On: boolean };
      }
    | {
          readonly Type: 'Heartbeat';
          readonly Data: {
              readonly Epoch: Epoch;
              readonly Entry: EntryId;
              readonly Position: ContentTicks;
              readonly IsPlaying: boolean;
              readonly At: WireTime;
          };
      }
    | { readonly Type: 'Report'; readonly Data: Metrics }
    | {
          readonly Type: 'Buffering';
          readonly Data: { readonly Entry: EntryId; readonly Position: ContentTicks };
      }
    | {
          readonly Type: 'Ready';
          readonly Data: {
              readonly Entry: EntryId;
              readonly Position: ContentTicks;
              readonly IsPlaying: boolean;
          };
      }
    | { readonly Type: 'Say'; readonly Data: { readonly Text: string } };

/** Everything the coordinator can say. */
export type ServerFrame =
    /** The answer to `Hello`: who you are and what the room looks like. */
    | {
          readonly Type: 'Welcome';
          readonly Data: {
              readonly Member: MemberId;
              readonly Attachment: AttachmentId;
              readonly Snapshot: RoomSnapshot;
          };
      }
    | { readonly Type: 'Snapshot'; readonly Data: { readonly Snapshot: RoomSnapshot } }
    | { readonly Type: 'Ping' }
    | { readonly Type: 'Pick' }
    /** What this member's own agent had to say. Shown to them and to nobody else. */
    | { readonly Type: 'Noticed'; readonly Data: { readonly Text: string } }
    /**
     * Open the file dialog about one entry. Addressed to this member's *agent*, like `Pick`.
     *
     * Listed here because the room reads every frame the coordinator can emit, not because it
     * acts on this one: a tag it ignores is still a tag it must not be confused by.
     */
    | { readonly Type: 'PickFor'; readonly Data: { readonly Entry: EntryId } }
    | {
          readonly Type: 'TimeReply';
          readonly Data: {
              readonly Sent: WireTime;
              readonly Received: WireTime;
              readonly Replied: WireTime;
          };
      }
    | { readonly Type: 'MemberChanged'; readonly Data: { readonly Member: MemberInfo } }
    | { readonly Type: 'MemberGone'; readonly Data: { readonly Member: MemberId } }
    | {
          readonly Type: 'PlaylistChanged';
          readonly Data: { readonly Entries: readonly EntryId[]; readonly Details: readonly EntryInfo[] };
      }
    | { readonly Type: 'EntryChanged'; readonly Data: { readonly Entry: EntryInfo } }
    | {
          readonly Type: 'SourceStatus';
          readonly Data: { readonly Entry: EntryId; readonly Holder: Holder };
      }
    | { readonly Type: 'LeaderChanged'; readonly Data: { readonly Leader: LeaderInfo | null } }
    | { readonly Type: 'Act'; readonly Data: Command }
    | { readonly Type: 'Said'; readonly Data: { readonly Line: ChatLine } }
    | { readonly Type: 'Rejected'; readonly Data: { readonly Reason: Rejection } };

/** The tag of a server frame. */
export type ServerFrameType = ServerFrame['Type'];

/** The tag of a client frame. */
export type ClientFrameType = ClientFrame['Type'];

/** Server frames that carry nothing but their tag. */
export const SERVER_UNIT_FRAMES = ['Ping', 'Pick'] as const satisfies readonly ServerFrameType[];

/** Every tag the coordinator may send. Anything else is a protocol this room does not speak. */
export const SERVER_FRAME_TYPES = [
    'Welcome',
    'Snapshot',
    'Ping',
    'Pick',
    'PickFor',
    'Noticed',
    'TimeReply',
    'MemberChanged',
    'MemberGone',
    'PlaylistChanged',
    'EntryChanged',
    'SourceStatus',
    'LeaderChanged',
    'Act',
    'Said',
    'Rejected',
] as const satisfies readonly ServerFrameType[];

/** Client frames that carry nothing but their tag. */
export const CLIENT_UNIT_FRAMES = [
    'Leave',
    'Pong',
    'Resync',
    'PickFiles',
    'Pause',
    'Resume',
] as const satisfies readonly ClientFrameType[];
