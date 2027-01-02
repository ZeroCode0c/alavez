use super::*;
use proto::frames::Rejection;
use proto::ids::Epoch;
use proto::room::Holding;

const SECOND: i64 = 10_000_000;

fn member(n: u32) -> MemberId {
    MemberId(format!("m-{n}"))
}

fn entry_id(n: u32) -> EntryId {
    EntryId(format!("e-{n}"))
}

fn new_room(now: Instant) -> Room {
    Room::new(
        RoomId("r-1".to_string()),
        RoomToken("t-1".to_string()),
        now,
        WireTime(1_767_000_000_000),
    )
}

fn film(title: &str, hash: &str, path: &str, seconds: i64) -> NewEntry {
    NewEntry {
        title: title.to_string(),
        duration: ContentTicks(seconds * SECOND),
        quick_hash: hash.to_string(),
        path: path.to_string(),
        thumbnail: None,
    }
}

fn metrics(rtt: f64) -> Metrics {
    Metrics {
        rtt_ms: rtt,
        jitter_ms: 1.0,
        buffering_events: 0,
        on_battery: false,
        drift_ms: 0.0,
    }
}

/// A room of `n` members, each with the room and an agent attached.
fn populated(n: u32, now: Instant) -> Room {
    let mut room = new_room(now);
    for i in 1..=n {
        let base = u64::from(i) * 10;
        room.hello(
            None,
            member(i),
            format!("p{i}"),
            AttachmentKind::Room,
            AttachmentId(base),
            now,
        );
        room.hello(
            Some(member(i)),
            member(i),
            format!("p{i}"),
            AttachmentKind::Agent,
            AttachmentId(base + 1),
            now,
        );
    }
    room
}

fn acts(effects: &[Effect]) -> Vec<proto::frames::Command> {
    effects
        .iter()
        .filter_map(|e| match e {
            Effect::Broadcast(frame) => match frame.as_ref() {
                ServerFrame::Act(command) => Some(command.clone()),
                _ => None,
            },
            _ => None,
        })
        .collect()
}

// ---- the position is derived ---------------------------------------------------------

#[test]
fn an_hour_and_a_half_of_playing_needs_no_ticks_at_all() {
    // The whole reason the position is not stored: nothing has to advance it, so nothing can
    // fail to.
    let now = Instant::now();
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![(
            entry_id(1),
            film("La ciudad", "aaaa0000bbbb1111", "/f/a.mkv", 7_200),
        )],
        now,
    );
    room.play(&entry_id(1), ContentTicks(0), now);
    room.tick(now + Duration::from_secs(5));

    let position = room
        .playback()
        .position(now + Duration::from_secs(5_400))
        .expect("playing");

    // Playback is anchored to `until` — the moment everybody was *told* it would start — and
    // not to whenever the server happened to tick. So ninety minutes after that announcement
    // the position is ninety minutes, less only the start delay, which is capped at two seconds.
    let seconds = position.0 / SECOND;
    assert!(
        (5_398..=5_400).contains(&seconds),
        "ninety minutes in, the position says {seconds}s"
    );
}

#[test]
fn playback_is_anchored_to_the_moment_everybody_was_told() {
    // If it were anchored to the tick instead, a server that ticked late would put the whole
    // room behind by however late it was, silently and for the rest of the film.
    let now = Instant::now();
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![(
            entry_id(1),
            film("A", "aaaa0000bbbb1111", "/f/a.mkv", 7_200),
        )],
        now,
    );
    room.play(&entry_id(1), ContentTicks(0), now);
    let Playback::Waiting { until, .. } = room.playback().clone() else {
        panic!("not waiting")
    };

    // The tick arrives a whole second late.
    room.tick(until + Duration::from_secs(1));

    let Playback::Playing { since, .. } = room.playback().clone() else {
        panic!("not playing")
    };
    assert_eq!(since, until, "a late tick moved the start of the film");
}

#[test]
fn a_paused_room_does_not_move() {
    let now = Instant::now();
    let mut room = populated(1, now);
    room.add_entries(
        &member(1),
        vec![(entry_id(1), film("A", "aaaa0000bbbb1111", "/f/a.mkv", 100))],
        now,
    );
    room.play(&entry_id(1), ContentTicks(0), now);
    room.tick(now + Duration::from_secs(3));
    room.pause(now + Duration::from_secs(10));

    let at = room.playback().position(now + Duration::from_secs(600));
    let later = room.playback().position(now + Duration::from_secs(9_999));
    assert_eq!(at, later, "a paused film advanced on its own");
}

// ---- nobody blocks anybody -------------------------------------------------------------

#[test]
fn the_room_watches_a_film_that_only_one_person_has() {
    let now = Instant::now();
    let mut room = populated(3, now);
    room.add_entries(
        &member(1),
        vec![(entry_id(1), film("A", "aaaa0000bbbb1111", "/f/a.mkv", 100))],
        now,
    );

    let effects = room.play(&entry_id(1), ContentTicks(0), now);

    assert!(
        acts(&effects)
            .iter()
            .any(|c| matches!(c, proto::frames::Command::Play { .. })),
        "the playlist was gated on being complete"
    );
    assert!(matches!(room.playback(), Playback::Waiting { .. }));
}

#[test]
fn waiting_for_somebody_to_buffer_ends_whether_they_are_ready_or_not() {
    let now = Instant::now();
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![(
            entry_id(1),
            film("A", "aaaa0000bbbb1111", "/f/a.mkv", 7_200),
        )],
        now,
    );
    room.play(&entry_id(1), ContentTicks(0), now);
    room.tick(now + Duration::from_secs(3));
    assert!(matches!(room.playback(), Playback::Playing { .. }));

    // Somebody starts filling their buffer and never says they are done.
    let stuck = now + Duration::from_secs(60);
    room.buffering(&member(2), true, stuck);
    assert!(matches!(room.playback(), Playback::Waiting { .. }));

    room.tick(stuck + MAX_WAIT.saturating_sub(Duration::from_millis(1)));
    assert!(
        matches!(room.playback(), Playback::Waiting { .. }),
        "it gave up on them early"
    );

    room.tick(stuck + MAX_WAIT);
    assert!(
        matches!(room.playback(), Playback::Playing { .. }),
        "one person's disk decided when everybody else gets to watch"
    );
}

