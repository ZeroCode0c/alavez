/**
 * Real mpv, over its real socket.
 *
 * Whether a file plays is answered by playing it. These tests make a file, hand it to an mpv
 * with no window and no sound card, and look at what comes back — which is the only honest
 * answer to that question and the thing this project was burned by not doing.
 *
 * Skipped, loudly, where mpv or ffmpeg is not installed.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { MpvPlayer } from '../src/mpv/player.ts';
import { mpvArgs, spawnMpv, socketPathFor, userIpcSocket, type MpvProcess } from '../src/mpv/spawn.ts';
import { localFromSeconds, localToSeconds } from '../src/ticks.ts';

const run = promisify(execFile);

async function have(bin: string, flag = '--version'): Promise<boolean> {
    try {
        await run(bin, [flag]);
        return true;
    } catch {
        return false;
    }
}

// ffmpeg wants one dash, mpv wants two. Getting this wrong skips every test below and says
// the tools are missing when they are not, which is worse than failing.
const skip =
    (await have('mpv', '--version')) && (await have('ffmpeg', '-version'))
        ? false
        : 'mpv or ffmpeg is not installed';

/** mpv with nothing to draw on and nothing to make a noise with. */
const QUIET = ['--vo=null', '--ao=null', '--force-window=no', '--really-quiet'];

async function makeClip(file: string, seconds = 3): Promise<string> {
    await run('ffmpeg', [
        '-nostdin', '-hide_banner', '-v', 'error', '-y',
        '-f', 'lavfi', '-i', `testsrc=size=160x90:rate=10:duration=${seconds}`,
        '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-shortest',
        file,
    ]);
    return file;
}

async function withMpv<T>(body: (mpv: MpvProcess, dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(path.join(tmpdir(), 'alavez-mpv-'));
    const mpv = await spawnMpv({ args: QUIET });
    try {
        return await body(mpv, dir);
    } finally {
        await mpv.quit();
        await rm(dir, { recursive: true, force: true });
    }
}

test('the base arguments put the person’s own last, so theirs win', () => {
    const args = mpvArgs('/tmp/alavez.sock', ['--force-window=no', '--vo=null']);
    assert.ok(args.indexOf('--force-window=yes') < args.indexOf('--force-window=no'));
    assert.ok(args.includes('--idle=yes'), 'the room may not be playing anything yet');
    assert.ok(args.includes('--keep-open=yes'), 'the end of a file is not the end of the room');
    assert.ok(args.includes('--af=scaletempo2'), 'drift is corrected by speed, and must not be heard');
    assert.ok(args.includes('--input-ipc-server=/tmp/alavez.sock'));
});

test('an mpv socket the person asked for is the one talked on', () => {
    assert.equal(userIpcSocket(['--input-ipc-server=/tmp/theirs.sock']), '/tmp/theirs.sock');
    assert.equal(userIpcSocket(['--input-ipc-server', '/tmp/theirs.sock']), '/tmp/theirs.sock');
    assert.equal(userIpcSocket(['--a', '--input-ipc-server=/tmp/a', '--input-ipc-server=/tmp/b']), '/tmp/b');
    assert.equal(userIpcSocket(['--fullscreen']), null);
});

test('the socket goes somewhere private, and says nothing about anybody', () => {
    const where = socketPathFor({ XDG_RUNTIME_DIR: '/run/user/1000' });
    assert.match(where, /^\/run\/user\/1000\/alavez-\d+-[0-9a-f]{8}\.sock$/);
    assert.match(socketPathFor({}), /alavez-\d+-[0-9a-f]{8}\.sock$/);
});

test('mpv starts, answers and quits', { skip }, async () => {
    await withMpv(async mpv => {
        const version = await mpv.ipc.getProperty<string>('mpv-version');
        assert.match(String(version), /^mpv /);
        assert.equal(mpv.ipc.closed, false);
    });
});

test('a real file plays, and the player can say where it is', { skip }, async () => {
    await withMpv(async (mpv, dir) => {
        const file = await makeClip(path.join(dir, 'clip.mp4'), 3);
        const player = new MpvPlayer(mpv.ipc, { holdResume: () => false, loadTimeoutMs: 20_000 });
        await player.init();
        try {
            await player.load(file, localFromSeconds(1));
            assert.equal(player.file, file);
            const duration = player.getDuration();
            assert.ok(duration !== null, 'mpv knows how long it is');
            assert.ok(Math.abs(localToSeconds(duration) - 3) < 0.5, `${localToSeconds(duration)} s`);
            // It was asked to start a second in, and that is where it is.
            assert.ok(Math.abs(localToSeconds(player.getPosition()) - 1) < 0.5);

            await player.play();
            await new Promise(resolve => setTimeout(resolve, 400));
            assert.ok(player.isPlaying(), 'and it is playing');
            await player.pause();
        } finally {
            player.dispose();
        }
    });
});

test('a file mpv cannot open says so, loudly, and does not take mpv with it', { skip }, async () => {
    await withMpv(async (mpv, dir) => {
        const broken = path.join(dir, 'broken.mkv');
        await writeFile(broken, 'this is not a film, whatever its extension says\n');
        const player = new MpvPlayer(mpv.ipc, { holdResume: () => false, loadTimeoutMs: 20_000 });
        await player.init();
        try {
            await assert.rejects(() => player.load(broken, localFromSeconds(0)), /could not open/);
            assert.equal(player.file, null);
            // mpv is still there, and is still the room's player.
            assert.equal(mpv.ipc.closed, false);
            const good = await makeClip(path.join(dir, 'clip.mp4'), 2);
            await player.load(good, localFromSeconds(0));
            assert.equal(player.file, good, 'and the next file still plays');
        } finally {
            player.dispose();
        }
    });
});

test('a seek lands where it was asked to, within a frame or two', { skip }, async () => {
    await withMpv(async (mpv, dir) => {
        const file = await makeClip(path.join(dir, 'clip.mp4'), 10);
        const player = new MpvPlayer(mpv.ipc, { holdResume: () => false, loadTimeoutMs: 20_000 });
        await player.init();
        try {
            await player.load(file, localFromSeconds(0));
            await player.seek(localFromSeconds(6));
            const where = localToSeconds(player.getPosition());
            assert.ok(Math.abs(where - 6) < 0.3, `landed at ${where} s`);
        } finally {
            player.dispose();
        }
    });
});

test('the OSD takes a line without complaining', { skip }, async () => {
    await withMpv(async (mpv, dir) => {
        const file = await makeClip(path.join(dir, 'clip.mp4'), 2);
        const player = new MpvPlayer(mpv.ipc, { holdResume: () => false, loadTimeoutMs: 20_000 });
        await player.init();
        try {
            await player.load(file, localFromSeconds(0));
            await player.showText('alavez\nsegunda línea', 100);
            assert.equal(mpv.ipc.closed, false);
        } finally {
            player.dispose();
        }
    });
});

test('the key bindings the agent registers are accepted by mpv', { skip }, async () => {
    const { KEY_BINDINGS } = await import('../src/cli.ts');
    await withMpv(async mpv => {
        for (const [key, command] of KEY_BINDINGS) {
            await mpv.ipc.command('keybind', key, command);
        }
        assert.equal(mpv.ipc.closed, false);
    });
});
