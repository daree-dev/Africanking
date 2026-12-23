# Data Dictionary and Migration Ownership

This document is the canonical reference for the database schema, energy units, timestamps, status transitions, tenant ownership, and the supported migration workflow. It is aligned with the cooperative-management product model: generation credits are assigned to cooperative members. This repository does not implement an external certificate marketplace and makes no I-REC/ESG certification claim.

> Verify this document against the current schema creation code and API types whenever you change a field. If the code and this document disagree, the code is authoritative and this document must be updated in the same pull request.

## Canonical source for schema changes

- **Schema creation / migrations:** the migration files under `apps/api` (see the migration directory used by the API's database layer). These files are the single source of truth for table and column definitions.
- **API types:** the shared API type definitions consumed by `apps/api` and `apps/web`. Any field exposed over the API must match the schema and these types.
- **This document:** the human-readable dictionary. It must be updated in the same PR as any schema or API type change.

Do not edit the database by hand. All schema changes go through a migration file so that every environment (local, CI, staging, production) can be reproduced from a clean checkout.

## Supported migration workflow

### Prerequisites

- Node.js and the package manager version pinned by the repository.
- A reachable database instance configured via `apps/api/.env` (see `apps/api/.env.example`).
- Dependencies installed from a clean checkout.

### Commands

Run from the repository root unless noted:

```bash
# 1. Install dependencies (clean checkout)
<package-manager> install

# 2. Configure the API environment
cp apps/api/.env.example apps/api/.env
# edit apps/api/.env with your local database connection

# 3. Apply all pending migrations
<package-manager> --filter apps/api run migrate

# 4. Verify the schema matches the migrations
<package-manager> --filter apps/api run migrate:status
```

Replace `<package-manager>` with the package manager used by this repository (check the lockfile at the repository root). If the API package exposes different script names, use the scripts declared in `apps/api/package.json`; the intent is always: apply migrations, then confirm status.

### Expected outcomes

- Step 3 applies every pending migration exactly once and exits successfully.
- Step 4 reports no pending migrations and no drift between the applied schema and the migration files.
- Re-running step 3 on an up-to-date database is a no-op.

### Ownership

- **Schema and migration files:** owned by the API maintainers. Changes require review from an API maintainer.
- **API types:** owned by the API maintainers; web consumers must be updated in the same PR.
- **This dictionary:** owned by the contributor making the schema change, reviewed by an API maintainer.

### Clean-checkout verification

To verify the documented process works from a clean checkout:

1. Clone the repository into a fresh directory.
2. Follow the prerequisites and commands above.
3. Confirm step 4 reports a clean, fully migrated schema.
4. Start the API and confirm it boots against the migrated database.

If any step fails from a clean checkout, fix the migration or this document in the same PR.

## Data dictionary

Each table below lists its purpose, tenant ownership, energy units, timestamps, status transitions, and any legacy fields. Column-level details must be verified against the migration files and API types before relying on them.

### Tenant ownership

- Every tenant-scoped table carries a tenant identifier column that scopes all reads and writes. Queries must always filter by the authenticated tenant; never trust a tenant identifier supplied by the client.
- Cross-tenant access is a bug. Preserve tenant isolation in every migration and API change.

### Energy units

- Energy quantities are stored in a single canonical unit per column. Document the unit on the column and do not mix units within a column.
- Generation credits represent cooperative-member generation and are not external certificates.

### Timestamps

- All timestamps are stored in UTC. Creation and update timestamps are set by the application/database, not by clients.
- Do not reinterpret stored timestamps in local time zones.

### Status transitions

- Status columns use an explicit, enumerated set of values. Transitions must be validated in the API layer; invalid transitions are rejected.
- Document any new status value and its allowed transitions in the same PR that adds it.

### Table-by-table dictionary

> Populate and maintain one subsection per table, verified against the migration files and API types. Each subsection must state: purpose, tenant ownership column, energy unit columns, timestamp columns, status column and allowed transitions, and any legacy fields.

#### `<table_name>`

- **Purpose:** _describe what the table stores._
- **Tenant ownership:** _tenant identifier column, or "global" if not tenant-scoped._
- **Energy units:** _columns storing energy and their canonical unit, or "none"._
- **Timestamps:** _created/updated columns (UTC)._
- **Status transitions:** _status column and allowed transitions, or "none"._
- **Legacy fields:** _see Legacy fields and tables below._

_Repeat the subsection above for every table in the schema._

## Legacy fields and tables

Legacy fields and tables must be marked with an owner and explicit removal or deprecation conditions. Do not remove a legacy field or table until its conditions are met and a migration is included.

| Item | Type | Owner | Deprecation / removal condition |
| --- | --- | --- | --- |
| _field or table name_ | field / table | _owning team or maintainer_ | _condition that must be satisfied before removal, e.g. no readers remain and data has been migrated_ |

## Migration and rollout notes

- Preserve existing data. Migrations must be forward-only and safe to apply to populated databases.
- For changes that require a rollout (e.g. adding a required column, backfilling data, or removing a legacy field), document the rollout order and any recovery steps in the PR.
- Never drop or rename a column in the same release that stops writing to it; deprecate first, then remove once the conditions above are met.

### Bulk reading ingestion outcomes (issue #173)

- **Migration file:** `apps/api/db/migrations/20261222_reading_ingestion_outcomes.sql`.
- **Changes:** additive `reading_quarantine` columns (`meter_id`, `schema_version`, `source_event_id`, `payload`), nullable `member_id` for memberless meters, lookup indexes, and the partial unique index `readings_ingestion_idempotency_key_idx` on `(cooperative_id, ingestion_idempotency_key)`.
- **Rollout order:** apply migration first, then deploy the ingestion route. `v1` request compatibility is preserved and `acceptance_mode` defaults to `partial`.
- **Recovery:** `all_or_nothing` failures (`422`) write nothing; `partial` replays are idempotent; conflicts require the correction workflow; quarantine rows are never deleted. Roll back by dropping the newly added columns/indexes and restoring the previous app build; restoring `member_id not null` requires clearing memberless quarantine rows first.
- **Reference:** `docs/measurement/bulk-reading-semantics.md`.
