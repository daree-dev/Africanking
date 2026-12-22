# Community Governance Contract

Cooperative governance for generation-credit allocation decisions. Proposals are
recorded on-chain and decided by eligible cooperative members; this contract is
not an external certificate marketplace and makes no I-REC/ESG certification
claims.

## Governance state machine

### Eligible voters and snapshot timing

- Eligible voters are the cooperative members registered in the membership
  registry at the moment a proposal is created. The eligible-voter set is
  snapshotted into proposal storage at creation time, so later membership
  changes (additions or removals) do not alter who may vote on an existing
  proposal.
- A member removed after the snapshot may still vote on proposals created while
  they were a member; a member added after the snapshot may not vote on that
  proposal.
- Each eligible address may cast exactly one vote per proposal. Duplicate votes
  are rejected.

### Proposal states

| State | Meaning |
| --- | --- |
| `Open` | Created and accepting votes until `deadline`. |
| `Passed` | Finalized after the deadline with quorum met and `yes > no`. |
| `Rejected` | Finalized after the deadline with quorum met and `yes <= no` (ties reject). |
| `Expired` | Finalized after the deadline with quorum not met. |

### Quorum, tie, and expiry behavior

- Quorum is expressed as a minimum number of distinct votes cast (or a
  configured threshold) and is evaluated at finalization.
- Ties (`yes == no`) resolve to `Rejected`; there is no implicit tie-breaker.
- Proposals whose deadline has passed without quorum resolve to `Expired`.
- Voting is only accepted while the proposal is `Open` and the ledger timestamp
  is strictly before `deadline`; votes outside the window are rejected.

### Finalization and idempotency

- `finalize` may only be called after `deadline`. Calling it again on an already
  finalized proposal is a no-op that returns the stored result, so finalization
  is idempotent and replay-safe.
- Finalization emits a result event containing the proposal id, final state,
  yes/no counts, and quorum outcome.

### Authority boundaries

- Proposals and their results are advisory records only. This contract never
  moves funds, mints or transfers generation credits, or upgrades other
  contracts on behalf of a proposal. Any downstream action must be performed by
  an explicitly authorized caller through its own contract entry point.

## Storage and migration notes

- Proposal records gain snapshot voter set, vote tallies, deadline, and final
  state fields. Existing proposal records without these fields must be migrated
  or treated as non-voting legacy records before enabling voting; document the
  migration in the deployment runbook.
- Event payloads are additive; existing proposal-creation events are unchanged.

## Validation

Contract tests cover membership changes after snapshot, duplicate votes,
quorum boundary cases, votes after expiry, tie resolution, and finalization
idempotency.
