/**
 * The two timelines.
 *
 * The round-trip property is the same one `coordinator/proto` asserts in Rust, over the same
 * family of scales, because this is the arithmetic both ends have to agree on for a PAL copy
 * and a film copy to be at the same moment of the same film.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
    IDENTITY_MAP,
    TICKS_PER_MS,
    baseRate,
    contentFromMs,
    contentTicks,
    localFromMs,
    localFromSeconds,
    localTicks,
    localToSeconds,
    manualMap,
    toContent,
    toLocal,
    type SourceMap,
} from '../src/ticks.ts';

const SCALES = [1, 25 / 23.976, 23.976 / 25, 24 / 23.976, 23.976 / 24, 25 / 24, 24 / 25];

test('a mapping round trips within one frame, at every candidate scale', () => {
    const frame = 10_000_000 / 40; // 25 ms, as SPFP1 counts
    for (const scale of SCALES) {
        const map: SourceMap = { Scale: scale, Offset: contentTicks(-3_250 * TICKS_PER_MS) };
        for (const minute of [0, 7, 53, 119]) {
            const t = localTicks(minute * 60 * 10_000_000);
            const back = toLocal(map, toContent(map, t));
            assert.ok(
                Math.abs(back - t) < frame,
                `scale ${scale}: ${t} came back as ${back}`,
            );
        }
    }
});

test('the identity map changes nothing', () => {
    const t = localTicks(42 * TICKS_PER_MS);
    assert.equal(toContent(IDENTITY_MAP, t), t);
    assert.equal(toLocal(IDENTITY_MAP, contentTicks(t)), t);
});

test('a manual offset shifts without stretching', () => {
    const map = manualMap(contentTicks(-32_500_000));
    assert.equal(map.Scale, 1);
    assert.equal(toContent(map, localTicks(100_000_000)), 67_500_000);
});

test('the offset is where local zero lands on the content timeline', () => {
    const map: SourceMap = { Scale: 2, Offset: contentTicks(500) };
    assert.equal(toContent(map, localTicks(0)), 500);
    assert.equal(toContent(map, localTicks(10)), 520);
    assert.equal(toLocal(map, contentTicks(520)), 10);
});

test('the base rate makes content time advance at 1x', () => {
    // A copy that runs 4 % fast has to be played 4 % slow for the room's second to be a second.
    assert.equal(baseRate(IDENTITY_MAP), 1);
    const pal: SourceMap = { Scale: 25 / 23.976, Offset: contentTicks(0) };
    assert.ok(Math.abs(baseRate(pal) - 23.976 / 25) < 1e-12);
    // Content advanced per second of wall clock, at the base rate: one second.
    const perSecond = baseRate(pal) * pal.Scale;
    assert.ok(Math.abs(perSecond - 1) < 1e-12);
});

test('the conversions to and from milliseconds and seconds agree', () => {
    assert.equal(localFromMs(1), TICKS_PER_MS);
    assert.equal(contentFromMs(1), TICKS_PER_MS);
    assert.equal(localFromSeconds(1.5), 15_000_000);
    assert.equal(localToSeconds(localFromSeconds(94.25)), 94.25);
});

test('ticks are whole numbers, whatever arithmetic produced them', () => {
    // mpv reports seconds as a float, and a position that is not a whole tick would serialise
    // as a fraction and be refused by the integer check on the other end.
    for (const seconds of [0.1, 1 / 3, 94.2499999, 7200.0001]) {
        assert.ok(Number.isInteger(localFromSeconds(seconds)), `${seconds} s`);
    }
    const map: SourceMap = { Scale: 25 / 23.976, Offset: contentTicks(-1) };
    assert.ok(Number.isInteger(toContent(map, localFromSeconds(1 / 7))));
});
