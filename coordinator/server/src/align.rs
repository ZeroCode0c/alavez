//! Turning a correlation into a mapping, off the room's own task.
//!
//! The room decides *that* a member should be measured; `spfp1` decides *whether* a measurement
//! is any good. What is left — and all that is here — is arithmetic: which part of the entry's
//! feature track to look in, and how a peak at some reference frame becomes
//! `content = local · scale + offset`.
//!
//! # Why a window
//!
//! A two-hour track is 288 000 features and a sample is 1 200, so correlating the sample
//! against the whole of it at seven candidate scales is about 2.4 billion multiply-adds — which
//! would be done once per member per ten minutes, for a position the member has already told
//! us. `docs/coordinator.md` §3 settles this: the search is the window of the track around the
//! expected position, ±90 s, which is the ~60 million operations the design budgets for. The
//! sample carries where on its own copy it starts, so "expected" is that position mapped
//! through whatever the member is using meanwhile — the identity, a shift they set by hand, or
//! the measurement that is now being refreshed.
//!
//! The constant lives here rather than in `core` because it is not a decision about a room: it
//! is how much of a buffer to read.

use proto::{ContentTicks, LocalTicks, SourceMap};
use spfp1::FRAME_TICKS;
use spfp1::correlate::{CANDIDATE_SCALES, correlate};
use std::ops::Range;
use std::sync::Arc;

/// How far either side of the expected position the track is searched, in feature frames.
///
/// Ninety seconds, as `docs/coordinator.md` §3 has it, and as the fork this replaces used.
pub const SEARCH_FRAMES: usize = 90 * spfp1::FRAME_RATE;

/// One measurement, with everything it needs and nothing it does not.
///
/// It owns its inputs, because it is handed to a blocking thread that must not be able to reach
/// anything a room holds. The buffers are shared rather than copied: a feature track is about a
/// megabyte and it is read, never written.
#[derive(Debug, Clone)]
pub struct Measurement {
    /// The member's features, on its own copy's time grid.
    pub sample: Arc<[f32]>,
    /// Where on its own copy the sample starts.
    pub local_start: LocalTicks,
    /// Where the sample's start is believed to land on the content timeline, which is the
    /// middle of the window that gets searched.
    pub expected: ContentTicks,
    /// The entry's feature track, on the content timeline.
    pub track: Arc<[f32]>,
}

impl Measurement {
    /// Correlates, and says how the member's copy maps onto the content timeline.
    ///
    /// `None` means the correlation was not reliable — periodic audio, silence, or two
    /// different films — and the room counts that as a failed attempt.
    #[must_use]
    pub fn run(&self) -> Option<(SourceMap, f64)> {
        let window = window(self.expected, self.sample.len(), self.track.len());
        let found = correlate(&self.sample, &self.track[window.clone()], &CANDIDATE_SCALES);
        if !found.success {
            return None;
        }

        // The peak is a frame of the window, so the window's own offset goes back on.
        let start = (window.start as f64 + found.start_frame) * FRAME_TICKS as f64;
        let offset = start - self.local_start.0 as f64 * found.scale;
        Some((
            SourceMap {
                scale: found.scale,
                offset: ContentTicks(offset.round() as i64),
            },
            found.ncc,
        ))
    }
}

