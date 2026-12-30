/**
 * The whole thing, once: real mpv, real ffmpeg, a real socket, two members.
 *
 * Everything else in this directory tests one piece. This plays a film. Two people join a room
 * with two different rips of the same twenty seconds, one of them brings it, the other
 * supplies their own copy, the room says play, and both players are asked to be at the same
 * moment of the same content — one of them through a mapping that is not the identity.
 *
 * It is slow and it is worth it: it is the only test here that would have caught a wire that
 * is perfect and a watch party that does not happen.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Agent } from '../src/agent.ts';
import { Connection } from '../src/connection.ts';
import { silentLogger } from '../src/log.ts';
import { MpvPlayer } from '../src/mpv/player.ts';
import { spawnMpv, type MpvProcess } from '../src/mpv/spawn.ts';
import { startStub, type Stub } from '../src/stub/coordinator.ts';
import { contentTicks, localToSeconds, TICKS_PER_MS } from '../src/ticks.ts';

const run = promisify(execFile);

async function have(bin: string, flag: string): Promise<boolean> {
    try {
        await run(bin, [flag]);
        return true;
    } catch {
        return false;
    }
}

const skip =
    (await have('mpv', '--version')) && (await have('ffmpeg', '-version'))
        ? false
        : 'mpv or ffmpeg is not installed';

const QUIET = ['--vo=null', '--ao=null', '--force-window=no', '--really-quiet'];

async function makeClip(file: string, seconds: number, frequency: number): Promise<string> {
    await run('ffmpeg', [
        '-nostdin', '-hide_banner', '-v', 'error', '-y',
        '-f', 'lavfi', '-i', `testsrc=size=160x90:rate=10:duration=${seconds}`,
        '-f', 'lavfi', '-i', `sine=frequency=${frequency}:duration=${seconds}`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-shortest',
        file,
    ]);
    return file;
}

function waitFor(predicate: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
    return new Promise((resolve, reject) => {
        const started = Date.now();
        const check = (): void => {
            if (predicate()) return resolve();
            if (Date.now() - started > timeoutMs) return reject(new Error(`timed out waiting for ${what}`));
            setTimeout(check, 25);
        };
        check();
    });
}

interface Member {
    agent: Agent;
    player: MpvPlayer;
    mpv: MpvProcess;
    connection: Connection;
    stop(): Promise<void>;
}

async function joinWithMpv(stub: Stub, name: string): Promise<Member> {
    const mpv = await spawnMpv({ args: QUIET });
    const connection = new Connection({ url: stub.socketUrl, logger: silentLogger });
    let agent: Agent | null = null;
    const player = new MpvPlayer(mpv.ipc, {
        holdResume: () => agent?.wantsPlaying !== true,
        holdActions: () => agent?.member == null,
        loadTimeoutMs: 20_000,
    });
    await player.init();
    const live = new Agent({
        connection,
        player,
        token: stub.token,
        name,
        knownMember: null,
        baseUrl: stub.baseUrl,
        logger: silentLogger,
        notify: () => {},
    });
    agent = live;
    connection.on('open', () => live.hello());
    connection.on('frame', frame => live.handle(frame));
    connection.open();
    await waitFor(() => live.member !== null, `${name} to join`);
    return {
        agent: live,
        player,
        mpv,
        connection,
        async stop() {
            live.stop();
            connection.stop();
            player.dispose();
            await mpv.quit();
        },
    };
}

test('two people with two different rips watch the same twenty seconds', { skip }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'alavez-party-'));
    // The room measures where the second copy sits; here the stub stands in for that
    // measurement and hands back a mapping, which is the only thing the agents are told.
    const offset = contentTicks(-1500 * TICKS_PER_MS);
    const stub = await startStub({ leadMs: 300, align: () => ({ Scale: 1, Offset: offset }) });
    let first: Member | null = null;
    let second: Member | null = null;
    try {
        first = await joinWithMpv(stub, 'first');
        second = await joinWithMpv(stub, 'second');

        const mine = await makeClip(path.join(dir, 'The Film 1080p.mkv'), 20, 440);
        const theirs = await makeClip(path.join(dir, 'The.Film.720p.mp4'), 20, 445);

        // Anybody may add a video, and adding is picking a file.
        await first.agent.bring([mine]);
        await waitFor(() => (second?.agent.room?.Entries.length ?? 0) === 1, 'the playlist');
        const entry = second.agent.room?.Entries[0] as string;

        // The entry's timeline is the first member's copy, so the first member — and nobody
        // else — uploads its feature track, and only then is the entry alignable.
        await waitFor(() => first?.agent.room?.Details[0]?.Alignable === true, 'the feature track');

        // The second member brings their own, different rip. The hashes differ, so the room
        // asks for audio and answers with a mapping.
        await second.agent.give(entry, theirs);
        await waitFor(
            () => (second?.agent.mapFor(entry).Offset ?? 0) === offset,
            'the room to say where the second copy sits',
        );

        // Anybody may press play, whether or not everybody can play it.
        stub.play(entry, contentTicks(5000 * TICKS_PER_MS));

        await waitFor(() => first?.player.file === mine, 'the first player to load its own copy');
        await waitFor(() => second?.player.file === theirs, 'the second player to load its own copy');
        await waitFor(() => first?.player.isPlaying() === true, 'the first player to start');
        await waitFor(() => second?.player.isPlaying() === true, 'the second player to start');

        // Both are at content 5 s, which is 5 s on the first copy and 6.5 s on the second,
        // because that is what the mapping says and the mapping is the only bridge.
        const here = localToSeconds(first.player.getPosition());
        const there = localToSeconds(second.player.getPosition());
        assert.ok(Math.abs(here - 5) < 1.5, `the first copy is at ${here} s`);
        assert.ok(Math.abs(there - 6.5) < 1.5, `the second copy is at ${there} s`);
        assert.ok(there - here > 0.8, 'the shifted copy is genuinely further in, not merely late');

        // One of them keeps the time, and says where it is.
        await waitFor(() => stub.snapshot().Leader !== null, 'an election');
        const leader = stub.snapshot().Leader?.Member;
        await waitFor(
            () => stub.received.some(r => r.frame.Type === 'Heartbeat' && r.member === leader),
            'the leader to say where it is',
        );

        // And pausing stops both of them, at the position the room names.
        stub.pause();
        await waitFor(() => first?.player.isPlaying() === false, 'the first player to stop');
        await waitFor(() => second?.player.isPlaying() === false, 'the second player to stop');

        const heartbeats = stub.received.filter(r => r.frame.Type === 'Heartbeat');
        assert.ok(heartbeats.length > 0, 'somebody kept the time');
        assert.equal(
            heartbeats.filter(r => r.member !== leader).length,
            0,
            'and only the member the room follows did',
        );
    } finally {
        await first?.stop();
        await second?.stop();
        await stub.close();
        await rm(dir, { recursive: true, force: true });
    }
});
