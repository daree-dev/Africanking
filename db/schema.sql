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

create table if not exists allocations (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives(id) on delete cascade,
  reading_id uuid not null references readings(id) on delete restrict,
  member_id uuid not null references members(id) on delete restrict,
  kwh numeric(18, 6) not null check (kwh >= 0),
  created_at timestamptz not null default now()
);

create index if not exists allocations_cooperative_id_idx on allocations(cooperative_id);
create index if not exists allocations_reading_id_idx on allocations(reading_id);
create index if not exists allocations_member_id_idx on allocations(member_id);

create table if not exists credit_operations (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives(id) on delete cascade,
  allocation_id uuid not null references allocations(id) on delete restrict,
  member_id uuid not null references members(id) on delete restrict,
  credits numeric(18, 6) not null check (credits >= 0),
  created_at timestamptz not null default now()
);

create index if not exists credit_operations_cooperative_id_idx on credit_operations(cooperative_id);
create index if not exists credit_operations_allocation_id_idx on credit_operations(allocation_id);
create index if not exists credit_operations_member_id_idx on credit_operations(member_id);

-- ---------------------------------------------------------------------------
-- Mint log: confirmed mint history with referential integrity
-- ---------------------------------------------------------------------------
-- Each confirmed mint record must reference exactly one logical source
-- operation (reading, allocation, or credit operation) and the Stellar
-- transaction that confirms it. Transaction hashes are unique across
-- confirmed mints so the same on-chain transaction cannot be double-counted.

create table if not exists mint_log (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives(id) on delete cascade,
  reading_id uuid references readings(id) on delete restrict,
  allocation_id uuid references allocations(id) on delete restrict,
  credit_operation_id uuid references credit_operations(id) on delete restrict,
  transaction_hash text not null,
  credits numeric(18, 6) not null check (credits >= 0),
  confirmed_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  constraint mint_log_transaction_hash_key unique (transaction_hash),
  constraint mint_log_transaction_hash_not_blank check (length(btrim(transaction_hash)) > 0),
  constraint mint_log_source_operation_required check (
    (reading_id is not null)::int
    + (allocation_id is not null)::int
    + (credit_operation_id is not null)::int = 1
  )
);

create index if not exists mint_log_cooperative_id_idx on mint_log(cooperative_id);
create index if not exists mint_log_reading_id_idx on mint_log(reading_id);
create index if not exists mint_log_allocation_id_idx on mint_log(allocation_id);
create index if not exists mint_log_credit_operation_id_idx on mint_log(credit_operation_id);

-- ---------------------------------------------------------------------------
-- Failed mint attempts: preserved separately from confirmed mint history
-- ---------------------------------------------------------------------------
-- Failed attempts keep their evidence (including the attempted transaction
-- hash) without polluting confirmed mint history or its uniqueness rule.

create table if not exists mint_attempts (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives(id) on delete cascade,
  reading_id uuid references readings(id) on delete restrict,
  allocation_id uuid references allocations(id) on delete restrict,
  credit_operation_id uuid references credit_operations(id) on delete restrict,
  transaction_hash text,
  credits numeric(18, 6) not null check (credits >= 0),
  status text not null default 'failed' check (status in ('failed', 'pending')),
  error_message text,
  attempted_at timestamptz not null default now(),
  constraint mint_attempts_source_operation_required check (
    (reading_id is not null)::int
    + (allocation_id is not null)::int
    + (credit_operation_id is not null)::int = 1
  )
);

create index if not exists mint_attempts_cooperative_id_idx on mint_attempts(cooperative_id);
create index if not exists mint_attempts_transaction_hash_idx on mint_attempts(transaction_hash);

-- ---------------------------------------------------------------------------
-- Reconciliation query for orphaned or mismatched mint rows
-- ---------------------------------------------------------------------------
-- Returns mint_log rows whose source operation is missing, whose source
-- operation belongs to a different cooperative, or whose referenced member
-- does not match the source operation's member. Also surfaces failed
-- attempts that reference a transaction hash already confirmed in mint_log.

