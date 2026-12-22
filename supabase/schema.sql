-- Cooperative management schema
-- Tenant-aware constraints: members, meters, readings, and credits are bound
-- to a single cooperative via composite keys/foreign keys.

-- ---------------------------------------------------------------------------
-- Core tables
-- ---------------------------------------------------------------------------

create table if not exists cooperatives (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now()
);

create table if not exists members (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives (id) on delete restrict on update cascade,
  full_name text not null,
  created_at timestamptz not null default now(),
  -- Composite key so children can bind to (member, cooperative) atomically.
  unique (id, cooperative_id)
);

create table if not exists meters (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives (id) on delete restrict on update cascade,
  member_id uuid not null,
  serial text not null,
  created_at timestamptz not null default now(),
  unique (id, cooperative_id),
  -- Meter must belong to a member of the same cooperative.
  constraint meters_member_cooperative_fk
    foreign key (member_id, cooperative_id)
    references members (id, cooperative_id)
    on delete restrict on update cascade
);

create table if not exists readings (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives (id) on delete restrict on update cascade,
  meter_id uuid not null,
  value numeric not null,
  read_at timestamptz not null default now(),
  -- Normalized UTC instant (canonical, always populated for new rows).
  -- read_at is retained for backward compatibility; normalized_at is the
  -- authoritative UTC timestamp going forward.
  normalized_at timestamptz,
  -- Original source timestamp text exactly as delivered by the device/gateway,
  -- retained for traceability (e.g. "2024-03-31T02:30:00+02:00").
  source_timestamp text,
  -- Source UTC offset in minutes (e.g. +120 for +02:00, -300 for -05:00).
  -- Nullable for legacy rows where the offset was not captured.
  source_offset_minutes integer,
  -- Canonical integer subunits for stored energy: watt-hours (Wh).
  -- value remains the legacy numeric column; energy_wh is the canonical
  -- integer representation (1 kWh = 1000 Wh). Nullable for legacy rows.
  energy_wh bigint,
  -- Quarantine support: rows that fail validation are retained (never deleted)
  -- with a machine-readable reason visible to cooperative administrators.
  quarantine_reason text,
  quarantined_at timestamptz,
  unique (id, cooperative_id),
  -- Reading must reference a meter of the same cooperative.
  constraint readings_meter_cooperative_fk
    foreign key (meter_id, cooperative_id)
    references meters (id, cooperative_id)
    on delete restrict on update cascade,
  -- Physical bounds: energy must be nonnegative (no silent clamping).
  constraint readings_value_nonnegative check (value >= 0),
  constraint readings_energy_wh_nonnegative check (energy_wh is null or energy_wh >= 0),
  -- Offset must be a plausible UTC offset (-14:00 .. +14:00).
  constraint readings_source_offset_range
    check (source_offset_minutes is null or (source_offset_minutes between -840 and 840)),
  -- Quarantine reason must be present whenever a row is quarantined.
  constraint readings_quarantine_reason_required
    check ((quarantined_at is null) = (quarantine_reason is null))
);

-- Indexes supporting interval/overlap validation and quarantine review.
create index if not exists readings_meter_normalized_at_idx
  on readings (meter_id, normalized_at);
create index if not exists readings_cooperative_quarantine_idx
  on readings (cooperative_id, quarantined_at)
  where quarantined_at is not null;

-- ---------------------------------------------------------------------------
-- Migration notes for readings (safe, backward-compatible):
--   * All new columns are nullable, so existing rows remain valid.
--   * Backfill normalized_at from read_at for legacy rows:
--       update readings set normalized_at = read_at where normalized_at is null;
--   * Backfill energy_wh from value (kWh -> Wh) where units are known:
--       update readings set energy_wh = round(value * 1000)::bigint
--        where energy_wh is null and value >= 0;
--   * The nonnegative check constraints will fail if legacy rows contain
--     negative values; audit first:
--       select id, value from readings where value < 0;
--     Quarantine (set quarantine_reason/quarantined_at) rather than deleting.
--   * Overlap behavior per meter is enforced in ingestion: a new reading whose
--     [normalized_at, normalized_at + interval) overlaps an existing
--     non-quarantined reading for the same meter is quarantined with reason
--     'overlapping_interval' (duplicate delivery is idempotent by source key).
-- ---------------------------------------------------------------------------

