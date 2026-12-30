/**
 * SPQH1, the quick hash.
 *
 *   h = fileSize, plus every little-endian u64 word of the first and the last 64 KiB of the
 *   file, summed modulo 2^64, written as 16 lowercase hex characters.
 *
 * Two members with byte-identical rips match on this alone and skip every bit of audio work,
 * which is the common case among people who got their copy from the same place. A change in the
 * middle of the file is invisible to it — that is the bargain: two reads instead of a gigabyte.
 *
 * This is the same hash the fork computed in C# (`SyncPlay/ContentHash/Spqh1.cs`) and in the
 * browser; `test/spqh1.test.ts` checks it against that implementation's own spec vectors and
 * against a transcription of its browser version over random sizes.
 */

import { open } from 'node:fs/promises';

/** The size of the head and the tail region. */
export const REGION_SIZE = 65536;

const MASK = (1n << 64n) - 1n;

function sumWords(region: Uint8Array): bigint {
    const view = new DataView(region.buffer, region.byteOffset, region.byteLength);
    let sum = 0n;
    const fullWords = Math.floor(region.length / 8);
    for (let i = 0; i < fullWords; i++) {
        sum = (sum + view.getBigUint64(i * 8, true)) & MASK;
    }
    const rest = region.length % 8;
    if (rest > 0) {
        // A final partial word is zero-padded, which is what reading a short tail as a u64 does.
        const last = new Uint8Array(8);
        last.set(region.subarray(fullWords * 8));
        sum = (sum + new DataView(last.buffer).getBigUint64(0, true)) & MASK;
    }
    return sum;
}

/** Sixteen lowercase hex characters, left-padded. */
export function format(hash: bigint): string {
    return (hash & MASK).toString(16).padStart(16, '0');
}

/**
 * The hash of a file given its size and its two regions.
 *
 * When the file is 64 KiB or smaller the two regions are the same bytes and are counted twice.
 * That is not a mistake: it is what every other implementation of SPQH1 does, so changing it
 * here would be the one thing that breaks matching.
 */
export function spqh1FromRegions(size: number, head: Uint8Array, tail: Uint8Array): string {
    return format((BigInt(size) + sumWords(head) + sumWords(tail)) & MASK);
}

/** The hash of a whole in-memory file. */
export function spqh1Bytes(data: Uint8Array): string {
    const n = Math.min(REGION_SIZE, data.length);
    return spqh1FromRegions(data.length, data.subarray(0, n), data.subarray(data.length - n));
}

async function readExactly(
    read: (buffer: Uint8Array, offset: number) => Promise<number>,
    offset: number,
    length: number,
): Promise<Uint8Array> {
    const buffer = new Uint8Array(length);
    let done = 0;
    while (done < length) {
        const got = await read(buffer.subarray(done), offset + done);
        if (got === 0) throw new Error('the file shrank while it was being hashed');
        done += got;
    }
    return buffer;
}

/** The hash of a file on disk. Reads at most 128 KiB of it, whatever its size. */
export async function spqh1File(file: string): Promise<{ size: number; hash: string }> {
    const handle = await open(file, 'r');
    try {
        const { size } = await handle.stat();
        const n = Math.min(REGION_SIZE, size);
        const read = async (buffer: Uint8Array, offset: number): Promise<number> => {
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
            return bytesRead;
        };
        if (n === 0) return { size, hash: format(BigInt(size)) };
        const head = await readExactly(read, 0, n);
        const tail = await readExactly(read, size - n, n);
        return { size, hash: spqh1FromRegions(size, head, tail) };
    } finally {
        await handle.close();
    }
}