/// The part of the track to search: the expected position, ±[`SEARCH_FRAMES`], with room for
/// the sample itself, kept inside the track.
///
/// A track shorter than the window is searched whole. A window that would hang off either end is
/// slid back inside rather than truncated, so a sample expected in the first minute is still
/// searched against a full window.
#[must_use]
pub fn window(expected: ContentTicks, sample: usize, track: usize) -> Range<usize> {
    let span = sample + 2 * SEARCH_FRAMES;
    if track <= span {
        return 0..track;
    }
    let centre = expected.0 / FRAME_TICKS;
    let start = (centre - SEARCH_FRAMES as i64).clamp(0, (track - span) as i64) as usize;
    start..start + span
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f64::consts::TAU;

    const SECOND: i64 = 10_000_000;

    /// Features of something with a shape no part of which repeats: a tone whose loudness is
    /// redrawn every frame from a fixed pseudo-random sequence.
    ///
    /// A periodic envelope would be the wrong fixture here, and not because it is unrealistic:
    /// it correlates nearly as well at the wrong lag as at the right one, which is exactly what
    /// `spfp1` refuses to call a match. Film audio does not repeat; this does not either.
    fn track_of(seconds: usize) -> Vec<f32> {
        let mut state = 0x2545_f491_4f6c_dd1d_u64;
        let mut gain = 0.0;
        let pcm: Vec<f32> = (0..seconds * spfp1::SAMPLE_RATE)
            .map(|n| {
                if n % spfp1::FRAME_SIZE == 0 {
                    state = state
                        .wrapping_mul(6_364_136_223_846_793_005)
                        .wrapping_add(1_442_695_040_888_963_407);
                    gain = 0.05 + 0.95 * ((state >> 40) as f64 / 16_777_216.0);
                }
                let t = n as f64 / spfp1::SAMPLE_RATE as f64;
                ((TAU * 440.0 * t).sin() * gain) as f32
            })
            .collect();
        spfp1::features(&pcm)
    }

    #[test]
    fn a_copy_that_starts_thirty_seconds_in_is_measured_as_such() {
        // The member's copy is the same content with half a minute of logos in front of it: its
        // local zero is content −30 s, so content = local + 30 s.
        let track: Arc<[f32]> = track_of(180).into();
        let shift = 30;
        let from = shift * spfp1::FRAME_RATE;
        let sample: Arc<[f32]> = track[from..from + 30 * spfp1::FRAME_RATE].into();

        let measured = Measurement {
            sample,
            local_start: LocalTicks(0),
            expected: ContentTicks(0),
            track,
        }
        .run();

        let (map, ncc) = measured.expect("the same audio correlates with itself");
        assert!(
            (map.scale - 1.0).abs() < 1e-9,
            "the same copy runs at the same rate"
        );
        let seconds = map.offset.0 / SECOND;
        assert!(
            (shift as i64 - 1..=shift as i64 + 1).contains(&seconds),
            "offset came out as {seconds}s, expected about {shift}s"
        );
        assert!(
            ncc > 0.9,
            "a copy of itself correlates nearly perfectly: {ncc}"
        );
    }

    #[test]
    fn unrelated_audio_is_not_forced_into_a_mapping() {
        let track: Arc<[f32]> = track_of(120).into();
        let sample: Arc<[f32]> = vec![0.0; 30 * spfp1::FRAME_RATE].into();

        let measured = Measurement {
            sample,
            local_start: LocalTicks(0),
            expected: ContentTicks(0),
            track,
        }
        .run();

        assert!(
            measured.is_none(),
            "silence matches everywhere, so it matches nothing"
        );
    }

    #[test]
    fn the_window_is_the_whole_track_when_the_track_is_short() {
        assert_eq!(window(ContentTicks(0), 1_200, 900), 0..900);
    }

    #[test]
    fn the_window_sits_around_where_the_sample_is_expected() {
        let hour = 3_600 * spfp1::FRAME_RATE;
        let at_minute_fifty = ContentTicks(50 * 60 * SECOND);
        let window = window(at_minute_fifty, 1_200, hour);

        // The window is not symmetric about the expected frame, and should not be: a sample
        // that *starts* ninety seconds late must still fit inside it, so its own length is
        // added at the far end.
        let expected = 50 * 60 * spfp1::FRAME_RATE;
        assert_eq!(window.start, expected - SEARCH_FRAMES);
        assert!(window.contains(&(expected + SEARCH_FRAMES + 1_199)));
        assert_eq!(window.len(), 1_200 + 2 * SEARCH_FRAMES);
    }

    #[test]
    fn a_window_at_the_very_start_is_slid_inside_rather_than_cut_short() {
        let hour = 3_600 * spfp1::FRAME_RATE;
        let window = window(ContentTicks(0), 1_200, hour);

        assert_eq!(window.start, 0);
        assert_eq!(
            window.len(),
            1_200 + 2 * SEARCH_FRAMES,
            "a full window all the same"
        );
    }
}
