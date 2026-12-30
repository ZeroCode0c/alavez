# golden

`wire.json` is the protocol, as `serde` writes it.

It was not written by hand and it is not a fixture somebody believed in: `coordinator/proto/examples/wire-corpus.rs` links
against the real `alavez-proto` crate, serialises every frame in both directions and every
enumerated value, and prints the result. `test/codec.test.ts` then holds this room's
TypeScript to it — field by field, spelling by spelling.

This exists because the protocol is the one thing three programs in two languages have to
agree on, and because `proto`'s own snapshot test only round-trips: a field whose name changed
on both sides at once would pass it, and a casing mistake has already slipped through here once.
Measure, never predict.

## Regenerating it

It is a Cargo example of the `proto` crate, so it needs no scaffolding:

```sh
cd coordinator
cargo run -q --example wire-corpus > ../web/test/golden/wire.json
```

CI does exactly that and fails if the result differs from what is committed, so the mirror
cannot drift from the Rust without somebody being told.
