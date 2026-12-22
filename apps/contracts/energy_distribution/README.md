# Energy Distribution Contract

## Overview

This contract distributes generation credits (integer token subunits) to cooperative members according to configured distribution percentages. It is part of the cooperative-management product direction: credits are assigned to cooperative members, not to an external certificate marketplace, and this contract makes no I-REC/ESG certification claim.

## Proportional Allocation

Allocation is exact and overflow-safe.

### Deterministic remainder handling

Given a generation amount `total` (in integer subunits) and member weights/percentages `w_i`:

1. Each member's base share is `floor(total * w_i / sum(w))`, computed with checked arithmetic.
2. The sum of base shares is `<= total`; the remainder `r = total - sum(base shares)` is distributed deterministically.
3. Remainder subunits are assigned one at a time in descending order of fractional remainder `(total * w_i) mod sum(w)`, breaking ties by ascending member index (stable, deterministic).
4. The invariant `sum(allocated_i) == total` holds for every valid input.

### Bounds and checked arithmetic

- All multiplications and additions use checked arithmetic (`checked_mul`, `checked_add`, `checked_sub`).
- Inputs that would overflow `i128` (e.g. `total * w_i` exceeding `i128::MAX`) are rejected with an explicit error rather than wrapping or saturating.
- Zero total, empty member sets, and weights summing to zero are rejected.
- Percentages/weights must be non-negative and within supported bounds; invalid inputs fail closed.

### Auditability

Each allocation result exposes per-member detail: member address, weight, base share, remainder bonus, and final allocated amount. This allows auditing each member's share against the generation amount. Allocation events/storage remain compatible with existing persisted state; no migration is required for existing records.

## Versioned Participation Shares

Overwriting the current member percentages would prevent the contract from proving which allocation terms applied to historical generation. Participation shares are therefore versioned on-chain.

### Share-version representation

- Each share configuration is stored as an immutable, bounded version record identified by a monotonically increasing `u32` version number (bounded to `u32::MAX`; further updates fail closed once the bound is reached).
- A version record captures the member weights/percentages and the ledger timestamp/sequence at which it becomes effective (`effective_at`).
- The active version pointer is stored separately from the version records, so historical versions are never mutated or deleted.
- The representation is upgrade-compatible: existing persisted state without version records is treated as version `0` (the legacy/initial configuration), so no destructive migration is required.

### Effective activation

- A share update creates a new version with an `effective_at` activation boundary rather than overwriting the active weights in place.
- Allocation for a generation record resolves the share version that was effective at the generation's recorded timestamp/sequence, so updates before or after a generation do not retroactively change its outcome.
- Activation boundaries are explicit: a generation recorded at or after `effective_at` uses the new version; a generation recorded before it uses the prior version.

### Immutability of recorded outcomes

- Once a generation record is written, its allocation outcome and the share version used are fixed. Subsequent share updates cannot alter already recorded allocation outcomes.
- Each generation record exposes the share version used (`version`), enabling audit of which allocation terms applied to historical generation.

## Testing

Property-based tests cover member counts, percentage distributions, precision boundaries, and maximum values, asserting the exact-sum invariant and rejection of overflowing/invalid inputs. Contract tests cover invariants, invalid inputs, and upgrade compatibility, including share updates before/after generation, activation boundaries, and storage/version migration compatibility.

## Validation

Run the contract test suite (e.g. `cargo test -p energy_distribution`) and report exact commands and results in the PR. Do not claim production readiness based only on local happy-path testing.

## Migration and Rollout

- Existing persisted generation records without a stored version are interpreted as version `0` (legacy configuration); no data rewrite is required.
- New share updates append version records and advance the active pointer; rollout should verify the version bound (`u32::MAX`) and activation timestamps before deployment.
- Verify event/storage compatibility and resource or WASM-size impact before deployment.
