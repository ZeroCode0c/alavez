//! How steady a member is, as one number, and how much drift it is allowed.
//!
//! The score decides who keeps the time for the room. It is shown to everybody, because an
//! election nobody can explain looks like the room picking favourites.
//!
//! **Four of the original seven terms are gone, and not by trimming.** The fork's formula
//! added 30 for playing a local file against 15 for streaming, 20 for running mpv against 0
//! for a browser, and 5 each for supporting playback rate and precise seeking. Here every
//! member plays a local file in mpv, which does both, so all four terms were the same for
//! everybody and ranked nobody. What is left is the part that actually varies: the network,
//! the buffer, the battery and whether the copy has been measured.

use crate::source::SourceState;
use proto::Metrics;

/// The jitter assumed for a member that has not reported yet.
pub const DEFAULT_JITTER_MS: f64 = 50.0;

/// What an unmeasured copy costs: it can keep the time, but only if nobody better can.
pub const NEEDS_ALIGNMENT_PENALTY: f64 = 25.0;

/// The least drift any member is held to.
pub const MIN_TOLERANCE_MS: f64 = 150.0;

/// The most drift any member is allowed, however bad its network.
pub const MAX_TOLERANCE_MS: f64 = 1500.0;

/// The longest the room will hold a start for its slowest member.
///
/// The formula this is ported from waits for the 95th percentile of the round trips, which was
/// written for groups larger than this will ever have: with nineteen members or fewer,
/// `ceil(0.95 · n) = n`, so the "percentile" is simply the worst member. Uncapped, somebody on
/// a nine-second link would hold everybody for eleven seconds, and *nobody blocks anybody* is
/// not a principle that survives being inconvenient. Past this the straggler starts late and
/// the drift correction brings them in.
pub const MAX_START_DELAY_MS: i64 = 2_000;

/// Keeps a reported measurement inside the believable.
///
/// A client that reports a negative round trip, an infinity or a NaN is mistaken rather than
/// malicious, and either way the arithmetic downstream must not inherit it.
#[must_use]
pub fn sanitize(value: f64) -> f64 {
    if value.is_finite() {
        value.clamp(0.0, 10_000.0)
    } else {
        0.0
    }
}

/// How steady a member is. Higher is better; it can go negative on a bad enough line.
#[must_use]
pub fn score(metrics: Option<&Metrics>, source: &SourceState, default_ping_ms: f64) -> f64 {
    let (rtt, jitter, buffering, battery) = match metrics {
        Some(m) => (
            sanitize(m.rtt_ms),
            sanitize(m.jitter_ms),
            f64::from(m.buffering_events),
            m.on_battery,
        ),
        None => (sanitize(default_ping_ms), DEFAULT_JITTER_MS, 0.0, false),
    };

    let mut score = 100.0 - 0.25 * rtt - jitter - 8.0 * buffering;

    if battery {
        score -= 10.0;
    }

    if matches!(
        source,
        SourceState::NeedsAlignment { .. } | SourceState::Aligning { .. }
    ) {
        score -= NEEDS_ALIGNMENT_PENALTY;
    }

    score
}

/// How far this member may drift before the room corrects it, in milliseconds.
///
/// A member on a jittery line is given more room rather than being yanked about: correcting
/// somebody by less than their own measurement error only makes the picture stutter.
#[must_use]
pub fn tolerance_ms(metrics: Option<&Metrics>, default_ping_ms: f64) -> f64 {
    let (rtt, jitter) = match metrics {
        Some(m) => (sanitize(m.rtt_ms), sanitize(m.jitter_ms)),
        None => (sanitize(default_ping_ms), DEFAULT_JITTER_MS),
    };
    (150.0 + 2.0 * jitter + 0.25 * rtt).clamp(MIN_TOLERANCE_MS, MAX_TOLERANCE_MS)
}

/// How long to wait before a start takes effect, so the slowest member still makes it —
/// unless being slow enough would mean holding the room, in which case it does not.
#[must_use]
pub fn start_delay_ms(rtts_ms: &[f64], default_ping_ms: i64) -> i64 {
    let sanitized: Vec<f64> = rtts_ms.iter().copied().map(sanitize).collect();
    let p95 = percentile(&sanitized, 0.95);
    default_ping_ms
        .max((1.2 * p95 + 100.0).ceil() as i64)
        .min(MAX_START_DELAY_MS.max(default_ping_ms))
}

/// The nearest-rank percentile: the value at `ceil(p · n)`, counting from one.
#[must_use]
pub fn percentile(values: &[f64], percentile: f64) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    let rank = (percentile * sorted.len() as f64).ceil() as usize;
    sorted[rank.saturating_sub(1).min(sorted.len() - 1)]
}

#[cfg(test)]
mod tests {
    use super::*;
    use proto::SourceMap;

    fn metrics(rtt: f64, jitter: f64, buffering: u32, battery: bool) -> Metrics {
        Metrics {
            rtt_ms: rtt,
            jitter_ms: jitter,
            buffering_events: buffering,
            on_battery: battery,
            drift_ms: 0.0,
        }
    }

