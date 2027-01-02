//! The room: the one thing that knows everything, and the only thing that decides anything.
//!
//! Everything else in this crate is a piece the room uses — [`crate::roster`] for who is here,
//! [`crate::source`] for whose copy maps onto what, [`mod@crate::score`] for how steady somebody
//! has been, [`crate::election`] for whose clock the others follow. This module is where those
//! pieces meet, and it is deliberately the only place in the coordinator where a *decision* is
//! made. The agents measure and obey; the web draws; the server moves bytes.
//!
//! It does no input or output and it never reads the clock. Every method is handed the time
//! and returns [`Effect`]s for somebody else to carry out, which is what makes a two-hour film
//! testable in microseconds.
//!
//! # The position is derived
//!
//! The one thing to understand before changing anything here. While an entry plays, the room
//! stores **where it started and when**, never where it is now. A stored position has to be
//! advanced on every tick and is wrong in between; a position derived from a start point and a
//! start time cannot go stale, cannot drift against the clock, and cannot be forgotten by a
//! code path that failed to update it. [`Playback::position`] computes it.
//!
//! # Nobody blocks anybody
//!
//! Two bounds enforce the principle, and both exist because the alternative is one person's bad
//! evening becoming everybody's:
//!
//! - **Starting** does not require that everybody holds the file. Those who do, watch. Those who
//!   do not, see red and go and find it. The playlist is never gated on being complete.
//! - **Waiting** for somebody to fill their buffer is capped at [`MAX_WAIT`]. Past it the room
//!   plays on and the straggler catches up by seeking, which is a worse few seconds for one
//!   person instead of an open-ended stop for everybody.

use crate::election::{Candidate, Election, LeaderChange, Playing};
use crate::member::Presence;
use crate::roster::{Arrival, Roster, SETTLE, Vacancy};
use crate::score::{score, start_delay_ms, tolerance_ms};
use crate::source::{REALIGNMENT_INTERVAL, SourceState};
use proto::frames::{Metrics, NewEntry, ServerFrame, SourceDeclaration};
use proto::ids::{
    AttachmentId, AttachmentKind, EntryId, MemberId, RoomId, RoomToken, ThumbnailId, WireTime,
};
use proto::room::{
    ChatLine, EntryInfo, Holder, LeaderInfo, MemberInfo, Playback as WirePlayback, RoomSnapshot,
};
use proto::{ContentTicks, LeaderChangeReason, TICKS_PER_MS};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::time::{Duration, Instant};

/// The longest the room holds still for somebody who is filling their buffer.
///
/// Mid-film buffering is worth a short wait: it is usually seconds, and stopping for it is
/// kinder than making somebody seek. Open-ended, though, it is one person's disk or network
/// deciding when everybody else gets to watch a film, which is the thing this project refuses
/// to build. Past this the room plays on.
pub const MAX_WAIT: Duration = Duration::from_secs(10);

/// How far the room's own notion of the position may sit from the leader's measurement before
/// the room moves onto the measurement.
///
/// Not a tolerance for players — each member has its own, from [`mod@crate::score`] — but a
/// deadband for the room's clock. Every heartbeat disagrees by a little, because a position
/// read off a decoding player and a position worked out by arithmetic are never the same
/// number to the millisecond. What it is *not* sized for is the link: the reading is compared
/// at the moment it was taken, so however long the frame spent in flight does not enter the
/// comparison at all. A quarter of a second is well above a player's own reading noise and
/// well below anything a person notices.
pub const RESYNC_THRESHOLD: ContentTicks = ContentTicks(250 * TICKS_PER_MS);

/// How stale a heartbeat's own timestamp may be and still move the room's clock.
///
/// A reading older than this is not so much wrong as unusable: either the member's estimate of
/// this clock is badly out, or the frame sat in a queue for longer than the room would wait for
/// anything, and in both cases the room is better off going on extrapolating. Comfortably past
/// [`crate::election::HEARTBEAT_TIMEOUT`], so a heartbeat that still counts for liveness is
/// never thrown away here.
pub const MAX_HEARTBEAT_AGE: Duration = Duration::from_secs(5);

/// How far ahead of the coordinator's own clock a heartbeat may claim to have been read.
///
/// Nothing is measured in the future. The slack covers the rounding and the half millisecond
/// the agent's offset is allowed to be out by; past it the member's estimate of this clock is
/// broken, and a reading that cannot be placed on the room's timeline cannot anchor it.
pub const MAX_HEARTBEAT_LEAD: Duration = Duration::from_millis(1_000);

/// The most drift anybody can ask to put up with, in milliseconds.
///
/// Not a safety limit -- somebody who wants ten seconds of slack is welcome to them, and it is
/// their own evening -- but a bound on a number that arrives over a socket and is rendered by
/// everybody else's room.
pub const MAX_MANUAL_TOLERANCE_MS: i64 = 10_000;

/// A duration as whole milliseconds, for comparing against wire times.
#[must_use]
fn ms(d: Duration) -> i64 {
    i64::try_from(d.as_millis()).unwrap_or(i64::MAX)
}

/// The longest name the room will carry.
///
/// Not a rule about what a name may be — it may be anything — but a bound on what one member
/// can make every other member's room render. Generous enough that nobody real runs into it.
pub const MAX_NAME: usize = 64;

/// How many chat lines the room keeps.
///
/// A room is not an archive, and the snapshot is sent whole on every arrival.
pub const CHAT_HISTORY: usize = 200;

/// The round trip assumed for somebody who has not reported one yet.
pub const DEFAULT_PING_MS: f64 = 60.0;

/// Something the server has to carry out.
///
/// The room decides and says so; it does not reach for a socket. Keeping these as values is
/// what lets a test assert on what the room *decided* rather than on what happened to be sent.
#[derive(Debug, Clone, PartialEq)]
pub enum Effect {
    /// Send this to everybody attached.
    Broadcast(Box<ServerFrame>),
    /// Send this to one member, on every connection they have.
    ToMember(MemberId, Box<ServerFrame>),
    /// Send this to exactly one connection, named by its id.
    ///
    /// Needed for the one frame that is *about* a connection rather than about a person:
    /// `Superseded` concerns the socket being replaced, and sending it to the member would
    /// deliver "you were replaced" to the socket doing the replacing — which a client treats
    /// as final, so reconnection would break outright. By the time it is sent the socket is no
    /// longer among the member's attachments, so nothing else can reach it.
    ToAttachment(AttachmentId, Box<ServerFrame>),
    /// Send this to one member's **agent** connection only, and to nothing else.
    ///
    /// Separate from `ToMember` because the agent is the only thing that touches files: a
    /// frame meant for it must not also reach the browser, which has no business opening a
    /// file dialog and no way to answer one.
    ToAgent(MemberId, Box<ServerFrame>),
    /// A line for whoever is reading the coordinator's output: what the room just did.
    ///
    /// The room decides and the server speaks; a pure core cannot print. Only for the handful of
    /// things that are invisible from outside and impossible to diagnose without -- re-anchoring
    /// the room's clock, above all, which every player in the room has to follow and which
    /// nothing in any agent's log can tell apart from a player that cannot hold a position.
    Note(String),
    /// Correlate this member's audio against the entry's feature track, off the room's task.
    ///
    /// The room never does this work itself: it is tens of millions of float operations, and
    /// the room's task has a film to keep in step meanwhile.
    Correlate {
        /// Against which entry's content reference.
        entry: EntryId,
        /// Whose copy.
        member: MemberId,
    },
    /// Forget this room: everybody has abandoned or left it.
    Wipe,
}

