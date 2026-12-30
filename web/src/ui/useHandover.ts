/** The handover's state, kept across renders, with the one timer it needs. */

import { useEffect, useRef, useState } from 'preact/hooks';
import { HANDOVER_WAIT_MS, handoverState, type Handover } from '../room/handover.js';

/**
 * Returns what to say about the handover, and the callback that says the link was followed.
 *
 * The timer starts in the callback and not in an effect, because the thing being timed is the
 * press itself: Preact defers effects behind a frame, and a clock that starts a frame after
 * the event it measures is a clock that lies for no reason. The decision is
 * {@link handoverState}, which has no memory and no clock, and is tested without either.
 */
export const useHandover = (hasAgent: boolean): readonly [Handover, () => void] => {
    const [askedAt, setAskedAt] = useState<number | null>(null);
    const [, retick] = useState(0);
    const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

    const ask = (): void => {
        setAskedAt(Date.now());
        if (timer.current !== null) clearTimeout(timer.current);
        timer.current = setTimeout(() => retick((n) => n + 1), HANDOVER_WAIT_MS);
    };

    // An agent that arrived proved the link works, so a later departure starts clean.
    useEffect(() => {
        if (hasAgent) setAskedAt(null);
    }, [hasAgent]);

    useEffect(
        () => () => {
            if (timer.current !== null) clearTimeout(timer.current);
        },
        [],
    );

    return [handoverState(askedAt, Date.now(), hasAgent), ask];
};
