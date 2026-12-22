-- Generation credits: internal allocation to cooperative members.
--
-- Additive only. No existing table or column is renamed or dropped:
--   * `certificates` keeps its name and data; the UI calls these rows
--     "generation credits".
--   * `retirements` (legacy buyer lifecycle) is kept as-is and becomes
--     read-only — /api/certificates/retire now answers 410 Gone.
--
-- Rollout: apply this migration BEFORE deploying the API. Until it is
-- applied, the API treats a missing `credit_allocations` table as "no
-- allocations" for reads, and POST /api/credits/allocate returns 500.

create table if not exists credit_allocations (
  id                      uuid primary key default gen_random_uuid(),
  certificate_id          uuid not null references certificates(id) on delete restrict,
  cooperative_id          uuid not null references cooperatives(id) on delete restrict,
  member_stellar_address  text not null,
  prosumer_id             uuid references prosumers(id) on delete set null,
  basis                   text not null check (basis in ('installed_capacity', 'equal')),
  share_version           text not null,
  share_percent           numeric(9, 4) not null check (share_percent >= 0 and share_percent <= 100),
  kwh_allocated           numeric(20, 7) not null check (kwh_allocated >= 0),
  allocated_by            text not null,
  allocated_at            timestamptz not null default now(),
  unique (certificate_id, member_stellar_address)
);

create index if not exists credit_allocations_member_idx
  on credit_allocations (member_stellar_address);
create index if not exists credit_allocations_cooperative_idx
  on credit_allocations (cooperative_id);

-- Prevent any further writes to the legacy buyer table while keeping rows.
revoke insert, update, delete on retirements from anon, authenticated;

comment on table credit_allocations is
  'Per-member share of a generation credit. Internal cooperative record; not an I-REC or ESG certificate.';
comment on table retirements is
  'LEGACY (pre-pivot buyer lifecycle). Read-only; kept for historical access.';

-- ---------------------------------------------------------------------------
-- #204: Referential integrity for mint operations and transaction evidence
-- ---------------------------------------------------------------------------
-- Goal: every mint_log row must identify the logical source operation
-- (reading / allocation / credit) and the Stellar transaction that confirms
-- it. Failed mint attempts are kept as separate evidence so they never
-- pollute confirmed mint history.
--
-- Rollout (ordered, apply BEFORE deploying the API):
--   1. Apply this migration. It is additive: no existing column is dropped or
--      renamed and no existing row is deleted.
--   2. Existing mint_log rows are backfilled from their legacy source columns
--      (see the backfill block below). Rows that cannot be resolved are left
--      with a NULL reference and are reported by
--      `mint_log_reconciliation` (see the query at the end of this file).
--   3. Resolve every row reported by `mint_log_reconciliation` where
--      `issue = 'missing_source_operation'` before the NOT NULL constraint is
--      enforced in a follow-up migration (20261122_mint_log_source_not_null.sql).
--   4. Deploy the API.
--
-- Rollback:
--   * This migration is reversible: drop the view, the failed-attempt table,
--     the new constraints and the new columns in reverse order (see the
--     commented rollback block at the end of this file).
--   * Because the migration is additive, rolling back does not lose data that
--     existed before it was applied. Rows written to
--     `mint_failed_attempts` after rollout are lost on rollback; export them
--     first if they are needed.
--
-- Recovery:
--   * If the backfill reports conflicts, do NOT force the constraint. Inspect
--     `mint_log_reconciliation`, fix the source data, then re-run the backfill
--     statement (it is idempotent: it only fills NULL references).

-- 1. Logical source operation reference on mint_log.
--    A mint is produced by exactly one of: a meter reading, a credit
--    allocation, or a generation credit (certificate). The reference is
--    polymorphic, so it is stored as (source_type, source_id) with a check
--    constraint and a trigger that verifies the referenced row exists and
--    belongs to the same cooperative (tenant boundary).
alter table mint_log
  add column if not exists source_type text,
  add column if not exists source_id uuid;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'mint_log_source_type_check'
  ) then
    alter table mint_log
      add constraint mint_log_source_type_check
      check (source_type is null or source_type in ('reading', 'allocation', 'credit'));
  end if;
end $$;

-- Backfill from legacy columns where they exist. Each branch is guarded so
-- the migration is safe on databases that predate a given column.
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_name = 'mint_log' and column_name = 'reading_id'
  ) then
    execute $sql$
      update mint_log
         set source_type = 'reading', source_id = reading_id
       where source_type is null and reading_id is not null
    $sql$;
  end if;

  if exists (
    select 1 from information_schema.columns
    where table_name = 'mint_log' and column_name = 'allocation_id'
  ) then
    execute $sql$
      update mint_log
         set source_type = 'allocation', source_id = allocation_id
       where source_type is null and allocation_id is not null
    $sql$;
  end if;

  if exists (
    select 1 from information_schema.columns
    where table_name = 'mint_log' and column_name = 'certificate_id'
  ) then
    execute $sql$
      update mint_log
         set source_type = 'credit', source_id = certificate_id
       where source_type is null and certificate_id is not null
    $sql$;
  end if;
end $$;

