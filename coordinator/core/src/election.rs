//! Choosing who keeps the time.
//!
//! One member's playback is the clock the others follow — the **timing reference**, which this
//! module elects. It is not the *content* reference, which is a different thing entirely and is
//! fixed per playlist entry by whoever contributed it; conflating the two is the confusion this
//! project exists to avoid, so see `docs/coordinator.md` §2 before changing anything here.
//!
//! The election has to be boring under bad conditions, which is most conditions. Four devices
//! guard against the four ways it goes wrong:
//!
//! - a **margin** so a rounding difference never changes anything;
//! - **hysteresis**, so a candidate has to stay better for ten seconds and not merely be better
//!   for an instant;
//! - a **cooldown**, so a member demoted moments ago is passed over, instead of two unfit
//!   members handing the lead back and forth every few seconds;
//! - an **epoch** on every change, so a late command from a deposed leader is recognisably
//!   stale rather than obeyed.
//!
//! The whole module is pure: it never reads the clock. Every method is handed the time, which
//! is what makes a ten-second window testable without waiting ten seconds.
//!
//! # What cannot be said here
//!
//! The implementation this is ported from kept the leader's identity and the leader's three
//! timers as four separate fields, the challenger's identity and the challenger's clock as two
//! more, and took "is the room playing" and "since when" as two parameters. Each of those pairs
//! can disagree, and every way they can disagree is a bug that compiles. Here:
//!
//! - the timers live *inside* the leader struct, so there is no heartbeat for a leader that does not
//!   exist;
//! - the challenger is one `Option<(MemberId, Instant)>`, so there is no clock running on
//!   nobody;
//! - [`Playing`] is one value, so the room cannot be stopped since a quarter past four.
//!
//! And [`Election::record_heartbeat`] is told who sent the heartbeat and ignores anybody who is
//! not the leader, rather than trusting its caller to have checked — a follower's heartbeat
//! reviving a dead leader's liveness is exactly the kind of failover bug that only shows up
//! when the network is already bad.

use proto::LeaderChangeReason;
use proto::ids::{Epoch, MemberId};
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

/// How long the leader may go without a heartbeat while the room is playing.
pub const HEARTBEAT_TIMEOUT: Duration = Duration::from_millis(2_500);

/// How long the leader may report that it is not playing while the room is playing.
pub const STALL_TIMEOUT: Duration = Duration::from_secs(3);

/// How long a candidate must stay clearly better than the leader before taking over.
pub const HYSTERESIS: Duration = Duration::from_secs(10);

/// How long a demoted leader is passed over while anybody else can lead.
pub const DEMOTION_COOLDOWN: Duration = Duration::from_secs(30);

/// The smallest advantage a candidate needs over a leader with this score.
///
/// Proportional, with a floor: without the floor a room of two near-zero scores would change
/// leader on noise, and without the proportion a room of high scores would never change at all.
#[must_use]
pub fn margin(leader_score: f64) -> f64 {
    (0.15 * leader_score.abs()).max(10.0)
}

/// Whether the room is playing, and since when.
///
/// One value rather than two, because "stopped, since a quarter past four" is not a state the
/// room can be in and should not be a state this module can be told about.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Playing {
    /// Nobody is watching anything.
    No,
    /// The room started playing at this moment.
    Since(Instant),
    /// Playing, since this moment, but past the end of what is playing.
    ///
    /// Two different things look alike from in here and only one of them is a fault. A player
    /// that has reached the last frame says it is no longer playing, which is not a player
    /// that broke -- it is a player that finished, and failing the leader over for it costs
    /// the room a leader every three seconds through the credits. A player that has *stopped
    /// answering* is a fault wherever the room happens to be in the film.
    ///
    /// So this suspends exactly one check, the stall, and leaves the heartbeat alone. Which
    /// matters more than the end of a film: the room's idea of how long an entry is comes from
    /// whoever added it and is never revised, so an entry whose file under-reports its own
    /// length spends its real last minutes in this state. That is no reason to stop noticing
    /// that somebody's agent died.
    PastTheEnd(Instant),
}

impl Playing {
    /// When playback started, if it has.
    #[must_use]
    pub fn since(self) -> Option<Instant> {
        match self {
            Self::Since(at) | Self::PastTheEnd(at) => Some(at),
            Self::No => None,
        }
    }
}

/// A member the room could ask to keep the time.
#[derive(Debug, Clone)]
pub struct Candidate {
    /// Who.
    pub member: MemberId,
    /// How steady they have been, from [`mod@crate::score`]. Higher is better.
    pub score: f64,
    /// Whether they could lead at all: reachable, and holding a copy of this entry they can
    /// play. A member who cannot play the film cannot be the clock for it.
    pub eligible: bool,
}

/// The leader, and the timers that only mean anything while there is one.
#[derive(Debug, Clone)]
struct Leader {
    id: MemberId,
    since: Instant,
    last_heartbeat: Option<Instant>,
    /// Since when it has been reporting that it is not playing while the room is.
    not_playing_since: Option<Instant>,
}