#[test]
fn a_straggler_never_holds_the_start_for_long() {
    let now = Instant::now();
    let mut room = populated(3, now);
    room.report(&member(1), metrics(20.0), now);
    room.report(&member(2), metrics(25.0), now);
    room.report(&member(3), metrics(9_000.0), now);
    room.add_entries(
        &member(1),
        vec![(entry_id(1), film("A", "aaaa0000bbbb1111", "/f/a.mkv", 100))],
        now,
    );

    room.play(&entry_id(1), ContentTicks(0), now);
    let Playback::Waiting { until, .. } = room.playback().clone() else {
        panic!("not waiting")
    };

    assert!(
        until.duration_since(now) <= Duration::from_secs(2),
        "a nine-second link held the room for {:?}",
        until.duration_since(now)
    );
}

// ---- the content reference ---------------------------------------------------------------

#[test]
fn an_entry_outlives_the_person_who_brought_it() {
    // Their copy defines content time, but the coordinator holds the duration and the feature
    // track, so the timeline survives them going home. An entry is never orphaned.
    let now = Instant::now();
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![(entry_id(1), film("A", "aaaa0000bbbb1111", "/f/a.mkv", 100))],
        now,
    );
    room.features_arrived(&entry_id(1), now);

    room.leave(&member(1), now + Duration::from_secs(5));

    let entry = &room.playlist()[0];
    assert_eq!(entry.added_by, member(1), "the content reference is fixed");
    assert!(entry.alignable, "the feature track went with them");
    assert_eq!(entry.duration, ContentTicks(100 * SECOND));
}

#[test]
fn whoever_brought_it_holds_it_exactly_without_declaring_anything() {
    let now = Instant::now();
    let mut room = populated(1, now);
    room.add_entries(
        &member(1),
        vec![(entry_id(1), film("A", "aaaa0000bbbb1111", "/f/a.mkv", 100))],
        now,
    );

    assert!(room.playlist()[0].playable_by(&member(1)));
    assert_eq!(
        room.playlist()[0].holders[&member(1)].path,
        "/f/a.mkv",
        "the path the room shows is the one they sent"
    );
}

#[test]
fn an_identical_rip_needs_no_audio_work() {
    let now = Instant::now();
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![(entry_id(1), film("A", "aaaa0000bbbb1111", "/f/a.mkv", 100))],
        now,
    );

    let effects = room.declare(
        &member(2),
        &entry_id(1),
        &SourceDeclaration {
            entry: entry_id(1),
            quick_hash: "AAAA0000BBBB1111".to_string(),
            duration: proto::LocalTicks(100 * SECOND),
            path: "/elsewhere/a.mkv".to_string(),
        },
        now,
    );

    assert_eq!(
        room.playlist()[0].holders[&member(2)].state,
        SourceState::Exact,
        "the hashes match, so there is nothing to correlate"
    );
    assert!(
        !effects
            .iter()
            .any(|e| matches!(e, Effect::Correlate { .. })),
        "it correlated two identical files"
    );
}

#[test]
fn a_different_copy_is_correlated_once_the_features_are_there() {
    let now = Instant::now();
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![(entry_id(1), film("A", "aaaa0000bbbb1111", "/f/a.mkv", 100))],
        now,
    );

    let early = room.declare(
        &member(2),
        &entry_id(1),
        &SourceDeclaration {
            entry: entry_id(1),
            quick_hash: "cccc2222dddd3333".to_string(),
            duration: proto::LocalTicks(100 * SECOND),
            path: "/elsewhere/a.mkv".to_string(),
        },
        now,
    );
    assert!(
        !early.iter().any(|e| matches!(e, Effect::Correlate { .. })),
        "nothing to correlate against yet"
    );

    let later = room.features_arrived(&entry_id(1), now + Duration::from_secs(1));
    assert!(
        later.iter().any(|e| matches!(
            e,
            Effect::Correlate { member, .. } if member == &self::member(2)
        )),
        "the feature track arrived and nobody was aligned against it"
    );
}

#[test]
fn a_shift_set_by_hand_survives_the_file_being_declared_again() {
    let now = Instant::now();
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![(entry_id(1), film("A", "aaaa0000bbbb1111", "/f/a.mkv", 100))],
        now,
    );
    let declaration = SourceDeclaration {
        entry: entry_id(1),
        quick_hash: "cccc2222dddd3333".to_string(),
        duration: proto::LocalTicks(100 * SECOND),
        path: "/elsewhere/a.mkv".to_string(),
    };
    room.declare(&member(2), &entry_id(1), &declaration, now);
    room.set_manual_offset(&member(2), &entry_id(1), ContentTicks(3 * SECOND), now);

    // They reconnect and their agent declares the same file again.
    room.declare(
        &member(2),
        &entry_id(1),
        &declaration,
        now + Duration::from_secs(10),
    );

    assert_eq!(
        room.playlist()[0].holders[&member(2)].manual,
        Some(ContentTicks(3 * SECOND)),
        "the room overruled their own opinion about their own copy"
    );
}

// ---- who may keep the time -----------------------------------------------------------

#[test]
fn the_clock_must_be_somebody_who_can_play_what_is_playing() {
    let now = Instant::now();
    let mut room = populated(2, now);
    // 1 brings it; 2 declares a copy that is nothing like it.
    room.add_entries(
        &member(1),
        vec![(
            entry_id(1),
            film("A", "aaaa0000bbbb1111", "/f/a.mkv", 7_200),
        )],
        now,
    );
    room.declare(
        &member(2),
        &entry_id(1),
        &SourceDeclaration {
            entry: entry_id(1),
            quick_hash: "cccc2222dddd3333".to_string(),
            duration: proto::LocalTicks(90 * SECOND),
            path: "/elsewhere/other.mkv".to_string(),
        },
        now,
    );
    assert!(!room.playlist()[0].playable_by(&member(2)));

    room.play(&entry_id(1), ContentTicks(0), now);
    room.tick(now + Duration::from_secs(3));

    assert_eq!(
        room.leader(),
        Some(&member(1)),
        "somebody watching a different film was made the clock for this one"
    );
}

#[test]
fn somebody_without_an_agent_is_present_but_cannot_lead() {
    let now = Instant::now();
    let mut room = new_room(now);
    room.hello(
        None,
        member(1),
        "p1".into(),
        AttachmentKind::Room,
        AttachmentId(1),
        now,
    );

    room.tick(now + Duration::from_millis(10));

    assert_eq!(
        room.leader(),
        None,
        "a browser with no mpv behind it was asked to keep the time"
    );
    assert_eq!(room.roster().len(), 1, "but they are in the room");
}

