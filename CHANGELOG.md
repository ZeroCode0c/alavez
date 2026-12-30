# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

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
- `agent`: the local half of a member. It holds the files, holds `mpv`, and obeys the room.
  It decides nothing: it never pauses the room, never waits for anybody and never picks what
  plays.

### Notes

- All four pieces exist and each is tested against the wire, but **they have never been run
  together**: no coordinator, browser and `mpv` have yet been in one room at once. Until that
  happens, treat end to end as untried. There is no release.
- A room lasts while anybody is still reachable and is wiped once nobody is: closed at once
  when the last member leaves on purpose, kept twenty minutes when the last one simply goes
  dark. No owner decides it and no leader is needed for it.
- Each holder's file path travels to every client in the room, which is how the room shows
  who matched which copy. See `SECURITY.md`.
- A copy the room will not take says which refusal it is — the wrong length, or audio that
  would not line up — rather than quietly dropping off the entry. It is the one case where
  the person has something to do about it.
