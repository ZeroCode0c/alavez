/**
 * Moving a row, as arithmetic.
 *
 * A drag is three questions and none of them need a browser: where would it land, how far
 * does everything else slide, and what order does the drop ask for. They are here, away from
 * the pointer, because the thing that goes wrong in a sortable list is never the pointer —
 * it is the off-by-one between "take it out, put it back at `to`" and "swap with `to`", and
 * the flicker of a row that changes its mind twice in one pixel.
 */

import { describe, expect, it } from 'vitest';
import { arrange, dropIndex, moved, shiftOf, type Slot } from '../src/room/reorder.js';
import type { EntryId } from '../src/wire/ids.js';

/** Rows of one height, the gap the stylesheet leaves between them included. */
const rows = (count: number, height = 80, gap = 10): readonly Slot[] =>
    Array.from({ length: count }, (_unused, i) => ({ top: i * (height + gap), height }));

/** One pitch: the distance from a row's middle to the next row's middle. */
const PITCH = 90;

describe('where a dragged row lands', () => {
    it('is where it started, while it has not been dragged', () => {
        expect(dropIndex(rows(4), 1, 0)).toBe(1);
    });

    it('stays put until the row has passed its neighbour\'s middle', () => {
        // Half a row of travel either way. Anything less and the list changes its mind twice
        // in a pixel, which is the one thing a drag must never do.
        expect(dropIndex(rows(4), 1, PITCH - 1)).toBe(1);
        expect(dropIndex(rows(4), 1, -(PITCH - 1))).toBe(1);
    });

    it('takes the next place once it has', () => {
        expect(dropIndex(rows(4), 1, PITCH + 1)).toBe(2);
        expect(dropIndex(rows(4), 1, -(PITCH + 1))).toBe(0);
    });

    it('passes as many rows as it was dragged over', () => {
        expect(dropIndex(rows(5), 0, PITCH * 3 + 1)).toBe(3);
        expect(dropIndex(rows(5), 4, -(PITCH * 3 + 1))).toBe(1);
    });

    it('stops at the ends, however far it is dragged', () => {
        expect(dropIndex(rows(4), 1, 10_000)).toBe(3);
        expect(dropIndex(rows(4), 1, -10_000)).toBe(0);
    });

    it('measures each row it passes, because rows are not all the same height', () => {
        // The second row carries a shift slider and is half as tall again. Travelling to its
        // middle is further than travelling to a plain row's middle, and the list must ask the
        // row rather than multiply by a height it assumed.
        const tall: readonly Slot[] = [
            { top: 0, height: 80 },
            { top: 90, height: 120 },
            { top: 220, height: 80 },
        ];
        expect(dropIndex(tall, 0, 109)).toBe(0);
        expect(dropIndex(tall, 0, 111)).toBe(1);
    });

    it('says nothing about a row that is not there', () => {
        expect(dropIndex(rows(2), 7, 500)).toBe(7);
    });
});

describe('how far the other rows slide', () => {
    it('leaves the dragged row to the pointer', () => {
        expect(shiftOf(1, 1, 3, 90)).toBe(0);
    });

    it('lifts everything the row has passed on its way down', () => {
        expect(shiftOf(2, 1, 3, 90)).toBe(-90);
        expect(shiftOf(3, 1, 3, 90)).toBe(-90);
    });

    it('drops everything the row has passed on its way up', () => {
        expect(shiftOf(1, 3, 1, 90)).toBe(90);
        expect(shiftOf(2, 3, 1, 90)).toBe(90);
    });

    it('leaves everything it has not passed where it is', () => {
        expect(shiftOf(0, 1, 3, 90)).toBe(0);
        expect(shiftOf(4, 1, 3, 90)).toBe(0);
        expect(shiftOf(0, 3, 1, 90)).toBe(0);
    });
});

describe('the order a drop asks for', () => {
    const list = ['a', 'b', 'c', 'd'];

    it('takes the item out and puts it back, which is what MoveEntry means', () => {
        // Not a swap. The coordinator removes then inserts, so a row moved from 0 to 2 lands
        // *after* two rows, and `['c','b','a','d']` would be the room disagreeing with itself.
        expect(moved(list, 0, 2)).toEqual(['b', 'c', 'a', 'd']);
        expect(moved(list, 3, 0)).toEqual(['d', 'a', 'b', 'c']);
    });

    it('puts it exactly where it was asked for', () => {
        for (let from = 0; from < list.length; from++) {
            for (let to = 0; to < list.length; to++) {
                expect(moved(list, from, to)[to], `${from}->${to}`).toBe(list[from]);
            }
        }
    });

    it('keeps every item, whatever is asked', () => {
        for (let from = 0; from < list.length; from++) {
            for (let to = 0; to < list.length; to++) {
                expect([...moved(list, from, to)].sort()).toEqual([...list].sort());
            }
        }
    });

    it('changes nothing when the row is not there', () => {
        expect(moved(list, 9, 0)).toEqual(list);
    });
});

describe('showing the order that was asked for', () => {
    const entry = (id: string) => ({ Id: id as EntryId });
    const playlist = [entry('a'), entry('b'), entry('c')];

    it('shows the room\'s order when nothing has been asked', () => {
        expect(arrange(playlist, null)).toBe(playlist);
    });

    it('shows the asked-for order while it is about these entries', () => {
        const order = ['c', 'a', 'b'] as EntryId[];
        expect(arrange(playlist, order).map((e) => e.Id)).toEqual(['c', 'a', 'b']);
    });

    it('drops an order about a playlist somebody has since added to', () => {
        // Somebody else's add arrived between the drop and the answer. A stale opinion about
        // where one row goes must never outrank what the room says the playlist is.
        const order = ['c', 'a', 'b'] as EntryId[];
        const grown = [...playlist, entry('d')];
        expect(arrange(grown, order)).toBe(grown);
    });

    it('drops an order about a playlist somebody has since taken from', () => {
        const order = ['c', 'a', 'b'] as EntryId[];
        const shrunk = [entry('a'), entry('b')];
        expect(arrange(shrunk, order)).toBe(shrunk);
    });

    it('refuses an order that names one entry twice', () => {
        const order = ['a', 'a', 'b'] as EntryId[];
        expect(arrange(playlist, order)).toBe(playlist);
    });
});
