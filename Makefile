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

# rustfmt and clippy ship separately on some distributions (NixOS among them): say so
# instead of failing, so `make check` stays usable where they are missing. The CI installs
# both, so a missing tool here never means an unchecked pull request.
fmt:
	@cd coordinator && if cargo fmt --version >/dev/null 2>&1; then cargo fmt --all; \
	else echo "rustfmt is not installed, skipping"; fi

fmt-check:
	@cd coordinator && if cargo fmt --version >/dev/null 2>&1; then cargo fmt --all -- --check; \
	else echo "rustfmt is not installed, skipping"; fi

lint:
	@cd coordinator && if cargo clippy --version >/dev/null 2>&1; then cargo clippy --all-targets -- -D warnings; \
	else echo "clippy is not installed, skipping"; fi

build:
	cd coordinator && cargo build --release

# What `nix run github:ZeroCode0c/alavez` builds, from the working copy. Not part of `check`:
# it builds the same code a second time, from scratch, which the CI already does once.
nix:
	nix build .#alavez .#alavez-agent .#alavez-web --no-link --print-out-paths

clean:
	cd coordinator && cargo clean
