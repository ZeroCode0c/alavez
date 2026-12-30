/**
 * The names things go by on the wire.
 *
 * Mirrors `coordinator/proto/src/ids.rs`. Every identifier is its own type there and its own
 * type here, for the same reason: it costs nothing and it stops a room id being passed where
 * an entry id belongs. They are all strings underneath, so decoding is a cast, not a parse.
 */

declare const brand: unique symbol;

/** An opaque string identifier, distinct from every other one. */
type Opaque<Name extends string> = string & { readonly [brand]: Name };

/** A room. It appears in the invite link next to the token. */
export type RoomId = Opaque<'RoomId'>;

/** The bearer of a room: holding it is the whole of membership. Treat it like a password. */
export type RoomToken = Opaque<'RoomToken'>;

/** A person in a room, minted once on their first join and kept by their clients. */
export type MemberId = Opaque<'MemberId'>;

/** One playlist entry. */
export type EntryId = Opaque<'EntryId'>;

/** A representative frame, fetched over HTTP from the coordinator that was given it. */
export type ThumbnailId = Opaque<'ThumbnailId'>;

/** A connection belonging to a member. Minted per connection and never reused. */
export type AttachmentId = number;

/** Which election a leader was chosen in. */
export type Epoch = number;

/** A moment, as milliseconds since the Unix epoch in UTC. The wire carries no local time. */
export type WireTime = number;

/** Which of a member's two connections this is. */
export type AttachmentKind = 'Room' | 'Agent';

/** 10 000 ticks is one millisecond. */
export const TICKS_PER_MS = 10_000;

/** Ticks on a member's own copy: what its player reports. */
export type LocalTicks = number & { readonly [brand]: 'LocalTicks' };

/** Ticks on the timeline of the entry's content reference: what the room talks about. */
export type ContentTicks = number & { readonly [brand]: 'ContentTicks' };

/** Reads a string from the wire as the identifier it is. */
export const asId = <T extends string>(s: string): T => s as T;

/** Reads a number from the wire as content time. */
export const contentTicks = (n: number): ContentTicks => n as ContentTicks;

/** Reads a number from the wire as local time. */
export const localTicks = (n: number): LocalTicks => n as LocalTicks;

/** Content ticks as whole milliseconds, for anything a person reads. */
export const ticksToMs = (t: ContentTicks | LocalTicks): number => Math.round(t / TICKS_PER_MS);

/** Milliseconds as content ticks. */
export const msToContentTicks = (ms: number): ContentTicks => contentTicks(ms * TICKS_PER_MS);
