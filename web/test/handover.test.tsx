/**
 * @vitest-environment happy-dom
 *
 * Handing the room over to an agent, and admitting when nothing took it.
 *
 * This is the bug that cost a whole evening. The room offered "Open in mpv", the click did
 * nothing at all, and the page went on showing the same conditional sentence it showed
 * before the click -- so there was no way to tell a browser that had not been asked from one
 * that had been asked and ignored it. A scheme nothing has claimed is dropped in silence:
 * there is no error to catch and no event to listen for. But the room knows anyway, from the
 * other side, because an agent that starts announces itself. So the page asks, waits, and
 * then says which of the two happened -- including the cause that actually bit: a browser
 * running since before the agent was installed, holding a stale index of applications.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { HANDOVER_WAIT_MS, handoverState } from '../src/room/handover.js';
import { Playlist } from '../src/ui/Playlist.js';
import { speakerFor } from '../src/i18n/index.js';
import type { Actions } from '../src/ui/actions.js';
import type { MemberId } from '../src/wire/ids.js';
import type { MemberInfo } from '../src/wire/types.js';

describe('what to say about a handover', () => {
    it('offers the link while nothing has been asked', () => {
        expect(handoverState(null, 10_000, false)).toBe('offer');
    });

    it('waits while the agent could still be starting', () => {
        expect(handoverState(1_000, 1_000 + HANDOVER_WAIT_MS - 1, false)).toBe('waiting');
    });

    it('calls it silent once the wait is over with nobody here', () => {
        expect(handoverState(1_000, 1_000 + HANDOVER_WAIT_MS, false)).toBe('silent');
    });

    it('never calls it silent while an agent is here', () => {
        expect(handoverState(1_000, 1_000 + HANDOVER_WAIT_MS * 10, true)).toBe('offer');
    });
});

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

const alone: readonly MemberInfo[] = [
    {
        Id: me,
        Name: 'Me',
        Presence: 'Here',
        HasAgent: false,
        Score: 0,
        RttMs: 10,
        ToleranceMs: 50,
        Buffering: false,
        OnBattery: false,
        DriftMs: 0,
        ManualToleranceMs: null,
        Smooth: false,
    },
];

let host: HTMLElement | null = null;

const draw = (hasAgent: boolean): HTMLElement => {
    host ??= document.createElement('div');
    if (!host.isConnected) document.body.append(host);
    render(
        <Playlist
            entries={[]}
            members={alone}
            me={me}
            current={null}
            hasAgent={hasAgent}
            inviteUrl="http://room.invalid/n/demo"
            speaker={speakerFor('en')}
            actions={nothing}
        />,
        host,
    );
    return host;
};

/** Lets Preact flush the render a state change asked for. */
const settle = async (): Promise<void> => {
    await Promise.resolve();
    await Promise.resolve();
};

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
    if (host) render(null, host);
    host?.remove();
    host = null;
});

describe('the room, waiting for an agent', () => {
    it('says nothing about a failure before the link is even pressed', () => {
        const page = draw(false);
        expect(page.querySelector('.add__waiting')).toBeNull();
        expect(page.querySelector('.add__nothing')?.textContent).toBe('Or run it yourself:');
    });

    it('waits quietly for a moment after the link is pressed', async () => {
        const page = draw(false);
        page.querySelector<HTMLAnchorElement>('.add__open')?.click();
        await settle();
        expect(page.querySelector('.add__waiting')?.textContent).toContain('Waiting for the agent');
        expect(page.querySelector('.add__nothing')).toBeNull();
    });

    it('says plainly that nobody came, and to restart the browser, once the wait is over', async () => {
        const page = draw(false);
        page.querySelector<HTMLAnchorElement>('.add__open')?.click();
        await settle();
        vi.advanceTimersByTime(HANDOVER_WAIT_MS);
        await settle();
        const said = page.querySelector('.add__nothing')?.textContent ?? '';
        expect(said).toContain('Nobody came');
        expect(said).toContain('restart the browser');
        expect(page.querySelector('.add__waiting')).toBeNull();
    });

    it('drops the whole block the moment an agent arrives', async () => {
        const page = draw(false);
        page.querySelector<HTMLAnchorElement>('.add__open')?.click();
        await settle();
        draw(true);
        await settle();
        expect(page.querySelector('.add__how')).toBeNull();
    });
});
