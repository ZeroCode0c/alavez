# Coordinator — design

How `alavez`'s coordinator is built, and why. Read [PHILOSOPHY.md](../PHILOSOPHY.md) first:
it settles the scope, this settles the shape. Jellyfin is gone: no library, no streaming, no
transcoding, no accounts. **mpv is the only player**; the browser is only the room. The coordinator
is a small daemon that holds group state, fans out over WebSocket, elects a timing reference and
correlates audio features. It never opens a media file.

What carries over unchanged is the part that works: SPFP1, SPQH1, the correlator, the scoring
formula, the election with hysteresis and epochs, and the drift-correction in content time.

---

## 1. What the coordinator is and is not

| It does | It does not |
| --- | --- |
| Hold the state of each room, its playlist and its members | Read, decode, hash or serve any media |
| Relay the chat | Store anything about anybody |
| Fan out `Sync` / `Pause` / `Unpause` / `Seek` over WebSocket | Transcode, remux or run ffmpeg |
| Elect the timing reference and fail it over | Know what a "library item" is |
| Correlate SPFP1 features into an offset and scale | Extract features (the clients do it) |
| Mint and redeem room tokens | Hold user accounts or passwords |

Consequence for load: with `alignmentSampleSeconds = 30` the sample is 1 200 features and a
correlation is ~60 M float operations across the 7 candidate scales, run at most **once per member
per 10 minutes** (`RealignmentInterval`). The steady state is one heartbeat per second, metrics every
5 s and a snapshot every 5 s. This is a state machine, not a compute engine.

---

## 2. Two references, not one

The single most important change. Today the library item is implicitly both things. Split them:

- **Timing reference** (the *leader*): whose clock the group follows. Elected by score, changes often,
  fails over. Exactly today's `LeaderElector`.
- **Content reference**: whose file defines content time. **One per playlist entry**, fixed by
  whoever added that entry: their copy is the timeline everybody else maps onto. It changes only
  when the entry itself is replaced.

Every member's mapping is `content = local · scale + offset`, where content time is the content
reference's timeline. The content reference itself has `scale = 1, offset = 0` by definition.

Separating them removes a whole class of confusion: the leader can change mid-film without any
member having to re-align, because content time did not move. And because the content reference
belongs to the entry rather than to the room, moving to the next entry changes the timeline
deliberately, with every member re-matching against the new one.

## 3. Alignment without a server-side copy

Today `AudioAlignmentService` decodes the server's own copy with ffmpeg
(`ReferenceFeatureExtractor`, 317 lines) and correlates a member's sample against it. The
coordinator has no copy, so:

**The content reference uploads a complete feature track when it is chosen.** One fast ffmpeg pass
(`-ac 1 -ar 8000 -f f32le`) over its whole file, SPFP1 applied, uploaded once. For a 2-hour film that
is 288 000 features — 1.1 MB as `f32`, and the scan takes seconds because it is 8 kHz mono and not
real-time. The coordinator keeps it for the life of the content.

Then every alignment is pure arithmetic against a track that is already there: a follower posts a
30 s sample, the coordinator correlates it against the window of the track around the expected
position (±90 s, as today) and answers with `scale` and `offset`. No round trip to another member,
no waiting for the reference to have played that far, and a member that joins at minute 50 aligns
immediately.

`ReferenceFeatureExtractor` moves to the client (mpv already decodes PCM for sampling:
`syncplay-mpv/src/media/source.ts`). `ContentHashService` disappears: SPQH1 is computed by whoever
holds the file and the coordinator only compares the 16 hex characters.

---

## 4. Crates

A workspace of four, in dependency order. The split exists so that the interesting half has no I/O
and no clock, which is what makes it testable.

```
spfp1/     features + correlation. No tokio, no serde, no clock. Port of FeatureCorrelator,
           Resample, NccCurve, MeasureScale, RefinePeak. Spec test vectors as unit tests.
proto/     wire types and their serde. The tagged unions live here.
core/      the state machine: members, scoring, election, source matching, content decisions.
           Pure: every function takes `now: Instant`, nothing reads a clock or a socket.
server/    tokio + axum: HTTP, WebSocket, the actor runtime, room static files, config.
```

