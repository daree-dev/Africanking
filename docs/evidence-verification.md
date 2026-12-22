# Generation Evidence References & Verification Boundary

This document specifies how on-chain generation events in the energy distribution
contract link to reviewed off-chain evidence **without** storing personal data or
raw meter readings on-chain. It is scoped to the cooperative-management product
direction: generation credits are assigned to cooperative members. It is **not**
an external certificate marketplace and makes **no** claim of I-REC/ESG
certification.

## 1. Evidence reference format

An evidence reference is a fixed, non-identifying descriptor. It is bound to a
cooperative, a reporting period, and an operation ID, and carries a hash of the
reviewed off-chain evidence bundle.

```
evidence_ref = {
  version:      u32,        // format version, currently 1
  hash_alg:     u8,         // 1 = SHA-256 (only value accepted today)
  evidence_hash: [u8; 32],  // SHA-256 of the canonical evidence bundle
  cooperative:  Address,    // cooperative the generation belongs to
  period:       u32,        // reporting period (e.g. YYYYMM or epoch index)
  operation_id: [u8; 32],   // replay-safe operation identifier
}
```

### Hash semantics

- `evidence_hash` is the SHA-256 digest of the **canonical evidence bundle**
  (see §3). It is a commitment only; the bundle itself stays off-chain.
- The hash is computed over the canonical serialization of the reviewed bundle,
  not over raw meter payloads. Two bundles that differ in any reviewed field
  produce different hashes.
- `hash_alg` is versioned so a future algorithm can be introduced without
  ambiguity. Unknown `hash_alg` values MUST be rejected (fail-closed).

### Version semantics

- `version` identifies the evidence reference schema. Version `1` is the only
  accepted value today.
- Unknown or future `version` values MUST be rejected by the contract
  (fail-closed) rather than silently accepted.
- Any change to the field set or hash semantics requires a new `version` and a
  documented migration path (see §5).

## 2. Binding to cooperative, period, and operation ID

Every on-chain generation event that references evidence MUST include:

- `cooperative`: the cooperative address the generation is credited to.
- `period`: the reporting period the evidence covers.
- `operation_id`: a replay-safe identifier for the mint/distribution operation.

The contract MUST enforce that:

- The `cooperative` in the evidence reference matches the cooperative being
  credited; mismatches are rejected.
- The `operation_id` is unique per cooperative/period; a replayed operation ID
  is rejected so the same evidence cannot be credited twice.
- Authorization is fail-closed: only an authorized cooperative operator may
  submit a generation event with an evidence reference.

## 3. What stays off-chain (verification boundary)

The following MUST NOT be written on-chain, in events or storage:

- Member names, emails, or any personal identifier.
- Raw meter readings or raw meter payloads.
- The evidence bundle itself (documents, images, signed readings).

Only the `evidence_ref` descriptor above is written on-chain. The verification
boundary is:

1. **Off-chain:** reviewers collect and review the evidence bundle, then compute
   its canonical SHA-256 hash.
2. **On-chain:** the contract records the `evidence_ref` (hash + version +
   binding fields) in the generation event and rejects malformed, unknown-version,
   or replayed references.
3. **Verification:** any party can re-hash the off-chain bundle and compare it to
   `evidence_hash`, and confirm the cooperative/period/operation binding on-chain.
   The contract does not attest to the truth of the off-chain data; it only
   commits to a reviewed bundle and prevents replay.

## 4. API mint flow

The API mint flow MUST construct the `evidence_ref` from reviewed off-chain
metadata only, never from raw member or meter data, and MUST pass the
cooperative, period, and operation ID through to the contract call. The API MUST
not log or persist personal data alongside the reference.

## 5. Migration & rollout

- Existing generation events without an evidence reference remain valid; the
  reference is additive and does not change existing storage layout.
- New events SHOULD include an evidence reference. Rollout is versioned via
  `version`; no destructive migration is required.
- If a future version changes the schema, introduce it under a new `version`
  and keep version `1` readable for existing events.
- Recovery: because the bundle stays off-chain, operators must retain the
  canonical bundle and its hash so references remain verifiable after rollout.

## 6. Validation

Contract tests MUST cover:

- Valid evidence reference accepted and emitted in the generation event.
- Rejection of unknown `version` and unknown `hash_alg` (fail-closed).
- Rejection of cooperative mismatch and replayed `operation_id`.
- Assertion that no name, email, raw meter payload, or personal identifier is
  present in emitted event fields or storage.
