/**
 * Turning frames into text and back.
 *
 * The coordinator is `serde`, which refuses anything it does not recognise and says why. This
 * side has no `serde`, so the refusal is written out: an unknown tag, a missing `Data`, or a
 * snapshot with a spelling the room does not know is a {@link WireError}, loud and at the
 * edge, rather than `undefined` surfacing three components deep.
 *
 * A variant carrying nothing is the tag alone. `{"Type":"Leave","Data":null}` is **not** the
 * same frame to `serde` and is never produced here.
 */

import {
    CLIENT_UNIT_FRAMES,
    SERVER_FRAME_TYPES,
    SERVER_UNIT_FRAMES,
    type ClientFrame,
    type ServerFrame,
    type ServerFrameType,
} from './frames.js';
import type { EntryInfo, Holder, MemberInfo, Playback, RoomSnapshot } from './types.js';

/** A frame that is not one. */
export class WireError extends Error {
    /** What was wrong with it, in a form safe to log. */
    public readonly detail: string;

    public constructor(message: string, detail = '') {
        super(detail ? `${message} (${detail})` : message);
        this.name = 'WireError';
        this.detail = detail;
    }
}

const PRESENCE = new Set(['Here', 'Abandoned']);
const HOLDING = new Set(['Exact', 'NeedsAlignment', 'Aligning', 'Aligned']);
const PLAYBACK = new Set(['Idle', 'Playing', 'Paused', 'Waiting']);
const REJECTION = new Set([
    'UnknownRoom',
    'UnknownEntry',
    'UnknownMember',
    'Superseded',
    'StaleEpoch',
    'TooFast',
]);
const COMMAND = new Set(['Play', 'Pause', 'Seek', 'Sync', 'Stop']);
const SERVER_TAGS: ReadonlySet<string> = new Set(SERVER_FRAME_TYPES);
const SERVER_UNIT: ReadonlySet<string> = new Set(SERVER_UNIT_FRAMES);
const CLIENT_UNIT: ReadonlySet<string> = new Set(CLIENT_UNIT_FRAMES);

const isRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);

const field = (data: Record<string, unknown>, key: string, where: string): unknown => {
    if (!(key in data)) throw new WireError(`${where} has no ${key}`);
    return data[key];
};

const str = (data: Record<string, unknown>, key: string, where: string): string => {
    const v = field(data, key, where);
    if (typeof v !== 'string') throw new WireError(`${where}.${key} is not a string`, typeof v);
    return v;
};

const num = (data: Record<string, unknown>, key: string, where: string): number => {
    const v = field(data, key, where);
    if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw new WireError(`${where}.${key} is not a number`, String(v));
    }
    return v;
};

const bool = (data: Record<string, unknown>, key: string, where: string): boolean => {
    const v = field(data, key, where);
    if (typeof v !== 'boolean') throw new WireError(`${where}.${key} is not a boolean`, typeof v);
    return v;
};

const list = (data: Record<string, unknown>, key: string, where: string): unknown[] => {
    const v = field(data, key, where);
    if (!Array.isArray(v)) throw new WireError(`${where}.${key} is not a list`, typeof v);
    return v;
};

const oneOf = (
    data: Record<string, unknown>,
    key: string,
    allowed: ReadonlySet<string>,
    where: string,
): string => {
    const v = str(data, key, where);
    if (!allowed.has(v)) throw new WireError(`${where}.${key} is not a spelling this room knows`, v);
    return v;
};

const checkHolder = (v: unknown): void => {
    if (!isRecord(v)) throw new WireError('a holder is not an object');
    str(v, 'Member', 'Holder');
    str(v, 'Path', 'Holder');
    oneOf(v, 'Holding', HOLDING, 'Holder');
    const map = field(v, 'Map', 'Holder');
    if (map !== null) {
        if (!isRecord(map)) throw new WireError('Holder.Map is not an object');
        num(map, 'Scale', 'SourceMap');
        num(map, 'Offset', 'SourceMap');
    }
    // A shift nobody set is an explicit null, never a missing key: "none" and "the
    // coordinator forgot to say" are different things and a page must not have to guess.
    const manual = field(v, 'Manual', 'Holder');
    if (manual !== null) num(v, 'Manual', 'Holder');
};