create table if not exists credits (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives (id) on delete restrict on update cascade,
  member_id uuid not null,
  reading_id uuid,
  amount numeric not null,
  created_at timestamptz not null default now(),
  -- Credit must be assigned to a member of the same cooperative.
  constraint credits_member_cooperative_fk
    foreign key (member_id, cooperative_id)
    references members (id, cooperative_id)
    on delete restrict on update cascade,
  -- Optional reading link must also stay within the cooperative.
  constraint credits_reading_cooperative_fk
    foreign key (reading_id, cooperative_id)
    references readings (id, cooperative_id)
    on delete restrict on update cascade
);

-- ---------------------------------------------------------------------------
-- Mint log: every mint record must identify the logical source operation
-- (reading/allocation/credit) and the Stellar transaction that confirms it.
-- ---------------------------------------------------------------------------

create table if not exists mint_log (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives (id) on delete restrict on update cascade,
  credit_id uuid not null,
  reading_id uuid,
  allocation_id uuid,
  transaction_hash text not null,
  status text not null default 'confirmed'
    check (status in ('confirmed', 'failed', 'pending')),
  amount numeric not null,
  created_at timestamptz not null default now(),
  -- Mint must reference a credit of the same cooperative.
  constraint mint_log_credit_cooperative_fk
    foreign key (credit_id, cooperative_id)
    references credits (id, cooperative_id)
    on delete restrict on update cascade,
  -- Optional reading link must stay within the cooperative.
  constraint mint_log_reading_cooperative_fk
    foreign key (reading_id, cooperative_id)
    references readings (id, cooperative_id)
    on delete restrict on update cascade,
  -- At least one logical source operation reference is required.
  constraint mint_log_source_reference_required
    check (credit_id is not null or reading_id is not null or allocation_id is not null),
  constraint mint_log_transaction_hash_not_blank
    check (length(btrim(transaction_hash)) > 0)
);

-- Confirmed mint history: transaction hashes are unique per cooperative.
create unique index if not exists mint_log_confirmed_tx_hash_uidx
  on mint_log (cooperative_id, transaction_hash)
  where status = 'confirmed';

-- Failed-attempt evidence is preserved separately from confirmed history.
create table if not exists mint_attempts (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives (id) on delete restrict on update cascade,
  credit_id uuid,
  reading_id uuid,
  allocation_id uuid,
  transaction_hash text,
  error_message text,
  attempted_at timestamptz not null default now(),
  constraint mint_attempts_credit_cooperative_fk
    foreign key (credit_id, cooperative_id)
    references credits (id, cooperative_id)
    on delete restrict on update cascade,
  constraint mint_attempts_reading_cooperative_fk
    foreign key (reading_id, cooperative_id)
    references readings (id, cooperative_id)
    on delete restrict on update cascade
);

