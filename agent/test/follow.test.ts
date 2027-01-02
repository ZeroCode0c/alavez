/**
 * Obeying the room, with a clock that does what it is told.
 *
 * Every test here is about the agent doing what it was asked and nothing more. The ones worth
 * reading twice are the two that assert an absence: a follower that is behind does not pause
 * anybody, and a follower that is the room's reference does not correct itself.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
    bendFor,
    CORRECTION,
    Follower,
    NO_CORRECTION,
    seekableFrom,
    slopeOf,
    type FollowHost,
    type Scheduler,
} from '../src/follow.ts';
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
    plays(ms: number, drift?: number): void;
    at(ms: number): void;
    readonly corrections: string[];
    readonly drifts: number[];
    /** Every step a `Sync` made in the reference, in milliseconds. */
    readonly steps: number[];
    /** Every time the player was moved, and by what. */
    readonly moves: Array<{ fromMs: number; toMs: number; why: string }>;
    readonly landed: Array<{ entry: string; position: ContentTicks }>;
    stopped: boolean;
    map: SourceMap;
    tolerance: number;
    leader: boolean;
    /** Fluency over obedience. */
    smooth: boolean;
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
    const steps: number[] = [];
    const moves: Array<{ fromMs: number; toMs: number; why: string }> = [];
    const landed: Array<{ entry: string; position: ContentTicks }> = [];
    const state = {
        map: { Scale: 1, Offset: contentTicks(0) } as SourceMap,
        tolerance: 0,
        leader: false,
        stopped: false,
        smooth: false,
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
        onResync: stepMs => steps.push(stepMs),
        onMoved: (fromMs, toMs, why) => moves.push({ fromMs, toMs, why }),
        smooth: () => state.smooth,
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
        steps,
        moves,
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
        get smooth() {
            return state.smooth;
        },
        set smooth(v: boolean) {
            state.smooth = v;
        },
        tick(ms) {
            clock += ms;
            runDue();
        },
        /**
         * Runs `ms` of the room's time with the player really playing.
         *
         * `drift` is what this machine's clock does: `-0.001` is a player whose second is a
         * millisecond short, which is an ordinary crystal and is the whole subject of the trim.
         * Positions are reported at the rate mpv reports them, because that is what decides how
         * many measurements the follower gets.
         */
        plays(ms, drift = 0) {
            const step = 250;
            for (let done = 0; done < ms; done += step) {
                const chunk = Math.min(step, ms - done);
                clock += chunk;
                const advanced = chunk * player.rate * (1 + drift);
                player.position = localTicks(player.position + advanced * TICKS_PER_MS);
                runDue();
                follower.tick();
            }
        },
        at(ms) {
            clock = ms;
            runDue();
        },
    };
}

const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

/**
 * Measures the gap as many times as the follower insists on before it will act.
 *
 * The clock is not moved between them: the gap is whatever the test set up, measured again,
 * which is exactly the agreement the follower is asking for.
 */
const measure = (h: Harness): void => {
    for (let i = 0; i < CORRECTION.agreeing; i++) h.follower.tick();
};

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
    assert.equal(h.drifts.length, 1, 'measured on every tick, whatever is done about it');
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
    // 200 ms behind: small enough for the rate to absorb.
    h.player.position = localTicks((12_000 - 200) * TICKS_PER_MS);
    measure(h);
    assert.ok(h.corrections.some(c => c.startsWith('speed')), h.corrections.join(','));
    // Small enough that the gentlest bend there is closes it well inside the nudge's span.
    assert.ok(
        Math.abs(h.player.rate - (1 + CORRECTION.gentleNudge)) < 1e-9,
        `the rate was bent harder than such a small gap asks for: ${h.player.rate}`
    );
    // As long as it takes at that rate, and not a fixed second: 200 ms of gap at five per cent.
    const duration = 200 / CORRECTION.gentleNudge;
    h.tick(duration - 10);
    assert.ok(h.player.rate > 1, 'it is still catching up');
    h.tick(20);
    assert.equal(h.player.rate, 1, 'and it goes back to the pace the map asks for');
    assert.ok(h.corrections.some(c => c.startsWith(NO_CORRECTION)), h.corrections.join(','));
});

