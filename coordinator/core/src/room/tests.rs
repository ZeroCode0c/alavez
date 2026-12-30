use super::*;
use proto::frames::Rejection;
use proto::ids::Epoch;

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
        vec![(entry_id(1), film("La ciudad", "aaaa0000bbbb1111", "/f/a.mkv", 7_200))],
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
        vec![(entry_id(1), film("A", "aaaa0000bbbb1111", "/f/a.mkv", 7_200))],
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
        vec![(entry_id(1), film("A", "aaaa0000bbbb1111", "/f/a.mkv", 7_200))],
        now,
    );
    room.play(&entry_id(1), ContentTicks(0), now);
    room.tick(now + Duration::from_secs(3));
    assert!(matches!(room.playback(), Playback::Playing { .. }));

    // Somebody starts filling their buffer and never says they are done.
    let stuck = now + Duration::from_secs(60);
    room.buffering(&member(2), true, stuck);
    assert!(matches!(room.playback(), Playback::Waiting { .. }));

    room.tick(stuck + MAX_WAIT - Duration::from_millis(1));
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
        !effects.iter().any(|e| matches!(e, Effect::Correlate { .. })),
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
    room.declare(&member(2), &entry_id(1), &declaration, now + Duration::from_secs(10));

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
        vec![(entry_id(1), film("A", "aaaa0000bbbb1111", "/f/a.mkv", 7_200))],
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
    room.hello(None, member(1), "p1".into(), AttachmentKind::Room, AttachmentId(1), now);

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

    let effects = room.heartbeat(&member(1), Epoch(99), true, now);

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
    assert!(acts(&effects)
        .iter()
        .any(|c| matches!(c, proto::frames::Command::Stop)));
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

    assert!(!room.tick(now + Duration::from_secs(600)).contains(&Effect::Wipe));
    assert_eq!(room.playlist().len(), 1, "the evening's playlist went early");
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
    assert!(room.playlist()[0].playable_by(&member(1)), "their copy was forgotten");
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
    assert_eq!(snapshot, room.snapshot(now), "the snapshot is not a function of the reader");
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

    assert!(effects.is_empty());
    assert!(room.playlist().is_empty());
}

// ---- the file dialog, and the room's own voice ----------------------------------------

#[test]
fn the_dialog_request_reaches_the_agent_and_nothing_else() {
    let now = Instant::now();
    let mut room = populated(2, now);

    let effects = room.pick_files(&member(1));

    assert_eq!(
        effects,
        vec![Effect::ToAgent(
            member(1),
            Box::new(ServerFrame::Pick)
        )],
        "the browser has no business opening a file dialog"
    );
}

#[test]
fn asking_for_a_dialog_with_no_agent_attached_asks_nobody() {
    let now = Instant::now();
    let mut room = new_room(now);
    room.hello(None, member(1), "p1".into(), AttachmentKind::Room, AttachmentId(1), now);

    assert!(room.pick_files(&member(1)).is_empty());
    assert!(room.pick_files(&member(9)).is_empty(), "nor for a stranger");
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

    assert!(!narration.is_empty());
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

    assert_eq!(forged.from, Some(member(1)), "a member's line lost its author");
    assert_eq!(forged.about, None, "a member's line gained a subject");
}
