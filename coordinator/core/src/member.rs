//! A member is a person, not a connection.
//!
//! This is the module that stops ghost members existing. The rule it enforces is small and
//! everything else follows from it: **one person, however many sockets**. The room in a
//! browser and the agent beside mpv are two attachments of one [`Member`], a second tab
//! replaces an attachment instead of adding a member, and presence is computed rather than
//! stored.
//!
//! See section 8 of `docs/coordinator.md`.

use proto::Metrics;
use proto::ids::{AttachmentId, AttachmentKind, MemberId};
use proto::room::Presence as WirePresence;
use std::time::Instant;

/// Whether a member is attached, and since when.
///
/// There is no `Gone` and no timer that makes one. A member that cannot be reached is
/// `Abandoned` and **keeps its place for as long as the room lasts**: it is the room that ends,
/// when everybody in it is abandoned, not the member that is collected after a while. Leaving
/// is the only thing that takes a member off the list, and it is a button somebody presses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Presence {
    /// At least one connection is live.
    Here {
        /// When they last became present.
        since: Instant,
    },
    /// None is, and the coordinator could not reach them.
    Abandoned {
        /// When the last one went away.
        since: Instant,
    },
}

impl Presence {
    /// The wire form, which carries no timestamps.
    #[must_use]
    pub fn to_wire(self) -> WirePresence {
        match self {
            Self::Here { .. } => WirePresence::Here,
            Self::Abandoned { .. } => WirePresence::Abandoned,
        }
    }
}

/// The connections a member currently holds: at most one of each kind.
///
/// "At most one of each kind" is the whole anti-ghost mechanism. A member cannot accumulate
/// sockets, so it cannot accumulate presences, so it cannot be listed twice.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Attachments {
    room: Option<AttachmentId>,
    agent: Option<AttachmentId>,
}

impl Attachments {
    /// Takes a connection of this kind, returning the one it displaced.
    ///
    /// The caller closes what comes back. Nothing about the member changes besides which
    /// socket of that kind is current, which is why reloading a page is invisible to the room.
    pub fn attach(&mut self, kind: AttachmentKind, id: AttachmentId) -> Option<AttachmentId> {
        let slot = match kind {
            AttachmentKind::Room => &mut self.room,
            AttachmentKind::Agent => &mut self.agent,
        };
        slot.replace(id)
    }

    /// Lets go of a connection, but only if it is still the current one of its kind.
    ///
    /// A socket that was already displaced detaches nothing: otherwise the reaping of a
    /// replaced connection would race the reconnection that replaced it, and the member would
    /// flicker to `Abandoned` a moment after coming back.
    pub fn detach(&mut self, id: AttachmentId) -> bool {
        for slot in [&mut self.room, &mut self.agent] {
            if *slot == Some(id) {
                *slot = None;
                return true;
            }
        }
        false
    }

    /// The current connection of a kind.
    #[must_use]
    pub fn current(&self, kind: AttachmentKind) -> Option<AttachmentId> {
        match kind {
            AttachmentKind::Room => self.room,
            AttachmentKind::Agent => self.agent,
        }
    }

    /// Whether this connection is one of the member's current ones.
    ///
    /// Every incoming frame is checked against this: a frame from a socket that has been
    /// replaced changes nothing (section 8.7).
    #[must_use]
    pub fn owns(&self, id: AttachmentId) -> bool {
        self.room == Some(id) || self.agent == Some(id)
    }

    /// Whether the agent is attached, which is what decides if the member can play anything.
    #[must_use]
    pub fn has_agent(&self) -> bool {
        self.agent.is_some()
    }

    /// Whether the room itself is open, as opposed to only the player beside it.
    ///
    /// This is what keeps the *room* alive, which is not the same as what keeps the *member*
    /// present: see [`Member::in_the_room`].
    #[must_use]
    pub fn has_room(&self) -> bool {
        self.room.is_some()
    }

