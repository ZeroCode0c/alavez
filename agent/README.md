# agent

Runs on each member's machine. It is the only piece that touches files.

What it owns:

- the files you pick, and their **paths** — it opens your desktop's own file dialog, either
  because somebody pressed a key here or because the room sent `Pick`
- the quick hash (SPQH1) of each file, so identical copies match without any audio work
- the SPFP1 feature track of an entry it contributes, so other members can align against it —
  extracted **one at a time**, because the machine it decodes on is the machine mpv is playing on
- the representative frame, extracted with `ffmpeg`
- the `mpv` process, driven over its IPC socket, and the room's clock

What it does not own: any decision. The room tells it what to play and when; it plays.

## Running it

TypeScript on Node 24 or later, which runs the sources without a build step. `mpv`, `ffmpeg`
and `ffprobe` are external binaries, invoked as subprocesses.

```sh
npm install                       # typescript and @types/node, and nothing else
npm run check                     # tsc --noEmit, then every test

# against the real coordinator
(cd ../coordinator && cargo run --release --bin alavez)
TOKEN=$(curl -s -X POST http://127.0.0.1:8347/api/rooms | jq -r .Token)
npm run agent -- watch "ws://127.0.0.1:8347/ws?room=$TOKEN"

# or against the stub, which needs no Rust
npm run stub                      # a coordinator that is not one, on 127.0.0.1:8787
npm run agent -- watch 'ws://127.0.0.1:8787/ws?room=tok-stub'
```

An invite link is all it takes: `http://` and `https://` links work too, because what somebody
copies out of a browser is an address and not a scheme they chose. Lines on standard input are
read whether or not it is a terminal, so a script or a wrapper can drive this as well as a
person can.

### Being started by the room instead of by hand

`alavez://watch?url=<the invite link>` is that same link, wrapped so a browser can route it.
The room's *Open in mpv* button hands one over; `desktop/alavez.desktop` is what claims the
scheme, and `src/link.ts` unwraps it back into exactly the room it came from. The Nix package
installs the entry and rewrites its `Exec` to the absolute path of the wrapper, so the handover
does not depend on the desktop session's `PATH`. By hand, per user and without root:

```sh
sed "s|^Exec=alavez-agent |Exec=$(command -v alavez-agent) |" desktop/alavez.desktop \
    > ~/.local/share/applications/alavez.desktop
update-desktop-database ~/.local/share/applications
xdg-mime default alavez.desktop x-scheme-handler/alavez
xdg-open "alavez://watch?url=$(printf %s 'http://127.0.0.1:8347/n/TOKEN' | jq -sRr @uri)"
```

Unlike the Jellyfin fork this mechanism comes from, the entry says `Terminal=false` and needs
no helper to go looking for a terminal emulator: started with no tty at all and stdin already
at end of file, the agent joins the room and stays. mpv is its window and the OSD is its
interface. A scheme nothing has claimed, though, does nothing and says nothing — which is why
the room keeps the command visible under the button.

```
alavez-agent watch <room-url> [options]

  --name <name>     what the room calls you
  --file <path>     a copy to bring, instead of being asked for one
  --mpv <path>      the mpv binary
  --mpv-arg <arg>   an extra argument for mpv; repeatable, and yours override ours
  --no-mpv          no player: the file work and the reporting only
  --verbose         say what is happening on the terminal as well
  --log-file <path> write the run somewhere other than the usual place
  --no-log          do not write the run down at all
  --smooth          never move this player once it is running
```

### When fluency matters more than being in step

**The switch for this is in the room**, beside your own tolerance slider: `--smooth` is only what
to arrive asking for, and the room's answer is what the agent obeys from then on, so it can be
turned on mid-film from the page. Either way it gives up the one part of following a room that can
move a picture which is already playing. The gap is still measured and still reported, so the room shows how far out this member
is; nothing is done about it. No speed change, no seek, however far out the room says it is.
Everything the room *says* is still obeyed -- play, pause, seek, what to play, where to start --
because that is somebody pressing a button, and a playlist that ignores those is broken.

It is not the same as a huge tolerance. A tolerance is a number the room keeps, which it may
raise on your behalf from what your line measures; this is the person in front of the screen
saying that nothing touches this player. Watching alone in front of one screen, or in a house
where nobody is comparing two pictures side by side, it is the setting that makes sense.

### What it writes down

Every run is appended to `$XDG_STATE_HOME/alavez/agent.log` — `~/.local/state/alavez/agent.log`
unless that variable says otherwise — at every level, `--verbose` or not. `--verbose` decides
what the *terminal* hears; the file hears everything either way, because the run anybody needs
to read afterwards is precisely the one nobody thought to ask about at the time. The gap the
follower measured once a second, the reconnection at minute forty, the copy that was never
answered for: they are in there with a timestamp each.

```sh
tail -f ~/.local/state/alavez/agent.log        # while it runs
grep behind ~/.local/state/alavez/agent.log    # the morning after
```

