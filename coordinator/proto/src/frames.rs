//! The frames themselves: what a client sends and what the coordinator sends back.
//!
//! Both directions are tagged unions, so `serde` carries the tag and `match` carries the
//! obligation: adding a variant breaks every arm that does not handle it, instead of becoming
//! a silent no-op the way a string and a `switch` would.
//!
//! Two things deliberately do **not** travel here, because a WebSocket frame is the wrong
//! shape for them:
//!
//! - a **representative frame** is uploaded over HTTP and referenced afterwards by its
//!   [`ThumbnailId`];
//! - a **feature track** for an entry, which runs to about 1.1 MB for a two-hour film, is
//!   uploaded over HTTP by the member whose copy defines the entry's timeline.
//!
//! Everything else is small: a snapshot, a few commands a second, and a 30-second alignment
//! sample of 1 200 floats.

use crate::ids::{
    AttachmentId, AttachmentKind, EntryId, Epoch, MemberId, RoomToken, ThumbnailId, WireTime,
};
use crate::room::{ChatLine, EntryInfo, Holder, LeaderInfo, MemberInfo, RoomSnapshot};
use crate::{ContentTicks, LocalTicks, SourceMap};
use serde::{Deserialize, Serialize};

/// A file somebody is bringing to the playlist.
///
/// Everything in it was deduced from the file by the agent that read it. Nothing here was
/// typed by anybody, which is the point: adding videos is picking files.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct NewEntry {
    /// Taken from the file name, cleaned up.
    pub title: String,
    /// As the container reports it.
    pub duration: ContentTicks,
    /// SPQH1 of the file: 16 lowercase hex characters.
    pub quick_hash: String,
    /// Where the file sits on the machine that brought it.
    ///
    /// Shared on purpose: it is how the room can show which copy each member matched, and how
    /// a mismatch gets noticed. A room therefore tells everybody in it something about your
    /// filesystem, which [`SECURITY.md`](../../../SECURITY.md) says out loud.
    pub path: String,
    /// A frame already uploaded over HTTP, if one could be extracted.
    pub thumbnail: Option<ThumbnailId>,
}

/// What a member's agent reports about its own copy of an entry.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct SourceDeclaration {
    /// Which entry it is a copy of.
    pub entry: EntryId,
    /// SPQH1 of the member's own file.
    pub quick_hash: String,
    /// How long the member's own copy runs.
    pub duration: LocalTicks,
    /// Where it is on the member's machine.
    pub path: String,
}

/// How steady a member has been, sent every few seconds.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct Metrics {
    /// Round trip to the coordinator, in milliseconds.
    pub rtt_ms: f64,
    /// Standard deviation of the round trips, in milliseconds.
    pub jitter_ms: f64,
    /// How many times it has had to fill its buffer in the last ten minutes.
    pub buffering_events: u32,
    /// Whether the machine is on battery.
    pub on_battery: bool,
    /// How far this member's own playback sits from where the room said it should be, in
    /// milliseconds; positive is ahead.
    ///
    /// Measured by the agent against the reference it was given, not computed by the
    /// coordinator from anything it guessed. Zero when nothing is playing.
    pub drift_ms: f64,
}

/// What the room tells the players to do.
///
/// Positions are always on the content timeline; each member maps them onto its own copy with
/// its [`SourceMap`]. `at` is the coordinator's clock, so a member schedules the action for
/// `at` translated through its own clock offset.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "Command",
    rename_all = "PascalCase",
    rename_all_fields = "PascalCase"
)]
pub enum Command {
    /// Start, or resume, at this position and moment.
    Play {
        /// Which entry.
        entry: EntryId,
        /// Where.
        position: ContentTicks,
        /// When.
        at: WireTime,
    },
    /// Stop here and hold.
    Pause {
        /// Which entry.
        entry: EntryId,
        /// Where.
        position: ContentTicks,
    },
    /// Jump, then carry on from this moment.
    Seek {
        /// Which entry.
        entry: EntryId,
        /// Where to.
        position: ContentTicks,
        /// When.
        at: WireTime,
    },
    /// A fresh reference to drift against. It replaces the reference and reschedules nothing,
    /// which is the difference between keeping in step and lurching every second.
    Sync {
        /// Which entry.
        entry: EntryId,
        /// Where the leader was.
        position: ContentTicks,
        /// When it was there.
        at: WireTime,
    },
    /// Put the player away: the playlist is over or the entry is gone.
    Stop,
}