test('the further out the player is, the firmer the correction, up to a seek', () => {
    // One division and two bounds: read the shape off the function the follower uses.
    assert.equal(bendFor(50), CORRECTION.gentleNudge, 'a tiny gap gets the gentlest bend there is');
    assert.equal(bendFor(1000), 0.1, 'halfway across the span, halfway firm');
    assert.equal(bendFor(-1000), -0.1, 'and the other way round for being ahead');
    assert.equal(bendFor(9999), CORRECTION.firmNudge, 'and never firmer than a person would hear');
    // Which is exactly where seeking takes over, so the cap is never reached in anger.
    assert.equal(seekableFrom(), CORRECTION.firmNudge * CORRECTION.nudgeMs);
    for (const gap of [200, 600, 1400, seekableFrom() - 1]) {
        const took = Math.abs(gap / bendFor(gap));
        assert.ok(took <= CORRECTION.nudgeMs + 1e-9, `${gap} ms of gap would take ${took} ms`);
    }
});

test('nothing is done about a gap that has only been measured once', () => {
    const h = harness();
    void h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks(10_000 * TICKS_PER_MS),
        At: 6000,
    });
    h.player.playing = true;
    h.tick(2000);
    // One wild reading, of the kind a stalled frame or a freshly re-measured clock produces.
    h.player.position = localTicks((12_000 - 900) * TICKS_PER_MS);
    h.follower.tick();
    assert.equal(h.player.rate, 1, 'the rate was bent on the strength of one measurement');
    assert.equal(h.player.seeks.length, 0, 'and a film was seeked for one measurement');
    // Back where it belongs on the next two, and the median never believed the outlier.
    h.player.position = localTicks(12_000 * TICKS_PER_MS);
    h.follower.tick();
    h.follower.tick();
    assert.equal(h.player.rate, 1);
    assert.equal(h.player.seeks.length, 0);
    assert.deepEqual(h.corrections, [], 'nothing was even considered');
});

test('a gap the room has allowed is left alone, however jittery the measurement', () => {
    const h = harness();
    // What a member on a phone's hotspot is given: half a second of room.
    h.tolerance = 500;
    void h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks(10_000 * TICKS_PER_MS),
        At: 6000,
    });
    h.player.playing = true;
    h.tick(2000);
    // 200 ms behind: over the old hard floor of 60, well inside what this room allows.
    h.player.position = localTicks((12_000 - 200) * TICKS_PER_MS);
    measure(h);
    assert.deepEqual(h.corrections, [], 'the room said this much was fine and it was corrected anyway');
    assert.equal(h.player.rate, 1);
});

test('one correction at a time, and a quiet moment after it ends', () => {
    const h = harness();
    void h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks(10_000 * TICKS_PER_MS),
        At: 6000,
    });
    h.player.playing = true;
    h.tick(2000);
    // A second behind: six and a half seconds of nudging at fifteen per cent.
    h.player.position = localTicks((12_000 - 1000) * TICKS_PER_MS);
    measure(h);
    const started = h.corrections.length;
    assert.equal(started, 1, h.corrections.join(','));

    // A Sync lands in the middle of it, saying what the reference was already saying. It used
    // to turn correction back on under the nudge, and a second nudge would then start with the
    // first one's timer still due to put the rate back under it.
    h.tick(500);
    h.player.position = localTicks((12_500 - 1000) * TICKS_PER_MS); // still a second behind
    void h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks(12_500 * TICKS_PER_MS),
        At: 8500, // room time for local 3 500
    });
    measure(h);
    assert.equal(h.corrections.length, started, 'a second correction started under the first');
    assert.ok(h.player.rate > 1, 'and the rate was put back in the middle of the nudge');
});

test('a nudge is called off when the gap turns into one no nudge could close', () => {
    const h = harness();
    void h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks(10_000 * TICKS_PER_MS),
        At: 6000,
    });
    h.player.playing = true;
    h.tick(2000);
    h.player.position = localTicks((12_000 - 1000) * TICKS_PER_MS);
    measure(h);
    assert.ok(h.player.rate > 1, 'a nudge is running');

    // And now the room says the film is five seconds further on than the nudge was betting.
    void h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks(17_000 * TICKS_PER_MS),
        At: 7000,
    });
    measure(h);
    assert.equal(h.player.rate, 1, 'the rate was left bent while the room waited');
    assert.equal(h.player.seeks.length, 1, 'and the jump was waited out instead of acted on');
});

