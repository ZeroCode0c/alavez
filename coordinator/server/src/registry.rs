//! The one thing that is shared, and the only lock in the coordinator.
//!
//! Everything else is owned by exactly one task: a room owns its state, a connection owns its
//! socket. What cannot be is the map from a room token to the room's inbox, because every
//! arriving connection has to find a room it knows nothing about yet. So that map is here,
//! behind a lock that is held long enough to clone a sender out and no longer —
//! `docs/coordinator.md` §6.
//!
//! Representative frames live here too, for one reason: they are fetched by id alone, with no
//! token and no room in the path (§4.1), because the room draws them in `<img>` tags that
//! cannot carry a header. Hunting for one in every room's task would mean asking every room, so
//! the frames sit beside the registry and are dropped along with the room that holds them.
//!
//! Feature tracks, by contrast, are only ever read by a correlation the room asked for, so they
//! stay inside the room's own task where nothing has to reach for them.

use crate::config::Limits;
use crate::ids;
use crate::msg::RoomMsg;
use crate::rate;
use proto::ids::{RoomId, RoomToken, ThumbnailId};
use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use tokio::sync::mpsc;

/// How to reach one room.
#[derive(Debug, Clone)]
pub struct Handle {
    /// Which room it is. The token is not carried here: it is the key, and a token is a
    /// password that has no business being copied around.
    pub id: RoomId,
    /// Its inbox. Cloned out of the registry; the lock is released before anything is sent.
    pub tx: mpsc::Sender<RoomMsg>,
}

/// A representative frame somebody uploaded.
#[derive(Debug, Clone)]
struct Thumb {
    room: RoomId,
    bytes: Arc<[u8]>,
}

/// Why a representative frame was not taken.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    /// The token opens no room.
    UnknownRoom,
    /// It is larger than [`Limits::thumb_bytes`].
    TooLarge,
    /// This room, or the coordinator, is holding as many as it will.
    TooMany,
}

/// Every room this coordinator holds.
#[derive(Debug)]
pub struct Registry {
    rooms: RwLock<HashMap<RoomToken, Handle>>,
    thumbs: RwLock<HashMap<ThumbnailId, Thumb>>,
    attachments: ids::Attachments,
    limits: Limits,
    /// How often one address may make rooms. Here because this is the shared place, not
    /// because the registry has an opinion about it.
    make_rate: rate::Rooms,
}

impl Registry {
    /// An empty registry.
    #[must_use]
    pub fn new(limits: Limits) -> Self {
        Self {
            rooms: RwLock::new(HashMap::new()),
            thumbs: RwLock::new(HashMap::new()),
            attachments: ids::Attachments::new(),
            limits,
            make_rate: rate::Rooms::default(),
        }
    }

    /// Whether this address may make a room now, counting it if so.
    ///
    /// Asked before a room is made, never afterwards: the point is to not make it.
    pub fn may_make_room(&self, who: std::net::IpAddr, now: std::time::Instant) -> bool {
        self.make_rate.allow(who, now)
    }

    /// The bounds it was built with.
    #[must_use]
    pub fn limits(&self) -> &Limits {
        &self.limits
    }

    /// The id for the next connection.
    #[must_use]
    pub fn attachment(&self) -> proto::ids::AttachmentId {
        self.attachments.next()
    }

    /// How to reach the room this token opens, if it opens one.
    ///
    /// A token for a room that has been wiped opens nothing, which is what makes last night's
    /// link useless (`docs/coordinator.md` §8.5.2).
    #[must_use]
    pub fn lookup(&self, token: &RoomToken) -> Option<Handle> {
        read(&self.rooms).get(token).cloned()
    }

    /// How many rooms exist.
    #[must_use]
    pub fn rooms(&self) -> usize {
        read(&self.rooms).len()
    }

    /// Takes a room into the registry, unless the coordinator is already holding as many as it
    /// will. Says whether it was taken.
    pub fn insert(&self, token: RoomToken, handle: Handle) -> bool {
        let mut rooms = write(&self.rooms);
        if rooms.len() >= self.limits.rooms {
            return false;
        }
        rooms.insert(token, handle);
        true
    }

    /// Forgets a room: its token stops opening anything and its representative frames go with
    /// it.
    ///
    /// This is [`core_room::Effect::Wipe`] carried out. After it the link is for a room that
    /// does not exist, and an id minted in it is an id no room has ever heard of.
    pub fn wipe(&self, token: &RoomToken) {
        let gone = write(&self.rooms).remove(token);
        let Some(handle) = gone else { return };
        write(&self.thumbs).retain(|_, thumb| thumb.room != handle.id);
    }

