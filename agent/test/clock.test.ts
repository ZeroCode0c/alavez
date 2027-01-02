/**
 * The room's clock.
 *
 * The property that matters is that a lopsided round trip does not move the offset: the
 * shortest trip of the last eight wins, because a long one is asymmetric and an asymmetric one
 * is a biased offset.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
    BUSY_INTERVAL_MS,
    CALM_INTERVAL_MS,
    delayOf,
    GREEDY_COUNT,
    GREEDY_INTERVAL_MS,
    JITTERY_MS,
    offsetOf,
    RoomClock,
    SLEW_RATE,
    STEP_THRESHOLD_MS,
    TRACKED_MEASUREMENTS,
} from '../src/clock.ts';

/** A round trip that took `rtt` ms and where the coordinator is `offset` ms ahead. */
function trip(sent: number, rtt: number, offset: number, serverWork = 1) {
    return {
        sent,
        received: sent + rtt / 2 + offset,
        replied: sent + rtt / 2 + offset + serverWork,
        returned: sent + rtt + serverWork,
    };
}

test('a symmetric round trip gives the offset exactly', () => {
    const clock = new RoomClock();
    clock.add(trip(1000, 40, 250));
    assert.equal(clock.offsetMs, 250);
    assert.equal(clock.rttMs, 40);
});

test('the shortest round trip of the last eight is the one believed', () => {
    const clock = new RoomClock();
    // A fast trip with the truth, then slow lopsided ones that would each say something else.
    clock.add(trip(1000, 20, 100));
    for (let i = 0; i < 5; i++) {
        const bad = trip(2000 + i * 100, 400, 100);
        // All the delay on the way back: the naive offset from this one is far out.
        clock.add({ ...bad, received: bad.sent + 10 + 100, replied: bad.sent + 11 + 100 });
    }
    assert.equal(clock.offsetMs, 100, 'the fast trip still decides');
    assert.equal(clock.rttMs, 20);
});

test('it keeps only the last eight measurements', () => {
    const clock = new RoomClock();
    clock.add(trip(0, 5, 999)); // the fastest, and about to be forgotten
    for (let i = 0; i < TRACKED_MEASUREMENTS; i++) clock.add(trip(1000 + i, 50, 7));
    assert.equal(clock.offsetMs, 7, 'the old fast one is gone');
});

test('jitter is the spread of the round trips, and is nothing until there are two', () => {
    const clock = new RoomClock();
    assert.equal(clock.jitterMs, 0);
    clock.add(trip(0, 40, 0));
    assert.equal(clock.jitterMs, 0, 'one measurement has no spread');
    clock.add(trip(100, 60, 0));
    assert.equal(clock.jitterMs, 10, 'two at 40 and 60: a standard deviation of ten');
});

test('it is greedy at first and calm afterwards, and greedy again on request', () => {
    const clock = new RoomClock();
    assert.equal(clock.nextIntervalMs, GREEDY_INTERVAL_MS);
    for (let i = 0; i <= GREEDY_COUNT; i++) clock.add(trip(i * 10, 30, 0));
    assert.equal(clock.nextIntervalMs, CALM_INTERVAL_MS);
    // A reconnection makes the estimate stale, which is worse than having none.
    clock.beGreedy();
    assert.equal(clock.nextIntervalMs, GREEDY_INTERVAL_MS);
});

test('an unmeasured clock says so and does not pretend to an offset', () => {
    const clock = new RoomClock();
    assert.equal(clock.isReady, false);
    assert.equal(clock.offsetMs, 0);
    assert.equal(clock.rttMs, 0);
    clock.add(trip(0, 30, 5));
    assert.equal(clock.isReady, true);
    clock.reset();
    assert.equal(clock.isReady, false, 'a new room is a new clock');
});

test('the two directions undo each other', () => {
    const clock = new RoomClock(() => 10_000);
    clock.add(trip(0, 40, -731));
    assert.equal(clock.toOwn(clock.toRoom(12_345)), 12_345);
    assert.equal(clock.roomNow(), 10_000 - 731);
});

