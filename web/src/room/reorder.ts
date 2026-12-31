/**
 * Where a dragged row lands.
 *
 * Geometry, and nothing else: no DOM, no events, no state. The rows are measured once when a
 * drag begins and these functions answer the two questions that follow — where the row would
 * land, and how far every other row has to slide to leave the gap for it. Keeping them here
 * is what makes a drag testable without a browser.
 *
 * The order a drop asks for is the order the playlist shows at once, before the coordinator
 * has said anything back ({@link arrange}): a reorder that waits for a round trip feels like
 * a reorder that did not work.
 */

import type { EntryId } from '../wire/ids.js';

/** A row as it sat when the drag began, in page pixels. */
export interface Slot {
    /** Its top edge. */
    readonly top: number;
    /** How tall it is. Rows differ: a row with a shift on it is taller than one without. */
    readonly height: number;
}

const centreOf = (slot: Slot): number => slot.top + slot.height / 2;

/**
 * Which place a row dragged `by` pixels would take.
 *
 * The rule is the one every list uses, and it is the reason a drag does not flicker: a row
 * takes its neighbour's place only once its middle has passed that neighbour's middle. Half a
 * row of travel in either direction, so there is never a pixel where two answers are both
 * nearly right.
 */
export const dropIndex = (slots: readonly Slot[], from: number, by: number): number => {
    const own = slots[from];
    if (own === undefined) return from;
    const centre = centreOf(own) + by;
    let to = from;
    if (by < 0) {
        for (let i = from - 1; i >= 0; i--) {
            const other = slots[i];
            if (other === undefined || centre >= centreOf(other)) break;
            to = i;
        }
    } else {
        for (let i = from + 1; i < slots.length; i++) {
            const other = slots[i];
            if (other === undefined || centre <= centreOf(other)) break;
            to = i;
        }
    }
    return to;
};

/**
 * How far a row that is *not* being dragged slides, so that the gap follows the drag.
 *
 * One row's worth, up or down, for everything the dragged row has passed. Nothing else moves.
 */
export const shiftOf = (index: number, from: number, to: number, lift: number): number => {
    if (index === from) return 0;
    if (to > from && index > from && index <= to) return -lift;
    if (to < from && index >= to && index < from) return lift;
    return 0;
};

/**
 * The list with one item moved, counted in the list it leaves behind.
 *
 * The same arithmetic the coordinator does: take the entry out, then put it back at `to`.
 * `MoveEntry` means that and not "swap with the row at `to`", so this is what the room must
 * draw if the optimistic order is to match the one that comes back.
 */
export const moved = <T>(items: readonly T[], from: number, to: number): readonly T[] => {
    const item = items[from];
    if (item === undefined) return items;
    const rest = [...items.slice(0, from), ...items.slice(from + 1)];
    const at = Math.max(0, Math.min(rest.length, to));
    return [...rest.slice(0, at), item, ...rest.slice(at)];
};

/**
 * The entries in the order a drop asked for, while that order is still about these entries.
 *
 * An order that names a different set of entries is somebody else's playlist by now — they
 * added one, or removed one — and a stale opinion about where a row goes must never outrank
 * what the room says. In that case this hands back exactly what it was given.
 */
export const arrange = <T extends { readonly Id: EntryId }>(
    entries: readonly T[],
    order: readonly EntryId[] | null,
): readonly T[] => {
    if (order === null || order.length !== entries.length) return entries;
    const byId = new Map(entries.map((entry) => [entry.Id, entry]));
    const wanted: T[] = [];
    for (const id of order) {
        const entry = byId.get(id);
        // Gone, or named twice: either way the order is not about these entries.
        if (entry === undefined) return entries;
        byId.delete(id);
        wanted.push(entry);
    }
    return wanted.length === entries.length ? wanted : entries;
};
