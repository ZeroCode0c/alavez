# alavez

**English** · [Español](README.es.md)

[![CI](https://github.com/ZeroCode0c/alavez/actions/workflows/ci.yml/badge.svg)](https://github.com/ZeroCode0c/alavez/actions/workflows/ci.yml)
[![Rust](https://img.shields.io/badge/rust-1.85%2B-b7410e)](https://www.rust-lang.org)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**Watch a film together when everybody already has their own copy.** No server library, no
streaming, no accounts: the room keeps everyone's player on the same frame, even when your
copies are different rips at different frame rates.

> **Status: early, but it runs.** Two agents, two mpv and the **real coordinator** have been
> driven end to end on one machine, and the part this exists for works: a rip with two seconds
> of black in front of it was measured, from audio alone, to within a millisecond, and a PAL
> speedup was identified as exactly 25/23.976 — neither of them declared, both of them worked
> out. Both players then landed on the same moment of the same film. What has never been
> exercised is the room in a browser against several real machines, and there is still no
> release and no binary — install it from this repository. Watch the changelog.

- **Your file, your player.** Each person plays their own copy from their own disk in mpv.
  The network carries timing and a few kilobytes of audio fingerprints — never video.
- **Different copies still line up.** Two rips of the same film are matched by correlating
  their audio, which recovers both the offset and the frame-rate scale between them.
- **No bureaucracy.** A room is a link. No accounts, no owner, no permissions: anybody in
  the room can add, reorder, remove, play and invite. [Read what that costs](PHILOSOPHY.md#zero-bureaucracy-and-what-it-costs).
- **Nothing to fill in.** The only text field is the chat. Titles, durations, hashes,
  thumbnails, paths and alignment are all deduced from the files you pick.
- **Nobody blocks anybody.** A playlist plays whether or not everyone has everything in it.

## How it fits together

Three pieces in one repository, released together:

| Piece | What it does | Language |
| --- | --- | --- |
| [`coordinator/`](coordinator) | Holds the rooms, elects whose clock the room follows, correlates audio into offsets, fans out over WebSocket. Never opens a media file. | Rust |
| [`agent/`](agent) | Runs on each machine: knows the files and their paths, hashes them, extracts the fingerprints and the thumbnail, launches mpv and obeys the room. | TypeScript |
| [`web/`](web) | The room: playlist, availability, chat, invitations. Served by the coordinator. Not a player. | — |

## Install

With Nix, from this repository:

```sh
# The coordinator, with the room served from inside it. One port, no media.
nix run github:ZeroCode0c/alavez

# The local half: the files, mpv, and nothing it decides.
nix run github:ZeroCode0c/alavez#agent -- watch <invite link> --file <your copy>
```

**Where the first link comes from.** Open the coordinator's own address —
`http://127.0.0.1:8347` by default — and press *Make a room*. The address it sends you to is
the invitation: give it to the people you are watching with, and point each agent at it.
Joining is that link and nothing else; there is no second thing to set up.

**Without opening a terminal.** Once the agent package is installed it registers itself for
`alavez://` links, and the room's *Open in mpv* button hands the room over to it. The command
is still printed underneath the button, because a scheme that nothing on the machine has
claimed does nothing at all and says nothing about it.

On NixOS, as a service:

```nix
{
  inputs.alavez.url = "github:ZeroCode0c/alavez";

  # in your configuration
  imports = [ inputs.alavez.nixosModules.default ];
  services.alavez.enable = true;          # 127.0.0.1:8347 by default, deliberately
  environment.systemPackages = [ inputs.alavez.packages.${system}.alavez-agent ];
}
```

**When a night goes wrong.** The agent writes every run to
`~/.local/state/alavez/agent.log` (`$XDG_STATE_HOME/alavez/agent.log`), whether or not
`--verbose` was asked for: the gap it measured, what the clock was doing, every reconnection,
rotated at 4 MiB. That is the file to read, or to attach to an issue — `--verbose` only adds
the same lines to the terminal, which a room started from the *Open in mpv* button does not
have. `--no-log` turns it off. The coordinator has no log of its own: it says what it is doing
on standard error, which under the service above is `journalctl -u alavez`.

**Read [`SECURITY.md`](SECURITY.md) before binding it to anything a stranger can reach.** A
room token is the whole of membership: there are no accounts and nobody to ask.

Without Nix, build the three pieces as [Development](#development) describes. There is no
release and no package anywhere else yet.

## Development

```sh
make check      # everything the CI runs
make test       # tests only
make fmt        # format
```

The coordinator is a Cargo workspace:

```sh
cd coordinator
cargo test -p spfp1        # the audio features and the correlator
cargo clippy --all-targets
```

`docs/coordinator.md` is the design the code follows: actor-per-room, illegal states made
unrepresentable, and a list of which pieces are ported from the fork and which are dropped.
Read it before changing the state machine. [`CONTRIBUTING.md`](CONTRIBUTING.md) covers the
rest.

## Languages

English and Spanish, from the start. The chat and the room are translated through flat JSON
catalogues in `i18n/`; machine-facing output (the wire protocol, logs) stays in English.
Adding a language is a new `<code>.json` with the same keys — see
[`CONTRIBUTING.md`](CONTRIBUTING.md).

## Security

The coordinator opens a port and the agent launches a player and holds room tokens, so
read [`SECURITY.md`](SECURITY.md) before exposing a room beyond your own network. The short
version: **a room token is the whole of membership, and the room does not protect you from
the people you invite.** That is the design, not a gap in it.

## License

MIT — see [LICENSE](LICENSE).
