//! The coordinator over a real socket.
//!
//! These are deliberately end-to-end: a listener on a port the operating system chose, real
//! WebSocket clients, real HTTP uploads, and the room's own timers. `core` is already tested
//! against a fake clock in microseconds, and nothing here repeats that. What is tested here is
//! only what a test of `core` cannot see — that a frame reaches the room, that an effect reaches
//! the right socket, that an upload reaches the right entry, and that a wiped room is really
//! gone.
//!
//! Where a test waits, it waits for a frame to arrive rather than for a number of milliseconds
//! to pass, except where the thing being tested *is* a deadline.

use alavez_server::config::Config;
use futures_util::{SinkExt, StreamExt};
use proto::frames::{ClientFrame, NewEntry, Rejection, ServerFrame, SourceDeclaration};
use proto::ids::{AttachmentKind, Epoch, MemberId, RoomToken};
use proto::room::Holding;
use proto::{ContentTicks, LocalTicks};
use std::f64::consts::TAU;
use std::fmt::Write as _;
use std::net::SocketAddr;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

const SECOND: i64 = 10_000_000;

/// How long a test waits for a frame it expects. Generous: the room's own tick is a second.
const PATIENCE: Duration = Duration::from_secs(10);

/// How long a test waits for something only the room's own tick can do.
///
/// Much longer than [`PATIENCE`], and for a different reason. A frame the server sends in answer
/// to a frame arrives as fast as the machine can carry it, so ten seconds of waiting for one is
/// already an eternity. A room being wiped waits on the room's *heartbeat* instead: twenty tests
/// in this binary run at once, each with a runtime of its own, and on a machine handing them one
/// or two cores between them a timer that should fire in a second can be held off for many. This
/// budget was ten seconds and a NixOS build on a loaded machine blew through it -- while the very
/// same derivation, built where nothing else was running, passed. The cost of being generous here
/// is nothing: the poll below returns the moment the room is gone, so a passing test never waits
/// this long, and only a test that was going to fail takes longer to say so.
const TICK_PATIENCE: Duration = Duration::from_secs(90);

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// A coordinator on a port of its own, serving nothing static.
async fn coordinator() -> SocketAddr {
    let config = Config {
        bind: "127.0.0.1:0".parse().expect("an address"),
        ..Config::default()
    };
    let listening = alavez_server::listen(config).await.expect("a port");
    let address = listening.address;
    tokio::spawn(listening.serve());
    address
}

// ---- a very small HTTP client, so the tests need no HTTP dependency -------------------

/// One request, one connection, one answer: status and body.
async fn request(
    address: SocketAddr,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) -> (u16, Vec<u8>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let mut stream = TcpStream::connect(address).await.expect("connects");
    let mut head = format!("{method} {path} HTTP/1.1\r\nHost: {address}\r\n");
    head.push_str("Connection: close\r\n");
    let _ = write!(head, "Content-Length: {}\r\n", body.len());
    for (name, value) in headers {
        let _ = write!(head, "{name}: {value}\r\n");
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await.expect("writes");
    stream.write_all(body).await.expect("writes the body");

    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.expect("reads");
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .expect("a head and a body");
    let head = String::from_utf8_lossy(&raw[..split]).to_string();
    let status = head
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse().ok())
        .expect("a status");
    (status, raw[split + 4..].to_vec())
}

/// Makes a room and hands back its token.
async fn make_room(address: SocketAddr) -> RoomToken {
    let (status, body) = request(address, "POST", "/api/rooms", &[], b"").await;
    assert_eq!(status, 200, "a room is one button");
    let made: serde_json::Value = serde_json::from_slice(&body).expect("json");
    let token = made["Token"].as_str().expect("a token").to_string();
    assert!(made["Room"].as_str().expect("an id").starts_with("r-"));
    assert_eq!(made["Path"], format!("/n/{token}"));
    RoomToken(token)
}

// ---- talking to a room ----------------------------------------------------------------

async fn open(address: SocketAddr) -> Socket {
    let (socket, _) = connect_async(format!("ws://{address}/ws"))
        .await
        .expect("the socket opens");
    socket
}