test('a gap past what the rate can absorb is closed by seeking', () => {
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
    // Four seconds behind: past the room's tolerance, and past anything a nudge can reach.
    assert.ok(4000 > seekableFrom(), 'the test needs a gap no nudge could close');
    h.player.position = localTicks((12_000 - 4000) * TICKS_PER_MS);
    const before = h.player.seeks.length;
    measure(h);
    assert.ok(h.corrections.includes('seek'), h.corrections.join(','));
    assert.equal(h.player.seeks.length, before + 1);
    assert.equal(h.player.rate, 1, 'and the rate was left out of it');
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
    measure(h);
    assert.equal(h.player.seeks.length, before, 'no seek');
    assert.equal(h.player.rate, 1, 'and no nudge: the room said eight seconds was fine');
});

/** A room that is playing, with this member following and its player where the room says. */
function following(tolerance = 150): Harness {
    const h = harness();
    h.tolerance = tolerance;
    void h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks(0),
        At: 6000, // room time, which is local 1 000: now
    });
    h.player.playing = true;
    h.player.position = localTicks(0);
    return h;
}

test('a slope is read off a trail, and a flat one says nothing', () => {
    assert.equal(slopeOf([]), 0);
    assert.equal(slopeOf([{ at: 0, gapMs: 5 }]), 0, 'one point is not a line');
    assert.equal(slopeOf([{ at: 0, gapMs: 0 }, { at: 1000, gapMs: 1 }]), 0.001);
    assert.equal(
        slopeOf([
            { at: 0, gapMs: 100 },
            { at: 1000, gapMs: 100 },
            { at: 2000, gapMs: 100 },
        ]),
        0,
        'a gap that is merely constant is not drift'
    );
});

test('a clock that runs slow is measured and taken out of the rate, and then nothing happens', () => {
    const h = following();
    // A player whose second is a millisecond short: sixty milliseconds of gap a minute, which
    // is an ordinary crystal and exactly what no amount of filtering can fix.
    const drift = -0.001;

    // Before the trim, this is a tug every couple of minutes, for ever.
    h.plays(CORRECTION.trimWindowMs + 2 * CORRECTION.trimSampleMs, drift);
    assert.ok(h.corrections.length > 0, 'the gap should have walked out to the tolerance');
    assert.ok(Math.abs(h.follower.trimFraction) > 0, 'and the slope should have been read off it');
    assert.ok(
        Math.abs(h.follower.trimFraction - 0.001) < 2e-4,
        `the trim came out at ${h.follower.trimFraction}, and the clock is 0.001 out`
    );

    // And now the gap stops growing, so there is nothing left to correct.
    const quiet = h.corrections.length;
    h.plays(15 * 60_000, drift);
    assert.equal(
        h.corrections.length,
        quiet,
        `a quarter of an hour of playing asked for ${h.corrections.length - quiet} corrections`
    );
    const behind = h.drifts[h.drifts.length - 1] ?? 0;
    assert.ok(Math.abs(behind) < CORRECTION.floorMs, `and it sat ${Math.round(behind)} ms out`);
});

test('a clock that runs fast is trimmed the other way', () => {
    const h = following();
    h.plays(CORRECTION.trimWindowMs + 2 * CORRECTION.trimSampleMs, 0.001);
    assert.ok(
        Math.abs(h.follower.trimFraction + 0.001) < 2e-4,
        `the trim came out at ${h.follower.trimFraction}`
    );
});

test('a clock that is merely steady is left alone', () => {
    const h = following();
    h.plays(2 * CORRECTION.trimWindowMs, 0);
    assert.equal(h.follower.trimFraction, 0, 'a rate trimmed by noise is worse than one left alone');
    assert.deepEqual(h.corrections, [], 'and a steady room needs no corrections at all');
});