#[test]
fn a_heartbeat_from_an_old_epoch_is_refused() {
    let now = Instant::now();
    let mut room = populated(2, now);

    let at = room.wire(now);
    let effects = room.heartbeat(
        &member(1),
        Epoch(99),
        &Reading {
            entry: entry_id(1),
            position: ContentTicks(0),
            at,
            is_playing: true,
        },
        now,
    );

    assert!(
        effects.iter().any(|e| matches!(
            e,
            Effect::ToMember(_, frame) if matches!(
                frame.as_ref(),
                ServerFrame::Rejected { reason: Rejection::StaleEpoch }
            )
        )),
        "a command from a deposed leader would have been obeyed"
    );
}

// ---- the playlist ---------------------------------------------------------------------

#[test]
fn removing_what_is_playing_stops_it() {
    let now = Instant::now();
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![(entry_id(1), film("A", "aaaa0000bbbb1111", "/f/a.mkv", 100))],
        now,
    );
    room.play(&entry_id(1), ContentTicks(0), now);

    let effects = room.remove_entry(&entry_id(1), now + Duration::from_secs(1));

    assert_eq!(room.playback(), &Playback::Idle);
    assert!(
        acts(&effects)
            .iter()
            .any(|c| matches!(c, proto::frames::Command::Stop))
    );
    assert!(room.playlist().is_empty());
}

#[test]
fn anybody_may_reorder_the_playlist_because_nobody_is_in_charge() {
    let now = Instant::now();
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![
            (entry_id(1), film("A", "aaaa0000bbbb1111", "/f/a.mkv", 100)),
            (entry_id(2), film("B", "cccc2222dddd3333", "/f/b.mkv", 100)),
        ],
        now,
    );

    // Member 2 moves member 1's entry. There is no permission to check.
    room.move_entry(&entry_id(1), 1);

    let order: Vec<_> = room.playlist().iter().map(|e| e.id.clone()).collect();
    assert_eq!(order, vec![entry_id(2), entry_id(1)]);
}

#[test]
fn moving_past_the_end_lands_at_the_end_rather_than_panicking() {
    let now = Instant::now();
    let mut room = populated(1, now);
    room.add_entries(
        &member(1),
        vec![
            (entry_id(1), film("A", "aaaa0000bbbb1111", "/f/a.mkv", 100)),
            (entry_id(2), film("B", "cccc2222dddd3333", "/f/b.mkv", 100)),
        ],
        now,
    );

    room.move_entry(&entry_id(1), 99);

    let order: Vec<_> = room.playlist().iter().map(|e| e.id.clone()).collect();
    assert_eq!(order, vec![entry_id(2), entry_id(1)]);
}

// ---- the room's own life ----------------------------------------------------------------

#[test]
fn a_room_everybody_left_asks_to_be_forgotten_at_once() {
    let now = Instant::now();
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![(entry_id(1), film("A", "aaaa0000bbbb1111", "/f/a.mkv", 100))],
        now,
    );

    room.leave(&member(1), now);
    room.leave(&member(2), now);

    assert!(room.tick(now).contains(&Effect::Wipe));
}

#[test]
fn a_room_everybody_dropped_out_of_keeps_the_playlist_for_a_while() {
    let now = Instant::now();
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![(entry_id(1), film("A", "aaaa0000bbbb1111", "/f/a.mkv", 100))],
        now,
    );

    for at in [10u64, 11, 20, 21] {
        room.detach(AttachmentId(at), now);
    }

    assert!(
        !room
            .tick(now + Duration::from_secs(600))
            .contains(&Effect::Wipe)
    );
    assert_eq!(
        room.playlist().len(),
        1,
        "the evening's playlist went early"
    );
    assert!(room.tick(now + SETTLE).contains(&Effect::Wipe));
}

#[test]
fn dropping_out_and_coming_back_keeps_everything() {
    let now = Instant::now();
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![(entry_id(1), film("A", "aaaa0000bbbb1111", "/f/a.mkv", 100))],
        now,
    );
    room.detach(AttachmentId(10), now);
    room.detach(AttachmentId(11), now);

    let back = now + Duration::from_secs(300);
    let (who, arrival, _) = room.hello(
        Some(member(1)),
        member(99),
        "whoever".into(),
        AttachmentKind::Room,
        AttachmentId(500),
        back,
    );

    assert_eq!(who, member(1), "they came back as somebody else");
    assert_eq!(arrival, Arrival::Returned);
    assert_eq!(room.roster().len(), 2, "a ghost was left behind");
    assert!(
        room.playlist()[0].playable_by(&member(1)),
        "their copy was forgotten"
    );
}

// ---- the snapshot -------------------------------------------------------------------

#[test]
fn the_snapshot_is_the_same_for_everybody_and_carries_the_paths() {
    let now = Instant::now();
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![(entry_id(1), film("A", "aaaa0000bbbb1111", "/f/a.mkv", 100))],
        now,
    );
    room.declare(
        &member(2),
        &entry_id(1),
        &SourceDeclaration {
            entry: entry_id(1),
            quick_hash: "aaaa0000bbbb1111".to_string(),
            duration: proto::LocalTicks(100 * SECOND),
            path: "/mnt/disk/A (1080p).mkv".to_string(),
        },
        now,
    );

    let snapshot = room.snapshot(now);
    let holders = &snapshot.details[0].holders;

    assert_eq!(holders.len(), 2);
    let paths: Vec<_> = holders.iter().map(|h| h.path.as_str()).collect();
    assert!(
        paths.contains(&"/mnt/disk/A (1080p).mkv"),
        "the room cannot show which copy each member matched: {paths:?}"
    );
    // Nothing in it is rendered per recipient: there is no colour, only who holds what.
    assert_eq!(
        snapshot,
        room.snapshot(now),
        "the snapshot is not a function of the reader"
    );
}

#[test]
fn the_chat_does_not_grow_for_ever() {
    let now = Instant::now();
    let mut room = populated(1, now);

    for i in 0..CHAT_HISTORY + 50 {
        room.say(&member(1), format!("line {i}"), now);
    }

    assert_eq!(room.snapshot(now).chat.len(), CHAT_HISTORY);
    assert_eq!(
        room.snapshot(now).chat.last().unwrap().text,
        format!("line {}", CHAT_HISTORY + 49),
        "it dropped the newest instead of the oldest"
    );
}

#[test]
fn the_room_narrates_arrivals_and_departures_as_keys_not_sentences() {
    let now = Instant::now();
    let mut room = populated(1, now);
    room.leave(&member(1), now);

    let said: Vec<_> = room
        .snapshot(now)
        .chat
        .iter()
        .filter(|l| l.from.is_none())
        .map(|l| l.text.clone())
        .collect();

    assert!(said.contains(&"room.memberJoined".to_string()));
    assert!(said.contains(&"room.memberLeft".to_string()));
    assert!(
        said.iter().all(|t| t.starts_with("room.")),
        "the room wrote a sentence that cannot be translated: {said:?}"
    );
}

