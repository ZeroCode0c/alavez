/**
 * What is playing, and whether your own player is on it.
 *
 * The browser is not a player: everything here is the room's position, extrapolated from the
 * reference the coordinator last sent. It never asks `mpv` anything, and nothing it draws
 * drives anything.
 */

import { PauseIcon, PlayIcon, TickIcon } from './icons.js';
import { useTick } from './useTick.js';
import { clockText, positionAt, progressOf } from '../room/playback.js';
import type { Actions } from './actions.js';
import type { Clock } from '../room/clock.js';
import type { Speaker } from '../i18n/index.js';
import type { EntryInfo, MemberInfo, Playback, RoomSnapshot } from '../wire/types.js';

export interface NowPlayingProps {
    readonly snapshot: RoomSnapshot;
    readonly entry: EntryInfo;
    readonly me: MemberInfo | null;
    readonly clock: Clock;
    readonly speaker: Speaker;
    readonly actions: Actions;
}

const stateKey = (playback: Playback): string => {
    switch (playback.State) {
        case 'Playing':
            return 'now.playing';
        case 'Paused':
            return 'now.paused';
        case 'Waiting':
            return 'now.waiting';
        case 'Idle':
            return 'now.idle';
    }
};

const leaderName = (snapshot: RoomSnapshot, speaker: Speaker): string => {
    const leader = snapshot.Leader;
    if (leader === null) return speaker.t('now.noReference');
    const who = snapshot.Members.find((m) => m.Id === leader.Member);
    return speaker.t('now.reference', { name: who?.Name ?? (leader.Member as string) });
};

/** Whether your own player is on this entry, as far as the room can tell. */
export const yourPlayer = (
    entry: EntryInfo,
    me: MemberInfo | null,
    playing: boolean,
    speaker: Speaker,
): { readonly text: string; readonly good: boolean } => {
    if (me === null) return { text: speaker.t('now.mpvClosed'), good: false };
    if (!me.HasAgent) return { text: speaker.t('member.mpvClosed'), good: false };
    const holds = entry.Holders.some((h) => h.Member === me.Id);
    // Nobody blocks anybody: not having this one is a thing the room says plainly, not an
    // error and not a reason to stop.
    if (!holds) return { text: speaker.t('member.sittingOut'), good: false };
    if (me.Buffering) return { text: speaker.t('member.buffering'), good: false };
    if (playing) {
        // Measured by your own agent against the reference it was given, never computed here
        // from anything the room guessed. Rounded to whole milliseconds because the number is
        // for a person, not for a correction.
        const drift = Math.round(me.DriftMs);
        if (Math.abs(drift) > me.ToleranceMs) {
            const key = drift > 0 ? 'now.driftAhead' : 'now.driftBehind';
            return { text: speaker.t(key, { ms: String(Math.abs(drift)) }), good: false };
        }
    }
    return { text: speaker.t('now.mpv'), good: playing };
};

export const NowPlaying = ({ snapshot, entry, me, clock, speaker, actions }: NowPlayingProps) => {
    const { t } = speaker;
    const playback = snapshot.Playback;
    const running = playback.State === 'Playing';
    useTick(running);

    const position = positionAt(playback, clock.now(), entry.Duration);
    const progress = progressOf(position, entry.Duration);
    const player = yourPlayer(entry, me, running, speaker);
    const paused = playback.State === 'Paused';

    return (
        <section class="now">
            <div class="entry__thumb" style={{ width: 150, height: 84 }}>
                <Frame entry={entry} speaker={speaker} />
            </div>

            <div class="now__body">
                <div class="now__head">
                    <span class={`now__state${paused ? ' now__state--paused' : ''}`}>
                        {t(stateKey(playback))}
                    </span>
                    <span class="now__title">{entry.Title}</span>
                </div>
                <div class="bar-graph">
                    <div class="bar-graph__fill" style={{ width: `${progress * 100}%` }} />
                </div>
                <div class="now__facts">
                    <span class="now__time">
                        {clockText(position ?? entry.Duration)} / {clockText(entry.Duration)}
                    </span>
                    <span>{leaderName(snapshot, speaker)}</span>
                </div>
            </div>

            <div class="now__controls">
                <span class={`badge${player.good ? '' : ' badge--quiet'}`}>
                    {player.good ? <TickIcon /> : null}
                    {player.text}
                </span>
                {paused ? (
                    <button type="button" class="square" aria-label={t('now.resume')} onClick={actions.resume}>
                        <PlayIcon size={15} />
                    </button>
                ) : (
                    <button type="button" class="square" aria-label={t('now.pause')} onClick={actions.pause}>
                        <PauseIcon />
                    </button>
                )}
            </div>
        </section>
    );
};

/** The entry's representative frame, fetched from the coordinator that was given it. */
export const Frame = ({ entry, speaker }: { entry: EntryInfo; speaker: Speaker }) =>
    entry.Thumbnail === null ? (
        <FilmStrip />
    ) : (
        <img src={`/thumb/${encodeURIComponent(entry.Thumbnail)}`} alt={speaker.t('playlist.thumbnail', { title: entry.Title })} loading="lazy" />
    );

const FilmStrip = () => (
    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#3c4454" stroke-width="1.6" aria-hidden="true">
        <rect x="2" y="4" width="20" height="16" rx="2" />
        <path d="M7 4v16M17 4v16M2 12h20" />
    </svg>
);
