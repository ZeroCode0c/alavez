/**
 * The room's clock.
 *
 * Every moment on the wire is the coordinator's clock, so the agent keeps an offset and
 * converts. The offset is measured the way NTP measures it, from the four timestamps of a
 * round trip, and the measurement with the *shortest* round trip among the last eight is the
 * one used: a long round trip is asymmetric, and an asymmetric round trip is a biased offset.
 *
 * Greedy at first and after every reconnection — three measurements a second apart, because a
 * stale estimate is worse than no estimate — then once a minute on a line that does not wobble,
 * and four times a minute on one that does. Sparse traffic is its own problem on a mobile link:
 * a radio that has been idle takes hundreds of milliseconds to answer the first thing you ask
 * it, so the measurement taken once a minute is the one most likely to be taken cold.
 *
 * **The offset it hands out is slewed, never stepped.** The estimate itself is a step function:
 * it changes when a measurement with a shorter round trip arrives or when the one in use ages
 * out of the window, and on a line whose round trips range from forty milliseconds to four
 * hundred, two estimates can disagree by tens of milliseconds because the path is asymmetric
 * and this arithmetic assumes it is not. Handing that step straight to the follower moves the
 * room's whole timeline at once, which is indistinguishable from the film having jumped, and is
 * corrected as though it had. So a change is walked in at {@link SLEW_RATE} — slowly enough
 * that a correction cycle never sees enough of it to act on — and only a change too big to walk
 * in, which means an estimate that was stale rather than noisy, is applied outright. This is
 * NTP's own rule, for NTP's own reason.
 */

export const TRACKED_MEASUREMENTS = 8;
export const GREEDY_INTERVAL_MS = 1000;
export const CALM_INTERVAL_MS = 60_000;
export const GREEDY_COUNT = 3;

/** How often the clock is measured on a line whose round trips wobble. */
export const BUSY_INTERVAL_MS = 15_000;

/**
 * The wobble past which the estimate is not left alone for a minute.
 *
 * Below this, eight measurements a minute apart all agree and the extra traffic would buy
 * nothing. Above it, the one in use is both older and less like the others than anybody wants.
 */
export const JITTERY_MS = 10;

/**
 * How much of a change to the offset is applied per millisecond of wall clock.
 *
 * One per cent: a hundred milliseconds of correction takes ten seconds to walk in, during which
 * the room's timeline runs one per cent away from the agent's. That is far under the smallest
 * gap any correction acts on, which is the point — the offset changing is not an event the
 * follower should be able to see.
 */
export const SLEW_RATE = 0.01;

/**
 * A change bigger than this is applied at once instead of being walked in.
 *
 * At {@link SLEW_RATE} a quarter of a second takes twenty-five seconds to walk in, and a change
 * that big is not measurement noise: it is an estimate that had gone stale, which is what a
 * reconnection, a suspended laptop or a stepped system clock leaves behind. Those want to be
 * right now, not smoothly.
 */
export const STEP_THRESHOLD_MS = 250;

export interface TimeSample {
    /** The agent's clock when it asked. */
    sent: number;
    /** The coordinator's clock when the question arrived. */
    received: number;
    /** The coordinator's clock when it answered. */
    replied: number;
    /** The agent's clock when the answer arrived. */
    returned: number;
}

export function offsetOf(sample: TimeSample): number {
    return (sample.received - sample.sent + (sample.replied - sample.returned)) / 2;
}

export function delayOf(sample: TimeSample): number {
    return sample.returned - sample.sent - (sample.replied - sample.received);
}

export class RoomClock {
    private samples: TimeSample[] = [];
    private best: TimeSample | null = null;
    private asked = 0;
    private intervalMs = GREEDY_INTERVAL_MS;
    /** The offset actually in use, which walks towards the measured one. Null until measured. */
    private applied: number | null = null;
    private appliedAt = 0;
    private readonly now: () => number;

    constructor(now: () => number = () => Date.now()) {
        this.now = now;
    }

    get isReady(): boolean {
        return this.best !== null;
    }

    /**
     * The coordinator's clock minus the agent's, in milliseconds.
     *
     * A function of when it is asked, and not only of the last measurement: see the slew in the
     * module documentation. Reading it is what advances the walk, which is why it is read
     * through and never cached by its callers.
     */
    get offsetMs(): number {
        return this.slewed(this.now());
    }

