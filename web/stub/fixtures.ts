/**
 * An invented room, for development and for tests.
 *
 * Everything here is made up: the people, the films, the paths. It exists to put all five
 * availability cases on the screen at once, because those are the thing most easily got wrong:
 *
 * | Entry | Case |
 * | --- | --- |
 * | 1 | everybody has the same copy — green, solid |
 * | 2 | everybody has it, one of them a different rip still being aligned — green, dashed |
 * | 3 | **you** do not have it — red |
 * | 4 | somebody else does not have it — yellow, dashed |
 * | 5 | **only you** have it — yellow, **not** red |
 */

import { contentTicks, type ContentTicks } from '../src/wire/ids.js';

/** A made-up person. */
export interface Companion {
    readonly id: string;
    readonly name: string;
    readonly rttMs: number;
    readonly score: number;
    readonly onBattery: boolean;
}

/** Who else is in the demo room. */
export const COMPANIONS: readonly Companion[] = [
    { id: 'm-pilar', name: 'Pilar', rttMs: 28, score: 118.5, onBattery: false },
    { id: 'm-wren', name: 'Wren', rttMs: 41, score: 96.25, onBattery: false },
    { id: 'm-niko', name: 'Niko', rttMs: 96, score: 71.5, onBattery: true },
];

/** How one companion holds one entry. */
export interface FixtureHolder {
    readonly member: string;
    readonly holding: 'Exact' | 'NeedsAlignment' | 'Aligning' | 'Aligned';
    readonly path: string;
}

/** A made-up playlist entry. */
export interface FixtureEntry {
    readonly id: string;
    readonly title: string;
    readonly duration: ContentTicks;
    readonly quickHash: string;
    readonly addedBy: string;
    readonly alignable: boolean;
    readonly holders: readonly FixtureHolder[];
    /** How the person at the browser holds it, or `null` when they do not. */
    readonly you: { readonly holding: FixtureHolder['holding']; readonly path: string } | null;
}

const minutes = (m: number, s = 0): ContentTicks => contentTicks((m * 60 + s) * 1000 * 10_000);

/** The demo playlist. */
export const ENTRIES: readonly FixtureEntry[] = [
    {
        id: 'e-1',
        title: 'The Long Afternoon · 1',
        duration: minutes(24, 32),
        quickHash: 'e59c5111c783a536',
        addedBy: 'm-pilar',
        alignable: true,
        holders: [
            { member: 'm-pilar', holding: 'Exact', path: '/media/library/long-afternoon/01.mkv' },
            { member: 'm-wren', holding: 'Exact', path: '/srv/shows/long-afternoon/ep01.mkv' },
            { member: 'm-niko', holding: 'Exact', path: '/data/video/la-01.mkv' },
        ],
        you: { holding: 'Exact', path: '/media/library/long-afternoon/01.mkv' },
    },
    {
        id: 'e-2',
        title: 'The Long Afternoon · 2',
        duration: minutes(24, 30),
        quickHash: '080f0a0f16111b82',
        addedBy: 'm-pilar',
        alignable: true,
        holders: [
            { member: 'm-pilar', holding: 'Exact', path: '/media/library/long-afternoon/02.mkv' },
            { member: 'm-wren', holding: 'Aligned', path: '/srv/shows/long-afternoon/ep02.pal.mkv' },
            { member: 'm-niko', holding: 'Aligning', path: '/data/video/la-02.mkv' },
        ],
        you: { holding: 'Exact', path: '/media/library/long-afternoon/02.mkv' },
    },
    {
        id: 'e-3',
        title: 'The Long Afternoon · 3',
        duration: minutes(24, 28),
        quickHash: 'c1d7f0a4bb2e5390',
        addedBy: 'm-wren',
        alignable: true,
        holders: [
            { member: 'm-pilar', holding: 'Exact', path: '/media/library/long-afternoon/03.mkv' },
            { member: 'm-wren', holding: 'Exact', path: '/srv/shows/long-afternoon/ep03.mkv' },
            { member: 'm-niko', holding: 'Exact', path: '/data/video/la-03.mkv' },
        ],
        you: null,
    },
    {
        id: 'e-4',
        title: 'Quiet Harbour',
        duration: minutes(124, 12),
        quickHash: 'e19d5212c9812cd6',
        addedBy: 'm-wren',
        alignable: true,
        holders: [
            { member: 'm-pilar', holding: 'Aligned', path: '/media/library/films/quiet-harbour.pal.mkv' },
            { member: 'm-wren', holding: 'Exact', path: '/srv/films/quiet-harbour.mkv' },
        ],
        you: { holding: 'Aligned', path: '/media/library/films/quiet-harbour.1080p.mkv' },
    },
    {
        id: 'e-5',
        title: 'Thirteen Windows',
        duration: minutes(81, 40),
        quickHash: 'ab0349c7e1f0d255',
        addedBy: 'you',
        alignable: false,
        holders: [],
        you: { holding: 'Exact', path: '/media/library/films/thirteen-windows.mkv' },
    },
];

/** What the agent pretends somebody picked, the next time the file dialog is asked for. */
export const PICKABLE: readonly {
    readonly title: string;
    readonly duration: ContentTicks;
    readonly quickHash: string;
    readonly path: string;
}[] = [
    {
        title: 'Salt and Paper',
        duration: minutes(96, 4),
        quickHash: '5b2e9071c4ad3318',
        path: '/media/library/films/salt-and-paper.mkv',
    },
    {
        title: 'Nine Bridges',
        duration: minutes(107, 52),
        quickHash: '71ac0e35d9b82264',
        path: '/media/library/films/nine-bridges.mkv',
    },
];
