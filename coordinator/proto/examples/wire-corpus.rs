//! Prints the exact JSON serde produces for every frame, as a golden corpus for the room's
//! TypeScript codec. Fixture data is invented.

use proto::frames::{Command, Metrics, NewEntry, Rejection, SourceDeclaration};
use proto::ids::{AttachmentId, AttachmentKind, Epoch, WireTime};
use proto::room::{
    ChatLine, EntryInfo, Holder, Holding, LeaderInfo, MemberInfo, Playback, Presence, RoomSnapshot,
};
use proto::{
    ClientFrame, ContentTicks, LeaderChangeReason, LocalTicks, MemberId, ServerFrame, SourceMap,
};
use serde_json::{Value, json};

fn case<T: serde::Serialize>(out: &mut Vec<Value>, kind: &str, name: &str, v: &T) {
    out.push(json!({
        "kind": kind,
        "name": name,
        "json": serde_json::to_value(v).expect("serialises"),
    }));
}

fn snapshot() -> RoomSnapshot {
    let me = MemberId("m-1".to_string());
    let other = MemberId("m-2".to_string());
    RoomSnapshot {
        room: "r-4k7m2".to_string().into(),
        name: Some("Noche de cine".to_string()),
        members: vec![
            MemberInfo {
                id: me.clone(),
                name: "Wren".to_string(),
                presence: Presence::Here,
                has_agent: true,
                score: 118.5,
                rtt_ms: 28.0,
                tolerance_ms: 213.0,
                manual_tolerance_ms: None,
                smooth: false,
                buffering: false,
                on_battery: false,
                drift_ms: -12.0,
            },
            MemberInfo {
                id: other.clone(),
                name: "Pilar".to_string(),
                presence: Presence::Abandoned,
                has_agent: false,
                score: 71.25,
                rtt_ms: 96.0,
                tolerance_ms: 1_200.0,
                manual_tolerance_ms: Some(1_200),
                smooth: true,
                buffering: true,
                on_battery: true,
                drift_ms: 0.0,
            },
        ],
        entries: vec!["e1".to_string().into(), "e2".to_string().into()],
        details: vec![
            EntryInfo {
                id: "e1".to_string().into(),
                title: "The Long Afternoon".to_string(),
                duration: ContentTicks(14_720_000_000),
                quick_hash: "e59c5111c783a536".to_string(),
                thumbnail: None,
                added_by: me.clone(),
                alignable: true,
                holders: vec![Holder {
                    member: me.clone(),
                    holding: Holding::Exact,
                    map: Some(SourceMap::IDENTITY),
                    path: "/media/library/series/s01e01.mkv".to_string(),
                    manual: None,
                }],
            },
            EntryInfo {
                id: "e2".to_string().into(),
                title: "Quiet Harbour".to_string(),
                duration: ContentTicks(74_520_000_000),
                quick_hash: "080f0a0f16111b82".to_string(),
                thumbnail: Some("t-9".to_string().into()),
                added_by: other.clone(),
                alignable: false,
                holders: vec![Holder {
                    member: other.clone(),
                    holding: Holding::Aligned,
                    map: Some(SourceMap {
                        scale: 25.0 / 23.976,
                        offset: ContentTicks(-32_500_000),
                    }),
                    path: "/media/elsewhere/quiet-harbour.pal.mkv".to_string(),
                    manual: None,
                }],
            },
        ],
        leader: Some(LeaderInfo {
            member: other.clone(),
            epoch: Epoch(7),
            reason: LeaderChangeReason::BetterCandidate,
            since: WireTime(1_767_000_000_000),
        }),
        playback: Playback::Playing {
            entry: "e1".to_string().into(),
            position: ContentTicks(494_000_000),
            at: WireTime(1_767_000_000_000),
        },
        chat: vec![
            ChatLine {
                from: Some(me.clone()),
                text: "starting in a minute".to_string(),
                about: None,
                at: WireTime(1_767_000_000_000),
            },
            ChatLine {
                from: None,
                text: "room.memberAbandoned".to_string(),
                about: None,
                at: WireTime(1_767_000_000_500),
            },
        ],
        now: WireTime(1_767_000_000_001),
    }
}