`core` keeps the discipline `LeaderElector` already has — *"The class is pure: it never reads the
clock, every method takes the current time"* — and extends it to the whole state machine. That one
rule is what allows a deterministic simulation test: feed a scripted sequence of events and a fake
clock, assert the invariants hold.

### 4.1 What travels how

Almost everything is a WebSocket frame: the snapshot, the commands, the chat, a heartbeat a
second, and a 30-second alignment sample of 1 200 floats. Two things are not, because a frame
is the wrong shape for them, and both go over HTTP on the same port:

| | Size | Who sends it |
| --- | --- | --- |
| `POST /thumb` → `ThumbnailId` | a few KB of JPEG | the agent that added the entry |
| `POST /track/{entry}` | ~1.1 MB for a two-hour film | the agent whose copy is that entry's content reference |
| `GET /thumb/{id}` | the same JPEG | the room, to draw the playlist |

One thing travels the other way that is worth naming, because it is the only part of the
snapshot that describes a file rather than a timing: **each holder's path comes back down to
every client**. It has to, or the room cannot show which copy each member matched, and a
mismatch becomes mysterious instead of obvious. It also means a room tells everybody in it
something about your filesystem, which is a deliberate trade and which
[`SECURITY.md`](../SECURITY.md) states plainly.

The feature track is what makes alignment possible without the coordinator ever opening a
file (§3). It arrives once per entry, and until it does the entry is not `alignable`: members
with a different copy wait as `NeedsAlignment` rather than failing.

---

## 5. Making the past bugs unrepresentable

Every bug in `HYBRID_SYNCPLAY_ISSUES.md`'s closed table is an illegal state, not a slow path. The
types are chosen to delete the categories.

### 5.1 Content time and local time are different types

The spec is full of `content = local · scale + offset`. In C# both sides are `long`, so mixing them
compiles. Here they do not:

```rust
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)] pub struct LocalTicks(pub i64);
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)] pub struct ContentTicks(pub i64);

pub struct SourceMap { pub scale: f64, pub offset: ContentTicks }

impl SourceMap {
    pub fn to_content(&self, t: LocalTicks) -> ContentTicks { /* t·scale + offset */ }
    pub fn to_local(&self, t: ContentTicks) -> LocalTicks  { /* (t − offset)/scale */ }
}
```

Positions on the wire, in heartbeats, in `Sync` commands and in the ready/buffering reports are all
`ContentTicks`. A member's own player position is `LocalTicks`. There is no `impl Add` between them.

And every one of them travels with the moment it was true. A `ContentTicks` on its own is not a
measurement: `Heartbeat` carries `at`, the room compares the reading against where it had the entry
*at that moment*, and a `Sync` names the moment its position belongs to. The arithmetic is then
independent of how long any frame spent in flight, which is what lets the room's clock survive a
link whose delay is both large and variable. Comparing a reading against the room's position *on
arrival* instead makes one-way delay indistinguishable from a leader running behind — on a hotspot
it crosses `RESYNC_THRESHOLD` unaided, and the room answers by stepping its own clock back by the
delay and telling everybody to follow.

### 5.2 A member cannot be in two source states at once

Today this is four independent fields: `Source: MemberSourceStatus?`, `AlignmentInFlight: bool`,
`LastAlignmentAt: DateTime?`, `ManualOffsetTicks`. The in-flight guard is an `if` that can be
forgotten.

```rust
pub enum SourceState {
    Undeclared,
    Incompatible  { reason: IncompatibleReason },
    Exact,                                                   // same SPQH1 as the content reference
    NeedsAlignment { map: SourceMap, attempts: u8 },
    Aligning      { map: SourceMap, since: Instant },        // one at a time, by construction
    Aligned       { map: SourceMap, ncc: f64, at: Instant },
}
```

`Aligning` has no transition to `Aligning`: a second sample while one is in flight is a match arm
that drops it, not a flag somebody has to remember to check. The re-alignment rate limit is the
`at: Instant` inside `Aligned`, so it cannot be consulted for a member that was never aligned.

