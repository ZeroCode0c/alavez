/**
 * Whether two durations could belong to the same film.
 *
 * This is the coordinator's own rule for refusing a declaration (`core::source`), repeated
 * here because the agent needs to ask the question *before* it sends anything: a file whose
 * length lines up with an entry already in the playlist is probably another rip of it, and
 * turning that into a second entry is the quietest way this program can be wrong.
 *
 * It answers "could be", never "is". Two episodes of the same length pass it, which is why
 * nothing acts on the answer by itself: it is said to the person, who knows.
 */

import { TICKS_PER_MS } from '../ticks.ts';

/**
 * The frame-rate conversions two releases of one film are actually found at.
 *
 * The same family the correlator searches: PAL speed-up and the pulldowns between 23.976, 24
 * and 25 frames a second.
 */
const SCALES = [25 / 23.976, 23.976 / 25, 24 / 23.976, 23.976 / 24, 25 / 24, 24 / 25];

/** Ten seconds, in ticks. */
const TEN_SECONDS = 10 * 1000 * TICKS_PER_MS;

/**
 * Whether `mine` could be the same film as `theirs`.
 *
 * Within two per cent or ten seconds, whichever is kinder -- a trailer, a logo or a different
 * set of end credits is easily that -- or within one per cent once a frame-rate conversion is
 * allowed for. A length nobody has measured yet (zero or less) is not a match: unknown is not
 * the same as equal.
 */
export const looksLikeTheSameFilm = (mine: number | null, theirs: number | null): boolean => {
    if (mine === null || theirs === null) return false;
    const a = Number(mine);
    const b = Number(theirs);
    if (a <= 0 || b <= 0) return false;
    if (Math.abs(a - b) <= Math.max(0.02 * b, TEN_SECONDS)) return true;
    return SCALES.some((scale) => Math.abs(a * scale - b) <= 0.01 * b);
};
