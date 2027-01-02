# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Removed

- **The room no longer decides that a film is over.** It stopped itself and said so when the
  position passed the entry's duration. The only thing that judgement ever bought was keeping
  the election quiet -- a player at the last frame reports that it is not playing, which
  `Stalled` cannot tell apart from a player that broke, and the end of a film used to fail the
  leader over every three seconds until the room ran out of members -- and deciding it by
  arithmetic made the room hostage to the position. One seek past the end, from any player that
  reported one, and the room announced an ending in the first minute: a log shows a 24-minute
  episode restarted, jumped to 21 minutes in, and declared over, four times in thirty seconds.
  Nothing here plays the next entry, so the announcement was not even load-bearing. What keeps
  the election quiet now is the one sentence that was wanted all along: **a player that has
  reached the end of the film is not a player that broke.** Past the duration the stall check
  is suspended and nothing else is -- a leader that has stopped answering altogether is a fault
  wherever the room is in the film, and that distinction earns its keep, because the duration
  is whatever the member who added the entry measured and is never revised, so a file that
  under-reports its own length spends its real last minutes in exactly this state. The position
  runs on past the end, as a position derived from a start point does, and somebody presses the
  next one when they are ready.
  `room.filmEnded` and `room.playlistEnded` are gone from both catalogues.

### Fixed

- **mpv is no longer allowed to decide where a film starts.** The agent reads the person's own
  `mpv.conf`, and plenty of them turn resuming on; a saved watch-later position then overrides
  the `--start` the agent sets, so a file opens where somebody stopped watching it last week.
  That is not a private mistake: the agent forwards a seek it did not make to the room as a
  seek somebody made, and everybody is dragged there -- and with the file saved again on the
  way out, the next start feeds it back in. `--no-resume-playback` and
  `--no-save-position-on-quit`, both still overridable by arguments of your own, because where
  this player is, is the room's to say.
- **The one frame that can move everybody now says so in the log.** A seek the agent did not
  ask for is the only thing in the program that moves the room's picture without anybody in the
  room asking, and it went out silently.
- **The five-second snapshot no longer drags every picture in the room backwards.** The
  coordinator tells everybody the whole room every five seconds, and the agent read the playback
  in that snapshot as the command that would have produced it -- which is right for somebody who
  joined mid-film and wrong for everybody already watching, because it seeks the picture back
  onto the room's arithmetic whether or not the gap was worth a correction. A third of a second
  of slack, deliberately allowed by the tolerance, was thrown away twelve times a minute. On the
  member keeping the time it was worse than a jump, it was a loop: the seek left that player
  behind the room's own arithmetic, its next heartbeat reported exactly that, the coordinator
  re-anchored the room's clock backwards onto it -- `RESYNC_THRESHOLD` is 250 ms and the seek
  cost more than that -- and five seconds later the snapshot did it again. A real log shows it
  unmistakably: a `Sync` stepping the room back 316, 335, 348, 407, 466, 509 ms, six tenths of a
  second after every single `Play`, never at any other time, for as long as the room was open.
  An anchor identical to the one already being followed now asks for nothing. Identical, not
  close: a `Seek` whose frame went missing still differs, and is still obeyed on the next
  snapshot, which is what the snapshot is for. What the picture should do about a *gap* was
  always the follower's decision, with the tolerance and the smoothness switch in hand.
- **A repeated snapshot and a command are no longer the same sentence in the log.** The room
  *says* something, or its snapshot still *shows* it. Calling both the room speaking made the
  log read like a coordinator shouting `Play` twelve times a minute, which is how long it took
  to notice that it was not one.
- **The agent no longer starts twenty-six `ffmpeg` processes at once and then wonders why the
  film stutters.** Adding a season to a room kicked off one fingerprint per entry immediately, in
  parallel: a real log shows twenty-six `Extracting the audio fingerprint of …` lines inside forty
  milliseconds, decoding twenty-six films on the machine that was also playing one of them. No
  amount of timing work can make a picture smooth while its decoder is starved of cores, and the
  agent's own loop -- a heartbeat a second, a position four times a second -- was starved with it:
  the same log reported 819 ms of jitter on a link whose round trip was 176 ms, which is not a
  network, it is this. Every whole-file decode now goes through one queue, one at a time, in the
  order it was asked for. Nothing in a room waits on a fingerprint -- an unaligned copy waits as
  `NeedsAlignment` and says so -- and no disk is faster for being asked twenty-six things at once.
  Not a pool of two or four: how many cores are free is not knowable from in here, and the one job
  that must have the machine is the one nobody queued, which is mpv.

