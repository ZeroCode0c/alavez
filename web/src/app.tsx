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
import type { Actions } from './ui/actions.js';
import type { EntryId, RoomToken } from './wire/ids.js';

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

/** A page that is not a room. A room is a link somebody sent you, and there is nothing to type. */
export const NotARoom = () => {
    const speaker = useMemo(
        () => speakerFor(chooseLanguage(navigator.languages ?? [navigator.language])),
        [],
    );
    return (
        <div class="closed">
            <p>{speaker.t('link.noToken')}</p>
        </div>
    );
};

/** Which room this page is, if it is one. */
export const tokenHere = (): RoomToken | null => tokenFromPath(location.pathname);
