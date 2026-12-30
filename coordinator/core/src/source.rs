//! How one member's copy relates to one playlist entry.
//!
//! The state belongs to the pair, not to either side, so it is kept on the entry. A member
//! therefore cannot carry an opinion about an entry that has been removed, and removing an
//! entry takes every opinion about it with it.

use proto::room::Holding;
use proto::{ContentTicks, LocalTicks, SourceMap};
use std::time::{Duration, Instant};

/// How long a member stays aligned before it is allowed to measure again.
pub const REALIGNMENT_INTERVAL: Duration = Duration::from_secs(600);

/// How long a correlation may be in flight before the member is let go of it.
///
/// A worker that never answers would otherwise wedge the member in `Aligning` for the rest of
/// the film, which is the sort of quiet stall that is impossible to diagnose from the room.
pub const ALIGNMENT_DEADLINE: Duration = Duration::from_secs(60);

/// How many measurements a member may fail before its copy is called incompatible.
pub const MAX_ATTEMPTS: u8 = 3;

/// The frame-rate conversions two copies of the same film are usually apart by.
const SCALES: [f64; 6] = [
    25.0 / 23.976,
    23.976 / 25.0,
    24.0 / 23.976,
    23.976 / 24.0,
    25.0 / 24.0,
    24.0 / 25.0,
];

/// Why a member cannot play an entry at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IncompatibleReason {
    /// Its duration is nothing like the entry's, so it is not the same content.
    DurationMismatch,
    /// The audio could not be correlated after every attempt.
    AlignmentFailed,
}

/// How a member stands with respect to one entry.
///
/// The variants carry what each state needs, so the combinations that used to be possible as
/// four independent fields — a status, an in-flight flag, a last-attempt timestamp and an
/// offset — cannot be built. In particular [`SourceState::Aligning`] has no transition to
/// itself: a second sample while one is in flight is a branch that drops it, not a flag
/// somebody has to remember to check.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum SourceState {
    /// It cannot play this entry.
    Incompatible {
        /// Why.
        reason: IncompatibleReason,
    },
    /// Its copy is the same file as the entry's content reference: nothing to align.
    Exact,
    /// Its copy is a different one; the audio has not been correlated yet.
    NeedsAlignment {
        /// What to use meanwhile: the identity, or a shift the member set by hand.
        map: SourceMap,
        /// How many measurements have already failed.
        attempts: u8,
    },
    /// A correlation is running for it right now.
    Aligning {
        /// What to use until it answers.
        map: SourceMap,
        /// How many have already failed, carried through so a timeout does not lose count.
        attempts: u8,
        /// When it started, so a worker that never answers cannot wedge the member.
        since: Instant,
    },
    /// Its copy has been correlated against the entry's content reference.
    Aligned {
        /// The mapping that was measured.
        map: SourceMap,
        /// The peak correlation it was measured with, between 0 and 1.
        ncc: f64,
        /// When it was measured, which is what rate-limits measuring again.
        at: Instant,
    },
}

impl SourceState {
    /// Decides how a declared copy stands against an entry.
    ///
    /// `reference_hash` and `reference_duration` describe the entry's content reference — the
    /// copy belonging to whoever added it, which is the timeline everybody else maps onto.
    #[must_use]
    pub fn match_declaration(
        declared_hash: &str,
        declared_duration: LocalTicks,
        reference_hash: &str,
        reference_duration: ContentTicks,
        manual_offset: Option<ContentTicks>,
    ) -> Self {
        if !declared_hash.is_empty() && declared_hash.eq_ignore_ascii_case(reference_hash) {
            return Self::Exact;
        }

        if duration_matches(declared_duration, reference_duration) {
            return Self::NeedsAlignment {
                map: manual_offset.map_or(SourceMap::IDENTITY, SourceMap::manual),
                attempts: 0,
            };
        }

        Self::Incompatible {
            reason: IncompatibleReason::DurationMismatch,
        }
    }

    /// The mapping to use for this member now, if it can play at all.
    #[must_use]
    pub fn map(&self) -> Option<SourceMap> {
        match *self {
            Self::Exact => Some(SourceMap::IDENTITY),
            Self::NeedsAlignment { map, .. }
            | Self::Aligning { map, .. }
            | Self::Aligned { map, .. } => Some(map),
            Self::Incompatible { .. } => None,
        }
    }

    /// Whether this member could keep the time for the room while this entry plays.
    #[must_use]
    pub fn can_lead(&self) -> bool {
        self.map().is_some()
    }

    /// The wire projection.
    #[must_use]
    pub fn to_wire(&self) -> Holding {
        match self {
            Self::Exact => Holding::Exact,
            Self::NeedsAlignment { .. } => Holding::NeedsAlignment,
            Self::Aligning { .. } => Holding::Aligning,
            Self::Aligned { .. } => Holding::Aligned,
            Self::Incompatible {
                reason: IncompatibleReason::DurationMismatch,
            } => Holding::DurationMismatch,
            Self::Incompatible {
                reason: IncompatibleReason::AlignmentFailed,
            } => Holding::AlignmentFailed,
        }
    }

