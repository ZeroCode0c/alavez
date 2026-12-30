use super::*;

fn id(n: u32) -> MemberId {
    MemberId(format!("m-{n}"))
}

fn fit(n: u32, score: f64) -> Candidate {
    Candidate {
        member: id(n),
        score,
        eligible: true,
    }
}

fn unfit(n: u32, score: f64) -> Candidate {
    Candidate {
        member: id(n),
        score,
        eligible: false,
    }
}

/// A room playing, with its leader beating steadily, advanced to `now`.
fn playing_room(candidates: &[Candidate], start: Instant) -> (Election, Playing) {
    let mut election = Election::new();
    election.evaluate(candidates, Playing::No, start);
    let playing = Playing::Since(start);
    (election, playing)
}

#[test]
fn the_steadiest_eligible_member_gets_it() {
    let now = Instant::now();
    let mut election = Election::new();

    let change = election
        .evaluate(
            &[fit(1, 40.0), fit(2, 90.0), fit(3, 70.0)],
            Playing::No,
            now,
        )
        .expect("somebody has to keep the time");

    assert_eq!(change.previous, None);
    assert_eq!(change.next, Some(id(2)));
    assert_eq!(change.reason, LeaderChangeReason::Initial);
    assert_eq!(change.epoch, Epoch(1));
}

#[test]
fn a_member_who_cannot_play_the_film_cannot_be_its_clock() {
    let now = Instant::now();
    let mut election = Election::new();

    let change = election
        .evaluate(&[unfit(1, 100.0), fit(2, 10.0)], Playing::No, now)
        .expect("the eligible one leads");

    assert_eq!(change.next, Some(id(2)), "score does not beat eligibility");
}

#[test]
fn a_room_where_nobody_can_lead_has_no_clock_and_says_nothing() {
    let now = Instant::now();
    let mut election = Election::new();

    assert_eq!(
        election.evaluate(&[unfit(1, 100.0), unfit(2, 90.0)], Playing::No, now),
        None,
        "no leader, and no announcement of there being no leader"
    );
    assert_eq!(election.leader(), None);
    assert_eq!(election.epoch(), Epoch(0), "nothing happened, so no epoch");
}

#[test]
fn the_leader_leaving_hands_it_over() {
    let now = Instant::now();
    let mut election = Election::new();
    election.evaluate(&[fit(1, 90.0), fit(2, 50.0)], Playing::No, now);

    let change = election
        .evaluate(&[fit(2, 50.0)], Playing::No, now + Duration::from_secs(1))
        .expect("somebody else takes over");

    assert_eq!(change.previous, Some(id(1)));
    assert_eq!(change.next, Some(id(2)));
    assert_eq!(change.reason, LeaderChangeReason::Left);
    assert_eq!(change.epoch, Epoch(2));
}

#[test]
fn the_leader_losing_its_copy_hands_it_over() {
    let now = Instant::now();
    let mut election = Election::new();
    election.evaluate(&[fit(1, 90.0), fit(2, 50.0)], Playing::No, now);

    let change = election
        .evaluate(
            &[unfit(1, 90.0), fit(2, 50.0)],
            Playing::No,
            now + Duration::from_secs(1),
        )
        .expect("an ineligible leader is replaced");

    assert_eq!(change.reason, LeaderChangeReason::Ineligible);
    assert_eq!(change.next, Some(id(2)));
}

#[test]
fn the_leader_going_quiet_while_the_room_plays_is_replaced() {
    let now = Instant::now();
    let members = [fit(1, 90.0), fit(2, 50.0)];
    let (mut election, playing) = playing_room(&members, now);

    assert_eq!(
        election.evaluate(&members, playing, now + HEARTBEAT_TIMEOUT),
        None,
        "exactly at the timeout is not past it"
    );

    let change = election
        .evaluate(
            &members,
            playing,
            now + HEARTBEAT_TIMEOUT + Duration::from_millis(1),
        )
        .expect("past the timeout it goes");

    assert_eq!(change.reason, LeaderChangeReason::HeartbeatTimeout);
    assert_eq!(change.next, Some(id(2)));
}

#[test]
fn a_quiet_leader_is_left_alone_while_nothing_is_playing() {
    let now = Instant::now();
    let members = [fit(1, 90.0), fit(2, 50.0)];
    let mut election = Election::new();
    election.evaluate(&members, Playing::No, now);

    assert_eq!(
        election.evaluate(&members, Playing::No, now + Duration::from_secs(3_600)),
        None,
        "an hour of silence in a stopped room is not a failure"
    );
    assert_eq!(election.leader(), Some(&id(1)));
}

