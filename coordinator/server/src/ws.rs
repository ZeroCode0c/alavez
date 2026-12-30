//! One task per connection: the socket, and nothing else.
//!
//! A connection knows three things — its [`AttachmentId`], the room it is talking to, and how to
//! turn bytes into frames — and it holds no room state whatever. That is what makes a slow
//! client somebody else's problem: it fills its own queue, is dropped, and the room never waits
//! for it (`docs/coordinator.md` §6).
//!
//! Three things are answered here rather than by the room, because none of them is about the
//! room's state:
//!
//! - **the clock**, because a [`ClientFrame::TimeRequest`] wants the moment the question arrived
//!   and the moment it was answered, and sending it round a queue first would be measuring the
//!   queue;
//! - **liveness**, because a yanked cable can leave a socket open for minutes: every connection
//!   is pinged every [`PING`] and closed if it has not ponged within [`SILENCE`] (§8.4). Closing
//!   detaches, detaching recomputes presence, and there is no separate "mark them offline" path
//!   that could be forgotten;
//! - **which room**, because the token has to open one before there is anybody to talk to.

use crate::msg::RoomMsg;
use crate::registry::Registry;
use axum::extract::ws::{Message, WebSocket};
use proto::WireTime;
use proto::frames::{ClientFrame, Rejection, ServerFrame};
use proto::ids::{AttachmentId, AttachmentKind, MemberId, RoomToken};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::mpsc;

/// How long a connection has to say hello before it is closed.
///
/// A socket that has opened and said nothing is either a stray probe or a client in trouble;
/// either way it is holding a connection for nothing.
pub const GREETING: Duration = Duration::from_secs(15);

/// How often every connection is asked whether it is still there.
pub const PING: Duration = Duration::from_secs(10);

/// How long a connection may go without answering before it is closed.
pub const SILENCE: Duration = Duration::from_secs(25);

/// The cookie the room keeps its identity in, which this reads only as a fallback.
///
/// The client normally puts its id in the `Hello` frame, having read its own cookie. Reading
/// the header too costs nothing and means a client that sets the cookie and nothing else is
/// still itself when it comes back.
pub const COOKIE: &str = "alavez.member";

/// The identity a cookie offers for one room, if it offers one for *this* room.
///
/// The value carries the token it was minted under, exactly as the room's own cookie does, so a
/// cookie that becomes visible at a wider path than the room it belongs to is still refused
/// here. Inheriting a stranger's place is the one way a room could lie about who is in it
/// (`docs/coordinator.md` §8.5.2) — though note that the room makes the final decision anyway:
/// an id it has never held is not honoured whoever offers it.
#[must_use]
pub fn member_from_cookie(header: &str, token: &RoomToken) -> Option<MemberId> {
    for part in header.split(';') {
        let Some((name, value)) = part.split_once('=') else {
            continue;
        };
        if name.trim() != COOKIE {
            continue;
        }
        let (for_room, id) = value.trim().split_once(':')?;
        if percent_decode(for_room) != token.as_str() {
            return None;
        }
        let id = percent_decode(id);
        return (!id.is_empty()).then_some(MemberId(id));
    }
    None
}

/// Undoes the escaping a browser applies to a cookie value it wrote with `encodeURIComponent`.
fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
            if let Ok(byte) = u8::from_str_radix(hex, 16) {
                out.push(byte);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_default()
}

/// The coordinator's clock, as the wire carries it.
#[must_use]
pub fn now_on_the_wire() -> WireTime {
    WireTime(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX)),
    )
}

/// Runs one connection until the socket or the room goes.
pub async fn attach(mut socket: WebSocket, registry: Arc<Registry>, cookie: Option<String>) {
    let Some((token, claimed, name, kind)) = greeting(&mut socket).await else {
        return;
    };
    let Some(handle) = registry.lookup(&token) else {
        // The token opens no room: it was never a room, or it is one that has been wiped, and
        // retrying cannot make one exist.
        refuse(&mut socket, Rejection::UnknownRoom).await;
        return;
    };

    let claimed = claimed.or_else(|| {
        cookie
            .as_deref()
            .and_then(|header| member_from_cookie(header, &token))
    });
    let at = registry.attachment();
    let (outbox, inbox) = mpsc::channel(registry.limits().outbox);
    let hello = RoomMsg::Hello {
        at,
        claimed,
        name,
        kind,
        outbox,
    };
    if handle.tx.send(hello).await.is_err() {
        refuse(&mut socket, Rejection::UnknownRoom).await;
        return;
    }

    pump(socket, inbox, &handle.tx, at).await;
    let _ = handle.tx.send(RoomMsg::Detached { at }).await;
}

