//! The state machine of a room: pure, clock-free and free of I/O.
//!
//! Every function takes the current time as an argument and reads nothing of its own. That one
//! discipline — inherited from the `LeaderElector` this is ported from, which already said
//! *"the class is pure: it never reads the clock, every method takes the current time"* — is
//! what lets a whole evening be replayed against a fake clock and asserted on. The runtime in
//! `server` owns the sockets, the timers and the thread pool; this crate owns the decisions.
//!
//! The types here exist to make the mistakes of the fork this replaces unrepresentable rather
//! than merely unlikely. Two in particular:
//!
//! - a person cannot be listed twice, because [`member::Member`] owns its connections and
//!   holds at most one of each kind;
//! - a second audio measurement cannot start while one is running, because
//!   [`source::SourceState::Aligning`] has no transition to itself;
//! - a member is never collected by a timer, so there is no moment at which somebody who is
//!   merely unreachable stops being themselves. It is the room that ends, once everybody has
//!   abandoned it: see [`roster`].
//!
//! See sections 5 and 8 of `docs/coordinator.md`.

pub mod election;
pub mod member;
pub mod room;
pub mod roster;
pub mod score;
pub mod source;

pub use election::{Candidate, Election, LeaderChange, Playing};
pub use member::{Attachments, Member, Presence};
pub use proto::Epoch;
pub use room::{Effect, Entry, Held, Playback, Reading, Room};
pub use roster::{Arrival, Roster, SETTLE, Vacancy};
pub use score::{score, tolerance_ms};
pub use source::{IncompatibleReason, SourceState};
