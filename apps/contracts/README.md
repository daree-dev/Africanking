# Contracts

Soroban smart contracts for the cooperative-management product (generation credits assigned to cooperative members).

## Toolchain

- Rust toolchain is pinned via `rust-toolchain.toml` at the repository root.
- Builds use the `wasm32-unknown-unknown` target and `--locked` so `Cargo.lock` is authoritative.

## Local validation

Run from `apps/contracts`:

```bash
cargo fmt --all -- --check
cargo test --locked
cargo build --locked --release --target wasm32-unknown-unknown
```

## CI

The `ci.yml` workflow runs the same commands on every change:

- `cargo fmt --all -- --check`
- `cargo test --locked`
- `cargo build --locked --release --target wasm32-unknown-unknown`

After the optimized build, CI verifies the expected WASM artifacts exist under `target/wasm32-unknown-unknown/release/` and fails if any tracked generated files change unexpectedly. Rust dependencies are cached keyed on `Cargo.lock`; the cache never bypasses `--locked`, so lockfile reproducibility is preserved.

## Reproducibility notes

- Checks are deterministic from a clean checkout.
- Missing required configuration (toolchain, target, lockfile) fails the job closed.
- No secrets are printed by the workflow.