async fn say(socket: &mut Socket, frame: &ClientFrame) {
    let text = serde_json::to_string(frame).expect("serialises");
    socket
        .send(Message::Text(text.into()))
        .await
        .expect("sends");
}

/// The next frame, whatever it is.
async fn next(socket: &mut Socket) -> Option<ServerFrame> {
    loop {
        let message = tokio::time::timeout(PATIENCE, socket.next()).await.ok()??;
        match message.ok()? {
            Message::Text(text) => {
                return Some(serde_json::from_str(&text).expect("a frame of this protocol"));
            }
            Message::Close(_) => return None,
            _ => {}
        }
    }
}

/// Reads until a frame the test is interested in arrives, answering pings on the way.
async fn until<T>(socket: &mut Socket, mut want: impl FnMut(&ServerFrame) -> Option<T>) -> T {
    loop {
        let frame = next(socket).await.expect("the socket stays open");
        if let ServerFrame::Ping = frame {
            say(socket, &ClientFrame::Pong).await;
        }
        if let Some(found) = want(&frame) {
            return found;
        }
    }
}

/// Says hello and waits to be told who one turned out to be.
async fn hello(
    socket: &mut Socket,
    token: &RoomToken,
    member: Option<MemberId>,
    kind: AttachmentKind,
) -> MemberId {
    say(
        socket,
        &ClientFrame::Hello {
            room: token.clone(),
            member,
            kind,
            name: Some("somebody".to_string()),
        },
    )
    .await;
    until(socket, |frame| match frame {
        ServerFrame::Welcome { member, .. } => Some(member.clone()),
        _ => None,
    })
    .await
}

/// A member with both its connections: the room in a browser and the agent beside mpv.
async fn member(address: SocketAddr, token: &RoomToken) -> (Socket, Socket, MemberId) {
    let mut room = open(address).await;
    let who = hello(&mut room, token, None, AttachmentKind::Room).await;
    let mut agent = open(address).await;
    hello(&mut agent, token, Some(who.clone()), AttachmentKind::Agent).await;
    (room, agent, who)
}

fn film(title: &str, hash: &str, seconds: i64) -> NewEntry {
    NewEntry {
        title: title.to_string(),
        duration: ContentTicks(seconds * SECOND),
        quick_hash: hash.to_string(),
        path: format!("/films/{title}.mkv"),
        thumbnail: None,
    }
}

/// Adds one entry and hands back its id.
async fn add(socket: &mut Socket, entry: NewEntry) -> proto::ids::EntryId {
    say(
        socket,
        &ClientFrame::AddEntries {
            entries: vec![entry],
        },
    )
    .await;
    until(socket, |frame| match frame {
        ServerFrame::PlaylistChanged { entries, .. } if !entries.is_empty() => {
            Some(entries[0].clone())
        }
        _ => None,
    })
    .await
}

// ---- the tests ------------------------------------------------------------------------

#[tokio::test]
async fn a_room_is_a_link_and_the_link_lets_you_in() {
    let address = coordinator().await;
    let token = make_room(address).await;

    let mut socket = open(address).await;
    let who = hello(&mut socket, &token, None, AttachmentKind::Room).await;

    assert!(
        who.as_str().starts_with("m-"),
        "an id minted for a stranger"
    );
    say(&mut socket, &ClientFrame::Resync).await;
    let members = until(&mut socket, |frame| match frame {
        ServerFrame::Snapshot { snapshot } => Some(snapshot.members.clone()),
        _ => None,
    })
    .await;
    assert_eq!(members.len(), 1);
    assert_eq!(members[0].id, who);
}

#[tokio::test]
async fn a_token_that_opens_no_room_is_told_so() {
    let address = coordinator().await;
    let mut socket = open(address).await;

    say(
        &mut socket,
        &ClientFrame::Hello {
            room: RoomToken("0123456789abcdef0123456789abcdef".to_string()),
            member: None,
            kind: AttachmentKind::Room,
            name: None,
        },
    )
    .await;

    assert_eq!(
        next(&mut socket).await,
        Some(ServerFrame::Rejected {
            reason: Rejection::UnknownRoom
        }),
        "a guess at a link is not a membership"
    );
}