### Added

- **Smoothness is a switch in the room, beside your own tolerance slider.** Fluency over being in
  step: nothing moves your picture once it is running -- no bend of the rate, no seek, however far
  out the room says you are. The gap is still measured and still reported, and everything the room
  *says* is still obeyed: play, pause, seek, what to play, where to start. What is given up is the
  only part of following a room that can move a picture which is already playing. It is not a
  bigger tolerance: a tolerance says how far out is worth correcting and leaves every path that
  moves a player in place; this is the answer that none is. **It is in the page and not on a
  command line, because nobody opens a terminal for this** -- the person who wants it is watching
  a film right now with mpv already running, and what they want is to click something. The agent
  reads it off its own member row, so it takes effect mid-film. The room carries it and shows it
  on everybody's row (`· never corrected`), because a member nobody is correcting drifts on
  purpose, and a row that drifts on purpose should say so -- otherwise it reads exactly like an
  agent that has stopped answering. `--smooth` remains, as what to arrive asking for.
- **Every move of the picture now says who asked for it.** All five seeks in the follower go
  through one function, and it announces where from, where to and why -- `the player was moved
  -348 ms (the room said Seek): 61.20s -> 60.85s`. Only a correction used to say anything, so a
  log could show a player that had plainly jumped with nothing in it to name who had moved it,
  which is the one question worth asking about a jump. Every command the room gives is written
  down as it arrives for the same reason: four of the five can move a picture.

### Fixed

- **A socket test no longer fails a NixOS build on a machine that is busy.** Waiting for a room to
  be wiped is waiting on the room's own one-second heartbeat, not on a frame sent in answer to
  one, and the twenty tests in that binary each run a runtime of their own: on a builder handing
  them one or two cores between them, a timer due in a second can be held off for many. The
  budget was the same ten seconds as every other wait and a loaded build blew through it, while
  the very same derivation built where nothing else was running passed. Tick-driven waits now have
  a budget of their own, which costs a passing test nothing -- it returns the moment the room is
  gone.
- **A step in the room's clock is no longer mistaken for a gap, which is what the tug was.** On a
  link whose round trip is of the same order as the coordinator's 250 ms re-anchor threshold, the
  room re-anchors onto the leader's reading every few seconds and steps its own clock a few
  hundred milliseconds each time. A follower tracked the reference perfectly through all of it --
  the gap read the same value to the millisecond for seconds at a time -- but the step landed in
  the middle of the median window, which then read neither the old gap nor the new one: it read
  *the step*, once, as a gap the size of the step. That phantom crossed the tolerance, a nudge
  started, the window filled with fresh readings, the gap was back to what it had always been,
  and the bend came off again. 1.00 -> 0.95 -> 1.00 inside a second, over and over, while the
  thing it was correcting never moved. What that is to watch is not drift and not a correction:
  it is a correction decided from arithmetic about a reference that had already moved. A `Sync`
  that steps the reference now empties the measurement window, because those readings are about a
  reference that no longer exists, and a step small enough to be measurement error also gets the
  quiet period a real correction gets. A step too big for any nudge to absorb is acted on at once
  as before -- the room really is somewhere else.

### Added

- **Three things that were happening with nothing to show for them now say so.** Diagnosing the
  above from an agent's log was impossible, because the three events that explain it were all
  silent. A `Sync` that moves the reference now reports the step and which way (`the room stepped
  its clock -350 ms`); every correction says why it ended, where they all used to print `none`
  whether the nudge had run its ten seconds or been cut off after three hundred milliseconds --
  opposite events; and the agent says when the room starts or stops following its clock, so
  leadership that flaps is visible instead of looking like a player that cannot hold a position.
  On the other side, the coordinator prints every re-anchor with the step, how far apart the
  leader and the room's arithmetic were, the threshold, and the age of the reading -- its first
  line about a decision rather than about the socket.