/// One playlist entry.
///
/// The member who added it is its **content reference**: their copy defines what time means
/// for this entry, for ever, and everybody else's copy is mapped onto it. That is a different
/// thing from the leader, who is the *timing* reference and is elected and re-elected; see
/// `docs/coordinator.md` §2.
#[derive(Debug, Clone)]
pub struct Entry {
    /// Which entry.
    pub id: EntryId,
    /// What it is called, derived from the file by whoever added it.
    pub title: String,
    /// How long the content reference's copy runs.
    pub duration: ContentTicks,
    /// The quick hash of the content reference's copy.
    pub quick_hash: String,
    /// Its representative frame, once one has arrived.
    pub thumbnail: Option<ThumbnailId>,
    /// Whose copy defines content time here. Fixed when the entry is added.
    pub added_by: MemberId,
    /// Whether the feature track has arrived, without which nobody can be aligned.
    pub alignable: bool,
    /// How each member stands with respect to this entry, and where their copy is.
    pub holders: BTreeMap<MemberId, Held>,
}

/// One member's copy of one entry.
///
/// The path lives here rather than in [`SourceState`] because it is a fact about the file and
/// not a step in the alignment: it is true before any measurement and stays true after one
/// fails. It travels back down to every client, which is how the room shows which copy each
/// member matched.
#[derive(Debug, Clone)]
pub struct Held {
    /// How their copy relates to the content reference.
    pub state: SourceState,
    /// Where the file is on their machine.
    pub path: String,
    /// A shift they set by hand, which outlives any measurement and any re-declaration: it is
    /// their standing opinion about their own copy, and the room never overrules it.
    pub manual: Option<ContentTicks>,
}

impl Entry {
    /// Whether this member could keep the time while this entry plays.
    #[must_use]
    pub fn playable_by(&self, who: &MemberId) -> bool {
        self.holders.get(who).is_some_and(|h| h.state.can_lead())
    }

    /// The wire projection.
    #[must_use]
    pub fn to_wire(&self) -> EntryInfo {
        let mut holders: Vec<Holder> = self
            .holders
            .iter()
            .map(|(member, held)| Holder {
                member: member.clone(),
                holding: held.state.to_wire(),
                map: held.state.map(),
                path: held.path.clone(),
                manual: held.manual,
            })
            .collect();
        holders.sort_by(|a, b| a.member.cmp(&b.member));

        EntryInfo {
            id: self.id.clone(),
            title: self.title.clone(),
            duration: self.duration,
            quick_hash: self.quick_hash.clone(),
            thumbnail: self.thumbnail.clone(),
            added_by: self.added_by.clone(),
            alignable: self.alignable,
            holders,
        }
    }
}

/// What the room is doing.
///
/// Note what is *not* here: a current position. See the module documentation.
#[derive(Debug, Clone, PartialEq)]
pub enum Playback {
    /// Nothing is playing.
    Idle,
    /// Everybody has been told to get ready, and playback begins at `until`.
    ///
    /// This covers both starting an entry and resuming after somebody buffered. The deadline
    /// is always set, so there is no way to wait for ever.
    Waiting {
        /// Which entry.
        entry: EntryId,
        /// Where it will start.
        position: ContentTicks,
        /// When it starts, whoever is or is not ready by then.
        until: Instant,
    },
    /// An entry is playing: it was at `from` at `since`, and the rest is arithmetic.
    Playing {
        /// Which entry.
        entry: EntryId,
        /// Where it was at `since`.
        from: ContentTicks,
        /// When it was there.
        since: Instant,
    },
    /// An entry is paused.
    Paused {
        /// Which entry.
        entry: EntryId,
        /// Where.
        position: ContentTicks,
    },
}

impl Playback {
    /// Which entry this concerns, if any.
    #[must_use]
    pub fn entry(&self) -> Option<&EntryId> {
        match self {
            Self::Idle => None,
            Self::Waiting { entry, .. }
            | Self::Playing { entry, .. }
            | Self::Paused { entry, .. } => Some(entry),
        }
    }

    /// Where the entry is now.
    ///
    /// Derived while playing, which is the whole point: there is no stored position to go
    /// stale, and no tick that has to remember to advance it.
    #[must_use]
    pub fn position(&self, now: Instant) -> Option<ContentTicks> {
        match self {
            Self::Idle => None,
            Self::Waiting { position, .. } | Self::Paused { position, .. } => Some(*position),
            Self::Playing { from, since, .. } => {
                let elapsed = now.saturating_duration_since(*since);
                let ticks = i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX) * TICKS_PER_MS;
                Some(ContentTicks(from.0.saturating_add(ticks)))
            }
        }
    }

    /// Whether the room counts as playing for the election's liveness timers.
    ///
    /// Waiting is not playing: a leader that is not playing while the room waits is doing
    /// exactly what it was told.
    #[must_use]
    pub fn playing(&self) -> Playing {
        match self {
            Self::Playing { since, .. } => Playing::Since(*since),
            Self::Idle | Self::Waiting { .. } | Self::Paused { .. } => Playing::No,
        }
    }
}

/// What a heartbeat says: where the leader's player was, and when it was there.
///
/// The four fields of `ClientFrame::Heartbeat` that are about the player, kept together
/// because they are only meaningful together. `position` without `at` is a number with no
/// moment attached, and a number with no moment attached is not a measurement: re-anchoring
/// the room is where taking the two apart used to turn a slow link into drift.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reading {
    /// Which entry the player was on.
    pub entry: EntryId,
    /// Where it was, on the content timeline.
    pub position: ContentTicks,
    /// When it was there, by the member's own clock corrected to this one.
    pub at: WireTime,
    /// Whether it was actually playing.
    pub is_playing: bool,
}

/// A room.
#[derive(Debug)]
pub struct Room {
    id: RoomId,
    token: RoomToken,
    roster: Roster,
    playlist: Vec<Entry>,
    playback: Playback,
    election: Election,
    name: Option<String>,
    chat: VecDeque<ChatLine>,
    metrics: BTreeMap<MemberId, Metrics>,
    /// What each member asked to put up with, for the few who asked.
    manual_tolerance: BTreeMap<MemberId, i64>,
    /// Who asked for fluency over being in step. Their agent moves nothing while it plays.
    smooth: BTreeSet<MemberId>,
    buffering: BTreeMap<MemberId, bool>,
    /// The monotonic and wall clocks, paired once, so wire times can be derived from instants.
    clock: (Instant, WireTime),
}

