-- Cooperative credit management schema
-- Generation credits are assigned to cooperative members.
-- This is not an external certificate marketplace and makes no I-REC/ESG claim.

create extension if not exists "pgcrypto";

-- ---------------------------------------------------------------------------
-- Core cooperative entities
-- ---------------------------------------------------------------------------

create table if not exists cooperatives (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now()
);

-- Canonical member identity (#205): authentication identities are separated
-- from cooperative membership. A member is a person/entity; auth_identities
-- link external authentication subjects (e.g. Supabase auth users) to a
-- member; cooperative_memberships link members to cooperatives.
create table if not exists members (
  id uuid primary key default gen_random_uuid(),
  display_name text not null,
  created_at timestamptz not null default now()
);

-- Legacy compatibility: cooperative_id is retained on members for backward
-- compatible reads during the documented sunset period. New code must use
-- cooperative_memberships. It is nullable so a member can belong to multiple
-- cooperatives.
alter table members add column if not exists cooperative_id uuid references cooperatives(id) on delete set null;

create index if not exists members_cooperative_id_idx on members(cooperative_id);

create table if not exists auth_identities (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references members(id) on delete cascade,
  provider text not null,
  subject text not null,
  created_at timestamptz not null default now(),
  constraint auth_identities_provider_subject_key unique (provider, subject)
);

create index if not exists auth_identities_member_id_idx on auth_identities(member_id);

create table if not exists cooperative_memberships (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives(id) on delete cascade,
  member_id uuid not null references members(id) on delete cascade,
  role text not null default 'member' check (role in ('member', 'admin')),
  created_at timestamptz not null default now(),
  constraint cooperative_memberships_cooperative_member_key unique (cooperative_id, member_id)
);

create index if not exists cooperative_memberships_cooperative_id_idx on cooperative_memberships(cooperative_id);
create index if not exists cooperative_memberships_member_id_idx on cooperative_memberships(member_id);

-- ---------------------------------------------------------------------------
-- Meter identity and serial-number policy (issue #179)
-- ---------------------------------------------------------------------------
-- Physical meters are identified by a serial number that is unique within a
-- cooperative (cooperative-scoped uniqueness, not global): two cooperatives
-- may legitimately own meters with the same manufacturer serial, but within
-- one cooperative a serial must map to exactly one meter.
--
-- Serial-number presence policy:
--   * `serial_number` is required for every meter created from this schema
--     version onward (enforced by the NOT NULL constraint below).
--   * Legacy rows that predate the policy may carry a NULL serial; they are
--     preserved as-is and flagged by the preflight query below so operators
--     can backfill them before the constraint is relied upon.
--   * Uniqueness is enforced by a partial unique index scoped to
--     (cooperative_id, serial_number) so NULL legacy serials never collide.
--
-- Duplicate resolution path (no history merging):
--   * Duplicate serials are detected and reported by the preflight query
--     `meters_duplicate_serial_preflight` before any constraint is added.
--   * Resolution is explicit and auditable: an operator either backfills a
--     corrected serial on the duplicate row or marks it as retired via
--     `meter_identity_resolutions`. Meter histories (readings) are never
--     merged or reassigned by this migration.

create table if not exists meters (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives(id) on delete cascade,
  member_id uuid references members(id) on delete set null,
  serial_number text,
  label text,
  status text not null default 'active'
    check (status in ('active', 'retired')),
  created_at timestamptz not null default now()
);

create index if not exists meters_cooperative_id_idx on meters(cooperative_id);
create index if not exists meters_member_id_idx on meters(member_id);

-- Preflight: report existing duplicate serial numbers within a cooperative
-- before the unique constraint is applied. Run this query during migration
-- and resolve every returned row via `meter_identity_resolutions`.
create or replace view meters_duplicate_serial_preflight as
select
  cooperative_id,
  serial_number,
  count(*) as duplicate_count,
  array_agg(id order by created_at, id) as meter_ids
from meters
where serial_number is not null
  and btrim(serial_number) <> ''
  and status = 'active'
  and serial_number is not null
  and serial_number in (
    select serial_number
    from meters
    where serial_number is not null
      and btrim(serial_number) <> ''
      and status = 'active'
    group by cooperative_id, serial_number
    having count(*) > 1
  )
group by cooperative_id, serial_number;

-- Preflight: report legacy meters missing a serial number so operators can
-- backfill them before the NOT NULL constraint is enforced.
create or replace view meters_missing_serial_preflight as
select id, cooperative_id, member_id, label, created_at
from meters
where serial_number is null or btrim(serial_number) = '';

-- Auditable record of how each legacy duplicate or missing serial was
-- resolved. This never merges meter histories; it only records the decision
-- (backfill, retire, or keep-as-legacy) with an operator and timestamp.
create table if not exists meter_identity_resolutions (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives(id) on delete cascade,
  meter_id uuid not null references meters(id) on delete cascade,
  resolution text not null check (resolution in (
    'serial_backfilled',
    'meter_retired',
    'kept_legacy_null'
  )),
  previous_serial_number text,
  new_serial_number text,
  note text,
  resolved_by uuid,
  resolved_at timestamptz not null default now()
);

create index if not exists meter_identity_resolutions_cooperative_idx
  on meter_identity_resolutions(cooperative_id);
create index if not exists meter_identity_resolutions_meter_idx
  on meter_identity_resolutions(meter_id);

-- Cooperative-scoped uniqueness for active meters with a serial number.
-- Partial index keeps legacy NULL serials and retired meters unaffected.
create unique index if not exists meters_cooperative_serial_unique_idx
  on meters(cooperative_id, serial_number)
  where serial_number is not null
    and btrim(serial_number) <> ''
    and status = 'active';

-- ---------------------------------------------------------------------------
-- Meter readings, allocations, and credit operations
-- ---------------------------------------------------------------------------
create table if not exists readings (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives(id) on delete cascade,
  member_id uuid not null references members(id) on delete restrict,
  kwh numeric(18, 6) not null check (kwh >= 0),
  read_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create index if not exists readings_cooperative_id_idx on readings(cooperative_id);
create index if not exists readings_member_id_idx on readings(member_id);

-- ---------------------------------------------------------------------------
-- Timestamp integrity, interval bounds, and quarantine (issues #174 / #175)
-- ---------------------------------------------------------------------------
-- Additive, nullable columns so existing rows remain valid. `read_at` stays
-- the canonical UTC instant (timestamptz). The source offset and the original
-- source value are retained verbatim for traceability and audit.
--
-- Interval semantics per meter (member):
--   * interval_start / interval_end define the measurement window in UTC.
--   * interval_end must be strictly after interval_start.
--   * Overlap behavior per meter is "reject": a reading whose window overlaps
--     an already-accepted reading for the same member is not stored as
--     accepted evidence; it is written to reading_quarantine instead.
--   * Out-of-order arrival is allowed (read_at may be earlier than the
--     previously ingested reading); ordering is derived from interval_start.
--   * Future timestamps beyond the configured tolerance are quarantined.

alter table readings
  add column if not exists source_timestamp text,
  add column if not exists source_offset_minutes integer,
  add column if not exists source_timezone text,
  add column if not exists interval_start timestamptz,
  add column if not exists interval_end timestamptz,
  add column if not exists interval_seconds integer,
  add column if not exists source_unit text,
  add column if not exists source_value numeric(24, 9),
  add column if not exists ingestion_source text,
  add column if not exists ingestion_idempotency_key text,
  add column if not exists received_at timestamptz not null default now(),
  add column if not exists status text not null default 'accepted';

alter table readings
  drop constraint if exists readings_status_check;
alter table readings
  add constraint readings_status_check
  check (status in ('accepted', 'corrected'));

alter table readings
  drop constraint if exists readings_interval_order_check;
alter table readings
  add constraint readings_interval_order_check
  check (
    interval_start is null
    or interval_end is null
    or interval_end > interval_start
  );

alter table readings
  drop constraint if exists readings_source_offset_check;
alter table readings
  add constraint readings_source_offset_check
  check (
    source_offset_minutes is null
    or (source_offset_minutes >= -840 and source_offset_minutes <= 840)
  );

-- Duplicate delivery: the same idempotency key for the same cooperative must
-- not create a second accepted reading. Partial index keeps legacy rows
-- (null key) unaffected.
create unique index if not exists readings_ingestion_idempotency_key_idx
  on readings(cooperative_id, ingestion_idempotency_key)
  where ingestion_idempotency_key is not null;

-- Per-meter interval lookup for overlap detection and out-of-order ingestion.
create index if not exists readings_member_interval_idx
  on readings(member_id, interval_start, interval_end);

-- ---------------------------------------------------------------------------
-- Quarantine: rejected readings with a reason visible to administrators
-- ---------------------------------------------------------------------------
-- Quarantined rows are never treated as accepted evidence and never feed
-- allocations or credit operations. They retain full provenance so an
-- administrator can inspect, correct, and replay them explicitly.

create table if not exists reading_quarantine (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives(id) on delete cascade,
  member_id uuid references members(id) on delete restrict,
  meter_id uuid references meters(id) on delete set null,
  kwh numeric(18, 6),
  read_at timestamptz,
  source_timestamp text,
  source_offset_minutes integer,
  source_timezone text,
  interval_start timestamptz,
  interval_end timestamptz,
  source_unit text,
  source_value numeric(24, 9),
  ingestion_source text,
  ingestion_idempotency_key text,
  schema_version text,
  source_event_id text,
  payload jsonb,
  reason_code text not null check (reason_code in (
    'out_of_window_future',
    'out_of_window_past',
    'interval_overlap',
    'interval_invalid',
    'interval_too_long',
    'interval_too_short',
    'negative_energy',
    'capacity_exceeded',
    'precision_exceeded',
    'unit_unsupported',
    'timestamp_unparseable',
    'duplicate_delivery'
  )),
  reason_detail text,
  conflicting_reading_id uuid references readings(id) on delete set null,
  status text not null default 'quarantined'
    check (status in ('quarantined', 'resolved', 'discarded')),
  resolved_by uuid,
  resolved_at timestamptz,
  resolution_note text,
  received_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create index if not exists reading_quarantine_cooperative_id_idx
  on reading_quarantine(cooperative_id);
create index if not exists reading_quarantine_member_id_idx
  on reading_quarantine(member_id);
create index if not exists reading_quarantine_meter_id_idx
  on reading_quarantine(meter_id);
create index if not exists reading_quarantine_status_idx
  on reading_quarantine(cooperative_id, status);
create index if not exists reading_quarantine_idempotency_idx
  on reading_quarantine(cooperative_id, ingestion_idempotency_key)
  where ingestion_idempotency_key is not null;
create index if not exists reading_quarantine_source_event_id_idx
  on reading_quarantine(cooperative_id, source_event_id)
  where source_event_id is not null;

-- ---------------------------------------------------------------------------
-- Corrections: auditable history rather than silent rewrites
-- ---------------------------------------------------------------------------
-- A correction records the prior accepted reading and the replacement. The
-- original reading row is retained (status = 'corrected') so evidence is
-- never silently overwritten.

create table if not exists reading_corrections (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives(id) on delete cascade,
  original_reading_id uuid not null references readings(id) on delete restrict,
  replacement_reading_id uuid references readings(id) on delete restrict,
  quarantine_id uuid references reading_quarantine(id) on delete set null,
  reason text not null,
  corrected_by uuid,
  corrected_at timestamptz not null default now(),
  constraint reading_corrections_distinct check (
    replacement_reading_id is null or replacement_reading_id <> original_reading_id
  )
);

create index if not exists reading_corrections_cooperative_i

/* … truncated 10186 chars — edit only what you need near the top … */