#[test]
fn a_stranger_cannot_add_to_a_playlist_they_are_not_in() {
    let now = Instant::now();
    let mut room = populated(1, now);

    let effects = room.add_entries(
        &member(42),
        vec![(entry_id(1), film("A", "aaaa0000bbbb1111", "/f/a.mkv", 100))],
        now,
    );

    assert_eq!(effects.len(), 0, "a stranger's entries change nothing");
    assert_eq!(room.playlist().len(), 0);
}

// ---- the file dialog, and the room's own voice ----------------------------------------

#[test]
fn the_dialog_request_reaches_the_agent_and_nothing_else() {
    let now = Instant::now();
    let mut room = populated(2, now);

    let effects = room.pick_files(&member(1));

    assert_eq!(
        effects,
        vec![Effect::ToAgent(member(1), Box::new(ServerFrame::Pick))],
        "the browser has no business opening a file dialog"
    );
}

#[test]
fn asking_for_a_dialog_with_no_agent_attached_asks_nobody() {
    let now = Instant::now();
    let mut room = new_room(now);
    room.hello(
        None,
        member(1),
        "p1".into(),
        AttachmentKind::Room,
        AttachmentId(1),
        now,
    );

    assert_eq!(room.pick_files(&member(1)).len(), 0);
    assert_eq!(room.pick_files(&member(9)).len(), 0, "nor for a stranger");
}

#[test]
fn the_room_names_who_it_is_talking_about_without_speaking_as_them() {
    let now = Instant::now();
    let mut room = populated(1, now);
    room.leave(&member(1), now);

    let narration: Vec<_> = room
        .snapshot(now)
        .chat
        .into_iter()
        .filter(|l| l.from.is_none())
        .collect();

    assert!(!narration.is_empty(), "the room narrated nothing at all");
    for line in &narration {
        assert_eq!(
            line.about,
            Some(member(1)),
            "the room narrated about nobody: {line:?}"
        );
        assert_eq!(line.from, None, "the room spoke as a member");
    }
}

#[test]
fn a_member_cannot_put_words_in_the_rooms_mouth() {
    // The attack: type a catalogue key and have clients render it as narration. The defence is
    // that a client looks `text` up only when `from` is None, and a member's line always has
    // one — so this test pins the only thing the room can promise.
    let now = Instant::now();
    let mut room = populated(1, now);

    room.say(&member(1), "room.memberLeft".to_string(), now);

    let forged = room
        .snapshot(now)
        .chat
        .into_iter()
        .find(|l| l.text == "room.memberLeft")
        .expect("the line was said");

    assert_eq!(
        forged.from,
        Some(member(1)),
        "a member's line lost its author"
    );
    assert_eq!(forged.about, None, "a member's line gained a subject");
}

// ---- the leader's clock is the room's clock -------------------------------------------

/// A room playing one entry, with `member(1)` leading, advanced past the start delay.
fn watching(now: Instant) -> (Room, Instant) {
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![(
            entry_id(1),
            film("A", "aaaa0000bbbb1111", "/f/a.mkv", 7_200),
        )],
        now,
    );
    room.play(&entry_id(1), ContentTicks(0), now);
    let Playback::Waiting { until, .. } = room.playback().clone() else {
        panic!("not waiting")
    };
    room.tick(until);
    assert!(matches!(room.playback(), Playback::Playing { .. }));
    assert_eq!(
        room.leader(),
        Some(&member(1)),
        "the test needs a known leader"
    );
    (room, until)
}

/// A heartbeat that was read at the moment it arrived: no link between them at all.
fn beat(room: &mut Room, who: &MemberId, position: ContentTicks, now: Instant) -> Vec<Effect> {
    let at = room.wire(now);
    beat_read_at(room, who, position, at, now)
}

/// A heartbeat that was read at `at` and arrived at `now`, which is every real one.
fn beat_read_at(
    room: &mut Room,
    who: &MemberId,
    position: ContentTicks,
    at: WireTime,
    now: Instant,
) -> Vec<Effect> {
    let epoch = room.snapshot(now).leader.expect("a leader").epoch;
    let reading = Reading {
        entry: entry_id(1),
        position,
        at,
        is_playing: true,
    };
    room.heartbeat(who, epoch, &reading, now)
}

#[test]
fn a_leader_a_little_out_does_not_move_the_room() {
    let (mut room, started) = watching(Instant::now());
    let at = started + Duration::from_secs(60);
    let derived = room.playback().position(at).expect("playing");

    let effects = beat(
        &mut room,
        &member(1),
        ContentTicks(derived.0 + 100 * 10_000),
        at,
    );

    assert!(
        !effects.iter().any(|e| matches!(e, Effect::Broadcast(f)
            if matches!(f.as_ref(), ServerFrame::Act(proto::frames::Command::Sync { .. })))),
        "a tenth of a second made the room chase its own jitter"
    );
    assert_eq!(room.playback().position(at), Some(derived));
}

#[test]
fn a_leader_genuinely_adrift_becomes_the_clock() {
    let (mut room, started) = watching(Instant::now());
    let at = started + Duration::from_secs(60);
    let measured = ContentTicks(90 * SECOND);

    let effects = beat(&mut room, &member(1), measured, at);

    let synced = effects.iter().find_map(|e| match e {
        Effect::Broadcast(f) => match f.as_ref() {
            ServerFrame::Act(proto::frames::Command::Sync {
                position, entry, ..
            }) => Some((*position, entry.clone())),
            _ => None,
        },
        _ => None,
    });
    assert_eq!(
        synced,
        Some((measured, entry_id(1))),
        "the room kept extrapolating instead of believing the measurement"
    );
    assert_eq!(room.playback().position(at), Some(measured));
    // And it carries on from there rather than jumping back.
    assert_eq!(
        room.playback().position(at + Duration::from_secs(10)),
        Some(ContentTicks(100 * SECOND))
    );
}

// ---- how much drift somebody will put up with -------------------------------------------

fn tolerance_of(room: &Room, who: &MemberId, now: Instant) -> f64 {
    room.snapshot(now)
        .members
        .into_iter()
        .find(|m| &m.id == who)
        .expect("a member")
        .tolerance_ms
}

#[test]
fn asking_for_more_room_than_the_line_needs_is_given() {
    let now = Instant::now();
    let mut room = populated(2, now);
    let measured = tolerance_of(&room, &member(1), now);
    assert!(
        measured < 1_200.0,
        "the test needs a line better than it asks for"
    );

    room.set_tolerance(&member(1), Some(1_200), now);

    assert_eq!(tolerance_of(&room, &member(1), now), 1_200.0);
    assert_eq!(
        tolerance_of(&room, &member(2), now),
        measured,
        "one member's comfort moved somebody else's"
    );
    assert_eq!(
        room.snapshot(now)
            .members
            .into_iter()
            .find(|m| m.id == member(1))
            .expect("a member")
            .manual_tolerance_ms,
        Some(1_200),
        "the room did not say that this one was asked for"
    );
}

