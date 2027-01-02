/** Invented pieces of a room, for the tests. Nothing here is anybody's real anything. */

import { contentTicks, type ContentTicks, type EntryId, type MemberId } from '../src/wire/ids.js';
import type { EntryInfo, Holder, Holding, MemberInfo, RoomSnapshot } from '../src/wire/types.js';

/** A member id. */
export const who = (n: number): MemberId => `m-${n}` as MemberId;

/** An entry id. */
export const what = (n: number): EntryId => `e-${n}` as EntryId;

/** Minutes as content ticks. */
export const mins = (m: number): ContentTicks => contentTicks(m * 60 * 1000 * 10_000);

/** Somebody in a room. */
export const member = (n: number, over: Partial<MemberInfo> = {}): MemberInfo => ({
    Id: who(n),
    Name: `Member ${n}`,
    Presence: 'Here',
    HasAgent: true,
    DriftMs: 0,
    ManualToleranceMs: null,
    Smooth: false,
    Score: 100,
    RttMs: 30,
    ToleranceMs: 180,
    Buffering: false,
    OnBattery: false,
    ...over,
});

/** Somebody who can play an entry. */
export const holder = (n: number, holding: Holding = 'Exact'): Holder => ({
    Member: who(n),
    Holding: holding,
    Map: holding === 'Exact' ? { Scale: 1, Offset: contentTicks(0) } : null,
    Path: `/media/library/${n}/copy.mkv`,
    Manual: null,
});

/** A playlist entry. */
export const entry = (n: number, holders: readonly Holder[], over: Partial<EntryInfo> = {}): EntryInfo => ({
    Id: what(n),
    Title: `Entry ${n}`,
    Duration: mins(90),
    QuickHash: 'e59c5111c783a536',
    Thumbnail: null,
    AddedBy: who(1),
    Alignable: true,
    Holders: holders,
    ...over,
});

/** A whole room. */
export const snapshot = (over: Partial<RoomSnapshot> = {}): RoomSnapshot => ({
    Room: 'r-test' as RoomSnapshot['Room'],
    Name: null,
    Members: [member(1), member(2)],
    Entries: [what(1)],
    Details: [entry(1, [holder(1), holder(2)])],
    Leader: null,
    Playback: { State: 'Idle' },
    Chat: [],
    Now: 1_767_000_000_000,
    ...over,
});
