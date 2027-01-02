//! The wire format, pinned.
//!
//! These tests exist because the protocol is the one thing three programs in two languages
//! have to agree on, and a tag that quietly changes spelling is a bug nobody sees until a
//! room will not open. They assert the exact JSON, not merely that it round-trips.

use proto::frames::{Command, NewEntry, Rejection, SourceDeclaration};
use proto::ids::{AttachmentKind, Epoch, WireTime};
use proto::room::{
    ChatLine, EntryInfo, Holder, Holding, LeaderInfo, MemberInfo, Playback, Presence, RoomSnapshot,
};
use proto::{
    ClientFrame, ContentTicks, LeaderChangeReason, LocalTicks, MemberId, ServerFrame, SourceMap,
};
use serde_json::{Value, json};

fn to_value<T: serde::Serialize>(v: &T) -> Value {
    serde_json::to_value(v).expect("serialises")
}

#[test]
fn hello_is_tagged_and_carries_an_unknown_member_as_null() {
    let frame = ClientFrame::Hello {
        room: "r-4k7m2".to_string().into(),
        member: None,
        kind: AttachmentKind::Agent,
        name: Some("Marco".to_string()),
    };

    assert_eq!(
        to_value(&frame),
        json!({
            "Type": "Hello",
            "Data": { "Room": "r-4k7m2", "Member": null, "Kind": "Agent", "Name": "Marco" }
        })
    );
}

#[test]
fn a_command_keeps_its_own_tag_inside_the_frame() {
    let frame = ServerFrame::Act(Command::Sync {
        entry: "e3".to_string().into(),
        position: ContentTicks(494_000_000),
        at: WireTime(1_767_000_000_000),
    });

    assert_eq!(
        to_value(&frame),
        json!({
            "Type": "Act",
            "Data": {
                "Command": "Sync",
                "Entry": "e3",
                "Position": 494_000_000_i64,
                "At": 1_767_000_000_000_i64
            }
        })
    );
}

#[test]
fn every_frame_round_trips() {
    let frames = vec![
        ClientFrame::Leave,
        ClientFrame::Pong,
        ClientFrame::Resync,
        ClientFrame::TimeRequest {
            sent: WireTime(1_767_000_000_000),
        },
        ClientFrame::SetName {
            name: "Lucía".to_string(),
        },
        ClientFrame::AddEntries {
            entries: vec![NewEntry {
                title: "Akira".to_string(),
                duration: ContentTicks(74_520_000_000),
                quick_hash: "e19d5212c9812cd6".to_string(),
                path: "/home/someone/cine/Akira.mkv".to_string(),
                thumbnail: Some("t-9".to_string().into()),
            }],
        },
        ClientFrame::MoveEntry {
            entry: "e1".to_string().into(),
            to: 0,
        },
        ClientFrame::Play {
            entry: "e1".to_string().into(),
            from: None,
        },
        ClientFrame::Pause,
        ClientFrame::Resume,
        ClientFrame::Seek {
            position: ContentTicks(600_000_000),
        },
        ClientFrame::Declare(SourceDeclaration {
            entry: "e1".to_string().into(),
            quick_hash: "080f0a0f16111b82".to_string(),
            duration: LocalTicks(14_720_000_000),
            path: "/home/someone/series/e01.mkv".to_string(),
        }),
        ClientFrame::AlignmentSample {
            entry: "e1".to_string().into(),
            local_start: LocalTicks(1_500_000_000),
            features: vec![0.0, 0.063_031, -0.068_184],
        },
        ClientFrame::SetManualOffset {
            entry: "e1".to_string().into(),
            offset: ContentTicks(-32_500_000),
        },
        ClientFrame::Heartbeat {
            epoch: Epoch(7),
            entry: "e1".to_string().into(),
            position: ContentTicks(494_000_000),
            is_playing: true,
            at: WireTime(1_767_000_000_000),
        },
        ClientFrame::Say {
            text: "me salto ésta".to_string(),
        },
    ];

    for frame in frames {
        let json = serde_json::to_string(&frame).expect("serialises");
        let back: ClientFrame = serde_json::from_str(&json).expect("deserialises");
        assert_eq!(back, frame, "round trip of {json}");
    }
}