#[test]
fn starting_to_play_gives_the_leader_time_to_say_its_first_word() {
    // Elected long ago, silent since, and the room has just started playing. The leader must
    // not be timed out for the two and a half seconds before its first heartbeat arrives.
    let now = Instant::now();
    let members = [fit(1, 90.0), fit(2, 50.0)];
    let mut election = Election::new();
    election.evaluate(&members, Playing::No, now);

    let started = now + Duration::from_secs(600);
    let playing = Playing::Since(started);

    assert_eq!(
        election.evaluate(&members, playing, started + Duration::from_secs(2)),
        None,
        "ten minutes of prior silence must not count against it"
    );
    assert!(
        election
            .evaluate(&members, playing, started + Duration::from_secs(3))
            .is_some(),
        "but it does have to speak up"
    );
}

#[test]
fn a_leader_that_reports_not_playing_while_the_room_plays_is_replaced() {
    let now = Instant::now();
    let members = [fit(1, 90.0), fit(2, 50.0)];
    let (mut election, playing) = playing_room(&members, now);

    // Beating, but admitting it is not playing.
    let mut t = now;
    for _ in 0..5 {
        t += Duration::from_secs(1);
        assert!(election.record_heartbeat(&id(1), false, playing, t));
        if let Some(change) = election.evaluate(&members, playing, t) {
            assert_eq!(change.reason, LeaderChangeReason::Stalled);
            assert_eq!(change.next, Some(id(2)));
            assert!(
                t >= now + STALL_TIMEOUT,
                "replaced after {:?}, before the stall timeout",
                t - now
            );
            return;
        }
    }
    panic!("a leader that never plays kept the lead for five seconds");
}

#[test]
fn playing_again_clears_the_stall() {
    let now = Instant::now();
    let members = [fit(1, 90.0), fit(2, 50.0)];
    let (mut election, playing) = playing_room(&members, now);

    election.record_heartbeat(&id(1), false, playing, now + Duration::from_secs(1));
    election.record_heartbeat(&id(1), true, playing, now + Duration::from_secs(2));

    assert_eq!(
        election.evaluate(&members, playing, now + Duration::from_secs(2)),
        None,
        "it was only buffering"
    );
}

#[test]
fn a_heartbeat_from_somebody_who_is_not_the_leader_changes_nothing() {
    // The bug this kills: a follower's heartbeat reviving a dead leader's liveness, which only
    // happens when the network is already bad and the failover matters most.
    let now = Instant::now();
    let members = [fit(1, 90.0), fit(2, 50.0)];
    let (mut election, playing) = playing_room(&members, now);

    let late = now + Duration::from_secs(2);
    assert!(
        !election.record_heartbeat(&id(2), true, playing, late),
        "a follower's heartbeat is refused, not silently taken"
    );

    let change = election
        .evaluate(&members, playing, now + Duration::from_secs(3))
        .expect("the leader is still timed out");
    assert_eq!(change.reason, LeaderChangeReason::HeartbeatTimeout);
}

#[test]
fn a_heartbeat_for_a_room_with_no_leader_is_refused() {
    let now = Instant::now();
    let mut election = Election::new();

    assert!(!election.record_heartbeat(&id(1), true, Playing::Since(now), now));
}

#[test]
fn being_slightly_better_is_never_enough() {
    let now = Instant::now();
    let mut election = Election::new();
    election.evaluate(&[fit(1, 80.0)], Playing::No, now);

    // 80 needs 12 (15 %) to be beaten; 91 is not enough however long it persists.
    let members = [fit(1, 80.0), fit(2, 91.0)];
    for seconds in 0..60 {
        assert_eq!(
            election.evaluate(&members, Playing::No, now + Duration::from_secs(seconds)),
            None,
            "changed leader on a margin of 11 after {seconds}s"
        );
    }
}

#[test]
fn the_floor_keeps_a_room_of_low_scores_from_twitching() {
    let now = Instant::now();
    let mut election = Election::new();
    election.evaluate(&[fit(1, 2.0)], Playing::No, now);

    // 15 % of 2 is 0.3, which noise alone would clear. The floor of 10 is what applies.
    assert!(margin(2.0) >= 10.0);
    let members = [fit(1, 2.0), fit(2, 11.0)];
    for seconds in 0..60 {
        assert_eq!(
            election.evaluate(&members, Playing::No, now + Duration::from_secs(seconds)),
            None,
            "a score of 11 displaced a score of 2 after {seconds}s"
        );
    }
}

#[test]
fn being_clearly_better_takes_ten_seconds_of_being_so() {
    let now = Instant::now();
    let mut election = Election::new();
    election.evaluate(&[fit(1, 50.0)], Playing::No, now);

    let members = [fit(1, 50.0), fit(2, 95.0)];
    for seconds in 0..10 {
        assert_eq!(
            election.evaluate(&members, Playing::No, now + Duration::from_secs(seconds)),
            None,
            "took over after only {seconds}s"
        );
    }

    let change = election
        .evaluate(&members, Playing::No, now + HYSTERESIS)
        .expect("ten seconds of being clearly better is enough");
    assert_eq!(change.reason, LeaderChangeReason::BetterCandidate);
    assert_eq!(change.next, Some(id(2)));
}

