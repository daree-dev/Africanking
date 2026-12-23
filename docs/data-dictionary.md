# Data Dictionary and Migration Ownership

This document describes every table, its columns, units, status transitions, and migration ownership rules. It is the canonical reference for schema changes.

---

## Schema ownership

**Canonical source for schema changes:** Supabase project schema editor and any SQL migration files under `supabase/migrations/`. All schema changes must go through a migration file — do not alter tables directly in the Supabase dashboard on a shared environment.

**Supported migration workflow:**

1. Create a new migration: `supabase migration new <descriptive-name>`
2. Write the SQL in the generated file under `supabase/migrations/`.
3. Apply locally: `supabase db reset` (destroys and recreates) or `supabase migration up` (incremental).
4. Commit the migration file alongside the application code that depends on it.
5. On deploy, run `supabase migration up` against the target environment before deploying the application.

**TypeScript types** are maintained manually in `apps/web/lib/types/database.ts`. After a schema change, update that file to match.

---

## Energy units

All energy quantities stored in this database use **kilowatt-hours (kWh)** unless a column name says otherwise. `power_watts` is an instantaneous measurement in **watts (W)**. Timestamps are stored as ISO-8601 strings in UTC.

### Canonical precision and subunits

- **Stored energy quantities** (`readings.kwh_generated`, `readings.kwh_self_consumed`, `certificates.total_kwh`, `retirements.kwh_retired`) are `numeric` and are canonicalised to **6 decimal places (micro-kWh, 10⁻⁶ kWh)**. Values with more than 6 decimal places are **rejected** at ingestion with an explicit validation error; they are never rounded or clamped silently.
- **On-chain quantities** are integer subunits. The `energy_token` contract uses 7 decimal places (Stellar asset precision), so `1 kWh = 1 token = 10_000_000` subunits. `mint_logs.amount_hdrop` records the integer subunit amount. Conversion from kWh to subunits is exact at 6 decimal places (multiply by 10⁷); any value that would not convert to an integer subunit count is rejected before minting.
- **Power** (`readings.power_watts`) is stored in watts with at most 3 decimal places (milliwatts). Values with finer precision are rejected.
- **Capacity** (`meters.capacity_kw`, `prosumers.panel_capacity_kw`) is stored in kilowatts with at most 3 decimal places.

### Physical bounds and tolerance policy

Validation is applied at ingestion (`POST /api/readings` and the ingestion pipeline) and returns explicit field-level errors; nothing is silently rounded or clamped.

| Rule | Bound | Tolerance |
|------|-------|-----------|
| Nonnegative energy | `kwh_generated >= 0`, `kwh_self_consumed >= 0` | None — negative values are always rejected |
| Self-consumption vs generation | `kwh_self_consumed <= kwh_generated` | None — rejected if exceeded |
| Per-reading cap | `kwh_generated <= 1000` kWh | None (existing `createReadingSchema` cap) |
| Capacity-derived bound | `kwh_generated <= capacity_kw × (interval_minutes / 60)` | **+2 %** relative tolerance to absorb inverter/nameplate measurement error and rounding of `capacity_kw`; a reading above `capacity × hours × 1.02` is rejected with reason `capacity_exceeded` |
| Instantaneous power | `power_watts <= capacity_kw × 1000` | **+2 %** relative tolerance; above that is rejected with reason `power_exceeds_capacity` |
| Interval duration | `interval_minutes` must be one of the configured allowed intervals (default `15`, `30`, `60`) | None — other values are rejected with reason `interval_not_allowed` |

The 2 % tolerance is a single documented constant shared by the API and ingestion code. It is not configurable per cooperative in this version.

---

## Timestamp integrity

### UTC normalisation and traceability

All timestamps are stored in UTC (`timestamptz`). When a reading arrives with an offset or a local wall-clock time:

- `reading_timestamp` is normalised to UTC.
- The **source offset** (e.g. `-05:00`) is retained in
  `readings.source_offset_minutes` (integer minutes east of UTC).
- The **original source value** exactly as delivered is retained verbatim in
  `readings.source_timestamp` (text).
- `readings.source_timezone` (text, IANA name) is retained when the sender supplies it.

The normalised UTC value is the only value used for interval, overlap, and certificate-period calculations. The raw value and offset exist solely for traceability and audit; they are never rewritten after insert.

### Interval bounds and overlap behaviour