**What audio will not align.** SPFP1 is one log-energy delta per 25 ms frame, and the correlator
accepts a peak only when it stands 15 % above the best peak outside half a second. Audio whose
energy barely changes has nothing to find a peak in, and audio that repeats has too many: a pure
tone, a long drone, a loop. Measured, not reasoned about — a three-minute test tone with a slow
amplitude sweep failed every attempt, and the same length of irregular bursts aligned to within a
millisecond. A real film is the second kind, but a copy with no audio, or with a soundtrack that
is one sustained note, genuinely cannot be placed by this fingerprint, and three attempts later
it is refused as `AlignmentFailed` rather than guessed at. The way through is the manual offset,
which is always available and never measured.

### 5.3 A stale verdict cannot be applied

*"A room showed another group's verdict"* and *"a pending leave kicked the member out of the group it
had just created"* are both a reply landing where it no longer belongs. Make the coordinates part of
the message and match them:

```rust
enum GroupMsg {
    AlignmentDone {
        session: SessionId,
        content: ContentId,       // what it was computed against
        epoch: Epoch,             // the election it was issued under
        result: Result<CorrelationMatch, AlignError>,
    },
    // …
}
```

The handler matches `content` against the room's current content and `session` against a member in
`Aligning`; anything else is dropped in the `else` arm. Since the message cannot be constructed
without its coordinates, there is no path that forgets to check.

### 5.4 The leader is a state, not a nullable field

```rust
pub enum Timing {
    Unled,
    Led { id: SessionId, epoch: Epoch, since: Instant, liveness: Liveness },
}
pub struct Liveness { pub last_heartbeat: Option<Instant>, pub not_playing_since: Option<Instant> }
```

A heartbeat is accepted only by matching `Led { id, epoch, .. }` against the frame's session and
epoch — the three conditions of today's `HandleHeartbeat` become one pattern. `LeaderChangeReason`
stops being six `const string` and becomes:

```rust
#[derive(Serialize)] #[serde(rename_all = "kebab-case")]
pub enum LeaderChangeReason { Initial, Left, Ineligible, HeartbeatTimeout, Stalled, BetterCandidate }
```

### 5.5 The protocol is a tagged union and serde knows it

The wire is already `{MessageType, MessageId, Data}` with a different payload per variant. One
attribute replaces the `json.RawMessage`-and-switch that any other language forces:

```rust
#[derive(Serialize, Deserialize)]
#[serde(tag = "MessageType", content = "Data", rename_all = "PascalCase")]
pub enum ServerFrame {
    Sync(SyncCommand),
    LeaderChanged(LeaderChanged),
    SourceStatus(MemberSourceStatus),
    RoomState(RoomSnapshot),
    // …
}
```

Adding a variant breaks every non-exhaustive `match` at compile time, which is the opposite of
today's behaviour where a forgotten case is a silent no-op.

---

## 6. Concurrency: one task per room

No `Arc<Mutex<Group>>`. Each room is a task that **owns** its state; everything else talks to it by
message. This is the shape that has to be decided up front, and it is the shape that makes the
borrow checker a non-issue: nothing is shared, so nothing needs a lock.

```
                 ┌───────────────────────────────┐
  WS conn task ──┤ mpsc::Sender<GroupMsg>        │
  WS conn task ──┤                               │   RoomTask (owns RoomState)
  HTTP handler ──┤                               ├── tokio::select! {
  spawn_blocking ┤ (correlation results)         │     msg = rx.recv()        => handle(msg, now)
                 └───────────────────────────────┘     _ = tick.tick()        => evaluate(now)
                                                       _ = snapshot.tick()    => broadcast_if_dirty()
                                                     }
                         ▲                                      │
                         └──── mpsc::Sender<ServerFrame> ◄───────┘  (one per connection)
```

- **Members are owned by the room.** The leader is referenced by `SessionId`, never by pointer, so
  "the room holds its members and the leader is one of them" is not an aliasing problem.
- **Connections are separate tasks.** Each holds an `mpsc::Sender<ServerFrame>` for its socket. A
  slow or dead client fills its own channel and is dropped; it cannot block the room.
