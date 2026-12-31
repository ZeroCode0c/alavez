/**
 * Picking a row up and putting it somewhere else.
 *
 * Pointer events and not HTML5 drag-and-drop: one code path for a mouse, a finger and a pen,
 * nothing that depends on a drag image the browser draws, and a row that follows the pointer
 * instead of a ghost that trails behind it. The arithmetic lives in `room/reorder.ts`, which
 * knows nothing about any of this and is tested on its own.
 *
 * The grip is a `<button>`, so the whole thing works without a pointer at all: focus it and
 * the arrow keys move the row. A list that can only be reordered by dragging cannot be
 * reordered by somebody using a keyboard, and the room has no second way in.
 */

import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { dropIndex, shiftOf, type Slot } from '../room/reorder.js';
import type { Ref } from 'preact';

/** A row in the air. */
export interface Drag {
    /** Which row is being carried, by its place in the list. */
    readonly from: number;
    /** Where it would land if it were let go now. */
    readonly to: number;
    /** How far it has travelled, in pixels. */
    readonly by: number;
}

/** What the playlist needs to draw a drag. */
export interface Reorder {
    /** Goes on the element the rows are inside. */
    readonly list: Ref<HTMLElement>;
    /** The drag in progress, if there is one. */
    readonly drag: Drag | null;
    /** How far one row sits from where it was drawn, in pixels. */
    readonly shift: (index: number) => number;
    /** Starts a drag from a row's grip. */
    readonly grab: (index: number) => (event: PointerEvent) => void;
}

/** Where a row sits on the page, scrolling included, so a wheel mid-drag changes nothing. */
const pageY = (event: { clientY: number }): number =>
    event.clientY + (typeof scrollY === 'number' ? scrollY : 0);

const slotsOf = (list: HTMLElement): readonly Slot[] =>
    [...list.querySelectorAll<HTMLElement>('[data-entry]')].map((row) => {
        const box = row.getBoundingClientRect();
        return { top: box.top + (typeof scrollY === 'number' ? scrollY : 0), height: box.height };
    });

/** The gap the stylesheet leaves between two rows, measured rather than assumed. */
const gapOf = (slots: readonly Slot[]): number => {
    const first = slots[0];
    const second = slots[1];
    if (first === undefined || second === undefined) return 0;
    return Math.max(0, second.top - (first.top + first.height));
};

/**
 * Drag-to-reorder for a list of `count` rows.
 *
 * `settle` is called once, on the drop, and only when the row actually changed places.
 */
export const useReorder = (
    count: number,
    settle: (from: number, to: number) => void,
): Reorder => {
    const list = useRef<HTMLElement>(null);
    const [drag, setDrag] = useState<Drag | null>(null);
    const held = useRef<{ from: number; slots: readonly Slot[]; at: number; lift: number } | null>(
        null,
    );
    const now = useRef<Drag | null>(null);
    now.current = drag;

    const grab = useCallback(
        (index: number) => (event: PointerEvent) => {
            if (event.button > 0) return;
            const host = list.current;
            if (host === null || count < 2) return;
            const slots = slotsOf(host);
            const own = slots[index];
            if (own === undefined) return;
            held.current = {
                from: index,
                slots,
                at: pageY(event),
                lift: own.height + gapOf(slots),
            };
            setDrag({ from: index, to: index, by: 0 });
            /*
             * Hold the pointer, so that letting go outside the window is still letting go.
             * The events keep bubbling to the window listeners below -- capture only changes
             * who they are aimed at -- so this costs nothing and closes the one way a row
             * could be left hanging in the air.
             */
            const grip = event.currentTarget;
            if (grip instanceof Element && typeof event.pointerId === 'number') {
                try {
                    grip.setPointerCapture(event.pointerId);
                } catch {
                    // A browser that will not: the window listeners still see the drop.
                }
            }
            // Otherwise the browser starts selecting text the moment the pointer moves.
            event.preventDefault();
        },
        [count],
    );

    const dragging = drag !== null;

    useEffect(() => {
        if (!dragging) return undefined;

        const move = (event: PointerEvent): void => {
            const carried = held.current;
            if (carried === null) return;
            const by = pageY(event) - carried.at;
            setDrag({ from: carried.from, to: dropIndex(carried.slots, carried.from, by), by });
        };

        const drop = (): void => {
            const carried = held.current;
            const where = now.current;
            held.current = null;
            setDrag(null);
            if (carried === null || where === null || where.to === carried.from) return;
            settle(carried.from, where.to);
        };

        // Let go of it where it was: a drag you did not mean to start has to be escapable.
        const give = (): void => {
            held.current = null;
            setDrag(null);
        };

        const key = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') give();
        };

        addEventListener('pointermove', move);
        addEventListener('pointerup', drop);
        addEventListener('pointercancel', give);
        addEventListener('keydown', key);
        return () => {
            removeEventListener('pointermove', move);
            removeEventListener('pointerup', drop);
            removeEventListener('pointercancel', give);
            removeEventListener('keydown', key);
        };
    }, [dragging, settle]);

    const shift = useCallback(
        (index: number): number => {
            const where = drag;
            const carried = held.current;
            if (where === null || carried === null) return 0;
            if (index === where.from) return where.by;
            return shiftOf(index, where.from, where.to, carried.lift);
        },
        [drag],
    );

    return { list, drag, shift, grab };
};