- Each reading covers `[reading_timestamp, reading_timestamp + interval_minutes)` — a half-open interval. Adjacent readings that touch at a boundary (end of one equals start of the next) do **not** overlap.
- Overlap is evaluated **per meter** (`meter_id`). Readings from different meters never conflict.
- **Overlap policy: quarantine.** A reading whose interval overlaps an accepted reading for the same meter is quarantined with reason `overlapping_interval` and the conflicting reading id is returned as `existing_id`. There is no silent overwrite and no automatic merge.
- **Duplicate delivery** (same idempotency identity, same values and timestamp) is treated as an idempotent replay: the existing row is returned as `duplicate` and no new row is created. A duplicate identity with *different* values is reported as `conflict` and must be submitted as a correction (see below).
- **Out-of-order arrival** is allowed as long as intervals do not overlap. Arrival order does not affect stored ordering; ordering is always by `reading_timestamp`.

### Daylight-saving transitions

- Readings are validated against UTC instants, so a repeated local hour (fall-back) produces two distinct UTC intervals and both are accepted.
- A skipped local hour (spring-forward) produces a gap; gaps are permitted and are not treated as errors.
- If a sender supplies a local wall-clock time with an ambiguous or nonexistent offset, the reading is rejected with reason `ambiguous_local_time` unless an explicit offset is included.

### Window bounds and quarantine

- Readings more than the allowed clock skew in the future (`READING_MAX_FUTURE_MINUTES`, default 5 minutes) are **quarantined** with reason `timestamp_in_future` (stored as `out_of_window_future`). Historical readings are accepted; no lookback window is enforced in this version.
- Bulk ingestion writes quarantined evidence to `reading_quarantine` in `partial` mode and excludes it from verification and minting. `all_or_nothing` mode aborts the whole batch with `422` and writes nothing.
- Quarantined and rejected readings are visible to cooperative administrators, together with `reason_code` and `reason_detail`. Stable machine-readable codes include `timestamp_unparseable`, `out_of_window_future`, `interval_invalid`, `interval_too_short`, `interval_too_long`, `interval_overlap`, `negative_energy`, `precision_exceeded`, and `capacity_exceeded`.
- Administrators may re-submit a corrected reading; the original quarantined evidence is retained.

### Corrections and auditable history

Corrections never rewrite evidence in place. A correction inserts a new reading row and marks the superseded row `status = 'superseded'` with `superseded_by` pointing at the replacement. Both rows remain queryable. A superseded reading cannot be verified or minted.

---

## Tables

### `cooperatives`

Represents an electricity cooperative that uses Africanking to manage generation credits among its members.

| Column | Type | Nullable | Description |
|--------|------|----------|-------------|
| `id` | uuid | no | Primary key |
| `name` | text | no | Display name of the cooperative |
| `location` | text | yes | City or locality |
| `province` | text | yes | Province or state |
| `country` | text | no | Country code or name |
| `technology` | enum | no | Primary generation technology: `solar`, `wind`, `hydro`, `mixed` |
| `admin_stellar_address` | text | no | Stellar public key of the cooperative administrator |
| `token_contract_address` | text | yes | Deployed `energy_token` contract address on Stellar |
| `distribution_contract_address` | text | yes | Deployed `energy_distribution` contract address on Stellar |
| `status` | enum | no | `active` or `inactive` |
| `created_at` | timestamptz | no | Row creation time (UTC) |

**Status transitions:** `active` → `inactive` (manual admin action). Inactive cooperatives are hidden from member dashboards but retained for audit history.

**Tenant ownership:** Each cooperative is its own tenant boundary. Rows in `members`, `meters`, `readings`, and `certificates` are scoped by `cooperative_id`.

---

### `prosumers` (members)

> **Note:** The table is named `prosumers` in the database; the application code and TypeScript types refer to this concept as `Member`. The `prosumers` name is a legacy of the early product direction and will be renamed to `members` in a future migration. See *Legacy fields and tables* below.

Represents an individual member of a cooperative who generates and/or consumes energy.

| Column | Type | Nullable | Description |
|--------|------|----------|-------------|
| `id` | uuid | no | Primary key |
| `stellar_address` | text | no | Stellar public key; used as the member's unique identity |
| `name` | text | yes | Display name |
| `hive_id` | text | no | Internal identifier within the cooperative's management system |
| `panel_capacity_kw` | numeric | yes | Installed generation capacity in kilowatts |
| `cooperative_id` | uuid | yes | Foreign key to `cooperatives.id` |
| `role` | enum | no | `prosumer` (generates and consumes), `copropietario` (co-owner, generates only), `mixed` |
| `created_at` | timestamptz | no | Row creation time (UTC) |