test('a drift too small to measure is not believed', () => {
    const h = following();
    // Two milliseconds a minute: under what three minutes of measurement can tell from zero.
    h.plays(2 * CORRECTION.trimWindowMs, -2 / 60_000);
    assert.equal(h.follower.trimFraction, 0, `the trim went to ${h.follower.trimFraction}`);
});

test('the trim is never more than the bound, whatever the slope says', () => {
    const h = following();
    // A machine whose clock is one per cent out is not drifting, it is broken, and the position
    // loop is the thing that should answer it.
    h.plays(4 * CORRECTION.trimWindowMs, -0.01);
    assert.ok(
        Math.abs(h.follower.trimFraction) <= CORRECTION.maxTrim + 1e-12,
        `the trim went to ${h.follower.trimFraction}`
    );
});

test('a copy measured again is a trim learned again', () => {
    const h = following();
    h.plays(CORRECTION.trimWindowMs + 2 * CORRECTION.trimSampleMs, -0.001);
    assert.ok(Math.abs(h.follower.trimFraction) > 0, 'something was learned');

    // The coordinator has correlated the audio again and says the copy runs at another rate.
    // Part of what the trim had learned was a correction to the scale that just moved.
    h.map = { Scale: 25 / 23.976, Offset: contentTicks(0) };
    h.follower.mappingChanged('e1');
    assert.equal(h.follower.trimFraction, 0, 'it was carried over onto a number that had changed');
    assert.ok(
        Math.abs(h.player.rate - 23.976 / 25) < 1e-9,
        `and the rate is the map's own: ${h.player.rate}`
    );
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

test('a nudge does not outlive being handed the room’s clock', () => {
    const h = harness();
    void h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks(10_000 * TICKS_PER_MS),
        At: 6000,
    });
    h.player.playing = true;
    h.tick(2000);
    h.player.position = localTicks((12_000 - 500) * TICKS_PER_MS);
    measure(h);
    assert.ok(h.player.rate > 1, 'a nudge is running');

    // The election moves: from here on everybody else follows this player, and a player still
    // running fifteen per cent fast would take the whole room with it.
    h.leader = true;
    h.follower.tick();
    assert.equal(h.player.rate, 1, 'the room was dragged along by a correction it had inherited');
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


/**
 * The tug this exists to stop.
 *
 * Taken from a real log: a room on a bad line re-anchors its own clock every few seconds, by a
 * few hundred milliseconds each time, because the coordinator's re-anchor threshold is the size
 * of the link's own measurement error. The player was tracking the reference perfectly -- the
 * gap reads the same value to the millisecond for seconds at a time -- and then the step lands
 * in the middle of the median window, which reads neither the old gap nor the new one but the
 * step itself, once, as a gap the size of the step. That phantom crossed the tolerance, a nudge
 * started, the window filled with fresh readings, the gap was back to what it always was, and
 * the bend came off again. The rate went 1.00 -> 0.95 -> 1.00 inside a second, three times in
 * three minutes, while the gap it was supposedly correcting never moved.
 *
 * What a person sees is not drift and not a correction: it is a correction decided from
 * arithmetic about a reference that had already moved.
 */
test('a step in the room’s clock is not a gap, and is not corrected as one', () => {
    const h = harness();
    h.tolerance = 370; // what a link with 180 ms of round trip and 87 ms of jitter is allowed
    void h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks(10_000 * TICKS_PER_MS),
        At: 6000,
    });
    h.player.playing = true;
    h.tick(2000);

    // Sitting 300 ms ahead of the room, steadily: inside what the room allows, so nothing is
    // done about it however long it goes on.
    h.player.position = localTicks((12_000 + 300) * TICKS_PER_MS);
    for (let i = 0; i < 12; i++) h.follower.tick();
    assert.deepEqual(h.corrections, [], 'a gap the room allows is not corrected');

    // And now the room steps its clock 350 ms the other way, as it does on every re-anchor.
    // Measured against the old reference the player is suddenly 650 ms out -- past the
    // tolerance -- but nothing about the player changed, and the next step takes it back.
    void h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks((12_000 - 350) * TICKS_PER_MS),
        At: 8000,
    });
    assert.deepEqual(h.steps.map(Math.round), [-350], 'the step is measured and said out loud');

    for (let i = 0; i < 4; i++) h.follower.tick();
    assert.deepEqual(h.corrections, [], 'the step was not mistaken for a gap');
    assert.equal(h.player.rate, 1, 'and the rate was never touched');
});

