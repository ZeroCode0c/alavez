/**
 * The room itself: snapshot in, page out.
 *
 * Losing the socket never loses the room. While the connection is away the last snapshot
 * stays on screen, dimmed, with a line saying so — the person is `Abandoned` as far as the
 * coordinator is concerned, and `Abandoned` keeps its place.
 */

import { Bar } from './Bar.js';
import { Chat } from './Chat.js';
import { Members } from './Members.js';
import { NowPlaying } from './NowPlaying.js';
import { Playlist } from './Playlist.js';
import { memberOf, playlistOf } from '../room/reducer.js';
import { nowPlaying } from '../room/playback.js';
import { useTick } from './useTick.js';
import type { Actions } from './actions.js';
import type { Clock } from '../room/clock.js';
import type { LinkState } from '../room/connection.js';
import type { Speaker } from '../i18n/index.js';
import type { Rejection } from '../wire/types.js';

export interface RoomProps {
    readonly link: LinkState;
    readonly inviteUrl: string;
    readonly clock: Clock;
    readonly speaker: Speaker;
    readonly actions: Actions;
    /** What went wrong the last time the agent was asked to open a file dialog. */
}

/** The rejections worth putting in front of somebody. The fatal ones get their own screen. */
const REJECTION_KEYS: Readonly<Partial<Record<Rejection, string>>> = {
    UnknownEntry: 'rejected.unknownEntry',
    StaleEpoch: 'rejected.staleEpoch',
    TooFast: 'rejected.tooFast',
};

export const Room = ({ link, inviteUrl, clock, speaker, actions }: RoomProps) => {
    const { t } = speaker;
    const waiting = link.phase === 'waiting';
    useTick(waiting, 1000);

    if (link.phase === 'over') {
        return (
            <div class="closed">
                <p>{t(`link.over.${camel(link.ending ?? 'left')}`)}</p>
                <button type="button" class="chip" onClick={() => location.reload()}>
                    {t('link.rejoin')}
                </button>
            </div>
        );
    }

    const snapshot = link.room.snapshot;
    if (snapshot === null) {
        return (
            <div class="closed">
                <p>{t('link.connecting')}</p>
            </div>
        );
    }

    const me = memberOf(snapshot, link.room.me);
    const entries = playlistOf(snapshot);
    const current = nowPlaying(snapshot);
    const rejectionKey = link.room.rejection === null ? undefined : REJECTION_KEYS[link.room.rejection];
    const seconds =
        link.retryAt === null ? 0 : Math.max(0, Math.ceil((link.retryAt - Date.now()) / 1000));

    return (
        <div class={`room${waiting ? ' room--stale' : ''}`}>
            <Bar
                snapshot={snapshot}
                me={me}
                inviteUrl={inviteUrl}
                asking={link.freshIdentity}
                speaker={speaker}
                actions={actions}
            />

            {waiting ? (
                <p class="banner" role="status">
                    <span>{t('link.lost')}</span>
                    <span>{t('link.retryIn', { seconds })}</span>
                    <span>{t('link.stale')}</span>
                </p>
            ) : null}

            {rejectionKey === undefined ? null : (
                <p class="banner" role="status">
                    {t(rejectionKey)}
                </p>
            )}

            {/*
             * What this member's own agent had to say. It used to say it on mpv's OSD and on
             * its own terminal -- the two places somebody who just pressed a button in the
             * room is not looking. Nobody else sees this, and it is not chat.
             */}
            {link.room.notice === null ? null : (
                <p class="banner banner--mine" role="status">
                    {link.room.notice}
                </p>
            )}

            {current === null ? (
                <p class="banner">{t('now.idle')}</p>
            ) : (
                <NowPlaying
                    snapshot={snapshot}
                    entry={current.entry}
                    me={me}
                    clock={clock}
                    speaker={speaker}
                    actions={actions}
                />
            )}

            <div class="columns">
                <Playlist
                    entries={entries}
                    members={snapshot.Members}
                    me={link.room.me}
                    current={current?.entry.Id ?? null}
                    hasAgent={me?.HasAgent ?? false}
                    inviteUrl={inviteUrl}
                    speaker={speaker}
                    actions={actions}
                />
                <aside class="side">
                    <Members
                        snapshot={snapshot}
                        me={link.room.me}
                        current={current?.entry ?? null}
                        speaker={speaker}
                        actions={actions}
                    />
                    <Chat
                        lines={snapshot.Chat}
                        members={snapshot.Members}
                        me={link.room.me}
                        live={link.phase === 'here'}
                        speaker={speaker}
                        actions={actions}
                    />
                </aside>
            </div>
        </div>
    );
};

const camel = (kebab: string): string =>
    kebab.replace(/-([a-z])/g, (_whole, letter: string) => letter.toUpperCase());
