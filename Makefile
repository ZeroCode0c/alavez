# alavez — see CONTRIBUTING.md
.PHONY: help check test fmt fmt-check lint build clean

help:
	@echo "check      everything the CI runs"
	@echo "test       tests only"
	@echo "fmt        format the sources"
	@echo "fmt-check  fail if the sources are not formatted"
	@echo "lint       clippy, warnings are errors"
	@echo "build      build the coordinator"
	@echo "clean      remove build output"

check: fmt-check lint test

test:
	cd coordinator && cargo test --all-targets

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

clean:
	cd coordinator && cargo clean
