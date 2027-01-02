/**
 * @vitest-environment happy-dom
 *
 * Saying "I have this one" from the room.
 *
 * The hole this fills was the biggest in the program and the quietest. "Add videos" folds a
 * file into an entry that exists only when the quick hash matches, and a quick hash matches
 * only a byte-identical copy — while the whole point of alavez is that two people hold
 * *different* rips. So a second rip of a film already in the playlist became a **second
 * entry**, silently, and the only way to say otherwise was `give <n> <path>` at the agent's
 * terminal. The room offered nothing: the row said you were sitting that one out and stopped.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { render } from 'preact';
import { Playlist } from '../src/ui/Playlist.js';
import { speakerFor } from '../src/i18n/index.js';
import type { Actions } from '../src/ui/actions.js';
import type { ContentTicks, EntryId, MemberId } from '../src/wire/ids.js';
import type { EntryInfo, MemberInfo } from '../src/wire/types.js';

const me = 'm-me' as MemberId;
const them = 'm-them' as MemberId;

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

/** An entry somebody else brought, which this member has no copy of. */
const theirs = (): EntryInfo => ({
    Id: 'e-1' as EntryId,
    Title: 'La ciudad',
    Duration: (7_200 * 10_000_000) as unknown as ContentTicks,
    QuickHash: 'aaaa0000bbbb1111',
    Thumbnail: null,
    AddedBy: them,
    Alignable: true,
    Holders: [{ Member: them, Holding: 'Exact', Map: null, Path: '/their/city.mkv', Manual: null }],
});

const person = (id: MemberId, name: string): MemberInfo => ({
    Id: id,
    Name: name,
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
});

const people: readonly MemberInfo[] = [person(me, 'Me'), person(them, 'Them')];

let host: HTMLElement | null = null;

const draw = (hasAgent: boolean, actions: Actions = nothing): HTMLElement => {
    host = document.createElement('div');
    document.body.append(host);
    render(
        <Playlist
            entries={[theirs()]}
            members={people}
            me={me}
            current={null}
            hasAgent={hasAgent}
            inviteUrl="http://room.invalid/n/demo"
            speaker={speakerFor('en')}
            actions={actions}
        />,
        host,
    );
    return host;
};

afterEach(() => {
    if (host !== null) {
        render(null, host);
        host.remove();
        host = null;
    }
});

const claimButton = (page: HTMLElement): HTMLButtonElement | null =>
    page.querySelector('.entry .claim');

describe('a row you are sitting out', () => {
    it('offers a way to say the film is one you have', () => {
        expect(claimButton(draw(true))).not.toBeNull();
    });

    it('asks about that entry and no other', () => {
        const asked: EntryId[] = [];
        const page = draw(true, { ...nothing, claimCopy: (entry) => asked.push(entry) });
        claimButton(page)?.click();
        expect(asked).toEqual(['e-1']);
    });

    it('offers nothing when there is no agent to open a dialog', () => {
        // The button would do nothing: the coordinator refuses the relay with no agent
        // attached, so offering it would be a lie about what pressing it does.
        expect(claimButton(draw(false))).toBeNull();
    });
});

describe('a row whose copy you do have', () => {
    /** The same entry, but with a copy of your own on it. */
    const mineToo = (): EntryInfo => ({
        ...theirs(),
        Holders: [
            ...theirs().Holders,
            { Member: me, Holding: 'Aligned', Map: null, Path: '/my/city.mkv', Manual: null },
        ],
    });

    /** The same entry with a shift already set on your copy, in milliseconds. */
    const nudgedBy = (ms: number): EntryInfo => {
        const already = mineToo();
        return {
            ...already,
            Holders: already.Holders.map((h) =>
                h.Member === me ? { ...h, Manual: (ms * 10_000) as unknown as typeof h.Manual } : h,
            ),
        };
    };

    const range = (page: HTMLElement): HTMLInputElement => {
        const slider = page.querySelector<HTMLInputElement>('.entry__nudge input[type=range]');
        if (slider === null) throw new Error('the row offers no slider');
        return slider;
    };

    /** Moves the slider and lets go of it, which is when the room is told. */
    const slide = (page: HTMLElement, ms: number): void => {
        const slider = range(page);
        slider.value = String(ms);
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        slider.dispatchEvent(new Event('change', { bubbles: true }));
    };

    const withEntry = (entry: EntryInfo, actions: Actions = nothing): HTMLElement => {
        host = document.createElement('div');
        document.body.append(host);
        render(
            <Playlist
                entries={[entry]}
                members={people}
                me={me}
                current={null}
                hasAgent
                inviteUrl="http://room.invalid/n/demo"
                speaker={speakerFor('en')}
                actions={actions}
            />,
            host,
        );
        return host;
    };

    it('lets you shift your own copy without reaching for mpv', () => {
        // Alt-arrows over mpv's own window was the only way to set one, which is no use to
        // somebody reading the room on another screen.
        expect(withEntry(mineToo()).querySelector('.entry__nudge')).not.toBeNull();
    });

    it('sends an absolute shift, not a delta, so two tabs cannot each add their own', () => {
        const sent: Array<[string, number]> = [];
        const page = withEntry(mineToo(), {
            ...nothing,
            nudge: (entry, ms) => sent.push([entry, ms]),
        });
        slide(page, -340);
        expect(sent).toEqual([['e-1', -340]]);
    });

    it('says nothing to the room while the slider is still moving', async () => {
        // Every shift is a broadcast to everybody and a reseek on your own player. A hundred
        // of them on the way past is a flooded room for an answer nobody asked for, so the
        // reading follows your thumb and the room hears about it when you let go.
        const sent: number[] = [];
        const page = withEntry(mineToo(), { ...nothing, nudge: (_entry, ms) => sent.push(ms) });
        const slider = range(page);
        slider.value = '-340';
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
        expect(sent).toEqual([]);
        // The reading under the thumb follows it live, so there is something to aim with.
        expect(page.querySelector('.entry__nudge-now')?.textContent).toBe('-340 ms');
    });

    it('starts from the shift that is already set, and says what it is', () => {
        const page = withEntry(nudgedBy(-250));
        expect(range(page).value).toBe('-250');
        expect(page.querySelector('.entry__nudge-now')?.textContent).toBe('-250 ms');
    });

    it('reaches past a shift bigger than the slider was drawn for', () => {
        // Set from the agent's own terminal, or by somebody with a very different rip. A
        // slider that cannot show the value it has is a slider that silently changes it.
        const page = withEntry(nudgedBy(-6_000));
        expect(Number(range(page).min)).toBeLessThanOrEqual(-6_000);
        expect(Number(range(page).max)).toBeGreaterThanOrEqual(6_000);
    });

    it('offers the way back to nothing only once there is something to undo', () => {
        expect(withEntry(mineToo()).querySelector('.nudge__reset')).toBeNull();
        const sent: number[] = [];
        const page = withEntry(nudgedBy(-250), { ...nothing, nudge: (_entry, ms) => sent.push(ms) });
        page.querySelector<HTMLButtonElement>('.nudge__reset')?.click();
        expect(sent).toEqual([0]);
    });

    it('offers nothing to shift on a row you are sitting out', () => {
        expect(withEntry(theirs()).querySelector('.entry__nudge')).toBeNull();
    });
});
