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
    CALM_INTERVAL_MS,
    delayOf,
    GREEDY_COUNT,
    GREEDY_INTERVAL_MS,
    offsetOf,
    RoomClock,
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
