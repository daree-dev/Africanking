# Measurement Timestamp Integrity

## Timestamp normalization (issues #14, #174)

All timestamps submitted to bulk meter ingestion are normalized to **UTC**
before storage. The original source value and its UTC offset are retained
alongside the normalized instant for traceability and audit.

### Field mapping

| Stored column | Content |
|---|---|
| `reading_timestamp` | Normalized UTC ISO 8601 string (e.g. `2025-06-15T12:00:00.000Z`) |
| `source_timestamp` | Original value as submitted (e.g. `2025-06-15T09:00:00-03:00`) |
| `source_offset_minutes` | Parsed source offset in minutes east of UTC (`-180` for `-03:00`), or `null` for naive input |
| `interval_start` / `interval_end` | Normalized UTC half-open interval bounds `[start, end)` |
| `reading_date` | Calendar date in `YYYY-MM-DD`; date-only input maps to UTC midnight |

### Accepted forms

- ISO 8601 with an explicit offset: `2025-06-15T09:00:00-03:00`,
  `2025-06-15T12:00:00Z`, `2025-06-15 12:00:00+0530`.
- Naive device timestamps (no offset) are accepted as UTC and stored with
  `source_offset_minutes = null`. The raw value is still retained verbatim in
  `source_timestamp`, so the absence of zone information is explicit.
- Invalid calendar dates (for example `2024-02-30`) and malformed strings are
  rejected/quarantined as `invalid_timestamp`, never silently rolled over.

### Daylight-saving transitions

Because timestamps are normalized from their explicit offset to UTC, DST
transitions do not create ambiguity in stored data:

- A repeated fall-back wall time with two different offsets produces two
  distinct UTC instants.
- A spring-forward wall clock gap is normalized from the supplied offset; no
  local-time guessing is performed.
- If disambiguation matters, senders should include the numeric offset
  (`-02:00` vs `-03:00`) rather than a timezone name.

## Validation rules

| Rule | Outcome reason |
|---|---|
| Timestamp must be parseable ISO 8601 (with offset or naive-as-UTC) | `invalid_timestamp` |
| Timestamp must not exceed the +5 minute future skew | `timestamp_in_future` |
| Explicit `interval_end` must be strictly after start | `invalid_interval_bounds` |
| Interval duration must be within 1 minute … 31 days | `interval_too_short` / `interval_too_long` |
| `interval_minutes` must be an integer within bounds | `invalid_interval_bounds` / `interval_too_short` / `interval_too_long` |
| Energy must be nonnegative | `negative_energy` |
| Energy must fit canonical 6-decimal kWh precision | `precision_exceeded` |
| Energy must not exceed the meter capacity-derived bound (+2%) | `capacity_exceeded` |

These rules apply to bulk batch items on `POST /api/meters/readings`.
Field-level structural errors (missing required fields, wrong types) are
reported as `rejected` outcomes instead of quarantined samples.

## Interval overlap behavior

Intervals are half-open: `[start, end)`. Adjacent intervals that touch at a
boundary do not overlap. Overlap is evaluated per meter.

- **Within one batch:** a later sample whose interval overlaps an earlier
  accepted sample in the same request is quarantined as `overlapping_interval`
  with the offending index named in the error.
- **Against stored evidence:** a sample overlapping a stored reading for the
  same meter is quarantined as `overlapping_interval` with the conflicting row
  id in `existing_id`.
- **No overwrite:** overlaps are never merged, deleted, or silently replaced.
  Use the explicit correction workflow so the original row remains auditable.
- **Out-of-order arrival:** allowed as long as intervals do not overlap.
  Ordering is derived from UTC interval bounds, not arrival order.

### Idempotent replay vs overlap

Duplicate delivery is resolved by the stored idempotency identity
(`ingestion_idempotency_key` / `source_event_id`), not by timestamp alone:

- Identical replay (same identity, same value and timestamp) → `duplicate`
  outcome returning the original `reading_id`; no new row.
- Same identity with a different value or timestamp → `conflict` outcome; the
  stored row is preserved and a correction is required.
- Concurrent delivery that hits the unique index (`23505`) is re-read and
  classified as `duplicate` or `conflict`.

## Window bounds

- Future timestamps more than **5 minutes** ahead of request time are
  quarantined as `timestamp_in_future` (`out_of_window_future` in quarantine
  storage).
- Historical/backdated timestamps are accepted; there is no lookback window in
  this version. Cooperative administrators can review suspicious historical
  readings through the standard reading status workflow.

## Quarantine behavior

In `partial` acceptance mode, semantically rejected samples are retained in
`reading_quarantine` with `status = 'quarantined'`, a stable `reason_code`, the
original `payload`, `schema_version`, `source_event_id`, and meter/cooperative
scope. Quarantine records are never treated as accepted evidence and never feed
allocation or credit calculations.

The batch response reports each quarantine with its zero-based `index`,
`reason`, `error`, and `quarantine_id` when the evidence record was stored.
Structurally malformed samples are reported as `rejected` and are not persisted.

In `all_or_nothing` mode, a validation failure or conflict aborts the whole
batch with `422` and `persisted: false`; no reading or quarantine rows are
written. Valid siblings are marked `rejected` with an explicit "Not persisted"
message.

Administrators can inspect quarantine evidence, correct the sample, and
resubmit it explicitly. Re-submission goes through normal validation and
idempotency rules; the original quarantine record is retained.