test('the formulas are the ones in the comment', () => {
    const sample = trip(1000, 50, 300, 4);
    assert.equal(offsetOf(sample), 300);
    assert.equal(delayOf(sample), 50);
});

test('a time for the room is a whole millisecond, however the offset came out', () => {
    // `offsetOf` halves a sum of four timestamps, so half a millisecond is an ordinary offset,
    // not a corner case. The frame it ends up in is read by something that wants an integer, and
    // a fractional one does not decode at all: the heartbeat is dropped on arrival and the room
    // never learns the position of the member it follows. Measured against the stub before this
    // was rounded, that happened on roughly every other run.
    const clock = new RoomClock(() => 1_000);
    clock.add({ sent: 0, received: 10, replied: 11, returned: 20 });
    assert.ok(!Number.isInteger(clock.offsetMs), 'the offset itself is half a millisecond');
    assert.ok(Number.isInteger(clock.roomNow()), `roomNow gave ${clock.roomNow()}`);
    assert.ok(Number.isInteger(clock.toRoom(7)), `toRoom gave ${clock.toRoom(7)}`);
});

test('a change to the offset is walked in, not handed over in one piece', () => {
    let nowMs = 0;
    const clock = new RoomClock(() => nowMs);
    clock.add(trip(0, 20, 100));
    assert.equal(clock.offsetMs, 100, 'the first estimate of a room is the one it starts with');

    // A shorter trip arrives saying the coordinator is eighty milliseconds further ahead. That
    // is the ordinary case on an asymmetric link, and handed over whole it moves the room's
    // entire timeline at once, which the follower cannot tell from the film having jumped.
    clock.add(trip(1000, 10, 180));
    assert.equal(clock.measuredOffsetMs, 180);
    assert.equal(clock.offsetMs, 100, 'none of it lands the instant it is measured');

    nowMs += 1000;
    assert.equal(clock.offsetMs, 100 + 1000 * SLEW_RATE, 'one per cent of a second of it');
    nowMs += 10_000;
    assert.equal(clock.offsetMs, 180, 'and all of it, eventually');
    assert.equal(clock.pendingOffsetMs, 0);
});

test('a change too big to walk in is an estimate that went stale, and lands at once', () => {
    let nowMs = 0;
    const clock = new RoomClock(() => nowMs);
    clock.add(trip(0, 20, 0));
    assert.equal(clock.offsetMs, 0);
    // What a suspended laptop, a reconnection or a stepped system clock leaves behind.
    clock.add(trip(1000, 10, STEP_THRESHOLD_MS + 500));
    assert.equal(
        clock.offsetMs,
        STEP_THRESHOLD_MS + 500,
        'walked in at one per cent this would have taken over a minute'
    );
});

test('a line whose round trips wobble is measured oftener than once a minute', () => {
    const clock = new RoomClock(() => 0);
    for (let i = 0; i <= GREEDY_COUNT; i++) clock.add(trip(i * 10, 30, 0));
    assert.equal(clock.nextIntervalMs, CALM_INTERVAL_MS, 'a steady line needs nothing more');
    clock.add(trip(500, 400, 0));
    assert.ok(clock.jitterMs > JITTERY_MS, `jitter was ${clock.jitterMs}`);
    assert.equal(clock.nextIntervalMs, BUSY_INTERVAL_MS, 'the estimate in use would have been a minute old');
});

test('offsets that disagree are jitter even when the round trips agree exactly', () => {
    const clock = new RoomClock(() => 0);
    // Two trips of the same length, one of them all uphill. The round trips agree to the
    // millisecond; the offsets they imply are forty apart, and it is the offset the room's
    // timeline is built on.
    const level = trip(0, 100, 0);
    const uphill = { ...trip(1000, 100, 0), received: 1090, replied: 1091 };
    assert.deepEqual(
        [delayOf(level), delayOf(uphill)],
        [100, 100],
        'the test needs two trips of the same length'
    );
    assert.deepEqual([offsetOf(level), offsetOf(uphill)], [0, 40], 'and two offsets apart');

    clock.add(level);
    clock.add(uphill);
    assert.equal(clock.jitterMs, 20, 'half the spread of the offsets, and not zero');
});
