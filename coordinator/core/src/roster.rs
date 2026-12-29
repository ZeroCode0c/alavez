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

/// How long a fully abandoned room is kept before it is wiped.
///
/// Wiping the moment the last connection drops would lose a whole evening's playlist to a
/// router reboot, which takes everybody out at once and is back in under a minute. Two minutes
/// is long enough to survive that and short enough that a room nobody comes back to does not
/// linger.
pub const SETTLE: Duration = Duration::from_secs(120);

/// Everybody in one room.
#[derive(Debug, Default)]
pub struct Roster {
    members: BTreeMap<MemberId, Member>,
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
    /// An empty room.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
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
    /// This is the only thing that removes a member. Closing a tab is not this.
    pub fn leave(&mut self, id: &MemberId) -> Option<Member> {
        self.members.remove(id)
    }

    /// Lets go of one connection wherever it belongs, and says whose it was and whether it was
    /// their last.
    pub fn detach(&mut self, at: AttachmentId, now: Instant) -> Option<(MemberId, bool)> {
        for (id, member) in &mut self.members {
            if member.attachments().owns(at) {
                let last = member.detach(at, now);
                return Some((id.clone(), last));
            }
        }
        None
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

    /// When the room became fully abandoned, if it is.
    ///
    /// Derived rather than recorded: it is the moment the *last* reachable member became
    /// unreachable, which is the largest of everybody's. A room with nobody in it at all was
    /// emptied on purpose, one leave at a time, so it has no such moment and does not wait.
    #[must_use]
    pub fn abandoned_since(&self) -> Option<Instant> {
        if self.members.is_empty() || self.anybody_here() {
            return None;
        }
        self.members.values().filter_map(Member::abandoned_since).max()
    }

    /// Whether the room should be wiped: the playlist, the roster and all.
    ///
    /// Everybody having pressed leave ends it at once — they meant it. Everybody having
    /// dropped out ends it after [`SETTLE`], so a router reboot does not cost an evening.
    #[must_use]
    pub fn should_wipe(&self, now: Instant, settle: Duration) -> bool {
        if self.members.is_empty() {
            return true;
        }
        self.abandoned_since()
            .is_some_and(|since| now.duration_since(since) >= settle)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(n: u32) -> MemberId {
        MemberId(format!("m-{n}"))
    }

    fn room_with(n: u32, now: Instant) -> Roster {
        let mut roster = Roster::new();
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
        assert_eq!(what, Arrival::Attached, "not Returned: they never went anywhere");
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
        assert!(!roster.should_wipe(much_later, SETTLE), "somebody is still here");
        assert!(roster.get(&id(1)).unwrap().abandoned_since().is_some());
    }

    #[test]
    fn a_room_everybody_left_ends_at_once() {
        let now = Instant::now();
        let mut roster = room_with(2, now);

        roster.leave(&id(1));
        roster.leave(&id(2));

        assert!(roster.is_empty());
        assert!(roster.should_wipe(now, SETTLE), "they pressed the button, they meant it");
        assert_eq!(roster.abandoned_since(), None, "nobody abandoned anything");
    }

    #[test]
    fn a_room_everybody_dropped_out_of_waits_before_ending() {
        let now = Instant::now();
        let mut roster = room_with(3, now);

        roster.detach(AttachmentId(1), now);
        roster.detach(AttachmentId(2), now + Duration::from_secs(1));
        roster.detach(AttachmentId(3), now + Duration::from_secs(2));

        let last_went = now + Duration::from_secs(2);
        assert_eq!(roster.abandoned_since(), Some(last_went), "the moment the last one went");
        assert!(!roster.should_wipe(last_went + Duration::from_secs(119), SETTLE));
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

        assert!(!roster.should_wipe(back, SETTLE), "still inside the settling window");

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
        assert_eq!(roster.abandoned_since(), None, "the room is alive again");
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

        roster.leave(&id(1));
        assert_eq!(roster.len(), 1);

        // And the room still ends on its own terms rather than by collecting members.
        assert!(roster.should_wipe(later, SETTLE));
    }
}
