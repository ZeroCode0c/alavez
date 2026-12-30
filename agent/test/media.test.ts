/**
 * ffmpeg, against files that exist.
 *
 * Nothing here asserts what a container *would* do. Each test makes a real file with ffmpeg
 * and then asks ffmpeg about it, because the one rule this project learned the expensive way
 * is that a table of codecs is a prediction and a decode is an answer. Where ffmpeg is not
 * installed the tests say they were skipped rather than passing quietly.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { features } from '../src/features/spfp1.ts';
import {
    decodeWindow,
    extractFeatureTrack,
    pcmFrom,
    probeDuration,
    representativeFrame,
} from '../src/media/ffmpeg.ts';
import { inspect, titleFromFileName } from '../src/media/entry.ts';
import { localFromSeconds, localToSeconds, TICKS_PER_MS } from '../src/ticks.ts';

const run = promisify(execFile);

async function have(bin: string): Promise<boolean> {
    try {
        await run(bin, ['-version']);
        return true;
    } catch {
        return false;
    }
}

const hasFfmpeg = await have('ffmpeg');
const hasFfprobe = await have('ffprobe');
const noFfmpeg = hasFfmpeg ? false : 'ffmpeg is not installed';
const noFfprobe = hasFfmpeg && hasFfprobe ? false : 'ffmpeg or ffprobe is not installed';

/**
 * A real file: six seconds of a 440 Hz tone over a test pattern, which is enough video to pull
 * a frame out of and enough audio to have a shape.
 */
async function makeClip(dir: string, name: string, seconds = 6, frequency = 440): Promise<string> {
    const file = path.join(dir, name);
    await run('ffmpeg', [
        '-nostdin', '-hide_banner', '-v', 'error', '-y',
        '-f', 'lavfi', '-i', `testsrc=size=320x180:rate=10:duration=${seconds}`,
        '-f', 'lavfi', '-i', `sine=frequency=${frequency}:duration=${seconds}`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-shortest',
        file,
    ]);
    return file;
}