const checkEntry = (v: unknown): void => {
    if (!isRecord(v)) throw new WireError('an entry is not an object');
    str(v, 'Id', 'EntryInfo');
    str(v, 'Title', 'EntryInfo');
    num(v, 'Duration', 'EntryInfo');
    str(v, 'QuickHash', 'EntryInfo');
    str(v, 'AddedBy', 'EntryInfo');
    bool(v, 'Alignable', 'EntryInfo');
    const thumb = field(v, 'Thumbnail', 'EntryInfo');
    if (thumb !== null && typeof thumb !== 'string') {
        throw new WireError('EntryInfo.Thumbnail is neither a thumbnail nor null');
    }
    for (const holder of list(v, 'Holders', 'EntryInfo')) checkHolder(holder);
};

const checkMember = (v: unknown): void => {
    if (!isRecord(v)) throw new WireError('a member is not an object');
    str(v, 'Id', 'MemberInfo');
    str(v, 'Name', 'MemberInfo');
    oneOf(v, 'Presence', PRESENCE, 'MemberInfo');
    bool(v, 'HasAgent', 'MemberInfo');
    num(v, 'Score', 'MemberInfo');
    num(v, 'RttMs', 'MemberInfo');
    num(v, 'ToleranceMs', 'MemberInfo');
    // Same rule as Holder.Manual: nobody asking is an explicit null, not a missing key.
    if (field(v, 'ManualToleranceMs', 'MemberInfo') !== null) num(v, 'ManualToleranceMs', 'MemberInfo');
    bool(v, 'Smooth', 'MemberInfo');
    bool(v, 'Buffering', 'MemberInfo');
    bool(v, 'OnBattery', 'MemberInfo');
};

const checkPlayback = (v: unknown): void => {
    if (!isRecord(v)) throw new WireError('Playback is not an object');
    const state = oneOf(v, 'State', PLAYBACK, 'Playback');
    if (state === 'Idle') return;
    str(v, 'Entry', `Playback/${state}`);
    num(v, 'Position', `Playback/${state}`);
    if (state === 'Playing') num(v, 'At', 'Playback/Playing');
};

const checkChatLine = (v: unknown): void => {
    if (!isRecord(v)) throw new WireError('a chat line is not an object');
    const from = field(v, 'From', 'ChatLine');
    if (from !== null && typeof from !== 'string') {
        throw new WireError('ChatLine.From is neither a member nor null');
    }
    str(v, 'Text', 'ChatLine');
    num(v, 'At', 'ChatLine');
};

/**
 * Checks a snapshot deeply enough that the reducer cannot be surprised.
 *
 * It is not a full schema: a field the room does not read is not checked. What it does check
 * is every enumerated spelling, because a tag that quietly changes spelling is the one
 * protocol bug that shows up as a room that will not open.
 */
export const checkSnapshot = (v: unknown): RoomSnapshot => {
    if (!isRecord(v)) throw new WireError('the snapshot is not an object');
    str(v, 'Room', 'RoomSnapshot');
    num(v, 'Now', 'RoomSnapshot');
    for (const m of list(v, 'Members', 'RoomSnapshot')) checkMember(m);
    for (const e of list(v, 'Entries', 'RoomSnapshot')) {
        if (typeof e !== 'string') throw new WireError('RoomSnapshot.Entries holds a non-id');
    }
    for (const d of list(v, 'Details', 'RoomSnapshot')) checkEntry(d);
    for (const c of list(v, 'Chat', 'RoomSnapshot')) checkChatLine(c);
    checkPlayback(field(v, 'Playback', 'RoomSnapshot'));
    const leader = field(v, 'Leader', 'RoomSnapshot');
    if (leader !== null) {
        if (!isRecord(leader)) throw new WireError('RoomSnapshot.Leader is not an object');
        str(leader, 'Member', 'LeaderInfo');
        num(leader, 'Epoch', 'LeaderInfo');
        str(leader, 'Reason', 'LeaderInfo');
        num(leader, 'Since', 'LeaderInfo');
    }
    return v as unknown as RoomSnapshot;
};

