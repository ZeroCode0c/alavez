/**
 * @vitest-environment happy-dom
 *
 * The room, drawn.
 *
 * Everything else here tests a decision; this tests that the decisions reach the page. The
 * assertion with the most behind it is the last one: **there is no player in the room.** No
 * `<video>`, no `<audio>`, no `<source>` — everything that used to exist so a browser could
 * decode somebody's Matroska is gone, and a test is cheaper than remembering.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { render } from 'preact';
import { Room } from '../src/ui/Room.js';
import { Clock } from '../src/room/clock.js';
import { EMPTY_ROOM, reduce } from '../src/room/reducer.js';
import { StubRoom, type Sink } from '../stub/room.js';
import { decodeServerFrame } from '../src/wire/codec.js';
import { speakerFor } from '../src/i18n/index.js';
import { LEAST_MS, MOST_MS, Slack, slackText } from '../src/ui/Slack.js';
import type { Actions } from '../src/ui/actions.js';
import type { LinkState } from '../src/room/connection.js';
import type { RoomToken } from '../src/wire/ids.js';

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

/** A room as the stub coordinator would hand it over, through the real codec. */
const arrive = (): LinkState => {
    const room = new StubRoom({ token: 'demo' as RoomToken, now: () => 1_767_000_000_000 });
    let state = EMPTY_ROOM;
    const sink: Sink = { send: (text) => void (state = reduce(state, decodeServerFrame(text))), close: () => {} };
    const conn = room.open(sink);
    room.receive(
        conn,
        JSON.stringify({ Type: 'Hello', Data: { Room: 'demo', Member: null, Kind: 'Room', Name: 'Guest' } }),
    );
    const entry = state.snapshot?.Entries[0];
    if (entry !== undefined) room.receive(conn, JSON.stringify({ Type: 'Play', Data: { Entry: entry, From: null } }));
    return {
        phase: 'here',
        ending: null,
        room: state,
        freshIdentity: false,
        attempt: 0,
        retryAt: null,
        malformed: 0,
    };
};

let host: HTMLElement | null = null;

const draw = (link: LinkState, language: 'en' | 'es' = 'en'): HTMLElement => {
    host = document.createElement('div');
    document.body.append(host);
    render(
        <Room
            link={link}
            inviteUrl="http://room.invalid/n/demo"
            clock={new Clock(() => 1_767_000_000_000)}
            speaker={speakerFor(language)}
            actions={nothing}
        />,
        host,
    );
    return host;
};

afterEach(() => {
    if (host !== null) render(null, host);
    host?.remove();
    host = null;
});

