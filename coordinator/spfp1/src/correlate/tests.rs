//! Ported from Jellyfin's `FeatureCorrelatorTests`.
//!
//! Every assertion here is a *property* — "it recovers the mapping to within 10 ms", "it refuses
//! what does not match" — and not a golden value copied from the C#. It cannot be a golden value:
//! `System.Random` is not portable, so the carrier noise and the envelope below come from a PCG32
//! written for these tests and differ from the C# ones. A different carrier is therefore fine and
//! expected. Relaxing a tolerance to make a test pass is not: the 10 ms, the 0.5 peak and the
//! 1.15 ratio are the contract this algorithm exists to meet.

use super::{CANDIDATE_SCALES, CorrelationMatch, correlate, dot, resample};
use crate::{FRAME_RATE, FRAME_TICKS, SAMPLE_RATE, features};
use std::sync::LazyLock;

/// Ticks in a second, as in .NET's `TimeSpan.TicksPerSecond`.
const TICKS_PER_SECOND: i64 = 10_000_000;

const WINDOW_START_SECONDS: f64 = 100.0;
const WINDOW_SECONDS: f64 = 210.0;
const LOCAL_START_SECONDS: f64 = 150.0;

/// A small deterministic PRNG, so the test audio is the same on every machine and every run.
struct Pcg32 {
    state: u64,
    increment: u64,
}

impl Pcg32 {
    fn new(seed: u64) -> Self {
        let mut rng = Self {
            state: 0,
            increment: (seed << 1) | 1,
        };
        rng.next_u32();
        rng.state = rng.state.wrapping_add(0x853c_49e6_748f_ea9b);
        rng.next_u32();
        rng
    }

    fn next_u32(&mut self) -> u32 {
        let old = self.state;
        self.state = old
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(self.increment);
        let xorshifted = (((old >> 18) ^ old) >> 27) as u32;
        let rotation = (old >> 59) as u32;
        xorshifted.rotate_right(rotation)
    }

    /// A value in `[0, 1)`, like `System.Random.NextDouble`.
    fn next_f64(&mut self) -> f64 {
        f64::from(self.next_u32()) / 4_294_967_296.0
    }

    /// A value in `[low, high)`, like `System.Random.Next(low, high)`.
    fn next_range(&mut self, low: i32, high: i32) -> i32 {
        low + (self.next_f64() * f64::from(high - low)) as i32
    }
}

/// Deterministic speech-like test audio: white noise shaped by a random piecewise envelope of
/// bursts and pauses.
struct SyntheticAudio {
    envelope: Vec<f32>,
}

impl SyntheticAudio {
    const ENVELOPE_RATE: usize = 1000;

    fn new(seconds: f64, seed: u64) -> Self {
        let mut rng = Pcg32::new(seed);
        let mut envelope = vec![0.0f32; (seconds * Self::ENVELOPE_RATE as f64) as usize + 2];
        let length = envelope.len();
        let mut position = 0;
        let mut level = 0.0;
        while position < length {
            let burst = rng.next_range(40, 450);
            let target = if rng.next_f64() < 0.25 {
                0.002
            } else {
                10f64.powf(-rng.next_f64() * 2.0)
            };
            let ramp = f64::from(burst.min(10));
            let mut i = 0;
            while i < burst && position < length {
                let t = (f64::from(i) / ramp).min(1.0);
                envelope[position] = (level + ((target - level) * t)) as f32;
                i += 1;
                position += 1;
            }

            level = target;
        }

        Self { envelope }
    }

    /// The envelope at content time `t` seconds.
    fn envelope_at(&self, t: f64) -> f64 {
        if t < 0.0 {
            return 0.0;
        }

        let x = t * Self::ENVELOPE_RATE as f64;
        let i = x as usize;
        if i >= self.envelope.len() - 1 {
            return 0.0;
        }

        let frac = x - i as f64;
        f64::from(self.envelope[i])
            + ((f64::from(self.envelope[i + 1]) - f64::from(self.envelope[i])) * frac)
    }