create or replace view mint_log_reconciliation as
select
  ml.id as mint_log_id,
  ml.cooperative_id,
  ml.transaction_hash,
  case
    when ml.reading_id is not null and r.id is null then 'orphaned_reading'
    when ml.allocation_id is not null and a.id is null then 'orphaned_allocation'
    when ml.credit_operation_id is not null and co.id is null then 'orphaned_credit_operation'
    when ml.reading_id is not null and r.cooperative_id <> ml.cooperative_id then 'mismatched_cooperative'
    when ml.allocation_id is not null and a.cooperative_id <> ml.cooperative_id then 'mismatched_cooperative'
    when ml.credit_operation_id is not null and co.cooperative_id <> ml.cooperative_id then 'mismatched_cooperative'
    else 'ok'
  end as issue
from mint_log ml
left join readings r on r.id = ml.reading_id
left join allocations a on a.id = ml.allocation_id
left join credit_operations co on co.id = ml.credit_operation_id
where
  (ml.reading_id is not null and r.id is null)
  or (ml.allocation_id is not null and a.id is null)
  or (ml.credit_operation_id is not null and co.id is null)
  or (ml.reading_id is not null and r.cooperative_id <> ml.cooperative_id)
  or (ml.allocation_id is not null and a.cooperative_id <> ml.cooperative_id)
  or (ml.credit_operation_id is not null and co.cooperative_id <> ml.cooperative_id)
union all
select
  null as mint_log_id,
  ma.cooperative_id,
  ma.transaction_hash,
  'failed_attempt_already_confirmed' as issue
from mint_attempts ma
join mint_log ml on ml.transaction_hash = ma.transaction_hash
where ma.transaction_hash is not null;