#[tokio::test]
async fn coming_back_is_being_oneself_again_and_not_a_second_person() {
    let address = coordinator().await;
    let token = make_room(address).await;

    let mut first = open(address).await;
    let who = hello(&mut first, &token, None, AttachmentKind::Room).await;
    // A power cut, a closed lid: the socket goes without anybody pressing anything.
    drop(first);

    let mut again = open(address).await;
    let back = hello(&mut again, &token, Some(who.clone()), AttachmentKind::Room).await;
    assert_eq!(back, who, "the same person, not a new one");

    say(&mut again, &ClientFrame::Resync).await;
    let members = until(&mut again, |frame| match frame {
        ServerFrame::Snapshot { snapshot } => Some(snapshot.members.clone()),
        _ => None,
    })
    .await;
    assert_eq!(members.len(), 1, "one person, however many sockets");
}

#[tokio::test]
async fn a_second_tab_replaces_the_first_and_is_not_itself_told_it_was_replaced() {
    let address = coordinator().await;
    let token = make_room(address).await;

    let mut first = open(address).await;
    let who = hello(&mut first, &token, None, AttachmentKind::Room).await;

    let mut second = open(address).await;
    let same = hello(&mut second, &token, Some(who.clone()), AttachmentKind::Room).await;
    assert_eq!(same, who);

    // The tab that was replaced is told, and only it.
    let told = until(&mut first, |frame| match frame {
        ServerFrame::Rejected { reason } => Some(*reason),
        _ => None,
    })
    .await;
    assert_eq!(told, Rejection::Superseded);

    say(&mut second, &ClientFrame::Resync).await;
    let members = until(&mut second, |frame| match frame {
        ServerFrame::Snapshot { snapshot } => Some(snapshot.members.clone()),
        _ => None,
    })
    .await;
    assert_eq!(members.len(), 1, "a tab is not a person");
}

#[tokio::test]
async fn a_heartbeat_from_an_election_that_is_over_is_refused() {
    let address = coordinator().await;
    let token = make_room(address).await;
    let (mut room, mut agent, _) = member(address, &token).await;

    let entry = add(&mut room, film("La ciudad", "aaaa0000bbbb1111", 7_200)).await;
    say(
        &mut room,
        &ClientFrame::Play {
            entry: entry.clone(),
            from: None,
        },
    )
    .await;

    say(
        &mut agent,
        &ClientFrame::Heartbeat {
            epoch: Epoch(9_999),
            entry,
            position: ContentTicks(494_000_000),
            is_playing: true,
            at: proto::ids::WireTime(0),
        },
    )
    .await;

    let refused = until(&mut agent, |frame| match frame {
        ServerFrame::Rejected { reason } => Some(*reason),
        _ => None,
    })
    .await;
    assert_eq!(refused, Rejection::StaleEpoch);
}