---

### `meters`

A physical or virtual measurement device associated with a cooperative member.

| Column | Type | Nullable | Description |
|--------|------|----------|-------------|
| `id` | uuid | no | Primary key |
| `cooperative_id` | uuid | no | Foreign key to `cooperatives.id` |
| `member_stellar_address` | text | no | Stellar address of the owning member |
| `device_type` | enum | no | `inverter`, `bidirectional_meter`, `smart_meter` |
| `manufacturer` | text | yes | Hardware manufacturer name |
| `model` | text | yes | Hardware model name |
| `serial_number` | text | yes | Physical serial number |
| `location_lat` | numeric | yes | Latitude (decimal degrees, WGS-84) |
| `location_lng` | numeric | yes | Longitude (decimal degrees, WGS-84) |
| `technology` | enum | no | `solar`, `wind`, `hydro`, `biomass` |
| `capacity_kw` | numeric | no | Nameplate capacity in kilowatts |
| `installed_at` | timestamptz | yes | Installation date (UTC) |
| `status` | enum | no | `active`, `inactive`, `maintenance` |
| `created_at` | timestamptz | no | Row creation time (UTC) |

**Status transitions:** `active` ↔ `maintenance` ↔ `inactive`. Readings are only processed for `active` meters.

---

### `readings`

A single energy measurement from a meter or member. Readings are the input to certificate minting.

| Column | Type | Nullable | Description |
|--------|------|----------|-------------|
| `id` | uuid | no | Primary key |
| `prosumer_id` | uuid | yes | Foreign key to `prosumers.id` (legacy path; prefer `meter_id`) |
| `meter_id` | uuid | yes | Foreign key to `meters.id` |
| `cooperative_id` | uuid | yes | Foreign key to `cooperatives.id` |
| `kwh_generated` | numeric | no | Energy generated in this interval, in kWh |
| `kwh_self_consumed` | numeric | yes | Energy consumed on-site in this interval, in kWh |
| `power_watts` | numeric | yes | Instantaneous power at the time of reading, in W |
| `interval_minutes` | integer | no | Duration this reading covers, in minutes (default 15) |
| `reading_date` | date | yes | Calendar date of the reading (UTC) |
| `reading_timestamp` | timestamptz | yes | Exact timestamp of the reading, normalised to UTC. At least one of `reading_date` or `reading_timestamp` must be provided |
| `interval_start` / `interval_end` | timestamptz | yes | Explicit half-open measurement interval bounds `[start, end)` in UTC |
| `interval_minutes` | integer | no | Duration the reading covers, in minutes (default 15) |
| `source_timestamp` | text | yes | Original timestamp value exactly as delivered by the source, retained for traceability |
| `source_offset_minutes` | integer | yes | Source UTC offset in minutes east of UTC (e.g. `-300` for `-05:00`), retained for traceability |
| `schema_version` | text | yes | Ingestion contract version (`v1` or `v2`) |
| `source_event_id` | text | yes | Stable source event identity supplied by v2 integrations; used in idempotency identity |
| `source_metadata` | jsonb | yes | Source metadata retained verbatim for audit |
| `ingestion_idempotency_key` | text | yes | Unique per `(cooperative_id, ingestion_idempotency_key)`; committed atomically with the row |
| `source_offset_minutes` | integer | yes | Source UTC offset in minutes east of UTC (e.g. `-300` for `-05:00`), retained for traceability |
| `source_timezone` | text | yes | IANA timezone name supplied by the source, if any |
| `source` | text | no | Origin of the reading: `api`, `mock`, `manual`, etc. |
| `status` | enum | no | `pending` → `verified`, `rejected`, `quarantined`, or `superseded` |
| `rejection_reason` | text | yes | Machine-readable reason code when `status` is `rejected` or `quarantined` (see *Timestamp integrity*) |
| `rejection_detail` | jsonb | yes | Structured detail for the rejection (e.g. conflicting reading id, bound exceeded) |
| `superseded_by` | uuid | yes | Foreign key to the replacement `readings.id` when this row was corrected |
| `tx_hash` | text | yes | Stellar transaction hash if this reading was minted on-chain |
| `created_at` | timestamptz | no | Row creation time (UTC) |

