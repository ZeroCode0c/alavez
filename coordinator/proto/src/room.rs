//! What a room looks like from outside: the snapshot a client gets on `Hello`, and the
//! pieces it is made of.
//!
//! The snapshot is the same for everybody in the room. Nothing in it is rendered per
//! recipient, which is what keeps fan-out to a single serialisation: a client works out what
//! concerns it — whether *it* holds an entry, whether *it* keeps the time — by comparing
//! against its own [`MemberId`].

use crate::ids::{EntryId, Epoch, MemberId, RoomId, ThumbnailId, WireTime};
use crate::{ContentTicks, LeaderChangeReason, SourceMap};
use serde::{Deserialize, Serialize};

/// Whether a member is attached to the room at all.
///
/// This answers "is the person there", never "can they play this". Those are different
/// questions and conflating them is what makes a room confusing — somebody with mpv closed is
/// present, not disconnected.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub enum Presence {
    /// At least one of their connections is live.
    Here,
    /// None is, and the coordinator could not reach them: a closed lid, a dropped wifi, a
    /// power cut. They keep their place for as long as the room lasts.
    Abandoned,
}

/// How a member stands with respect to one entry, as the room tells it.
///
/// This is the wire form of the coordinator's internal state machine, flattened to what
/// anybody else needs to know.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub enum Holding {
    /// They have the same file as the entry's content reference: nothing to align.
    Exact,
    /// They have a different copy; the audio has not been correlated yet.
    NeedsAlignment,
    /// A correlation is running for them.
    Aligning,
    /// Their copy has been correlated and maps onto the content timeline.
    Aligned,
    /// Its duration is nothing like the entry's, so it is not the same content.
    ///
    /// Listed rather than left out. A holder that simply vanished told the person nothing
    /// about why the file they picked was not taken, which is the one case where they can
    /// actually do something — find the right file — and so the one case worth saying out
    /// loud. A client must still treat this as *not holding the entry* when it works out whose
    /// problem the entry is.
    DurationMismatch,
    /// The audio could not be correlated after every attempt.
    ///
    /// Also listed, for the same reason, and also not a holder for the purpose of colour.
    AlignmentFailed,
}

/// One member of a room.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
#[expect(
    clippy::struct_excessive_bools,
    reason = "this is the wire's own shape: four independent facts about a member, each a flag               in the JSON a browser reads. The lint's advice is a state enum, and an enum here               would be a protocol that cannot say a member is buffering *and* on battery."
)]
pub struct MemberInfo {
    /// Who they are.
    pub id: MemberId,
    /// What they call themselves. They chose it; it means nothing and proves nothing.
    pub name: String,
    /// Whether they are attached.
    pub presence: Presence,
    /// Whether their agent is attached, which is what decides if they can play anything.
    pub has_agent: bool,
    /// Their score for keeping the time; shown so an election is not mysterious.
    pub score: f64,
    /// Their round trip to the coordinator, in milliseconds.
    pub rtt_ms: f64,
    /// How far they may drift before the room corrects them, in milliseconds.
    ///
    /// The measurement, or what they asked to put up with, whichever is the more forgiving.
    pub tolerance_ms: f64,
    /// What they asked to put up with, if they asked. `None` means the measurement decides.
    pub manual_tolerance_ms: Option<i64>,
    /// Whether they asked for fluency over being in step: their player is never moved while it
    /// runs. Shown to everybody, because a member who will not be corrected is a member whose
    /// row should say why it drifts.
    pub smooth: bool,
    /// Whether they are filling their buffer right now.
    pub buffering: bool,
    /// Whether they are on battery, which costs them a little in the score.
    pub on_battery: bool,
    /// How far their playback sits from where the room said it should be, in milliseconds;
    /// positive is ahead. Their own measurement, relayed.
    pub drift_ms: f64,
}

/// One playlist entry.
///
/// Availability is given as the raw facts — who holds it and how — rather than as a colour.
/// The room decides what to paint: red when the member reading this is not among the
/// holders, yellow when somebody else is not, green when everybody is.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct EntryInfo {
    /// Which entry.
    pub id: EntryId,
    /// What it is called. Derived from the file by whoever added it, never typed.
    pub title: String,
    /// How long the content reference's copy runs.
    pub duration: ContentTicks,
    /// The quick hash of the content reference's copy, 16 lowercase hex characters.
    pub quick_hash: String,
    /// Its representative frame, if one was extracted.
    pub thumbnail: Option<ThumbnailId>,
    /// Who added it. Their copy is the timeline everybody else maps onto.
    pub added_by: MemberId,
    /// Whether the coordinator has the feature track needed to align anybody against it.
    pub alignable: bool,
    /// Who can play it, and how well their copy matches.
    pub holders: Vec<Holder>,
}

