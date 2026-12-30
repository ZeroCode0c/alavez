/**
 * The playlist: one row per entry, each saying whose problem it is.
 *
 * The outline's colour comes from `describeAvailability` and from nowhere else, and the row
 * repeats it in words underneath, because colour never carries the meaning alone.
 */

import { Frame } from './NowPlaying.js';
import { PlayIcon, PlusIcon } from './icons.js';
import { clockText } from '../room/playback.js';
import { canPlay, describeAvailability, matchedCopy, nudgedBy, shiftText } from '../room/availability.js';
import { agentCommand, agentLink } from '../room/agent-link.js';
import { useHandover } from './useHandover.js';
import type { Actions } from './actions.js';
import type { Speaker } from '../i18n/index.js';
import type { EntryId, MemberId } from '../wire/ids.js';
import type { EntryInfo, MemberInfo } from '../wire/types.js';

export interface PlaylistProps {
    readonly entries: readonly EntryInfo[];
    readonly members: readonly MemberInfo[];
    readonly me: MemberId | null;
    /** Which entry the room is on, when it is on one. */
    readonly current: EntryId | null;
    /** Whether this machine's agent is attached, which is what can open a file dialog. */
    readonly hasAgent: boolean;
    /** This room's link, so the room can say the one command that brings an agent to it. */
    readonly inviteUrl: string;
    /** What went wrong the last time the agent was asked, if anything. */
    readonly speaker: Speaker;
    readonly actions: Actions;
}

export const Playlist = ({
    entries,
    members,
    me,
    current,
    hasAgent,
    inviteUrl,
    speaker,
    actions,
}: PlaylistProps) => {
    const { t } = speaker;
    const [handover, asked] = useHandover(hasAgent);
    return (
        <main class="playlist">
            <div class="heading">
                <h2>{t('playlist.heading', { count: entries.length })}</h2>
                {entries.length > 1 ? <span class="heading__hint">{t('playlist.reorder.hint')}</span> : null}
            </div>

            {entries.length === 0 ? <p class="empty">{t('playlist.empty')}</p> : null}

            {entries.map((entry, index) => (
                <Row
                    key={entry.Id}
                    entry={entry}
                    index={index}
                    last={index === entries.length - 1}
                    members={members}
                    me={me}
                    playing={current === entry.Id}
                    hasAgent={hasAgent}
                    speaker={speaker}
                    actions={actions}
                />
            ))}

            <button type="button" class="add" onClick={actions.addVideos} disabled={!hasAgent}>
                <PlusIcon />
                {hasAgent ? t('playlist.add') : t('playlist.addNeedsAgent')}
            </button>

            {/* The room cannot open a file and will not pretend to: mpv is the agent's, on your
                machine, and the browser never sees a path until the agent sends one. Which is
                why saying so is not enough -- a disabled button with no way to enable it is the
                same dead end the front page used to be, so here is the way out of it, with this
                room's own link already in it.
                The button is first because it is the answer for nearly everybody. The command
                stays underneath for anyone who would rather type it, and the line above the
                command changes once the wait is over, because a scheme nothing has claimed is
                dropped in silence and that must never look like the room being broken. */}
            {hasAgent ? null : (
                <p class="add__how">
                    {t('playlist.agent.how')}
                    <a class="add__open" href={agentLink(inviteUrl, me)} onClick={asked}>
                        {t('playlist.agent.open')}
                    </a>
                    {handover === 'waiting' ? (
                        <span class="add__waiting">{t('playlist.agent.waiting')}</span>
                    ) : (
                        <span class="add__nothing">
                            {handover === 'silent'
                                ? t('playlist.agent.nothingHappened')
                                : t('playlist.agent.orRun')}
                        </span>
                    )}
                    <code>{agentCommand(inviteUrl, me)}</code>
                </p>
            )}
        </main>
    );
};

interface RowProps {
    readonly entry: EntryInfo;
    readonly index: number;
    readonly last: boolean;
    readonly members: readonly MemberInfo[];
    readonly me: MemberId | null;
    readonly playing: boolean;
    /** Whether this member has an agent to ask; without one there is no dialog to open. */
    readonly hasAgent: boolean;
    readonly speaker: Speaker;
    readonly actions: Actions;
}

