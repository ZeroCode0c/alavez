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
- **There is no owner and no second token.** Everybody can add, reorder, remove, play, pause and
  invite. Open issue #4 ("no way to remove somebody from a group") is answered by there being
  nobody with the authority to: you leave a room, you are not removed from it.
- A member picks its own display name. There is nothing to impersonate.
- Rate limiting survives, on token redemption, because it is cheap and the endpoint is anonymous.

Two open issues disappear with the accounts: #5 (a guest has no mpv button, because handing over
meant minting a second identity) and the measured 403 on `/Items/{id}`.

---

## 8. What is ported, what is dropped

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

## 9. Invariants worth testing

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

---

## 10. Open questions

- **Does the room survive a restart?** Today group state is pure memory and dies with Jellyfin. A
  single-file store (one JSON per room, or SQLite) would let a coordinator restart mid-film without
  everybody re-joining. Worth deciding before the state machine is written, because it decides
  whether `RoomState` has to be serializable.
- **One coordinator or one per room?** A single daemon holding every room is simplest. A
  room-per-process would isolate failures but complicates the registry and the tokens.
- **Subtitles** (issue #3) stop being a problem: mpv renders ASS with attached fonts natively. The
  only thing the coordinator may want is to tell members which subtitle track the group is on.