#[test]
fn a_snapshot_round_trips_whole() {
    let me = MemberId("m-1".to_string());
    let snapshot = RoomSnapshot {
        room: "r-4k7m2".to_string().into(),
        name: Some("Noche de cine".to_string()),
        members: vec![MemberInfo {
            id: me.clone(),
            name: "Marco".to_string(),
            presence: Presence::Abandoned,
            has_agent: false,
            score: 118.5,
            rtt_ms: 28.0,
            tolerance_ms: 1_200.0,
            manual_tolerance_ms: Some(1_200),
            smooth: true,
            buffering: false,
            on_battery: true,
            drift_ms: -12.0,
        }],
        entries: vec!["e1".to_string().into()],
        details: vec![EntryInfo {
            id: "e1".to_string().into(),
            title: "Code Geass S01E01".to_string(),
            duration: ContentTicks(14_720_000_000),
            quick_hash: "e59c5111c783a536".to_string(),
            thumbnail: None,
            added_by: me.clone(),
            alignable: true,
            holders: vec![Holder {
                member: me.clone(),
                holding: Holding::Aligned,
                map: Some(SourceMap {
                    scale: 25.0 / 23.976,
                    offset: ContentTicks(-32_500_000),
                }),
                path: "/srv/films/la-ciudad.mkv".to_string(),
                manual: None,
            }],
        }],
        leader: Some(LeaderInfo {
            member: me.clone(),
            epoch: Epoch(7),
            reason: LeaderChangeReason::BetterCandidate,
            since: WireTime(1_767_000_000_000),
        }),
        playback: Playback::Playing {
            entry: "e1".to_string().into(),
            position: ContentTicks(494_000_000),
            at: WireTime(1_767_000_000_000),
        },
        chat: vec![ChatLine {
            from: None,
            text: "room.memberAbandoned".to_string(),
            about: Some(me.clone()),
            at: WireTime(1_767_000_000_000),
        }],
        now: WireTime(1_767_000_000_001),
    };

    let json = serde_json::to_string(&snapshot).expect("serialises");
    let back: RoomSnapshot = serde_json::from_str(&json).expect("deserialises");
    assert_eq!(back, snapshot);
}

#[test]
fn presence_and_holding_keep_their_spelling() {
    assert_eq!(to_value(&Presence::Abandoned), json!("Abandoned"));
    assert_eq!(to_value(&Holding::NeedsAlignment), json!("NeedsAlignment"));
    assert_eq!(to_value(&Rejection::Superseded), json!("Superseded"));
    assert_eq!(
        to_value(&LeaderChangeReason::HeartbeatTimeout),
        json!("heartbeat-timeout")
    );
}

#[test]
fn an_idle_room_says_so_without_an_entry() {
    assert_eq!(to_value(&Playback::Idle), json!({ "State": "Idle" }));
}

#[test]
fn there_is_no_rejection_for_being_forbidden() {
    // Nobody owns a room, so nothing anybody asks for is refused on authority. If a variant
    // for that ever appears, PHILOSOPHY.md has been contradicted and this test should be the
    // first thing that argues back.
    let every = [
        Rejection::UnknownRoom,
        Rejection::UnknownEntry,
        Rejection::UnknownMember,
        Rejection::Superseded,
        Rejection::StaleEpoch,
        Rejection::TooFast,
    ];
    for reason in every {
        let spelling = to_value(&reason).to_string();
        assert!(
            !spelling.to_lowercase().contains("forbidden")
                && !spelling.to_lowercase().contains("denied"),
            "{spelling} implies an authority this project does not have"
        );
    }
}

