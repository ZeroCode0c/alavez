/**
 * The whole thing against the real coordinator, not a stand-in.
 *
 * `watch-party.test.ts` plays a film, but against `startStub` -- a coordinator written in
 * TypeScript for the tests, which *invents* the mapping between two copies. Which means the
 * one thing alavez exists to do had never been driven end to end: the real coordinator
 * **measuring** where a second rip sits, from audio, with its own fingerprint and its own
 * correlator, and two real players landing on the same moment of the same film because of it.
 *
 * So this starts the Rust binary, asks it for a room over HTTP the way the page does, joins it
 * with two agents holding two genuinely different rips, and then asks the only question worth
 * asking: are both of them where they should be?
 *
 * Skipped, loudly, where mpv, ffmpeg or the coordinator binary is missing. Build it with
 * `cd coordinator && cargo build --bin alavez`, or point `ALAVEZ_BIN` at one.
 */
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Agent } from '../src/agent.ts';
import { Connection } from '../src/connection.ts';
import { silentLogger } from '../src/log.ts';
import { MpvPlayer } from '../src/mpv/player.ts';
import { spawnMpv, type MpvProcess } from '../src/mpv/spawn.ts';
import { contentToMs, localTicks, localToSeconds } from '../src/ticks.ts';

const run = promisify(execFile);
const here = import.meta.dirname;
const repo = path.join(here, '..', '..');

async function have(bin: string, flag: string): Promise<boolean> {
    try {
        await run(bin, [flag]);
        return true;
    } catch {
        return false;
    }
}

async function exists(file: string): Promise<boolean> {
    try {
        await access(file);
        return true;
    } catch {
        return false;
    }
}

const coordinator = process.env.ALAVEZ_BIN ?? path.join(repo, 'coordinator', 'target', 'debug', 'alavez');

const skip = !(await have('mpv', '--version'))
    ? 'mpv is not installed'
    : !(await have('ffmpeg', '-version'))
      ? 'ffmpeg is not installed'
      : !(await exists(coordinator))
        ? `no coordinator at ${coordinator} (cd coordinator && cargo build --bin alavez)`
        : false;

const QUIET = ['--vo=null', '--ao=null', '--force-window=no', '--really-quiet'];

/** A port nothing is on, by asking the kernel for one and giving it straight back. */
function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = createServer();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            const port = typeof address === 'object' && address !== null ? address.port : 0;
            server.close(() => (port > 0 ? resolve(port) : reject(new Error('no port'))));
        });
    });
}

function waitFor(predicate: () => boolean, what: string, timeoutMs = 45_000): Promise<void> {
    return new Promise((resolve, reject) => {
        const started = Date.now();
        const check = (): void => {
            if (predicate()) return resolve();
            if (Date.now() - started > timeoutMs) return reject(new Error(`timed out waiting for ${what}`));
            setTimeout(check, 50);
        };
        check();
    });
}

/**
 * The master: twenty seconds whose audio has an aperiodic shape.
 *
 * It matters that the shape is aperiodic. SPFP1 is one log-energy delta per 25 ms frame, and
 * the correlator demands its peak beat everything outside half a second by 15% -- a steady
 * tone has no peak to find and a regular beat has too many. These mute windows are irregular
 * on purpose, which is what a film's dialogue is like and a test tone is not.
 */
/**
 * A master whose audio is bursts of noise at irregular times, written here, sample by sample.
 *
 * The shape of the energy over time is the only thing SPFP1 keeps, so the shape is the whole
 * fixture, and it has to be aperiodic at every scale. A flat tone leaves the correlator nothing
 * to find; anything with a beat leaves it several equally good answers one lobe apart -- an
 * earlier fixture built from an envelope at 1.7 Hz reported a four-second offset as 3.39 s,
 * which is 0.588 s out, which is exactly one period of that term.
 *
 * The samples are written rather than described to ffmpeg because a `volume=enable=` expression
 * long enough to hold a hundred and fifty bursts is one ffmpeg refuses to allocate. A film's
 * dialogue is bursts at irregular times; so is this, and this one is the same on every machine.
 */
