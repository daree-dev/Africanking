# Stellar Operation Reconciliation

This document defines how database operation states are reconciled against finalized
ledger data for the configured Stellar network. It covers the reconciliation rules,
safe derived-state corrections, audit logging, and the operator-facing dry-run and
per-operation repair output.

> Scope note: this tooling supports the cooperative-management product direction
> (generation credits assigned to cooperative members). It is not an external
> certificate marketplace and makes no I-REC/ESG certification claim.

## 1. Explicit network configuration

Reconciliation MUST run against an explicitly configured network. Nothing is inferred
from defaults. The following inputs are required and are recorded in every
reconciliation run's audit entry:

| Input | Purpose |
| --- | --- |
| `networkPassphrase` | Binds transaction hashes and signatures to the intended network. A mismatch with the configured RPC network is a hard failure. |
| `rpcEndpoint` | Soroban RPC URL used to fetch finalized transaction and event evidence. |
| `contractManifest` | Contract ID(s) and the manifest/version the operation was submitted against. Evidence from a different contract ID is not accepted. |
| `authorization` | The operator identity and role authorizing the reconciliation run. Only authorized operators may apply repairs; dry-run is read-only. |
| `simulation` / resource requirements | The recorded simulation result and resource footprint (footprint, resource fees) used at submission time, used to detect evidence that cannot belong to the submitted operation. |
| `finality` | The finality policy: a ledger is considered finalized only when it is at or below the network's finalized ledger sequence reported by the RPC endpoint. |

If any required input is missing or inconsistent (e.g. passphrase does not match the
RPC network, contract ID not in the manifest), reconciliation aborts before reading or
writing any operation state.

## 2. Submitted vs. confirmed

Operation states are explicitly separated:

- **submitted** — the transaction was built, simulated, signed, and submitted. This is
  not evidence of success.
- **confirmed** — the transaction is included in a finalized ledger and its events
  match the expected contract effect.
- **failed** — the transaction is included in a finalized ledger but reverted or
  returned an error result.
- **missing** — no finalized transaction is found for the recorded hash within the
  finality window.
- **conflicting** — finalized evidence exists but does not match the recorded
  operation (wrong contract, wrong event, mismatched resource footprint, or multiple
  distinct finalized transactions claiming the same business effect).

A database row MUST NOT be treated as completed based on submission alone. Only
finalized transaction and event evidence from the configured network can confirm an
operation.

## 3. Reconciliation rules

For each operation row, reconciliation fetches finalized evidence by transaction hash
and by contract event, then applies these rules:

1. **Confirmed** — finalized transaction succeeded and emitted the expected contract
   event for the recorded contract ID and operation. The row may be advanced to
   `confirmed` if it is not already.
2. **Failed** — finalized transaction reverted or returned an error. A row claiming
   `completed`/`confirmed` is a mismatch and may be corrected to `failed`.
3. **Missing** — no finalized transaction within the finality window. A row claiming
   `completed`/`confirmed` is a mismatch; it is reported but NOT auto-corrected
   (the transaction may still be in flight or the finality window may be too short).
4. **Conflicting** — evidence does not match the recorded operation, or duplicate
   finalized transactions claim the same business effect. Reported as a mismatch and
   NOT auto-corrected; requires operator review.

### Safe derived states only

Reconciliation corrects only safe derived states:

- `submitted` → `confirmed` when finalized success evidence matches.
- `submitted`/`completed`/`confirmed` → `failed` when finalized failure evidence matches.

It never deletes rows, never rewrites business amounts or member assignments, and
never auto-corrects `missing` or `conflicting` cases. Any correction that would
change a business effect (credit amount, recipient, allocation) is out of scope and
must be handled by an operator through the normal audited workflow.

## 4. Audit log

Every correction preserves the prior value. Each audit entry records:

- operation ID and prior state,
- new state,
- the evidence used (transaction hash, ledger sequence, event index),
- the network configuration (passphrase, RPC endpoint, contract manifest),
- the authorizing operator identity,
- timestamp and run ID.

Prior values are never overwritten in place without a corresponding audit entry.

## 5. Timeout / retry safety

Submitted operations may time out or be retried. To prevent duplicate business
effects:

- Retries reuse the same idempotency key / transaction intent and MUST NOT create a
  second business effect.
- Reconciliation treats multiple finalized transactions claiming the same business
  effect as **conflicting** and reports them rather than picking one.
- A retried submission that is still `submitted` is not advanced until finalized
  evidence confirms exactly one matching transaction.

## 6. Operator output

Reconciliation provides two modes:

- **Dry-run (default)** — reads finalized evidence and reports mismatches and the
  corrections that *would* be applied, without writing any state. This is the
  default and requires no write authorization.
- **Apply** — requires explicit authorization and writes only the safe derived-state
  corrections described in section 3, each with an audit entry.

Per-operation output includes: operation ID, recorded state, evidence classification
(`confirmed` / `failed` / `missing` / `conflicting`), proposed action
(`advance` / `correct-to-failed` / `report-only`), and the evidence reference.

Example dry-run output:

```
op-123  recorded=completed  evidence=failed       action=correct-to-failed  tx=abc...  ledger=12345
op-124  recorded=submitted  evidence=confirmed    action=advance            tx=def...  ledger=12346
op-125  recorded=completed  evidence=missing      action=report-only        tx=ghi...
op-126  recorded=submitted  evidence=conflicting  action=report-only        tx=jkl...  (duplicate effect)
```

## 7. Validation

Reconciliation is validated with deterministic fixtures covering:

- confirmed transaction evidence,
- failed transaction evidence,
- missing transaction evidence,
- conflicting transaction evidence (mismatched contract/event and duplicate effects).

Fixtures pin the network passphrase, RPC endpoint, contract manifest, and finality
ledger so results are reproducible.

## 8. Rollout and recovery

- Run in dry-run first and review the per-operation report before applying.
- Apply corrections in a single authorized run; each correction is audited with its
  prior value so it can be reviewed or reverted manually if needed.
- No schema migration is required: reconciliation only updates existing operation
  state fields and appends audit entries.
- If a run is interrupted, re-running is safe: already-corrected rows are idempotent
  and produce no further changes.