/// The shape the room draws from, pinned field by field.
///
/// The snapshot test round-trips, which cannot catch a field that is renamed on the wire but
/// matches itself coming back. Casing in particular has been wrong here once already, and the
/// clients that render this are written against the JSON and not against the Rust.
#[test]
fn a_holder_carries_the_path_and_says_so_in_pascal_case() {
    let holder = Holder {
        member: MemberId("m-7".to_string()),
        holding: Holding::Aligned,
        map: Some(SourceMap {
            scale: 1.0,
            offset: ContentTicks(-32_500_000),
        }),
        path: "/srv/films/la-ciudad.mkv".to_string(),
        manual: None,
    };

    assert_eq!(
        to_value(&holder),
        json!({
            "Member": "m-7",
            "Holding": "Aligned",
            "Map": { "Scale": 1.0, "Offset": -32_500_000_i64 },
            "Path": "/srv/films/la-ciudad.mkv",
            // An explicit null, not an absent key: a shift nobody set is a thing the room
            // knows, and a page that has to tell "none" from "missing" would be guessing.
            "Manual": serde_json::Value::Null
        })
    );

    // And a shift somebody did set crosses as a plain integer, like every other tick.
    let nudged = Holder {
        manual: Some(ContentTicks(-2_500_000)),
        ..holder
    };
    assert_eq!(to_value(&nudged)["Manual"], json!(-2_500_000_i64));
}

/// The two frames that open a file dialog, pinned.
///
/// Neither carries a payload, so the only thing that can be wrong about them is the tag — and
/// the tag is the whole message.
#[test]
fn asking_for_the_file_dialog_is_a_bare_tag_in_both_directions() {
    assert_eq!(
        to_value(&ClientFrame::PickFiles),
        json!({ "Type": "PickFiles" })
    );
    assert_eq!(to_value(&ServerFrame::Pick), json!({ "Type": "Pick" }));
}

/// The room's narration names its subject in a field that a member's line cannot reach.
#[test]
fn narration_names_its_subject_and_a_members_line_does_not() {
    let narration = ChatLine {
        from: None,
        text: "room.memberAbandoned".to_string(),
        about: Some(MemberId("m-3".to_string())),
        at: WireTime(1_767_000_000_000),
    };
    assert_eq!(
        to_value(&narration),
        json!({
            "From": null,
            "Text": "room.memberAbandoned",
            "About": "m-3",
            "At": 1_767_000_000_000_i64
        })
    );

    // A client keys its catalogue lookup on `From` being null, so this one is rendered
    // verbatim however much it looks like a key.
    let forged = ChatLine {
        from: Some(MemberId("m-9".to_string())),
        text: "room.memberAbandoned".to_string(),
        about: None,
        at: WireTime(1_767_000_000_000),
    };
    assert_eq!(to_value(&forged)["From"], json!("m-9"));
    assert_eq!(to_value(&forged)["About"], json!(null));
}

/// A room with no name says so with a null, not with an empty string.
///
/// The difference matters to a client: `null` means *nobody named it*, and the client falls
/// back to the id. An empty string would be a name that renders as nothing.
#[test]
fn an_unnamed_room_is_null_and_naming_it_is_a_plain_frame() {
    let snapshot = RoomSnapshot {
        room: "r-1".to_string().into(),
        name: None,
        members: vec![],
        entries: vec![],
        details: vec![],
        leader: None,
        playback: Playback::Idle,
        chat: vec![],
        now: WireTime(1_767_000_000_000),
    };
    assert_eq!(to_value(&snapshot)["Name"], json!(null));

    assert_eq!(
        to_value(&ClientFrame::SetRoomName {
            name: "Noche de cine".to_string()
        }),
        json!({ "Type": "SetRoomName", "Data": { "Name": "Noche de cine" } })
    );
}

/// Every way a member can stand with respect to an entry, spelled out.
///
/// Two of these mean *not holding it*, and they are on the wire rather than left out so the
/// person can be told why the file they picked was not taken.
#[test]
fn every_holding_is_a_plain_string_including_the_refusals() {
    let spellings: Vec<_> = [
        Holding::Exact,
        Holding::NeedsAlignment,
        Holding::Aligning,
        Holding::Aligned,
        Holding::DurationMismatch,
        Holding::AlignmentFailed,
    ]
    .into_iter()
    .map(|h| to_value(&h))
    .collect();

    assert_eq!(
        spellings,
        vec![
            json!("Exact"),
            json!("NeedsAlignment"),
            json!("Aligning"),
            json!("Aligned"),
            json!("DurationMismatch"),
            json!("AlignmentFailed"),
        ]
    );
}
