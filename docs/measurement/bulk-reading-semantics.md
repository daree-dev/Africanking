# Bulk Reading Ingestion — Per-Item Outcomes and Batch Semantics

Endpoint: `POST /api/meters/readings`

This contract covers issues #11, #12, #13, #14, #15, and #173. Every submitted
sample is validated independently and receives a stable outcome before any
accepted row is committed. A single invalid sample never leaves a caller
guessing which measurements were persisted.

## Request envelope

```jsonc
{
  "schema_version": "v2",          // optional; defaults to "v1" for compatibility
  "meter_id": "uuid",              // or serial_number + cooperative_id in v2
  "acceptance_mode": "partial",    // optional; "partial" (default) or "all_or_nothing"
  "readings": [ /* 1..1000 samples */ ]
}
```

- `schema_version` supports `v1` and `v2`. An unknown version returns `400`
  `{ "error": "unsupported_schema_version", "supported_versions": ["v1", "v2"] }`.
- `v2` requires a non-empty string `source_event_id` on every sample. Missing
  source identity is a request-level validation error (`400`). `v1` remains
  accepted without `source_event_id`.
- `readings` must be a non-empty array with at most 1000 samples.
- `acceptance_mode` must be `partial` or `all_or_nothing`; anything else returns
  `400` `invalid_acceptance_mode`.
- The meter must exist, be `active`, and belong to a cooperative in the
  authenticated session. Inactive meters return `400` with `code: "meter_inactive"`;
  cross-tenant access returns `403` `access_denied`.

## Two-phase processing

1. **Validate every sample before persisting anything.**
   Structural rules, timestamps, interval bounds, energy precision/units, and
   physical bounds are checked for the whole batch. Intra-batch overlaps are
   detected in the same pass.
2. **Preflight stored evidence.**
   For every sample that passed validation, the API checks idempotency identity
   and existing meter intervals before writing anything.
3. **Commit.**
   Each ready sample is inserted once. In `all_or_nothing` mode, any validation
   failure, conflict, or overlap aborts before the commit phase. In `partial`
   mode, ready samples are committed and every other sample receives its own
   non-persisted outcome.

## Per-item identity and outcomes

Each outcome always includes:

- `index`: zero-based position in the submitted `readings` array.
- `source_event_id`: the caller's stable event identity when supplied.
- `status`: one of `created`, `duplicate`, `conflict`, `quarantined`, `rejected`.
- `reading_id`: stored row id for `created` and `duplicate`; otherwise `null`.
- `existing_id`: stored row id that caused `duplicate`, `conflict`, or an
  overlap quarantine.
- `reason`: machine-readable reason for `quarantined` outcomes.
- `quarantine_id`: id of the retained quarantine evidence when available.
- `errors`: field-level messages for structurally invalid (`rejected`) samples.
- `error`: human-readable explanation for any non-accepted outcome.

| Status | Meaning | Persisted? |
|---|---|---|
| `created` | Sample validated and inserted atomically with its idempotency key. | Yes, new row |
| `duplicate` | Same idempotency identity and values already stored (safe replay). | No new write; existing row returned |
| `conflict` | Same identity but different stored value/timestamp. Never overwritten. | No |
| `quarantined` | Semantically invalid or overlapping sample; evidence retained in `reading_quarantine` in `partial` mode. | No accepted reading |
| `rejected` | Structurally invalid sample, or a valid sibling withheld by `all_or_nothing`. | No |

## Acceptance modes

### `partial` (default)

Valid samples are committed; invalid, overlapping, or conflicting samples do
not block their siblings. The endpoint returns `201` with per-item outcomes.

- Structurally malformed samples are `rejected`.
- Samples quarantined for timestamp, interval, overlap, energy, or capacity
  rules are written to `reading_quarantine` with the original payload and
  source identity.
- `persisted` is `true` when at least one outcome is `created` or `duplicate`.

### `all_or_nothing`

If any sample fails validation, conflicts with stored evidence, or overlaps a
stored interval, **nothing is written** — no reading rows and no quarantine
rows. The endpoint returns `422` with `persisted: false`, the same `outcomes`
shape, and explicit reasons. A sample that validated but was withheld is marked
`rejected` with `error: "Not persisted: another sample in this batch failed validation"`.

If every sample is valid (including safe `duplicate` replays), the batch commits
and returns `201` with `acceptance_mode: "all_or_nothing"`.

## Response shape

```jsonc
{
  "schema_version": "v2",
  "acceptance_mode": "partial",
  "persisted": true,
  "summary": {
    "total": 4,
    "accepted": 2,        // created + duplicates
    "created": 2,
    "duplicates": 0,
    "conflicts": 0,
    "quarantined": 1,
    "rejected": 1,
    "partial": true       // some, but not all, outcomes were accepted
  },
  "outcomes": [
    {
      "index": 0,
      "source_event_id": "evt-0",
      "status": "created",
      "reading_id": "stored-uuid-0"
    },
    {
      "index": 1,
      "source_event_id": "evt-1",
      "status": "rejected",
      "reading_id": null,
      "errors": ["kwh_injected or kwh_generated required"],
      "error": "kwh_injected or kwh_generated required"
    },
    {
      "index": 2,
      "source_event_id": "evt-2",
      "status": "created",
      "reading_id": "stored-uuid-2"
    },
    {
      "index": 3,
      "source_event_id": "evt-3",
      "status": "quarantined",
      "reading_id": null,
      "reason": "invalid_timestamp",
      "quarantine_id": "quarantine-uuid",
      "error": "Timestamp is not a valid ISO 8601 datetime with an explicit UTC offset (Z or ±HH:MM)"
    }
  ]
}
```

