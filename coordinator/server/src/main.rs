//! The coordinator, as a command.
//!
//! It opens one port, holds rooms in memory, serves the built room beside them, and never opens
//! a media file. A room is a link and the link is the whole of membership, so read
//! [`SECURITY.md`](../../../SECURITY.md) before binding it to an address a stranger can reach.

use alavez_server::config::{Config, Intent, USAGE};

#[tokio::main]
async fn main() -> std::process::ExitCode {
    let intent = match Config::parse(std::env::args().skip(1)) {
        Ok(intent) => intent,
        Err(complaint) => {
            eprintln!("alavez: {complaint}\n\n{USAGE}");
            return std::process::ExitCode::from(2);
        }
    };

    let Intent::Serve(config) = intent else {
        print!("{USAGE}");
        return std::process::ExitCode::SUCCESS;
    };

    if !config.web.is_dir() {
        // Say where it actually looked. A relative default read against the wrong working
        // directory is the one way this goes wrong, and it is invisible unless it is spelled out.
        let looked = std::path::absolute(&config.web).unwrap_or_else(|_| config.web.clone());
        eprintln!(
            "alavez: {} is not a directory, so there is no room to serve; \
             the endpoints work regardless",
            looked.display()
        );
    }

    let listening = match alavez_server::listen(*config).await {
        Ok(listening) => listening,
        Err(why) => {
            eprintln!("alavez: cannot listen: {why}");
            return std::process::ExitCode::FAILURE;
        }
    };

    eprintln!("alavez: listening on http://{}", listening.address);
    if let Err(why) = listening.serve().await {
        eprintln!("alavez: stopped: {why}");
        return std::process::ExitCode::FAILURE;
    }
    std::process::ExitCode::SUCCESS
}