It matters most where there is no terminal at all: started from the room's *Open in mpv*
button the agent has `Terminal=false`, no tty and stderr going nowhere, so the file is the only
account of the night that exists.

Lines are written one at a time with `writeSync`, so a run that ends in a crash, a `SIGKILL` or
a machine going to sleep still leaves its last line behind — a buffered stream loses exactly
the part worth having. The file is rotated to `agent.log.1` at 4 MiB and never grows past two
generations. It holds paths, room ids and error messages, which can include the invite link, so
it is written `600` under a `700` directory like the config beside it; `--no-log` turns it off
entirely, and `--log-file` sends it somewhere that gets collected.

While it runs, in mpv: `Alt+a` brings a file, `Alt+s` shows the room, `Alt+←`/`Alt+→` shift
your copy by 100 ms, `Alt+↑`/`Alt+↓` by a second, `Alt+0` forgets the shift. On standard input,
one per line: `add`, `give <n> <path>`, `say <text>`, `status`, `leave`.

Pressing *Add videos* in the browser arrives here as `ServerFrame::Pick` — sent to this
member's agent and to nobody else — and opens the same dialog `Alt+a` does. The room never
names a file and never learns a path it was not shown in a snapshot; all it can do is ask.

## The shape of it

```
src/ticks.ts        LocalTicks, ContentTicks and the only bridge between them
src/proto.ts        the wire, mirrored from coordinator/proto, and a codec that refuses
                    anything the room does not speak
src/hash/           SPQH1
src/features/       SPFP1, whole-array and streaming
src/media/          ffmpeg and ffprobe, what a picked file turns out to be, the file dialog
src/mpv/            the IPC client, starting mpv, and the player
src/follow.ts       obeying a command: pause, seek, play, and staying where the room said
src/clock.ts        the room's clock
src/connection.ts   one WebSocket, reopened when it drops
src/upload.ts       the two things too big for a frame: the frame and the feature track
src/agent.ts        the whole of it, holding no policy
src/stub/           a coordinator that is not one: real frames, no decisions worth the name
desktop/            the entry that claims alavez://, so the room can start this
```

Nothing in `src/proto.ts` may be added to, renamed or reinterpreted. `test/wire-corpus.json` is
the output of `cargo run -q --example wire-corpus` from `coordinator/` — every frame as
`coordinator/proto`'s own `serde` derives write it — and `test/wire.test.ts` decodes and
re-encodes all seventy, and fails if the corpus holds a frame this agent cannot read.

## What is proved, and against what

| | Against |
| --- | --- |
| SPQH1 | the vectors in the fork's own `Spqh1Tests.cs`, and a second arithmetic path |
| SPFP1 | the output of `coordinator/spfp1`, bit for bit, over two signals |
| the wire | JSON generated by `coordinator/proto`'s `serde`, decoded and re-encoded |
| time mapping | the round-trip property `coordinator/proto` asserts, at the same seven scales |
| the player | a fake mpv, and a real one where it is installed |
| the files | real files made with ffmpeg, asked about with ffprobe |
| the whole of it | two members, two different rips, two real mpvs, one socket |
| and then again | the same, by hand, against `cargo run --bin alavez` |

Whether a file plays is never concluded from a container, a codec or a frame rate. It is
concluded by handing the file to mpv and looking at what comes back.

## Volunteering an alignment sample

Nothing in the wire lets the coordinator ask for one. `core` moves a copy to `Aligning` the
moment the entry becomes alignable, whether or not a sample has arrived, times the attempt out
after a minute, and after three of those calls the copy `Incompatible`. So the agent volunteers:
whenever it sees itself `NeedsAlignment` or `Aligning` on an alignable entry it has a copy of, it
sends thirty seconds of SPFP1 features. A sweep every ten seconds catches a sample that was
missed, because nothing will notice one that was never sent.

Each further attempt at the same entry takes its thirty seconds from a different place — a tenth
in, then a third, then over half. Audio that failed to correlate will fail the same way however
many times it is sent; moving the window is the only thing that makes a retry worth having.

## Environment

| | |
| --- | --- |
| `ALAVEZ_LANG` | `en` or `es`; otherwise the saved choice, then `LC_ALL`/`LC_MESSAGES`/`LANG` |
| `ALAVEZ_NAME` | the name to arrive with |
| `ALAVEZ_MPV`, `ALAVEZ_FFMPEG`, `ALAVEZ_FFPROBE` | where those binaries are |
| `ALAVEZ_MEDIA_DIR` | where your copies live: where the file dialog opens |

What is remembered, in `~/.config/alavez/agent.json` with mode 600: your name, your language,
your mpv, and **one member id per room**. An id means something only inside the room that
minted it, so presenting last night's id to a new room is not something this can do.

There is no account, no password and no token to store, because there is nothing to log in to.
