//! One task per room, and the only thing in the coordinator that holds a [`Room`].
//!
//! The task owns its room outright: no lock, no `Arc`, no reentry, and no way for anything else
//! to touch it. Connections, uploads and finished correlations all arrive as [`RoomMsg`]s on one
//! queue, are handed to `core` in the order they came, and come back as [`Effect`]s this task
//! carries out. That is the whole design of `docs/coordinator.md` §6, and the reason [`Room`] is
//! deliberately not `Sync`.
//!
//! **Nothing here decides anything.** Every `match` arm either hands a frame to a method of
//! [`Room`] or moves bytes: a frame to the sockets of the people it concerns, a sample to a
//! blocking thread, a feature track into a buffer. Where this file looks like it is deciding
//! something — which socket is stale, when to measure, when the room is over — it is reading the
//! answer out of `core` and acting on it.
//!
//! Two things it does hold, because they are bytes rather than decisions:
//!
//! - the **feature track** of each entry, which only a correlation ever reads;
//! - the **latest alignment sample** of each member, which is what a correlation is run against.
//!
//! A correlation always goes to [`tokio::task::spawn_blocking`] and comes back as a message. It
//! is tens of millions of float operations and this task has a film to keep in step meanwhile.

use crate::align::Measurement;
use crate::config::Limits;
use crate::ids;
use crate::msg::{RoomMsg, Stored};
use crate::registry::{Handle, Registry};
use core_room::{Effect, Room};
use proto::frames::{ClientFrame, ServerFrame};
use proto::ids::{AttachmentId, AttachmentKind, EntryId, MemberId, RoomId, RoomToken};
use proto::{ContentTicks, LocalTicks, SourceMap, WireTime};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::mpsc;

/// How often the room is given the time: the one timer everything else is compared against.
///
/// Leader liveness, the buffering deadline, the hysteresis window and the end of the room are
/// all fields `core` compares against `now`, exactly as the elector this is ported from did. One
/// timer, not one per deadline.
pub const TICK: Duration = Duration::from_secs(1);

/// How often everybody is sent the whole truth again.
///
/// The snapshot is small and it is the only thing a client needs, so a room that drifts out of
/// step with its clients for five seconds is a room that corrects itself without anybody having
/// to describe a change frame by frame.
pub const SNAPSHOT: Duration = Duration::from_secs(5);

/// How many messages may be waiting for a room before its senders are made to wait.
const INBOX: usize = 256;

/// What a client is called when it offers no name at all.
///
/// Clients fill this in themselves — the room suggests one and you type over it if you care — so
/// this is only what is left when something connects without bothering.
const UNNAMED: &str = "Guest";

/// A room that has just been made, and the two names that open it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invite {
    /// Which room.
    pub room: RoomId,
    /// The whole of membership. Anybody holding it is in.
    pub token: RoomToken,
}

/// Makes a room and starts its task. `None` when the coordinator holds as many as it will.
///
/// The ids are minted here and nowhere else: `core` takes them as arguments so that it stays
/// free of randomness, and so a test can say what it means.
#[must_use]
pub fn create(registry: &Arc<Registry>) -> Option<Invite> {
    let now = Instant::now();
    let invite = Invite {
        room: ids::room(),
        token: ids::token(),
    };
    let (tx, inbox) = mpsc::channel(INBOX);
    let handle = Handle {
        id: invite.room.clone(),
        tx: tx.clone(),
    };
    if !registry.insert(invite.token.clone(), handle) {
        return None;
    }

    let task = Task {
        room: Room::new(invite.room.clone(), invite.token.clone(), now, wall_clock()),
        token: invite.token.clone(),
        limits: *registry.limits(),
        registry: Arc::clone(registry),
        inbox,
        me: tx,
        outboxes: BTreeMap::new(),
        dead: Vec::new(),
        tracks: HashMap::new(),
        samples: HashMap::new(),
        awaiting: HashSet::new(),
    };
    tokio::spawn(task.run());
    Some(invite)
}

/// The coordinator's wall clock, which is the only clock the wire carries.
fn wall_clock() -> WireTime {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX));
    WireTime(millis)
}

/// The latest sample one member sent for one entry.
#[derive(Debug, Clone)]
struct Sample {
    local_start: LocalTicks,
    features: Arc<[f32]>,
}

/// A room, its connections, and the buffers a correlation needs.
#[derive(Debug)]
struct Task {
    room: Room,
    token: RoomToken,
    limits: Limits,
    registry: Arc<Registry>,
    inbox: mpsc::Receiver<RoomMsg>,
    /// A sender to this task's own inbox, for the blocking threads it starts.
    me: mpsc::Sender<RoomMsg>,
    outboxes: BTreeMap<AttachmentId, mpsc::Sender<ServerFrame>>,
    /// Connections that could not keep up, to be let go of once the current effects are done.
    dead: Vec<AttachmentId>,
    tracks: HashMap<EntryId, Arc<[f32]>>,
    samples: HashMap<(MemberId, EntryId), Sample>,
    /// Measurements the room asked for before the sample to measure had arrived.
    awaiting: HashSet<(MemberId, EntryId)>,
}