- **Correlation runs on `spawn_blocking`** and returns as `GroupMsg::AlignmentDone`. This is the
  whole of `Reenter`/`RunLocked`: no reentry, no *"must be called under the group lock"* comment, no
  way to touch room state from the worker because the worker does not have it.
- **The registry** (`HashMap<RoomId, mpsc::Sender<GroupMsg>>`) is the only shared thing, behind an
  `RwLock`: a sender is cloned out of it and the lock is released before anything is sent.

Timers stay as they are today — evaluated on the 1 s tick rather than one timer per deadline — so
leader liveness, the 3 s leader-buffer deadline and the hysteresis window are fields compared against
`now` in `evaluate`, exactly as `LeaderElector::Evaluate` already does.

---

## 7. Identity: rooms, not accounts

The whole guest subsystem exists because Jellyfin had accounts and a library to protect:
`SyncPlayGuestService`, `SyncPlayGuestRegistry`, the rate limiter, the restriction middleware, the
`DeviceToken` endpoint — roughly 700 lines. Without accounts there is nothing to protect, so:

- A room has an id and a **room token**. Anyone holding it is a member; that is all an invite link
  carries, and that is the whole of the model.
- **The first link is made by a button on the coordinator's own front page**, which is the one
  page that is not a room. Joining is a link somebody sent you and there is nothing to type —
  but that was once true of starting as well, and it should not have been: for a while nothing
  called `POST /api/rooms`, so a fresh coordinator's front page was a dead end and the only way
  in was `curl`. One button is the whole of the fix; what it hands back is an ordinary invite
  link, so nobody's second way in changed.
- **There is no owner and no second token.** Everybody can add, reorder, remove, play, pause and
  invite. Open issue #4 ("no way to remove somebody from a group") is answered by there being
  nobody with the authority to: you leave a room, you are not removed from it.
- A member picks its own display name. There is nothing to impersonate.
- Rate limiting survives, because `POST /api/rooms` is anonymous by necessity — the token is
  what it hands back — and making a room allocates a task and an id nobody has to come back
  for. Ten per address per minute (`server::rate`). The `rooms` limit bounds how many exist;
  this bounds who may have them, which is the question a script answers badly. Behind a reverse
  proxy every caller is the proxy and a forwarded header is only as true as the caller makes it,
  so an operator who puts one in front limits room-making there instead.

Two open issues disappear with the accounts: #5 (a guest has no mpv button, because handing over
meant minting a second identity) and the measured 403 on `/Items/{id}`.

---

## 8. Presence: leaving, dropping out and coming back

