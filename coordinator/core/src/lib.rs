//! The state machine of a room: pure, clock-free and free of I/O.
//!
//! Every function takes the current time as an argument and reads nothing of its own, which
//! is what lets a whole evening be replayed against a fake clock and asserted on. The
//! runtime in `server` owns the sockets, the timers and the thread pool; this crate owns the
//! decisions.
//!
//! The types here exist to make the mistakes of the fork this replaces unrepresentable
//! rather than merely unlikely: see `docs/coordinator.md`, section 5.

use proto::SourceMap;
use std::time::Instant;

/// Why a member cannot play an entry at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IncompatibleReason {
    /// No copy of this entry was offered.
    NothingOffered,
    /// The durations are too far apart for it to be the same content.
    DurationMismatch,
    /// The audio could not be correlated after every attempt.
    AlignmentFailed,
}

/// How a member stands with respect to the entry being played.
///
/// The variants carry what each state needs, so the combinations that used to be possible as
/// four independent fields — a status, an in-flight flag, a last-attempt timestamp and an
/// offset — cannot be built. In particular [`SourceState::Aligning`] has no transition to
/// itself, so a second correlation while one is running is a branch that drops the sample
/// rather than a flag somebody has to remember to check.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum SourceState {
    /// Nothing has been said about this member's copy yet.
    Undeclared,
    /// It cannot play this entry.
    Incompatible {
        /// Why.
        reason: IncompatibleReason,
    },
    /// Its copy is the same file as the content reference: nothing to align.
    Exact,
    /// Its copy is a different one; the audio has not been correlated yet.
    NeedsAlignment {
        /// What to use meanwhile, usually the identity or a manual offset.
        map: SourceMap,
        /// How many correlations have already been tried and failed.
        attempts: u8,
    },
    /// A correlation is running for it right now.
    Aligning {
        /// What to use until it answers.
        map: SourceMap,
        /// When it started, so a lost worker cannot wedge the member forever.
        since: Instant,
    },
    /// Its copy has been correlated against the content reference.
    Aligned {
        /// The mapping that was measured.
        map: SourceMap,
        /// The peak correlation it was measured with, between 0 and 1.
        ncc: f64,
        /// When it was measured, which is what rate-limits re-alignment.
        at: Instant,
    },
}

impl SourceState {
    /// The mapping to use for this member now, if it can play at all.
    #[must_use]
    pub fn map(&self) -> Option<SourceMap> {
        match *self {
            Self::Exact => Some(SourceMap::IDENTITY),
            Self::NeedsAlignment { map, .. }
            | Self::Aligning { map, .. }
            | Self::Aligned { map, .. } => Some(map),
            Self::Undeclared | Self::Incompatible { .. } => None,
        }
    }

    /// Whether this member could keep the time for the room.
    #[must_use]
    pub fn can_lead(&self) -> bool {
        matches!(
            self,
            Self::Exact | Self::Aligned { .. } | Self::NeedsAlignment { .. }
        )
    }
}

/// Which election a leader was chosen in. A heartbeat from an older one is ignored.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Epoch(pub u64);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_playable_copy_can_keep_the_time() {
        assert!(SourceState::Exact.can_lead());
        assert!(!SourceState::Undeclared.can_lead());
        assert!(
            !SourceState::Incompatible {
                reason: IncompatibleReason::AlignmentFailed
            }
            .can_lead()
        );
    }

    #[test]
    fn an_undeclared_copy_has_no_mapping() {
        assert!(SourceState::Undeclared.map().is_none());
        assert_eq!(SourceState::Exact.map(), Some(SourceMap::IDENTITY));
    }
}
