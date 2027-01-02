/**
 * How far out of step you will put up with, on this machine: a slider, a reading, a way back.
 *
 * The room works this out for everybody from their own round trips — `core/src/score.rs`,
 * `tolerance_ms` — and the number it arrives at is about the *network*. It cannot know that
 * this machine stutters when the rate is touched, that this screen is across the room from the
 * sound, or that tonight nobody cares whether two pictures are a quarter of a second apart.
 * Sometimes being comfortable matters more than being exact, and only the person watching
 * knows when.
 *
 * **It only ever asks for more room, never less.** The coordinator keeps the larger of this and
 * what the line measures, because being held closer than your own measurement error is how a
 * picture ends up stuttering — the thing the measured tolerance exists to prevent. So a slider
 * dragged below what the line can manage comes back to it, which is the rule saying itself.
 *
 * Sent on release, like the shift: the room hears one number, not the hundred on the way past.
 */

import { useState } from 'preact/hooks';
import type { Speaker } from '../i18n/index.js';

export interface SlackProps {
    /** What applies now: the measurement, or what was asked for if it was more. */
    readonly toleranceMs: number;
    /** What was asked for, if anybody asked. Null is the measurement's own number. */
    readonly askedMs: number | null;
    readonly speaker: Speaker;
    /** Whole milliseconds, or null to hand it back to the measurement. */
    readonly onSlack: (ms: number | null) => void;
}

/** The least the slider offers: the room's own floor, from `score.rs`. */
export const LEAST_MS = 150;

/** The most it offers. The wire allows more; a thumb does not need it. */
export const MOST_MS = 5_000;

/** One notch, in milliseconds. */
export const STEP_MS = 50;

/** A tolerance as a person reads one: milliseconds under a second, seconds above. */
export const slackText = (ms: number, t: Speaker['t']): string =>
    ms < 1000
        ? t('member.slackMs', { ms: String(Math.round(ms)) })
        : t('member.slackS', { s: (Math.round(ms / 100) / 10).toLocaleString() });

export const Slack = ({ toleranceMs, askedMs, speaker, onSlack }: SlackProps) => {
    const { t } = speaker;
    const set = Math.round(toleranceMs);

    // The same draft as the shift slider, and for the same reason: a slider that springs back
    // under a thumb cannot be used, and one that never springs back is lying about the answer.
    const [draft, setDraft] = useState<{ readonly against: number; readonly ms: number } | null>(
        null,
    );
    const shown = draft !== null && draft.against === set ? draft.ms : set;
    const reading = slackText(shown, t);

    return (
        <div class="member__slack">
            <span class="slack__label">{t('member.slackLabel')}</span>
            <input
                type="range"
                class="slack__slider"
                min={LEAST_MS}
                max={MOST_MS}
                step={STEP_MS}
                value={Math.min(MOST_MS, Math.max(LEAST_MS, shown))}
                aria-label={t('member.slackSlider')}
                aria-valuetext={reading}
                onInput={(event) => setDraft({ against: set, ms: Number(event.currentTarget.value) })}
                onChange={(event) => {
                    const ms = Number(event.currentTarget.value);
                    setDraft({ against: set, ms });
                    onSlack(ms);
                }}
            />
            <span class={`slack__now${askedMs === null ? '' : ' slack__now--set'}`}>{reading}</span>
            {askedMs === null ? (
                <span class="slack__auto">{t('member.slackAuto')}</span>
            ) : (
                <button
                    type="button"
                    class="tiny slack__reset"
                    aria-label={t('member.slackClear')}
                    onClick={() => {
                        setDraft(null);
                        onSlack(null);
                    }}
                >
                    {t('member.slackReset')}
                </button>
            )}
        </div>
    );
};