// One case per frame, and there are seventy-odd frames: a list of them is long by its nature
// and splitting it into helpers would hide the one thing it is for, which is that every frame
// on the wire appears here exactly once and in the order the protocol declares them.
#[expect(
    clippy::too_many_lines,
    reason = "it is a list of the whole wire, not a function"
)]
fn main() {
    let mut out = Vec::new();

    // ── client frames ──────────────────────────────────────────────────────────────────
    case(
        &mut out,
        "client",
        "Hello/known member",
        &ClientFrame::Hello {
            room: "tok-9f3".to_string().into(),
            member: Some(MemberId("m-1".to_string())),
            kind: AttachmentKind::Room,
            name: None,
        },
    );
    case(
        &mut out,
        "client",
        "Hello/first arrival",
        &ClientFrame::Hello {
            room: "tok-9f3".to_string().into(),
            member: None,
            kind: AttachmentKind::Agent,
            name: Some("Wren".to_string()),
        },
    );
    case(&mut out, "client", "Leave", &ClientFrame::Leave);
    case(&mut out, "client", "PickFiles", &ClientFrame::PickFiles);
    case(
        &mut out,
        "client",
        "PickFor",
        &ClientFrame::PickFor {
            entry: "e1".to_string().into(),
        },
    );
    case(
        &mut out,
        "client",
        "Notice",
        &ClientFrame::Notice {
            text: "No file dialog on this desktop.".into(),
        },
    );
    case(
        &mut out,
        "client",
        "SetRoomName",
        &ClientFrame::SetRoomName {
            name: "Noche de cine".to_string(),
        },
    );
    case(&mut out, "client", "Pong", &ClientFrame::Pong);
    case(&mut out, "client", "Resync", &ClientFrame::Resync);
    case(
        &mut out,
        "client",
        "TimeRequest",
        &ClientFrame::TimeRequest {
            sent: WireTime(1_767_000_000_000),
        },
    );
    case(
        &mut out,
        "client",
        "SetName",
        &ClientFrame::SetName {
            name: "Lucía".to_string(),
        },
    );
    case(
        &mut out,
        "client",
        "AddEntries",
        &ClientFrame::AddEntries {
            entries: vec![NewEntry {
                title: "Quiet Harbour".to_string(),
                duration: ContentTicks(74_520_000_000),
                quick_hash: "e19d5212c9812cd6".to_string(),
                path: "/media/library/films/quiet-harbour.mkv".to_string(),
                thumbnail: Some("t-9".to_string().into()),
            }],
        },
    );
    case(
        &mut out,
        "client",
        "AddEntries/no thumbnail",
        &ClientFrame::AddEntries {
            entries: vec![NewEntry {
                title: "Quiet Harbour".to_string(),
                duration: ContentTicks(74_520_000_000),
                quick_hash: "e19d5212c9812cd6".to_string(),
                path: "/media/library/films/quiet-harbour.mkv".to_string(),
                thumbnail: None,
            }],
        },
    );
    case(
        &mut out,
        "client",
        "RemoveEntry",
        &ClientFrame::RemoveEntry {
            entry: "e1".to_string().into(),
        },
    );
    case(
        &mut out,
        "client",
        "MoveEntry",
        &ClientFrame::MoveEntry {
            entry: "e1".to_string().into(),
            to: 0,
        },
    );
    case(
        &mut out,
        "client",
        "Play/from the top",
        &ClientFrame::Play {
            entry: "e1".to_string().into(),
            from: None,
        },
    );
    case(
        &mut out,
        "client",
        "Play/from somewhere",
        &ClientFrame::Play {
            entry: "e1".to_string().into(),
            from: Some(ContentTicks(494_000_000)),
        },
    );
    case(&mut out, "client", "Pause", &ClientFrame::Pause);
    case(&mut out, "client", "Resume", &ClientFrame::Resume);
    case(
        &mut out,
        "client",
        "Seek",
        &ClientFrame::Seek {
            position: ContentTicks(600_000_000),
        },
    );
    case(
        &mut out,
        "client",
        "Declare",
        &ClientFrame::Declare(SourceDeclaration {
            entry: "e1".to_string().into(),
            quick_hash: "080f0a0f16111b82".to_string(),
            duration: LocalTicks(14_720_000_000),
            path: "/media/library/series/s01e01.mkv".to_string(),
        }),
    );
    case(
        &mut out,
        "client",
        "AlignmentSample",
        &ClientFrame::AlignmentSample {
            entry: "e1".to_string().into(),
            local_start: LocalTicks(1_500_000_000),
            features: vec![0.0, 0.5, -0.25],
        },
    );
    case(
        &mut out,
        "client",
        "SetManualOffset",
        &ClientFrame::SetManualOffset {
            entry: "e1".to_string().into(),
            offset: ContentTicks(-32_500_000),
        },
    );
    case(
        &mut out,
        "client",
        "SetTolerance",
        &ClientFrame::SetTolerance { ms: Some(1_200) },
    );
    case(
        &mut out,
        "client",
        "SetToleranceAutomatic",
        &ClientFrame::SetTolerance { ms: None },
    );
    case(
        &mut out,
        "client",
        "SetSmooth",
        &ClientFrame::SetSmooth { on: true },
    );
    case(
        &mut out,
        "client",
        "Heartbeat",
        &ClientFrame::Heartbeat {
            epoch: Epoch(7),
            entry: "e1".to_string().into(),
            position: ContentTicks(494_000_000),
            is_playing: true,
            at: WireTime(1_767_000_000_000),
        },
    );
    case(
        &mut out,
        "client",
        "Report",
        &ClientFrame::Report(Metrics {
            rtt_ms: 28.0,
            jitter_ms: 4.5,
            buffering_events: 2,
            on_battery: false,
            drift_ms: -12.0,
        }),
    );
    case(
        &mut out,
        "client",
        "Buffering",
        &ClientFrame::Buffering {
            entry: "e1".to_string().into(),
            position: ContentTicks(494_000_000),
        },
    );
    case(
        &mut out,
        "client",
        "Ready",
        &ClientFrame::Ready {
            entry: "e1".to_string().into(),
            position: ContentTicks(494_000_000),
            is_playing: false,
        },
    );
    case(
        &mut out,
        "client",
        "Say",
        &ClientFrame::Say {
            text: "me salto ésta".to_string(),
        },
    );

    // ── server frames ──────────────────────────────────────────────────────────────────
    case(
        &mut out,
        "server",
        "Welcome",
        &ServerFrame::Welcome {
            member: MemberId("m-1".to_string()),
            attachment: AttachmentId(4),
            snapshot: Box::new(snapshot()),
        },
    );
    case(
        &mut out,
        "server",
        "Snapshot",
        &ServerFrame::Snapshot {
            snapshot: Box::new(snapshot()),
        },
    );
    case(&mut out, "server", "Ping", &ServerFrame::Ping);
    case(&mut out, "server", "Pick", &ServerFrame::Pick);
    case(
        &mut out,
        "server",
        "PickFor",
        &ServerFrame::PickFor {
            entry: "e1".to_string().into(),
        },
    );
    case(
        &mut out,
        "server",
        "Noticed",
        &ServerFrame::Noticed {
            text: "No file dialog on this desktop.".into(),
        },
    );
    case(
        &mut out,
        "server",
        "TimeReply",
        &ServerFrame::TimeReply {
            sent: WireTime(1_767_000_000_000),
            received: WireTime(1_767_000_000_014),
            replied: WireTime(1_767_000_000_015),
        },
    );
    case(
        &mut out,
        "server",
        "MemberChanged",
        &ServerFrame::MemberChanged {
            member: Box::new(MemberInfo {
                id: MemberId("m-2".to_string()),
                name: "Pilar".to_string(),
                presence: Presence::Abandoned,
                has_agent: false,
                score: 71.25,
                rtt_ms: 96.0,
                tolerance_ms: 400.0,
                manual_tolerance_ms: None,
                smooth: false,
                buffering: true,
                on_battery: true,
                drift_ms: 0.0,
            }),
        },
    );
    case(
        &mut out,
        "server",
        "MemberGone",
        &ServerFrame::MemberGone {
            member: MemberId("m-2".to_string()),
        },
    );
    case(
        &mut out,
        "server",
        "PlaylistChanged",
        &ServerFrame::PlaylistChanged {
            entries: snapshot().entries,
            details: snapshot().details,
        },
    );
    case(
        &mut out,
        "server",
        "EntryChanged",
        &ServerFrame::EntryChanged {
            entry: Box::new(snapshot().details.remove(0)),
        },
    );
    case(
        &mut out,
        "server",
        "SourceStatus/needs alignment",
        &ServerFrame::SourceStatus {
            entry: "e1".to_string().into(),
            holder: Holder {
                member: MemberId("m-1".to_string()),
                holding: Holding::NeedsAlignment,
                map: None,
                path: "/media/library/films/quiet-harbour.1080p.mkv".to_string(),
                // A shift set by hand, so the corpus pins the shape of one that exists.
                manual: Some(ContentTicks(-250 * 10_000)),
            },
        },
    );
    case(
        &mut out,
        "server",
        "LeaderChanged/somebody",
        &ServerFrame::LeaderChanged {
            leader: Some(LeaderInfo {
                member: MemberId("m-1".to_string()),
                epoch: Epoch(8),
                reason: LeaderChangeReason::HeartbeatTimeout,
                since: WireTime(1_767_000_000_000),
            }),
        },
    );
    case(
        &mut out,
        "server",
        "LeaderChanged/nobody",
        &ServerFrame::LeaderChanged { leader: None },
    );
    for (name, command) in [
        (
            "Act/Play",
            Command::Play {
                entry: "e1".to_string().into(),
                position: ContentTicks(0),
                at: WireTime(1_767_000_000_000),
            },
        ),
        (
            "Act/Pause",
            Command::Pause {
                entry: "e1".to_string().into(),
                position: ContentTicks(494_000_000),
            },
        ),
        (
            "Act/Seek",
            Command::Seek {
                entry: "e1".to_string().into(),
                position: ContentTicks(600_000_000),
                at: WireTime(1_767_000_000_000),
            },
        ),
        (
            "Act/Sync",
            Command::Sync {
                entry: "e3".to_string().into(),
                position: ContentTicks(494_000_000),
                at: WireTime(1_767_000_000_000),
            },
        ),
        ("Act/Stop", Command::Stop),
    ] {
        case(&mut out, "server", name, &ServerFrame::Act(command));
    }
    case(
        &mut out,
        "server",
        "Said/by a member",
        &ServerFrame::Said {
            line: ChatLine {
                from: Some(MemberId("m-1".to_string())),
                text: "starting in a minute".to_string(),
                about: None,
                at: WireTime(1_767_000_000_000),
            },
        },
    );
    case(
        &mut out,
        "server",
        "Said/by the room",
        &ServerFrame::Said {
            line: ChatLine {
                from: None,
                text: "room.memberAbandoned".to_string(),
                about: None,
                at: WireTime(1_767_000_000_000),
            },
        },
    );
    for reason in [
        Rejection::UnknownRoom,
        Rejection::UnknownEntry,
        Rejection::UnknownMember,
        Rejection::Superseded,
        Rejection::StaleEpoch,
        Rejection::TooFast,
    ] {
        let name = format!("Rejected/{}", serde_json::to_value(reason).unwrap());
        case(&mut out, "server", &name, &ServerFrame::Rejected { reason });
    }

    // ── pieces ─────────────────────────────────────────────────────────────────────────
    case(&mut out, "piece", "Playback/Idle", &Playback::Idle);
    case(
        &mut out,
        "piece",
        "Playback/Paused",
        &Playback::Paused {
            entry: "e1".to_string().into(),
            position: ContentTicks(494_000_000),
        },
    );
    case(
        &mut out,
        "piece",
        "Playback/Waiting",
        &Playback::Waiting {
            entry: "e1".to_string().into(),
            position: ContentTicks(494_000_000),
        },
    );
    case(&mut out, "piece", "Presence/Here", &Presence::Here);
    case(
        &mut out,
        "piece",
        "Presence/Abandoned",
        &Presence::Abandoned,
    );
    for holding in [
        Holding::Exact,
        Holding::NeedsAlignment,
        Holding::Aligning,
        Holding::Aligned,
        Holding::DurationMismatch,
        Holding::AlignmentFailed,
    ] {
        let name = format!("Holding/{}", serde_json::to_value(holding).unwrap());
        case(&mut out, "piece", &name, &holding);
    }
    for reason in [
        LeaderChangeReason::Initial,
        LeaderChangeReason::Left,
        LeaderChangeReason::Ineligible,
        LeaderChangeReason::HeartbeatTimeout,
        LeaderChangeReason::Stalled,
        LeaderChangeReason::BetterCandidate,
    ] {
        let name = format!("LeaderChangeReason/{reason:?}");
        case(&mut out, "piece", &name, &reason);
    }
    case(
        &mut out,
        "piece",
        "SourceMap/identity",
        &SourceMap::IDENTITY,
    );
    case(
        &mut out,
        "piece",
        "Holder/with a path",
        &Holder {
            member: MemberId("m-7".to_string()),
            holding: Holding::Aligned,
            map: Some(SourceMap {
                scale: 1.0,
                offset: ContentTicks(-32_500_000),
            }),
            path: "/srv/films/la-ciudad.mkv".to_string(),
            manual: None,
        },
    );
    case(
        &mut out,
        "piece",
        "AttachmentKind/Room",
        &AttachmentKind::Room,
    );
    case(
        &mut out,
        "piece",
        "AttachmentKind/Agent",
        &AttachmentKind::Agent,
    );

    println!(
        "{}",
        serde_json::to_string_pretty(&out).expect("serialises")
    );
}
