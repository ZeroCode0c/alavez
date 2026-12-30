//! How often one address may make rooms.
//!
//! `POST /api/rooms` is the only endpoint that takes no token: it has to be, because the token
//! is what it hands back. Everything else on this coordinator is reachable only by somebody who
//! already holds one. So this is the whole of the anonymous surface, and making a room allocates
//! a task and an id that nobody has to come back for — `docs/coordinator.md` §7 says rate
//! limiting survives here for exactly that reason.
//!
//! [`Limits::rooms`](crate::config::Limits::rooms) already caps how many rooms exist at once,
//! which bounds the memory. It does not stop one caller taking every slot: without this, a
//! script can hold all of them in about a second and nobody else gets a room until the process
//! is restarted. A cap says how much there is; this says who may have it.
//!
//! # Why a fixed window and not a token bucket
//!
//! A person makes a room, sends the link, and watches a film. They do not make a second one a
//! minute later, so there is nothing to smooth: the only thing being told apart here is one
//! person from a loop, and those differ by three orders of magnitude. A window of counts is a
//! `HashMap` and two comparisons; it needs no refill arithmetic and no per-caller timer.
//!
//! # What this is not
//!
//! It is not protection for a room. Anybody holding a room's token is a member, with no
//! authority above them and none below — that is the model, and `SECURITY.md` says so plainly.
//! This is only about the door nobody needs a key for.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How long one window lasts.
pub const WINDOW: Duration = Duration::from_secs(60);

/// How many rooms one address may make within a window.
///
/// Generous on purpose: a household behind one address can make a room each, several times
/// over, and never meet this. A loop meets it immediately.
pub const PER_WINDOW: u32 = 10;

/// How many addresses are remembered at once.
///
/// Past this the oldest windows are forgotten rather than the newest refused: forgetting lets
/// somebody through who should have waited, which is a smaller wrong than a coordinator that
/// stops making rooms because its bookkeeping is full.
const TRACKED: usize = 4_096;

#[derive(Debug, Clone, Copy)]
struct Window {
    began: Instant,
    made: u32,
}

/// Counts room-making per address.
#[derive(Debug)]
pub struct Rooms {
    windows: Mutex<HashMap<IpAddr, Window>>,
    per_window: u32,
    window: Duration,
}

impl Default for Rooms {
    fn default() -> Self {
        Self::new(PER_WINDOW, WINDOW)
    }
}

impl Rooms {
    /// A counter with its own bounds, for the tests that need to meet them quickly.
    #[must_use]
    pub fn new(per_window: u32, window: Duration) -> Self {
        Self {
            windows: Mutex::new(HashMap::new()),
            per_window,
            window,
        }
    }

    /// Whether this address may make a room now, counting it if so.
    ///
    /// The lock is held for a lookup and an increment, which is the same discipline as the
    /// registry's: long enough to touch a map and no longer.
    pub fn allow(&self, who: IpAddr, now: Instant) -> bool {
        let Ok(mut windows) = self.windows.lock() else {
            // A poisoned lock means another thread panicked holding it. Refusing every room
            // from here on would be a worse outcome than letting them through uncounted: the
            // `rooms` cap still bounds what can be taken.
            return true;
        };

        if windows.len() >= TRACKED {
            windows.retain(|_, w| now.duration_since(w.began) < self.window);
            // Still full, and all of it current: forget the lot rather than refuse everybody.
            if windows.len() >= TRACKED {
                windows.clear();
            }
        }

        let window = windows.entry(who).or_insert(Window {
            began: now,
            made: 0,
        });
        if now.duration_since(window.began) >= self.window {
            *window = Window {
                began: now,
                made: 0,
            };
        }
        if window.made >= self.per_window {
            return false;
        }
        window.made += 1;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    fn address(last: u8) -> IpAddr {
        IpAddr::V4(Ipv4Addr::new(10, 0, 0, last))
    }

    #[test]
    fn a_person_making_a_room_never_meets_this() {
        let rooms = Rooms::default();
        let now = Instant::now();
        // Three rooms in an evening, which is more than anybody makes.
        for minutes in [0, 40, 95] {
            assert!(rooms.allow(address(1), now + Duration::from_secs(minutes * 60)));
        }
    }

    #[test]
    fn a_loop_meets_it_at_once_and_is_let_go_of_a_window_later() {
        let rooms = Rooms::new(3, Duration::from_secs(60));
        let now = Instant::now();
        for _ in 0..3 {
            assert!(rooms.allow(address(1), now));
        }
        assert!(!rooms.allow(address(1), now), "the fourth is refused");
        assert!(
            !rooms.allow(address(1), now + Duration::from_secs(59)),
            "and so is one a second before the window is out"
        );
        assert!(
            rooms.allow(address(1), now + Duration::from_secs(60)),
            "the window is fixed, so it ends whether or not they stopped asking"
        );
    }

    #[test]
    fn one_address_filling_its_window_says_nothing_about_another() {
        // The whole point: a coordinator that stops making rooms for everybody because one
        // caller was greedy has answered the cap's question, not this one's.
        let rooms = Rooms::new(2, Duration::from_secs(60));
        let now = Instant::now();
        assert!(rooms.allow(address(1), now));
        assert!(rooms.allow(address(1), now));
        assert!(!rooms.allow(address(1), now));
        assert!(rooms.allow(address(2), now), "somebody else is unaffected");
    }

    #[test]
    fn more_addresses_than_it_remembers_let_rooms_through_rather_than_stopping_them() {
        let rooms = Rooms::new(1, Duration::from_secs(60));
        let now = Instant::now();
        for i in 0..=u8::MAX {
            for j in 0..=u8::MAX {
                let who = IpAddr::V4(Ipv4Addr::new(10, 0, j, i));
                rooms.allow(who, now);
            }
        }
        // Having forgotten, it counts this one from scratch; what it must not do is refuse it
        // because its own bookkeeping ran out of room.
        assert!(rooms.allow(address(7), now));
    }
}