#[test]
fn asking_to_be_held_closer_than_the_line_allows_changes_nothing() {
    let now = Instant::now();
    let mut room = populated(1, now);
    // A line with a tenth of a second of jitter on it: the room allows a third of a second.
    room.report(
        &member(1),
        Metrics {
            rtt_ms: 200.0,
            jitter_ms: 100.0,
            buffering_events: 0,
            on_battery: false,
            drift_ms: 0.0,
        },
        now,
    );
    let measured = tolerance_of(&room, &member(1), now);
    assert!(measured > 300.0, "measured was {measured}");

    room.set_tolerance(&member(1), Some(50), now);

    assert_eq!(
        tolerance_of(&room, &member(1), now),
        measured,
        "a wish to be corrected by less than the measurement error was granted"
    );
}

#[test]
fn nobody_can_ask_for_more_than_the_bound() {
    let now = Instant::now();
    let mut room = populated(1, now);

    room.set_tolerance(&member(1), Some(i64::MAX), now);

    assert_eq!(
        tolerance_of(&room, &member(1), now),
        MAX_MANUAL_TOLERANCE_MS as f64
    );
}

#[test]
fn handing_it_back_to_the_measurement_is_one_frame() {
    let now = Instant::now();
    let mut room = populated(1, now);
    let measured = tolerance_of(&room, &member(1), now);
    room.set_tolerance(&member(1), Some(4_000), now);
    assert_eq!(tolerance_of(&room, &member(1), now), 4_000.0);

    room.set_tolerance(&member(1), None, now);

    assert_eq!(tolerance_of(&room, &member(1), now), measured);
    assert!(
        room.snapshot(now)
            .members
            .into_iter()
            .all(|m| m.manual_tolerance_ms.is_none())
    );
}

#[test]
fn a_wish_from_somebody_who_is_not_in_the_room_is_not_kept() {
    let now = Instant::now();
    let mut room = populated(1, now);

    let effects = room.set_tolerance(&member(9), Some(3_000), now);

    assert_eq!(
        effects.len(),
        0,
        "a stranger's wish was broadcast to the room"
    );
    assert!(
        room.snapshot(now)
            .members
            .into_iter()
            .all(|m| m.manual_tolerance_ms.is_none())
    );
}

#[test]
fn a_leader_on_a_slow_link_does_not_move_the_room() {
    let (mut room, started) = watching(Instant::now());
    // The reading was taken a second ago and the frame has only just arrived: a phone's
    // hotspot on a bad afternoon. The leader is in perfect step at the moment it measured.
    let read_at = started + Duration::from_secs(60);
    let arrived = read_at + Duration::from_millis(1_000);
    let measured = room.playback().position(read_at).expect("playing");
    let derived_on_arrival = room.playback().position(arrived).expect("playing");
    let taken = room.wire(read_at);

    let effects = beat_read_at(&mut room, &member(1), measured, taken, arrived);

    assert!(
        !effects.iter().any(|e| matches!(e, Effect::Broadcast(f)
            if matches!(f.as_ref(), ServerFrame::Act(proto::frames::Command::Sync { .. })))),
        "a second of link was read as a second of drift, and the whole room was told to chase it"
    );
    assert_eq!(
        room.playback().position(arrived),
        Some(derived_on_arrival),
        "the room stepped its clock back by however long the frame was in flight"
    );
}

#[test]
fn a_re_anchor_carries_the_measurement_forward_to_now() {
    let (mut room, started) = watching(Instant::now());
    let read_at = started + Duration::from_secs(60);
    let arrived = read_at + Duration::from_millis(400);
    // Genuinely adrift: thirty seconds ahead of where the room had it, measured at `read_at`.
    let measured = ContentTicks(90 * SECOND);
    let taken = room.wire(read_at);

    let effects = beat_read_at(&mut room, &member(1), measured, taken, arrived);

    let synced = effects.iter().find_map(|e| match e {
        Effect::Broadcast(f) => match f.as_ref() {
            ServerFrame::Act(proto::frames::Command::Sync { position, .. }) => Some(*position),
            _ => None,
        },
        _ => None,
    });
    let carried = ContentTicks(measured.0 + 400 * TICKS_PER_MS);
    assert_eq!(
        synced,
        Some(carried),
        "the room anchored on where the leader was when the frame left, not where it is"
    );
    assert_eq!(room.playback().position(arrived), Some(carried));
}

#[test]
fn a_heartbeat_that_cannot_say_when_it_was_read_anchors_nothing() {
    for claimed in [
        Duration::from_secs(30), // far too stale to place
        Duration::from_secs(0),  // the control: read on arrival
    ] {
        let (mut room, started) = watching(Instant::now());
        let arrived = started + Duration::from_secs(60);
        let read_at = room.wire(arrived).0 - ms(claimed);
        let derived = room.playback().position(arrived).expect("playing");

        beat_read_at(
            &mut room,
            &member(1),
            ContentTicks(90 * SECOND),
            WireTime(read_at),
            arrived,
        );

        let moved = room.playback().position(arrived) != Some(derived);
        assert_eq!(
            moved,
            claimed == Duration::from_secs(0),
            "a reading claiming to be {claimed:?} old"
        );
    }
}

#[test]
fn a_heartbeat_read_in_the_future_anchors_nothing() {
    let (mut room, started) = watching(Instant::now());
    let arrived = started + Duration::from_secs(60);
    let derived = room.playback().position(arrived).expect("playing");
    // A member whose estimate of this clock is five seconds fast.
    let read_at = WireTime(room.wire(arrived).0 + 5_000);

    beat_read_at(
        &mut room,
        &member(1),
        ContentTicks(90 * SECOND),
        read_at,
        arrived,
    );

    assert_eq!(
        room.playback().position(arrived),
        Some(derived),
        "a position measured in the future was allowed to move the room"
    );
}

#[test]
fn a_follower_adrift_is_its_own_problem() {
    let (mut room, started) = watching(Instant::now());
    let at = started + Duration::from_secs(60);
    let derived = room.playback().position(at).expect("playing");

    beat(&mut room, &member(2), ContentTicks(90 * SECOND), at);

    assert_eq!(
        room.playback().position(at),
        Some(derived),
        "a follower dragged the whole room onto its own clock"
    );
}