- **The agent writes every run down, so a night that went wrong can be read the morning after.**
  Until now the only account of a run was whatever `--verbose` had printed to a terminal, and
  the runs worth looking into are exactly the ones nobody suspected at the time: you cannot go
  back and ask for `--verbose` yesterday. Worse, the agent's usual way in is the room's *Open in
  mpv* button, which starts it with `Terminal=false`, no tty and standard error going nowhere --
  so for the handover, the path this project recommends, there was no account of the night at
  all. Every run is now appended to `$XDG_STATE_HOME/alavez/agent.log`
  (`~/.local/state/alavez/agent.log`) at every level, `--verbose` or not: the gap measured once
  a second with the tolerance, round trip, jitter, offset and rate trim beside it, every
  reconnection, every copy nobody answered for, and the stack of whatever ended it. `--verbose`
  now means only "say it on the terminal as well". Lines go down one at a time with `writeSync`,
  because the run that ends in a crash or a `SIGKILL` is the one whose last line matters and a
  buffered stream drops precisely that; the file rotates to `agent.log.1` at 4 MiB and keeps one
  generation, so it cannot grow until somebody notices. It holds paths, room ids and error
  messages that can include the invite link, so it is mode `600` under a `700` directory like
  the config beside it (`SECURITY.md`). `--no-log` turns it off, `--log-file <path>` moves it,
  and a log that cannot be opened or written is said once on the terminal and then abandoned --
  a log is a convenience, and a convenience that can stop a film would be a bug.
- **The drift is measured once and taken out of the rate, instead of corrected for ever.** Two
  copies aligned to the millisecond still come apart: a sound card's clock is a crystal and runs
  tens to hundreds of parts per million off anybody else's, the scale the correlator measured has
  a residual of its own, and the room's clock is somebody else's player. None of that is noise --
  it is a gap that grows *linearly*, and correcting a position does nothing whatever about a
  rate. Left alone it walks out to the tolerance, gets nudged back, and starts walking again: a
  tug every few minutes for the length of a film, and the one complaint that no amount of
  filtering, deadbanding or smoothing can touch, because nothing in the old loop was looking at
  the cause. The agent now writes its gap down once a second, reads the slope off three minutes
  of it, and folds that into the playback rate. Measured against a simulated clock a tenth of a
  per cent slow: the trim lands within one per cent of the truth after one window, and twenty
  minutes of playing then asks for **one** correction -- 1.05x for three seconds -- where the
  same twenty minutes used to ask for about twenty. `SourceMap.Scale` is the difference between
  two *copies*, measured from their audio by the coordinator; this is the difference between two
  *clocks*, measured from the gap by the agent. Neither is guessed; the second is simply not
  visible in a file.
- **How much drift you will put up with is a slider in the room, per machine.** The room works
  the number out from each member's own round trips, and that number is about a *network*. It
  cannot know that this machine stutters when the rate is touched, that this screen is across the
  room from the sound, or that tonight nobody minds a quarter of a second. Sometimes comfort
  matters more than exactness and only the person in front of the screen knows when -- so the
  slider is on your own row, sent on release like the shift, and shown to everybody because a
  member who is allowed a second of drift is a member whose row should say so. **It only ever
  asks for more room, never less:** the coordinator keeps the larger of what you asked for and
  what your line measures, because being held closer than your own measurement error is exactly
  what makes a picture stutter. A slider that could sell accuracy your network does not have
  would be this release's own bug, offered as a feature.
- **The whole thing, against the real coordinator.** `agent/test/real-coordinator.test.ts`
  starts the Rust binary, asks it for a room over HTTP exactly as the page's button does,
  joins with two agents holding two genuinely different rips, and checks that both players
  land on the same moment of the same film. The existing end-to-end test drives `startStub`,
  which *invents* the mapping between two copies -- so the one thing alavez exists for, the
  coordinator **measuring** where a second rip sits with its own fingerprint and its own
  correlator, had never been exercised. It now is, twice: a rip with two seconds of black in
  front, measured to within a millisecond, and a PAL speedup, identified as exactly 25/23.976.
  CI installs mpv and builds the coordinator so the runner really runs it.