`all_or_nothing` failure response (`422`):

```jsonc
{
  "schema_version": "v1",
  "acceptance_mode": "all_or_nothing",
  "persisted": false,
  "message": "No reading was persisted: the batch failed validation in all_or_nothing mode.",
  "summary": { "total": 2, "accepted": 0, "created": 0, "quarantined": 0, "rejected": 2, "partial": false, "duplicates": 0, "conflicts": 0 },
  "outcomes": [ /* stable index + reason for every sample */ ]
}
```

## Validation rules and provenance

- **Units and precision:** energy is kWh with at most 6 decimal places
  (`kwh_generated`, `kwh_injected`, `kwh_self_consumed`). Values are never
  rounded or clamped. Negative values are quarantined as `negative_energy`;
  over-precise values as `precision_exceeded`.
- **Physical bound:** when `meters.capacity_kw` is known,
  `kwh_generated <= capacity_kw × (interval_minutes / 60) × 1.02`. Above the
  bound is quarantined as `capacity_exceeded`.
- **Timestamps:** normalized to UTC; the original value and parsed offset are
  stored in `source_timestamp` and `source_offset_minutes`. Explicit offsets
  (`Z` or `±HH:MM`) are normalized; naive device timestamps are treated as UTC
  with a `null` offset and retained verbatim. Timestamps beyond the 5-minute
  future skew are quarantined as `timestamp_in_future`; unparseable values as
  `invalid_timestamp`.
- **Intervals:** half-open `[interval_start, interval_end)`. Bounds are derived
  from `interval_end` when supplied, otherwise from `interval_minutes`
  (default 15). Invalid bounds are `invalid_interval_bounds`; durations outside
  1 minute … 31 days are `interval_too_short` / `interval_too_long`.
  Adjacent intervals do not overlap; out-of-order arrival is allowed.
- **Overlap:** overlaps within the batch or with stored rows for the same meter
  are quarantined as `overlapping_interval` with the conflicting id in
  `existing_id`. Readings are never silently merged or overwritten.
- **Source identity:** `source_event_id` and `source_metadata` are stored
  verbatim for audit. The response always echoes the submitted zero-based
  `index` and `source_event_id`.

## Idempotency, safe replay, and atomic commit

Each accepted reading stores:

```text
ingestion_idempotency_key = <meter_id>:<source_event_id | ts-<utc_iso>>:<interval_minutes>
```

The reading row and this idempotency record are the **same insert statement**;
a crash cannot commit one without the other. A unique index on
`(cooperative_id, ingestion_idempotency_key)` also serializes concurrent
deliveries:

- Identical replay (same identity, same value and timestamp) → `duplicate`
  with the original `reading_id` and `existing_id`; no new row.
- Same identity with a different value/timestamp → `conflict`; stored evidence
  is not rewritten.
- Concurrent unique violation (`23505`) → the winner row is re-read and
  classified as `duplicate` or `conflict` for the loser.

### Corrections and auditable history

Bulk ingestion never mutates or deletes stored evidence. A conflict directs the
caller to submit a correction through the correction workflow, which retains
the original row and links the replacement rather than overwriting history.
Quarantine rows remain available for administrator review and explicit replay.
A rejected/quarantined sample can be corrected and resubmitted; the original
evidence is preserved.

## HTTP status codes

| Code | Meaning |
|---|---|
| `201` | Batch processed. Inspect `summary` and `outcomes` for per-item results (including partial outcomes). |
| `422` | `all_or_nothing` batch aborted; `persisted` is `false` and nothing was written. |
| `400` | Request-level validation error (invalid JSON, unsupported version/mode, missing meter_id/readings, inactive meter, invalid v2 identity). |
| `403` | Authenticated caller is not a member of the meter's cooperative. |
| `404` | Meter not found. |

## Migration, rollout, and recovery

The accompanying additive migration is
`apps/api/db/migrations/20261222_reading_ingestion_outcomes.sql`.

1. Apply the migration before deploying the route:
   `alter table reading_quarantine` adds `meter_id`, `schema_version`,
   `source_event_id`, and `payload`, relaxes `member_id` to nullable, and adds
   lookup indexes plus the reading idempotency unique index.
2. Existing readings and quarantine rows remain valid; no historical values are
   rewritten.
3. Roll back by deploying the previous application build and dropping the
   newly added quarantine columns/indexes. Do not delete quarantine evidence.
   Restoring `member_id not null` requires resolving any quarantined rows that
   were created without a member.
4. Recovery: safe replay is idempotent; conflicts require a correction; a
   `422` `all_or_nothing` response guarantees no partial writes to compensate.

## Validation

Run the focused API tests after changes to this contract:

```bash
cd apps/api
npx vitest run __tests__/api/meters-readings.test.ts __tests__/api/meters-readings-batch.test.ts
```