/**
 * Fluency over obedience, which is a choice only the person in front of the screen can make.
 *
 * A room cannot know that this machine stutters when the rate is touched, or that tonight
 * nobody minds being a third of a second off. What it *can* do, on a bad line, is work out a
 * position that disagrees with this player's by more than it allows, and then the agent moves
 * the picture -- and a picture that jumps is worse than a picture that is late, for the whole
 * class of watching where nobody is comparing two screens side by side.
 *
 * With `--smooth` the gap is still measured and still reported to the room, so everybody else
 * can see how far out this member is. Nothing is done about it.
 */
test('--smooth measures the gap, reports it, and never touches the player', () => {
    const h = harness();
    h.smooth = true;
    h.tolerance = 200;
    void h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks(10_000 * TICKS_PER_MS),
        At: 6000,
    });
    h.player.playing = true;
    h.tick(2000);

    // Two and a half seconds out: past the tolerance, past what a nudge could absorb, and in
    // the ordinary way of things a seek -- the loudest thing the agent can do to a picture.
    h.player.position = localTicks((12_000 - 2_500) * TICKS_PER_MS);
    measure(h);

    assert.deepEqual(h.corrections, [], 'nothing was corrected');
    assert.deepEqual(h.moves, [], 'and the player was never moved');
    assert.equal(h.player.rate, 1, 'nor its rate touched');
    assert.equal(h.player.seeks.length, 0);
    assert.ok(h.drifts.length > 0, 'but the gap is measured');
    assert.ok(
        (h.follower.behindMs ?? 0) > 2_000,
        'and reported, so the room can show how far out this member is',
    );
});

test('--smooth still obeys what the room says, including a seek', async () => {
    // The distinction the flag rests on: the room *saying* seek is somebody pressing a button,
    // and a playlist where that is ignored is broken. What is given up is only the agent's own
    // arithmetic about where this player ought to be.
    const h = harness();
    h.smooth = true;
    await h.follower.apply({
        Command: 'Seek',
        Entry: 'e1',
        Position: contentTicks(500_000 * TICKS_PER_MS),
        At: 6000,
    });
    h.tick(1000);
    await settle();
    await settle();
    assert.equal(h.player.seeks.length, 1, 'the room said seek, so it seeked');
    assert.deepEqual(
        h.moves.map(m => m.why),
        ['the room said Seek'],
        'and said who had moved the picture',
    );
});

test('every move of the picture says where from, where to and who asked', () => {
    const h = harness();
    h.tolerance = 200;
    void h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks(10_000 * TICKS_PER_MS),
        At: 6000,
    });
    h.player.playing = true;
    h.tick(2000);
    h.player.position = localTicks((12_000 - 2_500) * TICKS_PER_MS);
    measure(h);

    const move = h.moves.at(-1);
    assert.ok(move, 'a seek this big is a move and must be announced');
    assert.equal(move.why, 'the gap was too big for the rate to absorb');
    assert.ok(move.toMs > move.fromMs, 'forwards, because this player was behind');
    assert.ok(Math.abs(move.toMs - move.fromMs - 2_500) < 50, `${move.fromMs} -> ${move.toMs}`);
});

test('smoothness is the room’s word, so it can be turned on mid-film from the page', () => {
    // The switch lives in the room and the agent reads it off its own member row. That is the
    // whole point of it being there: somebody whose picture is jumping is watching a film right
    // now, with mpv already running, and what they want is to click something -- not to stop the
    // film, find a terminal and start the agent again with a flag.
    const h = harness();
    h.tolerance = 200;
    void h.follower.apply({
        Command: 'Sync',
        Entry: 'e1',
        Position: contentTicks(10_000 * TICKS_PER_MS),
        At: 6000,
    });
    h.player.playing = true;
    h.tick(2000);
    h.player.position = localTicks((12_000 - 2_500) * TICKS_PER_MS);

    // Being corrected, as a room ordinarily does.
    measure(h);
    assert.equal(h.moves.length, 1, 'a gap this big is a seek while corrections are on');

    // Turned on from the page, between one frame and the next.
    h.smooth = true;
    h.player.position = localTicks((12_000 - 2_500) * TICKS_PER_MS);
    h.tick(CORRECTION.settleMs + 100);
    measure(h);
    assert.equal(h.moves.length, 1, 'and nothing has moved since');
    assert.equal(h.player.rate, 1);
});

