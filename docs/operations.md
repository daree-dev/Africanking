# Operations Runbook

This document covers operational procedures for the server-side Stellar minter key used by the cooperative-management API. Generation credits are assigned to cooperative members; this is not an external certificate marketplace and does not claim I-REC/ESG certification.

## Custody boundaries

- The Stellar minter secret key is a high-impact secret. It MUST live only in server-side transaction infrastructure (API process environment / secret manager).
- The secret MUST NOT be exposed to browser-facing configuration, client bundles, public env vars (e.g. `NEXT_PUBLIC_*`), logs, or API responses.
- Signing is isolated to the server-side transaction module. No client code path may sign or hold the minter key.
- Production build artifacts MUST be verified to contain no secret material before release (see Validation).

## Network and transaction configuration

Make the following explicit in server configuration and verify per environment:

- **Network passphrase** — must match the target network (testnet vs. mainnet). A mismatch invalidates signatures.
- **RPC endpoint** — the Soroban/Stellar RPC URL used for simulation and submission.
- **Contract manifest** — the deployed contract ID and manifest the API targets.
- **Authorization** — the minter account's on-chain authorization for the target contract.
- **Transaction simulation / resource requirements** — simulate before submit and honor returned resource requirements.
- **Finality** — distinguish *submitted* from *confirmed* operations. Only a confirmed transaction counts as a completed business effect.

### Submitted vs. confirmed and retry safety

- Record the transaction hash on submission. A submitted-but-unconfirmed operation is not final.
- Timeout/retry recovery MUST NOT duplicate business effects: before retrying, check whether the previously submitted transaction hash was confirmed on-chain, and use idempotency keys tied to the business operation so a retry cannot create a second effect.

## Key provisioning

1. Generate the minter keypair in a controlled environment; never generate in a browser or CI log.
2. Store the secret in the server-side secret manager; inject at runtime only into the API process.
3. Fund and authorize the minter account for the target contract per the contract manifest.
4. Confirm the public key is recorded in operational inventory; the secret is never recorded in docs or tickets.

## Key rotation

Rotation supports a rehearsed replacement minter without changing the user-facing API contract.

1. Provision a new minter keypair and authorize it for the target contract (see provisioning).
2. Deploy the new secret to server-side infrastructure alongside the old key (dual-key window).
3. Rehearse on testnet first: perform a rotation and confirm submitted vs. confirmed behavior and retry safety.
4. Switch signing to the new key; verify a confirmed transaction succeeds.
5. Revoke the old key's authorization and remove the old secret from the secret manager.
6. The user-facing API contract is unchanged; no client changes are required.

## Access auditing

- Restrict secret-manager access to the minimal set of operators/service identities (least privilege).
- Enable access logging on the secret manager and review access periodically.
- Audit who can read the minter secret and who can deploy the API; keep the lists minimal and current.

## Emergency revocation

1. Immediately revoke the minter account's on-chain authorization for the target contract.
2. Remove/rotate the secret in the secret manager and redeploy the API with a replacement key.
3. Preserve existing data; no schema migration is required for key rotation.
4. Record the incident, timeline, and any submitted-but-unconfirmed transactions that may need reconciliation.

## Validation

- Verify production build artifacts contain no secret (grep build output for the secret/public env leakage).
- Rehearse a testnet key rotation end-to-end, confirming submitted vs. confirmed handling and that retries do not duplicate business effects.