const Row = ({ entry, index, last, members, me, playing, hasAgent, speaker, actions }: RowProps) => {
    const { t, say } = speaker;
    const availability = describeAvailability(entry, members, me);
    const copy = matchedCopy(entry, me);

    const classes = [
        'entry',
        `entry--${availability.whose}`,
        availability.dashed ? 'entry--dashed' : '',
    ]
        .filter((c) => c !== '')
        .join(' ');

    return (
        <article class={classes}>
            <div class="entry__thumb">
                <Frame entry={entry} speaker={speaker} />
                <span class="entry__length">{clockText(entry.Duration)}</span>
            </div>

            <div class="entry__what">
                <span class="entry__title" title={t('playlist.copy', { hash: entry.QuickHash })}>
                    {entry.Title}
                </span>
                {/*
                 * The path of the copy you matched, straight from `Holder.Path`. Showing it is
                 * the point: it is how anybody can see which copy each member brought.
                 */}
                {copy.path === null ? (
                    /*
                     * You are sitting this one out -- and until there was a button here, that
                     * was the end of it as far as the room was concerned. A different rip of
                     * a film already in the playlist cannot be brought with "Add videos": it
                     * is folded into an existing entry only when the quick hash matches, and
                     * a different rip never matches, so it became a *second* entry instead.
                     * The one action this whole program exists for was reachable only by
                     * typing `give <n> <path>` at the agent's terminal. It is this button.
                     */
                    <span class="entry__path entry__path--missing">
                        {t('playlist.sittingOut')}
                        {hasAgent ? (
                            <button
                                type="button"
                                class="tiny claim"
                                onClick={() => actions.claimCopy(entry.Id)}
                            >
                                {t('playlist.claim')}
                            </button>
                        ) : null}
                    </span>
                ) : copy.holding !== null && !canPlay(copy.holding) ? (
                    /*
                     * The file was picked and refused. Saying which file and why is the whole
                     * reason a refused copy is still listed: it is the one case where the
                     * person can do something, namely find the right file.
                     */
                    <span class="entry__path entry__path--refused" title={copy.path}>
                        {t(
                            copy.holding === 'DurationMismatch'
                                ? 'playlist.notThisFilm'
                                : 'playlist.couldNotAlign',
                        )}
                        {/* The one case where the person can do something: pick another file. */}
                        {hasAgent ? (
                            <button
                                type="button"
                                class="tiny claim"
                                onClick={() => actions.claimCopy(entry.Id)}
                            >
                                {t('playlist.claimAgain')}
                            </button>
                        ) : null}
                    </span>
                ) : (
                    <span class="entry__path" title={copy.path}>
                        {copy.path}
                    </span>
                )}
            </div>

            {/*
             * Your own shift, in the row about your own copy. The audio correlator is good
             * and not perfect, and a copy that sits a tenth of a second out is a thing only
             * the person watching can judge. It used to be judgeable only from mpv's own
             * window, with Alt-arrows — no use at all to somebody reading the room on another
             * screen, and invisible to anybody who never learnt the keys. Yours alone: nobody
             * else's picture moves.
             */}
            {copy.holding !== null && canPlay(copy.holding) ? (
                <div class="entry__nudge">
                    <button
                        type="button"
                        class="tiny"
                        aria-label={t('playlist.nudgeBack', { title: entry.Title })}
                        onClick={() => actions.nudge(entry.Id, nudgedBy(copy.manual) - 100)}
                    >
                        −100 ms
                    </button>
                    <span class="entry__nudge-now">{shiftText(copy.manual, t)}</span>
                    <button
                        type="button"
                        class="tiny"
                        aria-label={t('playlist.nudgeOn', { title: entry.Title })}
                        onClick={() => actions.nudge(entry.Id, nudgedBy(copy.manual) + 100)}
                    >
                        +100 ms
                    </button>
                    {copy.manual === null || copy.manual === 0 ? null : (
                        <button
                            type="button"
                            class="tiny"
                            aria-label={t('playlist.nudgeClear', { title: entry.Title })}
                            onClick={() => actions.nudge(entry.Id, 0)}
                        >
                            {t('playlist.nudgeReset')}
                        </button>
                    )}
                </div>
            ) : null}

            <div class="entry__availability">
                <span class="entry__headline">{say(availability.headline)}</span>
                <span class="entry__note">{say(availability.note)}</span>
            </div>

            <div class="entry__do">
                <button
                    type="button"
                    class="tiny"
                    aria-label={t('playlist.moveUp', { title: entry.Title })}
                    disabled={index === 0}
                    onClick={() => actions.move(entry.Id, index - 1)}
                >
                    ↑
                </button>
                <button
                    type="button"
                    class="tiny"
                    aria-label={t('playlist.moveDown', { title: entry.Title })}
                    disabled={last}
                    onClick={() => actions.move(entry.Id, index + 1)}
                >
                    ↓
                </button>
                <button
                    type="button"
                    class="tiny"
                    aria-label={t('playlist.remove', { title: entry.Title })}
                    onClick={() => actions.remove(entry.Id)}
                >
                    ×
                </button>
                {playing ? (
                    <span class="entry__playing">{t('playlist.playing')}</span>
                ) : (
                    /*
                     * Enabled for everybody, always. Anybody may start an entry whether or not
                     * everybody can play it: whoever cannot sits that one out.
                     */
                    <button
                        type="button"
                        class="watch"
                        aria-label={t('playlist.watchEntry', { title: entry.Title })}
                        onClick={() => actions.watch(entry.Id)}
                    >
                        <PlayIcon />
                        {t('playlist.watch')}
                    </button>
                )}
            </div>
        </article>
    );
};