#[test]
fn a_candidate_that_stops_being_better_loses_its_accumulated_time() {
    let now = Instant::now();
    let mut election = Election::new();
    election.evaluate(&[fit(1, 50.0)], Playing::No, now);

    // Nine seconds of being clearly better…
    let strong = [fit(1, 50.0), fit(2, 95.0)];
    election.evaluate(&strong, Playing::No, now + Duration::from_secs(9));
    // …then one evaluation where it is not…
    let weak = [fit(1, 50.0), fit(2, 55.0)];
    election.evaluate(&weak, Playing::No, now + Duration::from_secs(10));
    // …and it starts again from nothing.
    assert_eq!(
        election.evaluate(&strong, Playing::No, now + Duration::from_secs(19)),
        None,
        "the earlier nine seconds were counted again"
    );
    assert!(
        election
            .evaluate(&strong, Playing::No, now + Duration::from_secs(29))
            .is_some(),
        "but a fresh ten seconds, counted from where it started again, still wins it"
    );
}

#[test]
fn a_different_challenger_starts_its_own_clock() {
    let now = Instant::now();
    let mut election = Election::new();
    election.evaluate(&[fit(1, 50.0)], Playing::No, now);

    // One challenger for nine seconds, then a better one appears.
    election.evaluate(
        &[fit(1, 50.0), fit(2, 95.0)],
        Playing::No,
        now + Duration::from_secs(9),
    );
    let swapped = [fit(1, 50.0), fit(3, 99.0)];

    assert_eq!(
        election.evaluate(&swapped, Playing::No, now + Duration::from_secs(10)),
        None,
        "the new challenger inherited the old one's waiting time"
    );
}

#[test]
fn a_demoted_leader_is_passed_over_while_anybody_else_can_lead() {
    let now = Instant::now();
    let members = [fit(1, 90.0), fit(2, 50.0), fit(3, 40.0)];
    let (mut election, playing) = playing_room(&members, now);

    // 1 is timed out; 2 takes over.
    let first = election
        .evaluate(&members, playing, now + Duration::from_secs(3))
        .expect("failover");
    assert_eq!(first.next, Some(id(2)));

    // Now 2 is timed out too. 1 has the best score but is cooling off, so it must be 3.
    let t = now + Duration::from_secs(7);
    let second = election.evaluate(&members, playing, t).expect("failover");
    assert_eq!(
        second.next,
        Some(id(3)),
        "the lead went straight back to the member that just failed"
    );
}

#[test]
fn the_cooldown_lets_go_after_thirty_seconds() {
    let now = Instant::now();
    let members = [fit(1, 90.0), fit(2, 50.0)];
    let (mut election, playing) = playing_room(&members, now);

    election.evaluate(&members, playing, now + Duration::from_secs(3));
    assert_eq!(election.leader(), Some(&id(2)));

    // Well past the cooldown, 1 is a legitimate challenger again. Note that the leader has to
    // keep beating throughout: the hysteresis window is four times the heartbeat timeout, so a
    // challenger can only ever win on merit while the incumbent is alive. A leader that goes
    // quiet is replaced by the failover path instead, and the ten seconds never come into it.
    let late = now + DEMOTION_COOLDOWN + Duration::from_secs(5);
    let mut t = late;
    let change = loop {
        assert!(
            t <= late + HYSTERESIS,
            "a clearly better candidate never took over"
        );
        election.record_heartbeat(&id(2), true, playing, t);
        if let Some(change) = election.evaluate(&members, playing, t) {
            break change;
        }
        t += Duration::from_secs(1);
    };

    assert_eq!(
        change.next,
        Some(id(1)),
        "the old leader has served its time"
    );
    assert_eq!(change.reason, LeaderChangeReason::BetterCandidate);
    assert_eq!(t, late + HYSTERESIS, "took over after {:?}", t - late);
}

#[test]
fn a_room_with_no_leader_at_all_takes_a_cooling_one_rather_than_none() {
    let now = Instant::now();
    let members = [fit(1, 90.0), fit(2, 50.0)];
    let (mut election, playing) = playing_room(&members, now);
    election.evaluate(&members, playing, now + Duration::from_secs(3));

    // 2 leaves. 1 is still cooling off, but a recently demoted clock beats no clock.
    let change = election
        .evaluate(&[fit(1, 90.0)], playing, now + Duration::from_secs(4))
        .expect("somebody has to keep the time");
    assert_eq!(change.next, Some(id(1)));
    assert_eq!(change.reason, LeaderChangeReason::Left);
}