**Status transitions:** `pending` → `verified` (admin or automated verification) → used in certificate generation. `pending` → `rejected` (failed validation). `pending` → `quarantined` (out-of-window timestamp; visible to administrators). `pending` or `verified` → `superseded` (a correction was submitted). Verified readings cannot revert to pending. `rejected`, `quarantined`, and `superseded` readings are never minted.

**Units:** `kwh_generated` and `kwh_self_consumed` are both in kWh, canonicalised to 6 decimal places. The API validation cap is 1000 kWh per reading (per `createReadingSchema`), further bounded by meter capacity with a 2 % tolerance. `power_watts` is watts, not kWh. See *Energy units* for precision and tolerance rules.

---

### `reading_quarantine`

Retains semantically rejected bulk-ingestion samples as audit evidence. Never
used as accepted evidence for allocation or minting.

| Column | Type | Nullable | Description |
|--------|------|----------|-------------|
| `id` | uuid | no | Primary key |
| `cooperative_id` | uuid | no | Tenant scope; foreign key to `cooperatives.id` |
| `member_id` | uuid | yes | Owning member when resolved; nullable because a meter may be unbound |
| `meter_id` | uuid | yes | Meter the sample targeted; foreign key to `meters.id` |
| `reason_code` | text | no | Stable machine-readable reason (see *Window bounds and quarantine*) |
| `reason_detail` | text | yes | Human-readable explanation for administrators |
| `schema_version` | text | yes | Ingestion contract version of the rejected sample |
| `source_event_id` | text | yes | Stable source identity from the rejected sample |
| `ingestion_idempotency_key` | text | yes | Present when quarantine evidence is tied to a key (normally null for validation failures) |
| `payload` | jsonb | yes | Original submitted sample, retained verbatim |
| `status` | text | no | `quarantined`, `resolved`, or `discarded` |
| `received_at` | timestamptz | no | When the sample was received (UTC) |

**Tenant ownership:** `cooperative_id`. Quarantine rows are scoped to the
cooperative and visible only to authorised cooperative administrators.

**Status transitions:** `quarantined` → `resolved` (corrected/replayed) or
`discarded` (explicit administrator decision). Evidence is never deleted by
ingestion.

---

### `certificates`

Aggregates one or more verified readings into a generation credit that can be assigned to cooperative members as proof of generation. This is **not** an I-REC certificate or an external ESG claim — it is an internal cooperative generation record minted on Stellar.

| Column | Type | Nullable | Description |
|--------|------|----------|-------------|
| `id` | uuid | no | Primary key |
| `cooperative_id` | uuid | no | Foreign key to `cooperatives.id` |
| `generation_period_start` | timestamptz | no | Start of the generation period covered (UTC) |
| `generation_period_end` | timestamptz | no | End of the generation period covered (UTC) |
| `total_kwh` | numeric | no | Total energy in kWh represented by this certificate |
| `technology` | text | no | Generation technology (mirrors the contributing meters) |
| `location` | text | yes | Human-readable location description |
| `mint_tx_hash` | text | yes | Stellar transaction hash of the minting transaction |
| `token_amount` | numeric | yes | Number of `energy_token` tokens minted (1 token = 1 kWh) |
| `status` | enum | no | `pending` → `available` → `sold` → `retired` |
| `created_at` | timestamptz | no | Row creation time (UTC) |

**Status transitions:**

```
pending → available   (minting succeeded; tokens exist on-chain)
available → sold      (tokens transferred to a cooperative member)
available → retired   (tokens burned / retired from circulation)
sold → retired        (tokens burned / retired after assignment)
```

**Tenant ownership:** Scoped by `cooperative_id`. A certificate is only visible to members of the owning cooperative.

---

## Legacy fields and tables

| Item | Location | Owner | Deprecation / removal condition |
|------|----------|-------|---------------------------------|
| `prosumers` table name | Database | Platform team | Rename to `members` once all API routes and `apps/web/lib/types/database.ts` are migrated to the `Member` type and no external consumer queries `prosumers` directly. |
| `readings.prosumer_id` | `readings` table | Platform team | Remove after all readings are backfilled with `meter_id` and the API no longer accepts `prosumer_id` in `createReadingSchema`. |
| `readings.reading_date` | `readings` table | Platform team | Retain for backward compatibility with date-only imports; remove once all ingestion paths send `reading_timestamp`. |
| `prosumers.hive_id` | `prosumers` table | Cooperative operations | Retain while cooperatives rely on external hive identifiers; remove when member identity is fully keyed by `stellar_address`. |

