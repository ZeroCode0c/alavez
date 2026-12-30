/**
 * The PCM the SPFP1 tests are run over.
 *
 * Both signals are generated here and nowhere else: `test/spfp1-vectors.json` holds the
 * features the Rust in `coordinator/spfp1` produced for *these* samples, so the fixture and
 * the test cannot drift apart through two different generators.
 */

const TAU = Math.PI * 2;

/** The spec's vector: a 440 Hz tone under a 0.5 Hz amplitude envelope, two seconds of it. */
export function toneWithEnvelope(sampleRate = 8000, samples = 16_000): Float32Array {
    const pcm = new Float32Array(samples);
    for (let n = 0; n < samples; n++) {
        const t = n / sampleRate;
        const carrier = Math.sin(TAU * 440 * t);
        const envelope = 0.5 + 0.5 * Math.sin(TAU * 0.5 * t);
        pcm[n] = Math.fround(carrier * envelope);
    }
    return pcm;
}

/**
 * Five seconds of something messier: noise with bursts and silences, which is what the energy
 * delta is actually asked to describe. A fixed multiplier, so a failure repeats.
 */
export function noisyPcm(samples = 40_000): Float32Array {
    const pcm = new Float32Array(samples);
    let state = 123456789;
    for (let n = 0; n < samples; n++) {
        state = (state * 1103515245 + 12345) & 0x7fffffff;
        const white = (state / 0x7fffffff) * 2 - 1;
        // Silence for a tenth of a second every half second, and a loud burst after it: both
        // make a big delta, in opposite directions.
        const phase = n % 4000;
        const gain = phase < 400 ? 0 : phase < 1200 ? 0.9 : 0.05;
        pcm[n] = Math.fround(white * gain);
    }
    return pcm;
}
