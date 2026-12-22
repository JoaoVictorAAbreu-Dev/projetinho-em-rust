# FORGE — reproducible build entry points. Requires: Rust (pinned in rust-toolchain.toml),
# a C compiler (bundled SQLite), git; for the desktop app WebKitGTK 4.1 + libsoup3 dev
# packages; for sandboxed plugins bubblewrap + python3.
.PHONY: build release desktop test test-nosandbox lint bench run doctor clean

build:            ## debug build of all crates
	cargo build --workspace --locked

release:          ## optimized CLI/daemon + desktop binaries in target/release
	cargo build --workspace --release --locked

desktop:          ## run the native desktop app
	cargo run --release --locked -p forge-desktop

run:              ## headless daemon; prints the authenticated URL
	cargo run --release --locked -p forge -- serve --open

doctor:
	cargo run --release --locked -p forge -- doctor

test:             ## full test suite (unit, integration, security, recovery, concurrency)
	cargo test --workspace --locked

test-nosandbox:   ## exercise the "no bubblewrap" refusal path
	FORGE_DISABLE_BWRAP=1 cargo test --locked -p forge-core --test plugins

lint:
	cargo clippy --workspace --all-targets --locked -- -D warnings
	node --check crates/forge-server/ui/app.js

bench:            ## benchmarks (release mode)
	cargo bench --locked -p forge-core
	cargo bench --locked -p forge-server

clean:
	cargo clean
