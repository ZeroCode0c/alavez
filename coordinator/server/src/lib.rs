//! The coordinator: sockets, timers and threads around a state machine that owns the decisions.
//!
//! **This crate moves bytes and owns nothing.** Every decision in `alavez` is in `core`, and the
//! point of keeping it there is that there is then one place to read and one place to change.
//! What is here is the part that cannot be pure: a listener, a task per room, a task per
//! connection, two timers, a thread pool for the correlator, and the directory the built room is
//! served from.
//!
//! ```text
//!   WS connection ──┐                      ┌──────────────────────┐
//!   WS connection ──┤  mpsc::Sender        │ room task owns Room  │
//!   HTTP upload   ──┤  <RoomMsg>      ───► │  select! {           │
//!   spawn_blocking ─┘                      │    msg, tick, snapshot
//!                                          │  }                   │
//!                     ◄── mpsc::Sender<ServerFrame>, one per connection
//! ```
//!
//! - [`room`] is the task: one per room, owning its [`core_room::Room`], carrying out the
//!   [`core_room::Effect`]s it returns and calling it on a timer.
//! - [`ws`] is one connection: the wire in both directions, the clock, and liveness.
//! - [`http`] is the rest of the surface: the two uploads of §4.1, the one button that makes a
//!   room, and the built room itself.
//! - [`registry`] is the only thing that is shared, and the only lock.
//! - [`align`] is the arithmetic that turns a correlation into a mapping, off the room's task.
//! - [`ids`] mints what must not be guessable, which for a room token is the whole of its
//!   security.
//!
//! # What this crate could not carry out
//!
//! Two notes, kept here rather than in a commit message, because anybody wiring a client against
//! this will meet both:
//!
//! - **[`proto::ClientFrame::SetName`] is dropped.** `core` has no way to rename a member:
//!   [`core_room::Member::rename`] exists but [`core_room::Room`] exposes its roster only by
//!   shared reference, so a server cannot reach it. Renaming would be a decision and decisions
//!   belong in `core`, so this is left undone rather than worked around here. Names still arrive
//!   with `Hello`.
//! - **[`proto::Rejection::Superseded`] is routed by this crate, not by the effect.**
//!   [`core_room::Effect::ToMember`] addresses a person, and a person's connections are
//!   whichever are current — but the connection this concerns is precisely the one that has just
//!   stopped being current. Sending it where the effect says would tell the *new* socket it had
//!   been replaced, which is the opposite of what happened, so [`room`] notes which connection is
//!   about to be displaced and sends it there. An `Effect::ToAttachment` would make this exact.

pub mod align;
pub mod config;
pub mod http;
pub mod ids;
pub mod msg;
pub mod registry;
pub mod room;
pub mod ws;

use crate::config::Config;
use crate::registry::Registry;
use std::net::SocketAddr;
use std::sync::Arc;

/// A coordinator that has a port and has not started answering on it yet.
///
/// Listening and serving are separate so that a test can learn the address of a port the
/// operating system chose, which is the only way to run a real socket test without picking a
/// number and hoping.
#[derive(Debug)]
pub struct Listening {
    /// Where it is actually listening, which is not what was asked for when port 0 was.
    pub address: SocketAddr,
    listener: tokio::net::TcpListener,
    registry: Arc<Registry>,
    config: Config,
}

/// Takes the port.
///
/// # Errors
///
/// If the address cannot be bound.
pub async fn listen(config: Config) -> std::io::Result<Listening> {
    let listener = tokio::net::TcpListener::bind(config.bind).await?;
    Ok(Listening {
        address: listener.local_addr()?,
        listener,
        registry: Arc::new(Registry::new(config.limits)),
        config,
    })
}

impl Listening {
    /// Every room this coordinator holds.
    #[must_use]
    pub fn registry(&self) -> &Arc<Registry> {
        &self.registry
    }

    /// Answers until the process is interrupted.
    ///
    /// # Errors
    ///
    /// If the listener fails.
    pub async fn serve(self) -> std::io::Result<()> {
        let router = http::router(Arc::clone(&self.registry), &self.config);
        axum::serve(self.listener, router)
            .with_graceful_shutdown(interrupted())
            .await
    }
}

/// Resolves when the process is asked to stop.
async fn interrupted() {
    let _ = tokio::signal::ctrl_c().await;
}