const AUDIO_HZ = 44_100;

function burstAudio(seconds: number): Buffer {
    // A small linear congruential generator, so a failure can be reproduced rather than re-rolled.
    let state = 1729;
    const next = (): number => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return state / 2147483648;
    };

    const total = Math.round(seconds * AUDIO_HZ);
    const samples = Buffer.alloc(total * 2);
    let at = 0;
    while (at < total) {
        const gapFor = Math.round((0.18 + next() * 0.77) * AUDIO_HZ);
        const loudFor = Math.round((0.12 + next() * 0.43) * AUDIO_HZ);
        const level = 6_000 + next() * 20_000;
        at += gapFor;
        for (let i = 0; i < loudFor && at + i < total; i++) {
            // Noise, not a tone: a tone's energy is flat and flat is what cannot be matched.
            samples.writeInt16LE(Math.round((next() * 2 - 1) * level), (at + i) * 2);
        }
        at += loudFor;
    }

    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + samples.length, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20); // PCM
    header.writeUInt16LE(1, 22); // mono
    header.writeUInt32LE(AUDIO_HZ, 24);
    header.writeUInt32LE(AUDIO_HZ * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(samples.length, 40);
    return Buffer.concat([header, samples]);
}

async function makeMaster(file: string, seconds = 90): Promise<string> {
    const wav = `${file}.wav`;
    await writeFile(wav, burstAudio(seconds));
    await run('ffmpeg', [
        '-nostdin', '-hide_banner', '-v', 'error', '-y',
        '-f', 'lavfi', '-i', `testsrc=size=160x90:rate=25:duration=${seconds}`,
        '-i', wav,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-shortest',
        file,
    ]);
    await rm(wav, { force: true });
    return file;
}

/**
 * The other rip: the same film behind `leadSeconds` of black, in another container and codec.
 *
 * This is the ordinary case the whole program is for -- one person's copy has the distributor's
 * logos in front of it and the other's does not -- and the only honest way to make one is to
 * actually encode it differently, which is why nothing here fakes a byte.
 */
async function makeLeadingRip(master: string, file: string, leadSeconds: number): Promise<string> {
    await run('ffmpeg', [
        '-nostdin', '-hide_banner', '-v', 'error', '-y',
        '-i', master,
        '-vf', `tpad=start_duration=${leadSeconds}:color=black`,
        '-af', `adelay=${Math.round(leadSeconds * 1000)}`,
        '-r', '24',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'libmp3lame',
        file,
    ]);
    return file;
}

/** A film at 23.976 fps shown at 25: every second of it 4.27% shorter, audio and all. */
export const PAL_SPEEDUP = 25 / 23.976;

/**
 * The other rip, the hard way: the same film through a PAL speedup.
 *
 * This is the case alavez exists for and the one nothing else does. The copies share not one
 * identical second: the whole timeline is stretched, so an offset cannot describe the
 * difference and only a scale can. The scale is never declared -- the room works it out by
 * trying each conversion a projector can actually perform and seeing which one lines the audio
 * up, which is why `CANDIDATE_SCALES` is a short list and not a search.
 */
async function makePalRip(master: string, file: string): Promise<string> {
    await run('ffmpeg', [
        '-nostdin', '-hide_banner', '-v', 'error', '-y',
        '-i', master,
        '-vf', `setpts=PTS/${PAL_SPEEDUP}`,
        '-af', `atempo=${PAL_SPEEDUP}`,
        '-r', '25',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'libmp3lame',
        file,
    ]);
    return file;
}

/** PascalCase, like every other field on this wire. */
interface Made {
    Path: string;
    Room: string;
    Token: string;
}