    /// Whether nothing at all is attached.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.room.is_none() && self.agent.is_none()
    }
}

/// Somebody in a room.
///
/// A member holds no source state: how a copy relates to an entry belongs to the pair, and is
/// kept on the entry, so a member cannot carry a stale opinion about an entry that is gone.
#[derive(Debug, Clone)]
pub struct Member {
    /// Who they are.
    pub id: MemberId,
    /// What they call themselves.
    pub name: String,
    /// How steady they have been, once they have said.
    pub metrics: Option<Metrics>,
    /// Whether they are filling their buffer.
    pub buffering: bool,
    attachments: Attachments,
    /// When the current presence began. Its meaning is given by `attachments`: the moment they
    /// last became present, or the moment their last connection went away. One field, so there
    /// is no second one to forget to clear.
    since: Instant,
}

impl Member {
    /// A member that has just arrived on its first connection.
    #[must_use]
    pub fn new(
        id: MemberId,
        name: String,
        kind: AttachmentKind,
        at: AttachmentId,
        now: Instant,
    ) -> Self {
        let mut attachments = Attachments::default();
        attachments.attach(kind, at);
        Self {
            id,
            name,
            metrics: None,
            buffering: false,
            attachments,
            since: now,
        }
    }

    /// Who they are.
    #[must_use]
    pub fn id(&self) -> &MemberId {
        &self.id
    }

    /// What they call themselves. They chose it; it means nothing and proves nothing.
    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Renames them, which anybody may do to themselves whenever they like.
    pub fn rename(&mut self, name: String) {
        self.name = name;
    }

    /// Their connections.
    #[must_use]
    pub fn attachments(&self) -> &Attachments {
        &self.attachments
    }

    /// Whether they have the room open.
    ///
    /// Not the same as being present. An agent beside mpv keeps a member reachable, so they
    /// stay `Here` and the room can still tell them things; it does not keep the *room* going,
    /// because nobody is in it. A party whose last page is closed is over, however many players
    /// are still running: see [`crate::roster::Roster::anybody_in_the_room`].
    #[must_use]
    pub fn in_the_room(&self) -> bool {
        self.attachments.has_room()
    }

    /// Whether they are attached, and since when. Derived, never stored.
    #[must_use]
    pub fn presence(&self) -> Presence {
        if self.attachments.is_empty() {
            Presence::Abandoned { since: self.since }
        } else {
            Presence::Here { since: self.since }
        }
    }

    /// Takes a connection, returning the one it displaced.
    ///
    /// Coming back from `Abandoned` restarts the clock on their presence and keeps everything
    /// else:
    /// the name, the place in the room, and every source state, which is what makes
    /// reconnecting cost no fresh alignment.
    pub fn attach(
        &mut self,
        kind: AttachmentKind,
        id: AttachmentId,
        now: Instant,
    ) -> Option<AttachmentId> {
        let was_away = self.attachments.is_empty();
        let displaced = self.attachments.attach(kind, id);
        if was_away {
            self.since = now;
        }
        displaced
    }

    /// Lets go of a connection, if it is current. Says whether this was the last one.
    pub fn detach(&mut self, id: AttachmentId, now: Instant) -> bool {
        if !self.attachments.detach(id) {
            return false;
        }
        if self.attachments.is_empty() {
            self.since = now;
            return true;
        }
        false
    }

