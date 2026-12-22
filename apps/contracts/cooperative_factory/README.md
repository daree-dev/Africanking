# CooperativeFactory

Factory contract that deploys cooperative instances and assigns generation credits to cooperative members. This is not an external certificate marketplace and does not claim I-REC/ESG certification.

## WASM hash rotation

The factory stores the approved child WASM hashes used when deploying new cooperatives. Because production deployments depend on these hashes, rotation follows an explicit, fail-closed process.

### Authorization

- Only the factory admin (the address configured as the contract admin) may authorize a new approved WASM hash.
- Rotation is **not** immediate: the admin proposes a new hash, and the change is only applied after an explicit activation step. This delayed two-step flow gives operators time to review the proposal and prevents a single compromised key from silently swapping the child WASM.
- For high-risk environments, the admin address should be a multisig account; the contract enforces that only that admin address can propose or activate a rotation.
- Unauthorized callers (any address other than the admin) are rejected and the stored hash is left unchanged.

### Auditable event

Every successful rotation emits an event containing:

- the previous (old) approved hash,
- the new approved hash,
- the activation version (monotonically increasing counter incremented on each activation).

This allows off-chain indexers and operators to reconstruct the full rotation history.

### Existing cooperatives

Already deployed cooperative instances are **unaffected** by factory hash changes. Each cooperative stores its own WASM hash / contract reference at deployment time; rotating the factory's approved hash only affects cooperatives deployed after activation. No retroactive mutation of existing instances occurs.

### Rollout and recovery

1. Deploy the updated factory and verify the admin address (preferably a multisig).
2. Propose the new approved WASM hash via the admin-only proposal entry point.
3. Review the emitted proposal event and confirm the new hash matches the audited build.
4. Activate the rotation; confirm the emitted rotation event reports the expected old hash, new hash, and activation version.
5. New cooperative deployments use the new hash; existing cooperatives continue operating on their original hash.

Recovery: if a rotation is proposed in error, do not activate it; propose and activate the correct hash instead. Because existing instances are never mutated, recovery does not require migrating deployed cooperatives.

## Validation

Contract tests cover:

- unauthorized rotation attempts are rejected (fail-closed),
- valid rotation emits the expected event with old hash, new hash, and activation version,
- repeated rotations increment the activation version and update the stored hash,
- existing cooperative instances remain unchanged after a factory hash rotation.