#[test]
fn a_heartbeat_about_another_entry_moves_nothing() {
    let (mut room, started) = watching(Instant::now());
    let at = started + Duration::from_secs(60);
    let derived = room.playback().position(at).expect("playing");
    let epoch = room.snapshot(at).leader.expect("a leader").epoch;

    let read_at = room.wire(at);
    room.heartbeat(
        &member(1),
        epoch,
        &Reading {
            entry: entry_id(9),
            position: ContentTicks(90 * SECOND),
            at: read_at,
            is_playing: true,
        },
        at,
    );

    assert_eq!(
        room.playback().position(at),
        Some(derived),
        "a player that had not caught up dragged the room onto a film it had left"
    );
}

#[test]
fn nothing_is_re_anchored_while_the_room_is_paused() {
    let (mut room, started) = watching(Instant::now());
    let at = started + Duration::from_secs(60);
    room.pause(at);
    let held = room.playback().position(at).expect("paused");

    beat(&mut room, &member(1), ContentTicks(90 * SECOND), at);

    assert_eq!(room.playback().position(at), Some(held));
    assert!(matches!(room.playback(), Playback::Paused { .. }));
}

// ---- names, and saying so out loud ----------------------------------------------------

fn renamed_to(effects: &[Effect]) -> Option<String> {
    effects.iter().find_map(|e| match e {
        Effect::Broadcast(f) => match f.as_ref() {
            ServerFrame::MemberChanged { member } => Some(member.name.clone()),
            _ => None,
        },
        _ => None,
    })
}

#[test]
fn somebody_who_arrived_without_a_name_can_still_get_one() {
    // The bug this closes: a client whose cookie is not honoured joins with no name, is given
    // a placeholder, asks the person who they are, and sends SetName — which used to go
    // nowhere, so they were called the placeholder for the rest of the evening.
    let now = Instant::now();
    let mut room = new_room(now);
    room.hello(
        None,
        member(1),
        "Guest".into(),
        AttachmentKind::Room,
        AttachmentId(1),
        now,
    );

    let effects = room.set_name(&member(1), "Marco", now);

    assert_eq!(renamed_to(&effects).as_deref(), Some("Marco"));
    assert_eq!(room.roster().get(&member(1)).unwrap().name(), "Marco");
}

#[test]
fn a_name_is_trimmed_and_an_empty_one_is_refused() {
    let now = Instant::now();
    let mut room = populated(1, now);

    assert_eq!(
        renamed_to(&room.set_name(&member(1), "   Marco  ", now)).as_deref(),
        Some("Marco")
    );
    assert!(
        room.set_name(&member(1), "   ", now).is_empty(),
        "a room cannot draw a blank"
    );
    assert_eq!(room.roster().get(&member(1)).unwrap().name(), "Marco");
}

#[test]
fn a_name_cannot_be_made_long_enough_to_wreck_everybody_elses_room() {
    let now = Instant::now();
    let mut room = populated(1, now);

    room.set_name(&member(1), &"a".repeat(10_000), now);

    assert_eq!(
        room.roster()
            .get(&member(1))
            .unwrap()
            .name()
            .chars()
            .count(),
        MAX_NAME
    );
}

#[test]
fn renaming_to_the_same_thing_says_nothing() {
    let now = Instant::now();
    let mut room = populated(1, now);
    room.set_name(&member(1), "Marco", now);

    assert!(
        room.set_name(&member(1), "Marco", now).is_empty(),
        "it told the room twice"
    );
}

#[test]
fn a_stranger_has_no_name_to_change() {
    let now = Instant::now();
    let mut room = populated(1, now);
    assert_eq!(room.set_name(&member(42), "Marco", now).len(), 0);
}

#[test]
fn a_replaced_socket_is_told_so_and_the_new_one_is_not() {
    // Superseded is about a connection, not a person. Addressed to the member it would reach
    // the socket doing the replacing, which a client treats as final — so reconnecting would
    // close the room it just reopened.
    let now = Instant::now();
    let mut room = populated(1, now);

    let (_, _, effects) = room.hello(
        Some(member(1)),
        member(9),
        "Marco".into(),
        AttachmentKind::Room,
        AttachmentId(500),
        now,
    );

    let superseded: Vec<_> = effects
        .iter()
        .filter(|e| {
            matches!(e, Effect::ToAttachment(_, f)
                if matches!(f.as_ref(), ServerFrame::Rejected { reason: Rejection::Superseded }))
        })
        .collect();
    assert_eq!(superseded.len(), 1);
    assert!(
        matches!(superseded[0], Effect::ToAttachment(at, _) if *at == AttachmentId(10)),
        "it was sent somewhere other than the socket it is about: {superseded:?}"
    );
    assert!(
        !effects.iter().any(|e| matches!(e, Effect::ToMember(_, f)
            if matches!(f.as_ref(), ServerFrame::Rejected { .. }))),
        "the new socket was told it had been replaced"
    );
}

#[test]
fn arriving_and_dropping_out_are_announced_without_waiting_for_a_snapshot() {
    let now = Instant::now();
    let mut room = new_room(now);

    let (_, _, arrival) = room.hello(
        None,
        member(1),
        "Marco".into(),
        AttachmentKind::Room,
        AttachmentId(1),
        now,
    );
    assert!(
        renamed_to(&arrival).is_some(),
        "nobody was told anybody had arrived"
    );

    let gone = room.detach(AttachmentId(1), now);
    assert!(
        renamed_to(&gone).is_some(),
        "nobody was told anybody had dropped out"
    );
}

#[test]
fn a_room_has_no_name_until_somebody_gives_it_one() {
    let now = Instant::now();
    let mut room = populated(1, now);
    assert_eq!(
        room.snapshot(now).name,
        None,
        "it invented a name nobody asked for"
    );

    room.set_room_name("Noche de Code Geass", now);
    assert_eq!(
        room.snapshot(now).name.as_deref(),
        Some("Noche de Code Geass")
    );

    // Anybody may take it away again, because there is nobody who may not.
    room.set_room_name("   ", now);
    assert_eq!(
        room.snapshot(now).name,
        None,
        "an empty name was kept as a blank"
    );
}

#[test]
fn naming_the_room_the_same_thing_twice_says_nothing() {
    let now = Instant::now();
    let mut room = populated(1, now);
    room.set_room_name("Cine", now);
    assert_eq!(room.set_room_name("Cine", now).len(), 0);
}

// ---- a member hears its own standing ------------------------------------------------