impl Task {
    /// The room's whole life: messages, the tick, and the snapshot.
    async fn run(mut self) {
        let mut beat = tokio::time::interval(TICK);
        let mut snapshot = tokio::time::interval(SNAPSHOT);
        beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        snapshot.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

        loop {
            let over = tokio::select! {
                msg = self.inbox.recv() => match msg {
                    Some(msg) => {
                        let now = Instant::now();
                        let effects = self.take(msg, now);
                        self.carry_out(effects, now)
                    }
                    // Only this task and its own workers hold a sender, so this cannot happen
                    // while the task is alive. Ending is the only sensible answer anyway.
                    None => true,
                },
                _ = beat.tick() => {
                    let now = Instant::now();
                    let effects = self.room.tick(now);
                    self.carry_out(effects, now)
                }
                _ = snapshot.tick() => {
                    self.tell_everybody_everything(Instant::now());
                    false
                }
            };
            if over {
                break;
            }
        }
    }

    /// Hands one message to `core` and returns what it decided.
    fn take(&mut self, msg: RoomMsg, now: Instant) -> Vec<Effect> {
        match msg {
            RoomMsg::Hello {
                at,
                claimed,
                name,
                kind,
                outbox,
            } => self.hello(at, claimed, name, kind, outbox, now),
            RoomMsg::Frame { at, frame } => self.frame(at, frame, now),
            RoomMsg::Detached { at } => {
                self.outboxes.remove(&at);
                self.room.detach(at, now)
            }
            RoomMsg::Aligned {
                member,
                entry,
                found,
            } => self.room.alignment_finished(&member, &entry, found, now),
            RoomMsg::Track {
                entry,
                features,
                reply,
            } => {
                let (outcome, effects) = self.take_track(entry, features, now);
                let _ = reply.send(outcome);
                effects
            }
        }
    }

    // ---- arriving ---------------------------------------------------------------------

    /// Takes a connection and tells it who it turned out to be.
    ///
    /// The room decides whether the claimed id is honoured; this only carries the answer back,
    /// and closes the socket this one replaced.
    fn hello(
        &mut self,
        at: AttachmentId,
        claimed: Option<MemberId>,
        name: Option<String>,
        kind: AttachmentKind,
        outbox: mpsc::Sender<ServerFrame>,
        now: Instant,
    ) -> Vec<Effect> {
        // Which socket of this kind the member had before, so the one that is about to be
        // replaced can be told. `Effect::ToMember` cannot address a single connection, and by
        // the time the room has taken this one the old one is no longer current, so this has to
        // be read first. See the note in the crate documentation.
        let displaced = claimed
            .as_ref()
            .and_then(|id| self.room.roster().get(id))
            .and_then(|member| member.attachments().current(kind));

        self.outboxes.insert(at, outbox);
        let (who, _arrival, effects) = self.room.hello(
            claimed,
            ids::member(),
            name.unwrap_or_else(|| UNNAMED.to_string()),
            kind,
            at,
            now,
        );

        self.to_attachment(
            at,
            &ServerFrame::Welcome {
                member: who,
                attachment: at,
                snapshot: Box::new(self.room.snapshot(now)),
            },
        );

        let (superseded, rest): (Vec<Effect>, Vec<Effect>) =
            effects.into_iter().partition(Self::is_superseded);
        if let Some(old) = displaced {
            for effect in superseded {
                if let Effect::ToMember(_, frame) = effect {
                    self.to_attachment(old, &frame);
                }
            }
            // Dropping its sender closes the socket once what is queued has gone out.
            self.outboxes.remove(&old);
        }
        rest
    }

    /// Whether an effect is the room asking for a replaced socket to be told so.
    fn is_superseded(effect: &Effect) -> bool {
        matches!(
            effect,
            Effect::ToMember(_, frame)
                if matches!(
                    frame.as_ref(),
                    ServerFrame::Rejected { reason: proto::frames::Rejection::Superseded }
                )
        )
    }

    // ---- frames -----------------------------------------------------------------------

