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

### Notes

- Nothing runs end to end yet. There is no release.
- A room lasts while anybody is still reachable and is wiped once nobody is: closed at once
  when the last member leaves on purpose, kept twenty minutes when the last one simply goes
  dark. No owner decides it and no leader is needed for it.
- Each holder's file path travels to every client in the room, which is how the room shows
  who matched which copy. See `SECURITY.md`.