- The repository, its philosophy and the coordinator design.
- A Cargo workspace for the coordinator: `spfp1`, `proto`, `core`, `server`.
- `spfp1`: the audio fingerprint, and the correlator that recovers both the time offset and
  the frame-rate scale between two rips of the same film.
- `proto`: the whole wire, as two tagged unions, with the exact JSON pinned by tests.
  `LocalTicks` and `ContentTicks` are distinct types bridged only by a `SourceMap`.
- `core`: every decision the coordinator makes — membership and the room's own lifetime, the
  per-entry alignment state, the score, the leader election, and the room that ties them
  together. No input, no output, and it never reads the clock.
- `server`: one port, a task per room, a task per connection, and the correlator on a thread
  pool. It moves bytes and owns no decisions. Making a room is counted per address, which is
  the only thing a stranger can ask of it.
- `web`: the room itself — the playlist, who holds what, the chat and the controls. It plays
  nothing: there is no `<video>`, no `<audio>` and no `<canvas>` in the bundle.
- A flake: `nix run github:ZeroCode0c/alavez` is the coordinator with the room inside it,
  `#agent` is the local half, and `nixosModules.default` is the coordinator as a service --
  bound to this machine by default, because a room token is the whole of membership.
- `agent`: the local half of a member. It holds the files, holds `mpv`, and obeys the room.
  It decides nothing: it never pauses the room, never waits for anybody and never picks what
  plays.
- An `alavez://` scheme and the desktop entry that claims it, so the room's *Open in mpv*
  button starts the agent. `alavez://watch?url=<the invite link>` is the one invite link with
  a wrapper a browser can route, and it reads back as exactly the room it wraps.

### Changed

- **The room's tolerance is the only number that says how far is too far.** `follow.ts` has
  always opened by saying exactly that -- *"how far is too far is the room's number, and the
  constants below only say how the correction is made"* -- and was only half doing it: the seek
  threshold was the room's number, but the speed nudge had a hard floor of sixty milliseconds
  underneath it. So a member the room had explicitly allowed half a second of drift, because the
  room could see its line was unsteady, was still being bent back from sixty. `score.rs` says
  why that is wrong in the same breath as it computes the allowance: *"correcting somebody by
  less than their own measurement error only makes the picture stutter"*. On a line where the
  measurement error is tens of milliseconds the floor is crossed by noise alone, and since one
  correction is allowed every settling period, the noise came out as a tug on a timer. The floor
  now applies only before the first snapshot has said anything.
- **A correction is decided from the median of the last few measurements, not from the latest.**
  One reading is what a stalled frame, a late snapshot or a freshly re-measured clock looks like,
  and believing one used to be enough to seek a film.
- **The further out of step you are, the firmer the correction, up to a seek.** It was the other
  way round -- whatever rate it takes, for one second -- which closed a three-second gap by
  playing at four times speed. A person watching a film notices that and does not notice 1.05x at
  all. So a nudge now aims to take about ten seconds and the *bend* is whatever that needs, from
  five per cent at the near edge to twenty at the far one; past what twenty per cent can reach in
  ten seconds, a seek is the kinder of the two and takes over. One division and two bounds, and
  the crossover falls out of them rather than being declared separately, so there can be no gap
  that is too big to nudge and too small to seek.
- **The agent's estimate of the room's clock is walked in, never handed over in one piece.** The
  estimate itself is a step function: it changes when a measurement with a shorter round trip
  arrives or when the one in use ages out of the window, and on an asymmetric line two estimates
  can disagree by tens of milliseconds. Handed over whole, that moves the room's entire timeline
  at once, which the follower cannot tell from the film having jumped -- and corrects as though
  it had. A change is now applied at one per cent of wall clock, slowly enough that no correction
  cycle sees enough of it to act on; only a change too big to walk in, which is a stale estimate
  rather than a noisy one, still lands at once. NTP's own rule, for NTP's own reason.