/**
 * Asks the coordinator for a room, exactly as the front page's button does.
 *
 * Retried rather than preceded by a sleep: the coordinator is up when it answers, and asking
 * is both cheaper and more honest than guessing how long a binary takes to bind a port.
 */
async function askForARoom(baseUrl: string): Promise<Made> {
    const until = Date.now() + 20_000;
    while (Date.now() < until) {
        try {
            const answer = await fetch(`${baseUrl}/api/rooms`, { method: 'POST' });
            if (answer.ok) return (await answer.json()) as Made;
        } catch {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
    }
    throw new Error('the real coordinator never answered POST /api/rooms');
}

interface Member {
    agent: Agent;
    player: MpvPlayer;
    mpv: MpvProcess;
    connection: Connection;
    stop(): Promise<void>;
}

async function join(baseUrl: string, token: string, name: string): Promise<Member> {
    const mpv = await spawnMpv({ args: QUIET });
    const connection = new Connection({
        url: `${baseUrl.replace('http', 'ws')}/ws?room=${token}`,
        logger: silentLogger,
    });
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
        token,
        name,
        knownMember: null,
        baseUrl,
        logger: silentLogger,
        notify: () => {},
    });
    agent = live;
    connection.on('open', () => live.hello());
    connection.on('frame', frame => live.handle(frame));
    connection.open();
    await waitFor(() => live.member !== null, `${name} to join the real room`);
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

test('the real coordinator measures where a second rip sits, and both players land on it', { skip }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'alavez-real-'));
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    let server: ChildProcess | null = null;
    let first: Member | null = null;
    let second: Member | null = null;

    try {
        // No built page: nothing here loads one, and the coordinator serves its API without it.
        server = spawn(coordinator, ['--bind', `127.0.0.1:${port}`, '--web', dir], { stdio: 'ignore' });
        const made = await askForARoom(baseUrl);
        const token = made.Token;
        assert.equal(made.Path, `/n/${token}`, 'the page is told where to go');

        const master = await makeMaster(path.join(dir, 'The Film 1080p.mkv'));
        const leadSeconds = 2;
        const other = await makeLeadingRip(master, path.join(dir, 'The.Film.720p.mp4'), leadSeconds);

        first = await join(baseUrl, token, 'first');
        second = await join(baseUrl, token, 'second');

        // Anybody may add a video, and adding is picking a file.
        await first.agent.bring([master]);
        await waitFor(() => (second?.agent.room?.Entries.length ?? 0) === 1, 'the playlist to reach the other');
        const entry = second.agent.room?.Entries[0] as string;

        // The entry's timeline is the first copy, so the first member uploads its feature
        // track, and only then will the room measure anything against it.
        await waitFor(() => first?.agent.room?.Details[0]?.Alignable === true, 'the feature track to land');

        // The second member's copy is a different rip: a different container, a different audio
        // codec, a different frame rate and two seconds of black in front. Nothing is told to
        // the room about any of that. It is measured.
        await second.agent.give(entry, other);
        await waitFor(
            () => (second?.agent.mapFor(entry).Offset ?? 0) !== 0,
            'the real coordinator to measure where the second copy sits',
        );

        const measured = Math.abs(contentToMs(second.agent.mapFor(entry).Offset) / 1000);
        assert.ok(
            Math.abs(measured - leadSeconds) < 0.5,
            `the room measured ${measured.toFixed(2)} s of lead, and the rip has ${leadSeconds}`,
        );

        // Anybody may press play. There is nobody to ask.
        first.connection.send({ Type: 'Play', Data: { Entry: entry, From: null } });

        await waitFor(() => first?.player.file === master, 'the first player to load its own copy');
        await waitFor(() => second?.player.file === other, 'the second player to load its own copy');
        await waitFor(() => first?.player.isPlaying() === true, 'the first player to start');
        await waitFor(() => second?.player.isPlaying() === true, 'the second player to start');

        // The question the whole program is for. Both are on the same moment of the same film,
        // which on the second copy is two seconds further into the file.
        await waitFor(
            () => localToSeconds(second?.player.getPosition() ?? localTicks(0)) > leadSeconds,
            'the second copy to pass its lead',
        );
        const mine = localToSeconds(first.player.getPosition());
        const theirs = localToSeconds(second.player.getPosition());
        assert.ok(
            Math.abs(theirs - mine - leadSeconds) < 1.5,
            `the copies are ${(theirs - mine).toFixed(2)} s apart in their files and should be ${leadSeconds}`,
        );

        // And one of them keeps the time, chosen by the room and by nobody else.
        await waitFor(() => (first?.agent.room?.Leader ?? null) !== null, 'the room to elect a leader');
    } finally {
        await first?.stop();
        await second?.stop();
        server?.kill('SIGTERM');
        await rm(dir, { recursive: true, force: true });
    }
});

