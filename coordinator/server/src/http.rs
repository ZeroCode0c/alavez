//! The HTTP surface: the socket, the two uploads, and the room itself.
//!
//! Almost everything in this protocol is a WebSocket frame. Two things are not, because a frame
//! is the wrong shape for them, and `docs/coordinator.md` §4.1 settles which:
//!
//! | | What | Who |
//! | --- | --- | --- |
//! | `POST /thumb` | a few KB of JPEG, answered with its id | the agent that added the entry |
//! | `GET /thumb/{id}` | the same JPEG | the room, to draw the playlist |
//! | `POST /track/{entry}` | ~1.1 MB of `f32` for a two-hour film | the agent whose copy is that entry's reference |
//!
//! And two more that are not about moving bulk at all: `POST /api/rooms`, which is the one
//! button that makes a room, and `GET /ws`, which is where everything else happens.
//!
//! # What is and is not checked
//!
//! The uploads take a room token, because a room is the only thing in this program that owns
//! anything, and they are refused without one. `GET /thumb/{id}` takes **no** token: the room
//! draws thumbnails in `<img>` tags, which cannot carry a header, so the id itself is the
//! capability — 128 bits of system randomness, minted by [`crate::ids`], and forgotten when the
//! room is wiped.
//!
//! There is no authorisation beyond that, and there is deliberately none to add: anybody
//! holding a room's token may do anything in that room, which is the model
//! ([`SECURITY.md`](../../../SECURITY.md)), not an omission.

use crate::config::Config;
use crate::msg::{RoomMsg, Stored};
use crate::registry::{Refused, Registry};
use crate::{room, ws};
use axum::body::Bytes;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Path, Query, State, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use proto::ids::{EntryId, RoomToken, ThumbnailId};
use serde::{Deserialize, Serialize};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::oneshot;
use tower_http::services::{ServeDir, ServeFile};

/// The header an agent may send its room token in, instead of the `room` query parameter.
///
/// A header keeps the token out of request logs, which matters more here than elsewhere
/// because the token is the whole of membership. The query parameter exists because it is what
/// anything hand-written will reach for.
pub const ROOM_HEADER: &str = "alavez-room";

/// What `POST /api/rooms` answers: a room, and the link that is the whole of joining it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct Made {
    /// Which room was made.
    pub room: String,
    /// Its token. Treat it like a password: anybody holding it is in the room.
    pub token: String,
    /// Where the room lives, which is the invite link's path and nothing more.
    pub path: String,
}

/// What `POST /thumb` answers.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct Kept {
    /// The name the representative frame now goes by, to be put in a `NewEntry`.
    pub thumbnail: String,
}

/// Everything the coordinator serves, over one port.
pub fn router(registry: Arc<Registry>, config: &Config) -> Router {
    let index = config.web.join("index.html");
    // Anything that is not an endpoint is the room: a built static page, with every unknown
    // path falling back to it so that `/n/<token>` — the invite link — opens the room rather
    // than a 404. The directory is configurable because nothing about the coordinator depends
    // on where it was built.
    let files = ServeDir::new(&config.web)
        .append_index_html_on_directories(true)
        .fallback(ServeFile::new(index));

    let track_limit = config.limits.track_bytes;
    let thumb_limit = config.limits.thumb_bytes;

    Router::new()
        .route("/api/rooms", post(make_room))
        .route("/ws", get(socket))
        .route(
            "/thumb",
            post(put_thumb).layer(DefaultBodyLimit::max(thumb_limit)),
        )
        .route("/thumb/{id}", get(get_thumb))
        .route(
            "/track/{entry}",
            post(put_track).layer(DefaultBodyLimit::max(track_limit)),
        )
        .fallback_service(files)
        .with_state(registry)
}

/// The token a request carries, from its header or its query.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Bearer {
    /// The room token, when it came in the query rather than the header.
    #[serde(default)]
    pub room: Option<String>,
}

