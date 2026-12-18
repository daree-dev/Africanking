# Cooperative Generation Credits

A cooperative-management product where generation credits are assigned to cooperative members. This is **not** an external certificate marketplace and makes **no** claim of I-REC/ESG certification.

## Contracts: deployment and verification tooling

The factory contract is unit-tested; the tooling below lets contributors reliably configure, deploy, and verify it on testnet.

### Prerequisites

- `stellar` CLI (or `soroban` CLI) installed and on `PATH`
- Rust toolchain with the `wasm32-unknown-unknown` target
- A dedicated **test identity** for testnet (never reuse a production key)

### Signing keys (secure local / CI secret configuration)

Signing keys are never committed. Provide them via environment variables or your CI secret store:

```sh
# Local: export from your secret manager, or use a stellar identity
export STELLAR_SECRET_KEY="$(stellar keys show <test-identity>)"
# CI: inject STELLAR_SECRET_KEY from the repository/CI secret configuration
```

The deployment script reads `STELLAR_SECRET_KEY` (or `--identity <name>` to use a locally configured `stellar` identity) and fails closed if neither is provided.

### Build, upload, initialize, and deploy a sample cooperative

```sh
# 1. Dry run: prints intended addresses, WASM hashes, and parameters without submitting anything
./scripts/deploy-cooperative.sh --network testnet --dry-run

# 2. Real deployment on testnet using a dedicated test identity
./scripts/deploy-cooperative.sh --network testnet --identity <test-identity>
```

The script performs, in order:

1. Builds the approved WASM artifacts (`cargo build --target wasm32-unknown-unknown --release`).
2. Uploads the approved WASM hashes to the target network.
3. Initializes the registry/factory contract with the uploaded WASM hashes.
4. Deploys a sample cooperative (generation credits assigned to cooperative members).

### Generated manifest

Each run writes `deployments/<network>-manifest.json` recording:

- `network`
- `wasmHashes` (per contract)
- `contractIds` (registry/factory and sample cooperative)
- `transactions` (deployment transaction links)

Commit the manifest for the target network so registry pointers can be verified. Do not commit secrets.

### Verification

After deployment, verify all registry pointers resolve to the recorded contract IDs and WASM hashes:

```sh
./scripts/deploy-cooperative.sh --network testnet --verify --manifest deployments/testnet-manifest.json
```

### Rollout / recovery notes

- Deployments are additive: existing registry entries and persisted cooperative data are preserved.
- To roll forward, re-run the script with the same identity; the manifest is overwritten with the new contract IDs and transaction links.
- To recover, restore the previous manifest and re-point the registry using the recorded contract IDs. No destructive migration is required.
- Verify event/storage compatibility and WASM-size impact before promoting a new WASM hash to testnet.
