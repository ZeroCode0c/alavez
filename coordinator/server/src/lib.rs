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
//! - [`rate`] counts room-making per address, for the one endpoint that takes no token.
//! - [`ids`] mints what must not be guessable, which for a room token is the whole of its
//!   security.
//!
//! # The one frame this crate addresses itself
//!
//! [`proto::Rejection::Superseded`] is about a *connection*, not about a person: the socket it
//! concerns is precisely the one that has just stopped being current. Addressing it to the
//! member would tell the **new** socket it had been replaced, which a client treats as final, so
//! reconnection would break outright. [`core_room::Effect::ToAttachment`] names the socket
//! instead, and that is how it is sent.
//!
//! Everything else that arrives is answered by `core`. [`proto::ClientFrame::SetName`] once was
//! not -- a rename is a decision, and `core` had no way to make one -- and that is now
//! [`core_room::Room::set_name`], not something worked around here.

pub mod align;
pub mod config;
pub mod http;
pub mod ids;
pub mod msg;
pub mod rate;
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
        // With connect info, because the one endpoint that takes no token counts callers by
        // address. Behind a reverse proxy every caller is the proxy: a forwarded header is not
        // read here, since trusting one a caller sets is the same as not counting at all, so an
        // operator who puts this behind a proxy limits room-making there.
        axum::serve(
            self.listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(interrupted())
        .await
    }
}

/// Resolves when the process is asked to stop.
async fn interrupted() {
    let _ = tokio::signal::ctrl_c().await;
}