test('the real coordinator works out a PAL speedup, which no offset could describe', { skip }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'alavez-pal-'));
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    let server: ChildProcess | null = null;
    let first: Member | null = null;
    let second: Member | null = null;

    try {
        // No built page: nothing here loads one, and the coordinator serves its API without it.
        server = spawn(coordinator, ['--bind', `127.0.0.1:${port}`, '--web', dir], { stdio: 'ignore' });
        const made = await askForARoom(baseUrl);
        const master = await makeMaster(path.join(dir, 'The Film 1080p.mkv'));
        const pal = await makePalRip(master, path.join(dir, 'The.Film.PAL.mp4'));

        first = await join(baseUrl, made.Token, 'first');
        second = await join(baseUrl, made.Token, 'second');

        await first.agent.bring([master]);
        await waitFor(() => (second?.agent.room?.Entries.length ?? 0) === 1, 'the playlist to reach the other');
        const entry = second.agent.room?.Entries[0] as string;
        await waitFor(() => first?.agent.room?.Details[0]?.Alignable === true, 'the feature track to land');

        await second.agent.give(entry, pal);
        await waitFor(
            () => (second?.agent.mapFor(entry).Scale ?? 1) !== 1,
            'the real coordinator to work out the speedup',
        );

        // Not within a loose tolerance: the answer is a value from a fixed list, so it is
        // either the right member of that list or the program guessed.
        const map = second.agent.mapFor(entry);
        assert.ok(
            Math.abs(map.Scale - PAL_SPEEDUP) < 1e-6,
            `the room says the scale is ${map.Scale} and the rip was made at ${PAL_SPEEDUP}`,
        );
        assert.ok(
            Math.abs(contentToMs(map.Offset)) < 500,
            `a pure speedup should need almost no offset, and this one asks for ${contentToMs(map.Offset)} ms`,
        );

        first.connection.send({ Type: 'Play', Data: { Entry: entry, From: null } });
        await waitFor(() => first?.player.file === master, 'the first player to load its own copy');
        await waitFor(() => second?.player.file === pal, 'the second player to load its own copy');
        await waitFor(() => first?.player.isPlaying() === true, 'the first player to start');
        await waitFor(() => second?.player.isPlaying() === true, 'the second player to start');

        // The observable consequence, which is the only thing a person in the room sees: the
        // sped-up copy is further through its own file for the same moment of the film, by the
        // ratio and not by a constant. At eight seconds in, that is about a third of a second.
        await waitFor(() => localToSeconds(first?.player.getPosition() ?? localTicks(0)) > 8, 'eight seconds in');
        const mine = localToSeconds(first.player.getPosition());
        const theirs = localToSeconds(second.player.getPosition());
        const expected = mine / PAL_SPEEDUP;
        assert.ok(
            Math.abs(theirs - expected) < 1.5,
            `the sped-up copy is at ${theirs.toFixed(2)} s and the same moment of the film is at ${expected.toFixed(2)} s`,
        );
    } finally {
        await first?.stop();
        await second?.stop();
        server?.kill('SIGTERM');
        await rm(dir, { recursive: true, force: true });
    }
});
