/**
 * Wiring: one socket, one reducer, one render.
 *
 * Everything with a decision in it lives in `src/room/`, which has no components in it, and
 * everything that draws lives in `src/ui/`, which has no socket in it. This file is the only
 * place the two meet.
 */

import { useEffect, useMemo, useState } from 'preact/hooks';
import { Room } from './ui/Room.js';
import { RoomLink, browserSocket, wireUrl, type LinkState } from './room/connection.js';
import { chooseLanguage, speakerFor } from './i18n/index.js';
import { roomPath, tokenFromPath } from './room/identity.js';
import { startRoom, type Ask, type NotMade } from './room/start.js';
import type { Actions } from './ui/actions.js';
import { TICKS_PER_MS, contentTicks, type EntryId, type RoomToken } from './wire/ids.js';

/** Where the page goes once there is a room to go to. A parameter so a test needs no browser. */
const assign = (path: string): void => {
    location.assign(path);
};

export interface NotARoomProps {
    /** How to ask for a room. The real one is `fetch`. */
    readonly ask?: Ask;
    /** Where to go with the link it hands back. */
    readonly go?: (path: string) => void;
}

export interface AppProps {
    /** The bearer of the room, out of the address bar. */
    readonly token: RoomToken;
}

export const App = ({ token }: AppProps) => {
    const speaker = useMemo(() => {
        const asked = new URLSearchParams(location.search).get('lang');
        return speakerFor(chooseLanguage(navigator.languages ?? [navigator.language], asked));
    }, []);

    const link = useMemo(
        () =>
            new RoomLink({
                token,
                url: wireUrl(location),
                open: browserSocket,
                suggestName: () => speaker.t('name.suggestion'),
            }),
        [token, speaker],
    );

    const [state, setState] = useState<LinkState>(link.state);

    useEffect(() => {
        link.subscribe(setState);
        link.connect();
        return () => link.dispose();
    }, [link]);

    useEffect(() => {
        document.documentElement.lang = speaker.language;
    }, [speaker.language]);

    const actions: Actions = useMemo(
        () => ({
            watch: (entry: EntryId) => link.send({ Type: 'Play', Data: { Entry: entry, From: null } }),
            pause: () => link.send({ Type: 'Pause' }),
            resume: () => link.send({ Type: 'Resume' }),
            remove: (entry: EntryId) => link.send({ Type: 'RemoveEntry', Data: { Entry: entry } }),
            move: (entry: EntryId, to: number) =>
                link.send({ Type: 'MoveEntry', Data: { Entry: entry, To: Math.max(0, to) } }),
            say: (text: string) => link.send({ Type: 'Say', Data: { Text: text } }),
            rename: (name: string) => link.send({ Type: 'SetName', Data: { Name: name } }),
            // No owner to ask: anybody names the room and anybody clears it.
            renameRoom: (name: string) =>
                link.send({ Type: 'SetRoomName', Data: { Name: name } }),
            // The coordinator relays this to this member's own agent and to nobody else;
            // the agent owns the dialog and answers with AddEntries. The button is disabled
            // when there is no agent to ask, so there is no failure to report here.
            addVideos: () => link.send({ Type: 'PickFiles' }),
            // The same relay, about one entry. The coordinator refuses it for an entry the
            // room does not have, so a stale page cannot send an agent looking for a film
            // somebody removed.
            claimCopy: (entry: EntryId) =>
                link.send({ Type: 'PickFor', Data: { Entry: entry } }),
            // Absolute, because the coordinator keeps the shift and two pages of the same
            // member must not each add their own delta to it.
            nudge: (entry: EntryId, ms: number) =>
                link.send({
                    Type: 'SetManualOffset',
                    Data: { Entry: entry, Offset: contentTicks(ms * TICKS_PER_MS) },
                }),
            // Yours, for your machine. The coordinator bounds it and keeps the larger of it and
            // what your line measures, so this can buy comfort and cannot sell accuracy.
            setSlack: (ms: number | null) => link.send({ Type: 'SetTolerance', Data: { Ms: ms } }),
            // Yours, for your machine, and the room only carries it: the player it is about is
            // on the other side of your own agent, which is what obeys it.
            setSmooth: (on: boolean) => link.send({ Type: 'SetSmooth', Data: { On: on } }),
            leave: () => link.leave(),
        }),
        [link, speaker],
    );

    return (
        <Room
            link={state}
            inviteUrl={`${location.origin}${roomPath(token)}`}
            clock={link.clock}
            speaker={speaker}
            actions={actions}
        />
    );
};

/**
 * A page that is not a room, which is where somebody who installed this lands.
 *
 * Joining a room is a link and nothing else -- there is still nothing to type here. But the
 * first link has to be made, and for a while nothing in this program made one: `POST
 * /api/rooms` had no caller anywhere, so a coordinator's own front page was a dead end and the
 * only way in was `curl`. This is that button, and it is the only one: what it hands back is
 * an ordinary invite link, so the second person's way in is unchanged.
 */
export const NotARoom = ({ ask = fetch.bind(globalThis), go = assign }: NotARoomProps = {}) => {
    const speaker = useMemo(
        () => speakerFor(chooseLanguage(navigator.languages ?? [navigator.language])),
        [],
    );
    const [making, setMaking] = useState(false);
    const [why, setWhy] = useState<NotMade | null>(null);

    const make = async () => {
        setMaking(true);
        setWhy(null);
        const started = await startRoom(ask);
        // Left true on success: the page is on its way out, and a button that comes back to
        // life for the instant before it does is a second room waiting to be made by mistake.
        if (started.ok) go(started.path);
        else {
            setWhy(started.why);
            setMaking(false);
        }
    };

    return (
        <div class="closed">
            <p>{speaker.t('link.noToken')}</p>
            <button type="button" class="chip" disabled={making} onClick={() => void make()}>
                {speaker.t(making ? 'link.making' : 'link.make')}
            </button>
            {why !== null && (
                <p class="closed__why" role="alert">
                    {speaker.t(`link.make.${why}`)}
                </p>
            )}
        </div>
    );
};

/** Which room this page is, if it is one. */
export const tokenHere = (): RoomToken | null => tokenFromPath(location.pathname);
