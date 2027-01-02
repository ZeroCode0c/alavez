/**
 * @vitest-environment happy-dom
 *
 * Picking a row up, and the room showing the answer before the coordinator has given one.
 *
 * Two little arrows per row were the old way of saying "move this", and they could only ever
 * say "one place up": sending a row from the bottom of an evening's playlist to the top was
 * as many presses as there were rows. This is the drag that replaced them — and the keyboard
 * that has to go on working beside it, because a list that can only be dragged cannot be
 * ordered at all by somebody who is not holding a pointer.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { Playlist } from '../src/ui/Playlist.js';
import { speakerFor } from '../src/i18n/index.js';
import type { Actions } from '../src/ui/actions.js';
import type { ContentTicks, EntryId, MemberId } from '../src/wire/ids.js';
import type { EntryInfo, MemberInfo } from '../src/wire/types.js';

const me = 'm-me' as MemberId;

const nothing: Actions = {
    watch: () => {},
    pause: () => {},
    resume: () => {},
    remove: () => {},
    move: () => {},
    say: () => {},
    rename: () => {},
    renameRoom: () => {},
    addVideos: () => {},
    claimCopy: () => {},
    nudge: () => {},
    setSlack: () => {},
    setSmooth: () => undefined,
    leave: () => {},
};

const person: MemberInfo = {
    Id: me,
    Name: 'Me',
    Presence: 'Here',
    HasAgent: true,
    Score: 0,
    RttMs: 10,
    ToleranceMs: 50,
    Buffering: false,
    OnBattery: false,
    DriftMs: 0,
    ManualToleranceMs: null,
    Smooth: false,
};

const entry = (id: string, title: string): EntryInfo => ({
    Id: id as EntryId,
    Title: title,
    Duration: (3_600 * 10_000_000) as unknown as ContentTicks,
    QuickHash: `hash-${id}`,
    Thumbnail: null,
    AddedBy: me,
    Alignable: true,
    Holders: [{ Member: me, Holding: 'Exact', Map: null, Path: `/films/${id}.mkv`, Manual: null }],
});

const four = [entry('a', 'Uno'), entry('b', 'Dos'), entry('c', 'Tres'), entry('d', 'Cuatro')];

let host: HTMLElement | null = null;

const draw = (entries: readonly EntryInfo[], actions: Actions = nothing): HTMLElement => {
    host ??= document.createElement('div');
    if (!host.isConnected) document.body.append(host);
    act(() => {
        render(
            <Playlist
                entries={entries}
                members={[person]}
                me={me}
                current={null}
                hasAgent
                inviteUrl="http://room.invalid/n/demo"
                speaker={speakerFor('en')}
                actions={actions}
            />,
            host as HTMLElement,
        );
    });
    return host as HTMLElement;
};

afterEach(() => {
    if (host !== null) {
        act(() => render(null, host as HTMLElement));
        host.remove();
        host = null;
    }
});

/** The titles, in the order the page has them. */
const titles = (page: HTMLElement): string[] =>
    [...page.querySelectorAll('.entry__title')].map((n) => n.textContent ?? '');

const grips = (page: HTMLElement): HTMLButtonElement[] => [
    ...page.querySelectorAll<HTMLButtonElement>('.entry__grip'),
];

/**
 * Boxes for rows a browser never laid out. The geometry itself is `reorder.test.ts`; what is
 * being tested here is that the pointer reaches it at all.
 */
const layOut = (page: HTMLElement, height = 80, gap = 10): void => {
    [...page.querySelectorAll<HTMLElement>('[data-entry]')].forEach((row, i) => {
        const top = i * (height + gap);
        row.getBoundingClientRect = () =>
            ({
                top,
                bottom: top + height,
                height,
                left: 0,
                right: 600,
                width: 600,
                x: 0,
                y: top,
                toJSON: () => ({}),
            }) as DOMRect;
    });
};

const press = (grip: HTMLButtonElement, key: string): void => {
    act(() => {
        grip.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    });
};

const pointer = (type: string, clientY: number): MouseEvent =>
    new MouseEvent(type, { clientY, bubbles: true, cancelable: true, button: 0 });

