# FORGE — reproducible build entry points. Requires: Rust (pinned in rust-toolchain.toml),
# a C compiler (bundled SQLite), git; for the desktop app WebKitGTK 4.1 + libsoup3 dev
# packages; for sandboxed plugins bubblewrap + python3.
.PHONY: build release desktop test test-nosandbox lint bench run doctor clean ui-test ui-typecheck e2e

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

test: ui-test     ## full test suite (unit, integration, security, recovery, concurrency + UI unit tests)
	cargo test --workspace --locked

test-nosandbox:   ## exercise the "no bubblewrap" refusal path
	FORGE_DISABLE_BWRAP=1 cargo test --locked -p forge-core --test plugins

lint: ui-typecheck
	cargo clippy --workspace --all-targets --locked -- -D warnings

ui-test:          ## frontend unit tests (node:test, no dependencies)
	cd crates/forge-server/ui && node --test tests/*.test.mjs

ui-typecheck:     ## type-check the JSDoc-typed frontend (dev-only TypeScript via npx, pinned)
	cd crates/forge-server/ui && npx -y -p typescript@5.6.3 tsc -p jsconfig.json

e2e: build        ## browser end-to-end tests: real daemon + headless Chromium (set CHROME=… if needed)
	cd crates/forge-server/ui && node tests/e2e/run.mjs

bench:            ## benchmarks (release mode)
	cargo bench --locked -p forge-core
	cargo bench --locked -p forge-server

clean:
	cargo clean
