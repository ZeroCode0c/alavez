/**
 * SPFP1 against the normative Rust.
 *
 * `test/spfp1-vectors.json` holds what `coordinator/spfp1` produced for the two signals in
 * `test/pcm-fixtures.ts`; these tests ask for bit-for-bit agreement, not for closeness, which
 * is the only tolerance worth having when both sides claim to be the same algorithm. The
 * spec's own numbers are checked separately, so a fixture regenerated from a broken Rust
 * would still be caught.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
    FRAME_RATE,
    FRAME_SIZE,
    FRAME_TICKS,
    Spfp1Stream,
    energies,
    features,
} from '../src/features/spfp1.ts';
import { noisyPcm, toneWithEnvelope } from './pcm-fixtures.ts';

const VECTORS = JSON.parse(
    readFileSync(new URL('./spfp1-vectors.json', import.meta.url), 'utf8'),
) as Record<string, string>;

function fromBase64(b64: string): Float32Array {
    const bytes = Buffer.from(b64, 'base64');
    const out = new Float32Array(bytes.length / 4);
    for (let i = 0; i < out.length; i++) out[i] = bytes.readFloatLE(i * 4);
    return out;
}

function assertIdentical(got: Float32Array, want: Float32Array, what: string): void {
    assert.equal(got.length, want.length, `${what}: lengths differ`);
    for (let i = 0; i < want.length; i++) {
        assert.equal(
            got[i],
            want[i],
            `${what}: feature ${i} is ${got[i]}, the Rust says ${want[i]}`,
        );
    }
}

test('agrees with the Rust bit for bit on the spec vector', () => {
    assertIdentical(features(toneWithEnvelope()), fromBase64(VECTORS.toneWithEnvelope as string), 'tone');
});

test('agrees with the Rust bit for bit on noise with bursts and silence', () => {
    assertIdentical(features(noisyPcm()), fromBase64(VECTORS.noisyPcm as string), 'noise');
});

test("matches the spec's own numbers, so a wrong fixture would not pass unnoticed", () => {
    const d = features(toneWithEnvelope());
    assert.equal(d.length, 80, 'two seconds at forty frames a second');
    const expected = [0, 0.063031, 0.058239, 0.053757, 0.049544, 0.045565];
    expected.forEach((want, i) => {
        assert.ok(Math.abs((d[i] as number) - want) < 1e-4, `d[${i}] = ${d[i]}, expected ${want}`);
    });
    assert.ok(Math.abs((d[40] as number) + 0.068184) < 1e-4, `d[40] = ${d[40]}`);
    const total = d.reduce((sum, v) => sum + Math.abs(v), 0);
    assert.ok(Math.abs(total - 12.574281) < 1e-4, `sum of |d| = ${total}`);
});

test('the constants are the ones the protocol counts in', () => {
    assert.equal(FRAME_SIZE, 200);
    assert.equal(FRAME_RATE, 40);
    assert.equal(FRAME_TICKS, 250_000, 'one frame is 25 ms');
    assert.equal(30 * FRAME_RATE, 1200, 'a thirty second sample is 1 200 features');
});

test('the incomplete tail frame is dropped', () => {
    assert.equal(features(new Float32Array(FRAME_SIZE * 3 + 7)).length, 3);
    assert.equal(features(new Float32Array(10)).length, 0);
    assert.equal(features(new Float32Array(0)).length, 0);
});

test('silence has no shape and the first feature is always zero', () => {
    const d = features(new Float32Array(8000));
    assert.ok([...d].every(v => v === 0));
    assert.equal(features(toneWithEnvelope())[0], 0);
});

test('energies are the log of the mean square, not of the sum', () => {
    const pcm = new Float32Array(FRAME_SIZE).fill(1);
    assert.equal(energies(pcm)[0], Math.fround(Math.log10(1e-9 + 1)));
});

test('the streaming form produces exactly what the whole-array form does', () => {
    const pcm = noisyPcm();
    const whole = features(pcm);
    // Chunk sizes that land on a frame boundary, inside a frame, and far smaller than one.
    for (const chunk of [FRAME_SIZE, 1, 7, 199, 201, 1000, 4096, 40_000, 65_537]) {
        const stream = new Spfp1Stream();
        for (let at = 0; at < pcm.length; at += chunk) {
            stream.push(pcm.subarray(at, Math.min(at + chunk, pcm.length)));
        }
        assertIdentical(stream.finish(), whole, `chunked by ${chunk}`);
    }
});

test('the streaming form returns each chunk its own features as it goes', () => {
    const pcm = toneWithEnvelope();
    const stream = new Spfp1Stream();
    const pieces: number[] = [];
    for (let at = 0; at < pcm.length; at += 333) {
        for (const v of stream.push(pcm.subarray(at, Math.min(at + 333, pcm.length)))) pieces.push(v);
    }
    assertIdentical(Float32Array.from(pieces), stream.finish(), 'pieces against the whole');
    assertIdentical(stream.finish(), features(pcm), 'the whole against the array form');
});

test('a zero length chunk changes nothing', () => {
    const stream = new Spfp1Stream();
    assert.equal(stream.push(new Float32Array(0)).length, 0);
    stream.push(new Float32Array(FRAME_SIZE).fill(0.5));
    assert.equal(stream.push(new Float32Array(0)).length, 0);
    assert.equal(stream.length, 1);
});
