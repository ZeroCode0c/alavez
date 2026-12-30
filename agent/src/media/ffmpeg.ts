/**
 * ffmpeg and ffprobe, as subprocesses.
 *
 * They are binaries, not libraries, and the agent asks them three things: how long a file
 * runs, what a window of its audio sounds like, and what one frame of it looks like. Nothing
 * here decides anything about a file — in particular nothing here concludes that a file will
 * play. Only mpv can answer that, by playing it.
 */
import { spawn } from 'node:child_process';
import {
    FRAME_SIZE,
    SAMPLE_RATE,
    Spfp1Stream,
} from '../features/spfp1.ts';
import { localFromSeconds, localToSeconds, type LocalTicks } from '../ticks.ts';

export interface FfmpegTools {
    ffmpeg: string;
    ffprobe: string;
}

export function toolsFrom(env: NodeJS.ProcessEnv = process.env): FfmpegTools {
    return {
        ffmpeg: env.ALAVEZ_FFMPEG?.trim() || 'ffmpeg',
        ffprobe: env.ALAVEZ_FFPROBE?.trim() || 'ffprobe',
    };
}

/** Runs a tool and collects all of its output. For small answers only. */
function collect(bin: string, args: string[], maxBytes = 64 * 1024 * 1024): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        const chunks: Buffer[] = [];
        let size = 0;
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) {
                child.kill();
                reject(new Error(`${bin}: more output than asked for`));
                return;
            }
            chunks.push(chunk);
        });
        child.stderr.on('data', (chunk: Buffer) => {
            stderr = (stderr + chunk.toString()).slice(-2000);
        });
        child.once('error', reject);
        child.once('close', code => {
            if (code === 0) resolve(Buffer.concat(chunks));
            else reject(new Error(`${bin} exited with ${code}: ${stderr.trim()}`));
        });
    });
}

/** Turns a buffer of little-endian f32 into a Float32Array, however it is aligned. */
export function pcmFrom(buffer: Buffer): Float32Array {
    const count = Math.floor(buffer.length / 4);
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) out[i] = buffer.readFloatLE(i * 4);
    return out;
}

/**
 * How long the container says the file runs, or null when it will not say.
 *
 * This is the one thing the agent takes from metadata, and the protocol asks for exactly that:
 * `NewEntry.duration` is documented as "as the container reports it". It is a label, not a
 * prediction — nothing is decided from it.
 */
export async function probeDuration(
    file: string,
    tools: FfmpegTools = toolsFrom(),
): Promise<LocalTicks | null> {
    try {
        const out = await collect(tools.ffprobe, [
            '-v', 'error',
            '-show_entries', 'format=duration',
            '-of', 'default=noprint_wrappers=1:nokey=1',
            file,
        ]);
        const seconds = Number.parseFloat(out.toString().trim());
        return Number.isFinite(seconds) && seconds > 0 ? localFromSeconds(seconds) : null;
    } catch {
        return null;
    }
}

/** Extra audio asked for past the window: some decoders come back a few samples short. */
export const DECODE_PADDING_SECONDS = 0.5;

/** The arguments both decodes share: one mono channel at 8 kHz, raw floats, no video. */
const AUDIO_ARGS = ['-vn', '-sn', '-dn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 'f32le', 'pipe:1'];

/**
 * Decodes `[start, start + seconds)` of the file's default audio stream to mono 8 kHz PCM.
 *
 * No `-map`: the default stream is whatever ffmpeg would pick, which is what the other member's
 * ffmpeg picked too when it built the feature track.
 */
export async function decodeWindow(
    file: string,
    start: LocalTicks,
    seconds: number,
    tools: FfmpegTools = toolsFrom(),
): Promise<Float32Array> {
    const buffer = await collect(tools.ffmpeg, [
        '-nostdin', '-hide_banner', '-v', 'error',
        '-ss', Math.max(0, localToSeconds(start)).toFixed(3),
        '-t', seconds.toFixed(3),
        '-i', file,
        ...AUDIO_ARGS,
    ]);
    return pcmFrom(buffer);
}

/**
 * The complete SPFP1 feature track of a file: one pass of ffmpeg over all of it.
 *
 * A two-hour film is 3.5 GB of 8 kHz float PCM, so the features are computed as the PCM
 * arrives and the PCM is thrown away — what is kept is 1.1 MB. The scan is not real time: it
 * is 8 kHz mono with no video, and ffmpeg goes as fast as the disk will let it.
 */
export function extractFeatureTrack(
    file: string,
    options: { tools?: FfmpegTools; onProgress?(frames: number): void; signal?: AbortSignal } = {},
): Promise<Float32Array> {
    const tools = options.tools ?? toolsFrom();
    return new Promise((resolve, reject) => {
        const child = spawn(
            tools.ffmpeg,
            ['-nostdin', '-hide_banner', '-v', 'error', '-i', file, ...AUDIO_ARGS],
            { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        const stream = new Spfp1Stream();
        let remainder = Buffer.alloc(0);
        let stderr = '';
        let settled = false;

        const stop = (): void => {
            options.signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = (): void => {
            if (settled) return;
            settled = true;
            child.kill('SIGTERM');
            stop();
            reject(new Error('the feature extraction was cancelled'));
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });

        child.stdout.on('data', (chunk: Buffer) => {
            const buffer = remainder.length === 0 ? chunk : Buffer.concat([remainder, chunk]);
            // Whole frames only; the odd samples at the end wait for the next chunk, and a
            // partial float waits with them.
            const samples = Math.floor(buffer.length / 4);
            const wholeFrames = Math.floor(samples / FRAME_SIZE) * FRAME_SIZE;
            if (wholeFrames > 0) {
                stream.push(pcmFrom(buffer.subarray(0, wholeFrames * 4)));
                options.onProgress?.(stream.length);
            }
            remainder = Buffer.from(buffer.subarray(wholeFrames * 4));
        });
        child.stderr.on('data', (chunk: Buffer) => {
            stderr = (stderr + chunk.toString()).slice(-2000);
        });
        child.once('error', err => {
            if (settled) return;
            settled = true;
            stop();
            reject(err);
        });
        child.once('close', code => {
            if (settled) return;
            settled = true;
            stop();
            if (code !== 0) {
                reject(new Error(`ffmpeg exited with ${code}: ${stderr.trim()}`));
                return;
            }
            // The tail that is not a whole frame is dropped, exactly as SPFP1 says.
            if (remainder.length >= 4) stream.push(pcmFrom(remainder));
            resolve(stream.finish());
        });
    });
}

/**
 * One frame of the file as a JPEG, or null when ffmpeg could not produce a picture.
 *
 * Asked for, never predicted: a file whose video stream is broken simply yields nothing here
 * and the entry goes to the room without a frame, which the protocol allows.
 */
export async function representativeFrame(
    file: string,
    at: LocalTicks,
    options: { tools?: FfmpegTools; width?: number } = {},
): Promise<Buffer | null> {
    const tools = options.tools ?? toolsFrom();
    const width = options.width ?? 320;
    try {
        const out = await collect(
            tools.ffmpeg,
            [
                '-nostdin', '-hide_banner', '-v', 'error',
                '-ss', Math.max(0, localToSeconds(at)).toFixed(3),
                '-i', file,
                '-frames:v', '1',
                '-an', '-sn', '-dn',
                '-vf', `scale=${width}:-2`,
                '-f', 'mjpeg', '-q:v', '4',
                'pipe:1',
            ],
            8 * 1024 * 1024,
        );
        return out.length > 0 ? out : null;
    } catch {
        return null;
    }
}
