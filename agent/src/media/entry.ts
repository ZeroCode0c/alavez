/**
 * What the agent deduces from a file somebody picked.
 *
 * Nothing in here is typed by anybody. The title comes from the file name, the duration from
 * the container, the quick hash from two reads of the file, the frame from ffmpeg. A form is a
 * question the program could not answer by itself, and there is no form here.
 */
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { spqh1File } from '../hash/spqh1.ts';
import { localTicks, type LocalTicks } from '../ticks.ts';
import {
    probeDuration,
    representativeFrame,
    toolsFrom,
    type FfmpegTools,
} from './ffmpeg.ts';

export interface LocalFile {
    /** Where it is on this machine. This travels, and the room shows it. */
    path: string;
    /** What to call it, cleaned up from the file name. */
    title: string;
    sizeBytes: number;
    quickHash: string;
    /** How long this copy runs, as its container reports it, or null when it will not say. */
    duration: LocalTicks | null;
}

/** Noise that film and series file names carry, taken out of the title. */
const NOISE =
    /\b(?:\d{3,4}p|[xh]\.?26[45]|hevc|avc|xvid|divx|aac|ac-?3|eac-?3|dts(?:-?hd)?|truehd|flac|opus|mp3|\d+bits?|hdr10?\+?|sdr|bluray|blu-ray|bdrip|brrip|web-?dl|web-?rip|webrip|hdtv|dvdrip|remux|proper|repack|extended|uncut|remastered|multi|dual|dub(?:bed)?|subs?|subbed|castellano|latino)\b/gi;

/**
 * A title from a file name: the extension goes, dots and underscores become spaces, the
 * bracketed and release-group noise goes, and what is left is trimmed.
 *
 * It is a guess about a file name, not about a film, and nothing is ever decided from it — it
 * is a label on a row, with the path shown next to it.
 */
export function titleFromFileName(fileName: string): string {
    const withoutExtension = fileName.replace(/\.[A-Za-z0-9]{2,4}$/, '');
    let text = withoutExtension.replace(/[._]+/g, ' ');
    // What is inside brackets on a release name is metadata, never the title.
    text = text.replace(/[[(][^)\]]*[)\]]/g, ' ');
    text = text.replace(NOISE, ' ');
    // A trailing "-GROUP" is a release group; a trailing "- Something" is usually not.
    text = text.replace(/\s*-\s*[A-Za-z0-9]+\s*$/, ' ');
    text = text.replace(/\s{2,}/g, ' ').trim();
    return text.length > 0 ? text : withoutExtension;
}

/** Where to take the representative frame: a tenth in, so it is not the black opening. */
export function framePosition(duration: LocalTicks | null): LocalTicks {
    if (duration === null || duration <= 0) return localTicks(0);
    return localTicks(Math.min(duration * 0.1, 10 * 60 * 10_000_000));
}

/** Reads a file: its hash, its size, its duration, a title. Opens at most 128 KiB of it. */
export async function inspect(file: string, options: { tools?: FfmpegTools } = {}): Promise<LocalFile> {
    const tools = options.tools ?? toolsFrom();
    const info = await stat(file);
    if (!info.isFile()) throw new Error(`not a regular file: ${file}`);
    const [{ size, hash }, duration] = await Promise.all([
        spqh1File(file),
        probeDuration(file, tools),
    ]);
    return {
        path: file,
        title: titleFromFileName(path.basename(file)),
        sizeBytes: size,
        quickHash: hash,
        duration,
    };
}

/** The frame for a file, or null when ffmpeg could not make one. Asked for, not assumed. */
export function frameFor(file: LocalFile, options: { tools?: FfmpegTools } = {}): Promise<Buffer | null> {
    return representativeFrame(file.path, framePosition(file.duration), options);
}
