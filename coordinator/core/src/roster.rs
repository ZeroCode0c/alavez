//! Who is in a room, and when the room itself ends.
//!
//! A room has no owner, so nobody can close it and nobody has to stay awake to keep it open.
//! Instead it ends the way it filled up: **a room lasts while anybody is still in it, and is
//! wiped when everybody has abandoned it.** That is the democratic part — restarting a room
//! means everyone drifting off, and then somebody making a new one — and it depends on no
//! particular person and on no leader.
//!
//! *In it* means the room is open in front of them. An agent beside mpv is a connection to a
//! player, not somebody in the party: it keeps its member reachable, and it keeps nothing else.
//! If it counted, one agent left running would hold a room open for ever, and closing the last
//! page would never end anything (`docs/coordinator.md` §8.3).
//!
//! Three ways out, and only the first takes you off the list:
//!
//! | | What it is | What happens |
//! | --- | --- | --- |
//! | Leaving | A button somebody presses | Off the list at once |
//! | Abandoning | A closed lid, dropped wifi, a closed tab, a power cut | Stays listed, revivable while the room lasts |
//! | The room ending | Nobody has the room open any more | The playlist and the roster go |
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
///
/// Twenty minutes means twenty minutes of clock, not twenty minutes of the machine being
/// awake: a coordinator on a laptop measures this with a clock that stops when the lid closes,
/// so it is told about the sleep afterwards. See [`Roster::slept`].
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
    /// Somebody still has the room open. It is in use.
    Occupied,
    /// The last member in the room pressed leave. They said they were done, so the room is over
    /// at once: there is nothing to wait for and nobody who meant to come back.
    Closed,
    /// The last room went away without a word — a closed tab, a closed lid, dropped wifi.
    /// Nobody said anything, so the room is kept for [`SETTLE`] in case the lights come back on.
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
        let was_in_use = self.anybody_in_the_room();
        let gone = self.members.remove(id)?;
        self.note_departure(was_in_use, true, now);
        Some(gone)
    }

    /// Lets go of one connection wherever it belongs, and says whose it was and whether it was
    /// their last.
    pub fn detach(&mut self, at: AttachmentId, now: Instant) -> Option<(MemberId, bool)> {
        let who = self.owner_of(at)?.clone();
        let was_in_use = self.anybody_in_the_room();
        let last = self
            .members
            .get_mut(&who)
            .is_some_and(|member| member.detach(at, now));

        // Not `last`: a member who closed the page and left their agent running is still
        // reachable, and the room they were the last of is still empty. Asking the room what
        // changed, rather than asking the member, is what makes those two independent.
        self.note_departure(was_in_use, false, now);
        Some((who, last))
    }

    /// Records the moment the room emptied, if this is the moment it emptied.
    ///
    /// Written down as it happens because it cannot be recovered afterwards: a room nobody is
    /// in looks identical whether the last person pressed leave or their laptop died, and that
    /// difference is the whole of [`Vacancy`].
    fn note_departure(&mut self, was_in_use: bool, deliberate: bool, now: Instant) {
        if was_in_use && !self.anybody_in_the_room() {
            self.last_departure = Some(Departure {
                at: now,
                deliberate,
            });
        }
    }

    /// Whose connection this is.
    #[must_use]
    pub fn owner_of(&self, at: AttachmentId) -> Option<&MemberId> {
        self.members
            .iter()
            .find(|(_, m)| m.attachments().owns(at))
            .map(|(id, _)| id)
    }

    /// Whether anybody has the room open, which is what keeps the room alive.
    ///
    /// Reachability is not enough: an agent holds a socket open beside mpv, and if that counted
    /// then one forgotten player would keep a room — its playlist, its roster, its token —
    /// alive for as long as it ran, and nobody closing the last page would ever end anything.
    #[must_use]
    pub fn anybody_in_the_room(&self) -> bool {
        self.members.values().any(Member::in_the_room)
    }

    /// Whether anybody at all is reachable, by any connection, room or agent.
    #[must_use]
    pub fn anybody_reachable(&self) -> bool {
        self.members
            .values()
            .any(|m| matches!(m.presence(), Presence::Here { .. }))
    }

    /// Tells the roster that the machine was asleep, and for how long.
    ///
    /// Everything else a room measures is a few seconds long and is better off ignoring the
    /// sleep: a position in a film, a correlation that has run too long, the gap between two
    /// pings. The one deadline that must not pause is this one, because a laptop that slept
    /// through the night and woke to find its room still waiting out a twenty-minute rest has
    /// kept a party nobody came back to.
    ///
    /// Only the server can know this happened, so it is told rather than detected: `Instant` is
    /// monotonic and stops with the machine, and comparing it with the wall clock is what
    /// reveals the gap.
    pub fn slept(&mut self, by: Duration) {
        if let Some(earlier) = self.created.checked_sub(by) {
            self.created = earlier;
        }
        if let Some(departure) = self.last_departure.as_mut()
            && let Some(earlier) = departure.at.checked_sub(by)
        {
            departure.at = earlier;
        }
    }

    /// Why the room has nobody reachable in it, if it has nobody.
    ///
    /// The distinction cannot be read off the members' timestamps, because the two cases look
    /// identical afterwards: what matters is *how* the room lost its last reachable member, so
    /// that one fact is recorded as it happens. Everything else about the room's state stays
    /// derived.
    #[must_use]
    pub fn vacancy(&self) -> Vacancy {
        if self.anybody_in_the_room() {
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
        assert!(roster.anybody_in_the_room());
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

    /// Attaches an agent to somebody already in the room, as the handover does.
    fn agent_arrives(roster: &mut Roster, who: &MemberId, at: AttachmentId, now: Instant) {
        let (_, what, _) = roster.arrive(
            Some(who.clone()),
            id(999),
            "whoever".to_string(),
            AttachmentKind::Agent,
            at,
            now,
        );
        assert_eq!(
            what,
            Arrival::Attached,
            "the agent is the same person's other half"
        );
    }

    #[test]
    fn an_agent_alone_does_not_keep_the_room_open() {
        // The bug this pins: the agent is an attachment of the same member, so a room that
        // counted reachability saw somebody in it for as long as mpv ran -- for ever, in
        // practice, because nothing closes mpv. Closing the last page ended nothing.
        let now = Instant::now();
        let mut roster = room_with(1, now);
        agent_arrives(&mut roster, &id(1), AttachmentId(50), now);

        roster.detach(AttachmentId(1), now); // the page closes; mpv keeps playing

        assert!(!roster.anybody_in_the_room(), "nobody has the room open");
        assert!(
            roster.anybody_reachable(),
            "but their agent is still reachable"
        );
        assert!(
            matches!(roster.vacancy(), Vacancy::Abandoned { .. }),
            "a room nobody is in is abandoned, whatever is still attached to it"
        );
        assert!(roster.should_wipe(now + SETTLE, SETTLE));
    }

    #[test]
    fn the_rest_starts_when_the_page_goes_not_when_the_room_was_made() {
        // The mistake that hides inside the one above: if the departure were only recorded when
        // a member loses their *last* connection, a page closing on somebody whose agent stays
        // would record nothing, and a room with no departure at all is treated as waiting since
        // it was made -- so an evening-old room would be wiped the instant the page closed.
        let now = Instant::now();
        let long_evening = now + Duration::from_secs(10_800);
        let mut roster = room_with(1, now);
        agent_arrives(&mut roster, &id(1), AttachmentId(50), now);

        roster.detach(AttachmentId(1), long_evening);

        assert!(
            !roster.should_wipe(
                long_evening + SETTLE.saturating_sub(Duration::from_secs(1)),
                SETTLE
            ),
            "the rest is measured from the page closing, not from the room being made"
        );
        assert!(roster.should_wipe(long_evening + SETTLE, SETTLE));
    }

    #[test]
    fn coming_back_to_the_page_cancels_the_rest() {
        let now = Instant::now();
        let mut roster = room_with(1, now);
        agent_arrives(&mut roster, &id(1), AttachmentId(50), now);
        roster.detach(AttachmentId(1), now);

        // A reload, well inside the rest.
        let back = now + Duration::from_secs(3);
        let (who, what, _) = roster.arrive(
            Some(id(1)),
            id(7),
            "p1".to_string(),
            AttachmentKind::Room,
            AttachmentId(60),
            back,
        );

        assert_eq!(who, id(1));
        assert_eq!(
            what,
            Arrival::Attached,
            "they never stopped being reachable"
        );
        assert_eq!(roster.vacancy(), Vacancy::Occupied);
        assert!(
            !roster.should_wipe(back + SETTLE + Duration::from_secs(60), SETTLE),
            "a stale departure cannot outvote somebody who is in the room"
        );
    }

    #[test]
    fn pressing_leave_closes_the_room_even_with_an_agent_attached() {
        let now = Instant::now();
        let mut roster = room_with(1, now);
        agent_arrives(&mut roster, &id(1), AttachmentId(50), now);

        roster.leave(&id(1), now);

        assert_eq!(
            roster.vacancy(),
            Vacancy::Closed,
            "they said they were done; their player is not a second opinion"
        );
        assert!(roster.should_wipe(now, SETTLE), "closed is at once");
    }

    #[test]
    fn the_rest_counts_the_night_the_machine_slept() {
        // Measured on the machine this was written on: a suspend of 7h25m left CLOCK_MONOTONIC
        // -- which is what `Instant` reads -- exactly that far behind the wall clock. A room
        // whose rest is measured only by `Instant` therefore survives any night at all.
        let now = Instant::now();
        let mut roster = room_with(1, now);
        roster.detach(AttachmentId(1), now);

        let night = Duration::from_secs(26_717);
        roster.slept(night);

        assert!(
            roster.should_wipe(now + Duration::from_secs(1), SETTLE),
            "twenty minutes of clock passed while the machine was asleep"
        );
    }

    #[test]
    fn sleeping_through_a_short_absence_does_not_wipe_a_room_somebody_is_in() {
        let now = Instant::now();
        let mut roster = room_with(2, now);
        roster.detach(AttachmentId(1), now);
        roster.slept(Duration::from_secs(26_717));

        assert_eq!(roster.vacancy(), Vacancy::Occupied, "p2 never left");
        assert!(!roster.should_wipe(now + Duration::from_secs(1), SETTLE));
    }
}
