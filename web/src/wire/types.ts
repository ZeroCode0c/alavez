/**
 * What a room looks like from outside: the snapshot a client gets on `Hello`, and the pieces
 * it is made of. Mirrors `coordinator/proto/src/room.rs`.
 *
 * **The snapshot is the same for everybody.** Nothing in it is rendered per recipient: a
 * client works out what concerns it — whether *it* holds an entry, whether *it* keeps the
 * time — by comparing against its own `MemberId`. Availability arrives as `Holders`, never as
 * a colour; `src/room/availability.ts` is where this room turns one into the other.
 */

import type {
    ContentTicks,
    EntryId,
    Epoch,
    LocalTicks,
    MemberId,
    RoomId,
    ThumbnailId,
    WireTime,
} from './ids.js';

/** Whether a member is attached to the room at all — never "can they play this". */
export type Presence = 'Here' | 'Abandoned';

/** How a member stands with respect to one entry. */
export type Holding =
    | 'Exact'
    | 'NeedsAlignment'
    | 'Aligning'
    | 'Aligned'
    /** Their copy is not the same content: its duration is nothing like the entry's. */
    | 'DurationMismatch'
    /** Their copy could not be lined up by its audio, after every attempt. */
    | 'AlignmentFailed';

/** Why the room changed whose clock it follows. */
export type LeaderChangeReason =
    | 'initial'
    | 'left'
    | 'ineligible'
    | 'heartbeat-timeout'
    | 'stalled'
    | 'better-candidate';

/** The mapping from one member's copy onto the content timeline: `content = local · scale + offset`. */
export interface SourceMap {
    readonly Scale: number;
    readonly Offset: ContentTicks;
}

/** One member of a room. */
export interface MemberInfo {
    readonly Id: MemberId;
    readonly Name: string;
    readonly Presence: Presence;
    readonly HasAgent: boolean;
    readonly Score: number;
    readonly RttMs: number;
    /** The measurement, or what they asked to put up with, whichever is more forgiving. */
    readonly ToleranceMs: number;
    /** What they asked to put up with, if they asked. Null means the measurement decides. */
    readonly ManualToleranceMs: number | null;
    /** Whether they asked for fluency over being in step: their player is never moved. */
    readonly Smooth: boolean;
    readonly Buffering: boolean;
    readonly OnBattery: boolean;
    /** How far their playback sits from where the room said it should be; positive is ahead. */
    readonly DriftMs: number;
}

/** A member that can play an entry. */
export interface Holder {
    readonly Member: MemberId;
    readonly Holding: Holding;
    readonly Map: SourceMap | null;
    /**
     * Where the file is on *their* machine.
     *
     * It travels down to every client on purpose: it is the only way the room can show which
     * copy each member matched, which is what makes a mismatch noticeable instead of
     * mysterious. It also means a room tells everybody in it something about your filesystem,
     * which `SECURITY.md` says out loud.
     */
    readonly Path: string;
    /**
     * The shift this member set by hand, if they set one.
     *
     * Their standing opinion about their own copy: no measurement overrules it. It is here so
     * a page can show the nudge it is about to change — before this travelled, the only place
     * to set one was mpv's own window with `Alt`-arrows.
     */
    readonly Manual: ContentTicks | null;
}

/** One playlist entry, with availability as the raw facts rather than as a colour. */
export interface EntryInfo {
    readonly Id: EntryId;
    readonly Title: string;
    readonly Duration: ContentTicks;
    readonly QuickHash: string;
    readonly Thumbnail: ThumbnailId | null;
    readonly AddedBy: MemberId;
    readonly Alignable: boolean;
    readonly Holders: readonly Holder[];
}

/** Who the room is following, and since when. */
export interface LeaderInfo {
    readonly Member: MemberId;
    readonly Epoch: Epoch;
    readonly Reason: LeaderChangeReason;
    readonly Since: WireTime;
}

/** Whether the room is playing, and what. */
export type Playback =
    | { readonly State: 'Idle' }
    | { readonly State: 'Playing'; readonly Entry: EntryId; readonly Position: ContentTicks; readonly At: WireTime }
    | { readonly State: 'Paused'; readonly Entry: EntryId; readonly Position: ContentTicks }
    | { readonly State: 'Waiting'; readonly Entry: EntryId; readonly Position: ContentTicks };

/**
 * One line of chat, including the lines the room writes about itself.
 *
 * `From` is `null` when the room is narrating, and then `Text` is a catalogue key rather than
 * something somebody typed. Only a line with `From: null` is ever looked up in the catalogue:
 * otherwise anybody could type a key and have the room appear to say it.
 */
export interface ChatLine {
    readonly From: MemberId | null;
    readonly Text: string;
    readonly At: WireTime;
}

/** Everything a client needs to draw a room, and the whole of what it is told on arrival. */
export interface RoomSnapshot {
    readonly Room: RoomId;
    /** What somebody called the room, or null when nobody has. */
    readonly Name: string | null;
    readonly Members: readonly MemberInfo[];
    readonly Entries: readonly EntryId[];
    readonly Details: readonly EntryInfo[];
    readonly Leader: LeaderInfo | null;
    readonly Playback: Playback;
    readonly Chat: readonly ChatLine[];
    readonly Now: WireTime;
}

/** A file somebody is bringing to the playlist. Nothing in it was typed by anybody. */
export interface NewEntry {
    readonly Title: string;
    readonly Duration: ContentTicks;
    readonly QuickHash: string;
    readonly Path: string;
    readonly Thumbnail: ThumbnailId | null;
}

/** What a member's agent reports about its own copy of an entry. */
export interface SourceDeclaration {
    readonly Entry: EntryId;
    readonly QuickHash: string;
    readonly Duration: LocalTicks;
    readonly Path: string;
}

/** How steady a member has been, sent every few seconds. */
export interface Metrics {
    readonly RttMs: number;
    readonly JitterMs: number;
    readonly BufferingEvents: number;
    readonly OnBattery: boolean;
    /** This member's own measurement of how far its playback sits from the reference. */
    readonly DriftMs: number;
}

/** What the room tells the players to do. Positions are always on the content timeline. */
export type Command =
    | { readonly Command: 'Play'; readonly Entry: EntryId; readonly Position: ContentTicks; readonly At: WireTime }
    | { readonly Command: 'Pause'; readonly Entry: EntryId; readonly Position: ContentTicks }
    | { readonly Command: 'Seek'; readonly Entry: EntryId; readonly Position: ContentTicks; readonly At: WireTime }
    | { readonly Command: 'Sync'; readonly Entry: EntryId; readonly Position: ContentTicks; readonly At: WireTime }
    | { readonly Command: 'Stop' };

/**
 * Why the coordinator would not do something.
 *
 * There is no variant for "not allowed": nobody owns a room, so there is nothing anybody is
 * forbidden to do in one.
 */
export type Rejection =
    | 'UnknownRoom'
    | 'UnknownEntry'
    | 'UnknownMember'
    | 'Superseded'
    | 'StaleEpoch'
    | 'TooFast';

/** The copy that defines the timeline: same rate, no shift. */
export const IDENTITY_MAP: SourceMap = { Scale: 1.0, Offset: 0 as ContentTicks };

/** Maps a position on a member's copy onto the content timeline. */
export const toContent = (map: SourceMap, t: LocalTicks): ContentTicks =>
    (Math.round(t * map.Scale) + map.Offset) as ContentTicks;

/** Maps a position on the content timeline back onto a member's copy. */
export const toLocal = (map: SourceMap, t: ContentTicks): LocalTicks =>
    Math.round((t - map.Offset) / map.Scale) as LocalTicks;