    /** What the measurements say the offset is, before any of it has been walked in. */
    get measuredOffsetMs(): number {
        return this.best ? offsetOf(this.best) : 0;
    }

    /** How much of a measured change is still to be applied. */
    get pendingOffsetMs(): number {
        return this.applied === null ? 0 : this.measuredOffsetMs - this.applied;
    }

    private slewed(nowMs: number): number {
        const target = this.measuredOffsetMs;
        if (this.applied === null) {
            // Nothing to walk from: the first estimate of a room is the one it starts with.
            this.applied = target;
            this.appliedAt = nowMs;
            return target;
        }
        const delta = target - this.applied;
        if (Math.abs(delta) >= STEP_THRESHOLD_MS) {
            this.applied = target;
            this.appliedAt = nowMs;
            return target;
        }
        const allowance = Math.max(0, nowMs - this.appliedAt) * SLEW_RATE;
        this.applied += Math.sign(delta) * Math.min(Math.abs(delta), allowance);
        this.appliedAt = nowMs;
        return this.applied;
    }

    /** The round trip of the best measurement, in milliseconds. */
    get rttMs(): number {
        return this.best ? delayOf(this.best) : 0;
    }

    /**
     * How unsteady this member's sense of the room's clock is, in milliseconds.
     *
     * The standard deviation of the tracked round trips, and — never less — half the spread of
     * what those measurements say the offset is. The second one matters on a link whose two
     * directions are not the same speed: the round trips can be perfectly consistent while the
     * offsets they imply are tens of milliseconds apart, and it is the offset that the room's
     * timeline is built on. Reporting only the round trips there tells the room the member is
     * steady while its clock is the thing that is moving.
     *
     * The room sizes this member's tolerance from this and scores it for keeping the time, so
     * an honest number here is the difference between being given room and being yanked about.
     */
    get jitterMs(): number {
        const n = this.samples.length;
        if (n < 2) return 0;
        const delays = this.samples.map(delayOf);
        const mean = delays.reduce((sum, d) => sum + d, 0) / n;
        const variance = delays.reduce((sum, d) => sum + (d - mean) ** 2, 0) / n;
        const offsets = this.samples.map(offsetOf);
        const spread = Math.max(...offsets) - Math.min(...offsets);
        return Math.max(Math.sqrt(variance), spread / 2);
    }

    /** How long to wait before asking again. */
    get nextIntervalMs(): number {
        if (this.intervalMs === GREEDY_INTERVAL_MS) return GREEDY_INTERVAL_MS;
        return this.jitterMs > JITTERY_MS ? BUSY_INTERVAL_MS : CALM_INTERVAL_MS;
    }

    add(sample: TimeSample): void {
        this.samples.push(sample);
        if (this.samples.length > TRACKED_MEASUREMENTS) this.samples.shift();
        this.best = [...this.samples].sort((a, b) => delayOf(a) - delayOf(b))[0] ?? null;
        if (this.asked >= GREEDY_COUNT) this.intervalMs = CALM_INTERVAL_MS;
        else this.asked++;
    }

    /** Back to greedy: the estimate is stale, which is what a reconnection means. */
    beGreedy(): void {
        this.intervalMs = GREEDY_INTERVAL_MS;
        this.asked = 0;
    }

    /** Everything forgotten. A new room is a new clock. */
    reset(): void {
        this.samples = [];
        this.best = null;
        this.applied = null;
        this.beGreedy();
    }

    /**
     * This moment on the room's clock, as a whole millisecond.
     *
     * Rounded, and not as a nicety: `offsetOf` halves a sum of four timestamps, so the offset
     * is a half-millisecond about as often as not, and a time derived from it lands between two
     * milliseconds. Every outbound time goes through here, and the wire carries whole
     * milliseconds -- `WireTime` is an `i64` at the other end. An unrounded one is not a
     * slightly-off time, it is a frame that does not decode: measured against the stub, the
     * heartbeats of the member the room was following were dropped on arrival, silently, for as
     * long as the best sample's sum stayed odd. The room went on extrapolating and nobody was
     * told why its clock had stopped answering.
     *
     * The half millisecond this costs is nothing next to the tens the tolerance allows.
     */
    toRoom(localMs: number): number {
        return Math.round(localMs + this.offsetMs);
    }

    toOwn(roomMs: number): number {
        return roomMs - this.offsetMs;
    }

    /** The coordinator's clock, as best the agent can tell, right now. */
    roomNow(): number {
        return this.toRoom(this.now());
    }
}
