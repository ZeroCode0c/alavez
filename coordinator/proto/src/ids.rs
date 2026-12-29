//! The names things go by on the wire.
//!
//! Every identifier is its own type. They are all opaque strings underneath, and making them
//! distinct costs nothing and stops a room id from being passed where an entry id belongs.

use serde::{Deserialize, Serialize};
use std::fmt;

macro_rules! opaque_id {
    ($(#[$doc:meta])* $name:ident) => {
        $(#[$doc])*
        #[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
        #[serde(transparent)]
        pub struct $name(pub String);

        impl $name {
            /// Borrows it as a string.
            #[must_use]
            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }

        impl From<String> for $name {
            fn from(s: String) -> Self {
                Self(s)
            }
        }
    };
}

opaque_id! {
    /// A room. It appears in the invite link next to the token.
    RoomId
}

opaque_id! {
    /// The bearer of a room: holding it is the whole of membership.
    ///
    /// Treat it like a password. There is nothing else to check and nothing to revoke.
    RoomToken
}

opaque_id! {
    /// A person in a room, minted once on their first join and kept by their clients.
    ///
    /// A person is not a connection: the room in the browser and the agent beside mpv are two
    /// attachments of one `MemberId`. See section 8 of `docs/coordinator.md`.
    MemberId
}

opaque_id! {
    /// One playlist entry.
    EntryId
}

opaque_id! {
    /// A representative frame, fetched over HTTP from the coordinator that was given it.
    ThumbnailId
}

/// A connection belonging to a member. A new one is minted per connection and never reused,
/// so a frame that arrives from a socket the member has already replaced can be dropped.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct AttachmentId(pub u64);

/// Which of a member's two connections this is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub enum AttachmentKind {
    /// The room in a browser: it shows the playlist and sends what the person asks for.
    Room,
    /// The local agent beside mpv: it holds the files and plays them.
    Agent,
}

/// Which election a leader was chosen in. A heartbeat from an older one is ignored.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Epoch(pub u64);

/// A moment, as milliseconds since the Unix epoch in UTC.
///
/// The wire carries no local time and no time zones. Members convert with their own clock
/// offset, which their time sync keeps up to date.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct WireTime(pub i64);
