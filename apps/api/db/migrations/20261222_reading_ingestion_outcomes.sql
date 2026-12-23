-- Issue #173 — per-item validation, partial/all-or-nothing batch outcomes,
-- and durable quarantine evidence for bulk meter-reading ingestion.
--
-- Additive migration: existing rows remain valid. Apply before deploying the
-- route that writes these columns.
--
-- Quarantine evidence needs to retain the full source identity and the raw
-- payload so an administrator can inspect and explicitly replay a rejected
-- sample. `member_id` is relaxed to nullable because a meter may not yet be
-- bound to a member when its first reading is rejected.

alter table reading_quarantine
  alter column member_id drop not null;

alter table reading_quarantine
  add column if not exists meter_id uuid references meters(id) on delete set null,
  add column if not exists schema_version text,
  add column if not exists source_event_id text,
  add column if not exists payload jsonb;

create index if not exists reading_quarantine_meter_id_idx
  on reading_quarantine(meter_id);
create index if not exists reading_quarantine_source_event_id_idx
  on reading_quarantine(cooperative_id, source_event_id)
  where source_event_id is not null;

-- Idempotency is committed atomically with the reading row: the unique key on
-- (cooperative_id, ingestion_idempotency_key) is the idempotency record and
-- makes concurrent delivery of the same sample resolve to one stored row.
create unique index if not exists readings_ingestion_idempotency_key_idx
  on readings(cooperative_id, ingestion_idempotency_key)
  where ingestion_idempotency_key is not null;

-- Recovery notes:
--   * Rollback is safe for existing data: drop the added quarantine columns
--     and indexes. Re-applying `member_id not null` requires resolving any
--     quarantined rows created without a member first.
--   * Do not delete quarantine rows during rollback; they are audit evidence.
--   * The idempotency index should only be dropped after confirming no route
--     or replay path depends on it.
