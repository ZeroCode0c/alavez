/**
 * The room's clock.
 *
 * Every moment on the wire is the coordinator's clock, so the agent keeps an offset and
 * converts. The offset is measured the way NTP measures it, from the four timestamps of a
 * round trip, and the measurement with the *shortest* round trip among the last eight is the
 * one used: a long round trip is asymmetric, and an asymmetric round trip is a biased offset.
 *
 * Greedy at first and after every reconnection — three measurements a second apart, because a
 * stale estimate is worse than no estimate — then once a minute, because the clock does not
 * move much and nobody needs the traffic.
 */

export const TRACKED_MEASUREMENTS = 8;
export const GREEDY_INTERVAL_MS = 1000;
export const CALM_INTERVAL_MS = 60_000;
export const GREEDY_COUNT = 3;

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
    private readonly now: () => number;

    constructor(now: () => number = () => Date.now()) {
        this.now = now;
    }

    get isReady(): boolean {
        return this.best !== null;
    }

    /** The coordinator's clock minus the agent's, in milliseconds. */
    get offsetMs(): number {
        return this.best ? offsetOf(this.best) : 0;
    }

    /** The round trip of the best measurement, in milliseconds. */
    get rttMs(): number {
        return this.best ? delayOf(this.best) : 0;
    }

    /** The standard deviation of the tracked round trips. */
    get jitterMs(): number {
        const n = this.samples.length;
        if (n < 2) return 0;
        const delays = this.samples.map(delayOf);
        const mean = delays.reduce((sum, d) => sum + d, 0) / n;
        const variance = delays.reduce((sum, d) => sum + (d - mean) ** 2, 0) / n;
        return Math.sqrt(variance);
    }

    /** How long to wait before asking again. */
    get nextIntervalMs(): number {
        return this.intervalMs;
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