/// Pulls out what one member was told about one entry's holding.
fn statuses(effects: &[Effect], who: &MemberId) -> Vec<Holder> {
    effects
        .iter()
        .filter_map(|e| match e {
            Effect::ToMember(to, frame) if to == who => match frame.as_ref() {
                ServerFrame::SourceStatus { holder, .. } => Some(holder.clone()),
                _ => None,
            },
            _ => None,
        })
        .collect()
}

#[test]
fn the_person_whose_copy_it_is_is_told_so_and_not_only_the_room() {
    // `EntryChanged` tells everybody about everybody, which is what the playlist is drawn from.
    // It is not an answer to "what about mine": a client would have to diff it against the one
    // before to find its own line in it. `SourceStatus` is the frame for that, and until this
    // the coordinator never sent one — the wire had it and nothing produced it.
    let now = Instant::now();
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![(
            entry_id(1),
            film("La ciudad", "aaaa0000bbbb1111", "/f/a.mkv", 7_200),
        )],
        now,
    );

    let effects = room.declare(
        &member(2),
        &entry_id(1),
        &SourceDeclaration {
            entry: entry_id(1),
            quick_hash: "ffff9999eeee8888".to_string(),
            duration: proto::LocalTicks(7_200 * SECOND),
            path: "/mine/a.mkv".to_string(),
        },
        now,
    );

    let mine = statuses(&effects, &member(2));
    assert_eq!(mine.len(), 1, "told once, about this one entry");
    assert_eq!(mine[0].holding, Holding::NeedsAlignment);
    assert_eq!(mine[0].path, "/mine/a.mkv", "and about this copy of it");
    assert!(
        statuses(&effects, &member(1)).is_empty(),
        "nobody else's standing changed, so nobody else is told about theirs"
    );
}

#[test]
fn a_copy_the_room_refuses_is_told_to_the_one_person_who_can_act_on_it() {
    let now = Instant::now();
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![(
            entry_id(1),
            film("La ciudad", "aaaa0000bbbb1111", "/f/a.mkv", 7_200),
        )],
        now,
    );

    // Ten minutes against two hours: whatever this is, it is not the same film.
    let effects = room.declare(
        &member(2),
        &entry_id(1),
        &SourceDeclaration {
            entry: entry_id(1),
            quick_hash: "ffff9999eeee8888".to_string(),
            duration: proto::LocalTicks(600 * SECOND),
            path: "/mine/something-else.mkv".to_string(),
        },
        now,
    );

    assert_eq!(
        statuses(&effects, &member(2)).first().map(|h| h.holding),
        Some(Holding::DurationMismatch),
        "the verdict reaches the person who picked the file, as a verdict"
    );
}

#[test]
fn the_room_measuring_your_copy_is_something_you_are_told_about() {
    // The one standing worth hearing at once: the room has begun measuring and has nothing to
    // measure with until this member sends a sample. Nothing on the wire lets the room ask, so
    // an agent that is never told waits out the minute and then the attempt is counted against
    // it — three of those and a good copy is thrown away.
    let now = Instant::now();
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![(
            entry_id(1),
            film("La ciudad", "aaaa0000bbbb1111", "/f/a.mkv", 7_200),
        )],
        now,
    );
    room.declare(
        &member(2),
        &entry_id(1),
        &SourceDeclaration {
            entry: entry_id(1),
            quick_hash: "ffff9999eeee8888".to_string(),
            duration: proto::LocalTicks(7_200 * SECOND),
            path: "/mine/a.mkv".to_string(),
        },
        now,
    );

    // The track arrives, which is what makes the entry alignable and starts the measuring.
    let effects = room.features_arrived(&entry_id(1), now);

    assert_eq!(
        statuses(&effects, &member(2)).first().map(|h| h.holding),
        Some(Holding::Aligning),
        "the member whose copy is being measured is told that it is"
    );
}

#[test]
fn giving_up_on_a_copy_is_said_to_its_owner_too() {
    let now = Instant::now();
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![(
            entry_id(1),
            film("La ciudad", "aaaa0000bbbb1111", "/f/a.mkv", 7_200),
        )],
        now,
    );
    room.declare(
        &member(2),
        &entry_id(1),
        &SourceDeclaration {
            entry: entry_id(1),
            quick_hash: "ffff9999eeee8888".to_string(),
            duration: proto::LocalTicks(7_200 * SECOND),
            path: "/mine/a.mkv".to_string(),
        },
        now,
    );
    room.features_arrived(&entry_id(1), now);

    // Three measurements that found nothing. The first two come back to needing one and are
    // begun again; the third gives up for good.
    let mut last = room.alignment_finished(&member(2), &entry_id(1), None, now);
    for attempt in 2..=3 {
        let at = now + Duration::from_secs(attempt);
        room.start_pending_alignments(at);
        last = room.alignment_finished(&member(2), &entry_id(1), None, at);
    }

    assert_eq!(
        statuses(&last, &member(2)).last().map(|h| h.holding),
        Some(Holding::AlignmentFailed),
        "the person is told the room has stopped trying, not left to notice"
    );
}

// ---- the end of a film ---------------------------------------------------------------

#[test]
fn a_film_that_runs_out_is_not_stopped_by_the_room() {
    // The room does not decide that a film is over. Nothing here plays the next one, so that
    // judgement was only ever worth what it cost the election -- see
    // `the_leader_is_not_blamed_for_a_film_ending`, which is now kept another way -- and it was
    // bought with a rule that made the room hostage to the position: one seek past the end and
    // the room announced an ending in the first minute of the film, over and over.
    let now = Instant::now();
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![(
            entry_id(1),
            film("Corta", "aaaa0000bbbb1111", "/f/a.mkv", 60),
        )],
        now,
    );
    room.play(&entry_id(1), ContentTicks(0), now);

    for late in [59_u64, 61, 62, 300] {
        let effects = room.tick(now + Duration::from_secs(late));
        assert!(
            !acts(&effects)
                .iter()
                .any(|c| matches!(c, proto::frames::Command::Stop)),
            "the room stopped the film itself, {late}s in"
        );
        assert!(
            !effects.iter().any(|e| matches!(
                e,
                Effect::Broadcast(frame)
                    if matches!(frame.as_ref(), ServerFrame::Said { line } if line.from.is_none())
            )),
            "the room announced an ending, {late}s in"
        );
    }

    // Still playing, and the position runs on past the end, which is what a position derived
    // from a start point does. Somebody presses the next one when they are ready.
    assert!(matches!(room.playback(), Playback::Playing { .. }));
    let position = room
        .playback()
        .position(now + Duration::from_secs(300))
        .expect("a playing room has a position");
    assert!(
        position > ContentTicks(60 * 1000 * TICKS_PER_MS),
        "the position stopped at the end of the film: {position:?}"
    );
}