    /// Starts a measurement, or says why it will not.
    ///
    /// This is the only way into [`SourceState::Aligning`], and the only states it will leave
    /// are the two that want measuring. A sample that arrives while one is in flight, or
    /// sooner than [`REALIGNMENT_INTERVAL`] after a successful one, is refused here rather
    /// than guarded for at every call site.
    pub fn begin_alignment(&mut self, now: Instant) -> bool {
        match *self {
            Self::NeedsAlignment { map, attempts } => {
                *self = Self::Aligning {
                    map,
                    attempts,
                    since: now,
                };
                true
            }
            Self::Aligned { map, at, .. } if now.duration_since(at) >= REALIGNMENT_INTERVAL => {
                *self = Self::Aligning {
                    map,
                    attempts: 0,
                    since: now,
                };
                true
            }
            // Already measuring, measured recently, or nothing to measure against.
            Self::Aligning { .. }
            | Self::Aligned { .. }
            | Self::Exact
            | Self::Incompatible { .. } => false,
        }
    }

    /// Takes the answer to a measurement that was in flight.
    ///
    /// A result for a member that is not `Aligning` is dropped: it belongs to a measurement
    /// that was abandoned, or to an entry that has since been replaced.
    pub fn finish_alignment(&mut self, found: Option<(SourceMap, f64)>, now: Instant) -> bool {
        let Self::Aligning { map, attempts, .. } = *self else {
            return false;
        };

        *self = match found {
            Some((measured, ncc)) => Self::Aligned {
                map: measured,
                ncc,
                at: now,
            },
            None if attempts + 1 >= MAX_ATTEMPTS => Self::Incompatible {
                reason: IncompatibleReason::AlignmentFailed,
            },
            None => Self::NeedsAlignment {
                map,
                attempts: attempts + 1,
            },
        };
        true
    }

    /// Asks for a fresh measurement of a mapping that has gone stale.
    ///
    /// A clock that drifted, a remux, a player that resampled: whatever the cause, a mapping
    /// measured ten minutes ago is a measurement and not a promise. Re-measuring keeps the
    /// mapping it had meanwhile, so nobody is thrown out of the film while it is checked, and
    /// the attempt count starts again because the last one succeeded.
    pub fn stale(&mut self, now: Instant, interval: Duration) -> bool {
        let Self::Aligned { map, at, .. } = *self else {
            return false;
        };
        if now.duration_since(at) < interval {
            return false;
        }
        *self = Self::NeedsAlignment { map, attempts: 0 };
        true
    }

    /// Gives up on a measurement that has been in flight too long, so it can be tried again.
    pub fn time_out_alignment(&mut self, now: Instant) -> bool {
        match *self {
            Self::Aligning { since, .. } if now.duration_since(since) >= ALIGNMENT_DEADLINE => {
                self.finish_alignment(None, now)
            }
            _ => false,
        }
    }

    /// Applies a shift the member set by hand.
    ///
    /// It does not disturb a copy that has been measured: a member that nudges the offset of
    /// an aligned copy is asking to override a measurement, so the measurement is dropped and
    /// the copy goes back to wanting one.
    pub fn set_manual_offset(&mut self, offset: ContentTicks) {
        let map = SourceMap::manual(offset);
        *self = match *self {
            Self::Exact => Self::Exact,
            Self::Incompatible { reason } => Self::Incompatible { reason },
            Self::NeedsAlignment { attempts, .. } => Self::NeedsAlignment { map, attempts },
            Self::Aligning {
                attempts, since, ..
            } => Self::Aligning {
                map,
                attempts,
                since,
            },
            Self::Aligned { .. } => Self::NeedsAlignment { map, attempts: 0 },
        };
    }
}

