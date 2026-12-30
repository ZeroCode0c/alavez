/**
 * The coordinator's clock, as seen from here.
 *
 * Every moment on the wire is the coordinator's, so showing a position means knowing the
 * offset between its clock and this machine's. It is measured the way NTP measures it, from
 * `TimeRequest`/`TimeReply`, and the best sample wins rather than the latest: a single
 * round trip that went through a congested second is a worse estimate than a quiet one from
 * ten seconds ago.
 *
 * Greedy on connect, because a reconnecting client's estimate is stale
 * (`docs/coordinator.md` §8.8), then slow.
 */

import type { WireTime } from '../wire/ids.js';

/** One measurement. */
export interface Sample {
    /** Half the round trip, as a signed correction to add to this machine's clock. */
    readonly offsetMs: number;
    /** The round trip itself. */
    readonly rttMs: number;
}

/** How many of the best samples the estimate is averaged over. */
export const KEPT_SAMPLES = 5;

/** How many requests a fresh connection sends before it settles down. */
export const GREEDY_REQUESTS = 5;

/** How long between requests while greedy. */
export const GREEDY_INTERVAL_MS = 500;

/** How long between requests once settled. */
export const SETTLED_INTERVAL_MS = 30_000;

/**
 * Works one measurement out of a reply.
 *
 * `sent` and `arrived` are this machine's clock; `received` and `replied` are the
 * coordinator's. The offset is what to add to this machine's clock to get the coordinator's.
 */
export const sampleOf = (
    sent: WireTime,
    received: WireTime,
    replied: WireTime,
    arrived: WireTime,
): Sample => ({
    offsetMs: (received - sent + (replied - arrived)) / 2,
    rttMs: arrived - sent - (replied - received),
});

/** The offset the room should use, from the samples it has. */
export const offsetFrom = (samples: readonly Sample[]): number => {
    if (samples.length === 0) return 0;
    const best = [...samples].sort((a, b) => a.rttMs - b.rttMs).slice(0, KEPT_SAMPLES);
    return best.reduce((sum, s) => sum + s.offsetMs, 0) / best.length;
};

/** Keeps the measurements and answers what time it is where the room is. */
export class Clock {
    private samples: Sample[] = [];
    private offsetMs = 0;
    private readonly localNow: () => number;

    public constructor(localNow: () => number = Date.now) {
        this.localNow = localNow;
    }

    /** Takes a measurement. */
    public observe(sample: Sample): void {
        this.samples = [...this.samples, sample].slice(-KEPT_SAMPLES * 4);
        this.offsetMs = offsetFrom(this.samples);
    }

    /**
     * Throws away the measurements, because the connection is new and they are about the old
     * one's path through the network.
     */
    public restart(): void {
        this.samples = [];
        this.offsetMs = 0;
    }

    /** How many measurements it is working from. */
    public get taken(): number {
        return this.samples.length;
    }

    /** What to add to this machine's clock. */
    public get offset(): number {
        return this.offsetMs;
    }

    /** The coordinator's clock, now. */
    public now(): WireTime {
        return Math.round(this.localNow() + this.offsetMs);
    }
}