-- ---------------------------------------------------------------------------
-- Canonical member identity and cooperative membership (#205).
-- Authentication identities are separated from cooperative membership.
-- ---------------------------------------------------------------------------

create table if not exists member_identities (
  id uuid primary key default gen_random_uuid(),
  auth_user_id uuid unique,
  email text,
  wallet_address text,
  created_at timestamptz not null default now()
);

create table if not exists cooperative_memberships (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives (id) on delete restrict on update cascade,
  member_id uuid not null,
  role text not null default 'member'
    check (role in ('member', 'admin', 'operator')),
  status text not null default 'active'
    check (status in ('active', 'suspended', 'left')),
  joined_at timestamptz not null default now(),
  unique (cooperative_id, member_id),
  constraint cooperative_memberships_member_cooperative_fk
    foreign key (member_id, cooperative_id)
    references members (id, cooperative_id)
    on delete restrict on update cascade
);

-- Legacy prosumers table retained for backward-compatible reads during the
-- documented sunset period; new writes must target members/memberships.
create table if not exists prosumers (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid references cooperatives (id) on delete restrict on update cascade,
  wallet_address text,
  full_name text,
  created_at timestamptz not null default now()
);

create or replace view prosumers_legacy_compat as
  select p.id, p.cooperative_id, p.wallet_address, p.full_name, p.created_at
    from prosumers p;

-- ---------------------------------------------------------------------------
-- Pre-enforcement audit: report cross-cooperative references.
-- Run this BEFORE adding the composite constraints above on an existing DB.
-- Any rows returned must be remediated (reassign or archive) first.
-- ---------------------------------------------------------------------------

create or replace view cooperative_fk_audit as
  select 'meters' as table_name, m.id as row_id, m.cooperative_id as row_cooperative_id,
         mem.cooperative_id as referenced_cooperative_id
    from meters m
    join members mem on mem.id = m.member_id
   where mem.cooperative_id <> m.cooperative_id
  union all
  select 'readings', r.id, r.cooperative_id, mt.cooperative_id
    from readings r
    join meters mt on mt.id = r.meter_id
   where mt.cooperative_id <> r.cooperative_id
  union all
  select 'credits_member', c.id, c.cooperative_id, mem.cooperative_id
    from credits c
    join members mem on mem.id = c.member_id
   where mem.cooperative_id <> c.cooperative_id
  union all
  select 'credits_reading', c.id, c.cooperative_id, r.cooperative_id
    from credits c
    join readings r on r.id = c.reading_id
   where r.cooperative_id <> c.cooperative_id
  union all
  select 'mint_log_credit', ml.id, ml.cooperative_id, c.cooperative_id
    from mint_log ml
    join credits c on c.id = ml.credit_id
   where c.cooperative_id <> ml.cooperative_id
  union all
  select 'mint_log_reading', ml.id, ml.cooperative_id, r.cooperative_id
    from mint_log ml
    join readings r on r.id = ml.reading_id
   where r.cooperative_id <> ml.cooperative_id;

-- ---------------------------------------------------------------------------
-- Reconciliation query for orphaned or mismatched mint evidence (#204).
-- ---------------------------------------------------------------------------

create or replace view mint_log_reconciliation as
  select 'orphaned_credit' as issue, ml.id as mint_log_id, ml.cooperative_id,
         ml.transaction_hash, ml.status
    from mint_log ml
    left join credits c on c.id = ml.credit_id
   where c.id is null
  union all
  select 'orphaned_reading', ml.id, ml.cooperative_id, ml.transaction_hash, ml.status
    from mint_log ml
    left join readings r on r.id = ml.reading_id
   where ml.reading_id is not null and r.id is null
  union all
  select 'cross_tenant_credit', ml.id, ml.cooperative_id, ml.transaction_hash, ml.status
    from mint_log ml
    join credits c on c.id = ml.credit_id
   where c.cooperative_id <> ml.cooperative_id
  union all
  select 'duplicate_confirmed_tx', ml.id, ml.cooperative_id, ml.transaction_hash, ml.status
    from mint_log ml
    join (
      select cooperative_id, transaction_hash
        from mint_log
       where status = 'confirmed'
       group by cooperative_id, transaction_hash
      having count(*) > 1
    ) dup
      on dup.cooperative_id = ml.cooperative_id
     and dup.transaction_hash = ml.transaction_hash
   where ml.status = 'confirmed';

-- ---------------------------------------------------------------------------
-- Row-level security (#206): enable RLS on every tenant table and define
-- least-privilege policies. Service-role access bypasses RLS and must remain
-- server-only.
-- ---------------------------------------------------------------------------

alter table cooperatives enable row level security;
alter table members enable row level security;
alter table meters enable row level security;
alter table readings enable row level security;
alter table credits enable row level security;
alter table mint_log enable row level security;
alter table mint_attempts enable row level security;
alter table member_identities enable row level security;
alter table cooperative_memberships enable row level security;
alter table prosumers enable row level security;

-- Helper: current tenant from JWT claim.
create or replace function current_cooperative_id() returns uuid
  language sql stable as $$
    select nullif(current_setting('request.jwt.claims', true)::jsonb ->> 'cooperative_id', '')::uuid
  $$;

-- Cooperatives: members may read their own cooperative.
create policy cooperatives_select on cooperatives for select
  using (id = current_cooperative_id());

-- Members: read/write within own cooperative.
create policy members_select on members for select
  using (cooperative_id = current_cooperative_id());
create policy members_insert on members for insert
  with check (cooperative_id = current_cooperative_id());
create policy members_update on members for update
  using (cooperative_id = current_cooperative_id())
  with check (cooperative_id = current_cooperative_id());

-- Meters: read/write within own cooperative.
create policy meters_select on meters for select
  using (cooperative_id = current_cooperative_id());
create policy meters_insert on meters for insert
  with check (cooperative_id = current_cooperative_id());
create policy meters_update on meters for update
  using (cooperative_id = current_cooperative_id())
  with check (cooperative_id = current_cooperative_id());

-- Readings: read/write within own cooperative.
create policy readings_select on readings for select
  using (cooperative_id = current_cooperative_id());
create policy readings_insert on readings for insert
  with check (cooperative_id = current_cooperative_id());
create policy readings_update on readings for update
  using (cooperative_id = current_cooperative_id())
  with check (cooperative_id = current_cooperative_id());

-- Credits: read/write within own cooperative.
create policy credits_select on credits for select
  using (cooperative_id = current_cooperative_id());
create policy credits_insert on credits for insert
  with check (cooperative_id = current_cooperative_id());
create policy credits_update on credits for update
  using (cooperative_id = current_cooperative_id())
  with check (cooperative_id = current_cooperative_id());

-- Mint log: read/write within own cooperative.
create policy mint_log_select on mint_log for select
  using (cooperative_id = current_cooperative_id());
create policy mint_log_insert on mint_log for insert
  with check (cooperative_id = current_cooperative_id());
create policy mint_log_update on mint_log for update
  using (cooperative_id = current_cooperative_id())
  with check (cooperative_id = current_cooperative_id());

-- Mint attempts: read/write within own cooperative.
create policy mint_attempts_select on mint_attempts for select
  using (cooperative_id = current_cooperative_id());
create policy mint_attempts_insert on mint_attempts for insert
  with check (cooperative_id = current_cooperative_id());

-- Member identities: only the owning auth user may read/write.
create policy member_identities_select on member_identities for select
  using (auth_user_id = auth.uid());
create policy member_identities_insert on member_identities for insert
  with check (auth_user_id = auth.uid());
create policy member_identities_update on member_identities for update
  using (auth_user_id = auth.uid())
  with check (auth_user_id = auth.uid());

-- Cooperative memberships: read/write within own cooperative.
create policy cooperative_memberships_select on cooperative_memberships for select
  using (cooperative_id = current_cooperative_id());
create policy cooperative_memberships_insert on cooperative_memberships for insert
  with check (cooperative_id = current_cooperative_id());
create policy cooperative_memberships_update on cooperative_memberships for update
  using (cooperative_id = current_cooperative_id())
  with check (cooperative_id = current_cooperative_id());

-- Legacy prosumers: read-only compatibility view access.
create policy prosumers_select on prosumers for select
  using (cooperative_id = current_cooperative_id());

-- ---------------------------------------------------------------------------
-- Delete/update behavior (explicit):
--   * cooperative_id references: ON DELETE RESTRICT, ON UPDATE CASCADE
--   * member/meter/reading composite FKs: ON DELETE RESTRICT, ON UPDATE CASCADE
-- Historical readings and credits are never cascaded away; archive or
-- soft-delete instead of deleting parents that still have children.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- Tenant isolation via RLS (defense in depth alongside composite FKs).
-- Assumes a helper that resolves the caller's cooperative from the JWT.
-- ---------------------------------------------------------------------------

create or replace function current_cooperative_id()
  returns uuid
  language sql
  stable
as $$
  select nullif(current_setting('request.jwt.claims', true)::jsonb ->> 'cooperative_id', '')::uuid;
$$;

alter table cooperatives enable row level security;
alter table members enable row level security;
alter table meters enable row level security;
alter table readings enable row level security;
alter table credits enable row level security;

drop policy if exists cooperatives_tenant_isolation on cooperatives;
create policy cooperatives_tenant_isolation on cooperatives
  using (id = current_cooperative_id())
  with check (id = current_cooperative_id());

drop policy if exists members_tenant_isolation on members;
create policy members_tenant_isolation on members
  using (cooperative_id = current_cooperative_id())
  with check (cooperative_id = current_cooperative_id());

drop policy if exists meters_tenant_isolation on meters;
create policy meters_tenant_isolation on meters
  using (cooperative_id = current_cooperative_id())
  with check (cooperative_id = current_cooperative_id());

drop policy if exists readings_tenant_isolation on readings;
create policy readings_tenant_isolation on readings
  using (cooperative_id = current_cooperative_id())
  with check (cooperative_id = current_cooperative_id());

drop policy if exists credits_tenant_isolation on credits;
create policy credits_tenant_isolation on credits
  using (cooperative_id = current_cooperative_id())
  with check (cooperative_id = current_cooperative_id());

-- ---------------------------------------------------------------------------
-- Rollout / rollback strategy:
--   1. Apply additive changes (composite unique keys, audit view, RLS).
--   2. Run `select * from cooperative_fk_audit;` and remediate any rows.
--   3. Enforce composite FKs (already declared above; on existing DBs add
--      them via `alter table ... add constraint ...` after step 2 is clean).
--   4. Rollback: drop the composite FK constraints and disable RLS policies;
--      no data is destroyed by rollback since all FKs are ON DELETE RESTRICT.
-- ---------------------------------------------------------------------------