- **A line whose round trips wobble is measured four times a minute instead of once.** Eight
  measurements a minute apart span seven minutes, so the one in use was both the oldest and the
  least like the others exactly when it mattered. Sparse traffic is its own problem on a mobile
  link, where a radio that has been idle takes hundreds of milliseconds to answer the first thing
  you ask it. A steady line still asks once a minute and the traffic is unchanged.
- **Offsets that disagree are reported as jitter even when the round trips agree.** What the room
  sizes a member's tolerance from, and scores it for keeping the time, is how unsteady that member
  is -- and on a link whose two directions are not the same speed the round trips can be
  consistent to the millisecond while the offsets they imply are tens of milliseconds apart. It is
  the offset the room's timeline is built on. Reporting only the round trips told the room such a
  member was steady while its clock was the thing moving.
- **`--verbose` writes the gap down, once a second.** The measured gap was handed to a callback
  that did nothing with it, so the one number every question about a room that tugs begins with
  was the one number the log did not have. It now goes out beside what the room allows, the round
  trip, the jitter and the offset -- a gap that tracks the offset being walked in is a different
  complaint from a gap that tracks the film.
- **A row is moved by picking it up.** The playlist said *drag to reorder* and could not be
  dragged: what it had was two arrows per row, each able to say only "one place up", so
  sending the last film of an evening to the top was as many presses as there were rows. Now
  the row has a grip -- its own number until you reach for it -- and the row follows the
  pointer while the rest of the list opens a gap for it. The grip is a button, so the
  keyboard still orders the list: the arrows move a row one place and `Home` and `End` send
  it to either end in one press. The order a drop asks for is drawn at once, before the
  coordinator has answered, and gives way the moment the room says what the playlist is.
  Mouse, finger and pen take the same path (pointer events), and `Escape` calls a drag off.
- **Your own shift on your own copy is a slider.** Two buttons that moved it 100 ms a press
  said nothing about how far out you already were and took eight presses to cross a second.
  The slider shows the shift and its range at once, steps in 10 ms from the keyboard, and
  stretches to hold a shift bigger than it was drawn for. It tells the room when you let go
  of it and not while it moves: every shift is a broadcast to everybody and a reseek on your
  own player. The way back to nothing is still one press, and it appears only once there is
  something to undo.
- **A playlist row lays itself out by how wide its own column is**, not how wide the window
  is -- it sits beside the sidebar and is narrow long before the window ever is. Narrow, the
  five things a row says stack instead of overlapping each other.
- **The row the room is on is marked in blue, not green.** Green is one of the three
  availability colours and means *everybody has this one*, which is a different thing the
  same row already says two columns to the left.

### Fixed

- **A heartbeat that took a while to arrive is no longer read as a leader running late.** The
  leader says where its player was *and when it was there*, sampled from the same instant;
  `ClientFrame::Heartbeat.at` is documented as "when it was there, by its own clock corrected to
  the coordinator's" and the agent has filled it in from the first version. The coordinator
  destructured it away with `..` and compared the reading against where it had the entry **on
  arrival**, which makes the leader's one-way delay indistinguishable from a leader that has
  fallen behind. On a LAN that delay is a millisecond and nothing ever came near the
  quarter-second deadband, so the field was dead wiring that looked alive. Through a phone's
  hotspot it is hundreds of milliseconds: the room answered each spike by stepping its own clock
  **back** by the delay and broadcasting a `Sync`, so every follower corrected to a position
  that was wrong by however long that one frame had spent in flight -- and again on the next
  spike, and the next. A jittery link was turned into a room that tugs, periodically, for
  everybody in it. The reading is now placed at the moment it was taken and carried forward to
  now, so the arithmetic does not contain the link at all; a timestamp too stale or too far
  ahead to place anchors nothing rather than anchoring something wrong. Caught over a real
  socket, because the bug was in the wiring and not in the room: `core` was tested, correct, and
  was never handed the field.
- **A speed nudge no longer stops in the middle of itself.** `Sync` turned correction back on
  without looking at whether a nudge was running, and a new correction timer was scheduled
  without cancelling the one still pending, so two nudges could overlap and the first one's
  timer would put the rate back under the second. It needed a `Sync` to arrive while a nudge was
  in flight, which is precisely what the bug above was producing once a second.
