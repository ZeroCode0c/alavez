//! What the coordinator was told, and the bounds it keeps itself inside.
//!
//! # Why there are limits at all
//!
//! Every endpoint here is anonymous by design: a room is a link, so there is nobody to
//! authenticate and nothing to authorise (`docs/coordinator.md` §7). That is the model, and it
//! is not weakened here. What *is* bounded is how much memory a stranger can make the process
//! hold: making rooms, uploading representative frames and uploading feature tracks all cost
//! the coordinator memory, and an unbounded anonymous endpoint is a way to fill a machine
//! rather than a way to join a room.
//!
//! These are resource bounds and nothing else. None of them refuses anybody anything they are
//! entitled to, and none of them is an authority over a room: there is no such thing here.

use std::net::SocketAddr;
use std::path::PathBuf;

/// Where the coordinator listens unless told otherwise.
///
/// Loopback, deliberately. A room on a public address is a room anybody who finds the link can
/// join, which [`SECURITY.md`](../../../SECURITY.md) spells out; choosing to publish one should
/// be something somebody typed, not the default.
pub const DEFAULT_BIND: &str = "127.0.0.1:8347";

/// Where the built room is looked for unless told otherwise, from the repository root.
pub const DEFAULT_WEB: &str = "web/dist";

/// And from inside the Cargo workspace, which is where `cargo run -p alavez` starts.
///
/// The room is built to `web/dist` at the root of the repository, one level above the
/// workspace, so the documented way to start the coordinator would otherwise find no room and
/// serve 404s to everybody. Looking in both places is the difference between the command in the
/// README working and the command in the README needing a flag nobody was told about.
pub const DEFAULT_WEB_IN_WORKSPACE: &str = "../web/dist";

/// The first of the two that exists, or the first of them when neither does.
fn default_web() -> PathBuf {
    [DEFAULT_WEB, DEFAULT_WEB_IN_WORKSPACE]
        .into_iter()
        .map(PathBuf::from)
        .find(|candidate| candidate.is_dir())
        .unwrap_or_else(|| PathBuf::from(DEFAULT_WEB))
}

/// How much of the machine a stranger may make this process hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// How many rooms may exist at once.
    pub rooms: usize,
    /// The largest representative frame that will be accepted, in bytes.
    pub thumb_bytes: usize,
    /// How many representative frames the coordinator keeps in all.
    pub thumbs: usize,
    /// How many of them any one room may account for.
    pub thumbs_per_room: usize,
    /// The largest feature track that will be accepted, in bytes. A two-hour film is about
    /// 1.1 MB, so this allows for something much longer than a film.
    pub track_bytes: usize,
    /// How many feature tracks one room keeps. Beyond this an upload is refused rather than
    /// something else being dropped: an entry that already aligns keeps aligning.
    pub tracks_per_room: usize,
    /// The longest alignment sample that will be kept, in feature frames. Thirty seconds is
    /// 1 200; this allows two minutes.
    pub sample_frames: usize,
    /// The largest WebSocket message that will be read, in bytes.
    pub frame_bytes: usize,
    /// How many frames may be queued for one connection before it is dropped.
    ///
    /// A slow or dead client fills its own queue and goes; it never slows the room down, which
    /// is the whole reason connections are separate tasks (`docs/coordinator.md` §6).
    pub outbox: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            rooms: 1_024,
            thumb_bytes: 128 * 1_024,
            thumbs: 2_048,
            thumbs_per_room: 256,
            track_bytes: 8 * 1_024 * 1_024,
            tracks_per_room: 256,
            sample_frames: 4_800,
            frame_bytes: 1_024 * 1_024,
            outbox: 64,
        }
    }
}

/// Everything the process was told on the way in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    /// Where to listen.
    pub bind: SocketAddr,
    /// The directory the built room is served from.
    pub web: PathBuf,
    /// The bounds above.
    pub limits: Limits,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            bind: DEFAULT_BIND.parse().expect("the default address parses"),
            web: default_web(),
            limits: Limits::default(),
        }
    }
}

/// What to do instead of serving, when the arguments said so.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Intent {
    /// Serve, with this configuration.
    Serve(Box<Config>),
    /// Print the usage and stop.
    Usage,
}

/// The usage text, which is also the whole of the documentation of the command line.
pub const USAGE: &str = "\
alavez — the coordinator of a watch party where everybody brings their own copy

Usage: alavez [--bind ADDRESS] [--web DIRECTORY]

  --bind ADDRESS    where to listen (default 127.0.0.1:8347, also ALAVEZ_BIND)
  --web DIRECTORY   the built room to serve (default web/dist or ../web/dist,
                    whichever exists; also ALAVEZ_WEB)
  --help            this

A room is a link and the link is the whole of membership: read SECURITY.md before
binding to anything a stranger can reach.
";

impl Config {
    /// The configuration, from the environment and then the arguments, which win.
    ///
    /// # Errors
    ///
    /// If an argument is unknown, missing its value, or not an address.
    pub fn parse<I: IntoIterator<Item = String>>(args: I) -> Result<Intent, String> {
        let mut config = Self::default();
        if let Ok(bind) = std::env::var("ALAVEZ_BIND") {
            config.bind = bind.parse().map_err(|_| format!("ALAVEZ_BIND: {bind}"))?;
        }
        if let Ok(web) = std::env::var("ALAVEZ_WEB") {
            config.web = PathBuf::from(web);
        }

        let mut args = args.into_iter();
        while let Some(arg) = args.next() {
            match arg.as_str() {
                "--help" | "-h" => return Ok(Intent::Usage),
                "--bind" => {
                    let value = args.next().ok_or("--bind needs an address")?;
                    config.bind = value.parse().map_err(|_| format!("--bind: {value}"))?;
                }
                "--web" => {
                    config.web = PathBuf::from(args.next().ok_or("--web needs a directory")?);
                }
                other => return Err(format!("unknown argument: {other}")),
            }
        }
        Ok(Intent::Serve(Box::new(config)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Result<Intent, String> {
        Config::parse(args.iter().map(|s| (*s).to_string()))
    }

    #[test]
    fn the_arguments_say_where_to_listen_and_what_to_serve() {
        let Ok(Intent::Serve(config)) = parse(&["--bind", "0.0.0.0:9000", "--web", "/srv/room"])
        else {
            panic!("it should serve");
        };
        assert_eq!(config.bind.port(), 9000);
        assert_eq!(config.web, PathBuf::from("/srv/room"));
    }

    #[test]
    fn nonsense_is_refused_rather_than_guessed_at() {
        assert!(parse(&["--bind", "not-an-address"]).is_err());
        assert!(parse(&["--bind"]).is_err());
        assert!(parse(&["--port", "9000"]).is_err());
    }

    #[test]
    fn asking_for_help_serves_nothing() {
        assert_eq!(parse(&["--help"]), Ok(Intent::Usage));
    }

    #[test]
    fn the_room_is_looked_for_where_it_is_built() {
        // Whichever of the two it picks depends on where the tests run from; what must hold is
        // that it is one of them and never something invented.
        let web = Config::default().web;
        assert!(
            web == PathBuf::from(DEFAULT_WEB) || web == PathBuf::from(DEFAULT_WEB_IN_WORKSPACE),
            "the default web directory came out as {}",
            web.display()
        );
    }

    #[test]
    fn the_default_is_loopback() {
        assert!(Config::default().bind.ip().is_loopback(), "see SECURITY.md");
    }
}
