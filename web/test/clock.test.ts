/** The coordinator's clock, as measured from here. */

import { describe, expect, it } from 'vitest';
import { Clock, KEPT_SAMPLES, offsetFrom, sampleOf } from '../src/room/clock.js';
import type { WireTime } from '../src/wire/ids.js';

const t = (n: number): WireTime => n as WireTime;

describe('one measurement', () => {
    it('is zero when the clocks agree and the trip is symmetric', () => {
        const sample = sampleOf(t(1000), t(1020), t(1020), t(1040));
        expect(sample.offsetMs).toBe(0);
        expect(sample.rttMs).toBe(40);
    });

    it('finds a coordinator that is ahead', () => {
        // Its clock reads 5 000 ms more than this machine's.
        const sample = sampleOf(t(1000), t(6020), t(6020), t(1040));
        expect(sample.offsetMs).toBe(5000);
        expect(sample.rttMs).toBe(40);
    });

    it('does not count the time the coordinator spent thinking', () => {
        const sample = sampleOf(t(1000), t(1020), t(1120), t(1140));
        expect(sample.rttMs).toBe(40);
    });
});

describe('the estimate', () => {
    it('is nothing before anything has been measured', () => {
        expect(offsetFrom([])).toBe(0);
    });

    it('prefers the quiet round trips to the latest ones', () => {
        const samples = [
            { offsetMs: 100, rttMs: 20 },
            { offsetMs: 900, rttMs: 800 },
            { offsetMs: 940, rttMs: 900 },
        ];
        // The two congested samples would drag a plain average to 646.
        expect(offsetFrom(samples)).toBeCloseTo(646.7, 0);
        expect(offsetFrom(samples.slice(0, 1))).toBe(100);
    });

    it('averages no more than the best few', () => {
        const samples = Array.from({ length: 20 }, (_unused, i) => ({ offsetMs: i, rttMs: i }));
        expect(offsetFrom(samples)).toBe((0 + 1 + 2 + 3 + 4) / KEPT_SAMPLES);
    });
});

describe('the clock itself', () => {
    it('answers what time it is where the room is', () => {
        const clock = new Clock(() => 1_000_000);
        clock.observe({ offsetMs: 250, rttMs: 10 });
        expect(clock.now()).toBe(1_000_250);
        expect(clock.offset).toBe(250);
    });

    it('throws its measurements away when the connection is new', () => {
        // They are about a path through the network this socket no longer takes.
        const clock = new Clock(() => 0);
        clock.observe({ offsetMs: 250, rttMs: 10 });
        clock.restart();
        expect(clock.taken).toBe(0);
        expect(clock.now()).toBe(0);
    });
});