/*
 * The five-second snapshot.
 *
 * The coordinator sends the whole room to everybody every five seconds, and the agent reads
 * the playback in it as the command that would have produced it, so that an agent joining
 * mid-film catches up. These four say what that must *not* do to an agent already watching.
 */

test('a Play that only repeats the anchor being followed moves nothing', async () => {
    const h = harness();
    const play = {
        Command: 'Play',
        Entry: 'e1',
        Position: contentTicks(0),
        At: 6000,
    } as const;
    await h.follower.apply(play);
    h.tick(1000);
    await settle();
    // A third of a second out and well inside the tolerance: exactly what the room is being
    // asked to put up with, and exactly what the repeated command used to throw away.
    h.tolerance = 2000;
    h.player.position = localTicks(h.player.position + 330 * TICKS_PER_MS);
    h.plays(2000);
    const movedBefore = h.moves.length;
    const seeksBefore = h.player.seeks.length;

    await h.follower.apply(play);
    h.tick(0);
    await settle();
    await settle();

    assert.equal(h.player.seeks.length, seeksBefore, 'the picture was not moved');
    assert.equal(h.moves.length, movedBefore, 'and nothing was announced, because nothing happened');
});

test('a Play that repeats the anchor still starts a player that had stopped', async () => {
    const h = harness();
    const play = {
        Command: 'Play',
        Entry: 'e1',
        Position: contentTicks(0),
        At: 6000,
    } as const;
    await h.follower.apply(play);
    h.tick(1000);
    await settle();
    assert.equal(h.player.playing, true);
    // Stopped by something that was not the room: a keypress at the player, a start that was
    // lost. The repeated command is what used to put it back, and it still does.
    h.player.playing = false;
    const seeksBefore = h.player.seeks.length;

    await h.follower.apply(play);
    await settle();

    assert.equal(h.player.playing, true, 'it is playing again');
    assert.equal(h.player.seeks.length, seeksBefore, 'without the picture being moved to do it');
});

test('a Play with an anchor that differs is obeyed, because a frame can go missing', async () => {
    const h = harness();
    await h.follower.apply({
        Command: 'Play',
        Entry: 'e1',
        Position: contentTicks(0),
        At: 6000,
    });
    h.tick(1000);
    await settle();
    const seeksBefore = h.player.seeks.length;

    // The room seeked an hour in and the `Seek` never arrived. The next snapshot says so.
    await h.follower.apply({
        Command: 'Play',
        Entry: 'e1',
        Position: contentTicks(3600 * 1000 * TICKS_PER_MS),
        At: 7000,
    });
    h.tick(0);
    await settle();
    await settle();

    assert.ok(h.player.seeks.length > seeksBefore, 'the picture went where the room is');
    assert.ok(
        (h.player.seeks.at(-1) as number) > 3500 * 1000 * TICKS_PER_MS,
        `landed at ${h.player.seeks.at(-1)}`,
    );
});

test('a Pause that only repeats where the room is paused moves nothing', async () => {
    const h = harness();
    const pause = {
        Command: 'Pause',
        Entry: 'e1',
        Position: contentTicks(30 * 1000 * TICKS_PER_MS),
    } as const;
    await h.follower.apply(pause);
    h.tick(0);
    await settle();
    await settle();
    const seeksBefore = h.player.seeks.length;
    const pausesBefore = h.player.pauses;

    await h.follower.apply(pause);
    h.tick(0);
    await settle();
    await settle();

    assert.equal(h.player.seeks.length, seeksBefore, 'a paused picture is not re-seeked every five seconds');
    assert.equal(h.player.pauses, pausesBefore, 'nor paused again');
});