    /// Hands a frame to the room, if the connection it came from is still the member's.
    ///
    /// A frame from a socket that has been replaced changes nothing: the roster does not know
    /// the connection, so there is nobody for the frame to be from (§8.7).
    fn frame(&mut self, at: AttachmentId, frame: ClientFrame, now: Instant) -> Vec<Effect> {
        let Some(who) = self.room.roster().owner_of(at).cloned() else {
            return Vec::new();
        };

        match frame {
            // Saying hello twice on one socket is harmless and changes nothing, which is what
            // makes reconnection dull.
            ClientFrame::Hello { .. } | ClientFrame::Pong => Vec::new(),
            ClientFrame::Leave => self.room.leave(&who, now),
            // Answered by the connection itself: it needs the clock, not the room.
            ClientFrame::TimeRequest { .. } => Vec::new(),
            ClientFrame::Resync => {
                self.to_attachment(
                    at,
                    &ServerFrame::Snapshot {
                        snapshot: Box::new(self.room.snapshot(now)),
                    },
                );
                Vec::new()
            }
            // `core` has no way to rename a member, so this cannot be carried out. See the
            // report in the crate documentation.
            ClientFrame::SetName { .. } => Vec::new(),
            ClientFrame::AddEntries { entries } => {
                let minted = entries.into_iter().map(|e| (ids::entry(), e)).collect();
                self.room.add_entries(&who, minted, now)
            }
            ClientFrame::RemoveEntry { entry } => {
                let effects = self.room.remove_entry(&entry, now);
                self.forget_entry(&entry);
                effects
            }
            ClientFrame::MoveEntry { entry, to } => self.room.move_entry(&entry, usize::from(to)),
            ClientFrame::Play { entry, from } => {
                self.room
                    .play(&entry, from.unwrap_or(ContentTicks(0)), now)
            }
            ClientFrame::Pause => self.room.pause(now),
            ClientFrame::Resume => self.room.resume(now),
            ClientFrame::Seek { position } => self.room.seek(position, now),
            ClientFrame::Declare(declaration) => {
                let entry = declaration.entry.clone();
                self.room.declare(&who, &entry, &declaration, now)
            }
            ClientFrame::AlignmentSample {
                entry,
                local_start,
                features,
            } => {
                self.take_sample(&who, entry, local_start, features);
                Vec::new()
            }
            ClientFrame::SetManualOffset { entry, offset } => {
                self.room.set_manual_offset(&who, &entry, offset, now)
            }
            ClientFrame::Heartbeat {
                epoch, is_playing, ..
            } => self.room.heartbeat(&who, epoch, is_playing, now),
            ClientFrame::Report(metrics) => self.room.report(&who, metrics, now),
            ClientFrame::Buffering { .. } => self.room.buffering(&who, true, now),
            ClientFrame::Ready { .. } => self.room.buffering(&who, false, now),
            ClientFrame::Say { text } => self.room.say(&who, text, now),
            // The room half asks for the file dialog; only this member's own agent is told.
            ClientFrame::PickFiles => self.room.pick_files(&who),
        }
    }

    // ---- measuring --------------------------------------------------------------------

    /// Keeps the latest sample a member sent for an entry, and measures if one was wanted.
    ///
    /// The sample is not what starts a measurement: the room decides that, and it may have
    /// decided before any sample had arrived. A sample that is absurdly long is dropped rather
    /// than kept, because keeping one is holding memory for somebody anonymous.
    fn take_sample(
        &mut self,
        who: &MemberId,
        entry: EntryId,
        local_start: LocalTicks,
        features: Vec<f32>,
    ) {
        if features.is_empty() || features.len() > self.limits.sample_frames {
            return;
        }
        let key = (who.clone(), entry.clone());
        self.samples.insert(
            key.clone(),
            Sample {
                local_start,
                features: features.into(),
            },
        );
        if self.awaiting.remove(&key) {
            self.correlate(&entry, who);
        }
    }

    /// Starts a correlation on a blocking thread, or waits for the sample it needs.
    ///
    /// Nothing about the room is moved into the worker: it gets two buffers and the arithmetic,
    /// so there is no way for it to touch room state and no comment anybody has to obey.
    fn correlate(&mut self, entry: &EntryId, who: &MemberId) {
        let key = (who.clone(), entry.clone());
        let (Some(track), Some(sample)) = (self.tracks.get(entry), self.samples.get(&key)) else {
            self.awaiting.insert(key);
            return;
        };

        let measurement = Measurement {
            sample: Arc::clone(&sample.features),
            local_start: sample.local_start,
            expected: self.expected(entry, who, sample.local_start),
            track: Arc::clone(track),
        };
        let me = self.me.clone();
        let (member, entry) = (who.clone(), entry.clone());
        tokio::task::spawn_blocking(move || {
            let found = measurement.run();
            // The room may be over by now, in which case there is nobody to tell.
            let _ = me.blocking_send(RoomMsg::Aligned {
                member,
                entry,
                found,
            });
        });
    }