/// Whether two copies are plausibly the same content, by length alone.
///
/// Within 2 % of each other, or ten seconds, whichever is more forgiving; or within 1 % once
/// one of the usual frame-rate conversions is allowed for, which is how a PAL copy of a film
/// mastered at 23.976 is recognised despite running four per cent short.
#[must_use]
pub fn duration_matches(declared: LocalTicks, reference: ContentTicks) -> bool {
    if declared.0 <= 0 || reference.0 <= 0 {
        return false;
    }

    let duration = declared.0 as f64;
    let run_time = reference.0 as f64;
    let tolerance = (0.02 * run_time).max(10.0 * 10_000_000.0);

    if (duration - run_time).abs() <= tolerance {
        return true;
    }

    SCALES
        .iter()
        .any(|scale| (duration * scale - run_time).abs() <= 0.01 * run_time)
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOUR: i64 = 36_000_000_000;
    const SECOND: i64 = 10_000_000;

    fn aligned(now: Instant) -> SourceState {
        SourceState::Aligned {
            map: SourceMap::IDENTITY,
            ncc: 0.9,
            at: now,
        }
    }

    #[test]
    fn the_same_file_needs_no_alignment() {
        let state = SourceState::match_declaration(
            "e19d5212c9812cd6",
            LocalTicks(HOUR),
            "E19D5212C9812CD6",
            ContentTicks(HOUR),
            None,
        );
        assert_eq!(
            state,
            SourceState::Exact,
            "the hash comparison ignores case"
        );
    }

    #[test]
    fn a_pal_copy_of_a_film_is_recognised_as_the_same_content() {
        // 23.976 mastered, played at 25: four per cent shorter, far outside the 2 % window.
        let pal = LocalTicks((HOUR as f64 * (23.976 / 25.0)) as i64);
        assert!(duration_matches(pal, ContentTicks(HOUR)));
    }

    #[test]
    fn a_different_film_is_not() {
        assert!(!duration_matches(LocalTicks(HOUR / 2), ContentTicks(HOUR)));
        assert!(!duration_matches(LocalTicks(0), ContentTicks(HOUR)));
        assert!(!duration_matches(LocalTicks(HOUR), ContentTicks(0)));
    }

    #[test]
    fn a_short_entry_gets_ten_seconds_of_slack_not_two_per_cent() {
        let minute = ContentTicks(60 * SECOND);
        assert!(
            duration_matches(LocalTicks(69 * SECOND), minute),
            "9 s out of a minute"
        );
        assert!(!duration_matches(LocalTicks(80 * SECOND), minute));
    }

    #[test]
    fn only_one_measurement_runs_at_a_time() {
        let now = Instant::now();
        let mut state = SourceState::NeedsAlignment {
            map: SourceMap::IDENTITY,
            attempts: 0,
        };

        assert!(state.begin_alignment(now), "the first sample starts one");
        assert!(matches!(state, SourceState::Aligning { .. }));
        assert!(
            !state.begin_alignment(now),
            "the second is refused by the type, not by a flag"
        );
    }

    #[test]
    fn measuring_again_is_rate_limited() {
        let now = Instant::now();
        let mut state = aligned(now);

        assert!(!state.begin_alignment(now + Duration::from_secs(599)));
        assert!(state.begin_alignment(now + REALIGNMENT_INTERVAL));
    }

    #[test]
    fn an_exact_copy_never_measures_anything() {
        let mut state = SourceState::Exact;
        assert!(!state.begin_alignment(Instant::now()));
        assert_eq!(state, SourceState::Exact);
    }

    #[test]
    fn failing_often_enough_gives_up() {
        let now = Instant::now();
        let mut state = SourceState::NeedsAlignment {
            map: SourceMap::IDENTITY,
            attempts: 0,
        };

        for attempt in 1..MAX_ATTEMPTS {
            assert!(state.begin_alignment(now));
            assert!(state.finish_alignment(None, now));
            assert_eq!(
                state,
                SourceState::NeedsAlignment {
                    map: SourceMap::IDENTITY,
                    attempts: attempt
                },
                "attempt {attempt} is counted, not forgotten"
            );
        }

        assert!(state.begin_alignment(now));
        assert!(state.finish_alignment(None, now));
        assert_eq!(
            state,
            SourceState::Incompatible {
                reason: IncompatibleReason::AlignmentFailed
            }
        );
    }

    #[test]
    fn a_result_for_a_member_that_is_not_measuring_is_dropped() {
        let now = Instant::now();
        let mut state = SourceState::Exact;

        assert!(!state.finish_alignment(Some((SourceMap::IDENTITY, 0.99)), now));
        assert_eq!(state, SourceState::Exact, "a stale answer changes nothing");
    }

    #[test]
    fn a_measurement_that_never_answers_is_let_go_of() {
        let now = Instant::now();
        let mut state = SourceState::NeedsAlignment {
            map: SourceMap::IDENTITY,
            attempts: 0,
        };
        state.begin_alignment(now);

        assert!(!state.time_out_alignment(now + Duration::from_secs(59)));
        assert!(state.time_out_alignment(now + ALIGNMENT_DEADLINE));
        assert!(
            matches!(state, SourceState::NeedsAlignment { attempts: 1, .. }),
            "it counts as a failure and can be tried again"
        );
    }

    #[test]
    fn nudging_an_aligned_copy_drops_the_measurement() {
        let now = Instant::now();
        let mut state = aligned(now);

        state.set_manual_offset(ContentTicks(-3 * SECOND));

        assert_eq!(
            state,
            SourceState::NeedsAlignment {
                map: SourceMap::manual(ContentTicks(-3 * SECOND)),
                attempts: 0
            },
            "the person overrode it, so it is no longer measured"
        );
    }

    #[test]
    fn an_incompatible_copy_can_never_keep_the_time() {
        let state = SourceState::Incompatible {
            reason: IncompatibleReason::DurationMismatch,
        };
        assert!(!state.can_lead());
        assert!(state.map().is_none());
    }

    #[test]
    fn an_incompatible_copy_says_why_instead_of_disappearing() {
        // It used to map to None, so the holder was simply left out of the entry and the
        // person was told nothing about why the file they picked was not taken — the one case
        // where they can actually do something about it.
        for (reason, holding) in [
            (
                IncompatibleReason::DurationMismatch,
                Holding::DurationMismatch,
            ),
            (
                IncompatibleReason::AlignmentFailed,
                Holding::AlignmentFailed,
            ),
        ] {
            assert_eq!(SourceState::Incompatible { reason }.to_wire(), holding);
        }
    }
}