/// Why the coordinator would not do something.
///
/// There is no variant for "not allowed": nobody owns a room, so there is nothing anybody is
/// forbidden to do in one. What is left is being in the wrong room, or asking about something
/// that is not there any more.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub enum Rejection {
    /// The room token does not open any room.
    UnknownRoom,
    /// The entry was removed while the message was in flight.
    UnknownEntry,
    /// The member was removed, most likely by the grace window running out.
    UnknownMember,
    /// This connection has been replaced by a newer one of the same kind.
    Superseded,
    /// A heartbeat from an election that is over.
    StaleEpoch,
    /// Too many of these, too fast.
    TooFast,
}

/// Everything a client can say.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "Type",
    content = "Data",
    rename_all = "PascalCase",
    rename_all_fields = "PascalCase"
)]
pub enum ClientFrame {
    /// The first frame on any connection, and the whole of joining or coming back.
    ///
    /// It is idempotent: sending it twice changes nothing, which is what makes reconnection
    /// dull. A known `member` is honoured when the room still holds it and otherwise treated
    /// as a new join that happens to know an old name.
    Hello {
        /// The bearer of the room.
        room: RoomToken,
        /// Who the client believes it is, if it has been here before.
        member: Option<MemberId>,
        /// Which of the member's two connections this is.
        kind: AttachmentKind,
        /// What to call them, when they have no name yet.
        name: Option<String>,
    },
    /// Going on purpose. Immediate, with no grace: closing a tab is not this.
    Leave,
    /// Answer to [`ServerFrame::Ping`].
    Pong,
    /// Asking for the coordinator's clock, to measure the offset and the round trip.
    TimeRequest {
        /// The client's clock when it asked.
        sent: WireTime,
    },
    /// Asking for the whole truth again.
    Resync,
    /// Typing over the name they were given.
    SetName {
        /// The new one.
        name: String,
    },
    /// Giving the room a name, or taking it away again.
    ///
    /// Anybody may, at any time, because there is nobody who may not. It is the one piece of
    /// text in a room that is not about one person, and it is optional: a room with no name is
    /// a room, and clients name it after its id instead of asking.
    SetRoomName {
        /// What to call it. Empty takes the name away.
        name: String,
    },
    /// Adding files to the playlist. Anybody may.
    AddEntries {
        /// What they picked.
        entries: Vec<NewEntry>,
    },
    /// Taking one out. Anybody may.
    RemoveEntry {
        /// Which.
        entry: EntryId,
    },
    /// Moving one. Anybody may.
    MoveEntry {
        /// Which.
        entry: EntryId,
        /// Where to, counted from the start of the playlist.
        to: u16,
    },
    /// Starting an entry, from the top or from somewhere. Anybody may, whether or not
    /// everybody can play it: whoever cannot sits that one out.
    Play {
        /// Which.
        entry: EntryId,
        /// Where from. The start, when left out.
        from: Option<ContentTicks>,
    },
    /// Holding everybody here.
    Pause,
    /// Carrying on from where it was held.
    Resume,
    /// Moving everybody somewhere else in the entry.
    Seek {
        /// Where to.
        position: ContentTicks,
    },
    /// Asks this member's own agent to open its desktop file dialog.
    ///
    /// Sent by the *room* half of a member, relayed by the coordinator to the *agent* half of
    /// the same member and to nobody else. It carries nothing, because there is nothing to
    /// say: the agent owns the dialog, the paths, the hashes and the thumbnails, and answers
    /// with [`ClientFrame::AddEntries`]. The web never learns a path it was not shown in a
    /// snapshot, and never gains a way to read somebody else's filesystem.
    PickFiles,
    /// Ask my own agent for the file dialog, to say which of my files *this entry* is.
    ///
    /// The same relay as [`ClientFrame::PickFiles`], and a different question. `PickFiles`
    /// asks what to add to the playlist; this says "I have that one too, let me point at it",
    /// and the agent answers with a [`ClientFrame::Declare`] against this entry rather than
    /// with [`ClientFrame::AddEntries`].
    ///
    /// Two frames rather than an optional field on one, because they are two intentions and a
    /// room that confuses them makes a duplicate entry out of somebody's second rip -- which
    /// is exactly what it used to do. The whole point of this program is that two members hold
    /// *different* copies of one film, and `AddEntries` only ever folds a copy into an entry
    /// that exists when the quick hash matches, which for a different rip it never does. So
    /// until this existed the one action the program is for could only be reached by typing
    /// `give <n> <path>` at the agent's terminal.
    PickFor {
        /// Which entry the chosen file is a copy of.
        entry: EntryId,
    },
    /// Something this member's agent needs to tell this member, and nobody else.
    ///
    /// The agent sees things the room cannot: a file that will not open, a desktop with no
    /// file dialog on it, a pick that is probably a copy of something already in the playlist.
    /// It used to say all of that on mpv's OSD and on its own terminal -- which is to say, in
    /// the two places the person is not looking, because they are looking at the room they
    /// just pressed a button in. This carries it there.
    ///
    /// Relayed only to the room half of the member who sent it. It is not chat: nobody else
    /// hears it, it is not kept, and the room does not narrate it.
    Notice {
        /// What to show, already in the agent's language.
        text: String,
    },
    /// What this member has for an entry.
    Declare(SourceDeclaration),
    /// Thirty seconds of SPFP1 features from the member's own copy, to be correlated against
    /// the entry's feature track.
    AlignmentSample {
        /// Which entry.
        entry: EntryId,
        /// Where on its own copy the sample starts.
        local_start: LocalTicks,
        /// One value per 25 ms frame, 1 200 of them for a 30-second sample.
        features: Vec<f32>,
    },
    /// A shift the member set by hand, for when the audio cannot settle it.
    SetManualOffset {
        /// Which entry.
        entry: EntryId,
        /// What they chose.
        offset: ContentTicks,
    },
    /// How much drift this member would rather put up with than be corrected for.
    ///
    /// A wish for **more** room than the measurement allows, never less: the room keeps the
    /// larger of the two, because asking to be held closer than the line can manage is asking
    /// to be corrected by less than the measurement error, which is the one thing that is
    /// guaranteed to make the picture stutter. `None` gives the measurement the last word again.
    SetTolerance {
        /// What they asked to put up with, in milliseconds, or `None` for whatever is measured.
        ms: Option<i64>,
    },
    /// Fluency over being in step: this member's player is never to be moved while it runs.
    ///
    /// Not a tolerance. A tolerance is a number about *how far out* is acceptable, and every
    /// path that moves a player is still in place under it. This is the person in front of the
    /// screen saying that the picture is not to be touched at all: no bend of the rate, no
    /// seek, whatever the gap turns out to be. The room cannot know that this machine stutters
    /// when the rate is touched, or that tonight nobody is comparing two screens side by side.
    ///
    /// The agent obeys it; the room carries it so that everybody can see a member who is not
    /// being corrected, because a row that drifts for a reason should say so.
    SetSmooth {
        /// Whether the picture is to be left alone.
        on: bool,
    },
    /// The leader saying where it is. Once a second, and on every change of its own.
    Heartbeat {
        /// The election it believes is current.
        epoch: Epoch,
        /// Which entry.
        entry: EntryId,
        /// Where it is, on the content timeline.
        position: ContentTicks,
        /// Whether it is actually playing.
        is_playing: bool,
        /// When it was there, by its own clock corrected to the coordinator's.
        at: WireTime,
    },
    /// How steady this member has been.
    Report(Metrics),
    /// It has run out of buffer.
    Buffering {
        /// Which entry.
        entry: EntryId,
        /// Where it stopped.
        position: ContentTicks,
    },
    /// It has buffer again, or has finished loading.
    Ready {
        /// Which entry.
        entry: EntryId,
        /// Where it is.
        position: ContentTicks,
        /// Whether it is playing.
        is_playing: bool,
    },
    /// Saying something to the room.
    Say {
        /// What.
        text: String,
    },
}