async function withClip<T>(body: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(path.join(tmpdir(), 'alavez-media-'));
    try {
        return await body(dir);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

test('the container is asked how long a file runs, and answers', { skip: noFfprobe }, async () => {
    await withClip(async dir => {
        const file = await makeClip(dir, 'clip.mp4');
        const duration = await probeDuration(file);
        assert.ok(duration !== null, 'ffprobe answered');
        assert.ok(Math.abs(localToSeconds(duration) - 6) < 0.3, `${localToSeconds(duration)} s`);
    });
});

test('a file that is not media gets no duration rather than a wrong one', { skip: noFfprobe }, async () => {
    await withClip(async dir => {
        const file = path.join(dir, 'not-media.mkv');
        await rm(file, { force: true });
        await (await import('node:fs/promises')).writeFile(file, 'this is not a film\n');
        assert.equal(await probeDuration(file), null);
    });
});

test('a window of audio decodes to 8 kHz mono floats', { skip: noFfmpeg }, async () => {
    await withClip(async dir => {
        const file = await makeClip(dir, 'clip.mp4');
        const pcm = await decodeWindow(file, localFromSeconds(1), 2);
        // Two seconds at 8 000 Hz, give or take whatever the decoder trims at the edges.
        assert.ok(pcm.length > 8000 * 1.5, `${pcm.length} samples`);
        assert.ok(pcm.length <= 8000 * 2.2, `${pcm.length} samples`);
        assert.ok([...pcm].some(v => v !== 0), 'there is sound in it');
        assert.ok([...pcm].every(v => Math.abs(v) <= 1.01), 'floats, not integers');
    });
});

test(
    'the whole-file feature track is the features of the whole file',
    { skip: noFfmpeg },
    async () => {
        await withClip(async dir => {
            const file = await makeClip(dir, 'clip.mp4', 6);
            const track = await extractFeatureTrack(file);
            // Forty frames a second over six seconds, less whatever the decoder trims.
            assert.ok(track.length > 40 * 5, `${track.length} frames`);
            assert.ok(track.length < 40 * 7, `${track.length} frames`);
            assert.equal(track[0], 0, 'there is no frame before the first one');

            // The same audio again, decoded in one lump by the same ffmpeg invocation, and
            // reduced by the array form: the streaming extractor has to agree with it bit for
            // bit over real decoded audio, not only over synthetic PCM.
            const { stdout } = await run(
                'ffmpeg',
                [
                    '-nostdin', '-hide_banner', '-v', 'error', '-i', file,
                    '-vn', '-sn', '-dn', '-ac', '1', '-ar', '8000', '-f', 'f32le', 'pipe:1',
                ],
                { encoding: 'buffer', maxBuffer: 1 << 26 },
            );
            const pcm = pcmFrom(stdout);
            const direct = features(pcm);
            assert.equal(track.length, direct.length, 'the same number of frames');
            for (let i = 0; i < direct.length; i++) {
                assert.equal(track[i], direct[i], `frame ${i}`);
            }
        });
    },
);

test('a feature track is about 1.1 MB for two hours', { skip: noFfmpeg }, () => {
    // Not measured by decoding two hours: this is arithmetic on the format, and the format is
    // what §4.1 of docs/coordinator.md sizes the upload from.
    const framesForTwoHours = 2 * 3600 * 40;
    assert.equal(framesForTwoHours, 288_000);
    assert.equal(framesForTwoHours * 4, 1_152_000);
});

test('a representative frame comes out as a JPEG', { skip: noFfmpeg }, async () => {
    await withClip(async dir => {
        const file = await makeClip(dir, 'clip.mp4');
        const jpeg = await representativeFrame(file, localFromSeconds(2));
        assert.ok(jpeg, 'ffmpeg produced a frame');
        assert.ok(jpeg.length > 500, `${jpeg.length} bytes`);
        assert.equal(jpeg[0], 0xff, 'JPEG magic');
        assert.equal(jpeg[1], 0xd8);
    });
});

test('a file with no picture yields no frame instead of failing', { skip: noFfmpeg }, async () => {
    await withClip(async dir => {
        const file = path.join(dir, 'audio-only.m4a');
        await run('ffmpeg', [
            '-nostdin', '-hide_banner', '-v', 'error', '-y',
            '-f', 'lavfi', '-i', 'sine=frequency=300:duration=2',
            '-c:a', 'aac', file,
        ]);
        assert.equal(await representativeFrame(file, localFromSeconds(0)), null);
        // And the audio of it still has a shape, which is what alignment needs.
        const track = await extractFeatureTrack(file);
        assert.ok(track.length > 40, `${track.length} frames`);
    });
});

test('inspecting a file deduces everything the room shows', { skip: noFfprobe }, async () => {
    await withClip(async dir => {
        const file = await makeClip(dir, 'The Film 2019 1080p BluRay x264-GROUP.mkv');
        const info = await inspect(file);
        assert.equal(info.path, file);
        assert.equal(info.title, 'The Film 2019');
        assert.equal(info.sizeBytes, (await stat(file)).size);
        assert.match(info.quickHash, /^[0-9a-f]{16}$/);
        assert.ok(info.duration !== null && info.duration > 5 * 1000 * TICKS_PER_MS);
    });
});

test('two rips of the same thing hash differently and the agent does not pretend otherwise', {
    skip: noFfmpeg,
}, async () => {
    await withClip(async dir => {
        const mine = await makeClip(dir, 'mine.mp4', 6, 440);
        const theirs = await makeClip(dir, 'theirs.mkv', 6, 445);
        const a = await inspect(mine);
        const b = await inspect(theirs);
        assert.notEqual(a.quickHash, b.quickHash, 'different files, different quick hashes');
    });
});

test('a title is a label on a row, not a claim about a film', () => {
    const cases: Array<[string, string]> = [
        ['Akira.1988.1080p.BluRay.x264-GROUP.mkv', 'Akira 1988'],
        ['Code Geass S01E01.mkv', 'Code Geass S01E01'],
        ['la_ciudad_y_los_perros.mp4', 'la ciudad y los perros'],
        ['[Group] Something (2011) [1080p][HEVC].mkv', 'Something'],
        ['plain.mkv', 'plain'],
        // A leading dot is a separator like any other here; nobody brings a dotfile to a room.
        ['.hidden', 'hidden'],
    ];
    for (const [name, want] of cases) {
        assert.equal(titleFromFileName(name), want, name);
    }
});