describe('the room on the page', () => {
    it('tells you how to bring an agent, because the button alone is a dead end', () => {
        // Without an agent the "add videos" button is disabled, and for a while that was all
        // the room said -- true (mpv is on your machine, not here) and useless, because
        // nothing on the page said what to run. The command carries this room's own link.
        const page = draw(arrive());
        const how = page.querySelector('.add__how');
        expect(how).not.toBeNull();
        const command = how?.querySelector('code')?.textContent ?? '';
        expect(command).toContain('alavez-agent watch');
        expect(command).toContain('http://room.invalid/n/demo');
    });

    it('offers a button that starts the agent, with the command still under it', () => {
        // The command alone was the dead end: a browser cannot run one, so the room's answer to
        // "no agent" was homework. The button hands the room over through the alavez:// scheme
        // the agent registers for. The command stays underneath on purpose -- a scheme nothing
        // has claimed does nothing at all, silently, and that must not read as a broken room.
        //
        // What this used to assert, and no longer does, is that the page says "nothing
        // happened" before the button has even been pressed. That was a page accusing the
        // browser of a failure it had not had, and it made the two cases indistinguishable:
        // a browser that was never asked read exactly like one that was asked and ignored it.
        // Now the line under the button is an aside until the wait is over -- see
        // `handover.test.tsx`, which is the test for what it becomes.
        const page = draw(arrive());
        const open = page.querySelector<HTMLAnchorElement>('.add__how a');
        // It carries who you are, which is the whole of what the handover is for: a member of
        // this room is a browser and an agent, and an agent that names nobody becomes a second
        // member instead of this one's other half. See `agent-link.test.ts`.
        expect(open?.getAttribute('href')).toBe(
            `alavez://watch?url=${encodeURIComponent('http://room.invalid/n/demo')}&member=m-1`,
        );
        expect(page.querySelector('.add__nothing')?.textContent).toContain('run it yourself');
        const command = page.querySelector('.add__how code')?.textContent ?? '';
        expect(command).toContain('alavez-agent watch');
        expect(command).toContain('--member m-1');
    });

    it('draws one row per playlist entry', () => {
        const page = draw(arrive());
        expect(page.querySelectorAll('.entry')).toHaveLength(5);
    });

    it('paints each outline from this client\'s own id', () => {
        const page = draw(arrive());
        const outlines = [...page.querySelectorAll('.entry')].map((row) =>
            ['you', 'them', 'nobody'].find((whose) => row.classList.contains(`entry--${whose}`)),
        );
        expect(outlines).toEqual(['nobody', 'nobody', 'you', 'them', 'them']);
    });

    it('dashes the rows where a copy is a different rip, and only those', () => {
        const page = draw(arrive());
        const dashed = [...page.querySelectorAll('.entry')].map((row) => row.classList.contains('entry--dashed'));
        expect(dashed).toEqual([false, true, false, true, false]);
    });

    it('says in words what the colour says, on every row', () => {
        const page = draw(arrive());
        const headlines = [...page.querySelectorAll('.entry__headline')].map((n) => n.textContent);
        expect(headlines).toEqual(['Everyone (4)', 'Everyone (4)', 'You do not have it', '3 of 4', 'Only you']);
    });

    it('shows the path of the copy you matched', () => {
        const page = draw(arrive());
        const paths = [...page.querySelectorAll('.entry__path')].map((n) => n.textContent);
        expect(paths[0]).toBe('/media/library/long-afternoon/01.mkv');
        // The one you do not have has no path to show, so it says that instead.
        expect(paths[2]).toBe('you do not have it — you sit this one out');
    });

    it('gives every entry a way to start it, and marks the one that is playing', () => {
        const page = draw(arrive());
        expect(page.querySelectorAll('.watch')).toHaveLength(4);
        expect(page.querySelector('.entry__playing')?.textContent).toBe('playing');
    });

    it('lists everybody in the room, unreachable people included', () => {
        const page = draw(arrive());
        expect(page.querySelectorAll('.member')).toHaveLength(4);
    });

    it('has exactly one text field for typing into, and it is the chat', () => {
        // The only text field in the whole interface is the chat box, unless the room is
        // asking who you are. The shift sliders are inputs too and are not fields: there is
        // nothing to type into one, and nothing it could be typed wrong in. Nor is the smooth
        // box, for the same reason -- a checkbox has two states and no way to mean a third.
        const page = draw(arrive());
        const fields = [...page.querySelectorAll('input')].filter(
            (i) => i.type !== 'range' && i.type !== 'checkbox',
        );
        expect(fields).toHaveLength(1);
        expect(fields[0]?.id).toBe('chat-field');
    });

    it('asks who you are on a first arrival, with the name already filled in', () => {
        const page = draw({ ...arrive(), freshIdentity: true });
        const name = page.querySelector<HTMLInputElement>('#your-name');
        expect(name?.value).toBe('Guest');
    });

    it('says the same things in Spanish', () => {
        const page = draw(arrive(), 'es');
        const headlines = [...page.querySelectorAll('.entry__headline')].map((n) => n.textContent);
        expect(headlines).toEqual(['Todos (4)', 'Todos (4)', 'A ti te falta', '3 de 4', 'Sólo tú']);
        expect(page.querySelector('.bar__count')?.textContent).toBe('4 en la sala');
    });

    it('keeps the room on screen, dimmed, while the socket is away', () => {
        const page = draw({ ...arrive(), phase: 'waiting', attempt: 1, retryAt: Date.now() + 500 });
        expect(page.querySelector('.room')?.classList.contains('room--stale')).toBe(true);
        expect(page.querySelectorAll('.entry')).toHaveLength(5);
        expect(page.querySelector('.banner')?.textContent).toContain('the connection dropped');
    });

    it('says plainly when a link opens no room, and offers nothing else', () => {
        const page = draw({ ...arrive(), phase: 'over', ending: 'unknown-room' });
        expect(page.querySelector('.closed')?.textContent).toContain('does not open a room');
        expect(page.querySelectorAll('.entry')).toHaveLength(0);
    });

    it('is not a player', () => {
        const page = draw(arrive());
        expect(page.querySelectorAll('video, audio, source, track, canvas')).toHaveLength(0);
    });

    it('offers nothing that implies an owner, an admin or a permission', () => {
        // Nobody owns a room. If one of these ever appears, PHILOSOPHY.md has been
        // contradicted and this test should be the first thing that argues back.
        const page = draw(arrive());
        const words = (page.textContent ?? '').toLowerCase();
        for (const forbidden of ['admin', 'owner', 'host', 'kick', 'permission', 'moderat']) {
            expect(words, forbidden).not.toContain(forbidden);
        }
    });
});

