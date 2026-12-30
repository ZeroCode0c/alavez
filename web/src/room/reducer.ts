/**
 * Snapshot in, room out.
 *
 * Room state arrives as whole `RoomSnapshot`s, so *snapshot → render* is the entire job. The
 * incremental frames in between (`MemberChanged`, `EntryChanged`, `Act`, …) are an
 * optimisation on top of that, never a second source of truth: a `Snapshot` replaces whatever
 * they built, and `Resync` asks for one whenever this side is unsure.
 *
 * Everything here is pure. No socket, no clock, no `Date.now()` — the time a frame arrived is
 * already in the frame.
 */

import type { AttachmentId, EntryId, MemberId } from '../wire/ids.js';
import type { ServerFrame } from '../wire/frames.js';
import type {
    ChatLine,
    EntryInfo,
    Holder,
    MemberInfo,
    Playback,
    Rejection,
    RoomSnapshot,
} from '../wire/types.js';

/** How many chat lines the room keeps, matching the coordinator's ring. */
export const CHAT_KEPT = 200;

/** Everything this client knows about the room it is in. */
export interface RoomState {
    /** Who the coordinator says you are. `null` until `Welcome`. */
    readonly me: MemberId | null;
    /** This connection, so a replaced socket's frames can be told apart. */
    readonly attachment: AttachmentId | null;
    /** The room, or `null` before the first `Welcome`. */
    readonly snapshot: RoomSnapshot | null;
    /** The last thing the coordinator would not do. */
    readonly rejection: Rejection | null;
    /**
     * The last thing this member's own agent had to say, and nobody else's.
     *
     * One at a time, and the newest wins: these are answers to something the person just did
     * -- a file that would not open, a desktop with no dialog on it -- and an answer to the
     * last press is the one worth reading. Not chat: nobody else sees it and it is not kept.
     */
    readonly notice: string | null;
}

/** Before anything has arrived. */
export const EMPTY_ROOM: RoomState = {
    me: null,
    attachment: null,
    snapshot: null,
    rejection: null,
    notice: null,
};

const upsertMember = (
    members: readonly MemberInfo[],
    member: MemberInfo,
): readonly MemberInfo[] => {
    const at = members.findIndex((m) => m.Id === member.Id);
    // Replacing in place is what stops a reconnection producing a second you: a member is a
    // person and a person is their id, however many sockets they have had.
    if (at === -1) return [...members, member];
    return members.map((m, i) => (i === at ? member : m));
};

const upsertEntry = (details: readonly EntryInfo[], entry: EntryInfo): readonly EntryInfo[] => {
    const at = details.findIndex((d) => d.Id === entry.Id);
    if (at === -1) return [...details, entry];
    return details.map((d, i) => (i === at ? entry : d));
};

const withHolder = (
    details: readonly EntryInfo[],
    entry: EntryId,
    holder: Holder,
): readonly EntryInfo[] =>
    details.map((d) => {
        if (d.Id !== entry) return d;
        const at = d.Holders.findIndex((h) => h.Member === holder.Member);
        const holders =
            at === -1
                ? [...d.Holders, holder]
                : d.Holders.map((h, i) => (i === at ? holder : h));
        return { ...d, Holders: holders };
    });

const said = (chat: readonly ChatLine[], line: ChatLine): readonly ChatLine[] => {
    const next = [...chat, line];
    return next.length > CHAT_KEPT ? next.slice(next.length - CHAT_KEPT) : next;
};

/**
 * What a command does to the room's idea of playback.
 *
 * `Act` is addressed to the player, not to the room, and `playback` is the coordinator's
 * state echoed in every snapshot. Applying it here only makes the room agree a few seconds
 * sooner than the next snapshot would; if the guess is ever wrong, the snapshot corrects it.
 *
 * A `Seek` inside a paused room keeps it paused: "jump, then carry on from this moment" is
 * about the player's timeline, and a room that is holding does not start playing because
 * somebody moved the position.
 */
