/**
 * SPFP1 audio features.
 *
 * One number per 25 ms frame: the change in log energy from the frame before it. Two rips of
 * the same film keep the same shape of loudness over time whatever their codec or their
 * loudness, so correlating these recovers both the offset and the time scale between them.
 *
 * `coordinator/spfp1/src/lib.rs` is the normative implementation and this is a port of it,
 * down to the order of the arithmetic: the sum of squares accumulates in f64, the energies and
 * the deltas are stored as f32. `test/spfp1.test.ts` checks the output of this file against
 * the output of that Rust, byte for byte, over the spec's vector and over noise.
 *
 * The coordinator never computes features. Members do, which is this file.
 */

/** The algorithm identifier. */
export const ALGORITHM_ID = 'SPFP1';

/** The PCM sample rate the features are computed from, in Hz. */
export const SAMPLE_RATE = 8000;

/** PCM samples per frame, which is also the hop: frames do not overlap. */
export const FRAME_SIZE = 200;

/** Feature frames per second. */
export const FRAME_RATE = SAMPLE_RATE / FRAME_SIZE;

/** The duration of one frame in ticks. */
export const FRAME_TICKS = 10_000_000 / FRAME_RATE;

/** The log energy of one frame: `log10(1e-9 + mean(x²))`, rounded to f32 as the Rust stores it. */
function energyOf(pcm: Float32Array, from: number): number {
    let sum = 0;
    for (let j = from; j < from + FRAME_SIZE; j++) {
        const v = pcm[j] as number;
        sum += v * v;
    }
    return Math.fround(Math.log10(1e-9 + sum / FRAME_SIZE));
}

/**
 * Per-frame log energies. An incomplete tail frame is dropped, so the result holds
 * `floor(pcm.length / FRAME_SIZE)` values.
 */
export function energies(pcm: Float32Array): Float32Array {
    const frames = Math.floor(pcm.length / FRAME_SIZE);
    const out = new Float32Array(frames);
    for (let i = 0; i < frames; i++) out[i] = energyOf(pcm, i * FRAME_SIZE);
    return out;
}

/** Turns log energies into features: `d[0] = 0`, `d[i] = e[i] − e[i−1]`. */
export function featuresFromEnergies(e: Float32Array): Float32Array {
    const out = new Float32Array(e.length);
    for (let i = 1; i < e.length; i++) out[i] = (e[i] as number) - (e[i - 1] as number);
    return out;
}

/** Features from mono PCM at 8 kHz: 40 values per second. */
export function features(pcm: Float32Array): Float32Array {
    return featuresFromEnergies(energies(pcm));
}

/**
 * The same thing, over PCM that arrives a chunk at a time.
 *
 * A two-hour film is 3.5 GB of 8 kHz float PCM; the whole-file feature track has to be computed
 * while ffmpeg is still writing, not after. Frames do not overlap, so all this needs to carry
 * between chunks is the tail of an unfinished frame and the previous frame's energy — and the
 * result is identical to {@link features} over the concatenation, which is a property worth
 * testing rather than asserting.
 */
export class Spfp1Stream {
    private readonly carry = new Float32Array(FRAME_SIZE);
    private carried = 0;
    private previous: number | null = null;
    private readonly out: number[] = [];

    /** Feeds PCM. Returns the features produced by this chunk, which are also accumulated. */
    push(pcm: Float32Array): Float32Array {
        const produced: number[] = [];
        let at = 0;

        if (this.carried > 0) {
            const want = Math.min(FRAME_SIZE - this.carried, pcm.length);
            this.carry.set(pcm.subarray(0, want), this.carried);
            this.carried += want;
            at = want;
            if (this.carried < FRAME_SIZE) return new Float32Array(0);
            produced.push(this.delta(energyOf(this.carry, 0)));
            this.carried = 0;
        }

        const whole = Math.floor((pcm.length - at) / FRAME_SIZE);
        for (let i = 0; i < whole; i++) {
            produced.push(this.delta(energyOf(pcm, at + i * FRAME_SIZE)));
        }
        at += whole * FRAME_SIZE;

        const rest = pcm.length - at;
        if (rest > 0) {
            this.carry.set(pcm.subarray(at), 0);
            this.carried = rest;
        }

        for (const v of produced) this.out.push(v);
        return Float32Array.from(produced);
    }

    /** Everything produced so far. An unfinished tail frame is dropped, as in {@link features}. */
    finish(): Float32Array {
        return Float32Array.from(this.out);
    }

    /** How many feature frames have been produced. */
    get length(): number {
        return this.out.length;
    }

    private delta(energy: number): number {
        const d = this.previous === null ? 0 : Math.fround(energy - this.previous);
        this.previous = energy;
        return d;
    }
}
