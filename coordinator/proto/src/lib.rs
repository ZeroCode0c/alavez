//! The wire: the types that travel between the coordinator, the room and the agents.
//!
//! Two rules hold everything else together.
//!
//! **Content time and local time are different types.** Every position a member reports from
//! its own player is a [`LocalTicks`]; every position the room talks about is a
//! [`ContentTicks`]; [`SourceMap`] is the only bridge. They do not add, compare or convert
//! implicitly, because mixing them silently was the easiest mistake to make in the C# this
//! replaces, where both were `long`.
//!
//! **Messages are a tagged union.** `serde` is told the tag, so adding a variant breaks every
//! `match` that does not handle it, instead of becoming a silent no-op.

pub mod frames;
pub mod ids;
pub mod room;

pub use frames::{
    ClientFrame, Command, Metrics, NewEntry, Rejection, ServerFrame, SourceDeclaration,
};
pub use ids::{
    AttachmentId, AttachmentKind, EntryId, Epoch, MemberId, RoomId, RoomToken, ThumbnailId,
    WireTime,
};
pub use room::{
    ChatLine, EntryInfo, Holder, Holding, LeaderInfo, MemberInfo, Playback, Presence, RoomSnapshot,
};

use serde::{Deserialize, Serialize};

/// A duration or position in ticks: 10 000 ticks is one millisecond.
pub const TICKS_PER_MS: i64 = 10_000;

/// Ticks on a member's own copy: what its player reports.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct LocalTicks(pub i64);

/// Ticks on the timeline of the entry's content reference: what the room talks about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct ContentTicks(pub i64);

/// The mapping from one member's copy onto the content timeline.
///
/// `content = local · scale + offset`. The content reference of an entry maps with
/// [`SourceMap::IDENTITY`] by definition.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct SourceMap {
    /// Content time per unit of local time: 25/23.976 for a PAL copy of a film mastered at 23.976.
    pub scale: f64,
    /// Where local zero lands on the content timeline.
    pub offset: ContentTicks,
}

impl SourceMap {
    /// The copy that defines the timeline: same rate, no shift.
    pub const IDENTITY: Self = Self {
        scale: 1.0,
        offset: ContentTicks(0),
    };

    /// Maps a position on this member's copy onto the content timeline.
    #[must_use]
    pub fn to_content(self, t: LocalTicks) -> ContentTicks {
        ContentTicks((t.0 as f64 * self.scale).round() as i64 + self.offset.0)
    }

    /// Maps a position on the content timeline back onto this member's copy.
    #[must_use]
    pub fn to_local(self, t: ContentTicks) -> LocalTicks {
        LocalTicks((((t.0 - self.offset.0) as f64) / self.scale).round() as i64)
    }
}

/// Why the room changed whose clock it follows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LeaderChangeReason {
    /// The room had nobody keeping the time.
    Initial,
    /// The member keeping the time left.
    Left,
    /// It no longer has a copy it can play.
    Ineligible,
    /// It stopped sending heartbeats while the room was playing.
    HeartbeatTimeout,
    /// It reported not playing while the room was playing.
    Stalled,
    /// Somebody else has been clearly steadier for long enough.
    BetterCandidate,
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCALES: [f64; 7] = [
        1.0,
        25.0 / 23.976,
        23.976 / 25.0,
        24.0 / 23.976,
        23.976 / 24.0,
        25.0 / 24.0,
        24.0 / 25.0,
    ];

    #[test]
    fn mapping_round_trips_within_a_frame() {
        let frame = 10_000_000 / 40; // 25 ms
        for scale in SCALES {
            let map = SourceMap {
                scale,
                offset: ContentTicks(-3_250 * TICKS_PER_MS),
            };
            for minute in [0_i64, 7, 53, 119] {
                let t = LocalTicks(minute * 60 * 10_000_000);
                let back = map.to_local(map.to_content(t));
                assert!(
                    (back.0 - t.0).abs() < frame,
                    "scale {scale}: {} came back as {}",
                    t.0,
                    back.0
                );
            }
        }
    }

    #[test]
    fn the_identity_map_changes_nothing() {
        let t = LocalTicks(42 * TICKS_PER_MS);
        assert_eq!(SourceMap::IDENTITY.to_content(t).0, t.0);
    }

    #[test]
    fn the_reason_keeps_its_wire_spelling() {
        let json = serde_json::to_string(&LeaderChangeReason::HeartbeatTimeout).unwrap();
        assert_eq!(json, "\"heartbeat-timeout\"");
    }
}
