/**
 * The two timelines, kept apart by the type system.
 *
 * Every position mpv reports is a {@link LocalTicks}: it is a position on *this* member's own
 * copy. Every position the room talks about is a {@link ContentTicks}: a position on the
 * timeline of whoever's copy defines the entry. {@link SourceMap} is the only bridge between
 * them, exactly as in `coordinator/proto/src/lib.rs`.
 *
 * TypeScript has no newtypes, so both are branded numbers. The brands are erased at runtime —
 * on the wire they are plain integers, which is what `serde` does with a newtype struct — but
 * they make `toContent(someContentTicks)` a compile error, which is the whole point.
 */

declare const localBrand: unique symbol;
declare const contentBrand: unique symbol;

/** Ticks on this member's own copy: what mpv reports. */
export type LocalTicks = number & { readonly [localBrand]: true };

/** Ticks on the timeline of the entry's content reference: what the room talks about. */
export type ContentTicks = number & { readonly [contentBrand]: true };

/** Ten thousand ticks is one millisecond. */
export const TICKS_PER_MS = 10_000;

export function localTicks(ticks: number): LocalTicks {
    return Math.round(ticks) as LocalTicks;
}

export function contentTicks(ticks: number): ContentTicks {
    return Math.round(ticks) as ContentTicks;
}

export function localFromMs(ms: number): LocalTicks {
    return localTicks(ms * TICKS_PER_MS);
}

export function contentFromMs(ms: number): ContentTicks {
    return contentTicks(ms * TICKS_PER_MS);
}

export function localToMs(t: LocalTicks): number {
    return t / TICKS_PER_MS;
}

export function contentToMs(t: ContentTicks): number {
    return t / TICKS_PER_MS;
}

/** Seconds, for ffmpeg and mpv, which both speak seconds. */
export function localToSeconds(t: LocalTicks): number {
    return t / (TICKS_PER_MS * 1000);
}

export function localFromSeconds(seconds: number): LocalTicks {
    return localTicks(seconds * TICKS_PER_MS * 1000);
}

/**
 * The mapping from this member's copy onto the content timeline:
 * `content = local · Scale + Offset`.
 *
 * The fields are spelled as the wire spells them, which is how `proto`'s `SourceMap` arrives
 * after `serde` has renamed it. One shape means there is no conversion function between the
 * room's map and this one, and therefore no conversion function to get wrong.
 */
export interface SourceMap {
    readonly Scale: number;
    readonly Offset: ContentTicks;
}

/** The copy that defines the timeline: same rate, no shift. */
export const IDENTITY_MAP: SourceMap = { Scale: 1, Offset: contentTicks(0) };

export function manualMap(offset: ContentTicks): SourceMap {
    return { Scale: 1, Offset: offset };
}

export function toContent(map: SourceMap, t: LocalTicks): ContentTicks {
    return contentTicks(Math.round(t * map.Scale) + map.Offset);
}

export function toLocal(map: SourceMap, t: ContentTicks): LocalTicks {
    return localTicks(Math.round((t - map.Offset) / map.Scale));
}

/**
 * The local playback rate that makes content time advance at 1x. A copy that runs 4 % fast
 * (`scale = 25/23.976`) has to be played at 23.976/25 for the room's second to be a second.
 */
export function baseRate(map: SourceMap): number {
    return 1 / map.Scale;
}

/** A moment, as milliseconds since the Unix epoch in UTC. The wire carries no time zones. */
export type WireTime = number;
