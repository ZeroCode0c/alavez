/**
 * The player, over a fake mpv.
 *
 * What is worth testing here is the one thing that is genuinely hard: telling the agent's own
 * pause and seek from the person's. Everything else mpv does for itself.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { MpvIpc } from '../src/mpv/ipc.ts';
import { MpvPlayer, type PlayerOptions, type UserAction } from '../src/mpv/player.ts';
import { localFromSeconds, localToSeconds } from '../src/ticks.ts';
import { fakeMpv } from './fake-mpv.ts';

async function withPlayer(
    options: PlayerOptions = {},
    initial: Record<string, unknown> = {},
): Promise<{
    mpv: ReturnType<typeof fakeMpv>;
    player: MpvPlayer;
    actions: UserAction[];
    close(): void;
}> {
    const mpv = fakeMpv(initial);
    const ipc = new MpvIpc(mpv.client, 2000);
    const actions: UserAction[] = [];
    const player = new MpvPlayer(ipc, { echoWindowMs: 1000, ...options });
    await player.init();
    player.onUserAction(action => actions.push(action));
    return {
        mpv,
        player,
        actions,
        close() {
            player.dispose();
            ipc.close();
            mpv.close();
        },
    };
}

const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

test('a pause the agent asked for is not reported as the person pausing', async () => {
    const { mpv, player, actions, close } = await withPlayer({}, { pause: false });
    try {
        await settle();
        await player.pause();
        await settle();
        assert.equal(mpv.get('pause'), true);
        assert.deepEqual(actions, [], 'nobody pressed anything');
    } finally {
        close();
    }
});

test('a pause the person pressed is reported, once', async () => {
    const { mpv, player, actions, close } = await withPlayer({ holdResume: () => false }, { pause: false });
    try {
        await settle();
        mpv.set('pause', true);
        await settle();
        assert.deepEqual(actions, [{ type: 'pause' }]);
        void player;
    } finally {
        close();
    }
});

test('the end of a file is not somebody pausing', async () => {
    const { mpv, actions, close } = await withPlayer({}, { pause: false });
    try {
        await settle();
        // keep-open=yes: mpv reaches the end, reports eof and then pauses itself.
        mpv.set('eof-reached', true);
        mpv.set('pause', true);
        await settle();
        assert.deepEqual(actions, [], 'the file ended; nobody did anything');
    } finally {
        close();
    }
});

test('a resume the person pressed is reported and held until the room says to play', async () => {
    const { mpv, actions, close } = await withPlayer({ holdResume: () => true }, { pause: true });
    try {
        await settle();
        mpv.set('pause', false);
        await settle();
        await settle();
        assert.deepEqual(actions, [{ type: 'resume' }], 'the room is asked');
        assert.equal(mpv.get('pause'), true, 'and the player waits for its answer');
    } finally {
        close();
    }
});

test('a seek the agent asked for is not reported as the person seeking', async () => {
    const { player, actions, close } = await withPlayer(
        { holdResume: () => false },
        { pause: false, duration: 7200 },
    );
    try {
        await settle();
        await player.seek(localFromSeconds(120));
        await settle();
        assert.deepEqual(actions, []);
        assert.equal(Math.round(localToSeconds(player.getPosition())), 120);
    } finally {
        close();
    }
});

test('a seek the person did is reported with where they landed', async () => {
    const { mpv, actions, close } = await withPlayer(
        { holdResume: () => false },
        { pause: false, duration: 7200 },
    );
    try {
        await settle();
        mpv.emit('seek');
        mpv.set('time-pos', 300);
        mpv.emit('playback-restart');
        await settle();
        await settle();
        assert.equal(actions.length, 1);
        assert.equal(actions[0]?.type, 'seek');
        const seek = actions[0] as Extract<UserAction, { type: 'seek' }>;
        assert.equal(Math.round(localToSeconds(seek.position)), 300);
    } finally {
        close();
    }
});

test('nothing the person does is reported while a file is being loaded', async () => {
    const { mpv, player, actions, close } = await withPlayer({}, { duration: 7200 });
    try {
        await settle();
        await player.load('/media/films/one.mkv', localFromSeconds(60));
        assert.equal(mpv.loaded, '/media/films/one.mkv');
        assert.deepEqual(actions, [], 'loading pauses and seeks; none of it is a keypress');
        assert.equal(player.file, '/media/films/one.mkv');
    } finally {
        close();
    }
});

test('a file that mpv cannot open says so, rather than being assumed to work', async () => {
    const { mpv, player, close } = await withPlayer();
    try {
        await settle();
        mpv.failNextLoad('unrecognized file format');
        await assert.rejects(
            () => player.load('/media/films/broken.mkv', localFromSeconds(0)),
            /unrecognized file format/,
        );
        assert.equal(player.file, null, 'nothing is loaded, and nothing pretends to be');
    } finally {
        close();
    }
});

test('the position is extrapolated while playing and held while paused', async () => {
    let clock = 0;
    const { mpv, player, close } = await withPlayer(
        { now: () => clock, holdResume: () => false },
        { pause: false, duration: 7200 },
    );
    try {
        await settle();
        mpv.set('time-pos', 10);
        await settle();
        clock += 500;
        assert.equal(Math.round(localToSeconds(player.getPosition()) * 10) / 10, 10.5);
        mpv.set('pause', true);
        await settle();
        const held = player.getPosition();
        clock += 5000;
        assert.equal(player.getPosition(), held, 'a paused player does not move');
    } finally {
        close();
    }
});

test('the position never runs past the end of the file', async () => {
    let clock = 0;
    const { mpv, player, close } = await withPlayer(
        { now: () => clock, holdResume: () => false },
        { pause: false, duration: 12 },
    );
    try {
        await settle();
        mpv.set('time-pos', 11);
        await settle();
        clock += 60_000;
        assert.equal(Math.round(localToSeconds(player.getPosition())), 12);
    } finally {
        close();
    }
});

test('a seek is not a stall, so obeying the room never makes the room wait for you', async () => {
    // Measured against the real coordinator: `waiting` is what the agent reports upwards as
    // *this member is holding everybody up*, and the room then waits for it and pauses. Obeying
    // a `Play` means seeking. Emitting `waiting` for that seek made a `Play` produce a pause,
    // and the pause produce the next `Play` — a cycle that ran for as long as anybody watched.
    const mpv = fakeMpv({ duration: 7200 });
    const ipc = new MpvIpc(mpv.client, 2000);
    const player = new MpvPlayer(ipc, { holdResume: () => false });
    await player.init();
    const events: string[] = [];
    for (const name of ['waiting', 'seeking', 'seeked', 'playing'] as const) {
        player.on(name, () => events.push(name));
    }
    try {
        await player.load('/media/films/one.mkv', localFromSeconds(0));
        await player.play();
        events.length = 0;

        await player.seek(localFromSeconds(600));
        assert.ok(events.includes('seeking'), 'it said it was on its way');
        assert.ok(events.includes('seeked'), 'and that it had arrived');
        assert.ok(!events.includes('waiting'), `a seek is not a stall: ${events.join(', ')}`);

        // A real stall still reports, because that one does hold everybody up.
        events.length = 0;
        mpv.set('paused-for-cache', true);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(events, ['waiting'], 'mpv running dry is the thing worth saying');

        mpv.set('paused-for-cache', false);
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(events.includes('playing'), 'and recovering from it is worth saying too');
    } finally {
        player.dispose();
        ipc.close();
        mpv.close();
    }
});