    /// When they became unreachable, if they are.
    #[must_use]
    pub fn abandoned_since(&self) -> Option<Instant> {
        match self.presence() {
            Presence::Abandoned { since } => Some(since),
            Presence::Here { .. } => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn member(now: Instant) -> Member {
        Member::new(
            MemberId("m-1".to_string()),
            "Marco".to_string(),
            AttachmentKind::Room,
            AttachmentId(1),
            now,
        )
    }

    #[test]
    fn a_second_tab_replaces_the_first_and_adds_nobody() {
        let now = Instant::now();
        let mut m = member(now);

        let displaced = m.attach(AttachmentKind::Room, AttachmentId(2), now);

        assert_eq!(
            displaced,
            Some(AttachmentId(1)),
            "the old tab is handed back to be closed"
        );
        assert_eq!(
            m.attachments().current(AttachmentKind::Room),
            Some(AttachmentId(2))
        );
        assert!(
            !m.attachments().owns(AttachmentId(1)),
            "the old tab no longer counts"
        );
    }

    #[test]
    fn the_room_and_the_agent_are_one_person() {
        let now = Instant::now();
        let mut m = member(now);

        m.attach(AttachmentKind::Agent, AttachmentId(9), now);

        assert!(m.attachments().owns(AttachmentId(1)));
        assert!(m.attachments().owns(AttachmentId(9)));
        assert!(m.attachments().has_agent());
        assert!(matches!(m.presence(), Presence::Here { .. }));
    }

    #[test]
    fn closing_the_room_while_mpv_plays_is_not_leaving() {
        let now = Instant::now();
        let mut m = member(now);
        m.attach(AttachmentKind::Agent, AttachmentId(9), now);

        let last = m.detach(AttachmentId(1), now);

        assert!(!last, "the agent is still there");
        assert!(matches!(m.presence(), Presence::Here { .. }));
        assert!(
            m.attachments().has_agent(),
            "they are watching, just not looking at the room"
        );
    }

    #[test]
    fn a_replaced_socket_detaches_nothing() {
        let now = Instant::now();
        let mut m = member(now);
        m.attach(AttachmentKind::Room, AttachmentId(2), now);

        // The reaping of tab 1 arrives after tab 2 has taken over.
        let last = m.detach(AttachmentId(1), now);

        assert!(!last);
        assert!(
            matches!(m.presence(), Presence::Here { .. }),
            "no flicker to Abandoned"
        );
        assert_eq!(
            m.attachments().current(AttachmentKind::Room),
            Some(AttachmentId(2))
        );
    }

    #[test]
    fn losing_the_last_connection_abandons_them() {
        let now = Instant::now();
        let mut m = member(now);

        let last = m.detach(AttachmentId(1), now);

        assert!(last);
        assert_eq!(m.presence(), Presence::Abandoned { since: now });
    }

    #[test]
    fn coming_back_clears_the_absence_and_restarts_the_clock() {
        let now = Instant::now();
        let gone = now + Duration::from_secs(5);
        let back = now + Duration::from_secs(40);
        let mut m = member(now);

        m.detach(AttachmentId(1), gone);
        assert_eq!(m.presence(), Presence::Abandoned { since: gone });

        m.attach(AttachmentKind::Room, AttachmentId(3), back);

        assert_eq!(m.presence(), Presence::Here { since: back });
        assert!(
            m.abandoned_since().is_none(),
            "the absence went with the reconnection"
        );
    }

    #[test]
    fn presence_follows_the_attachments_and_nothing_else() {
        // The property the whole module exists for: there is no way to be Abandoned while
        // something is attached, or Here while nothing is, whatever order things happen in.
        let now = Instant::now();
        let mut m = member(now);
        let script = [
            (true, AttachmentKind::Agent, AttachmentId(2)),
            (false, AttachmentKind::Room, AttachmentId(1)),
            (true, AttachmentKind::Room, AttachmentId(4)),
            (false, AttachmentKind::Agent, AttachmentId(2)),
            (false, AttachmentKind::Room, AttachmentId(4)),
            (true, AttachmentKind::Room, AttachmentId(5)),
        ];

        for (attaching, kind, id) in script {
            if attaching {
                m.attach(kind, id, now);
            } else {
                m.detach(id, now);
            }
            let empty = m.attachments().is_empty();
            match m.presence() {
                Presence::Abandoned { .. } => {
                    assert!(empty, "Abandoned with {kind:?} {id:?} attached");
                }
                Presence::Here { .. } => assert!(!empty, "Here with nothing attached"),
            }
        }
    }
}