-- Tenant-scoped referential integrity for the polymorphic reference.
-- A plain FK cannot express a polymorphic target, so a trigger enforces that
-- the referenced row exists and shares the mint_log cooperative_id.
create or replace function mint_log_validate_source()
returns trigger
language plpgsql
as $$
declare
  v_coop uuid;
begin
  if new.source_type is null or new.source_id is null then
    return new;
  end if;

  if new.source_type = 'reading' then
    select cooperative_id into v_coop from readings where id = new.source_id;
  elsif new.source_type = 'allocation' then
    select cooperative_id into v_coop from credit_allocations where id = new.source_id;
  elsif new.source_type = 'credit' then
    select cooperative_id into v_coop from certificates where id = new.source_id;
  else
    raise exception 'mint_log: unknown source_type %', new.source_type;
  end if;

  if v_coop is null then
    raise exception 'mint_log: source % % does not exist', new.source_type, new.source_id
      using errcode = 'foreign_key_violation';
  end if;

  if new.cooperative_id is not null and v_coop <> new.cooperative_id then
    raise exception 'mint_log: source % % belongs to a different cooperative',
      new.source_type, new.source_id
      using errcode = 'foreign_key_violation';
  end if;

  return new;
end;
$$;

drop trigger if exists mint_log_validate_source_trg on mint_log;
create trigger mint_log_validate_source_trg
  before insert or update of source_type, source_id, cooperative_id on mint_log
  for each row execute function mint_log_validate_source();

-- 2. Transaction-hash uniqueness scoped to confirmed mints.
--    Failed attempts live in mint_failed_attempts (below) and are therefore
--    excluded from this partial unique index.
create unique index if not exists mint_log_confirmed_tx_hash_uidx
  on mint_log (transaction_hash)
  where status = 'confirmed' and transaction_hash is not null;

-- 3. Failed-attempt evidence, kept separately from confirmed mint history.
create table if not exists mint_failed_attempts (
  id                uuid primary key default gen_random_uuid(),
  cooperative_id    uuid not null references cooperatives(id) on delete restrict,
  source_type       text not null check (source_type in ('reading', 'allocation', 'credit')),
  source_id         uuid not null,
  transaction_hash  text,
  error_code        text,
  error_message     text,
  attempted_by      text,
  attempted_at      timestamptz not null default now()
);

create index if not exists mint_failed_attempts_cooperative_idx
  on mint_failed_attempts (cooperative_id);
create index if not exists mint_failed_attempts_source_idx
  on mint_failed_attempts (source_type, source_id);

comment on table mint_failed_attempts is
  'Evidence of failed mint attempts. Kept separate from confirmed mint_log history.';

-- Tenant isolation (RLS) on the new table.
alter table mint_failed_attempts enable row level security;

drop policy if exists mint_failed_attempts_tenant_isolation on mint_failed_attempts;
create policy mint_failed_attempts_tenant_isolation on mint_failed_attempts
  using (
    cooperative_id = current_setting('app.current_cooperative_id', true)::uuid
  )
  with check (
    cooperative_id = current_setting('app.current_cooperative_id', true)::uuid
  );

-- 4. Reconciliation view: surfaces orphaned or mismatched mint_log rows.
create or replace view mint_log_reconciliation as
select
  m.id                as mint_log_id,
  m.cooperative_id,
  m.source_type,
  m.source_id,
  m.transaction_hash,
  m.status,
  case
    when m.source_type is null or m.source_id is null
      then 'missing_source_operation'
    when m.source_type = 'reading' and not exists (
      select 1 from readings r
       where r.id = m.source_id and r.cooperative_id = m.cooperative_id
    ) then 'orphaned_source_operation'
    when m.source_type = 'allocation' and not exists (
      select 1 from credit_allocations a
       where a.id = m.source_id and a.cooperative_id = m.cooperative_id
    ) then 'orphaned_source_operation'
    when m.source_type = 'credit' and not exists (
      select 1 from certificates c
       where c.id = m.source_id and c.cooperative_id = m.cooperative_id
    ) then 'orphaned_source_operation'
    when m.status = 'confirmed' and m.transaction_hash is null
      then 'missing_transaction_hash'
    when m.status = 'confirmed' and exists (
      select 1 from mint_log m2
       where m2.transaction_hash = m.transaction_hash
         and m2.status = 'confirmed'
         and m2.id <> m.id
    ) then 'duplicate_transaction_hash'
    else 'ok'
  end as issue
from mint_log m;

comment on view mint_log_reconciliation is
  'Reconciliation query for #204: reports mint_log rows with missing, orphaned or mismatched source operations and transaction evidence.';

-- Rollback (run manually if this migration must be reverted):
--   drop view if exists mint_log_reconciliation;
--   drop policy if exists mint_failed_attempts_tenant_isolation on mint_failed_attempts;
--   drop table if exists mint_failed_attempts;
--   drop index if exists mint_log_confirmed_tx_hash_uidx;
--   drop trigger if exists mint_log_validate_source_trg on mint_log;
--   drop function if exists mint_log_validate_source();
--   alter table mint_log drop constraint if exists mint_log_source_type_check;
--   alter table mint_log drop column if exists source_id, drop column if exists source_type;