    /// Where the member believes the sample's start lands on the content timeline.
    ///
    /// Whatever mapping it is using meanwhile — the identity, a shift it set by hand, or the
    /// measurement being refreshed — is the middle of the window that gets searched.
    fn expected(&self, entry: &EntryId, who: &MemberId, local_start: LocalTicks) -> ContentTicks {
        self.room
            .playlist()
            .iter()
            .find(|e| &e.id == entry)
            .and_then(|e| e.holders.get(who))
            .and_then(|held| held.state.map())
            .unwrap_or(SourceMap::IDENTITY)
            .to_content(local_start)
    }

    /// Keeps an uploaded feature track, which is what makes an entry alignable.
    fn take_track(
        &mut self,
        entry: EntryId,
        features: Arc<[f32]>,
        now: Instant,
    ) -> (Stored, Vec<Effect>) {
        if !self.room.playlist().iter().any(|e| e.id == entry) {
            return (Stored::UnknownEntry, Vec::new());
        }
        if !self.tracks.contains_key(&entry) && self.tracks.len() >= self.limits.tracks_per_room {
            return (Stored::TooMany, Vec::new());
        }
        self.tracks.insert(entry.clone(), features);
        (Stored::Taken, self.room.features_arrived(&entry, now))
    }

    /// Lets go of everything that was only about one entry.
    fn forget_entry(&mut self, entry: &EntryId) {
        if self.room.playlist().iter().any(|e| &e.id == entry) {
            return;
        }
        self.tracks.remove(entry);
        self.samples.retain(|(_, of), _| of != entry);
        self.awaiting.retain(|(_, of)| of != entry);
    }

    // ---- carrying effects out -----------------------------------------------------------

    /// Does what the room decided. Says whether the room is over.
    fn carry_out(&mut self, effects: Vec<Effect>, now: Instant) -> bool {
        let mut queue: VecDeque<Effect> = effects.into();
        let mut over = false;
        loop {
            while let Some(effect) = queue.pop_front() {
                match effect {
                    Effect::Broadcast(frame) => self.to_everybody(&frame),
                    Effect::ToMember(who, frame) => self.to_member(&who, &frame),
                    Effect::ToAgent(who, frame) => self.to_agent(&who, &frame),
                    Effect::Correlate { entry, member } => self.correlate(&entry, &member),
                    Effect::Wipe => over = true,
                }
            }
            // Sending may have found connections that cannot keep up. Letting go of one
            // detaches it, which the room may answer with more effects — an election, most
            // likely, because the leader was the one that went.
            let dead = std::mem::take(&mut self.dead);
            if dead.is_empty() {
                break;
            }
            for at in dead {
                self.outboxes.remove(&at);
                queue.extend(self.room.detach(at, now));
            }
        }

        if over {
            // Everybody has abandoned or left it: the token stops opening anything, the
            // representative frames go, and dropping the senders closes what is still attached.
            self.registry.wipe(&self.token);
        }
        over
    }

    /// Sends to every attached connection.
    fn to_everybody(&mut self, frame: &ServerFrame) {
        let ids: Vec<AttachmentId> = self.outboxes.keys().copied().collect();
        for at in ids {
            self.to_attachment(at, frame);
        }
    }

    /// Sends to one member, on every connection they have.
    fn to_member(&mut self, who: &MemberId, frame: &ServerFrame) {
        let Some(member) = self.room.roster().get(who) else {
            return;
        };
        let attachments = *member.attachments();
        for kind in [AttachmentKind::Room, AttachmentKind::Agent] {
            if let Some(at) = attachments.current(kind) {
                self.to_attachment(at, frame);
            }
        }
    }

    /// Sends to one member's agent connection and to nothing else.
    ///
    /// The agent is the only half of a member that touches files, so a frame meant for it must
    /// not also reach the browser beside it.
    fn to_agent(&mut self, who: &MemberId, frame: &ServerFrame) {
        let agent = self
            .room
            .roster()
            .get(who)
            .and_then(|member| member.attachments().current(AttachmentKind::Agent));
        if let Some(at) = agent {
            self.to_attachment(at, frame);
        }
    }

    /// Sends to one connection, or notes it for dropping.
    ///
    /// Never waits: a slow or dead client fills its own queue and is let go of, because the one
    /// thing it must not be able to do is hold up the room (§6).
    fn to_attachment(&mut self, at: AttachmentId, frame: &ServerFrame) {
        let Some(outbox) = self.outboxes.get(&at) else {
            return;
        };
        if outbox.try_send(frame.clone()).is_err() {
            self.dead.push(at);
        }
    }

    /// Sends everybody the whole truth.
    fn tell_everybody_everything(&mut self, now: Instant) {
        if self.outboxes.is_empty() {
            return;
        }
        let frame = ServerFrame::Snapshot {
            snapshot: Box::new(self.room.snapshot(now)),
        };
        self.to_everybody(&frame);
    }
}