/// Everything the coordinator can say.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "Type",
    content = "Data",
    rename_all = "PascalCase",
    rename_all_fields = "PascalCase"
)]
pub enum ServerFrame {
    /// The answer to [`ClientFrame::Hello`]: who you are and what the room looks like.
    Welcome {
        /// Who you are, whether you knew it already or it was minted now.
        member: MemberId,
        /// This connection, so your later frames can be told from a replaced socket's.
        attachment: AttachmentId,
        /// Everything else.
        snapshot: Box<RoomSnapshot>,
    },
    /// The whole truth again, after a change too broad to describe piecemeal.
    Snapshot {
        /// It.
        snapshot: Box<RoomSnapshot>,
    },
    /// Are you still there. Every ten seconds, on every connection.
    Ping,
    /// The clock, with enough to work out the offset and the round trip.
    TimeReply {
        /// The client's clock when it asked.
        sent: WireTime,
        /// The coordinator's clock when the question arrived.
        received: WireTime,
        /// The coordinator's clock when it answered.
        replied: WireTime,
    },
    /// Somebody joined, came back, went away, or changed.
    MemberChanged {
        /// Them.
        member: Box<MemberInfo>,
    },
    /// Somebody left, or their grace window ran out.
    MemberGone {
        /// Who.
        member: MemberId,
    },
    /// The playlist changed: added to, reordered or shortened.
    PlaylistChanged {
        /// The order.
        entries: Vec<EntryId>,
        /// The entries themselves.
        details: Vec<EntryInfo>,
    },
    /// One entry changed: somebody can play it now, or its feature track arrived.
    EntryChanged {
        /// It.
        entry: Box<EntryInfo>,
    },
    /// How you now stand with one entry. Sent to the member it concerns.
    SourceStatus {
        /// Which entry.
        entry: EntryId,
        /// Where you stand, and the mapping if it is known.
        holder: Holder,
    },
    /// The room is following somebody else, or nobody.
    LeaderChanged {
        /// Who, when anybody.
        leader: Option<LeaderInfo>,
    },
    /// Open the file dialog: the other half of this member asked for it.
    ///
    /// Only ever sent to an [`AttachmentKind::Agent`], and only to the member who asked. It is
    /// not a command about playback and carries no epoch.
    Pick,
    /// Open the file dialog to say which of this member's files is `entry`.
    ///
    /// Only ever sent to an [`AttachmentKind::Agent`], and only to the member who asked. What
    /// comes back is a [`ClientFrame::Declare`] for that entry, not a new one.
    PickFor {
        /// Which entry the answer is about.
        entry: EntryId,
    },
    /// What this member's own agent had to say, for this member only.
    ///
    /// See [`ClientFrame::Notice`]. Never broadcast, never kept, never narrated.
    Noticed {
        /// What to show.
        text: String,
    },
    /// Do this.
    Act(Command),
    /// Somebody said something, or the room did.
    Said {
        /// What.
        line: ChatLine,
    },
    /// That could not be done.
    Rejected {
        /// Why.
        reason: Rejection,
    },
}

impl SourceMap {
    /// The mapping a holder should use before anything has been measured.
    #[must_use]
    pub fn manual(offset: ContentTicks) -> Self {
        Self { scale: 1.0, offset }
    }
}