- **A path no longer reads with its first slash at the end.** Long paths are cut at the
  front, because the end of a path is the part that says which film it is -- and the
  right-to-left direction that buys that was reordering the leading `/` to the far end, so
  `/media/x.mkv` read back as `media/x.mkv/`.
- **The "I have this one" button is no longer sliced in half** on a narrow row: it was being
  clipped by the rule that cuts long paths, which is for paths and not for a sentence with a
  button after it.
- **Closing the last page ends the room again.** Found by measuring a live coordinator rather
  than by reading it: with the agent now attached to the same member as the browser, closing
  the page left that member `Here` through its agent, so the room stayed *occupied* and the
  twenty-minute rest never started. One forgotten `mpv` would have held a room -- token,
  playlist, roster -- open for as long as it ran. A room's own life is now counted from `Room`
  attachments alone: an agent beside a player keeps its member reachable and keeps nothing
  else. Presence is unchanged, because being reachable and being in the room are different
  questions (`docs/coordinator.md` §8.3).
- **The rest is measured from the page closing, not from the room being made.** Hiding inside
  the fix above: the moment a room empties is recorded on the transition, not when some member
  loses their last connection. Recorded the old way, a page closing on somebody whose agent
  stayed recorded nothing at all -- and a room with no departure on file counts as waiting
  since it was made, which would have wiped an evening-old room the instant its last page
  closed.
- **Twenty minutes of rest now means twenty minutes.** `Instant` is monotonic and stops when
  the machine suspends: measured on one laptop, a 7 h 25 m sleep left it exactly that far
  behind the wall clock, so a room abandoned before the lid closed woke up with its rest barely
  started and survived the whole night. The server now compares the two clocks every tick and
  tells the room how long it slept. It is the only deadline in the room that counts sleep;
  everything else a room measures is seconds long and is better off ignoring it.
- **An agent whose room no longer exists leaves, instead of knocking for ever.** `UnknownRoom`
  was a warning and nothing more, so an agent outlived its room holding an `mpv` window and
  answering to nobody -- one was found eight hours later doing exactly that. A token that opens
  nothing cannot be made to open something: the agent now says so, closes its player and exits
  non-zero. This also ends `alavez-agent watch <last night's link>` retrying until it is killed.
- **One stuck connection attempt no longer stops the agent reconnecting at all, for ever.** A
  socket that neither opens nor fails -- a name that stopped resolving, a route that went away
  while the machine slept -- was held as *pending*, and `open()` refuses to start a second
  attempt while anything is pending. The result was an agent sitting in `epoll` with no
  connection and no timer, for the life of the process. An attempt is now given a plain time
  limit, and a late event from one that was abandoned can no longer close the connection that
  replaced it.
- **The agent is now the other half of *you*, instead of a second person in the room.** This is
  the one that made the whole program look broken, and it was never where anybody looked. A
  member of a room is a browser **and** an agent: the coordinator fills the agent slot on a
  member that already exists when the agent names which one. The handover link named nobody --
  it carried the room and not the person -- so the agent arrived as a stranger and the
  coordinator did the only thing left to it: it made a *second* member. Counted, in the room:
  two members where there should have been one, the browser's with `HasAgent: false` for ever.
  So the row said mpv was shut, *Add videos* never came out of its disabled state, and
  `PickFiles` was never sent. **The file dialog worked the whole time. Nothing ever called it.**
  `alavez://watch?url=…&member=<id>` now says who, the command the room prints carries
  `--member <id>`, and the agent takes either. The Jellyfin fork this replaced had this right
  and it was lost on the way here: its handover was `syncplay-mpv://join?invite=…&handover=1`,
  and the invite "redeems into a session for that same user's own account".
  The member rides on the handover and on no other link: an invite is given to other people,
  and somebody else's agent reading a member id out of one would claim a place that is not
  theirs. A test pins that the wrapped invite stays clean.