impl Leader {
    /// The latest moment that counts as proof of life.
    ///
    /// Being elected counts, and so does the room starting to play: a leader is not timed out
    /// for the two and a half seconds before its first heartbeat of a new film arrives.
    fn liveness_base(&self, playing: Playing) -> Instant {
        let mut base = self.since;
        if let Some(beat) = self.last_heartbeat
            && beat > base
        {
            base = beat;
        }
        if let Some(started) = playing.since()
            && started > base
        {
            base = started;
        }
        base
    }
}

/// A change of leader, to be announced with its epoch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeaderChange {
    /// Who kept the time before, if anybody.
    pub previous: Option<MemberId>,
    /// Who keeps it now. `None` means nobody can: the room has no clock until somebody
    /// becomes eligible.
    pub next: Option<MemberId>,
    /// The new epoch. Every command carries it, so a command from a deposed leader arrives
    /// with an old one and is rejected instead of obeyed.
    pub epoch: Epoch,
    /// Why.
    pub reason: LeaderChangeReason,
}

/// The election of one room.
///
/// Not thread-safe and not meant to be: the room's own task owns it and calls it in order.
#[derive(Debug)]
pub struct Election {
    leader: Option<Leader>,
    epoch: Epoch,
    last_reason: Option<LeaderChangeReason>,
    demoted_until: BTreeMap<MemberId, Instant>,
    challenger: Option<(MemberId, Instant)>,
}

impl Default for Election {
    fn default() -> Self {
        Self::new()
    }
}

impl Election {
    /// A room with nobody keeping the time.
    ///
    /// Epoch zero is the one nobody has ever led under, so the first election announces one.
    #[must_use]
    pub fn new() -> Self {
        Self {
            leader: None,
            epoch: Epoch(0),
            last_reason: None,
            demoted_until: BTreeMap::new(),
            challenger: None,
        }
    }

    /// Who keeps the time.
    #[must_use]
    pub fn leader(&self) -> Option<&MemberId> {
        self.leader.as_ref().map(|l| &l.id)
    }

    /// The current epoch.
    #[must_use]
    pub fn epoch(&self) -> Epoch {
        self.epoch
    }

    /// Why the leader last changed.
    #[must_use]
    pub fn last_reason(&self) -> Option<LeaderChangeReason> {
        self.last_reason
    }

    /// When the current leader was elected.
    #[must_use]
    pub fn leader_since(&self) -> Option<Instant> {
        self.leader.as_ref().map(|l| l.since)
    }

    /// Takes a heartbeat, if it is the leader's.
    ///
    /// A heartbeat from anybody else changes nothing and says so by returning `false`. The
    /// caller does not have to remember to check, which is the point: a follower's heartbeat
    /// resetting the leader's liveness would hide exactly the failure this timer exists to
    /// catch.
    pub fn record_heartbeat(
        &mut self,
        from: &MemberId,
        is_playing: bool,
        playing: Playing,
        now: Instant,
    ) -> bool {
        let Some(leader) = self.leader.as_mut() else {
            return false;
        };
        if &leader.id != from {
            return false;
        }

        leader.last_heartbeat = Some(now);
        if matches!(playing, Playing::Since(_)) && !is_playing {
            leader.not_playing_since.get_or_insert(now);
        } else {
            leader.not_playing_since = None;
        }
        true
    }

    /// Works out whether the leader should change, and changes it.
    ///
    /// Returns the change to announce, or `None` when the leader stays — which is almost
    /// always, and is the outcome the four guards above are there to produce.
    pub fn evaluate(
        &mut self,
        candidates: &[Candidate],
        playing: Playing,
        now: Instant,
    ) -> Option<LeaderChange> {
        self.prune_cooldowns(now);

        let Some(leader) = self.leader.clone() else {
            let first = self.pick_best(candidates, None, now, true)?;
            return self.change(Some(first), LeaderChangeReason::Initial, now);
        };

        let Some(current) = candidates.iter().find(|c| c.member == leader.id) else {
            let next = self.pick_best(candidates, Some(&leader.id), now, true);
            return self.change(next, LeaderChangeReason::Left, now);
        };

        if !current.eligible {
            let next = self.pick_best(candidates, Some(&leader.id), now, true);
            return self.change(next, LeaderChangeReason::Ineligible, now);
        }

        // Silence is a fault wherever the room is in the film, the end included.
        if playing.since().is_some()
            && now.duration_since(leader.liveness_base(playing)) > HEARTBEAT_TIMEOUT
        {
            return self.failover(candidates, LeaderChangeReason::HeartbeatTimeout, now);
        }

        if matches!(playing, Playing::Since(_)) {
            if let Some(since) = leader.not_playing_since
                && now.duration_since(since) > STALL_TIMEOUT
            {
                return self.failover(candidates, LeaderChangeReason::Stalled, now);
            }
        } else if let Some(l) = self.leader.as_mut() {
            // Nothing is playing, or it has run out: either way there is nothing to be stalled
            // out of, and a counter left running would fire on the next film.
            l.not_playing_since = None;
        }

        let score = current.score;
        match self.pick_best(candidates, Some(&leader.id), now, false) {
            Some(challenger)
                if Self::score_of(candidates, &challenger) >= score + margin(score) =>
            {
                match &self.challenger {
                    Some((who, since)) if *who == challenger => {
                        if now.duration_since(*since) >= HYSTERESIS {
                            return self.change(
                                Some(challenger),
                                LeaderChangeReason::BetterCandidate,
                                now,
                            );
                        }
                    }
                    _ => self.challenger = Some((challenger, now)),
                }
            }
            _ => self.challenger = None,
        }

        None
    }

