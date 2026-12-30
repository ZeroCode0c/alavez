/**
 * Obeying the room, with a clock that does what it is told.
 *
 * Every test here is about the agent doing what it was asked and nothing more. The ones worth
 * reading twice are the two that assert an absence: a follower that is behind does not pause
 * anybody, and a follower that is the room's reference does not correct itself.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { CORRECTION, Follower, NO_CORRECTION, type FollowHost, type Scheduler } from '../src/follow.ts';
import {
    contentTicks,
    localTicks,
    TICKS_PER_MS,
    type ContentTicks,
    type LocalTicks,
    type SourceMap,
} from '../src/ticks.ts';

interface Harness {
    follower: Follower;
    player: {
        position: LocalTicks;
        playing: boolean;
        buffering: boolean;
        rate: number;
        seeks: LocalTicks[];
        plays: number;
        pauses: number;
    };
    tick(ms: number): void;
    at(ms: number): void;
    readonly corrections: string[];
    readonly drifts: number[];
    readonly landed: Array<{ entry: string; position: ContentTicks }>;
    stopped: boolean;
    map: SourceMap;
    tolerance: number;
    leader: boolean;
}

function harness(): Harness {
    let clock = 1000;
    const scheduled: Array<{ at: number; fn: () => void; id: number }> = [];
    let nextId = 1;
    const scheduler: Scheduler = {
        setTimeout(fn, ms) {
            const id = nextId++;
            scheduled.push({ at: clock + ms, fn, id });
            return id;
        },
        clearTimeout(handle) {
            const at = scheduled.findIndex(s => s.id === handle);
            if (at >= 0) scheduled.splice(at, 1);
        },
    };

    const player = {
        position: localTicks(0),
        playing: false,
        buffering: false,
        rate: 1,
        seeks: [] as LocalTicks[],
        plays: 0,
        pauses: 0,
    };
    const corrections: string[] = [];
    const drifts: number[] = [];
    const landed: Array<{ entry: string; position: ContentTicks }> = [];
    const state = {
        map: { Scale: 1, Offset: contentTicks(0) } as SourceMap,
        tolerance: 0,
        leader: false,
        stopped: false,
    };

    const host: FollowHost = {
        mapFor: () => state.map,
        toleranceMs: () => state.tolerance,
        isLeader: () => state.leader,
        isBuffering: () => false,
        onLanded: (entry, position) => landed.push({ entry, position }),
        onStopped: () => {
            state.stopped = true;
        },
        onBehind: ms => drifts.push(ms),
        onCorrection: what => corrections.push(what),
    };

    const follower = new Follower({
        player: {
            getPosition: () => player.position,
            isPlaying: () => player.playing,
            isBuffering: () => player.buffering,
            play: async () => {
                player.plays++;
                player.playing = true;
            },
            pause: async () => {
                player.pauses++;
                player.playing = false;
            },
            seek: async position => {
                player.seeks.push(position);
                player.position = position;
            },
            setRate: rate => {
                player.rate = rate;
            },
        },
        host,
        // The coordinator's clock runs 5 000 ms ahead of this machine's.
        clock: { toOwn: roomMs => roomMs - 5000, toRoom: localMs => localMs + 5000 },
        now: () => clock,
        scheduler,
    });

    const runDue = (): void => {
        for (;;) {
            const due = scheduled.filter(s => s.at <= clock).sort((a, b) => a.at - b.at)[0];
            if (!due) return;
            scheduled.splice(scheduled.indexOf(due), 1);
            due.fn();
        }
    };

    return {
        follower,
        player,
        corrections,
        drifts,
        landed,
        get stopped() {
            return state.stopped;
        },
        set stopped(v: boolean) {
            state.stopped = v;
        },
        get map() {
            return state.map;
        },
        set map(m: SourceMap) {
            state.map = m;
        },
        get tolerance() {
            return state.tolerance;
        },
        set tolerance(ms: number) {
            state.tolerance = ms;
        },
        get leader() {
            return state.leader;
        },
        set leader(v: boolean) {
            state.leader = v;
        },
        tick(ms) {
            clock += ms;
            runDue();
        },
        at(ms) {
            clock = ms;
            runDue();
        },
    };
}

const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

test('Play starts at the moment the room announced, not when it arrived', async () => {
    const h = harness();
    // The room says: start at 60 s of content, at room time 7 000, which is local time 2 000.
    await h.follower.apply({
        Command: 'Play',
        Entry: 'e1',
        Position: contentTicks(60 * 1000 * TICKS_PER_MS),
        At: 7000,
    });
    await settle();
    assert.equal(h.player.plays, 0, 'not yet: the moment has not come');
    assert.equal(h.player.seeks.length, 1, 'but it gets to the position first');
    h.tick(999);
    assert.equal(h.player.plays, 0);
    h.tick(2);
    assert.equal(h.player.plays, 1, 'and starts exactly then');
});

test('a Play whose moment has already gone by starts and lands where it would be by now', async () => {
    const h = harness();
    // Announced for room time 4 000, which is local 1 000 less than ten seconds ago... it is now.
    await h.follower.apply({
        Command: 'Play',
        Entry: 'e1',
        Position: contentTicks(10 * 1000 * TICKS_PER_MS),
        At: 4000, // local 1 000 is 1 000 ms ago at local clock 2 000
    });
    h.tick(0);
    await settle();
    await settle();
    assert.equal(h.player.plays, 1, 'it starts now');
    const landedAt = h.player.seeks.at(-1) as number;
    // Two seconds of content have gone by since the announced moment (room 4 000 → room 6 000).
    assert.ok(Math.abs(landedAt - 12 * 1000 * TICKS_PER_MS) < 50 * TICKS_PER_MS, `landed at ${landedAt}`);
});

test('Pause holds exactly where the room says, whatever the player thought', async () => {
    const h = harness();
    h.player.position = localTicks(99 * 1000 * TICKS_PER_MS);
    await h.follower.apply({
        Command: 'Pause',
        Entry: 'e1',
        Position: contentTicks(42 * 1000 * TICKS_PER_MS),
    });
    assert.equal(h.player.pauses, 1);
    assert.equal(h.player.seeks.at(-1), 42 * 1000 * TICKS_PER_MS);
});

test('Seek lands and then says so, because the room is waiting to hear it', async () => {
    const h = harness();
    await h.follower.apply({
        Command: 'Seek',
        Entry: 'e1',
        Position: contentTicks(30 * 1000 * TICKS_PER_MS),
        At: 6000,
    });
    h.tick(1000);
    await settle();
    await settle();
    assert.deepEqual(h.landed, [{ entry: 'e1', position: 30 * 1000 * TICKS_PER_MS }]);
});

test('Sync replaces the reference and reschedules nothing', async () => {
    const h = harness();
    await h.follower.apply({
        Command: 'Play',
        Entry: 'e1',
        Position: contentTicks(0),
        At: 6000,
    });
    h.tick(1000);
    await settle();
    const playsBefore = h.player.plays;
    const seeksBefore = h.player.seeks.length;

    await h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks(10 * 1000 * TICKS_PER_MS),
        At: h.follower.referencePosition() === null ? 7000 : 7000,
    });
    assert.equal(h.player.plays, playsBefore, 'nothing was started again');
    assert.equal(h.player.seeks.length, seeksBefore, 'and nothing lurched');
});

test('Stop pauses, forgets the entry and says the player is free', async () => {
    const h = harness();
    await h.follower.apply({ Command: 'Play', Entry: 'e1', Position: contentTicks(0), At: 5500 });
    h.tick(1000);
    await settle();
    await h.follower.apply({ Command: 'Stop' });
    assert.equal(h.follower.entry, null);
    assert.ok(h.stopped);
    assert.equal(h.follower.behindMs, null);
});

test('a position handed to the player goes through the map and nothing else', async () => {
    const h = harness();
    // A copy that runs 4 % fast and starts 3.25 s late on the content timeline.
    h.map = { Scale: 25 / 23.976, Offset: contentTicks(-3250 * TICKS_PER_MS) };
    await h.follower.apply({
        Command: 'Pause',
        Entry: 'e1',
        Position: contentTicks(100 * 1000 * TICKS_PER_MS),
    });
    const expected = Math.round((100 * 1000 * TICKS_PER_MS - -3250 * TICKS_PER_MS) / (25 / 23.976));
    assert.equal(h.player.seeks.at(-1), expected);
    assert.ok((h.player.seeks.at(-1) as number) < 100 * 1000 * TICKS_PER_MS, 'a fast copy is earlier');
});

test('a player asked to catch up never goes backwards past zero', async () => {
    const h = harness();
    h.map = { Scale: 1, Offset: contentTicks(60 * 1000 * TICKS_PER_MS) };
    await h.follower.apply({ Command: 'Pause', Entry: 'e1', Position: contentTicks(0) });
    assert.equal(h.player.seeks.at(-1), 0, 'the start of the file, not before it');
});

test('being behind is measured and reported, and nobody is held up for it', () => {
    const h = harness();
    void h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks(10 * 1000 * TICKS_PER_MS),
        At: 6000, // room time; local 1 000
    });
    h.player.playing = true;
    // A second of local time later, the reference has moved on a second; the player has not.
    h.player.position = localTicks(10 * 1000 * TICKS_PER_MS);
    h.tick(1000);
    h.follower.tick();
    assert.equal(h.drifts.length, 1);
    assert.ok(h.drifts[0] !== undefined && h.drifts[0] > 900, `drift was ${h.drifts[0]}`);
    assert.equal(h.player.pauses, 0, 'nobody was paused for it');
});

test('a small gap is closed by nudging the speed, and the nudge ends on its own', () => {
    const h = harness();
    void h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks(10_000 * TICKS_PER_MS),
        At: 6000,
    });
    h.player.playing = true;
    h.tick(2000); // let the correction window open
    // 200 ms behind: within speed range.
    h.player.position = localTicks((12_000 - 200) * TICKS_PER_MS);
    h.follower.tick();
    assert.ok(h.corrections.some(c => c.startsWith('speed')), h.corrections.join(','));
    assert.ok(h.player.rate > 1, `rate was ${h.player.rate}`);
    h.tick(CORRECTION.speedDurationMs + 10);
    assert.equal(h.player.rate, 1, 'and it goes back to the pace the map asks for');
    assert.ok(h.corrections.includes(NO_CORRECTION));
});

test('a gap too big for speed is closed by seeking, at the tolerance the room set', () => {
    const h = harness();
    h.tolerance = 2500; // the room says this member may drift two and a half seconds
    void h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks(10_000 * TICKS_PER_MS),
        At: 6000,
    });
    h.player.playing = true;
    h.tick(2000);
    // Four seconds behind: past the speed range, and past the room's tolerance.
    h.player.position = localTicks((12_000 - 4000) * TICKS_PER_MS);
    const before = h.player.seeks.length;
    h.follower.tick();
    assert.ok(h.corrections.includes('seek'), h.corrections.join(','));
    assert.equal(h.player.seeks.length, before + 1);
});

test('a gap inside the room’s tolerance is left alone', () => {
    const h = harness();
    h.tolerance = 8000; // a generous room
    void h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks(10_000 * TICKS_PER_MS),
        At: 6000,
    });
    h.player.playing = true;
    h.tick(2000);
    h.player.position = localTicks((12_000 - 5000) * TICKS_PER_MS);
    const before = h.player.seeks.length;
    h.follower.tick();
    assert.equal(h.player.seeks.length, before, 'no seek');
    assert.equal(h.player.rate, 1, 'and no nudge: five seconds is past the speed range');
});

test('the member whose clock the room follows does not correct itself', () => {
    const h = harness();
    h.leader = true;
    void h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks(10_000 * TICKS_PER_MS),
        At: 6000,
    });
    h.player.playing = true;
    h.player.position = localTicks(0); // nowhere near, and it does not matter
    h.tick(3000);
    h.follower.tick();
    assert.deepEqual(h.drifts, [0], 'it is the reference; there is nothing to be behind');
    assert.equal(h.player.seeks.length, 0);
    assert.equal(h.player.rate, 1);
});

test('a buffering player is not corrected, because the gap is not its position', () => {
    const h = harness();
    void h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks(10_000 * TICKS_PER_MS),
        At: 6000,
    });
    h.player.playing = true;
    h.player.buffering = true;
    h.tick(3000);
    h.follower.tick();
    assert.deepEqual(h.drifts, [], 'nothing was even measured');
    assert.equal(h.player.seeks.length, 0);
});

test('the base rate follows the map, so content time advances at 1x', async () => {
    const h = harness();
    h.map = { Scale: 25 / 23.976, Offset: contentTicks(0) };
    await h.follower.apply({ Command: 'Play', Entry: 'e1', Position: contentTicks(0), At: 5500 });
    h.tick(1000);
    await settle();
    h.follower.mappingChanged('e1');
    assert.ok(Math.abs(h.player.rate - 23.976 / 25) < 1e-9, `rate was ${h.player.rate}`);
});

test('a reference position is extrapolated on the room’s clock, not on this one', async () => {
    const h = harness();
    await h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks(10_000 * TICKS_PER_MS),
        At: 6000, // room time, which is local 1 000: a second ago
    });
    // Local clock is 1 000; room clock is 6 000. Zero elapsed, so the reference is where it was.
    assert.equal(h.follower.referencePosition(), 10_000 * TICKS_PER_MS);
    h.tick(2500);
    assert.equal(h.follower.referencePosition(), 12_500 * TICKS_PER_MS);
});

