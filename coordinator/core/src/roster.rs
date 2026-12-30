//! Who is in a room, and when the room itself ends.
//!
//! A room has no owner, so nobody can close it and nobody has to stay awake to keep it open.
//! Instead it ends the way it filled up: **a room lasts while anybody is still in it, and is
//! wiped when everybody has abandoned it.** That is the democratic part — restarting a room
//! means everyone drifting off, and then somebody making a new one — and it depends on no
//! particular person and on no leader.
//!
//! Three ways out, and only the first takes you off the list:
//!
//! | | What it is | What happens |
//! | --- | --- | --- |
//! | Leaving | A button somebody presses | Off the list at once |
//! | Abandoning | A closed lid, dropped wifi, a power cut | Stays listed, revivable while the room lasts |
//! | The room ending | Everybody abandoned, or everybody left | The playlist and the roster go |
//!
//! A `MemberId` means something only inside its room, because a roster only ever holds its
//! own. A client's cookie from last night's room presents an id this room has never heard of,
//! so it is asked who it is — which is why a new room always asks, and a reload never does.

use crate::member::{Member, Presence};
use proto::ids::{AttachmentId, AttachmentKind, MemberId};
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

/// How long a room that was abandoned rather than left is kept before it is wiped.
///
/// Wiping the moment the last connection drops would lose a whole evening's playlist to a
/// router reboot, a laptop that slept, or a power cut on the street — all of which take
/// everybody out at once and are over long before anybody has given up on the film. Twenty
/// minutes is enough to go and fix the router, and short enough that a room nobody comes back
/// to does not linger.
///
/// It does not apply when the room was *closed*: see [`Vacancy`].
pub const SETTLE: Duration = Duration::from_secs(1_200);

/// The last time the room went from having somebody reachable to having nobody.
#[derive(Debug, Clone, Copy)]
struct Departure {
    at: Instant,
    /// Whether somebody pressed leave, as opposed to simply going unreachable.
    deliberate: bool,
}

/// Why a room has nobody reachable in it, which is what decides how long it is kept.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Vacancy {
    /// Somebody is still reachable. The room is in use.
    Occupied,
    /// The last reachable member pressed leave. They said they were done, so the room is over
    /// at once: there is nothing to wait for and nobody who meant to come back.
    Closed,
    /// The last reachable member went unreachable. Nobody said anything, so the room is kept
    /// for [`SETTLE`] in case the lights come back on.
    Abandoned {
        /// When it happened.
        since: Instant,
    },
}

/// Everybody in one room.
#[derive(Debug)]
pub struct Roster {
    members: BTreeMap<MemberId, Member>,
    created: Instant,
    last_departure: Option<Departure>,
}

/// What a `Hello` did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Arrival {
    /// Somebody the room had never heard of. They were asked who they are.
    Joined,
    /// Somebody the room still holds, back on a new connection. They kept everything.
    Returned,
    /// Another connection for somebody already here: a second tab, or their agent arriving.
    Attached,
}

impl Roster {
    /// An empty room, just made.
    #[must_use]
    pub fn new(now: Instant) -> Self {
        Self {
            members: BTreeMap::new(),
            created: now,
            last_departure: None,
        }
    }

    /// Everybody, in a stable order.
    pub fn iter(&self) -> impl Iterator<Item = &Member> {
        self.members.values()
    }

    /// One of them.
    #[must_use]
    pub fn get(&self, id: &MemberId) -> Option<&Member> {
        self.members.get(id)
    }

    /// One of them, to change.
    pub fn get_mut(&mut self, id: &MemberId) -> Option<&mut Member> {
        self.members.get_mut(id)
    }

    /// How many.
    #[must_use]
    pub fn len(&self) -> usize {
        self.members.len()
    }