impl Room {
    /// A new, empty room.
    #[must_use]
    pub fn new(id: RoomId, token: RoomToken, now: Instant, wall: WireTime) -> Self {
        Self {
            id,
            token,
            roster: Roster::new(now),
            playlist: Vec::new(),
            playback: Playback::Idle,
            name: None,
            election: Election::new(),
            chat: VecDeque::new(),
            metrics: BTreeMap::new(),
            manual_tolerance: BTreeMap::new(),
            smooth: BTreeSet::new(),
            buffering: BTreeMap::new(),
            clock: (now, wall),
        }
    }

    /// Which room.
    #[must_use]
    pub fn id(&self) -> &RoomId {
        &self.id
    }

    /// Its token, which is the whole of membership. Anybody holding it is in.
    #[must_use]
    pub fn token(&self) -> &RoomToken {
        &self.token
    }

    /// Who is in it.
    #[must_use]
    pub fn roster(&self) -> &Roster {
        &self.roster
    }

    /// The playlist, in order.
    #[must_use]
    pub fn playlist(&self) -> &[Entry] {
        &self.playlist
    }

    /// What it is doing.
    #[must_use]
    pub fn playback(&self) -> &Playback {
        &self.playback
    }

    /// Whose clock it follows.
    #[must_use]
    pub fn leader(&self) -> Option<&MemberId> {
        self.election.leader()
    }

    /// A monotonic instant as a wall-clock time for the wire.
    #[must_use]
    pub fn wire(&self, at: Instant) -> WireTime {
        let (base, wall) = self.clock;
        let delta = if at >= base {
            i64::try_from(at.duration_since(base).as_millis()).unwrap_or(i64::MAX)
        } else {
            -i64::try_from(base.duration_since(at).as_millis()).unwrap_or(i64::MAX)
        };
        WireTime(wall.0.saturating_add(delta))
    }

    // ---- membership -------------------------------------------------------------------

    /// Takes a connection, reviving a member the room still holds or admitting a new one.
    ///
    /// See [`Roster::arrive`]: an id this room did not mint is not honoured.
    pub fn hello(
        &mut self,
        claimed: Option<MemberId>,
        fresh: MemberId,
        name: String,
        kind: AttachmentKind,
        at: AttachmentId,
        now: Instant,
    ) -> (MemberId, Arrival, Vec<Effect>) {
        let (who, arrival, displaced) = self.roster.arrive(claimed, fresh, name, kind, at, now);

        let mut effects = Vec::new();
        if let Some(stale) = displaced {
            effects.push(Effect::ToAttachment(
                stale,
                Box::new(ServerFrame::Rejected {
                    reason: proto::frames::Rejection::Superseded,
                }),
            ));
        }
        match arrival {
            Arrival::Joined => self.narrate("room.memberJoined", Some(who.clone()), now),
            Arrival::Returned => self.narrate("room.memberReturned", Some(who.clone()), now),
            Arrival::Attached => {}
        }
        effects.extend(self.member_changed(&who));
        effects.extend(self.settle(now));
        (who, arrival, effects)
    }

    /// Takes somebody off the list because they pressed leave.
    pub fn leave(&mut self, who: &MemberId, now: Instant) -> Vec<Effect> {
        if self.roster.leave(who, now).is_none() {
            return Vec::new();
        }
        self.metrics.remove(who);
        self.buffering.remove(who);
        self.narrate("room.memberLeft", Some(who.clone()), now);

        let mut effects = vec![Effect::Broadcast(Box::new(ServerFrame::MemberGone {
            member: who.clone(),
        }))];
        effects.extend(self.settle(now));
        effects
    }

    /// Lets go of one connection. This is not leaving.
    pub fn detach(&mut self, at: AttachmentId, now: Instant) -> Vec<Effect> {
        let Some((who, last)) = self.roster.detach(at, now) else {
            return Vec::new();
        };
        if last {
            self.buffering.insert(who.clone(), false);
            self.narrate("room.memberAbandoned", Some(who.clone()), now);
        }
        let mut effects: Vec<Effect> = self.member_changed(&who).into_iter().collect();
        effects.extend(self.settle(now));
        effects
    }

    // ---- the playlist -----------------------------------------------------------------

    /// Adds entries, contributed by one member, at the end of the playlist.
    ///
    /// Whoever adds an entry becomes its content reference, and stays so even if they later
    /// leave: the coordinator keeps the duration and the feature track, so the timeline
    /// outlives its contributor. An entry is never orphaned by somebody going home.
    /// The ids come from the caller rather than from here, so the room stays free of
    /// randomness and a test can say what it means.
    pub fn add_entries(
        &mut self,
        by: &MemberId,
        entries: Vec<(EntryId, NewEntry)>,
        now: Instant,
    ) -> Vec<Effect> {
        if self.roster.get(by).is_none() {
            return Vec::new();
        }
        for (id, new) in entries {
            let mut holders = BTreeMap::new();
            // The contributor holds their own copy exactly, by definition: it *is* the content.
            holders.insert(
                by.clone(),
                Held {
                    state: SourceState::Exact,
                    path: new.path,
                    manual: None,
                },
            );
            self.playlist.push(Entry {
                id,
                title: new.title,
                duration: new.duration,
                quick_hash: new.quick_hash,
                thumbnail: new.thumbnail,
                added_by: by.clone(),
                alignable: false,
                holders,
            });
        }
        vec![Effect::Broadcast(Box::new(ServerFrame::PlaylistChanged {
            entries: self.order(),
            details: self.details(),
        }))]
        .into_iter()
        .chain(self.settle(now))
        .collect()
    }

    /// Removes an entry. Anybody may: there is no authority in a room.
    pub fn remove_entry(&mut self, entry: &EntryId, now: Instant) -> Vec<Effect> {
        let before = self.playlist.len();
        self.playlist.retain(|e| &e.id != entry);
        if self.playlist.len() == before {
            return Vec::new();
        }

        let mut effects = Vec::new();
        if self.playback.entry() == Some(entry) {
            self.playback = Playback::Idle;
            effects.push(Effect::Broadcast(Box::new(ServerFrame::Act(
                proto::frames::Command::Stop,
            ))));
        }
        effects.push(Effect::Broadcast(Box::new(ServerFrame::PlaylistChanged {
            entries: self.order(),
            details: self.details(),
        })));
        effects.extend(self.settle(now));
        effects
    }