- **The file dialog stops swallowing the one failure that is this program's fault.** Its stderr
  went to `ignore`, so a dialog that refused its arguments -- an exit code and a complaint,
  having never drawn a window -- looked exactly like somebody pressing Cancel. And the first
  dialog installed won even when the first dialog installed was broken, which on a real machine
  it was: `yad` 15.0 against GTK 3.24.52 dies on its own assertion and exits 252 having drawn
  nothing, intermittently, and it was the only one installed. A dialog that fails is now named
  out loud and steps aside for the next one; when every one of them fails there is no dialog,
  which the room already knows how to say. Cancelling is still just an answer. There were no
  tests here at all, which is why none of this was noticed; there are twelve now.
- **The room says whether handing itself to an agent worked, instead of guessing.** Pressing
  *Open in mpv* did nothing visible, and the page went on showing the same conditional
  sentence it showed before the press -- so a browser that had never been asked read exactly
  like one that was asked and ignored it. An `alavez://` link nothing has claimed is dropped
  in silence: no error, no event, nothing to catch. But the room knows from the other side,
  because an agent that starts announces itself. It now asks, waits six seconds, and then says
  which of the two happened -- naming the cause that actually bit, a browser running since
  before the agent was installed and holding a stale index of applications, which on NixOS is
  every rebuild, because `/run/current-system/sw/share` is a symlink that gets repointed and
  the directory GIO is watching never changes.
- **mpv no longer outlives the agent that started it.** It is started with `--idle` and
  `--force-window`, so an agent that was killed outright did not leave a dead process -- it
  left an idle window parented to init, for ever, with nothing driving it and nothing saying
  what it belonged to. Two of them were found sitting on a desktop. Fixed from both ends: the
  agent's process takes its mpv with it however it goes, an uncaught error included, and a
  later agent sweeps up whatever got left anyway, reading the socket's own name to find which
  agent asked for it and closing only the ones whose agent is gone.
- **Leaving a room while the socket is still opening no longer rejoins it.** The agent's
  connection only recorded its socket in the `open` listener, so for the few milliseconds a
  WebSocket takes to connect it looked closed and was not: pressing leave in that window closed
  nothing, the socket opened anyway, and the agent announced itself back into the room it had
  just left. The same blindness let a second `open()` build a second socket. The room's own
  connection in the browser does not have this bug -- it records its socket at once -- but its
  `greet` now refuses to speak once the link is over, which is the same promise kept twice.
- **A second rip can be claimed from the room, which is what this program is for.** "Add
  videos" folds a file into an entry that already exists only when the quick hash matches,
  and a quick hash matches only a byte-identical copy -- while the whole premise here is that
  two people hold *different* rips. So somebody's second rip of a film already in the
  playlist became a **second entry**, silently, with its own thumbnail and its own feature
  track, and the two members each sat out the other's. The only way to say otherwise was
  `give <n> <path>` at the agent's terminal: the one action the program exists for had no
  button. A row you are sitting out now carries one ("I have this one"), and a row whose copy
  was refused carries another ("Pick another file"); both open your own desktop's dialog
  through your agent and declare against *that* entry. New frames `PickFor` (room to
  coordinator) and `PickFor` (coordinator to that member's agent).
- **Your agent can say something to you in the room.** It saw things the room could not -- a
  file that will not open, a desktop with no file dialog on it, a pick that is probably a copy
  of something already in the playlist -- and said all of it on mpv's OSD and on its own
  terminal, which are the two places somebody who has just pressed a button in the room is not
  looking. New frames `Notice` and `Noticed`, relayed to the room half of the member who sent
  it and to nobody else: not chat, not kept, not narrated.
- **Adding a file that is probably a copy says so.** The agent compares the length against
  every entry already in the playlist, by the coordinator's own rule (two per cent or ten
  seconds, whichever is kinder, or one per cent once a frame-rate conversion is allowed for),
  and says which entry it might belong to. It does not decide: two episodes of the same length
  would be decided wrong, and that is written down as a test.
- **Your own shift is in the room, not only in mpv.** The audio correlator is good and not
  perfect, and a copy sitting a tenth of a second out is something only the person watching
  can judge -- but the only way to say so was `Alt`-arrows over mpv's own window, no use to
  anybody reading the room on another screen and invisible to anybody who never learnt the
  keys. Each row where you have a playable copy now carries −100 ms / +100 ms and a reset,
  showing the shift that is set. `Holder.Manual` travels so a page can show what it is about
  to change; the frame sends an absolute shift, not a delta, so two tabs cannot each add
  their own.
