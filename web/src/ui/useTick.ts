/** A re-render on a timer, for the one thing on the page that moves by itself. */

import { useEffect, useState } from 'preact/hooks';

/**
 * Re-renders every `ms` while `running`.
 *
 * The progress bar is extrapolated from the room's last reference position, so something has
 * to ask the clock. Nothing else on the page polls: every other change arrives as a frame.
 */
export const useTick = (running: boolean, ms = 250): number => {
    const [tick, setTick] = useState(0);
    useEffect(() => {
        if (!running) return undefined;
        const handle = setInterval(() => setTick((n) => n + 1), ms);
        return () => clearInterval(handle);
    }, [running, ms]);
    return tick;
};