describe('how much drift you will put up with', () => {
    it('is offered on your own row and on nobody else’s', () => {
        const page = draw(arrive());
        const rows = [...page.querySelectorAll('.member')];
        expect(rows.length).toBeGreaterThan(1);
        const mine = rows.filter((row) => row.querySelector('.member__slack') !== null);
        expect(mine).toHaveLength(1);
        // Not because anybody is forbidden it: because only the person watching can judge it.
        // The one row with the slider is the one that says "you".
        expect(mine[0]?.textContent ?? '').toContain('you');
    });

    it('says what applies now, and that nobody has asked for anything', () => {
        const page = draw(arrive());
        const strip = page.querySelector('.member__slack');
        expect(strip?.textContent ?? '').toContain('as measured');
        const slider = strip?.querySelector('input[type="range"]') as HTMLInputElement | null;
        expect(slider).not.toBeNull();
        expect(Number(slider?.value)).toBeGreaterThanOrEqual(LEAST_MS);
        expect(Number(slider?.value)).toBeLessThanOrEqual(MOST_MS);
    });

    /*
     * The panel is about 280 pixels wide and the two controls together are not. The row has to
     * be able to break between them, which it can only do if the slider and the three things
     * that read it are one element: without the grouping the row breaks wherever it likes, and
     * a slider ends up on one line with its own reading on the next. The CSS cannot be tested
     * here -- jsdom lays nothing out -- but the shape it needs can be.
     */
    it('is two groups, so a panel too narrow for both breaks between them', () => {
        const page = draw(arrive());
        const strip = page.querySelector('.member__slack');
        const groups = [...(strip?.children ?? [])].map((el) => el.className);
        expect(groups).toEqual(['smooth', 'slack']);
        const dial = strip?.querySelector('.slack');
        expect(dial?.querySelector('input[type="range"]')).not.toBeNull();
        expect(dial?.textContent ?? '').toContain('as measured');
    });

    it('asks for one number, on release, and not for every notch on the way', () => {
        const asked: Array<number | null> = [];
        const page = draw(arrive());
        render(null, page);
        const host2 = document.createElement('div');
        document.body.append(host2);
        render(
            <Slack
                toleranceMs={267}
                askedMs={null}
                speaker={speakerFor('en')}
                onSlack={(ms) => asked.push(ms)}
                smooth={false}
                onSmooth={() => undefined}
            />,
            host2,
        );
        const slider = host2.querySelector('input[type="range"]') as HTMLInputElement;
        slider.value = '1200';
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        expect(asked, 'the room heard about a notch on the way past').toEqual([]);
        slider.dispatchEvent(new Event('change', { bubbles: true }));
        expect(asked).toEqual([1_200]);
        host2.remove();
    });

    /**
     * The switch that has to be on the page.
     *
     * Nobody opens a terminal to stop their picture from jumping -- the person who wants this is
     * watching a film right now, with mpv already running, and what they want is to click
     * something. It lives beside the slider because it is the same question taken to its limit:
     * the slider says how far out is worth a correction, this says that none is.
     */
    it('offers turning corrections off entirely, beside the slider', () => {
        const asked: boolean[] = [];
        const host2 = document.createElement('div');
        document.body.append(host2);
        render(
            <Slack
                toleranceMs={267}
                askedMs={null}
                speaker={speakerFor('en')}
                onSlack={() => undefined}
                smooth={false}
                onSmooth={(on) => asked.push(on)}
            />,
            host2,
        );
        const box = host2.querySelector('input[type="checkbox"]') as HTMLInputElement;
        expect(box).not.toBeNull();
        expect(box.checked).toBe(false);
        expect(host2.textContent ?? '').toContain('corrected when it drifts');

        box.checked = true;
        box.dispatchEvent(new Event('change', { bubbles: true }));
        expect(asked, 'one click, one frame').toEqual([true]);
        host2.remove();
    });

    it('leaves the slider visible but moot while nothing it says can happen', () => {
        // Not removed: what you chose is what comes back when you turn corrections on again.
        const host2 = document.createElement('div');
        document.body.append(host2);
        render(
            <Slack
                toleranceMs={1_200}
                askedMs={1_200}
                speaker={speakerFor('en')}
                onSlack={() => undefined}
                smooth
                onSmooth={() => undefined}
            />,
            host2,
        );
        const slider = host2.querySelector('input[type="range"]') as HTMLInputElement;
        expect(slider.disabled).toBe(true);
        expect(slider.value).toBe('1200');
        expect(host2.textContent ?? '').toContain('nothing touches it');
        host2.remove();
    });

    it('reads in milliseconds under a second and in seconds above', () => {
        const { t } = speakerFor('en');
        expect(slackText(267, t)).toBe('267 ms');
        expect(slackText(1_200, t)).toBe('1.2 s');
    });
});

describe('the room name', () => {
    const titled = (name: string | null): string => {
        const link = arrive();
        const was = link.room.snapshot;
        if (was === null) throw new Error('the stub gave no snapshot');
        return draw({ ...link, room: { ...link.room, snapshot: { ...was, Name: name } } })
            .innerHTML;
    };

    it('falls back to the id when nobody has named it', () => {
        const id = arrive().room.snapshot?.Room ?? '';
        expect(id).not.toBe('');
        expect(titled(null)).toContain(id);
    });

    it('shows the name once somebody has', () => {
        expect(titled('Noche de cine')).toContain('Noche de cine');
    });

    it('offers renaming to everybody, because nobody is in charge', () => {
        // Drawn for a member who did not name it and has no standing of any kind.
        expect(titled('Noche de cine')).toContain('bar__rename');
    });
});
