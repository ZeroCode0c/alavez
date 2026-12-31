/**
 * The playlist: one row per entry, each saying whose problem it is.
 *
 * The outline's colour comes from `describeAvailability` and from nowhere else, and the row
 * repeats it in words underneath, because colour never carries the meaning alone.
 *
 * A row is moved by picking it up — `useReorder` — and the order a drop asks for is shown at
 * once, before the coordinator has answered. Two little arrows per row were the old way of
 * saying it, and they could say only "one place up", however far the row had to go.
 */

import { useCallback, useEffect, useState } from 'preact/hooks';
import { Frame } from './NowPlaying.js';
import { Nudge } from './Nudge.js';
import { CrossIcon, GripIcon, PlayIcon, PlusIcon } from './icons.js';
import { clockText } from '../room/playback.js';
import { canPlay, describeAvailability, matchedCopy } from '../room/availability.js';
import { arrange, moved } from '../room/reorder.js';
import { agentCommand, agentLink } from '../room/agent-link.js';
import { useHandover } from './useHandover.js';
import { useReorder } from './useReorder.js';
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

/** An order asked for, and the order it was asked about. */
interface Asked {
    /** The entries as they stood when the drop happened. */
    readonly was: string;
    /** Where they were asked to go. */
    readonly order: readonly EntryId[];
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

    /*
     * The order this client asked for, until the room says anything at all about the
     * playlist. Without it a dropped row springs back to where it was and jumps forward again
     * one round trip later, which reads as a drag that failed. `was` is what the room was
     * showing when the drop happened: the moment that changes, the room has spoken and this
     * opinion is over, whether or not it got what it asked for.
     */
    const [pending, setPending] = useState<Asked | null>(null);
    const ids = entries.map((entry) => entry.Id).join(' ');
    const stale = pending !== null && pending.was !== ids;
    useEffect(() => {
        if (stale) setPending(null);
    }, [stale]);
    const shown = stale ? entries : arrange(entries, pending?.order ?? null);

    const settle = useCallback(
        (from: number, to: number): void => {
            const entry = shown[from];
            if (entry === undefined || from === to) return;
            setPending({ was: ids, order: moved(shown, from, to).map((one) => one.Id) });
            actions.move(entry.Id, to);
        },
        [shown, ids, actions],
    );

    const reorder = useReorder(shown.length, settle);

    return (
        <main class={`playlist${reorder.drag === null ? '' : ' playlist--carrying'}`} ref={reorder.list}>
            <div class="heading">
                <h2>{t('playlist.heading', { count: entries.length })}</h2>
                {shown.length > 1 ? <span class="heading__hint">{t('playlist.reorder.hint')}</span> : null}
            </div>

            {entries.length === 0 ? <p class="empty">{t('playlist.empty')}</p> : null}

            {shown.map((entry, index) => (
                <Row
                    key={entry.Id}
                    entry={entry}
                    index={index}
                    count={shown.length}
                    members={members}
                    me={me}
                    playing={current === entry.Id}
                    hasAgent={hasAgent}
                    speaker={speaker}
                    actions={actions}
                    lifted={reorder.drag?.from === index}
                    shift={reorder.shift(index)}
                    grab={reorder.grab(index)}
                    move={settle}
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
    readonly count: number;
    readonly members: readonly MemberInfo[];
    readonly me: MemberId | null;
    readonly playing: boolean;
    /** Whether this member has an agent to ask; without one there is no dialog to open. */
    readonly hasAgent: boolean;
    readonly speaker: Speaker;
    readonly actions: Actions;
    /** Whether this is the row in the air. */
    readonly lifted: boolean;
    /** How far this row sits from where it was drawn, in pixels. */
    readonly shift: number;
    readonly grab: (event: PointerEvent) => void;
    readonly move: (from: number, to: number) => void;
}

const Row = ({
    entry,
    index,
    count,
    members,
    me,
    playing,
    hasAgent,
    speaker,
    actions,
    lifted,
    shift,
    grab,
    move,
}: RowProps) => {
    const { t, say } = speaker;
    const availability = describeAvailability(entry, members, me);
    const copy = matchedCopy(entry, me);

    const classes = [
        'entry',
        `entry--${availability.whose}`,
        availability.dashed ? 'entry--dashed' : '',
        playing ? 'entry--playing' : '',
        lifted ? 'entry--lifted' : '',
    ]
        .filter((c) => c !== '')
        .join(' ');

    /*
     * The grip without a pointer. Nothing here is a chord or a mode: the row has focus, the
     * arrows move it, and Home and End send it to one end or the other -- which is the one
     * thing the old pair of arrows could never do in fewer than n presses.
     */
    const byKey = (event: KeyboardEvent): void => {
        const to =
            event.key === 'ArrowUp'
                ? index - 1
                : event.key === 'ArrowDown'
                  ? index + 1
                  : event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? count - 1
                      : null;
        if (to === null || to < 0 || to > count - 1) return;
        event.preventDefault();
        move(index, to);
    };

    return (
        <article
            class={classes}
            data-entry={entry.Id}
            style={shift === 0 ? undefined : { transform: `translateY(${shift}px)` }}
        >
            <button
                type="button"
                class="entry__grip"
                aria-label={t('playlist.reorder', { title: entry.Title, place: index + 1, of: count })}
                disabled={count < 2}
                onPointerDown={grab}
                onKeyDown={byKey}
            >
                <span class="grip__place">{index + 1}</span>
                <span class="grip__dots">
                    <GripIcon />
                </span>
            </button>

            <div class="entry__thumb">
                <Frame entry={entry} speaker={speaker} />
                <span class="entry__length">{clockText(entry.Duration)}</span>
                {/* The room's own sign of life on the row the room is on. It says nothing the
                    words do not; it is there so the eye finds the row without reading. */}
                {playing ? (
                    <span class="entry__beat" aria-hidden="true">
                        <i />
                        <i />
                        <i />
                    </span>
                ) : null}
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
                        {/* One left-to-right run inside a right-to-left box: that is what
                            keeps a long path cut at the front and its leading slash at the
                            front too. See `.entry__path` in the stylesheet. */}
                        <bdi>{copy.path}</bdi>
                    </span>
                )}

                {/*
                 * Your own shift, in the row about your own copy. Yours alone: nobody else's
                 * picture moves. See `Nudge.tsx` for why it is a slider and not two buttons.
                 */}
                {copy.holding !== null && canPlay(copy.holding) ? (
                    <Nudge
                        entry={entry}
                        manual={copy.manual}
                        speaker={speaker}
                        onShift={(ms) => actions.nudge(entry.Id, ms)}
                    />
                ) : null}
            </div>

            <div class="entry__availability">
                <span class="entry__headline">{say(availability.headline)}</span>
                <span class="entry__note">{say(availability.note)}</span>
            </div>

            <div class="entry__do">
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
                <button
                    type="button"
                    class="tiny tiny--drop"
                    aria-label={t('playlist.remove', { title: entry.Title })}
                    onClick={() => actions.remove(entry.Id)}
                >
                    <CrossIcon />
                </button>
            </div>
        </article>
    );
};