    /// Moves an entry to a new index, clamped into the playlist.
    pub fn move_entry(&mut self, entry: &EntryId, to: usize) -> Vec<Effect> {
        let Some(from) = self.playlist.iter().position(|e| &e.id == entry) else {
            return Vec::new();
        };
        let to = to.min(self.playlist.len() - 1);
        if to == from {
            return Vec::new();
        }
        let moved = self.playlist.remove(from);
        self.playlist.insert(to, moved);
        vec![Effect::Broadcast(Box::new(ServerFrame::PlaylistChanged {
            entries: self.order(),
            details: self.details(),
        }))]
    }

    /// Records the feature track having arrived for an entry, which is what makes it alignable.
    pub fn features_arrived(&mut self, entry: &EntryId, now: Instant) -> Vec<Effect> {
        let Some(found) = self.playlist.iter_mut().find(|e| &e.id == entry) else {
            return Vec::new();
        };
        if found.alignable {
            return Vec::new();
        }
        found.alignable = true;
        let mut effects = vec![Effect::Broadcast(Box::new(ServerFrame::EntryChanged {
            entry: Box::new(found.to_wire()),
        }))];
        effects.extend(self.start_pending_alignments(now));
        effects
    }

    // ---- sources ----------------------------------------------------------------------

    /// Takes a member's declaration of the copy they hold of an entry.
    pub fn declare(
        &mut self,
        who: &MemberId,
        entry: &EntryId,
        declaration: &SourceDeclaration,
        now: Instant,
    ) -> Vec<Effect> {
        if self.roster.get(who).is_none() {
            return Vec::new();
        }
        let Some(found) = self.playlist.iter_mut().find(|e| &e.id == entry) else {
            return Vec::new();
        };

        let manual = found.holders.get(who).and_then(|h| h.manual);
        let state = SourceState::match_declaration(
            &declaration.quick_hash,
            declaration.duration,
            &found.quick_hash,
            found.duration,
            manual,
        );
        found.holders.insert(
            who.clone(),
            Held {
                state,
                path: declaration.path.clone(),
                manual,
            },
        );

        let wire = found.to_wire();
        let mut effects = vec![Effect::Broadcast(Box::new(ServerFrame::EntryChanged {
            entry: Box::new(wire.clone()),
        }))];
        effects.extend(Self::holder_status(&wire, who));
        effects.extend(self.start_pending_alignments(now));
        effects.extend(self.settle(now));
        effects
    }

    /// Records the outcome of a correlation.
    pub fn alignment_finished(
        &mut self,
        who: &MemberId,
        entry: &EntryId,
        measured: Option<(proto::SourceMap, f64)>,
        now: Instant,
    ) -> Vec<Effect> {
        let Some(found) = self.playlist.iter_mut().find(|e| &e.id == entry) else {
            return Vec::new();
        };
        let Some(held) = found.holders.get_mut(who) else {
            return Vec::new();
        };
        held.state.finish_alignment(measured, now);

        let wire = found.to_wire();
        let mut effects = vec![Effect::Broadcast(Box::new(ServerFrame::EntryChanged {
            entry: Box::new(wire.clone()),
        }))];
        effects.extend(Self::holder_status(&wire, who));
        effects.extend(self.settle(now));
        effects
    }

    /// Sets a member's manual offset for an entry, which they may always do.
    pub fn set_manual_offset(
        &mut self,
        who: &MemberId,
        entry: &EntryId,
        offset: ContentTicks,
        now: Instant,
    ) -> Vec<Effect> {
        let Some(found) = self.playlist.iter_mut().find(|e| &e.id == entry) else {
            return Vec::new();
        };
        let Some(held) = found.holders.get_mut(who) else {
            return Vec::new();
        };
        held.manual = Some(offset);
        held.state.set_manual_offset(offset);

        let wire = found.to_wire();
        let mut effects = vec![Effect::Broadcast(Box::new(ServerFrame::EntryChanged {
            entry: Box::new(wire.clone()),
        }))];
        effects.extend(Self::holder_status(&wire, who));
        effects.extend(self.settle(now));
        effects
    }

    /// Tells one member how they now stand with one entry.
    ///
    /// `EntryChanged` already carries every holder, so this says nothing new to the room -- but
    /// it says it *to the person whose copy it is*, which is a different thing. Theirs is the
    /// only standing they can act on: find another file, nudge an offset, or wait while it is
    /// measured. Without it a client learns its own verdict only by diffing a broadcast about
    /// everybody against the one it had before, and the one frame on the wire for saying it
    /// plainly went unsent.
    fn holder_status(entry: &EntryInfo, who: &MemberId) -> Option<Effect> {
        let holder = entry.holders.iter().find(|h| &h.member == who)?;
        Some(Effect::ToMember(
            who.clone(),
            Box::new(ServerFrame::SourceStatus {
                entry: entry.id.clone(),
                holder: holder.clone(),
            }),
        ))
    }

    /// Starts a correlation for everybody who needs one and can have one now.
    fn start_pending_alignments(&mut self, now: Instant) -> Vec<Effect> {
        let mut effects = Vec::new();
        for entry in &mut self.playlist {
            if !entry.alignable {
                continue;
            }
            let id = entry.id.clone();
            let mut begun = Vec::new();
            for (member, held) in &mut entry.holders {
                if held.state.begin_alignment(now) {
                    begun.push(member.clone());
                    effects.push(Effect::Correlate {
                        entry: id.clone(),
                        member: member.clone(),
                    });
                }
            }
            // Of every standing, this is the one worth telling somebody about at once: the room
            // is measuring their copy and has nothing to measure with until they send it.
            if !begun.is_empty() {
                let wire = entry.to_wire();
                effects.push(Effect::Broadcast(Box::new(ServerFrame::EntryChanged {
                    entry: Box::new(wire.clone()),
                })));
                effects.extend(begun.iter().filter_map(|m| Self::holder_status(&wire, m)));
            }
        }
        effects
    }

    // ---- playback ---------------------------------------------------------------------

    /// Starts an entry, from the beginning or from a position.
    ///
    /// Anybody may. Nobody has to hold the file for the room to watch it, and the people who
    /// do not are not consulted: they see red and go and find it.
    pub fn play(&mut self, entry: &EntryId, from: ContentTicks, now: Instant) -> Vec<Effect> {
        if !self.playlist.iter().any(|e| &e.id == entry) {
            return Vec::new();
        }
        let until = now + Duration::from_millis(self.start_delay_ms().unsigned_abs());
        self.playback = Playback::Waiting {
            entry: entry.clone(),
            position: from,
            until,
        };
        let mut effects = vec![Effect::Broadcast(Box::new(ServerFrame::Act(
            proto::frames::Command::Play {
                entry: entry.clone(),
                position: from,
                at: self.wire(until),
            },
        )))];
        effects.extend(self.settle(now));
        effects
    }

