//! Minting the names of things, and why some of them have to be unguessable.
//!
//! A room token *is* the membership: anybody holding it is in the room and there is nothing
//! else to check, which [`SECURITY.md`](../../../SECURITY.md) says plainly. So the only
//! defence a room has against somebody who was never invited is that the token cannot be
//! guessed, and that makes the quality of this module's randomness a security property rather
//! than a convenience. Everything here comes from the system's random source; nothing is
//! derived from a clock, a counter or a hash of anything.
//!
//! Room ids are minted the same way for the same reason — a guessable id plus a guessable
//! token is two thirds of a link — and member, entry and thumbnail ids are minted the same way
//! because a thumbnail is fetched by its id alone, without a token (§4.1), and so has to be a
//! capability in its own right.
//!
//! [`AttachmentId`] is the one name that is **not** random: it only has to be unique and never
//! reused, so that a frame from a socket its member has already replaced can be told apart and
//! dropped (`docs/coordinator.md` §8.7). A counter does that exactly.

use proto::ids::{AttachmentId, EntryId, MemberId, RoomId, RoomToken, ThumbnailId};
use std::sync::atomic::{AtomicU64, Ordering};

/// How many random bytes go into every minted name.
///
/// Sixteen bytes is 128 bits, which is the usual floor for something nobody may guess and
/// leaves no reason to think about birthday collisions across the rooms one coordinator holds.
const ENTROPY: usize = 16;

/// Hexadecimal of `ENTROPY` bytes from the system random source.
///
/// # Panics
///
/// If the system has no random source. A coordinator that cannot mint an unguessable token
/// cannot keep a room private, so there is nothing sensible to carry on with.
fn random_hex() -> String {
    let mut bytes = [0_u8; ENTROPY];
    getrandom::fill(&mut bytes).expect("the system random source");
    let mut out = String::with_capacity(ENTROPY * 2);
    for byte in bytes {
        out.push(char::from_digit(u32::from(byte >> 4), 16).unwrap_or('0'));
        out.push(char::from_digit(u32::from(byte & 0x0f), 16).unwrap_or('0'));
    }
    out
}

/// A fresh room id.
///
/// # Panics
///
/// If the system has no random source.
#[must_use]
pub fn room() -> RoomId {
    RoomId(format!("r-{}", random_hex()))
}

/// A fresh room token: the whole of membership, so unguessable by construction.
///
/// # Panics
///
/// If the system has no random source.
#[must_use]
pub fn token() -> RoomToken {
    RoomToken(random_hex())
}

/// A fresh member id, for somebody this room has not heard of before.
///
/// # Panics
///
/// If the system has no random source.
#[must_use]
pub fn member() -> MemberId {
    MemberId(format!("m-{}", random_hex()))
}

/// A fresh playlist entry id.
///
/// # Panics
///
/// If the system has no random source.
#[must_use]
pub fn entry() -> EntryId {
    EntryId(format!("e-{}", random_hex()))
}

/// A fresh thumbnail id, which is fetched without a token and so stands alone.
///
/// # Panics
///
/// If the system has no random source.
#[must_use]
pub fn thumbnail() -> ThumbnailId {
    ThumbnailId(format!("t-{}", random_hex()))
}

/// The source of [`AttachmentId`]s, one per connection for the life of the process.
///
/// It is shared by every room, which costs nothing and means an id is unique across the whole
/// coordinator rather than only within one room.
#[derive(Debug, Default)]
pub struct Attachments {
    next: AtomicU64,
}

impl Attachments {
    /// A counter that has issued nothing yet.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            next: AtomicU64::new(1),
        }
    }

    /// The next connection's id. Never the same one twice.
    pub fn next(&self) -> AttachmentId {
        AttachmentId(self.next.fetch_add(1, Ordering::Relaxed))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn a_token_is_long_and_never_the_same_twice() {
        let mut seen = HashSet::new();
        for _ in 0..64 {
            let minted = token();
            assert_eq!(minted.as_str().len(), ENTROPY * 2);
            assert!(minted.as_str().chars().all(|c| c.is_ascii_hexdigit()));
            assert!(seen.insert(minted), "a token was minted twice");
        }
    }

    #[test]
    fn the_kinds_of_name_cannot_be_mistaken_for_each_other() {
        assert!(room().as_str().starts_with("r-"));
        assert!(member().as_str().starts_with("m-"));
        assert!(entry().as_str().starts_with("e-"));
        assert!(thumbnail().as_str().starts_with("t-"));
    }

    #[test]
    fn an_attachment_id_is_never_reused() {
        let ids = Attachments::new();
        let first = ids.next();
        let second = ids.next();
        assert_ne!(first, second);
        assert!(second.0 > first.0);
    }
}
