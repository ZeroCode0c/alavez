# Contributing

## Before anything else

Read [PHILOSOPHY.md](PHILOSOPHY.md). It is short, and it settles most arguments about scope:
no streaming, no accounts, no library, no forms, nothing demanded of the player. A change
that adds any of those needs to argue with that document first, not with a reviewer.

For the coordinator, read [`docs/coordinator.md`](docs/coordinator.md) too. It is the design
the code follows — the actor-per-room shape, the state types, and which pieces are ported
from the fork this replaces.

## Setting up

You need [Rust](https://rustup.rs) 1.85 or newer. `ffmpeg` and `mpv` are needed by the agent,
not by the coordinator or its tests.

```sh
git clone https://github.com/ZeroCode0c/alavez
cd alavez
make check      # the three fronts: fmt, clippy, types and tests, as the CI runs them
```

## Tests that look for mistakes

A test that only confirms what you already believed is worth little here. The engine is
numeric and concurrent, so prefer:

- **Properties over examples.** `to_local(to_content(t)) == t` for every candidate scale
  says more than three hand-picked offsets.
- **The spec's vectors.** The audio features and the quick hash have exact test vectors;
  they are the proof a port is faithful, so never relax their tolerances to make a change
  pass.
- **A failing test first.** A bug fix starts with the test that reproduces it. The
  invariants worth holding are listed at the end of `docs/coordinator.md`.
- **No clock, no socket, no luck.** `core` takes `now` as an argument and reads nothing;
  keep it that way, because it is what makes a deterministic simulation possible.

## Commits and pull requests

- [Conventional Commits](https://www.conventionalcommits.org): `feat:`, `fix:`, `docs:`,
  `test:`, `ci:`, `refactor:`, `build:`. English, imperative, concrete.
- One change per pull request. If it touches the wire protocol or the state machine, say so
  in the description.
- `make check` must pass before you push. On a machine without rustfmt and clippy it takes
  them from the flake's dev shell (`nix develop`), because the CI has both and a check that
  quietly skips them is not a check.

## Translations

Interface text lives in flat JSON catalogues in `i18n/`, English as the base and the
fallback. Keys are dotted, variables are `{name}`, plurals are `{"one": …, "other": …}`, and
`_meta.name` holds the language's name in its own language.

To add a language, copy `i18n/en.json` to `i18n/<code>.json` and translate the values. A test
checks that every catalogue has the same keys and the same variables, so a missing key is a
failing build, not a silent English string.

Output meant for machines — the wire protocol, logs, error codes — stays in English.
