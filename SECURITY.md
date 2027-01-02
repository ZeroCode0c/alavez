# Security

## The model, stated plainly

`alavez` has no accounts and no permissions. **A room token is the whole of membership**: if
you hold the link, you are in the room, and everybody in a room can do everything — add,
reorder, remove, play, pause and invite. This is the design, described in
[PHILOSOPHY.md](PHILOSOPHY.md#zero-bureaucracy-and-what-it-costs), not a gap in it.

What follows from that:

- **Treat a room link like a password.** Anybody it reaches is a member. There is no way to
  demote, ban or audit them.
- **The room does not protect you from the people in it.** Somebody you invited can empty
  the playlist or pause everybody.
- **Paths are shared on purpose.** Members see the path of the file each other member
  matched, so a room reveals something about your filesystem layout to everyone in it.
- **Run it on a network you trust**, or behind a reverse proxy that terminates TLS. A room
  on a public address with a guessable link is a room anybody can join.
- **Making a room is the one thing a stranger can do.** It needs no token, because the token
  is what it hands back, so it is counted per address: ten a minute, and the coordinator holds
  at most a thousand rooms at once. Behind a reverse proxy every caller is the proxy, and a
  forwarded header is only as true as whoever sets it — so limit room-making at the proxy
  instead.

If what is being shown would be damaged by a stranger holding the link, `alavez` is the
wrong tool.

## What the pieces touch

- The **coordinator** opens one TCP port, holds room state in memory and runs no media
  tooling. It never opens, reads or serves a media file.
- The **agent** reads the files you point it at, runs `ffmpeg` on them to extract audio
  fingerprints and a thumbnail, launches `mpv`, and stores its room tokens under
  `$XDG_CONFIG_HOME/alavez/` with mode `600`.
- The agent also writes every run to `$XDG_STATE_HOME/alavez/agent.log`, mode `600` under a
  `700` directory, rotated at 4 MiB and kept for one generation. It holds the paths of the
  copies you brought, room and member ids, and error messages — which can include the invite
  link, and a room link is the whole of membership. It is a file on your own machine and
  nothing sends it anywhere; treat it as you would the config beside it, and before attaching
  it to an issue read it, because the link in it may still open the room. `--no-log` turns it
  off and `--log-file` moves it.

## Reporting a vulnerability

Open a [private security advisory](https://github.com/ZeroCode0c/alavez/security/advisories/new).
Please do not open a public issue for anything that lets somebody outside a room read its
state, act in it, or reach a member's filesystem beyond the paths that room already shares.

Expect a reply within a few days. There is no release yet, so for now a fix means a commit
on `main`.