    /// Renders PCM where local time `t` plays content time `t · scale + offset_seconds`.
    ///
    /// `noise_seed` is the carrier seed: different seeds emulate different encodes of the same
    /// film, which is the whole point of correlating envelopes rather than samples.
    fn render(
        &self,
        sample_rate: usize,
        local_start: f64,
        seconds: f64,
        scale: f64,
        offset_seconds: f64,
        noise_seed: u64,
    ) -> Vec<f32> {
        let mut rng = Pcg32::new(noise_seed);
        let count = (seconds * sample_rate as f64) as usize;
        (0..count)
            .map(|n| {
                let local = local_start + (n as f64 / sample_rate as f64);
                let noise = (rng.next_f64() * 2.0) - 1.0;
                (0.8 * noise * self.envelope_at((local * scale) + offset_seconds)) as f32
            })
            .collect()
    }
}

/// Four hundred seconds of film, rendered once for every case.
static AUDIO: LazyLock<SyntheticAudio> = LazyLock::new(|| SyntheticAudio::new(400.0, 42));

/// The reference window: 210 s of content starting at 100 s, carrier seed 1.
static REFERENCE: LazyLock<Vec<f32>> = LazyLock::new(|| {
    features(&AUDIO.render(
        SAMPLE_RATE,
        WINDOW_START_SECONDS,
        WINDOW_SECONDS,
        1.0,
        0.0,
        1,
    ))
});

/// Maps a match to `offset_ticks` so that `content_ticks = local_ticks · scale + offset_ticks`,
/// as `AudioAlignmentService.ComputeOffsetTicks` does.
fn compute_offset_ticks(
    window_start_frame: i64,
    match_start_frame: f64,
    scale: f64,
    local_start_ticks: i64,
) -> i64 {
    let content_start = (window_start_frame as f64 + match_start_frame) * FRAME_TICKS as f64;
    (content_start - (local_start_ticks as f64 * scale)).round_ties_even() as i64
}

/// The error, in ms, of the found mapping at local time `local_seconds`.
fn mapping_error_ms(
    local_seconds: f64,
    scale: f64,
    offset_seconds: f64,
    found_scale: f64,
    found_offset_ticks: i64,
) -> f64 {
    let expected = (local_seconds * scale) + offset_seconds;
    let actual =
        (local_seconds * found_scale) + (found_offset_ticks as f64 / TICKS_PER_SECOND as f64);
    (actual - expected).abs() * 1000.0
}

/// Renders a 30 s sample from a *different* carrier seed than the reference, correlates it, and
/// checks that the recovered mapping is right to within 10 ms both where the sample sits and an
/// hour later — an hour later is what catches a scale that is off by a hair.
fn recovers(scale: f64, offset_seconds: f64) {
    let sample = features(&AUDIO.render(
        SAMPLE_RATE,
        LOCAL_START_SECONDS,
        30.0,
        scale,
        offset_seconds,
        2,
    ));
    assert_eq!(sample.len(), 1200, "30 s at 40 frames a second");

    let m = correlate(&sample, &REFERENCE, &CANDIDATE_SCALES);

    assert!(m.success, "ncc={} ratio={}", m.ncc, m.peak_ratio);
    assert!(
        (m.scale - scale).abs() < 1e-9,
        "scale {scale}: found {}",
        m.scale
    );

    let offset = compute_offset_ticks(
        (WINDOW_START_SECONDS * FRAME_RATE as f64) as i64,
        m.start_frame,
        m.scale,
        (LOCAL_START_SECONDS * TICKS_PER_SECOND as f64) as i64,
    );
    let here = mapping_error_ms(LOCAL_START_SECONDS, scale, offset_seconds, m.scale, offset);
    let an_hour_later = mapping_error_ms(
        LOCAL_START_SECONDS + 3600.0,
        scale,
        offset_seconds,
        m.scale,
        offset,
    );
    let error_ms = here.max(an_hour_later);

    assert!(
        error_ms < 10.0,
        "mapping error {error_ms} ms (scale {}, ncc {}, ratio {})",
        m.scale,
        m.ncc,
        m.peak_ratio
    );
}

#[test]
fn recovers_a_late_offset_at_unity() {
    recovers(1.0, 3.25);
}

#[test]
fn recovers_an_early_offset_at_unity() {
    recovers(1.0, -40.3);
}

#[test]
fn recovers_a_pal_speedup() {
    recovers(25.0 / 23.976, -5.0);
}

#[test]
fn recovers_a_pal_slowdown() {
    recovers(23.976 / 25.0, 10.01);
}

#[test]
fn recovers_a_film_to_pal_slowdown() {
    recovers(24.0 / 25.0, 12.5);
}

#[test]
fn recovers_an_ntsc_pulldown() {
    recovers(24.0 / 23.976, 0.0125);
}

