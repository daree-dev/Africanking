# Stellar Event Indexer for Cooperative Contract Activity

This document specifies the durable Soroban event indexer that backs cooperative-scoped generation and allocation history. It is a design and rollout reference for issue #227; it does not change the product direction (generation credits are assigned to cooperative members, not an external certificate marketplace, and no I-REC/ESG certification is claimed).

## 1. Scope

- Ingest Soroban contract events for cooperative contracts into a durable, replayable index.
- Persist network, contract, ledger, transaction, and event identity for every indexed event.
- Make ingestion restartable and idempotent, with gap detection and bounded backfill.
- Expose cooperative-scoped indexed history through a read-only API.
- Preserve existing persisted data and API compatibility; any schema change is additive and versioned.

## 2. Explicit configuration

All of the following must be explicit configuration, never implicit defaults:

| Setting | Purpose |
| --- | --- |
| `STELLAR_NETWORK_PASSPHRASE` | Network identity; stored on every indexed row and used to reject cross-network replay. |
| `STELLAR_RPC_ENDPOINT` | Soroban RPC base URL used for `getEvents` and ledger metadata. |
| `STELLAR_CONTRACT_MANIFEST` | Versioned list of `{contractId, cooperativeId, eventTopics}` the indexer is authorized to ingest. |
| `STELLAR_INDEXER_AUTH` | Credential/role used for RPC access and for the read-only API. |
| `STELLAR_FINALITY_LEDGERS` | Number of ledgers behind the latest ledger treated as final before events are marked confirmed. |
| `STELLAR_BACKFILL_MAX_LEDGERS` | Upper bound on a single backfill window. |

Transaction simulation and resource requirements are handled by the submitting service, not the indexer. The indexer only reads confirmed events; it never submits transactions.

## 3. Data schema (additive)

```sql
CREATE TABLE stellar_indexer_cursor (
  network_passphrase TEXT NOT NULL,
  contract_id        TEXT NOT NULL,
  last_ledger        BIGINT NOT NULL,
  last_event_id      TEXT,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (network_passphrase, contract_id)
);

CREATE TABLE stellar_indexed_event (
  network_passphrase TEXT NOT NULL,
  contract_id        TEXT NOT NULL,
  cooperative_id     UUID NOT NULL,
  ledger             BIGINT NOT NULL,
  transaction_hash   TEXT NOT NULL,
  event_id           TEXT NOT NULL,
  topic              TEXT NOT NULL,
  payload            JSONB NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('pending','confirmed')),
  indexed_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (network_passphrase, contract_id, ledger, transaction_hash, event_id)
);

CREATE INDEX stellar_indexed_event_coop_idx
  ON stellar_indexed_event (cooperative_id, ledger DESC);
```

The composite primary key is the idempotency guarantee: replaying the same range cannot create duplicates. `cooperative_id` is resolved from the contract manifest, enforcing tenant isolation at write time.

## 4. Ingestion semantics

1. **Durable cursor.** For each `(network_passphrase, contract_id)`, read `last_ledger`/`last_event_id` from `stellar_indexer_cursor` before fetching. Advance the cursor in the same transaction that inserts the batch, so a crash never loses or double-applies progress.
2. **Idempotent writes.** Insert with `ON CONFLICT DO NOTHING` on the composite primary key. Replaying any range is a no-op for already-indexed events.
3. **Restartable.** On startup, resume from the persisted cursor; no in-memory state is required for correctness.
4. **Gap detection.** Compare the fetched ledger range against the cursor. If the RPC returns a range that does not start at `last_ledger + 1`, or a ledger is missing, record a gap and do not advance the cursor past it.
5. **Bounded backfill.** Backfill in windows of at most `STELLAR_BACKFILL_MAX_LEDGERS`. Each window is committed independently so a failure only retries the current window.
6. **Finality.** Events are written as `pending` until `latest_ledger - event_ledger >= STELLAR_FINALITY_LEDGERS`, then promoted to `confirmed`. The read-only API exposes only `confirmed` events by default.
7. **Submitted vs confirmed.** The indexer never treats a submitted transaction as confirmed; only events observed on a finalized ledger are surfaced as confirmed history.
8. **Timeout/retry recovery.** Retries re-fetch the same window and rely on the composite key for deduplication, so business effects (e.g. allocation history rows) are never duplicated.

## 5. Read-only API

`GET /api/cooperatives/:cooperativeId/stellar-history?fromLedger=&toLedger=&cursor=&limit=`

- Scoped to the authenticated cooperative; requests for another cooperative return `403`.
- Returns only `confirmed` events by default; `includePending=true` is opt-in and clearly labeled.
- Paginated by `(ledger, transaction_hash, event_id)` with a stable cursor.
- Read-only: no write endpoints are exposed by this API.

## 6. Validation

- **Replay fixture range twice:** ingest a fixture ledger range, reset the cursor to the start of the range, ingest again, and assert row count and contents are unchanged (no duplicates).
- **Simulated cursor gap:** advance the cursor past a ledger, ingest, and assert the gap is detected, the cursor does not advance past it, and bounded backfill recovers the missing events.
- **Restart recovery:** kill the indexer mid-window and assert resume from the persisted cursor with no duplicates.
- **Tenant isolation:** assert a cooperative cannot read another cooperative's history.

## 7. Migration and rollout

- Schema changes are additive (`CREATE TABLE`/`CREATE INDEX`); no existing tables are altered or dropped.
- Rollout: deploy schema migration, then start the indexer with `STELLAR_FINALITY_LEDGERS` set conservatively, backfill from the contract deployment ledger in bounded windows, and enable the read-only API once backfill completes.
- Recovery: to re-index a range, reset the cursor to `range_start - 1` and let bounded backfill replay; idempotent writes guarantee no duplicates.
- Rollback: disable the read-only API and stop the indexer; indexed tables can remain in place without affecting existing cooperative-management behavior.