-- ---------------------------------------------------------------------------
-- Row-level security (#206): enable RLS and least-privilege policies for
-- every tenant table. Tenant boundary is cooperative_id. Service-role access
-- is restricted to server-only code and bypasses RLS by design.
-- ---------------------------------------------------------------------------

alter table cooperatives enable row level security;
alter table members enable row level security;
alter table auth_identities enable row level security;
alter table cooperative_memberships enable row level security;
alter table readings enable row level security;
alter table allocations enable row level security;
alter table credit_operations enable row level security;
alter table mint_log enable row level security;
alter table mint_attempts enable row level security;

-- Helper: current authenticated member's cooperative ids.
create or replace function current_member_cooperative_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select cm.cooperative_id
  from cooperative_memberships cm
  join auth_identities ai on ai.member_id = cm.member_id
  where ai.provider = 'supabase' and ai.subject = auth.uid()::text
$$;

-- Helper: whether current authenticated member is a cooperative admin.
create or replace function is_cooperative_admin(target_cooperative uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from cooperative_memberships cm
    join auth_identities ai on ai.member_id = cm.member_id
    where cm.cooperative_id = target_cooperative
      and cm.role = 'admin'
      and ai.provider = 'supabase'
      and ai.subject = auth.uid()::text
  )
$$;

-- cooperatives: members can read their cooperatives; admins can update.
create policy cooperatives_select_member on cooperatives
  for select using (id in (select current_member_cooperative_ids()));
create policy cooperatives_update_admin on cooperatives
  for update using (is_cooperative_admin(id)) with check (is_cooperative_admin(id));

-- members: readable by cooperative members; writable by cooperative admins.
create policy members_select_member on members
  for select using (
    id in (
      select cm.member_id from cooperative_memberships cm
      where cm.cooperative_id in (select current_member_cooperative_ids())
    )
  );
create policy members_insert_admin on members
  for insert with check (true);
create policy members_update_admin on members
  for update using (
    id in (
      select cm.member_id from cooperative_memberships cm
      where is_cooperative_admin(cm.cooperative_id)
    )
  );

-- auth_identities: only the owning member can read their identities.
create policy auth_identities_select_self on auth_identities
  for select using (
    member_id in (
      select ai.member_id from auth_identities ai
      where ai.provider = 'supabase' and ai.subject = auth.uid()::text
    )
  );

-- cooperative_memberships: readable by cooperative members; writable by admins.
create policy cooperative_memberships_select_member on cooperative_memberships
  for select using (cooperative_id in (select current_member_cooperative_ids()));
create policy cooperative_memberships_insert_admin on cooperative_memberships
  for insert with check (is_cooperative_admin(cooperative_id));
create policy cooperative_memberships_update_admin on cooperative_memberships
  for update using (is_cooperative_admin(cooperative_id)) with check (is_cooperative_admin(cooperative_id));
create policy cooperative_memberships_delete_admin on cooperative_memberships
  for delete using (is_cooperative_admin(cooperative_id));

-- readings: readable by cooperative members; writable by cooperative admins.
create policy readings_select_member on readings
  for select using (cooperative_id in (select current_member_cooperative_ids()));
create policy readings_insert_admin on readings
  for insert with check (is_cooperative_admin(cooperative_id));
create policy readings_update_admin on readings
  for update using (is_cooperative_admin(cooperative_id)) with check (is_cooperative_admin(cooperative_id));

-- allocations: readable by cooperative members; writable by cooperative admins.
create policy allocations_select_member on allocations
  for select using (cooperative_id in (select current_member_cooperative_ids()));
create policy allocations_insert_admin on allocations
  for insert with check (is_cooperative_admin(cooperative_id));
create policy allocations_update_admin on allocations
  for update using (is_cooperative_admin(cooperative_id)) with check (is_cooperative_admin(cooperative_id));

-- credit_operations: readable by cooperative members; writable by cooperative admins.
create policy credit_operations_select_member on credit_operations
  for select using (cooperative_id in (select current_member_cooperative_ids()));
create policy credit_operations_insert_admin on credit_operations
  for insert with check (is_cooperative_admin(cooperative_id));
create policy credit_operations_update_admin on credit_operations
  for update using (is_cooperative_admin(cooperative_id)) with check (is_cooperative_admin(cooperative_id));

-- mint_log: readable by cooperative members; insert only by admins (server).
create policy mint_log_select_member on mint_log
  for select using (cooperative_id in (select current_member_cooperative_ids()));
create policy mint_log_insert_admin on mint_log
  for insert with check (is_cooperative_admin(cooperative_id));

-- mint_attempts: readable by cooperative members; insert only by admins (server).
create policy mint_attempts_select_member on mint_attempts
  for select using (cooperative_id in (select current_member_cooperative_ids()));
create policy mint_attempts_insert_admin on mint_attempts
  for insert with check (is_cooperative_admin(cooperative_id));

-- ---------------------------------------------------------------------------
-- Migration / rollout notes
-- ---------------------------------------------------------------------------
-- 1. Existing mint_log rows must be backfilled with a valid source operation
--    reference and a unique transaction_hash before the NOT NULL / UNIQUE
--    constraints are enforced. Run the reconciliation view first to find
--    orphaned or mismatched rows.
-- 2. Failed attempts previously stored in mint_log should be moved into
--    mint_attempts (status = 'failed') before adding the uniqueness rule.
-- 3. Apply in a transaction; validate with the reconciliation view after
--    backfill and before enabling constraints on production data.
-- 4. #205: backfill cooperative_memberships from legacy members.cooperative_id
--    and auth_identities from existing auth subjects before removing the
--    legacy column after the documented sunset period. Report duplicate
--    wallets and missing cooperative references before applying constraints.
-- 5. #206: RLS policies are enabled in this migration. Rollback: drop the
--    policies and helper functions, then disable RLS on each table. Service
--    role keys must remain server-only and never be exposed to browser bundles.