#[test]
fn rejects_unrelated_audio() {
    let other = SyntheticAudio::new(100.0, 1234);
    let sample = features(&other.render(SAMPLE_RATE, 10.0, 30.0, 1.0, 0.0, 3));

    let m = correlate(&sample, &REFERENCE, &CANDIDATE_SCALES);

    assert!(!m.success, "ncc={} ratio={}", m.ncc, m.peak_ratio);
}

#[test]
fn rejects_silence() {
    let m = correlate(&[0.0; 1200], &REFERENCE, &CANDIDATE_SCALES);

    assert!(!m.success, "ncc={} ratio={}", m.ncc, m.peak_ratio);
}

#[test]
fn rejects_periodic_ambiguity() {
    // A strictly periodic envelope (period 2 s) matches equally well at many lags.
    let reference = features(&periodic(120, 5));
    let sample = features(&periodic(30, 6));

    let m = correlate(&sample, &reference, &CANDIDATE_SCALES);

    assert!(!m.success, "ncc={} ratio={}", m.ncc, m.peak_ratio);
}

#[test]
fn no_match_when_the_reference_is_shorter_than_the_sample() {
    let m = correlate(&[0.0; 1200], &[0.0; 100], &CANDIDATE_SCALES);

    assert!(!m.success);
    assert_eq!(m, CorrelationMatch::NONE, "no curve had a single lag");
}

#[test]
fn resample_at_unity_keeps_the_deltas() {
    let deltas = [0.0, 1.0, -2.0, 3.0, 0.5];

    assert_eq!(resample(&deltas, 1.0), vec![1.0, -2.0, 3.0, 0.5]);
}

#[test]
fn dot_matches_a_scalar_sum() {
    // 1203 is not a multiple of 8, so both the lane loop and the scalar tail run.
    let mut rng = Pcg32::new(9);
    let mut a = vec![0.0f32; 1203];
    let mut b = vec![0.0f32; 1203];
    let mut expected = 0.0;
    for (x, y) in a.iter_mut().zip(b.iter_mut()) {
        *x = rng.next_f64() as f32;
        *y = rng.next_f64() as f32;
        expected += f64::from(*x * *y);
    }

    assert!(
        (dot(&a, &b) - expected).abs() < 0.005,
        "dot {} vs scalar {expected}",
        dot(&a, &b)
    );
}

/// A property of our own: a sample that *is* a prefix of the reference must be found at frame 0.
#[test]
fn finds_a_sample_the_reference_contains_verbatim() {
    let audio = SyntheticAudio::new(80.0, 7);
    let reference = features(&audio.render(SAMPLE_RATE, 0.0, 60.0, 1.0, 0.0, 11));
    let sample = features(&audio.render(SAMPLE_RATE, 0.0, 30.0, 1.0, 0.0, 11));
    assert_eq!(
        sample[..],
        reference[..sample.len()],
        "same PCM, same bytes"
    );

    let m = correlate(&sample, &reference, &CANDIDATE_SCALES);

    assert!(m.success, "ncc={} ratio={}", m.ncc, m.peak_ratio);
    assert!((m.scale - 1.0).abs() < 1e-9, "scale {}", m.scale);
    assert!(
        m.start_frame.abs() <= 1.0,
        "start frame {} should be within a frame of 0",
        m.start_frame
    );
}

/// A property of our own: degenerate samples give up instead of panicking.
#[test]
fn a_sample_too_short_to_correlate_yields_none() {
    assert_eq!(
        correlate(&[], &REFERENCE, &CANDIDATE_SCALES),
        CorrelationMatch::NONE
    );
    assert_eq!(
        correlate(&[0.5], &REFERENCE, &CANDIDATE_SCALES),
        CorrelationMatch::NONE
    );
    assert_eq!(
        correlate(&[], &[], &CANDIDATE_SCALES),
        CorrelationMatch::NONE
    );
}

/// Noise under an envelope that repeats exactly every two seconds.
fn periodic(seconds: usize, seed: u64) -> Vec<f32> {
    let mut rng = Pcg32::new(seed);
    (0..SAMPLE_RATE * seconds)
        .map(|n| {
            let t = n as f64 / SAMPLE_RATE as f64;
            let level = if t % 2.0 < 0.5 { 1.0 } else { 0.05 };
            (((rng.next_f64() * 2.0) - 1.0) * level) as f32
        })
        .collect()
}
