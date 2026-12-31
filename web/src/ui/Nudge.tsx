/**
 * Your own shift on your own copy: a slider, a reading, and a way back to zero.
 *
 * The audio correlator is good and not perfect, and a copy that sits a tenth of a second out
 * is a thing only the person watching can judge. It used to be judgeable only from mpv's own
 * window with `Alt`-arrows — no use to somebody reading the room on another screen — and then
 * from two buttons here that moved it 100 ms a press, which is eight presses to cross a
 * second and no way at all to see how far out you already are. A slider says both at once:
 * where the shift is, and how far it can go.
 *
 * It is sent on release, not while the slider is moving. Every shift is a broadcast to the
 * whole room and a reseek on your own player, and a hundred of them on the way past is a
 * flooded room for an answer nobody wanted. The reading under your thumb follows the slider
 * live; the room hears about it once.
 */

import { useState } from 'preact/hooks';
import { nudgedBy, shiftTextMs } from '../room/availability.js';
import type { Speaker } from '../i18n/index.js';
import type { ContentTicks } from '../wire/ids.js';
import type { EntryInfo } from '../wire/types.js';

export interface NudgeProps {
    readonly entry: EntryInfo;
    /** The shift the room has, which is the one everybody else's copy was told about. */
    readonly manual: ContentTicks | null;
    readonly speaker: Speaker;
    /** Absolute, in whole milliseconds, and never a delta. */
    readonly onShift: (ms: number) => void;
}

/** How far the slider reaches either way, before a shift already set stretches it. */
export const REACH_MS = 2_000;

/** One notch. Fine enough to matter to an ear, coarse enough to be reachable with a thumb. */
export const STEP_MS = 10;

/** The slider's ends: wide enough for the shift that is already set, whatever it is. */
export const reachFor = (ms: number): number =>
    Math.max(REACH_MS, Math.ceil(Math.abs(ms) / 500) * 500);

export const Nudge = ({ entry, manual, speaker, onShift }: NudgeProps) => {
    const { t } = speaker;
    const set = nudgedBy(manual);

    /*
     * What the slider shows while a thumb is on it, and what the room said when that thumb
     * arrived. The second half is what makes this safe without an effect to clean it up: the
     * moment the room's own answer differs from the one this draft was made against, the
     * draft is about a shift that no longer exists and the slider goes back to the room's.
     * Until then it shows what this person asked for, because a slider that springs back
     * under your finger is a slider that cannot be used.
     */
    const [draft, setDraft] = useState<{ readonly against: number; readonly ms: number } | null>(
        null,
    );
    const shown = draft !== null && draft.against === set ? draft.ms : set;
    const reach = reachFor(shown);
    const reading = shiftTextMs(shown, t);

    return (
        <div class="entry__nudge">
            <span class="nudge__label">{t('playlist.nudgeLabel')}</span>
            <input
                type="range"
                class="nudge__slider"
                min={-reach}
                max={reach}
                step={STEP_MS}
                value={shown}
                aria-label={t('playlist.nudgeSlider', { title: entry.Title })}
                aria-valuetext={reading}
                onInput={(event) => setDraft({ against: set, ms: Number(event.currentTarget.value) })}
                onChange={(event) => {
                    const ms = Number(event.currentTarget.value);
                    setDraft({ against: set, ms });
                    onShift(ms);
                }}
            />
            <span class={`entry__nudge-now${shown === 0 ? '' : ' entry__nudge-now--set'}`}>
                {reading}
            </span>
            {shown === 0 ? null : (
                <button
                    type="button"
                    class="tiny nudge__reset"
                    aria-label={t('playlist.nudgeClear', { title: entry.Title })}
                    onClick={() => {
                        setDraft({ against: set, ms: 0 });
                        onShift(0);
                    }}
                >
                    {t('playlist.nudgeReset')}
                </button>
            )}
        </div>
    );
};