    /// Pauses wherever the room is.
    pub fn pause(&mut self, now: Instant) -> Vec<Effect> {
        let (Some(entry), Some(position)) =
            (self.playback.entry().cloned(), self.playback.position(now))
        else {
            return Vec::new();
        };
        self.playback = Playback::Paused {
            entry: entry.clone(),
            position,
        };
        let mut effects = vec![Effect::Broadcast(Box::new(ServerFrame::Act(
            proto::frames::Command::Pause { entry, position },
        )))];
        effects.extend(self.settle(now));
        effects
    }

    /// Resumes from where it was paused.
    pub fn resume(&mut self, now: Instant) -> Vec<Effect> {
        let Playback::Paused { entry, position } = self.playback.clone() else {
            return Vec::new();
        };
        self.play(&entry, position, now)
    }

    /// Seeks, which pauses nothing: the room jumps and keeps going as it was.
    pub fn seek(&mut self, to: ContentTicks, now: Instant) -> Vec<Effect> {
        let Some(entry) = self.playback.entry().cloned() else {
            return Vec::new();
        };
        match self.playback {
            Playback::Paused { .. } => {
                self.playback = Playback::Paused {
                    entry: entry.clone(),
                    position: to,
                };
            }
            _ => return self.play(&entry, to, now),
        }
        vec![Effect::Broadcast(Box::new(ServerFrame::Act(
            proto::frames::Command::Seek {
                entry,
                position: to,
                at: self.wire(now),
            },
        )))]
    }

    /// Stops.
    pub fn stop(&mut self, now: Instant) -> Vec<Effect> {
        if matches!(self.playback, Playback::Idle) {
            return Vec::new();
        }
        self.playback = Playback::Idle;
        let mut effects = vec![Effect::Broadcast(Box::new(ServerFrame::Act(
            proto::frames::Command::Stop,
        )))];
        effects.extend(self.settle(now));
        effects
    }

    /// Stops when what is playing has run to its end.
    ///
    /// Nothing else notices. A player that reaches the last frame says it is no longer
    /// playing, and to the election that is indistinguishable from a player that broke: three
    /// seconds later the leader is failed over as `Stalled`, and the member who replaces it is
    /// at the end of *its* copy too, so the room spends the credits changing leader every
    /// three seconds until nobody is left to try. The position, meanwhile, goes on being
    /// extrapolated past the end of the film, because it is derived from a start point and
    /// nothing was ever going to stop it.
    ///
    /// So the room stops itself. Not the next entry -- a playlist does not play itself here,
    /// and somebody presses the next one when they are ready -- just the end of this one,
    /// said out loud, once.
    ///
    /// The duration is the content reference's, which is the timeline the position is already
    /// on, so this is one comparison and no new state. An entry whose duration is not known
    /// yet (zero) is left alone: a room that stopped the instant it started would be worse
    /// than one that runs long.
    fn finish_if_over(&mut self, now: Instant) -> Vec<Effect> {
        let Playback::Playing { entry, .. } = &self.playback else {
            return Vec::new();
        };
        let entry = entry.clone();
        let Some(duration) = self
            .playlist
            .iter()
            .find(|e| e.id == entry)
            .map(|e| e.duration)
            .filter(|d| d.0 > 0)
        else {
            return Vec::new();
        };
        let Some(position) = self.playback.position(now) else {
            return Vec::new();
        };
        if position < duration {
            return Vec::new();
        }

        // Which it was matters, because "that one is over" and "all of them are over" are
        // different news and the room looks identical either way: idle, with a playlist.
        let last = self.playlist.last().is_some_and(|e| e.id == entry);
        let mut effects = self.stop(now);
        effects.push(self.narrate_now(
            if last {
                "room.playlistEnded"
            } else {
                "room.filmEnded"
            },
            now,
        ));
        effects
    }

    /// Records that a member is or is not filling its buffer.
    ///
    /// A buffering member makes the room wait, but only up to [`MAX_WAIT`].
    pub fn buffering(&mut self, who: &MemberId, filling: bool, now: Instant) -> Vec<Effect> {
        self.buffering.insert(who.clone(), filling);
        let changed: Vec<Effect> = self.member_changed(who).into_iter().collect();
        if !filling {
            return changed.into_iter().chain(self.settle(now)).collect();
        }
        let Playback::Playing { entry, .. } = self.playback.clone() else {
            return self.settle(now);
        };
        let Some(position) = self.playback.position(now) else {
            return self.settle(now);
        };

        self.playback = Playback::Waiting {
            entry: entry.clone(),
            position,
            until: now + MAX_WAIT,
        };
        let mut effects = vec![Effect::Broadcast(Box::new(ServerFrame::Act(
            proto::frames::Command::Pause { entry, position },
        )))];
        effects.extend(self.settle(now));
        effects
    }

    // ---- measurements and chat ----------------------------------------------------------

    /// Takes a member's reported metrics.
    pub fn report(&mut self, who: &MemberId, metrics: Metrics, now: Instant) -> Vec<Effect> {
        if self.roster.get(who).is_none() {
            return Vec::new();
        }
        self.metrics.insert(who.clone(), metrics);
        let mut effects: Vec<Effect> = self.member_changed(who).into_iter().collect();
        effects.extend(self.settle(now));
        effects
    }

    /// Takes what a member would rather put up with than be corrected for.
    ///
    /// **It can only ever ask for more room, never less.** The room keeps the larger of this and
    /// what the line measures, because being held closer than the measurement error is how a
    /// member ends up corrected by less than the noise it is being measured with -- the whole
    /// reason [`crate::score::tolerance_ms`] exists. So the slider in the room can buy comfort
    /// and cannot sell accuracy it does not have.
    ///
    /// `None` hands the last word back to the measurement.
    pub fn set_tolerance(&mut self, who: &MemberId, ms: Option<i64>, now: Instant) -> Vec<Effect> {
        if self.roster.get(who).is_none() {
            return Vec::new();
        }
        match ms {
            Some(asked) => {
                self.manual_tolerance
                    .insert(who.clone(), asked.clamp(0, MAX_MANUAL_TOLERANCE_MS));
            }
            None => {
                self.manual_tolerance.remove(who);
            }
        }
        let mut effects: Vec<Effect> = self.member_changed(who).into_iter().collect();
        effects.extend(self.settle(now));
        effects
    }

    /// Takes this member's choice of fluency over being in step.
    ///
    /// The room does nothing with it but carry it: the player it is about is on the member's own
    /// machine and the agent there is what obeys. It is broadcast like the tolerance so that
    /// everybody's row can say why one of them is allowed to drift -- a member nobody is
    /// correcting and a member whose agent has stopped answering look the same otherwise.
    pub fn set_smooth(&mut self, who: &MemberId, on: bool, now: Instant) -> Vec<Effect> {
        if self.roster.get(who).is_none() {
            return Vec::new();
        }
        if on {
            self.smooth.insert(who.clone());
        } else {
            self.smooth.remove(who);
        }
        let mut effects: Vec<Effect> = self.member_changed(who).into_iter().collect();
        effects.extend(self.settle(now));
        effects
    }