    #[test]
    fn a_quiet_wired_machine_scores_near_a_hundred() {
        let m = metrics(8.0, 1.0, 0, false);
        let s = score(Some(&m), &SourceState::Exact, 100.0);
        assert!((s - 97.0).abs() < 1e-9, "100 − 2 − 1 = 97, got {s}");
    }

    #[test]
    fn every_term_pulls_the_way_it_should() {
        let base = score(
            Some(&metrics(8.0, 1.0, 0, false)),
            &SourceState::Exact,
            100.0,
        );

        let worse_rtt = score(
            Some(&metrics(80.0, 1.0, 0, false)),
            &SourceState::Exact,
            100.0,
        );
        let worse_jitter = score(
            Some(&metrics(8.0, 20.0, 0, false)),
            &SourceState::Exact,
            100.0,
        );
        let buffering = score(
            Some(&metrics(8.0, 1.0, 2, false)),
            &SourceState::Exact,
            100.0,
        );
        let battery = score(
            Some(&metrics(8.0, 1.0, 0, true)),
            &SourceState::Exact,
            100.0,
        );

        assert!(worse_rtt < base);
        assert!(worse_jitter < base);
        assert!(buffering < base);
        assert!((base - battery - 10.0).abs() < 1e-9);
    }

    #[test]
    fn jitter_costs_four_times_what_latency_does() {
        // A steady slow line keeps the time better than a fast erratic one, which is the whole
        // reason the two are weighted differently.
        let slow_and_steady = score(
            Some(&metrics(120.0, 2.0, 0, false)),
            &SourceState::Exact,
            100.0,
        );
        let fast_and_erratic = score(
            Some(&metrics(20.0, 40.0, 0, false)),
            &SourceState::Exact,
            100.0,
        );
        assert!(
            slow_and_steady > fast_and_erratic,
            "steady {slow_and_steady} should beat erratic {fast_and_erratic}"
        );
    }

    #[test]
    fn an_unmeasured_copy_is_a_last_resort() {
        let m = metrics(8.0, 1.0, 0, false);
        let measured = score(Some(&m), &SourceState::Exact, 100.0);
        let unmeasured = score(
            Some(&m),
            &SourceState::NeedsAlignment {
                map: SourceMap::IDENTITY,
                attempts: 0,
            },
            100.0,
        );
        assert!((measured - unmeasured - NEEDS_ALIGNMENT_PENALTY).abs() < 1e-9);
    }

    #[test]
    fn a_member_that_has_not_reported_is_guessed_at_not_excluded() {
        let s = score(None, &SourceState::Exact, 40.0);
        assert!((s - 40.0).abs() < 1e-9, "100 − 10 − 50 = 40, got {s}");
    }

    #[test]
    fn nonsense_measurements_do_not_poison_the_arithmetic() {
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -5.0, 1e12] {
            let s = score(
                Some(&metrics(bad, bad, 0, false)),
                &SourceState::Exact,
                100.0,
            );
            assert!(s.is_finite(), "{bad} produced {s}");
            let t = tolerance_ms(Some(&metrics(bad, bad, 0, false)), 100.0);
            assert!(
                (MIN_TOLERANCE_MS..=MAX_TOLERANCE_MS).contains(&t),
                "{bad} produced {t}"
            );
        }
    }

    #[test]
    fn tolerance_stays_inside_its_bounds() {
        assert!((tolerance_ms(Some(&metrics(0.0, 0.0, 0, false)), 0.0) - 150.0).abs() < 1e-9);
        assert!(
            (tolerance_ms(Some(&metrics(9999.0, 9999.0, 0, false)), 0.0) - 1500.0).abs() < 1e-9
        );
    }

    #[test]
    fn the_start_delay_accommodates_a_straggler() {
        // In a room this size the 95th percentile is just the worst member, so the delay is
        // 1.2 × 900 + 100. That is a second and a bit, which is worth waiting.
        let delay = start_delay_ms(&[20.0, 22.0, 25.0, 900.0], 100);
        assert_eq!(delay, 1_180);
        assert!(delay >= 100, "never below the default ping");
    }

    #[test]
    fn but_nobody_gets_to_hold_the_room() {
        // Uncapped this would be 1.2 × 9000 + 100 = eleven seconds of everybody waiting.
        let delay = start_delay_ms(&[20.0, 22.0, 25.0, 9_000.0], 100);
        assert_eq!(delay, MAX_START_DELAY_MS);
    }

    #[test]
    fn a_room_of_one_still_starts() {
        assert_eq!(start_delay_ms(&[], 100), 100);
        assert_eq!(start_delay_ms(&[15.0], 100), 118);
    }

    #[test]
    fn the_percentile_is_nearest_rank() {
        assert!((percentile(&[1.0, 2.0, 3.0, 4.0], 0.95) - 4.0).abs() < 1e-9);
        assert!((percentile(&[], 0.95)).abs() < 1e-9);
        assert!((percentile(&[7.0], 0.5) - 7.0).abs() < 1e-9);
    }

    #[test]
    fn an_incompatible_copy_is_scored_but_cannot_lead() {
        // Scoring it is harmless; the election asks `can_lead`, which is a different question.
        let state = SourceState::Incompatible {
            reason: crate::source::IncompatibleReason::DurationMismatch,
        };
        assert!(score(None, &state, 20.0).is_finite());
        assert!(!state.can_lead());
    }
}