#[tokio::test]
async fn a_room_whose_last_member_leaves_is_over_at_once() {
    let address = coordinator().await;
    let token = make_room(address).await;

    let mut socket = open(address).await;
    hello(&mut socket, &token, None, AttachmentKind::Room).await;
    say(&mut socket, &ClientFrame::Leave).await;

    // The room is wiped on the tick that follows: somebody said they were done. The waiting is
    // done over HTTP on purpose — a probe that said `Hello` would *join*, and one member
    // arriving makes a room occupied again, which is the room's own rule (§8.5.1) and would
    // make this test pass by keeping the room alive.
    let jpeg = [0xff_u8, 0xd8, 0xff, 0xe0, 1, 2];
    let wiped = tokio::time::timeout(TICK_PATIENCE, async {
        loop {
            let (status, _) = request(
                address,
                "POST",
                "/thumb",
                &[("alavez-room", token.as_str())],
                &jpeg,
            )
            .await;
            if status == 404 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await;
    assert!(
        wiped.is_ok(),
        "the room should be gone, and with it its token"
    );

    // And last night's link opens nothing, which is what makes a new room genuinely new.
    let mut probe = open(address).await;
    say(
        &mut probe,
        &ClientFrame::Hello {
            room: token.clone(),
            member: None,
            kind: AttachmentKind::Room,
            name: None,
        },
    )
    .await;
    assert_eq!(
        next(&mut probe).await,
        Some(ServerFrame::Rejected {
            reason: Rejection::UnknownRoom
        })
    );
}

#[tokio::test]
async fn a_representative_frame_goes_up_over_http_and_comes_back_by_its_id() {
    let address = coordinator().await;
    let token = make_room(address).await;
    let jpeg = [0xff_u8, 0xd8, 0xff, 0xe0, 1, 2, 3, 4];

    let (status, body) = request(
        address,
        "POST",
        "/thumb",
        &[("alavez-room", token.as_str())],
        &jpeg,
    )
    .await;
    assert_eq!(status, 200);
    let kept: serde_json::Value = serde_json::from_slice(&body).expect("json");
    let id = kept["Thumbnail"].as_str().expect("an id");

    let (status, back) = request(address, "GET", &format!("/thumb/{id}"), &[], b"").await;
    assert_eq!(status, 200);
    assert_eq!(back, jpeg, "the same picture");

    let (status, _) = request(address, "GET", "/thumb/t-nothing", &[], b"").await;
    assert_eq!(status, 404);
}

#[tokio::test]
async fn an_upload_that_is_not_a_picture_is_not_kept() {
    let address = coordinator().await;
    let token = make_room(address).await;

    let (status, _) = request(
        address,
        "POST",
        "/thumb",
        &[("alavez-room", token.as_str())],
        b"<html><script>alert(1)</script></html>",
    )
    .await;

    assert_eq!(status, 415, "this is not a file host");
}

#[tokio::test]
async fn a_playlist_entry_is_added_by_anybody_and_seen_by_everybody() {
    let address = coordinator().await;
    let token = make_room(address).await;
    let (mut one, _agent_one, _) = member(address, &token).await;
    let (mut two, _agent_two, _) = member(address, &token).await;

    let entry = add(&mut two, film("Akira", "e19d5212c9812cd6", 7_440)).await;

    let seen = until(&mut one, |frame| match frame {
        ServerFrame::PlaylistChanged { details, .. } if !details.is_empty() => {
            Some(details[0].clone())
        }
        _ => None,
    })
    .await;
    assert_eq!(seen.id, entry);
    assert_eq!(seen.title, "Akira");
    assert!(!seen.alignable, "no feature track has arrived yet");
    assert_eq!(seen.holders.len(), 1, "whoever added it holds it exactly");
}

/// Features of something whose loudness never repeats, which is what a correlation can place.
/// A periodic envelope matches almost as well at the wrong lag, and `spfp1` rightly refuses it.
fn track_of(seconds: usize) -> Vec<f32> {
    let mut state = 0x2545_f491_4f6c_dd1d_u64;
    let mut gain = 0.0;
    let pcm: Vec<f32> = (0..seconds * spfp1::SAMPLE_RATE)
        .map(|n| {
            if n % spfp1::FRAME_SIZE == 0 {
                state = state
                    .wrapping_mul(6_364_136_223_846_793_005)
                    .wrapping_add(1_442_695_040_888_963_407);
                gain = 0.05 + 0.95 * ((state >> 40) as f64 / 16_777_216.0);
            }
            let t = n as f64 / spfp1::SAMPLE_RATE as f64;
            ((TAU * 440.0 * t).sin() * gain) as f32
        })
        .collect();
    spfp1::features(&pcm)
}

#[tokio::test]
async fn a_different_copy_is_aligned_by_its_audio_without_the_coordinator_opening_a_file() {
    let address = coordinator().await;
    let token = make_room(address).await;
    let (mut room, _agent, _who) = member(address, &token).await;
    let (mut other, mut other_agent, them) = member(address, &token).await;

    let seconds = 180;
    let entry = add(&mut room, film("La ciudad", "aaaa0000bbbb1111", seconds)).await;

    // The content reference uploads its whole feature track, once (§3).
    let track = track_of(seconds as usize);
    let body: Vec<u8> = track.iter().flat_map(|f| f.to_le_bytes()).collect();
    let (status, _) = request(
        address,
        "POST",
        &format!("/track/{entry}"),
        &[("alavez-room", token.as_str())],
        &body,
    )
    .await;
    assert_eq!(status, 204, "the track is taken");

    // Somebody else has another rip of the same film: same length, different file, and half a
    // minute of logos in front of it.
    say(
        &mut other_agent,
        &ClientFrame::Declare(SourceDeclaration {
            entry: entry.clone(),
            quick_hash: "ffff9999eeee8888".to_string(),
            duration: LocalTicks(seconds * SECOND),
            path: "/films/la-ciudad.1080p.mkv".to_string(),
        }),
    )
    .await;

    let shift = 30_usize;
    let from = shift * spfp1::FRAME_RATE;
    say(
        &mut other_agent,
        &ClientFrame::AlignmentSample {
            entry: entry.clone(),
            local_start: LocalTicks(0),
            features: track[from..from + 30 * spfp1::FRAME_RATE].to_vec(),
        },
    )
    .await;

    let map = until(&mut other, |frame| match frame {
        ServerFrame::EntryChanged { entry } => entry
            .holders
            .iter()
            .find(|h| h.member == them && h.holding == Holding::Aligned)
            .and_then(|h| h.map),
        _ => None,
    })
    .await;

    assert!(
        (map.scale - 1.0).abs() < 1e-6,
        "the same rate: {}",
        map.scale
    );
    let offset = map.offset.0 / SECOND;
    assert!(
        (29..=31).contains(&offset),
        "their copy starts {offset}s into the content, expected about {shift}s"
    );
}

#[tokio::test]
async fn a_feature_track_for_an_entry_that_is_not_there_is_refused() {
    let address = coordinator().await;
    let token = make_room(address).await;
    let (_room, _agent, _who) = member(address, &token).await;

    let body: Vec<u8> = [0.0_f32, 1.0]
        .iter()
        .flat_map(|f| f.to_le_bytes())
        .collect();
    let (status, _) = request(
        address,
        "POST",
        "/track/e-nothing",
        &[("alavez-room", token.as_str())],
        &body,
    )
    .await;
    assert_eq!(status, 404);

    let (status, _) = request(address, "POST", "/track/e-nothing", &[], &body).await;
    assert_eq!(
        status, 400,
        "and without a token there is nothing to look in"
    );
}

#[tokio::test]
async fn the_room_narrates_what_happened_and_relays_what_was_said() {
    let address = coordinator().await;
    let token = make_room(address).await;
    let (mut one, _agent, _) = member(address, &token).await;
    let (mut two, _agent_two, _) = member(address, &token).await;

    say(
        &mut two,
        &ClientFrame::Say {
            text: "me salto ésta".to_string(),
        },
    )
    .await;

    let line = until(&mut one, |frame| match frame {
        ServerFrame::Said { line } if line.from.is_some() => Some(line.clone()),
        _ => None,
    })
    .await;
    assert_eq!(line.text, "me salto ésta");

    say(&mut one, &ClientFrame::Resync).await;
    let chat = until(&mut one, |frame| match frame {
        ServerFrame::Snapshot { snapshot } => Some(snapshot.chat.clone()),
        _ => None,
    })
    .await;
    assert!(
        chat.iter()
            .any(|l| l.text == "room.memberJoined" && l.from.is_none()),
        "the room says what happened, as a key for the clients to translate: {chat:?}"
    );
}

#[tokio::test]
async fn everybody_is_told_to_play_and_the_room_keeps_saying_where_it_is() {
    let address = coordinator().await;
    let token = make_room(address).await;
    let (mut room, _agent, _) = member(address, &token).await;
    let entry = add(&mut room, film("Akira", "e19d5212c9812cd6", 7_440)).await;

    say(
        &mut room,
        &ClientFrame::Play {
            entry: entry.clone(),
            from: Some(ContentTicks(600 * SECOND)),
        },
    )
    .await;

    let (where_, when) = until(&mut room, |frame| match frame {
        ServerFrame::Act(proto::frames::Command::Play { position, at, .. }) => {
            Some((*position, *at))
        }
        _ => None,
    })
    .await;
    assert_eq!(where_, ContentTicks(600 * SECOND));
    assert!(when.0 > 0, "and when to start, on the coordinator's clock");

    // The snapshot agrees with the command, which is the whole of catching up.
    let playback = until(&mut room, |frame| match frame {
        ServerFrame::Snapshot { snapshot } => Some(snapshot.playback.clone()),
        _ => None,
    })
    .await;
    match playback {
        proto::room::Playback::Playing { entry: playing, .. }
        | proto::room::Playback::Waiting { entry: playing, .. } => assert_eq!(playing, entry),
        other => panic!("the room should be on that entry, not {other:?}"),
    }
}

/// Fluency over being in step, set from the page and carried to everybody.
///
/// The switch has to be in the room and not on a command line: nobody opens a terminal to stop
/// their picture jumping, and the person who wants it is watching a film right now with mpv
/// already running. The room does nothing with it -- the player it is about is on that member's
/// own machine, and their agent is what obeys -- but it carries it, because a member nobody is
/// correcting drifts on purpose and a row that drifts on purpose should say so. Otherwise it
/// reads exactly like an agent that has stopped answering.
#[tokio::test]
async fn asking_for_fluency_over_being_in_step_reaches_the_room_and_comes_back_to_everybody() {
    let address = coordinator().await;
    let token = make_room(address).await;
    let (mut room, _agent, me) = member(address, &token).await;
    let (mut other, _their_agent, _) = member(address, &token).await;

    say(&mut room, &ClientFrame::SetSmooth { on: true }).await;

    let seen = until(&mut other, |frame| match frame {
        ServerFrame::MemberChanged { member } if member.id == me => Some(member.smooth),
        _ => None,
    })
    .await;
    assert!(
        seen,
        "everybody's room should hear that this member is left alone"
    );

    // And off again, because somebody who turns it on for one film turns it off for the next.
    say(&mut room, &ClientFrame::SetSmooth { on: false }).await;
    let off = until(&mut other, |frame| match frame {
        ServerFrame::MemberChanged { member } if member.id == me => Some(member.smooth),
        _ => None,
    })
    .await;
    assert!(!off, "it outlived being turned off");
}

#[tokio::test]
async fn what_somebody_will_put_up_with_reaches_the_room_and_comes_back_to_everybody() {
    let address = coordinator().await;
    let token = make_room(address).await;
    let (mut room, _agent, me) = member(address, &token).await;
    let (mut other, _their_agent, _) = member(address, &token).await;

    say(&mut room, &ClientFrame::SetTolerance { ms: Some(1_200) }).await;

    // It is a property of the member, so everybody's room hears about it, not only the asker's.
    let seen = until(&mut other, |frame| match frame {
        ServerFrame::MemberChanged { member } if member.id == me => {
            Some((member.tolerance_ms, member.manual_tolerance_ms))
        }
        _ => None,
    })
    .await;
    assert_eq!(seen, (1_200.0, Some(1_200)));

    // And back again, in one frame, for a room that decides it would rather be exact.
    say(&mut room, &ClientFrame::SetTolerance { ms: None }).await;
    let measured = until(&mut other, |frame| match frame {
        ServerFrame::MemberChanged { member } if member.id == me => {
            Some((member.tolerance_ms, member.manual_tolerance_ms))
        }
        _ => None,
    })
    .await;
    assert_eq!(measured.1, None, "the wish outlived being taken back");
    assert!(
        measured.0 > 0.0,
        "and the measurement is a number, not nothing"
    );
}

#[tokio::test]
async fn a_heartbeat_that_took_a_while_to_arrive_is_not_a_leader_running_late() {
    let address = coordinator().await;
    let token = make_room(address).await;
    let (mut room, mut agent, _) = member(address, &token).await;
    let entry = add(&mut room, film("Stalker", "a1b2c3d4e5f60718", 9_660)).await;

    say(
        &mut room,
        &ClientFrame::Play {
            entry: entry.clone(),
            from: Some(ContentTicks(600 * SECOND)),
        },
    )
    .await;
    let (from, at) = until(&mut room, |frame| match frame {
        ServerFrame::Act(proto::frames::Command::Play { position, at, .. }) => {
            Some((*position, *at))
        }
        _ => None,
    })
    .await;
    let epoch = until(&mut room, |frame| match frame {
        ServerFrame::Snapshot { snapshot } => snapshot.leader.as_ref().map(|l| l.epoch),
        _ => None,
    })
    .await;

    // Long enough that a room anchoring on arrival would be past RESYNC_THRESHOLD. A deadline
    // is the thing under test here, so this one is waited out rather than waited for.
    tokio::time::sleep(Duration::from_millis(600)).await;

    // The leader was exactly where the room said, at exactly the moment the room said it, and
    // says so. Everything between then and now is the link.
    say(
        &mut agent,
        &ClientFrame::Heartbeat {
            epoch,
            entry: entry.clone(),
            position: from,
            is_playing: true,
            at,
        },
    )
    .await;

    // Nothing for a second and a half, through the room's own tick and its snapshots.
    let tugged = tokio::time::timeout(Duration::from_millis(1_500), async {
        loop {
            match next(&mut room).await {
                Some(ServerFrame::Act(proto::frames::Command::Sync { position, .. })) => {
                    return position;
                }
                Some(ServerFrame::Ping) => say(&mut room, &ClientFrame::Pong).await,
                Some(_) => {}
                None => return ContentTicks(0),
            }
        }
    })
    .await;
    assert!(
        tugged.is_err(),
        "the time the frame spent in flight was read as drift and the room was told to chase it: {tugged:?}"
    );
}

#[tokio::test]
async fn asking_for_the_file_dialog_reaches_your_own_agent_and_nobody_else() {
    let address = coordinator().await;
    let token = make_room(address).await;
    let (mut room, mut agent, _) = member(address, &token).await;
    let (mut bystander, mut their_agent, _) = member(address, &token).await;

    say(&mut room, &ClientFrame::PickFiles).await;

    // The agent beside mpv is asked, because it is the only half that touches files.
    let asked = until(&mut agent, |frame| {
        matches!(frame, ServerFrame::Pick).then_some(true)
    })
    .await;
    assert!(
        asked,
        "the agent beside mpv is the half that owns the dialog"
    );

    // Nobody else hears it. A snapshot is the next thing either of them should see.
    say(&mut bystander, &ClientFrame::Resync).await;
    let quiet = until(&mut bystander, |frame| match frame {
        ServerFrame::Snapshot { .. } => Some(true),
        ServerFrame::Pick => Some(false),
        _ => None,
    })
    .await;
    assert!(
        quiet,
        "somebody else's file dialog is none of their business"
    );
    say(&mut their_agent, &ClientFrame::Resync).await;
    let quiet = until(&mut their_agent, |frame| match frame {
        ServerFrame::Snapshot { .. } => Some(true),
        ServerFrame::Pick => Some(false),
        _ => None,
    })
    .await;
    assert!(quiet, "nor somebody else's agent's");
}

#[tokio::test]
async fn somebody_given_a_placeholder_name_can_say_who_they_actually_are() {
    // The bug this closes was visible: a client whose cookie is not honoured joins with no
    // name, is given a placeholder, asks the person who they are, and sends `SetName` — which
    // used to be dropped, so they were called the placeholder for the rest of the evening.
    let address = coordinator().await;
    let token = make_room(address).await;

    let mut socket = open(address).await;
    let who = hello(&mut socket, &token, None, AttachmentKind::Room).await;

    say(
        &mut socket,
        &ClientFrame::SetName {
            name: "  Marco  ".to_string(),
        },
    )
    .await;

    // Announced at once, not only on the next snapshot. Arriving announced them too, under
    // the placeholder, so this waits for the name they chose rather than the first frame about
    // them — and times out, failing, if the rename is dropped as it used to be.
    let named = until(&mut socket, |frame| match frame {
        ServerFrame::MemberChanged { member } if member.id == who && member.name == "Marco" => {
            Some(member.name.clone())
        }
        _ => None,
    })
    .await;
    assert_eq!(named, "Marco", "the name was taken but not trimmed");
}

#[tokio::test]
async fn anybody_may_name_the_room_and_anybody_may_take_the_name_away() {
    let address = coordinator().await;
    let token = make_room(address).await;

    let mut one = open(address).await;
    hello(&mut one, &token, None, AttachmentKind::Room).await;
    let mut two = open(address).await;
    hello(&mut two, &token, None, AttachmentKind::Room).await;

    // The second arrival names it: there is no owner to ask.
    say(
        &mut two,
        &ClientFrame::SetRoomName {
            name: "Noche de cine".to_string(),
        },
    )
    .await;
    let named = until(&mut one, |frame| match frame {
        ServerFrame::Snapshot { snapshot } => snapshot.name.clone(),
        _ => None,
    })
    .await;
    assert_eq!(named, "Noche de cine");

    // And the first takes it away again, which is the same absence of authority.
    say(
        &mut one,
        &ClientFrame::SetRoomName {
            name: String::new(),
        },
    )
    .await;
    let cleared = until(&mut two, |frame| match frame {
        ServerFrame::Snapshot { snapshot } if snapshot.name.is_none() => Some(()),
        _ => None,
    })
    .await;
    assert_eq!(cleared, ());
}

#[tokio::test]
async fn declaring_a_copy_is_answered_to_the_person_who_declared_it() {
    // The frame existed on the wire and nothing ever produced it: every client learned its own
    // standing only by diffing a broadcast about everybody. End to end, over a real socket,
    // because that is where it was missing.
    let address = coordinator().await;
    let token = make_room(address).await;
    let (mut theirs, _their_agent, _them) = member(address, &token).await;
    let (mut mine, _my_agent, me) = member(address, &token).await;

    let entry = add(&mut theirs, film("La ciudad", "aaaa0000bbbb1111", 7_200)).await;

    // The same film, a different rip: same length, another hash.
    say(
        &mut mine,
        &ClientFrame::Declare(SourceDeclaration {
            entry: entry.clone(),
            quick_hash: "ffff9999eeee8888".to_string(),
            duration: LocalTicks(7_200 * SECOND),
            path: "/mine/la-ciudad.mkv".to_string(),
        }),
    )
    .await;

    let holder = until(&mut mine, |frame| match frame {
        ServerFrame::SourceStatus {
            entry: about,
            holder,
        } if about == &entry => Some(holder.clone()),
        _ => None,
    })
    .await;

    assert_eq!(holder.member, me, "it is about this member's copy");
    assert_eq!(holder.holding, Holding::NeedsAlignment);
    assert_eq!(holder.path, "/mine/la-ciudad.mkv");
}

#[tokio::test]
async fn one_caller_cannot_take_every_room_on_the_coordinator() {
    // `Limits::rooms` bounds how many rooms exist. It does not stop a script holding all of
    // them, which is a coordinator that makes no more rooms for anybody until it is restarted.
    // The endpoint takes no token -- it is the one that hands tokens out -- so the count is by
    // address, which is all there is to go on.
    let address = coordinator().await;

    let mut codes = Vec::new();
    for _ in 0..(alavez_server::rate::PER_WINDOW + 2) {
        let (code, _) = request(address, "POST", "/api/rooms", &[], b"").await;
        codes.push(code);
    }

    let made = codes.iter().filter(|&&c| c == 200).count();
    assert_eq!(
        made,
        alavez_server::rate::PER_WINDOW as usize,
        "it makes what the window allows and no more: {codes:?}"
    );
    assert!(
        codes.iter().rev().take(2).all(|&c| c == 429),
        "and says so with a status that means wait, not a status that means broken: {codes:?}"
    );
}