/// A member that can play an entry.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct Holder {
    /// Who.
    pub member: MemberId,
    /// How their copy relates to the content reference.
    pub holding: Holding,
    /// Where their copy sits on the content timeline, once it is known.
    pub map: Option<SourceMap>,
    /// Where the file is on *their* machine.
    ///
    /// This travels back down to every client on purpose, and it is the only way the room can
    /// show which copy each member matched — which is what makes a mismatch noticeable instead
    /// of mysterious. It also means a room tells everybody in it something about your
    /// filesystem, which [`SECURITY.md`](../../../SECURITY.md) says out loud.
    pub path: String,
    /// The shift this member set by hand, if they set one.
    ///
    /// Their standing opinion about their own copy: it outlives any measurement and any
    /// re-declaration, and the room never overrules it. It travels because it is the only way
    /// a page can show the nudge it is about to change -- without it the only place a shift
    /// could be set was mpv's own window, with `Alt`-arrows, which is no help at all to
    /// somebody reading the room on another screen.
    pub manual: Option<ContentTicks>,
}

/// Who the room is following, and since when.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct LeaderInfo {
    /// Whose clock the room follows.
    pub member: MemberId,
    /// Which election chose them. Heartbeats from an older epoch are ignored.
    pub epoch: Epoch,
    /// Why the last change happened.
    pub reason: LeaderChangeReason,
    /// When they were chosen.
    pub since: WireTime,
}

/// Whether the room is playing, and what.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "State",
    rename_all = "PascalCase",
    rename_all_fields = "PascalCase"
)]
pub enum Playback {
    /// Nothing is playing.
    Idle,
    /// An entry is playing, with a reference position to extrapolate from.
    Playing {
        /// Which entry.
        entry: EntryId,
        /// Where it was at [`Playback::Playing::at`].
        position: ContentTicks,
        /// When that position held.
        at: WireTime,
    },
    /// An entry is paused at a position.
    Paused {
        /// Which entry.
        entry: EntryId,
        /// Where it is paused.
        position: ContentTicks,
    },
    /// Everybody is waiting for somebody to be ready.
    Waiting {
        /// Which entry.
        entry: EntryId,
        /// Where it will resume.
        position: ContentTicks,
    },
}

/// One line of chat, including the lines the room writes about itself.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct ChatLine {
    /// Who said it, or nobody when the room is narrating.
    ///
    /// A client must look `text` up in its catalogue **only** when this is `None`. Otherwise
    /// anybody could type `room.memberLeft` and the room would appear to have said it.
    pub from: Option<MemberId>,
    /// What was said, or the key of what the room is saying.
    pub text: String,
    /// Who the room is narrating *about*, when it is narrating about somebody.
    ///
    /// Separate from `from` precisely so narration can name a person without a member ever
    /// being able to put words in the room's mouth: the room's lines are the ones with no
    /// `from`, and this is the only slot their text has.
    pub about: Option<MemberId>,
    /// When.
    pub at: WireTime,
}

/// Everything a client needs to draw a room, and the whole of what it is told on arrival.
///
/// A reconnecting client asks for this instead of replaying a log, which is what makes coming
/// back dull: there is no sequence number to get wrong and no catch-up to debug.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct RoomSnapshot {
    /// Which room.
    pub room: RoomId,
    /// What somebody called it, if anybody did.
    ///
    /// Optional on purpose: a room needs no name to work, so this is empty until somebody
    /// chooses to fill it and anybody may empty it again. A client with nothing here names the
    /// room after its id rather than asking.
    pub name: Option<String>,
    /// Everybody in it, including those who are `Abandoned`.
    pub members: Vec<MemberInfo>,
    /// The playlist, in order.
    pub entries: Vec<EntryId>,
    /// The entries themselves.
    pub details: Vec<EntryInfo>,
    /// Who keeps the time, when anybody does.
    pub leader: Option<LeaderInfo>,
    /// What is playing.
    pub playback: Playback,
    /// The tail of the chat, oldest first.
    pub chat: Vec<ChatLine>,
    /// The coordinator's clock when this was built, for a first rough offset.
    pub now: WireTime,
}
