# alavez — see CONTRIBUTING.md
.PHONY: help check test fmt fmt-check lint build clean nix \
	check-coordinator check-web check-agent corpus

help:
	@echo "check      everything the CI runs, in all three fronts"
	@echo "test       tests only"
	@echo "fmt        format the sources"
	@echo "fmt-check  fail if the sources are not formatted"
	@echo "lint       clippy, warnings are errors"
	@echo "corpus     regenerate the wire corpus from serde itself"
	@echo "build      build the coordinator"
	@echo "nix        build the three Nix packages"
	@echo "clean      remove build output"

check: check-coordinator check-web check-agent

check-coordinator: fmt-check lint
	cd coordinator && cargo test --all-targets

check-web:
	cd web && npm run typecheck && npm test && npm run build

check-agent:
	cd agent && npm run typecheck && npm test

# The web and the agent each mirror the wire by hand, in TypeScript. This is serde's own
# answer for every frame; both copies are checked against it, so a mirror cannot drift
# quietly. Run it after changing anything in `proto`.
corpus:
	cd coordinator && cargo run -q --example wire-corpus > ../web/test/golden/wire.json
	cp web/test/golden/wire.json agent/test/wire-corpus.json

test:
	cd coordinator && cargo test --all-targets
	cd web && npm test
	cd agent && npm test

# rustfmt and clippy ship separately on some distributions (NixOS among them). These used to
# print "not installed, skipping" and carry on, and that was a hole, not a courtesy: on a
# machine without them `make check` passed for weeks while the formatting drifted and pedantic
# clippy had never run once -- the CI, which installs both, failed on the first push. So when
# the tool is missing it now comes from the flake's dev shell instead, which has it, and only
# a machine with neither the tool nor Nix is told to go without.
RUST = cd coordinator &&
ifeq ($(shell cargo fmt --version >/dev/null 2>&1 && echo yes),)
  ifneq ($(shell command -v nix 2>/dev/null),)
    RUST = nix develop . --command sh -c 'cd coordinator &&
    RUST_END = '
  endif
endif

fmt:
	@$(RUST) cargo fmt --all $(RUST_END)

fmt-check:
	@$(RUST) cargo fmt --all -- --check $(RUST_END)

lint:
	@$(RUST) cargo clippy --all-targets -- -D warnings $(RUST_END)

build:
	cd coordinator && cargo build --release

# What `nix run github:ZeroCode0c/alavez` builds, from the working copy. Not part of `check`:
# it builds the same code a second time, from scratch, which the CI already does once.
nix:
	nix build .#alavez .#alavez-agent .#alavez-web --no-link --print-out-paths

clean:
	cd coordinator && cargo clean
