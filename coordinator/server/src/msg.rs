//! What a room's task is told, and by whom.
//!
//! A room owns its state and nobody else touches it, so everything that wants something from a
//! room says so in a message: a connection that has just arrived, a connection that has read a
//! frame or lost its socket, a correlation that has finished on a blocking thread, an upload
//! that has landed over HTTP. This is the whole of that vocabulary.
//!
//! Each message carries the coordinates it has to be matched against — which connection, which
//! member, which entry — so that a reply which no longer belongs anywhere can be dropped by a
//! `match` arm instead of by a check somebody has to remember to write (`docs/coordinator.md`
//! §5.3 and §8.7).

use proto::SourceMap;
use proto::frames::{ClientFrame, ServerFrame};
use proto::ids::{AttachmentId, AttachmentKind, EntryId, MemberId};
use std::sync::Arc;
use tokio::sync::{mpsc, oneshot};

/// Something a room's task has to deal with.
#[derive(Debug)]
pub enum RoomMsg {
    /// A connection has arrived and said who it believes it is.
    ///
    /// The room decides what that claim is worth: an id it does not hold is replaced with a
    /// fresh one, which is what keeps last night's identity out of tonight's room.
    Hello {
        /// This connection.
        at: AttachmentId,
        /// Who the client says it is, if it says anything.
        claimed: Option<MemberId>,
        /// What to call them if the room has to mint them.
        name: Option<String>,
        /// Which of a member's two connections this is.
        kind: AttachmentKind,
        /// Where to send everything the room says to this connection.
        outbox: mpsc::Sender<ServerFrame>,
    },
    /// A connection has read a frame.
    Frame {
        /// Which connection read it, so a frame from a replaced socket can be dropped.
        at: AttachmentId,
        /// What it said.
        frame: ClientFrame,
    },
    /// A connection is gone. This is not leaving.
    Detached {
        /// Which one.
        at: AttachmentId,
    },
    /// A correlation has finished on a blocking thread.
    Aligned {
        /// Whose copy was measured.
        member: MemberId,
        /// Against which entry's feature track.
        entry: EntryId,
        /// What was measured, or nothing if it could not be.
        found: Option<(SourceMap, f64)>,
    },
    /// A feature track has been uploaded for an entry.
    Track {
        /// Which entry it describes.
        entry: EntryId,
        /// The features themselves, on the content reference's own time grid.
        features: Arc<[f32]>,
        /// How it went.
        reply: oneshot::Sender<Stored>,
    },
}

/// What became of an uploaded feature track.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stored {
    /// Kept. The entry is alignable from now on and anybody waiting is measured.
    Taken,
    /// There is no such entry in this room, or there no longer is.
    UnknownEntry,
    /// This room is already keeping as many tracks as it will.
    TooMany,
}