#[test]
fn a_failing_leader_with_nobody_to_replace_it_keeps_the_job_quietly() {
    let now = Instant::now();
    let members = [fit(1, 90.0), unfit(2, 99.0)];
    let (mut election, playing) = playing_room(&members, now);

    let t = now + Duration::from_secs(3);
    assert_eq!(
        election.evaluate(&members, playing, t),
        None,
        "a poor clock beats no clock"
    );
    assert_eq!(election.leader(), Some(&id(1)));
    assert_eq!(election.epoch(), Epoch(1), "no change, so no new epoch");

    // And the timers were restarted, so it does not try again on every evaluation.
    assert_eq!(
        election.evaluate(&members, playing, t + Duration::from_millis(1)),
        None,
        "retried the failover immediately"
    );
    assert_eq!(election.epoch(), Epoch(1));
}

#[test]
fn a_room_that_was_stuck_with_a_bad_leader_recovers_when_somebody_fit_appears() {
    let now = Instant::now();
    let stuck = [fit(1, 90.0), unfit(2, 99.0)];
    let (mut election, playing) = playing_room(&stuck, now);
    election.evaluate(&stuck, playing, now + Duration::from_secs(3));
    assert_eq!(election.leader(), Some(&id(1)), "nobody to hand over to");

    // 2 finishes aligning and becomes eligible.
    let mended = [fit(1, 90.0), fit(2, 99.0)];
    let t = now + Duration::from_secs(10);
    let change = election
        .evaluate(&mended, playing, t)
        .expect("now there is somebody");
    assert_eq!(change.reason, LeaderChangeReason::HeartbeatTimeout);
    assert_eq!(change.next, Some(id(2)));
}

#[test]
fn demotion_for_the_rooms_own_reasons_hands_over() {
    let now = Instant::now();
    let members = [fit(1, 90.0), fit(2, 50.0)];
    let mut election = Election::new();
    election.evaluate(&members, Playing::No, now);

    let change = election
        .demote(&members, LeaderChangeReason::Ineligible, now)
        .expect("handed over");
    assert_eq!(change.previous, Some(id(1)));
    assert_eq!(change.next, Some(id(2)));
    assert_eq!(change.reason, LeaderChangeReason::Ineligible);
}

#[test]
fn demoting_a_room_with_no_leader_does_nothing() {
    let now = Instant::now();
    let mut election = Election::new();

    assert_eq!(
        election.demote(&[fit(1, 90.0)], LeaderChangeReason::Stalled, now),
        None
    );
    assert_eq!(election.epoch(), Epoch(0));
}

#[test]
fn every_change_raises_the_epoch_by_exactly_one() {
    let now = Instant::now();
    let mut election = Election::new();
    let mut epochs = vec![];

    let mut t = now;
    let rooms: [Vec<Candidate>; 4] = [
        vec![fit(1, 90.0), fit(2, 50.0), fit(3, 40.0)],
        vec![fit(2, 50.0), fit(3, 40.0)],
        vec![unfit(2, 50.0), fit(3, 40.0)],
        vec![fit(3, 40.0)],
    ];
    for room in &rooms {
        t += Duration::from_secs(1);
        if let Some(change) = election.evaluate(room, Playing::No, t) {
            epochs.push(change.epoch.0);
            assert_eq!(
                change.epoch,
                election.epoch(),
                "the announced epoch is the one in force"
            );
        }
    }

    assert_eq!(
        epochs,
        vec![1, 2, 3],
        "epochs skipped or repeated: {epochs:?}"
    );
}

#[test]
fn the_same_room_elects_the_same_leader_whatever_order_it_is_given_in() {
    // An election that depends on iteration order cannot be reproduced from a bug report.
    // Two members tie on score, so only the tie-break decides it.
    let now = Instant::now();
    let orderings: [[Candidate; 3]; 6] = [
        [fit(1, 70.0), fit(2, 70.0), fit(3, 40.0)],
        [fit(1, 70.0), fit(3, 40.0), fit(2, 70.0)],
        [fit(2, 70.0), fit(1, 70.0), fit(3, 40.0)],
        [fit(2, 70.0), fit(3, 40.0), fit(1, 70.0)],
        [fit(3, 40.0), fit(1, 70.0), fit(2, 70.0)],
        [fit(3, 40.0), fit(2, 70.0), fit(1, 70.0)],
    ];

    for room in &orderings {
        let mut election = Election::new();
        let change = election.evaluate(room, Playing::No, now).expect("elected");
        let order: Vec<_> = room.iter().map(|c| c.member.0.as_str()).collect();
        assert_eq!(
            change.next,
            Some(id(1)),
            "order {order:?} elected somebody else"
        );
    }
}
