//! SPFP1 audio features and their correlation.
//!
//! SPFP1 reduces mono 8 kHz PCM to one number per 25 ms frame: the change in log energy from
//! the previous frame. Two recordings of the same film — different rips, different codecs,
//! different loudness — keep the same shape of loudness over time, so correlating these
//! features recovers both the time offset and the time scale between the two copies.
//!
//! The crate is pure arithmetic: no clock, no I/O, no allocation beyond the vectors it
//! returns. The coordinator never computes features (its members send them already
//! computed); it only correlates them.

pub mod correlate;

pub use correlate::{CorrelationMatch, correlate};

/// The algorithm identifier that travels on the wire.
pub const ALGORITHM_ID: &str = "SPFP1";

/// The PCM sample rate the features are computed from, in Hz.
pub const SAMPLE_RATE: usize = 8000;

/// PCM samples per frame, which is also the hop: frames do not overlap.
pub const FRAME_SIZE: usize = 200;

/// Feature frames per second.
pub const FRAME_RATE: usize = SAMPLE_RATE / FRAME_SIZE;

/// The duration of one frame in ticks, where 10 000 ticks is a millisecond.
pub const FRAME_TICKS: i64 = 10_000_000 / FRAME_RATE as i64;

/// Per-frame log energies, `e[i] = log10(1e-9 + mean(x²))`.
///
/// An incomplete tail frame is dropped, so the result holds `pcm.len() / FRAME_SIZE` values.
#[must_use]
pub fn energies(pcm: &[f32]) -> Vec<f32> {
    pcm.chunks_exact(FRAME_SIZE)
        .map(|frame| {
            let sum: f64 = frame.iter().map(|&v| f64::from(v) * f64::from(v)).sum();
            (1e-9 + sum / FRAME_SIZE as f64).log10() as f32
        })
        .collect()
}

/// Turns log energies into SPFP1 features: `d[0] = 0`, `d[i] = e[i] − e[i−1]`.
#[must_use]
pub fn features_from_energies(energies: &[f32]) -> Vec<f32> {
    let mut out = vec![0.0; energies.len()];
    for i in 1..energies.len() {
        out[i] = energies[i] - energies[i - 1];
    }
    out
}

/// Computes SPFP1 features from mono PCM at 8 kHz: 40 values per second.
#[must_use]
pub fn features(pcm: &[f32]) -> Vec<f32> {
    features_from_energies(&energies(pcm))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f64::consts::TAU;

    /// The spec's test vector: a 440 Hz tone under a 0.5 Hz amplitude envelope, two seconds of it.
    fn vector_pcm() -> Vec<f32> {
        (0..16_000)
            .map(|n| {
                let t = f64::from(n) / SAMPLE_RATE as f64;
                let carrier = (TAU * 440.0 * t).sin();
                let envelope = 0.5 + 0.5 * (TAU * 0.5 * t).sin();
                (carrier * envelope) as f32
            })
            .collect()
    }

    #[test]
    fn matches_the_spec_vector() {
        let d = features(&vector_pcm());

        assert_eq!(d.len(), 80, "two seconds at 40 frames a second");

        let expected = [0.0, 0.063_031, 0.058_239, 0.053_757, 0.049_544, 0.045_565];
        for (i, want) in expected.iter().enumerate() {
            assert!(
                (f64::from(d[i]) - want).abs() < 1e-4,
                "d[{i}] = {}, expected {want}",
                d[i]
            );
        }

        assert!(
            (f64::from(d[40]) + 0.068_184).abs() < 1e-4,
            "d[40] = {}, expected -0.068184",
            d[40]
        );

        let total: f64 = d.iter().map(|v| f64::from(v.abs())).sum();
        assert!(
            (total - 12.574_281).abs() < 1e-4,
            "sum of |d| = {total}, expected 12.574281"
        );
    }

    #[test]
    fn drops_the_incomplete_tail_frame() {
        assert_eq!(features(&vec![0.0; FRAME_SIZE * 3 + 7]).len(), 3);
        // Compared rather than asserted empty, so a failure says how many frames came back.
        assert_eq!(features(&[0.0; 10]).len(), 0);
    }

    #[test]
    fn silence_has_no_shape() {
        let d = features(&vec![0.0; SAMPLE_RATE]);
        assert!(d.iter().all(|&v| v == 0.0), "silence yields no deltas");
    }

    #[test]
    fn the_first_feature_is_always_zero() {
        let d = features(&vector_pcm());
        assert_eq!(d[0], 0.0, "there is no frame before the first one");
    }
}
