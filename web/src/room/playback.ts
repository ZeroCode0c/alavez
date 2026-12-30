/**
 * Where the room is, in content time.
 *
 * The browser is not a player, so it does not know where `mpv` is: it knows where the room
 * said it was and when, and it extrapolates between snapshots. Nothing here drives anything —
 * it only draws a bar and a pair of timestamps.
 */

import {
    TICKS_PER_MS,
    contentTicks,
    type ContentTicks,
    type EntryId,
    type WireTime,
} from '../wire/ids.js';
import type { Playback, RoomSnapshot } from '../wire/types.js';

/** Which entry the room is on, when it is on one. */
export const entryOf = (playback: Playback): EntryId | null =>
    playback.State === 'Idle' ? null : playback.Entry;

/** Whether the room is actually moving. */
export const isRunning = (playback: Playback): boolean => playback.State === 'Playing';

/**
 * The position the room is at, by the coordinator's clock.
 *
 * `Playing` carries a reference position and the moment it held, so the position now is the
 * one plus the other; `Paused` and `Waiting` are standing still at theirs.
 */
export const positionAt = (
    playback: Playback,
    now: WireTime,
    duration: ContentTicks | null = null,
): ContentTicks | null => {
    if (playback.State === 'Idle') return null;
    if (playback.State !== 'Playing') return playback.Position;
    const elapsed = Math.max(0, now - playback.At) * TICKS_PER_MS;
    const at = playback.Position + elapsed;
    return contentTicks(duration === null ? at : Math.min(at, duration));
};

/** How far through an entry the room is, from 0 to 1. */
export const progressOf = (position: ContentTicks | null, duration: ContentTicks): number => {
    if (position === null || duration <= 0) return 0;
    return Math.min(1, Math.max(0, position / duration));
};

/** `h:mm:ss`, or `mm:ss` under an hour, from content ticks. */
export const clockText = (ticks: ContentTicks): string => {
    const total = Math.max(0, Math.round(ticks / TICKS_PER_MS / 1000));
    const seconds = total % 60;
    const minutes = Math.floor(total / 60) % 60;
    const hours = Math.floor(total / 3600);
    const pad = (n: number): string => String(n).padStart(2, '0');
    return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
};

/** The entry the room is on, with its details, when the playlist has them. */
export const nowPlaying = (
    snapshot: RoomSnapshot,
): { readonly entry: RoomSnapshot['Details'][number]; readonly playback: Playback } | null => {
    const id = entryOf(snapshot.Playback);
    if (id === null) return null;
    const entry = snapshot.Details.find((d) => d.Id === id);
    return entry === undefined ? null : { entry, playback: snapshot.Playback };
};