fn token_of(headers: &HeaderMap, query: &Bearer) -> Option<RoomToken> {
    headers
        .get(ROOM_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
        .or_else(|| query.room.clone())
        .filter(|raw| !raw.is_empty())
        .map(RoomToken)
}

/// Makes a room. One button, no form, nobody to ask.
///
/// The only endpoint that takes no token, because the token is what it hands back -- so it is
/// the whole of this coordinator's anonymous surface, and the one place a count per caller
/// earns its keep (`docs/coordinator.md` §7). [`Limits::rooms`](crate::config::Limits::rooms)
/// bounds how many rooms exist; this bounds who may have them, which is a different question and
/// the one a script answers badly.
async fn make_room(
    State(registry): State<Arc<Registry>>,
    ConnectInfo(from): ConnectInfo<SocketAddr>,
) -> Response {
    if !registry.may_make_room(from.ip(), Instant::now()) {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            "that is a lot of rooms; wait a minute",
        )
            .into_response();
    }
    let Some(invite) = room::create(&registry) else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            "this coordinator is holding as many rooms as it will",
        )
            .into_response();
    };
    Json(Made {
        path: format!("/n/{}", invite.token),
        room: invite.room.0,
        token: invite.token.0,
    })
    .into_response()
}

/// Where a room and an agent attach. The token travels in the `Hello` frame, not in the URL.
async fn socket(
    upgrade: WebSocketUpgrade,
    State(registry): State<Arc<Registry>>,
    headers: HeaderMap,
) -> Response {
    let cookie = headers
        .get(axum::http::header::COOKIE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let limit = registry.limits().frame_bytes;
    upgrade
        .max_message_size(limit)
        .on_upgrade(move |socket| ws::attach(socket, registry, cookie))
}

/// Takes a representative frame and names it.
async fn put_thumb(
    State(registry): State<Arc<Registry>>,
    headers: HeaderMap,
    Query(query): Query<Bearer>,
    body: Bytes,
) -> Response {
    let Some(token) = token_of(&headers, &query) else {
        return (StatusCode::BAD_REQUEST, "no room token").into_response();
    };
    if media_type(&body).is_none() {
        // Only pictures, and only ones this coordinator will label itself. An anonymous
        // endpoint that keeps arbitrary bytes and hands them back is a file host, and one that
        // hands them back as whatever the uploader said they were is worse than that.
        return (StatusCode::UNSUPPORTED_MEDIA_TYPE, "not a picture").into_response();
    }

    match registry.store_thumb(&token, body.to_vec()) {
        Ok(id) => Json(Kept { thumbnail: id.0 }).into_response(),
        Err(Refused::UnknownRoom) => (StatusCode::NOT_FOUND, "no such room").into_response(),
        Err(Refused::TooLarge) => StatusCode::PAYLOAD_TOO_LARGE.into_response(),
        Err(Refused::TooMany) => (
            StatusCode::INSUFFICIENT_STORAGE,
            "this room is keeping as many pictures as it will",
        )
            .into_response(),
    }
}

/// Hands back a representative frame, to be drawn in the playlist.
async fn get_thumb(State(registry): State<Arc<Registry>>, Path(id): Path<String>) -> Response {
    let Some(bytes) = registry.thumb(&ThumbnailId(id)) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let media = media_type(&bytes).unwrap_or("application/octet-stream");
    (
        [
            (axum::http::header::CONTENT_TYPE, media),
            // What was uploaded is a picture because this coordinator looked; saying so and
            // forbidding the browser to guess otherwise is what keeps it a picture.
            (axum::http::header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (axum::http::header::CACHE_CONTROL, "private, max-age=3600"),
        ],
        bytes.to_vec(),
    )
        .into_response()
}

/// What a picture is, by its own first bytes rather than by what the uploader claimed.
fn media_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }
    if bytes.len() > 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

/// Takes the feature track of an entry, which is what makes that entry alignable.
///
/// The body is raw little-endian `f32`, which is what an `ffmpeg -f f32le` pass already
/// produces: about 1.1 MB for a two-hour film, and nothing to parse.
async fn put_track(
    State(registry): State<Arc<Registry>>,
    headers: HeaderMap,
    Path(entry): Path<String>,
    Query(query): Query<Bearer>,
    body: Bytes,
) -> Response {
    let Some(token) = token_of(&headers, &query) else {
        return (StatusCode::BAD_REQUEST, "no room token").into_response();
    };
    let Some(handle) = registry.lookup(&token) else {
        return (StatusCode::NOT_FOUND, "no such room").into_response();
    };
    let Some(features) = features_from(&body) else {
        return (
            StatusCode::BAD_REQUEST,
            "not a whole number of f32 features",
        )
            .into_response();
    };

    let (reply, answer) = oneshot::channel();
    let asked = handle
        .tx
        .send(RoomMsg::Track {
            entry: EntryId(entry),
            features,
            reply,
        })
        .await;
    if asked.is_err() {
        return (StatusCode::NOT_FOUND, "no such room").into_response();
    }

    match answer.await {
        Ok(Stored::Taken) => StatusCode::NO_CONTENT.into_response(),
        Ok(Stored::UnknownEntry) => (StatusCode::NOT_FOUND, "no such entry").into_response(),
        Ok(Stored::TooMany) => (
            StatusCode::INSUFFICIENT_STORAGE,
            "this room is keeping as many feature tracks as it will",
        )
            .into_response(),
        Err(_) => (StatusCode::NOT_FOUND, "no such room").into_response(),
    }
}

/// Little-endian `f32`s, or nothing if the body is not a whole number of them.
fn features_from(body: &[u8]) -> Option<Arc<[f32]>> {
    if body.is_empty() || body.len() % 4 != 0 {
        return None;
    }
    let features: Arc<[f32]> = body
        .chunks_exact(4)
        .map(|four| f32::from_le_bytes([four[0], four[1], four[2], four[3]]))
        .collect();
    features.iter().all(|f| f.is_finite()).then_some(features)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_token_comes_from_the_header_before_the_query() {
        let mut headers = HeaderMap::new();
        headers.insert(ROOM_HEADER, "from-the-header".parse().expect("a value"));
        let query = Bearer {
            room: Some("from-the-query".to_string()),
        };

        assert_eq!(
            token_of(&headers, &query),
            Some(RoomToken("from-the-header".to_string()))
        );
        assert_eq!(
            token_of(&HeaderMap::new(), &query),
            Some(RoomToken("from-the-query".to_string()))
        );
        assert_eq!(token_of(&HeaderMap::new(), &Bearer::default()), None);
    }

    #[test]
    fn a_picture_is_recognised_by_its_own_bytes() {
        assert_eq!(media_type(&[0xff, 0xd8, 0xff, 0xe0]), Some("image/jpeg"));
        assert_eq!(media_type(b"\x89PNG\r\n\x1a\nrest"), Some("image/png"));
        assert_eq!(media_type(b"RIFF\0\0\0\0WEBPVP8 "), Some("image/webp"));
        assert_eq!(media_type(b"<html>hello</html>"), None, "nor anything else");
        assert_eq!(media_type(b""), None);
    }

    #[test]
    fn a_feature_track_is_whole_f32s_or_nothing() {
        let body: Vec<u8> = [1.0_f32, -0.5]
            .iter()
            .flat_map(|f| f.to_le_bytes())
            .collect();
        let features = features_from(&body).expect("two features");
        assert_eq!(&*features, &[1.0, -0.5]);

        assert!(
            features_from(&body[..5]).is_none(),
            "a truncated float is nothing"
        );
        assert!(features_from(&[]).is_none());
        assert!(
            features_from(&f32::NAN.to_le_bytes()).is_none(),
            "a feature track with no number in it would correlate to nonsense"
        );
    }
}