---

## Verification from a clean checkout

| Item | Owner | Deprecation condition |
|------|-------|-----------------------|
| `prosumers` table | Backend team | Rename to `members` once all API routes and TypeScript types are updated. No removal until a migration is authored, reviewed, and deployed. |
| `readings.prosumer_id` | Backend team | Retained for backward compatibility with older API callers. New code should use `readings.meter_id`. Remove after confirming no active callers use `prosumer_id` exclusively. |
| `mint_logs.amount_hdrop` | Backend team | The column name is a holdover from an earlier token design. The value represents the integer token amount in subunits at the standard scale (1 kWh = 1 token = 10⁷ subunits). Rename to `amount_subunits` in a future migration. |

---

## Migration, rollout, and recovery notes (timestamp and precision integrity)

These notes accompany the migration that adds `source_timestamp`, `source_offset_minutes`, `source_timezone`, `rejection_reason`, `rejection_detail`, and `superseded_by` to `readings`, and extends the `readings.status` enum with `quarantined` and `superseded`.

**Migration (additive, no data loss):**

1. Add the new nullable columns and extend the status enum. Existing rows keep `NULL` in the new columns and their current status.
2. Backfill `source_timestamp` from `reading_timestamp` and leave `source_offset_minutes` `NULL` for pre-migration rows (the original offset was not captured). These rows are marked as legacy provenance and are not re-validated.
3. Do **not** rewrite existing `kwh_*` values. Existing rows may contain more than 6 decimal places; they remain readable and are excluded from the precision check, which applies only to newly ingested readings.
4. Existing overlapping readings are **not** deleted or merged. They are left as-is; the overlap check applies only to new inserts. Administrators can review historical overlaps via the admin readings view.

**Rollout:**

- Deploy the migration with `supabase migration up` before deploying application code that writes the new columns.
- The new validation is enforced on ingestion only. Existing verified readings and certificates are unaffected.
- The 2 % capacity tolerance and window bounds are controlled by environment variables (`READING_MAX_AGE_DAYS`, `READING_MAX_FUTURE_MINUTES`); defaults are safe for rollout and can be tightened later without a migration.

**Recovery:**

- Quarantined and rejected rows are retained and can be re-submitted as corrected readings; the original row is preserved and linked via `superseded_by`.
- If the migration must be rolled back, drop the new columns and revert the status enum values. No existing data is lost because the migration is additive and no rows are rewritten.
- Replay of a previously delivered reading is idempotent: re-submitting an identical reading returns the existing row rather than creating a duplicate.

---

## Migration, rollout, and recovery notes (bulk ingestion outcomes, issue #173)

Migration file: `apps/api/db/migrations/20261222_reading_ingestion_outcomes.sql`.

**Migration (additive):**

1. `reading_quarantine` gains `meter_id`, `schema_version`, `source_event_id`,
   and `payload`, plus lookup indexes. `member_id` becomes nullable so evidence
   can be retained when a meter has no bound member.
2. `readings_ingestion_idempotency_key_idx` uniquely scopes
   `(cooperative_id, ingestion_idempotency_key)` where the key is non-null.
   The reading row and its idempotency record are the same insert, so accepted
   items are committed atomically.
3. Existing readings/quarantine rows are unchanged; all new columns are
   nullable and no historical values are rewritten.

**Rollout:**

1. Apply the migration before deploying the updated ingestion route.
2. Deploy the route. `v1` callers remain compatible; `acceptance_mode` defaults
   to `partial`. Callers needing atomic blocks opt into `all_or_nothing`.
3. Monitor per-item outcomes (`created`, `duplicate`, `conflict`,
   `quarantined`, `rejected`) and quarantine volume.

**Recovery:**

1. For `all_or_nothing` `422` responses, nothing was written; correct the
   reported samples and resubmit.
2. For `partial` batches, created/duplicate outcomes are safe to replay;
   conflicts require the correction workflow and must not be overwritten.
3. To roll back, deploy the previous application build and drop the new
   quarantine columns/indexes. Do not delete quarantine rows. Restoring
   `member_id not null` requires resolving any memberless quarantine rows first.