- **The room says which kind of ending it was.** Idle with a playlist looks identical whether
  one film ended or the last one did, and a picture that stops without a word is the kind of
  silence a person reads as a fault. Two lines in the room's own voice, said at once rather
  than kept for the next snapshot, because they are the answer to "why did it stop".
- **A film that ends no longer breaks the room.** Nothing noticed the last frame: the
  position went on being extrapolated past it, and every player reported that it had stopped
  playing -- which to the election is what a broken leader looks like, so three seconds later
  the leader was failed over as `Stalled`, and its replacement was at the end of its own copy
  too. A room would spend the end of every film changing leader every three seconds until it
  ran out of members. The room now stops when what it is playing runs to its end, once. Not
  the next entry: a playlist does not play itself here, and somebody presses the next one.
- **The invite link works on the agent.** The room hands out `http://host:8347/n/<token>`,
  the "copy" button copies that, and `parseRoomLink` only understood `?room=<token>` -- so
  the one link a person is given was refused by the half that needs it most, with "it carries
  no room token", and had to be rewritten by hand. Both are read now.
- **The room says how to bring an agent to it.** "Add videos -- needs the agent on your
  machine" was a disabled button with nothing beside it saying what to run. The command is
  there now, with this room's own link already in it.
- **Joining no longer starts at a terminal.** The room printed `alavez-agent watch <link>`
  and that was the whole of the way in, which is homework rather than an invitation -- and
  the Jellyfin fork this project replaced had already solved it, with a URL that carried the
  session to the player, and the mechanism was lost on the way here. It is back: the agent
  registers a desktop entry for `alavez://`, the room offers a button, and pressing it hands
  the room over. Unlike the fork's, the entry needs no terminal and no helper to go looking
  for one -- started with no tty and stdin already at end of file, the agent joins and stays,
  because mpv is its window. The command stays visible under the button, because a scheme
  nothing has claimed does nothing at all and says nothing about it.
- **The file dialog is no longer a matter of luck.** The agent asks for your copy with
  zenity, qarma, kdialog or yad, whichever it finds, and on a machine with none of the four
  it gave up with "no file dialog here; type a path instead" -- so the one thing a member has
  to do had no window. It worked here only because `yad` happened to be in the system
  profile. The Nix package now closes over `zenity`, the same way and for the same reason it
  closes over `mpv`: it is the lightest of the four to carry, and the first one tried.
- **A room can be made without `curl`.** `POST /api/rooms` was described as the one button
  that makes a room, was rate-limited and was tested -- and had no caller anywhere: not in
  the room, not in the agent, not in the README. So a coordinator you had just installed
  answered its own front page with "this page is not a room" and left you there, with no way
  in. That page now has one button, which makes a room and goes to it; a refusal says which
  of the three it was (too often, this coordinator is full, nothing answered) and lets you
  press again. Joining is unchanged: what the button hands back is an ordinary invite link.

### Notes

- **It has been run end to end**, as four real processes rather than a test harness: one
  coordinator, two agents, two `mpv`, and two different rips of the same three minutes — one
  at 25 fps in Matroska, one re-encoded at 24 in MP4. The second was aligned by audio alone
  (offset −1 ms, scale 1.0000) and the two players were measured 5–67 ms apart through play,
  seek, pause and resume. What has *not* been driven that way is the room in the browser; the
  commands above were sent as the browser sends them, by a small client over the same socket.
  There is no release.
- A room lasts while anybody is still reachable and is wiped once nobody is: closed at once
  when the last member leaves on purpose, kept twenty minutes when the last one simply goes
  dark. No owner decides it and no leader is needed for it.
- Each holder's file path travels to every client in the room, which is how the room shows
  who matched which copy. See `SECURITY.md`.
- A copy the room will not take says which refusal it is — the wrong length, or audio that
  would not line up — rather than quietly dropping off the entry. It is the one case where
  the person has something to do about it.