Ghost members — somebody listed who is not there, somebody listed twice, somebody who
refreshed the page and lost their place — all come from one mistake: **treating a socket as
if it were a person**. Here that would be worse than in the fork, because one person has two
connections, the room in the browser and the agent next to mpv. The fork hit exactly this
and showed the person twice (its open issue #7).

### 8.1 A member is a person; connections are attachments

```rust
pub struct Member {
    id: MemberId,                       // minted once, kept by the client
    name: String,
    source: SourceState,
    attachments: Attachments,           // the room, the agent, either, or neither
}

pub struct AttachmentId(u64);           // a new one per connection, never reused

pub enum AttachmentKind { Room, Agent }
```

A `MemberId` is minted on first join and kept by the client (the browser in its local
storage, the agent in its config). Reconnecting presents it; a second browser tab of the same
person **replaces that person's `Room` attachment** instead of creating a member. Showing up
twice is not a bug to fix later, it is a shape the types do not have.

### 8.2 Presence is derived, never a flag

```rust
pub enum Presence {
    Here { since: Instant },     // at least one live attachment
    Abandoned { since: Instant } // none: unreachable, and still revivable
}
```

`Presence` is computed from `attachments`, never stored. A boolean somebody has to remember
to clear is precisely how a ghost is born; a derived value cannot go stale. There is no `Gone`
variant and no timer that produces one: a member leaves because somebody pressed leave, and
otherwise stays (§8.5).

### 8.3 Two axes, and conflating them is the confusion

| | Agent attached | Agent not attached |
| --- | --- | --- |
| **Room attached** | watching | in the room, mpv closed |
| **Room not attached** | watching, not looking at the room | abandoned |

Both middle cells are **normal**, and the fork would have drawn them as broken. Presence
("is the person attached at all") and readiness ("can they play this entry", which is
`SourceState`) are different questions, and the room says which is which in words: *mpv
cerrado* is not *desconectado*.

There is a third question hiding in the bottom-left cell, and conflating it with presence keeps
rooms alive for ever: **being reachable is not being in the room.** An agent holds a socket open
beside mpv whether or not anybody has the room in front of them, and nothing closes mpv on its
own. If that counted as somebody being in the room, one forgotten player would keep a room —
token, playlist, roster — alive for as long as it ran, and closing the last page would end
nothing. So the room's own life is counted from `Room` attachments alone (§8.5.1), while
presence keeps counting both.

### 8.4 Liveness: every connection, not only the leader's

The leader's 1 s heartbeat is about timing, not about being alive, and a yanked network cable
can leave a TCP socket open for minutes. So the coordinator pings **every** attachment every
10 s and closes one that has not ponged in 25 s. Closing detaches; detaching recomputes
presence. There is no separate "mark offline" path that could be forgotten.

### 8.5 Three ways out, and only one shortens the list

| | What it is | What happens |
| --- | --- | --- |
| **Leaving** | A button somebody presses | Off the list at once. They meant it. |
| **Abandoning** | A closed tab, a closed lid, dropped wifi, a power cut | They stay listed and revivable for as long as the room lasts |
| **The room ending** | Nobody has the room open any more | The playlist and the roster go |

Closing a tab is abandoning, not leaving. Getting that backwards is what makes a room either
lose people who refreshed or keep ghosts of people who went to bed.

**No member is ever collected by a timer.** An abandoned member keeps its place, its name and
every `SourceState` indefinitely, so coming back — even an hour later, even after a power cut —
costs no fresh alignment and no re-introduction. The client presents the id it kept in a cookie
and is simply itself again.

### 8.5.1 The room ends when nobody is in it any more

This is what replaces an owner, an admin and a timeout policy all at once. A room lasts while
anybody has it open and is wiped once nobody does, which makes restarting one a matter of
everybody drifting off and somebody then making a new one. It depends on no particular person
and on no leader, which is the point.

*Having it open* is the `Room` attachment and only that. A member whose page is gone but whose
agent is still running stays present and revivable — they are reachable, the room can still tell
them things — and they keep nothing alive: see §8.3.

**How the room emptied is what decides how long it is kept**, and the two cases are not the same
event at all:

| `Vacancy` | How | Kept for |
| --- | --- | --- |
| `Closed` | The last member in the room pressed leave | Nothing. It is over. |
| `Abandoned` | The last room went away without a word | `SETTLE`: twenty minutes |

**Closed is immediate** because somebody said they were done. Nobody is coming back, and
waiting would only leave a dead room holding a playlist.

**Abandoned waits twenty minutes** because nobody said anything. A router reboot, a laptop that
slept, a power cut on the street: all of them take every member out at the same instant, and
all of them are over long before anybody has given up on the film. Twenty minutes is enough to
go and fix the router. One person coming back inside that window saves the room for everybody,
the other members included, because they were never removed.

Note that `Closed` does not need the roster to be empty. Two members who dropped out five
minutes ago are still listed when the third presses leave — and the room is over anyway,
because the only person who could say anything said they were done.

This is the one fact about a room that is recorded rather than derived, and it has to be: after
the event the two cases look identical from the members' timestamps, so *how* it happened is
recorded as it happens. `Vacancy` itself is still computed, and `Occupied` always wins, so a
member arriving makes the record irrelevant rather than contradicting it.

A room that was made and never joined counts as abandoned from the moment it was made, so a
link nobody opened does not leave a room behind for ever.

The moment the room emptied is recorded on the transition — the room going from somebody in it
to nobody — and not on any one member losing their last connection. The difference matters as
soon as an agent is involved: a page closing on somebody whose player stays running is the room
emptying without anybody losing their last connection, and a room with no departure recorded is
treated as waiting since it was made, which would wipe an evening-old room the instant its last
page closed.

**Twenty minutes means twenty minutes of clock.** `Instant` is monotonic and stops when the
machine suspends, so a coordinator on a laptop that slept through the night would wake with the
rest barely started — measured on one: a 7 h 25 m suspend left `CLOCK_MONOTONIC` exactly that
far behind the wall clock. The server compares the two clocks on every tick and tells the room
how long it was asleep (`Room::slept`), which is the only deadline in the room that counts
sleep; everything else a room measures is seconds long and is better off ignoring it. A wall
clock stepped forward by an operator looks the same and is treated the same: the evening moved
on without us.

### 8.5.2 Identity is scoped to its room

A `MemberId` means something only inside the room that minted it, because a roster only ever
holds its own. So:

- A cookie from **this** room revives you, whatever happened in between.
- A cookie from last night's room, or from one that has since been wiped, presents an id this
  room has never heard of. It is **not** honoured — inheriting a stranger's place would be the
  one way a room could lie about who is in it — and the client is admitted under a fresh id.

Which is why a new room always asks who you are and a reload never does, and why a wiped room
cannot be re-entered with an old link: the link is for a room that no longer exists.

### 8.6 A leader that drops out is replaced immediately

An `Abandoned` member cannot lead: it cannot send heartbeats. If the leader's last attachment goes
away, detaching triggers an **immediate** re-evaluation rather than waiting for the 2.5 s
heartbeat timeout — the room would be stalled the whole time. The leader is replaced at once;
if the member comes back it rejoins as an ordinary follower, and the demotion cooldown keeps
the lead from bouncing straight back to somebody whose network just proved itself unreliable.

### 8.7 A message from a detached attachment changes nothing

Every frame carries its `AttachmentId`, and a frame from an attachment that is no longer the
member's current one of that kind is dropped in the `else` arm. This is the same discipline as
§5.3: the stale heartbeat of a socket that died two seconds ago cannot move the room's
position, and a reconnect never has to race the reaping of the connection it replaces.

### 8.8 Coming back asks, it does not replay

```rust
// client → coordinator, the first frame on any connection
Hello { room_token, member_id: Option<MemberId>, kind: AttachmentKind }
// coordinator → client
Welcome { member_id, attachment, snapshot: RoomSnapshot }
```

`Hello` is idempotent: sending it twice is harmless, which is what makes reconnection dull. A
`member` the room still holds is honoured; one it does not is replaced with a fresh id (§8.5.2).
There is no message log to replay, no sequence number to get wrong and no incremental
catch-up to debug — the snapshot is the whole truth and it is small (a handful of members, a
handful of playlist entries, and the last 200 chat lines from the room's ring buffer).

The client's time sync restarts in greedy mode on reconnect, because its round-trip estimate
is stale.

### 8.9 The room says what happened, out loud

A member abandoning the room, coming back, or leaving puts **one line in the chat**. A room
that narrates its own losses is far less confusing than one where somebody silently stops
answering, and it costs nothing: the chat is already there.

### 8.10 What this settles about persistence

A room's state is now fully described: members with their ids, names and source states; the
playlist with each entry's content reference and feature track; the chat ring. All of it is
`Serialize`, written to one file per room, **and the store is an optimization rather than the
truth.** On a coordinator restart rooms are reloaded and members keep their place by
presenting their ids — which is the same path a power cut takes, so it is exercised either way. If the file is missing, stale or unreadable, the room comes back empty
and everybody re-joins — which has to work regardless, because it is what happens the first
time anybody joins.

So `RoomState` is serializable from the start, and nothing depends on it having been saved.

---

## 9. What is ported, what is dropped

**Ported almost literally** (~1 400 lines of C# → Rust):

| From | To | Note |
| --- | --- | --- |
| `FeatureCorrelator` (362) | `spfp1::correlate` | `ReadOnlySpan<float>` → `&[f32]`, slicing is the same |
| `LeaderElector` (293) | `core::election` | already pure and clock-free; reasons become an enum |
| `HybridScoring` (143) | `core::score` | formula unchanged |
| `SourceMatcher` (110) | `core::source` | minus the stream/transcode arms |
| `FileNameHints` (136) | `core::hints` | still useful for matching two people's filenames |
| `Spqh1` (109) | comparison only | the coordinator never computes a hash |

**Dropped** (~2 500 lines, plus the fork itself):

- `ReferenceFeatureExtractor` (317) — moves to the client.
- `ContentHashService` (200), `ContentIdentifier` (149), `ContentDescriptorBuilder` (151) — there is
  no library to identify anything against.
- The guest subsystem (~700) — replaced by room tokens.
- The hybrid half of `Group.cs` (~1 024) — ported into `core::room`, smaller: no play queue, no
  playlist item ids, no classic group states (`Idle`/`Paused`/`Playing`/`Waiting`, 1 250 lines that
  were never ours).
- Everything about streaming, transcoding and `MediaSourceKind::{Stream, Transcode}`.

**Unchanged on the client side**: `syncplay-mpv` (2 243 lines) keeps working against the new wire
with a new transport and auth; `shared/` (4 666 lines) stops being a path alias into a jellyfin-web
checkout and becomes its own package, which is what its `tsconfig` has been asking for.

---

## 10. Invariants worth testing

`core` being pure makes these assertions, not aspirations. Candidates for property tests and a
deterministic simulation over a fake clock:

1. **One leader at most.** Across any sequence of joins, leaves, metrics and heartbeats, `Timing` is
   never `Led` with a session that is not a current member.
2. **Epochs are monotonic** and every `LeaderChanged` carries a strictly greater epoch than the last.
3. **No alignment stampede.** A member in `Aligning` never starts a second correlation, and a member
   in `Aligned` never re-aligns before `RealignmentInterval`.
4. **Failover terminates.** Two mutually unfit members never hand the lead back and forth — this is
   what `DemotionCooldown` is for, and it is a property, not a comment.
5. **Mapping round-trips.** `to_local(to_content(t)) == t` within one frame (25 ms) for every scale
   in the candidate family.
6. **A correlation result is applied only to the content and epoch it was computed for** (§5.3).
7. **The spec's test vectors**: SPQH1's three sizes and SPFP1's 440 Hz envelope, already in the spec
   with tolerances.
8. **A member is never listed twice**, however many times it reconnects, from however many tabs,
   and whichever of its two attachments arrives first.
9. **Reconnecting inside the grace window keeps the `SourceState`**: coming back never costs a
   fresh alignment.
10. **A frame from a detached attachment never changes room state** (§8.7), and a late pong never
    undoes a deliberate leave.
11. **`Abandoned` is never eligible to lead**, and a leader whose last attachment drops is replaced
    without waiting for the grace window.
12. **Only leaving shortens the roster.** No sequence of disconnections, however long, removes
    anybody.
13. **A room ends exactly once, and only when nobody is reachable.** One member returning
    inside `SETTLE` saves it for everybody; an id from a wiped or foreign room is never
    honoured.
14. **Nobody is held to a clock past the end of what is playing.** This was a real bug and not
    a hypothetical: the position goes on past the last frame, because it is derived from a
    start point, and every player reports that it has stopped — which `Stalled` cannot tell
    apart from a leader that broke. The end of a film failed the leader over every three
    seconds until the room ran out of members. So once the position has run past the entry's
    duration the election is told the room is playing *past the end*, which suspends the stall
    check and nothing else: a leader that has stopped answering altogether is a fault wherever
    the room is in the film. That distinction earns its keep, because the duration is whatever
    the member who added the entry measured and is never revised — a file that under-reports
    its own length spends its real last minutes in this state.
    The room does **not** stop itself, announce an ending, or start the next entry: deciding a
    film is over is not the room's to do, nothing here plays the next one, and a room that
    decides it by arithmetic is a room one bad seek can end in its first minute.

---

## 11. Open questions

- **One coordinator or one per room?** A single daemon holding every room is simplest. A
  room-per-process would isolate failures but complicates the registry and the tokens.
- **Subtitles** (issue #3) stop being a problem: mpv renders ASS with attached fonts natively. The
  only thing the coordinator may want is to tell members which subtitle track the group is on.