    /// How far a member may drift: what the line can manage, or what they asked for if it is more.
    fn tolerance_for(&self, who: &MemberId) -> f64 {
        let measured = tolerance_ms(self.metrics.get(who), DEFAULT_PING_MS);
        match self.manual_tolerance.get(who) {
            #[expect(
                clippy::cast_precision_loss,
                reason = "a tolerance is milliseconds, bounded by MAX_MANUAL_TOLERANCE_MS"
            )]
            Some(asked) => measured.max(*asked as f64),
            None => measured,
        }
    }

    /// Takes a heartbeat, which only counts from the leader and only at the current epoch.
    pub fn heartbeat(
        &mut self,
        who: &MemberId,
        epoch: proto::ids::Epoch,
        reading: &Reading,
        now: Instant,
    ) -> Vec<Effect> {
        if epoch != self.election.epoch() {
            return vec![Effect::ToMember(
                who.clone(),
                Box::new(ServerFrame::Rejected {
                    reason: proto::frames::Rejection::StaleEpoch,
                }),
            )];
        }
        let playing = self.playback.playing();
        self.election
            .record_heartbeat(who, reading.is_playing, playing, now);

        let mut effects = self.reanchor(who, reading, now);
        effects.extend(self.settle(now));
        effects
    }

    /// Moves the room's clock onto the leader's measured position, when they have drifted apart.
    ///
    /// This is what makes the leader the **timing reference** rather than merely the first
    /// member elected. The room's own position is an extrapolation from where playback started;
    /// the leader's is a reading off a real player that has been decoding a real file. When they
    /// disagree, the measurement wins — *measure, never predict* — and the room says so with a
    /// `Sync` so everybody else corrects too.
    ///
    /// **The reading is placed at `at`, the moment it was taken, and never at the moment it
    /// arrived.** The agent samples `position` and `at` from the same instant and says so; the
    /// difference between `at` and now is the link, and the link is not drift. Anchoring on
    /// arrival instead makes the leader's one-way delay look exactly like a leader that is
    /// running behind, and on a line where that delay is a few hundred milliseconds — a phone's
    /// hotspot, say — it crosses [`RESYNC_THRESHOLD`] on its own. The room then steps its clock
    /// back by the delay, tells everybody to correct to it, and does it again on the next spike,
    /// so a jittery link is turned into a room that tugs. The field to do it properly has been
    /// on the wire from the first version.
    ///
    /// Four conditions, each of which is a bug if dropped:
    ///
    /// - **Only the leader.** Anybody else's position is their own problem to fix against the
    ///   room, not the room's to adopt.
    /// - **Only for the entry the room is playing.** A heartbeat about something else is from a
    ///   player that has not caught up with a change yet, and following it would drag the room
    ///   onto a film it had left.
    /// - **Only a reading that can be placed.** See [`MAX_HEARTBEAT_AGE`] and
    ///   [`MAX_HEARTBEAT_LEAD`]: a timestamp outside that window says the member cannot tell
    ///   what time it is here, and a position with no usable moment attached is not a
    ///   measurement of anything.
    /// - **Only past [`RESYNC_THRESHOLD`].** A reading off a decoding player and a position
    ///   worked out by arithmetic always disagree a little. Re-anchoring on every heartbeat
    ///   would make that noise the room's clock.
    fn reanchor(&mut self, who: &MemberId, reading: &Reading, now: Instant) -> Vec<Effect> {
        if self.election.leader() != Some(who) {
            return Vec::new();
        }
        let Playback::Playing {
            entry: current,
            from,
            since,
        } = self.playback.clone()
        else {
            return Vec::new();
        };
        if current != reading.entry {
            return Vec::new();
        }
        let Reading { position, at, .. } = *reading;

        // How long ago the reading was taken, on this clock. Negative means it claims to be
        // from the future, which a little of is rounding and a lot of is a broken estimate.
        let behind_by = self.wire(now).0.saturating_sub(at.0);
        if behind_by > ms(MAX_HEARTBEAT_AGE) || behind_by < -ms(MAX_HEARTBEAT_LEAD) {
            return Vec::new();
        }

        // Where the room had the entry at that same moment, by the same arithmetic the rest of
        // the room uses, extrapolated backwards rather than forwards. Like against like.
        let elapsed_ms = at.0.saturating_sub(self.wire(since).0);
        let derived = ContentTicks(
            from.0
                .saturating_add(elapsed_ms.saturating_mul(TICKS_PER_MS)),
        );

        let apart = (position.0 - derived.0).abs();
        if apart <= RESYNC_THRESHOLD.0 {
            return Vec::new();
        }

        // Carried forward from when it was measured to now, for the same reason: the anchor is
        // where the leader *is*, not where it was while the frame was in flight. Without this
        // the room would step back by `behind_by` on every re-anchor, which is the bug above
        // wearing a different hat.
        let carried = ContentTicks(
            position
                .0
                .saturating_add(behind_by.saturating_mul(TICKS_PER_MS)),
        );

        self.playback = Playback::Playing {
            entry: current.clone(),
            from: carried,
            since: now,
        };
        // How far the room's own clock just moved, which is what every other member is about to
        // follow. A room doing this every few seconds is the thing to look for: the threshold
        // above is a fixed 250 ms, and on a link whose round trip is of that order the leader's
        // reading and the room's arithmetic disagree by that much on noise alone.
        let step_ms = (carried.0 - derived.0) / TICKS_PER_MS;
        vec![
            Effect::Note(format!(
                "room clock re-anchored {step_ms:+} ms onto the leader's reading \
                 (apart {} ms, threshold {} ms, reading {} ms old)",
                apart / TICKS_PER_MS,
                RESYNC_THRESHOLD.0 / TICKS_PER_MS,
                behind_by,
            )),
            Effect::Broadcast(Box::new(ServerFrame::Act(proto::frames::Command::Sync {
                entry: current,
                position: carried,
                at: self.wire(now),
            }))),
        ]
    }

    /// Takes a line of chat.
    pub fn say(&mut self, who: &MemberId, text: String, now: Instant) -> Vec<Effect> {
        if self.roster.get(who).is_none() {
            return Vec::new();
        }
        let line = ChatLine {
            from: Some(who.clone()),
            text,
            about: None,
            at: self.wire(now),
        };
        self.push_chat(line.clone());
        vec![Effect::Broadcast(Box::new(ServerFrame::Said { line }))]
    }

    /// Writes a line in the room's own voice, as a translation key.
    ///
    /// The room's lines are exactly the ones with no `from`, which is what a client keys its
    /// catalogue lookup on; `about` is the only slot their text has for a person. Keeping the
    /// two apart is what stops anybody typing `room.memberLeft` into the chat and having the
    /// room appear to say it.
    /// The same, said out loud rather than only kept.
    ///
    /// [`Self::narrate`] puts a line in the history and leaves it to the next snapshot to
    /// carry it, which is fine for news that keeps. The end of a film is not that: it is the
    /// answer to "why did the picture stop", and an answer that arrives at the next snapshot
    /// is an answer nobody connects to the question.
    fn narrate_now(&mut self, key: &str, now: Instant) -> Effect {
        let line = ChatLine {
            from: None,
            text: key.to_string(),
            about: None,
            at: self.wire(now),
        };
        self.push_chat(line.clone());
        Effect::Broadcast(Box::new(ServerFrame::Said { line }))
    }

    fn narrate(&mut self, key: &str, about: Option<MemberId>, now: Instant) {
        let line = ChatLine {
            from: None,
            text: key.to_string(),
            about,
            at: self.wire(now),
        };
        self.push_chat(line);
    }

    /// Changes what somebody calls themselves.
    ///
    /// Anybody may, to themselves, at any time, and nobody may to anybody else — not because a
    /// permission says so but because the frame only ever arrives on that member's own
    /// connection. The name means nothing and proves nothing, so the only thing done to it is
    /// bounding it: trimmed, and refused when that leaves nothing, because an empty name is a
    /// member the room cannot draw.
    pub fn set_name(&mut self, who: &MemberId, name: &str, now: Instant) -> Vec<Effect> {
        let trimmed: String = name.trim().chars().take(MAX_NAME).collect();
        if trimmed.is_empty() {
            return Vec::new();
        }
        let Some(member) = self.roster.get_mut(who) else {
            return Vec::new();
        };
        if member.name() == trimmed {
            return Vec::new();
        }
        member.rename(trimmed);

        let mut effects: Vec<Effect> = self.member_changed(who).into_iter().collect();
        effects.extend(self.settle(now));
        effects
    }

    /// Names the room, or takes its name away.
    ///
    /// Anybody may, because there is nobody who may not — the room has no owner and this is not
    /// a setting, it is a note on the door. An empty name is not a refusal but an erasure: the
    /// room goes back to having none, and clients go back to naming it after its id.
    pub fn set_room_name(&mut self, name: &str, now: Instant) -> Vec<Effect> {
        let trimmed: String = name.trim().chars().take(MAX_NAME).collect();
        let next = if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        };
        if next == self.name {
            return Vec::new();
        }
        self.name = next;
        vec![Effect::Broadcast(Box::new(ServerFrame::Snapshot {
            snapshot: Box::new(self.snapshot(now)),
        }))]
    }

    /// Says that one member's visible state changed, so the room need not wait for a snapshot.
    ///
    /// Without this nothing but the five-second snapshot ever reports a rename, an arrival or
    /// somebody dropping out, which makes the room feel broken in exactly the moments when
    /// somebody is watching it to see whether it works.
    fn member_changed(&self, who: &MemberId) -> Option<Effect> {
        let info = self.member_infos().into_iter().find(|m| &m.id == who)?;
        Some(Effect::Broadcast(Box::new(ServerFrame::MemberChanged {
            member: Box::new(info),
        })))
    }

    /// Relays a request for the file dialog to this member's own agent.
    ///
    /// The room half asks, the agent half answers with `AddEntries`. Nobody else hears it, and
    /// a member with no agent attached gets nothing, because there is nothing to ask.
    pub fn pick_files(&mut self, who: &MemberId) -> Vec<Effect> {
        let Some(member) = self.roster.get(who) else {
            return Vec::new();
        };
        if !member.attachments().has_agent() {
            return Vec::new();
        }
        vec![Effect::ToAgent(who.clone(), Box::new(ServerFrame::Pick))]
    }

    /// Relays what a member's agent had to say to that member's room half, and nowhere else.
    ///
    /// The coordinator does not read it and does not keep it: an agent speaks only to the
    /// person whose agent it is, and this is the only frame in the protocol that travels that
    /// way round. A member with nothing but an agent attached gets nothing, which is right --
    /// there is no page to put it on.
    pub fn notice(&mut self, who: &MemberId, text: String) -> Vec<Effect> {
        if text.is_empty() || self.roster.get(who).is_none() {
            return Vec::new();
        }
        vec![Effect::ToMember(
            who.clone(),
            Box::new(ServerFrame::Noticed { text }),
        )]
    }

    /// Relays a request to point at one entry's copy, to this member's own agent.
    ///
    /// The same relay as [`Self::pick_files`] and a different question: not "what shall I add"
    /// but "which of my files is that one". An entry the room does not have is not asked
    /// about, so a stale page cannot send its agent looking for something that was removed.
    pub fn pick_for(&mut self, who: &MemberId, entry: &EntryId) -> Vec<Effect> {
        let Some(member) = self.roster.get(who) else {
            return Vec::new();
        };
        if !member.attachments().has_agent() {
            return Vec::new();
        }
        if !self.playlist.iter().any(|e| &e.id == entry) {
            return Vec::new();
        }
        vec![Effect::ToAgent(
            who.clone(),
            Box::new(ServerFrame::PickFor {
                entry: entry.clone(),
            }),
        )]
    }

    fn push_chat(&mut self, line: ChatLine) {
        self.chat.push_back(line);
        while self.chat.len() > CHAT_HISTORY {
            self.chat.pop_front();
        }
    }

    // ---- the periodic pass ---------------------------------------------------------------

    /// Tells the room the machine was asleep, and for how long.
    ///
    /// Only the rest a room is waiting out counts sleep; see [`Roster::slept`] for why nothing
    /// else should.
    pub fn slept(&mut self, by: Duration) {
        self.roster.slept(by);
    }

    /// Everything that happens because time passed and not because anybody said anything.
    ///
    /// The server calls this on a timer. It ends waits whose deadline has come, times out
    /// alignments, asks for realignments, re-runs the election, and reports when the room is
    /// over.
    pub fn tick(&mut self, now: Instant) -> Vec<Effect> {
        let mut effects = Vec::new();

        if self.roster.should_wipe(now, SETTLE) {
            effects.push(Effect::Wipe);
            return effects;
        }

        // A wait that has run out starts playing, ready or not.
        if let Playback::Waiting {
            entry,
            position,
            until,
        } = self.playback.clone()
            && now >= until
        {
            self.playback = Playback::Playing {
                entry: entry.clone(),
                from: position,
                since: until,
            };
            effects.push(Effect::Broadcast(Box::new(ServerFrame::Act(
                proto::frames::Command::Play {
                    entry,
                    position,
                    at: self.wire(until),
                },
            ))));
        }

        // What ran to its end is over, and a room that does not notice is a room that breaks.
        effects.extend(self.finish_if_over(now));

        effects.extend(self.expire_alignments(now));
        effects.extend(self.start_pending_alignments(now));
        effects.extend(self.settle(now));
        effects
    }

    /// Gives up on correlations that have run too long, and asks for ones that have gone stale.
    fn expire_alignments(&mut self, now: Instant) -> Vec<Effect> {
        let mut effects = Vec::new();
        for entry in &mut self.playlist {
            let mut changed = Vec::new();
            for (member, held) in &mut entry.holders {
                if held.state.time_out_alignment(now) || held.state.stale(now, REALIGNMENT_INTERVAL)
                {
                    changed.push(member.clone());
                }
            }
            if !changed.is_empty() {
                let wire = entry.to_wire();
                effects.push(Effect::Broadcast(Box::new(ServerFrame::EntryChanged {
                    entry: Box::new(wire.clone()),
                })));
                effects.extend(changed.iter().filter_map(|m| Self::holder_status(&wire, m)));
            }
        }
        effects
    }

    /// Re-runs the election and announces a change.
    ///
    /// Called after anything that could alter who is fit to lead, which is nearly everything:
    /// somebody arriving, leaving, dropping out, finishing an alignment, reporting worse
    /// metrics, or the room changing entry.
    fn settle(&mut self, now: Instant) -> Vec<Effect> {
        let candidates = self.candidates();
        let playing = self.playback.playing();
        let Some(change) = self.election.evaluate(&candidates, playing, now) else {
            return Vec::new();
        };
        vec![Effect::Broadcast(Box::new(Self::announce(
            &change,
            self.election.epoch(),
            self.wire(now),
        )))]
    }

    fn announce(change: &LeaderChange, epoch: proto::ids::Epoch, at: WireTime) -> ServerFrame {
        ServerFrame::LeaderChanged {
            leader: change.next.clone().map(|member| LeaderInfo {
                member,
                epoch,
                reason: change.reason,
                since: at,
            }),
        }
    }

    /// Everybody, with their score and whether they could keep the time for what is playing.
    ///
    /// Eligibility is two things at once and both are necessary: they have to be reachable,
    /// and they have to hold a copy of the current entry that maps onto the content timeline.
    /// Somebody watching a different film cannot be the clock for this one.
    fn candidates(&self) -> Vec<Candidate> {
        let current = self
            .playback
            .entry()
            .and_then(|id| self.playlist.iter().find(|e| &e.id == id));

        self.roster
            .iter()
            .map(|member| {
                let id = member.id().clone();
                let here = matches!(member.presence(), Presence::Here { .. });
                let has_agent = member.attachments().has_agent();
                let state = current
                    .and_then(|e| e.holders.get(&id))
                    .map_or(SourceState::Exact, |h| h.state);
                let eligible = here
                    && has_agent
                    && match current {
                        // With nothing playing, holding a copy cannot be required.
                        None => true,
                        Some(_) => state.can_lead(),
                    };
                Candidate {
                    member: id.clone(),
                    score: score(self.metrics.get(&id), &state, DEFAULT_PING_MS),
                    eligible,
                }
            })
            .collect()
    }

    /// How long to hold the start for the slowest member, bounded.
    fn start_delay_ms(&self) -> i64 {
        let rtts: Vec<f64> = self
            .roster
            .iter()
            .filter(|m| matches!(m.presence(), Presence::Here { .. }))
            .map(|m| {
                self.metrics
                    .get(m.id())
                    .map_or(DEFAULT_PING_MS, |x| x.rtt_ms)
            })
            .collect();
        #[allow(clippy::cast_possible_truncation)]
        start_delay_ms(&rtts, DEFAULT_PING_MS as i64)
    }

    fn details(&self) -> Vec<EntryInfo> {
        self.playlist.iter().map(Entry::to_wire).collect()
    }

    fn order(&self) -> Vec<EntryId> {
        self.playlist.iter().map(|e| e.id.clone()).collect()
    }

    // ---- the snapshot -----------------------------------------------------------------

    /// Everything a client needs to draw the room.
    ///
    /// The same for everybody: a client works out what concerns it by comparing against its own
    /// id. One serialisation serves the whole room.
    #[must_use]
    pub fn snapshot(&self, now: Instant) -> RoomSnapshot {
        let leader = self.election.leader().cloned().map(|member| LeaderInfo {
            member,
            epoch: self.election.epoch(),
            reason: self
                .election
                .last_reason()
                .unwrap_or(LeaderChangeReason::Initial),
            since: self.wire(self.election.leader_since().unwrap_or(now)),
        });

        RoomSnapshot {
            room: self.id.clone(),
            name: self.name.clone(),
            members: self.member_infos(),
            entries: self.order(),
            details: self.details(),
            leader,
            playback: self.playback_wire(now),
            chat: self.chat.iter().cloned().collect(),
            now: self.wire(now),
        }
    }

    fn playback_wire(&self, _now: Instant) -> WirePlayback {
        match &self.playback {
            Playback::Idle => WirePlayback::Idle,
            Playback::Waiting {
                entry, position, ..
            } => WirePlayback::Waiting {
                entry: entry.clone(),
                position: *position,
            },
            Playback::Paused { entry, position } => WirePlayback::Paused {
                entry: entry.clone(),
                position: *position,
            },
            Playback::Playing { entry, from, since } => WirePlayback::Playing {
                entry: entry.clone(),
                position: *from,
                at: self.wire(*since),
            },
        }
    }

    fn member_infos(&self) -> Vec<MemberInfo> {
        let current = self
            .playback
            .entry()
            .and_then(|id| self.playlist.iter().find(|e| &e.id == id));

        self.roster
            .iter()
            .map(|member| {
                let id = member.id();
                let metrics = self.metrics.get(id);
                let state = current
                    .and_then(|e| e.holders.get(id))
                    .map_or(SourceState::Exact, |h| h.state);
                MemberInfo {
                    id: id.clone(),
                    name: member.name().to_string(),
                    presence: member.presence().to_wire(),
                    has_agent: member.attachments().has_agent(),
                    score: score(metrics, &state, DEFAULT_PING_MS),
                    rtt_ms: metrics.map_or(DEFAULT_PING_MS, |m| m.rtt_ms),
                    tolerance_ms: self.tolerance_for(id),
                    manual_tolerance_ms: self.manual_tolerance.get(id).copied(),
                    smooth: self.smooth.contains(id),
                    buffering: self.buffering.get(id).copied().unwrap_or(false),
                    on_battery: metrics.is_some_and(|m| m.on_battery),
                    drift_ms: metrics.map_or(0.0, |m| m.drift_ms),
                }
            })
            .collect()
    }

    /// Whether the room is over and should be forgotten.
    #[must_use]
    pub fn vacancy(&self) -> Vacancy {
        self.roster.vacancy()
    }
}

#[cfg(test)]
mod tests;