describe('the grip, without a pointer', () => {
    it('moves a row down one place, and says where to', () => {
        const asked: Array<[string, number]> = [];
        const page = draw(four, { ...nothing, move: (id, to) => asked.push([id, to]) });
        press(grips(page)[0]!, 'ArrowDown');
        expect(asked).toEqual([['a', 1]]);
    });

    it('moves a row up one place', () => {
        const asked: Array<[string, number]> = [];
        const page = draw(four, { ...nothing, move: (id, to) => asked.push([id, to]) });
        press(grips(page)[2]!, 'ArrowUp');
        expect(asked).toEqual([['c', 1]]);
    });

    it('sends a row to either end in one press, which the two arrows never could', () => {
        const asked: Array<[string, number]> = [];
        const page = draw(four, { ...nothing, move: (id, to) => asked.push([id, to]) });
        press(grips(page)[3]!, 'Home');
        press(grips(page)[0]!, 'End');
        // The second press is on the row that is first *now*, which the optimistic order has
        // already made the one that was last.
        expect(asked).toEqual([
            ['d', 0],
            ['d', 3],
        ]);
    });

    it('asks for nothing at the end it is already at', () => {
        const asked: string[] = [];
        const page = draw(four, { ...nothing, move: (id) => asked.push(id) });
        press(grips(page)[0]!, 'ArrowUp');
        press(grips(page)[3]!, 'ArrowDown');
        expect(asked).toEqual([]);
    });

    it('has nothing to grip when there is nothing to reorder', () => {
        const page = draw([entry('a', 'Uno')]);
        expect(grips(page)[0]?.disabled).toBe(true);
    });
});

describe('a row picked up and put down', () => {
    it('lands where it was dropped', () => {
        const asked: Array<[string, number]> = [];
        const page = draw(four, { ...nothing, move: (id, to) => asked.push([id, to]) });
        layOut(page);
        act(() => void grips(page)[0]!.dispatchEvent(pointer('pointerdown', 40)));
        // Two rows down and a little: past the middle of the third row.
        act(() => void window.dispatchEvent(pointer('pointermove', 40 + 181)));
        act(() => void window.dispatchEvent(pointer('pointerup', 40 + 181)));
        expect(asked).toEqual([['a', 2]]);
    });

    it('shows the new order at once, without waiting for the room to answer', () => {
        // The room is told and says nothing back yet -- which is every drop, for one round
        // trip. A row that springs back to where it was and jumps forward a moment later
        // reads as a drag that failed.
        const page = draw(four);
        layOut(page);
        act(() => void grips(page)[0]!.dispatchEvent(pointer('pointerdown', 40)));
        act(() => void window.dispatchEvent(pointer('pointermove', 40 + 181)));
        act(() => void window.dispatchEvent(pointer('pointerup', 40 + 181)));
        expect(titles(page)).toEqual(['Dos', 'Tres', 'Uno', 'Cuatro']);
    });

    it('asks for nothing when it is let go where it was picked up', () => {
        const asked: string[] = [];
        const page = draw(four, { ...nothing, move: (id) => asked.push(id) });
        layOut(page);
        act(() => void grips(page)[1]!.dispatchEvent(pointer('pointerdown', 120)));
        act(() => void window.dispatchEvent(pointer('pointermove', 150)));
        act(() => void window.dispatchEvent(pointer('pointerup', 150)));
        expect(asked).toEqual([]);
    });

    it('puts it back where it was when the drag is called off', () => {
        const asked: string[] = [];
        const page = draw(four, { ...nothing, move: (id) => asked.push(id) });
        layOut(page);
        act(() => void grips(page)[0]!.dispatchEvent(pointer('pointerdown', 40)));
        act(() => void window.dispatchEvent(pointer('pointermove', 400)));
        act(() => {
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        act(() => void window.dispatchEvent(pointer('pointerup', 400)));
        expect(asked).toEqual([]);
        expect(titles(page)).toEqual(['Uno', 'Dos', 'Tres', 'Cuatro']);
    });
});

describe('the order this client asked for', () => {
    it('gives way the moment the room says what the playlist is', () => {
        const page = draw(four);
        layOut(page);
        act(() => void grips(page)[0]!.dispatchEvent(pointer('pointerdown', 40)));
        act(() => void window.dispatchEvent(pointer('pointermove', 40 + 181)));
        act(() => void window.dispatchEvent(pointer('pointerup', 40 + 181)));
        expect(titles(page)).toEqual(['Dos', 'Tres', 'Uno', 'Cuatro']);

        // Somebody else moved something, and theirs is the playlist now.
        const theirs = [four[3]!, four[0]!, four[1]!, four[2]!];
        draw(theirs);
        expect(titles(page)).toEqual(['Cuatro', 'Uno', 'Dos', 'Tres']);
    });
});