#[test]
fn the_leader_is_not_blamed_for_a_film_ending() {
    // The bug this exists for: at the end, the leader reports it is not playing, the election
    // calls that `Stalled` three seconds later, and its replacement is at the end of its own
    // copy too -- so the room changes leader every three seconds until it runs out of members.
    //
    // The room used to buy this by stopping itself at the end. It does not any more: it keeps
    // playing, past the end, and simply does not hold anybody to a clock once the position has
    // run past the duration. A player that has finished is not a player that broke.
    let now = Instant::now();
    let mut room = populated(3, now);
    room.add_entries(
        &member(1),
        vec![(
            entry_id(1),
            film("Corta", "aaaa0000bbbb1111", "/f/a.mkv", 60),
        )],
        now,
    );
    room.play(&entry_id(1), ContentTicks(0), now);

    let changes = |effects: &[Effect]| -> usize {
        effects
            .iter()
            .filter(|e| {
                matches!(
                    e,
                    Effect::Broadcast(frame) if matches!(frame.as_ref(), ServerFrame::LeaderChanged { .. })
                )
            })
            .count()
    };
    // Everybody answering every second, as an agent does. `HEARTBEAT_TIMEOUT` is 2.5 s, so a
    // test that skips from the start to the end is testing silence and not the end of a film.
    let beat = |room: &mut Room, at_now: Instant, playing: bool| -> usize {
        let at = room.wire(at_now);
        let epoch = room.snapshot(at_now).leader.expect("a leader").epoch;
        let mut replacements = 0;
        for who in 1..=3 {
            let effects = room.heartbeat(
                &member(who),
                epoch,
                &Reading {
                    entry: entry_id(1),
                    position: ContentTicks(60 * 1000 * TICKS_PER_MS),
                    at,
                    is_playing: playing,
                },
                at_now,
            );
            replacements += changes(&effects);
        }
        replacements + changes(&room.tick(at_now))
    };

    // The film itself, watched through to the last frame.
    for second in 1..=59_u64 {
        let at_now = now + Duration::from_secs(second);
        assert_eq!(
            beat(&mut room, at_now, true),
            0,
            "leader changed at {second}s"
        );
    }

    // Past the end the room keeps playing -- it does not stop itself -- and everybody reports
    // what a player at the last frame reports: still here, still answering, no longer playing.
    assert!(matches!(room.playback(), Playback::Playing { .. }));
    assert!(matches!(
        room.playing_for_the_election(now + Duration::from_secs(61)),
        Playing::PastTheEnd(_)
    ));
    for second in 61..=120_u64 {
        let at_now = now + Duration::from_secs(second);
        assert_eq!(
            beat(&mut room, at_now, false),
            0,
            "the leader was replaced for having finished, {second}s in"
        );
    }

    // What has *not* been given up: silence. An agent that stops answering is gone, and the
    // end of a film is no excuse for not noticing.
    let quiet = now + Duration::from_secs(300);
    assert_eq!(
        changes(&room.tick(quiet)),
        1,
        "a leader that stopped answering altogether was left in place past the end"
    );
}

#[test]
fn an_entry_whose_length_is_not_known_is_left_alone() {
    // A duration of zero means nobody has measured it yet. Treating that as "already over"
    // would hand the election a room that is playing and a leader nobody may be held to, from
    // the first second, for every entry whose length has not been read off a file yet.
    let now = Instant::now();
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![(
            entry_id(1),
            film("Sin medir", "aaaa0000bbbb1111", "/f/a.mkv", 0),
        )],
        now,
    );
    room.play(&entry_id(1), ContentTicks(0), now);

    room.tick(now + Duration::from_secs(5));
    assert!(matches!(room.playback(), Playback::Playing { .. }));
    assert!(
        matches!(
            room.playing_for_the_election(now + Duration::from_secs(5)),
            Playing::Since(_)
        ),
        "an entry with no measured duration was treated as already finished"
    );
}

// ---- pointing at your own copy of an entry ------------------------------------------

#[test]
fn pointing_at_an_entry_asks_your_own_agent_and_nobody_elses() {
    // The gap this closes: "Add videos" folds a file into an existing entry only when the
    // quick hash matches, and a *different rip* never matches -- so the one thing this whole
    // program is for could not be said from the room at all. It was `give <n> <path>` at the
    // agent's terminal or nothing.
    let now = Instant::now();
    let mut room = populated(2, now);
    room.add_entries(
        &member(1),
        vec![(
            entry_id(1),
            film("La ciudad", "aaaa0000bbbb1111", "/f/a.mkv", 7_200),
        )],
        now,
    );

    let effects = room.pick_for(&member(2), &entry_id(1));
    assert_eq!(effects.len(), 1, "exactly one agent is asked");
    match &effects[0] {
        Effect::ToAgent(who, frame) => {
            assert_eq!(who, &member(2), "asked somebody else's agent");
            assert!(matches!(
                frame.as_ref(),
                ServerFrame::PickFor { entry } if entry == &entry_id(1)
            ));
        }
        other => panic!("a file dialog is for one agent, not {other:?}"),
    }
}

#[test]
fn pointing_at_an_entry_that_is_gone_asks_nobody() {
    // A page that has not caught up must not send an agent hunting for a film somebody
    // removed while they were reading.
    let now = Instant::now();
    let mut room = populated(2, now);
    assert!(
        room.pick_for(&member(2), &entry_id(1)).is_empty(),
        "an entry that is not in the playlist sent somebody's agent hunting"
    );
}

#[test]
fn an_agent_speaks_only_to_its_own_member() {
    // The one frame in the protocol that travels agent -> room. It exists because everything
    // the agent knew was said on mpv's OSD and on its own terminal, which are the two places
    // somebody who just pressed a button in the room is not looking.
    let now = Instant::now();
    let mut room = populated(2, now);

    let effects = room.notice(&member(1), "no file dialog on this desktop".to_string());
    assert_eq!(effects.len(), 1);
    match &effects[0] {
        Effect::ToMember(who, frame) => {
            assert_eq!(who, &member(1));
            assert!(
                matches!(frame.as_ref(), ServerFrame::Noticed { text } if text.contains("dialog"))
            );
        }
        other => panic!("a notice is for one member, not {other:?}"),
    }

    // Nothing to say is not something to say, and a stranger has nobody to say it to.
    assert!(
        room.notice(&member(1), String::new()).is_empty(),
        "an empty notice was relayed as if it said something"
    );
    assert!(
        room.notice(&member(9), "hello".to_string()).is_empty(),
        "a notice from somebody who is not in the room was relayed"
    );
}