const afterCommand = (playback: Playback, data: Extract<ServerFrame, { Type: 'Act' }>['Data']): Playback => {
    switch (data.Command) {
        case 'Play':
            return { State: 'Playing', Entry: data.Entry, Position: data.Position, At: data.At };
        case 'Pause':
            return { State: 'Paused', Entry: data.Entry, Position: data.Position };
        case 'Seek':
            return playback.State === 'Paused' && playback.Entry === data.Entry
                ? { State: 'Paused', Entry: data.Entry, Position: data.Position }
                : { State: 'Playing', Entry: data.Entry, Position: data.Position, At: data.At };
        case 'Sync':
            // A fresh reference to drift against. It replaces the reference and reschedules
            // nothing, which is the difference between keeping in step and lurching.
            return playback.State === 'Playing' && playback.Entry === data.Entry
                ? { State: 'Playing', Entry: data.Entry, Position: data.Position, At: data.At }
                : playback;
        case 'Stop':
            return { State: 'Idle' };
    }
};

/** Applies one frame from the coordinator. Pure: same state and frame, same answer. */
export const reduce = (state: RoomState, frame: ServerFrame): RoomState => {
    switch (frame.Type) {
        case 'Welcome':
            return {
                me: frame.Data.Member,
                attachment: frame.Data.Attachment,
                snapshot: frame.Data.Snapshot,
                rejection: null,
                notice: null,
            };
        case 'Snapshot':
            return { ...state, snapshot: frame.Data.Snapshot, rejection: null };
        case 'Rejected':
            return { ...state, rejection: frame.Data.Reason };
        case 'Noticed':
            return { ...state, notice: frame.Data.Text };
        // Pick and PickFor are addressed to this member's *agent*, never to the room. The
        // coordinator only ever relays them to an Agent attachment, so seeing one here would
        // be a coordinator bug; ignoring it is still the right answer.
        case 'Pick':
        case 'PickFor':
        case 'Ping':
        case 'TimeReply':
            // Liveness and the clock are the connection's business, not the room's.
            return state;
        default:
            break;
    }
    const snapshot = state.snapshot;
    // Anything incremental that arrives before the first snapshot has nothing to change. The
    // connection asks for a `Resync` rather than trying to build a room out of fragments.
    if (snapshot === null) return state;

    switch (frame.Type) {
        case 'MemberChanged':
            return {
                ...state,
                snapshot: { ...snapshot, Members: upsertMember(snapshot.Members, frame.Data.Member) },
            };
        case 'MemberGone':
            return {
                ...state,
                snapshot: {
                    ...snapshot,
                    Members: snapshot.Members.filter((m) => m.Id !== frame.Data.Member),
                },
            };
        case 'PlaylistChanged':
            return {
                ...state,
                snapshot: {
                    ...snapshot,
                    Entries: frame.Data.Entries,
                    Details: frame.Data.Details,
                },
            };
        case 'EntryChanged':
            return {
                ...state,
                snapshot: { ...snapshot, Details: upsertEntry(snapshot.Details, frame.Data.Entry) },
            };
        case 'SourceStatus':
            return {
                ...state,
                snapshot: {
                    ...snapshot,
                    Details: withHolder(snapshot.Details, frame.Data.Entry, frame.Data.Holder),
                },
            };
        case 'LeaderChanged':
            return { ...state, snapshot: { ...snapshot, Leader: frame.Data.Leader } };
        case 'Act':
            return {
                ...state,
                snapshot: { ...snapshot, Playback: afterCommand(snapshot.Playback, frame.Data) },
            };
        case 'Said':
            return { ...state, snapshot: { ...snapshot, Chat: said(snapshot.Chat, frame.Data.Line) } };
    }
};

/** Applies a run of frames in order. */
export const reduceAll = (state: RoomState, frames: readonly ServerFrame[]): RoomState =>
    frames.reduce(reduce, state);

/** The playlist in order, skipping an id whose details have not arrived yet. */
export const playlistOf = (snapshot: RoomSnapshot): readonly EntryInfo[] => {
    const byId = new Map(snapshot.Details.map((d) => [d.Id, d]));
    return snapshot.Entries.map((id) => byId.get(id)).filter((d): d is EntryInfo => d !== undefined);
};

/** One member by id. */
export const memberOf = (snapshot: RoomSnapshot, id: MemberId | null): MemberInfo | null =>
    id === null ? null : (snapshot.Members.find((m) => m.Id === id) ?? null);