/// Reads the first frame, which has to be a `Hello`.
async fn greeting(
    socket: &mut WebSocket,
) -> Option<(RoomToken, Option<MemberId>, Option<String>, AttachmentKind)> {
    let first = tokio::time::timeout(GREETING, socket.recv()).await.ok()??;
    let Ok(Message::Text(text)) = first else {
        return None;
    };
    match serde_json::from_str::<ClientFrame>(&text) {
        Ok(ClientFrame::Hello {
            room,
            member,
            kind,
            name,
        }) => Some((room, member, name, kind)),
        _ => None,
    }
}

/// Tells a client why it is not being let in, then closes.
async fn refuse(socket: &mut WebSocket, reason: Rejection) {
    if let Ok(text) = serde_json::to_string(&ServerFrame::Rejected { reason }) {
        let _ = socket.send(Message::Text(text.into())).await;
    }
    let _ = socket.send(Message::Close(None)).await;
}

/// Carries frames both ways until one end goes quiet.
async fn pump(
    mut socket: WebSocket,
    mut inbox: mpsc::Receiver<ServerFrame>,
    room: &mpsc::Sender<RoomMsg>,
    at: AttachmentId,
) {
    let mut ping = tokio::time::interval_at(tokio::time::Instant::now() + PING, PING);
    let mut answered = tokio::time::Instant::now();

    loop {
        tokio::select! {
            outgoing = inbox.recv() => {
                // The room has let go of this connection: it was replaced, or the room is over.
                let Some(frame) = outgoing else { break };
                if send(&mut socket, &frame).await.is_err() {
                    break;
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        let Ok(frame) = serde_json::from_str::<ClientFrame>(&text) else {
                            // Not of this protocol. Dropping it is kinder than closing: a
                            // client one version ahead may be saying something we will
                            // understand next release.
                            continue;
                        };
                        if !handle(&mut socket, frame, room, at, &mut answered).await {
                            break;
                        }
                    }
                    // The wire is JSON text; a binary frame is not of this protocol.
                    Some(Ok(_)) => {}
                    Some(Err(_)) | None => break,
                }
            }
            _ = ping.tick() => {
                if answered.elapsed() >= SILENCE {
                    break;
                }
                if send(&mut socket, &ServerFrame::Ping).await.is_err() {
                    break;
                }
            }
        }
    }
    let _ = socket.send(Message::Close(None)).await;
}

/// Deals with one incoming frame. `false` means the connection is finished.
async fn handle(
    socket: &mut WebSocket,
    frame: ClientFrame,
    room: &mpsc::Sender<RoomMsg>,
    at: AttachmentId,
    answered: &mut tokio::time::Instant,
) -> bool {
    match frame {
        ClientFrame::Pong => {
            *answered = tokio::time::Instant::now();
            true
        }
        ClientFrame::TimeRequest { sent } => {
            let received = now_on_the_wire();
            let reply = ServerFrame::TimeReply {
                sent,
                received,
                replied: now_on_the_wire(),
            };
            send(socket, &reply).await.is_ok()
        }
        other => {
            let leaving = matches!(other, ClientFrame::Leave);
            if room
                .send(RoomMsg::Frame { at, frame: other })
                .await
                .is_err()
            {
                return false;
            }
            // Leaving is deliberate and immediate: there is nothing more to say afterwards, and
            // staying attached would make the roster disagree with the socket.
            !leaving
        }
    }
}

/// Writes one frame.
async fn send(socket: &mut WebSocket, frame: &ServerFrame) -> Result<(), ()> {
    let Ok(text) = serde_json::to_string(frame) else {
        return Err(());
    };
    socket
        .send(Message::Text(text.into()))
        .await
        .map_err(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn token(raw: &str) -> RoomToken {
        RoomToken(raw.to_string())
    }

    #[test]
    fn a_cookie_from_this_room_offers_its_identity() {
        let header = "other=1; alavez.member=t-abc:m-7; another=2";
        assert_eq!(
            member_from_cookie(header, &token("t-abc")),
            Some(MemberId("m-7".to_string()))
        );
    }

    #[test]
    fn a_cookie_from_another_room_offers_nothing() {
        let header = "alavez.member=t-last-night:m-7";
        assert_eq!(member_from_cookie(header, &token("t-abc")), None);
    }

    #[test]
    fn a_cookie_that_says_nothing_useful_is_ignored() {
        assert_eq!(member_from_cookie("", &token("t-abc")), None);
        assert_eq!(member_from_cookie("alavez.member=", &token("t-abc")), None);
        assert_eq!(
            member_from_cookie("alavez.member=t-abc:", &token("t-abc")),
            None
        );
    }

    #[test]
    fn the_browsers_escaping_is_undone() {
        let header = "alavez.member=t%2Dabc:m%2D7";
        assert_eq!(
            member_from_cookie(header, &token("t-abc")),
            Some(MemberId("m-7".to_string()))
        );
    }
}