    /// Whether nobody is left.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.members.is_empty()
    }

    /// Takes a connection for a member, reviving one the room still holds or admitting a new
    /// one.
    ///
    /// Returns what happened and the connection this one displaced, which the caller closes.
    /// An id the room does not hold is **not** honoured: it is somebody's cookie from another
    /// room or from a room that has since been wiped, and they are admitted as themselves
    /// under a fresh id instead of inheriting a stranger's place.
    pub fn arrive(
        &mut self,
        claimed: Option<MemberId>,
        fresh: MemberId,
        name: String,
        kind: AttachmentKind,
        at: AttachmentId,
        now: Instant,
    ) -> (MemberId, Arrival, Option<AttachmentId>) {
        if let Some(id) = claimed
            && let Some(member) = self.members.get_mut(&id)
        {
            let was_abandoned = member.abandoned_since().is_some();
            let displaced = member.attach(kind, at, now);
            let what = if was_abandoned {
                Arrival::Returned
            } else {
                Arrival::Attached
            };
            return (id, what, displaced);
        }

        let member = Member::new(fresh.clone(), name, kind, at, now);
        self.members.insert(fresh.clone(), member);
        (fresh, Arrival::Joined, None)
    }

    /// Takes somebody off the list because they said so.
    ///
    /// This is the only thing that removes a member. Closing a tab is not this. If it leaves
    /// nobody reachable, the room is *closed* rather than merely abandoned, and will be wiped
    /// at once.
    pub fn leave(&mut self, id: &MemberId, now: Instant) -> Option<Member> {
        let gone = self.members.remove(id)?;
        if !self.anybody_here() {
            self.last_departure = Some(Departure {
                at: now,
                deliberate: true,
            });
        }
        Some(gone)
    }

    /// Lets go of one connection wherever it belongs, and says whose it was and whether it was
    /// their last.
    pub fn detach(&mut self, at: AttachmentId, now: Instant) -> Option<(MemberId, bool)> {
        let who = self.owner_of(at)?.clone();
        let last = self
            .members
            .get_mut(&who)
            .is_some_and(|member| member.detach(at, now));

        if last && !self.anybody_here() {
            self.last_departure = Some(Departure {
                at: now,
                deliberate: false,
            });
        }
        Some((who, last))
    }

    /// Whose connection this is.
    #[must_use]
    pub fn owner_of(&self, at: AttachmentId) -> Option<&MemberId> {
        self.members
            .iter()
            .find(|(_, m)| m.attachments().owns(at))
            .map(|(id, _)| id)
    }

    /// Whether anybody at all is reachable.
    #[must_use]
    pub fn anybody_here(&self) -> bool {
        self.members
            .values()
            .any(|m| matches!(m.presence(), Presence::Here { .. }))
    }

    /// Why the room has nobody reachable in it, if it has nobody.
    ///
    /// The distinction cannot be read off the members' timestamps, because the two cases look
    /// identical afterwards: what matters is *how* the room lost its last reachable member, so
    /// that one fact is recorded as it happens. Everything else about the room's state stays
    /// derived.
    #[must_use]
    pub fn vacancy(&self) -> Vacancy {
        if self.anybody_here() {
            return Vacancy::Occupied;
        }
        match self.last_departure {
            Some(Departure {
                deliberate: true, ..
            }) => Vacancy::Closed,
            Some(Departure { at, .. }) => Vacancy::Abandoned { since: at },
            // Made and never joined: it has been waiting since it was made.
            None => Vacancy::Abandoned {
                since: self.created,
            },
        }
    }

    /// Whether the room should be wiped: the playlist, the roster and all.
    ///
    /// Closed at once, abandoned after `settle`. A room nobody ever joined is treated as
    /// abandoned from the moment it was made, so a link that was never opened does not leave a
    /// room behind for ever.
    #[must_use]
    pub fn should_wipe(&self, now: Instant, settle: Duration) -> bool {
        match self.vacancy() {
            Vacancy::Occupied => false,
            Vacancy::Closed => true,
            Vacancy::Abandoned { since } => now.duration_since(since) >= settle,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(n: u32) -> MemberId {
        MemberId(format!("m-{n}"))
    }

    fn room_with(n: u32, now: Instant) -> Roster {
        let mut roster = Roster::new(now);
        for i in 1..=n {
            roster.arrive(
                None,
                id(i),
                format!("p{i}"),
                AttachmentKind::Room,
                AttachmentId(u64::from(i)),
                now,
            );
        }
        roster
    }

    #[test]
    fn a_cookie_from_this_room_revives_you() {
        let now = Instant::now();
        let mut roster = room_with(1, now);
        roster.detach(AttachmentId(1), now);

        let (who, what, displaced) = roster.arrive(
            Some(id(1)),
            id(99),
            "whoever".to_string(),
            AttachmentKind::Room,
            AttachmentId(7),
            now + Duration::from_secs(30),
        );

        assert_eq!(who, id(1), "they are who they were");
        assert_eq!(what, Arrival::Returned);
        assert_eq!(displaced, None);
        assert_eq!(roster.len(), 1, "nobody was added");
    }

    #[test]
    fn a_cookie_from_another_room_is_not_honoured() {
        let now = Instant::now();
        let mut roster = room_with(1, now);

        let (who, what, _) = roster.arrive(
            Some(MemberId("m-from-last-night".to_string())),
            id(50),
            "Marco".to_string(),
            AttachmentKind::Room,
            AttachmentId(8),
            now,
        );

        assert_eq!(who, id(50), "a fresh identity, not a stranger's place");
        assert_eq!(what, Arrival::Joined);
        assert_eq!(roster.len(), 2);
    }

    #[test]
    fn the_agent_arriving_is_not_a_new_person() {
        let now = Instant::now();
        let mut roster = room_with(1, now);

        let (who, what, _) = roster.arrive(
            Some(id(1)),
            id(60),
            "Marco".to_string(),
            AttachmentKind::Agent,
            AttachmentId(9),
            now,
        );

        assert_eq!(who, id(1));
        assert_eq!(
            what,
            Arrival::Attached,
            "not Returned: they never went anywhere"
        );
        assert_eq!(roster.len(), 1);
        assert!(roster.get(&id(1)).unwrap().attachments().has_agent());
    }

    #[test]
    fn a_second_tab_hands_back_the_first_to_be_closed() {
        let now = Instant::now();
        let mut roster = room_with(1, now);

        let (_, what, displaced) = roster.arrive(
            Some(id(1)),
            id(70),
            "Marco".to_string(),
            AttachmentKind::Room,
            AttachmentId(10),
            now,
        );

        assert_eq!(what, Arrival::Attached);
        assert_eq!(displaced, Some(AttachmentId(1)));
        assert_eq!(roster.len(), 1);
    }

    #[test]
    fn dropping_out_keeps_your_place_for_as_long_as_the_room_lasts() {
        let now = Instant::now();
        let mut roster = room_with(2, now);
        roster.detach(AttachmentId(1), now);

        let much_later = now + Duration::from_secs(7_200);

        assert_eq!(roster.len(), 2, "two hours later they are still listed");
        assert_eq!(roster.vacancy(), Vacancy::Occupied);
        assert!(
            !roster.should_wipe(much_later, SETTLE),
            "somebody is still here"
        );
        assert!(roster.get(&id(1)).unwrap().abandoned_since().is_some());
    }

    #[test]
    fn a_room_everybody_left_ends_at_once() {
        let now = Instant::now();
        let mut roster = room_with(2, now);

        roster.leave(&id(1), now);
        roster.leave(&id(2), now);

        assert!(roster.is_empty());
        assert_eq!(roster.vacancy(), Vacancy::Closed);
        assert!(
            roster.should_wipe(now, SETTLE),
            "they pressed the button, they meant it"
        );
    }

    #[test]
    fn the_last_one_leaving_closes_the_room_over_the_others_absence() {
        // Two dropped out moments ago and are still listed; the third presses leave. The room
        // is over at once even though it is not empty: the only person who could say anything
        // said they were done.
        let now = Instant::now();
        let mut roster = room_with(3, now);
        roster.detach(AttachmentId(1), now);
        roster.detach(AttachmentId(2), now + Duration::from_secs(5));

        roster.leave(&id(3), now + Duration::from_secs(10));

        assert_eq!(
            roster.len(),
            2,
            "the two who dropped out are still on the list"
        );
        assert_eq!(roster.vacancy(), Vacancy::Closed);
        assert!(
            roster.should_wipe(now + Duration::from_secs(10), SETTLE),
            "no settling window: somebody closed it"
        );
    }

    #[test]
    fn somebody_leaving_while_others_watch_closes_nothing() {
        let now = Instant::now();
        let mut roster = room_with(3, now);

        roster.leave(&id(1), now);

        assert_eq!(roster.vacancy(), Vacancy::Occupied);
        assert!(!roster.should_wipe(now + Duration::from_secs(100_000), SETTLE));
    }

    #[test]
    fn a_room_nobody_ever_opened_does_not_linger() {
        let now = Instant::now();
        let roster = Roster::new(now);

        assert!(matches!(roster.vacancy(), Vacancy::Abandoned { .. }));
        assert!(!roster.should_wipe(now + Duration::from_secs(1_199), SETTLE));
        assert!(roster.should_wipe(now + SETTLE, SETTLE));
    }

    #[test]
    fn a_room_everybody_dropped_out_of_waits_before_ending() {
        let now = Instant::now();
        let mut roster = room_with(3, now);

        roster.detach(AttachmentId(1), now);
        roster.detach(AttachmentId(2), now + Duration::from_secs(1));
        roster.detach(AttachmentId(3), now + Duration::from_secs(2));

        let last_went = now + Duration::from_secs(2);
        assert_eq!(
            roster.vacancy(),
            Vacancy::Abandoned { since: last_went },
            "the moment the last one went, not the first"
        );
        assert!(!roster.should_wipe(last_went + Duration::from_secs(1_199), SETTLE));
        assert!(roster.should_wipe(last_went + SETTLE, SETTLE));
    }

    #[test]
    fn a_router_reboot_does_not_cost_the_evening() {
        // Everybody drops at the same instant and is back forty seconds later.
        let now = Instant::now();
        let mut roster = room_with(3, now);
        for i in 1u32..=3 {
            roster.detach(AttachmentId(u64::from(i)), now);
        }
        let back = now + Duration::from_secs(40);

        assert!(
            !roster.should_wipe(back, SETTLE),
            "still inside the settling window"
        );

        for i in 1..=3 {
            roster.arrive(
                Some(id(i)),
                id(100 + i),
                "whoever".to_string(),
                AttachmentKind::Room,
                AttachmentId(u64::from(200 + i)),
                back,
            );
        }

        assert_eq!(roster.len(), 3, "the same three people");
        assert_eq!(
            roster.vacancy(),
            Vacancy::Occupied,
            "the room is alive again"
        );
        assert!(!roster.should_wipe(back + Duration::from_secs(3_600), SETTLE));
    }

    #[test]
    fn one_person_coming_back_saves_the_room_for_everybody() {
        let now = Instant::now();
        let mut roster = room_with(3, now);
        for i in 1u32..=3 {
            roster.detach(AttachmentId(u64::from(i)), now);
        }

        roster.arrive(
            Some(id(2)),
            id(0),
            "whoever".to_string(),
            AttachmentKind::Room,
            AttachmentId(42),
            now + Duration::from_secs(60),
        );

        assert!(!roster.should_wipe(now + Duration::from_secs(10_000), SETTLE));
        assert_eq!(roster.len(), 3, "the other two are still revivable");
    }

    #[test]
    fn a_stale_connection_detaches_nobody() {
        let now = Instant::now();
        let mut roster = room_with(1, now);

        assert!(roster.detach(AttachmentId(999), now).is_none());
        assert!(roster.anybody_here());
    }

    #[test]
    fn leaving_is_the_only_thing_that_shortens_the_list() {
        let now = Instant::now();
        let mut roster = room_with(2, now);
        let later = now + Duration::from_secs(86_400);

        roster.detach(AttachmentId(1), now);
        roster.detach(AttachmentId(2), now);
        assert_eq!(roster.len(), 2, "a day of being unreachable removes nobody");

        roster.leave(&id(1), now);
        assert_eq!(roster.len(), 1);

        // And the room still ends on its own terms rather than by collecting members.
        assert!(roster.should_wipe(later, SETTLE));
    }
}
