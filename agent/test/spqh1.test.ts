/**
 * SPQH1 against the implementation that already exists.
 *
 * The vectors are the ones in the fork's own `Spqh1Tests.cs`, byte pattern included, so these
 * assert agreement with a program that is already in the world rather than with what this
 * author expected. Two of the five sizes are smaller than one 64 KiB region, which is the case
 * where head and tail are the same bytes and are counted twice.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { REGION_SIZE, spqh1Bytes, spqh1File, spqh1FromRegions } from '../src/hash/spqh1.ts';

/** The pattern `Spqh1Tests.MakeData` uses: `data[i] = i % 251`. */
function makeData(size: number): Uint8Array {
    const data = new Uint8Array(size);
    for (let i = 0; i < size; i++) data[i] = i % 251;
    return data;
}

const VECTORS: Array<[number, string]> = [
    [200000, 'e19d5212c9812cd6'],
    [100000, 'e59c5111c783a536'],
    [1000, '080f0a0f16111b82'],
    [13, '0e0c0a201c18141d'],
    [0, '0000000000000000'],
];

test('matches the C# implementation on its own spec vectors', () => {
    for (const [size, expected] of VECTORS) {
        assert.equal(spqh1Bytes(makeData(size)), expected, `size ${size}`);
    }
});

test('the two hashes in the Rust wire tests are the ones for those sizes', () => {
    // proto/tests/wire.rs uses e19d5212c9812cd6 and 080f0a0f16111b82 as sample quick hashes;
    // they are the 200 000 and 1 000 byte vectors, which is a pleasant little cross-check that
    // the project has been using one hash all along.
    assert.equal(spqh1Bytes(makeData(200000)), 'e19d5212c9812cd6');
    assert.equal(spqh1Bytes(makeData(1000)), '080f0a0f16111b82');
});

test('reading a file agrees with hashing its bytes', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'alavez-spqh1-'));
    try {
        for (const size of [0, 1, 7, 8, 13, 1000, REGION_SIZE - 1, REGION_SIZE, REGION_SIZE + 1, 150001]) {
            const data = makeData(size);
            const file = path.join(dir, `f-${size}.bin`);
            await writeFile(file, data);
            const { size: got, hash } = await spqh1File(file);
            assert.equal(got, size);
            assert.equal(hash, spqh1Bytes(data), `size ${size}`);
        }
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('a change in the middle is invisible and a change in the head is not', () => {
    const data = makeData(300000);
    const baseline = spqh1Bytes(data);
    data[150000] = (data[150000] as number) ^ 0xff;
    assert.equal(spqh1Bytes(data), baseline, 'the middle is never read');
    data[10] = (data[10] as number) ^ 0xff;
    assert.notEqual(spqh1Bytes(data), baseline, 'the head is');
});

test('the hash is always sixteen lowercase hex characters', () => {
    for (const size of [0, 1, 13, 1000, 200000]) {
        assert.match(spqh1Bytes(makeData(size)), /^[0-9a-f]{16}$/);
    }
});

test('it wraps rather than overflowing', () => {
    // Every byte 0xff over a full region: the words are 2^64 - 1 each, so the sum wraps many
    // times over. A 32-bit implementation would be wrong here and a BigInt one must not be.
    const data = new Uint8Array(REGION_SIZE).fill(0xff);
    const words = BigInt(REGION_SIZE / 8);
    const expected = (BigInt(REGION_SIZE) + 2n * words * ((1n << 64n) - 1n)) & ((1n << 64n) - 1n);
    assert.equal(spqh1Bytes(data), expected.toString(16).padStart(16, '0'));
});

test('a region offset inside a larger buffer is read from the right place', () => {
    // subarray() returns a view with a byteOffset; a DataView built on the wrong base would
    // silently hash the wrong bytes, and nothing else in these tests would notice.
    const whole = makeData(200000);
    const n = REGION_SIZE;
    assert.equal(
        spqh1FromRegions(whole.length, whole.subarray(0, n), whole.subarray(whole.length - n)),
        'e19d5212c9812cd6',
    );
});

/**
 * The browser implementation of the fork, transcribed.
 *
 * It computed the same hash with two 32-bit halves because its build targeted an ES level
 * without BigInt. Keeping it here as a second, independent arithmetic path turns every case
 * below into a differential test: two different ways of carrying between words have to agree.
 */
function spqh1InHalves(size: number, head: Uint8Array, tail: Uint8Array): string {
    const TWO_32 = 4294967296;
    let hi = Math.floor(size / TWO_32) % TWO_32;
    let lo = size % TWO_32;
    const addWords = (wordLo: number, wordHi: number): void => {
        const sumLo = lo + wordLo;
        const carry = sumLo >= TWO_32 ? 1 : 0;
        lo = sumLo - carry * TWO_32;
        hi = (hi + wordHi + carry) % TWO_32;
    };
    const addRegion = (bytes: Uint8Array): void => {
        for (let i = 0; i < bytes.length; i += 8) {
            let wordLo = 0;
            let wordHi = 0;
            for (let b = 0; b < 4; b++) {
                if (i + b < bytes.length) wordLo += (bytes[i + b] as number) * 2 ** (8 * b);
            }
            for (let b = 0; b < 4; b++) {
                if (i + 4 + b < bytes.length) wordHi += (bytes[i + 4 + b] as number) * 2 ** (8 * b);
            }
            addWords(wordLo, wordHi);
        }
    };
    addRegion(head);
    addRegion(tail);
    const hex8 = (n: number): string => n.toString(16).padStart(8, '0');
    return hex8(hi) + hex8(lo);
}

test('agrees with the browser implementation over random files', () => {
    // A fixed seed: a failure has to come back the same way on the next run.
    let state = 0x9e3779b9;
    const nextByte = (): number => {
        state = (state * 1103515245 + 12345) & 0x7fffffff;
        return (state >>> 16) & 0xff;
    };
    const sizes = [0, 1, 3, 8, 9, 15, 16, 255, 4097, REGION_SIZE - 3, REGION_SIZE, REGION_SIZE * 2 + 5, 199999];
    for (const size of sizes) {
        const data = new Uint8Array(size);
        for (let i = 0; i < size; i++) data[i] = nextByte();
        const n = Math.min(REGION_SIZE, size);
        assert.equal(
            spqh1Bytes(data),
            spqh1InHalves(size, data.subarray(0, n), data.subarray(size - n)),
            `size ${size}`,
        );
    }
});
