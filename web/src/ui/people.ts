/**
 * Small things about people: their initial and the colour of their square.
 *
 * Both are derived from the id, so two clients draw the same person the same way without the
 * coordinator sending a colour. It has nothing to do with the availability colours, which mean
 * something; these only tell one person apart from another.
 */

import type { MemberId } from '../wire/ids.js';

/** The squares members are drawn with. */
export const CHIPS = ['#7aa2f7', '#4dd0c7', '#c4a6f7', '#d97757', '#e5b94e'] as const;

/** Which square is this person's. Stable, and the same in everybody's browser. */
export const chipFor = (id: MemberId | null): string => {
    if (id === null) return CHIPS[0];
    let hash = 0;
    for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
    return CHIPS[hash % CHIPS.length] as string;
};

/** The letter in the square. */
export const initialOf = (name: string): string => {
    const trimmed = name.trim();
    return trimmed === '' ? '?' : [...trimmed][0]!.toUpperCase();
};