    /// Takes the lead off the current leader for a reason the room worked out for itself.
    ///
    /// Returns `None` when there is no leader, and also when there is nobody else fit to take
    /// over — in which case the leader keeps the job, because a room with a poor clock is still
    /// better than a room with none.
    pub fn demote(
        &mut self,
        candidates: &[Candidate],
        reason: LeaderChangeReason,
        now: Instant,
    ) -> Option<LeaderChange> {
        self.leader.as_ref()?;
        self.failover(candidates, reason, now)
    }

    fn failover(
        &mut self,
        candidates: &[Candidate],
        reason: LeaderChangeReason,
        now: Instant,
    ) -> Option<LeaderChange> {
        let demoted = self.leader.as_ref()?.id.clone();
        self.demoted_until
            .insert(demoted.clone(), now + DEMOTION_COOLDOWN);

        if let Some(next) = self.pick_best(candidates, Some(&demoted), now, false) {
            return self.change(Some(next), reason, now);
        }

        // Nobody else can lead. Keep this one and restart its timers, or the failover is
        // retried on every single evaluation for as long as the room lasts.
        if let Some(leader) = self.leader.as_mut() {
            leader.last_heartbeat = Some(now);
            leader.not_playing_since = None;
        }
        None
    }

    fn change(
        &mut self,
        next: Option<MemberId>,
        reason: LeaderChangeReason,
        now: Instant,
    ) -> Option<LeaderChange> {
        let previous = self.leader.as_ref().map(|l| l.id.clone());
        if previous.is_none() && next.is_none() {
            return None;
        }

        self.leader = next.clone().map(|id| Leader {
            id,
            since: now,
            last_heartbeat: None,
            not_playing_since: None,
        });
        self.epoch = Epoch(self.epoch.0 + 1);
        self.last_reason = Some(reason);
        self.challenger = None;

        Some(LeaderChange {
            previous,
            next,
            epoch: self.epoch,
            reason,
        })
    }

    fn score_of(candidates: &[Candidate], who: &MemberId) -> f64 {
        candidates
            .iter()
            .find(|c| &c.member == who)
            .map_or(f64::NEG_INFINITY, |c| c.score)
    }

    /// The best eligible candidate, or `None`.
    ///
    /// `allow_cooldown` decides what happens when every eligible member is cooling off: a room
    /// that has no leader at all takes one anyway, because a recently demoted clock beats no
    /// clock, while a failover does not, because handing the lead straight back is the
    /// ping-ponging the cooldown exists to stop.
    fn pick_best(
        &self,
        candidates: &[Candidate],
        exclude: Option<&MemberId>,
        now: Instant,
        allow_cooldown: bool,
    ) -> Option<MemberId> {
        let mut best: Option<&Candidate> = None;
        let mut best_cooling: Option<&Candidate> = None;

        for candidate in candidates {
            if !candidate.eligible || exclude == Some(&candidate.member) {
                continue;
            }
            let cooling = self
                .demoted_until
                .get(&candidate.member)
                .is_some_and(|until| *until > now);

            let slot = if cooling {
                &mut best_cooling
            } else {
                &mut best
            };
            if better(*slot, candidate) {
                *slot = Some(candidate);
            }
        }

        best.or(if allow_cooldown { best_cooling } else { None })
            .map(|c| c.member.clone())
    }

    fn prune_cooldowns(&mut self, now: Instant) {
        self.demoted_until.retain(|_, until| *until > now);
    }
}

/// Whether the challenger should displace the incumbent of a comparison.
///
/// Ties break on the member id, so the same room of the same members elects the same leader
/// however the candidates happen to be ordered. An election that depends on iteration order is
/// one that cannot be reproduced from a bug report.
fn better(current: Option<&Candidate>, candidate: &Candidate) -> bool {
    match current {
        None => true,
        Some(current) => {
            // Compared for equality on purpose, and `f64::EPSILON` would be the wrong thing
            // here: what this breaks is a *tie*, and a tie is two scores that came out of the
            // same arithmetic as the same bits. Two scores a hair apart are not tied, and the
            // one that is higher wins on the line above. Without this the winner would depend
            // on how the candidates happened to be ordered.
            #[expect(
                clippy::float_cmp,
                reason = "an exact tie is the condition, not an approximate one"
            )]
            let tied = candidate.score == current.score;
            candidate.score > current.score || (tied && candidate.member < current.member)
        }
    }
}

#[cfg(test)]
mod tests;