const checkServerData = (type: ServerFrameType, data: Record<string, unknown>): void => {
    switch (type) {
        case 'Welcome':
            str(data, 'Member', 'Welcome');
            num(data, 'Attachment', 'Welcome');
            checkSnapshot(field(data, 'Snapshot', 'Welcome'));
            return;
        case 'Snapshot':
            checkSnapshot(field(data, 'Snapshot', 'Snapshot'));
            return;
        case 'TimeReply':
            num(data, 'Sent', 'TimeReply');
            num(data, 'Received', 'TimeReply');
            num(data, 'Replied', 'TimeReply');
            return;
        case 'MemberChanged':
            checkMember(field(data, 'Member', 'MemberChanged'));
            return;
        case 'MemberGone':
            str(data, 'Member', 'MemberGone');
            return;
        case 'PlaylistChanged':
            for (const e of list(data, 'Entries', 'PlaylistChanged')) {
                if (typeof e !== 'string') throw new WireError('PlaylistChanged.Entries holds a non-id');
            }
            for (const d of list(data, 'Details', 'PlaylistChanged')) checkEntry(d);
            return;
        case 'EntryChanged':
            checkEntry(field(data, 'Entry', 'EntryChanged'));
            return;
        case 'SourceStatus':
            str(data, 'Entry', 'SourceStatus');
            checkHolder(field(data, 'Holder', 'SourceStatus'));
            return;
        case 'LeaderChanged': {
            const leader = field(data, 'Leader', 'LeaderChanged');
            if (leader === null) return;
            if (!isRecord(leader)) throw new WireError('LeaderChanged.Leader is not an object');
            str(leader, 'Member', 'LeaderInfo');
            num(leader, 'Epoch', 'LeaderInfo');
            str(leader, 'Reason', 'LeaderInfo');
            num(leader, 'Since', 'LeaderInfo');
            return;
        }
        case 'Act': {
            const command = oneOf(data, 'Command', COMMAND, 'Act');
            if (command === 'Stop') return;
            str(data, 'Entry', `Act/${command}`);
            num(data, 'Position', `Act/${command}`);
            if (command !== 'Pause') num(data, 'At', `Act/${command}`);
            return;
        }
        case 'Said':
            checkChatLine(field(data, 'Line', 'Said'));
            return;
        case 'Rejected':
            oneOf(data, 'Reason', REJECTION, 'Rejected');
            return;
        case 'Noticed':
            str(data, 'Text', 'Noticed');
            return;
        case 'PickFor':
            // Addressed to this member's *agent*, like `Pick`, and checked here anyway: the
            // room reads every frame the coordinator can emit, so that a tag it does not act
            // on is still a tag it cannot be confused by.
            str(data, 'Entry', 'PickFor');
            return;
        case 'Ping':
        case 'Pick':
            return;
    }
};

/** Reads one frame from the coordinator, or says what stopped it. */
export const decodeServerFrame = (text: string): ServerFrame => {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text) as unknown;
    } catch {
        throw new WireError('a frame that is not JSON', `${text.length} characters`);
    }
    if (!isRecord(parsed)) throw new WireError('a frame that is not an object');
    const type = parsed['Type'];
    if (typeof type !== 'string' || !SERVER_TAGS.has(type)) {
        throw new WireError('a tag this room does not speak', String(type));
    }
    const tag = type as ServerFrameType;
    if (SERVER_UNIT.has(tag)) {
        if ('Data' in parsed) throw new WireError(`${tag} carries nothing, but came with Data`);
        return { Type: tag } as ServerFrame;
    }
    const data = parsed['Data'];
    if (!isRecord(data)) throw new WireError(`${tag} came without its Data`);
    checkServerData(tag, data);
    return parsed as unknown as ServerFrame;
};

/** Writes one frame for the coordinator. */
export const encodeClientFrame = (frame: ClientFrame): string => {
    if (CLIENT_UNIT.has(frame.Type)) return JSON.stringify({ Type: frame.Type });
    return JSON.stringify(frame);
};

export type { EntryInfo, Holder, MemberInfo, Playback, RoomSnapshot };