    /// Keeps a representative frame for a room and names it.
    ///
    /// # Errors
    ///
    /// If the token opens no room, the frame is larger than [`Limits::thumb_bytes`], or there
    /// is no room left for another.
    pub fn store_thumb(&self, token: &RoomToken, bytes: Vec<u8>) -> Result<ThumbnailId, Refused> {
        if bytes.len() > self.limits.thumb_bytes {
            return Err(Refused::TooLarge);
        }
        let room = self.lookup(token).ok_or(Refused::UnknownRoom)?.id;

        let mut thumbs = write(&self.thumbs);
        let mine = thumbs.values().filter(|t| t.room == room).count();
        if thumbs.len() >= self.limits.thumbs || mine >= self.limits.thumbs_per_room {
            return Err(Refused::TooMany);
        }
        let id = ids::thumbnail();
        thumbs.insert(
            id.clone(),
            Thumb {
                room,
                bytes: bytes.into(),
            },
        );
        Ok(id)
    }

    /// A representative frame, by the id it was given.
    ///
    /// No token is asked for, because an `<img>` cannot send one. The id is 128 bits of system
    /// randomness, so it is the capability: see [`crate::ids`].
    #[must_use]
    pub fn thumb(&self, id: &ThumbnailId) -> Option<Arc<[u8]>> {
        read(&self.thumbs).get(id).map(|t| t.bytes.clone())
    }
}

/// Reads through a poisoned lock rather than panicking on behalf of a dead task.
///
/// A panic in some other task says nothing about whether this map is still usable — it is a
/// `HashMap` of senders and byte buffers, not a half-applied transaction — and a room full of
/// people should not end because an unrelated connection fell over.
fn read<T>(lock: &RwLock<T>) -> std::sync::RwLockReadGuard<'_, T> {
    lock.read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn write<T>(lock: &RwLock<T>) -> std::sync::RwLockWriteGuard<'_, T> {
    lock.write()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn registry() -> Registry {
        Registry::new(Limits::default())
    }

    fn handle(id: RoomId) -> (Handle, mpsc::Receiver<RoomMsg>) {
        let (tx, rx) = mpsc::channel(4);
        (Handle { id, tx }, rx)
    }

    #[test]
    fn a_token_opens_its_room_and_nothing_else() {
        let registry = registry();
        let token = ids::token();
        let (handle, _rx) = handle(ids::room());
        assert!(registry.insert(token.clone(), handle));

        assert!(registry.lookup(&token).is_some());
        assert!(
            registry.lookup(&ids::token()).is_none(),
            "another token opens nothing"
        );
    }

    #[test]
    fn a_wiped_room_takes_its_link_and_its_frames_with_it() {
        let registry = registry();
        let token = ids::token();
        let (handle, _rx) = handle(ids::room());
        registry.insert(token.clone(), handle);
        let thumb = registry
            .store_thumb(&token, vec![0xff; 32])
            .expect("stored");
        assert!(registry.thumb(&thumb).is_some());

        registry.wipe(&token);

        assert!(
            registry.lookup(&token).is_none(),
            "last night's link opens nothing"
        );
        assert!(
            registry.thumb(&thumb).is_none(),
            "and keeps nothing of the evening"
        );
    }

    #[test]
    fn a_frame_for_no_room_is_not_kept() {
        let registry = registry();
        assert_eq!(
            registry.store_thumb(&ids::token(), vec![1, 2, 3]),
            Err(Refused::UnknownRoom)
        );
    }

    #[test]
    fn a_stranger_cannot_fill_the_machine_with_frames() {
        let limits = Limits {
            thumb_bytes: 8,
            thumbs_per_room: 2,
            ..Limits::default()
        };
        let registry = Registry::new(limits);
        let token = ids::token();
        let (handle, _rx) = handle(ids::room());
        registry.insert(token.clone(), handle);

        assert_eq!(
            registry.store_thumb(&token, vec![0; 9]),
            Err(Refused::TooLarge)
        );
        registry.store_thumb(&token, vec![0; 8]).expect("the first");
        registry
            .store_thumb(&token, vec![0; 8])
            .expect("the second");
        assert_eq!(
            registry.store_thumb(&token, vec![0; 8]),
            Err(Refused::TooMany)
        );
    }

    #[test]
    fn there_is_a_ceiling_on_rooms() {
        let registry = Registry::new(Limits {
            rooms: 1,
            ..Limits::default()
        });
        let (first, _a) = handle(ids::room());
        let (second, _b) = handle(ids::room());

        assert!(registry.insert(ids::token(), first));
        assert!(
            !registry.insert(ids::token(), second),
            "the machine has a size"
        );
        assert_eq!(registry.rooms(), 1);
    }
}
