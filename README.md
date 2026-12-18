# Project

## Stellar custody boundaries and minter key rotation

The server-side Stellar minter key is a high-impact secret. It must never be exposed to browser-facing configuration, client bundles, or public build artifacts.

### Custody boundaries

- Signing is isolated to server-side transaction infrastructure. Browser-facing configuration must not contain the minter secret, seed, or any signing material.
- The minter key is used only for server-side transaction construction and submission. Network passphrase, RPC endpoint, contract manifest, authorization, transaction simulation/resource requirements, and finality checks are explicit server-side configuration.
- Submitted operations are distinguished from confirmed operations. Timeout and retry recovery must be idempotent so retries cannot duplicate business effects.
- Generation credits remain assigned to cooperative members; this is not an external certificate marketplace or a claim of I-REC/ESG certification.

### Key provisioning

1. Generate the minter keypair in a controlled server-side environment.
2. Store the secret only in the server secret manager or deployment secret store; never commit it or place it in browser-facing env vars.
3. Configure the public key, network passphrase, RPC endpoint, and contract manifest on the server.
4. Verify the server can simulate and submit transactions without exposing signing material to clients.

### Rotation

1. Provision a replacement minter keypair server-side.
2. Grant the replacement key the required on-chain authorization/role while the current key remains active.
3. Deploy the replacement key to server-side transaction infrastructure without changing the user-facing API contract.
4. Rehearse the rotation on testnet, confirming submitted vs. confirmed operations and retry idempotency.
5. Switch traffic to the replacement key, then revoke the old key.

### Access auditing

- Restrict access to the minter secret to the minimum server operators and deployment systems required.
- Audit secret access, deployment changes, and signing infrastructure logs.
- Review access periodically and after any operator or deployment change.

### Emergency revocation

1. Revoke the compromised minter key on-chain and in the secret store.
2. Promote the pre-provisioned replacement minter key.
3. Rotate any related server credentials and review audit logs.
4. Confirm recovery with a testnet or controlled transaction and verify no duplicate business effects.

### Validation

- Verify production build artifacts contain no secret material.
- Rehearse a testnet key rotation and confirm the user-facing API contract is unchanged.
