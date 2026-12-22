# Data Dictionary and Migration Ownership

This document is the contributor reference for the persisted data model. It covers energy units, timestamps, status transitions, tenant ownership, the canonical source for schema changes, the supported migration workflow, and legacy fields/tables with owners and removal conditions.

> Product model: this repository implements **cooperative management** — generation credits are assigned to cooperative members. It is **not** an external certificate marketplace and makes **no** I-REC/ESG certification claim. Any field or status described below should be read in that context.

## How to verify this dictionary

Before changing a field, confirm the dictionary against the current code:

1. **Schema creation** — inspect the migration/DDL files that create and alter tables (e.g. `apps/api` migrations or schema bootstrap).
2. **API types** — inspect the request/response types and validation schemas exposed by the API.
3. **Web consumers** — inspect the web app types that read these fields.

If the dictionary and code disagree, treat the code as the source of truth and update this document in the same pull request.

## Conventions

- **Energy units**: energy quantities are stored in **kWh** unless a column name explicitly carries a unit suffix (e.g. `_mwh`). Do not mix units in a single column; convert at the boundary.
- **Timestamps**: all timestamps are stored in **UTC** (`timestamptz` / ISO-8601 with `Z`). `created_at` and `updated_at` are maintained by the application/migration defaults; do not set them manually in business logic.
- **Tenant ownership**: every tenant-scoped table carries a tenant/cooperative identifier (e.g. `tenant_id` / `cooperative_id`). All reads and writes must be scoped by the authenticated tenant; never trust a client-supplied tenant id without authorization checks.
- **Status transitions**: status columns are constrained to an explicit set of values. Transitions are enforced in the API layer; document any new state and its allowed transitions here.

## Table-by-table dictionary

> Fill in / confirm each row against the current schema creation and API types. Keep one row per table and one sub-row per column that carries units, timestamps, status, or tenant ownership.

| Table | Purpose | Tenant ownership | Energy unit | Timestamps | Status transitions |
| --- | --- | --- | --- | --- | --- |
| `cooperatives` | Cooperative (tenant) records | root tenant entity | n/a | `created_at`, `updated_at` (UTC) | n/a |
| `members` | Cooperative members who receive generation credits | `tenant_id` → `cooperatives` | n/a | `created_at`, `updated_at` (UTC) | membership lifecycle (see API) |
| `generation` | Generation records assigned to cooperative members | `tenant_id` → `cooperatives` | **kWh** | `created_at`, `updated_at`, event timestamp (UTC) | record lifecycle (see API) |
| `credits` | Generation credits assigned to cooperative members | `tenant_id` → `cooperatives` | **kWh** | `created_at`, `updated_at` (UTC) | credit lifecycle (see API) |

For each table, also record:

- **Provenance**: where the row originates (user input, import, computed value) and who may edit it.
- **Constraints**: unique keys, foreign keys, and check constraints that a field change must preserve.
- **Migration history**: the migration(s) that introduced or last changed the table.

## Canonical source for schema changes

- **Schema changes** are made **only** through versioned migrations in the API package (the migration directory used by `apps/api`). Do not edit production tables by hand or via ad-hoc SQL.
- **API types and validation** live in the API package and are the contract consumed by the web app. Update them together with the migration.
- **Web types** must be updated to match the API contract in the same pull request.

## Supported migration workflow

Prerequisites:

- A clean checkout of the repository.
- The local development environment described in `docs/local-development.md` (database running, environment variables set from `apps/api/.env.example`).

Steps:

1. Create a new migration in the API migration directory. Never edit an already-applied migration.
2. Update the API types/validation and any affected web types.
3. Update this data dictionary (table row, units, timestamps, status transitions, tenant ownership, legacy notes).
4. Run the migration against a fresh local database and confirm it applies cleanly.
5. Verify the documented process from a clean checkout: start from an empty database, apply all migrations in order, and confirm the schema matches this dictionary and the API types.

Expected outcome: all migrations apply in order with no errors, the API starts against the migrated schema, and the dictionary matches the resulting schema and API types.

Ownership: the author of the schema change owns the migration, the API/web type updates, and the dictionary update in the same pull request. Reviewers verify tenant scoping and backward compatibility.

## Legacy fields and tables

Mark any deprecated field or table here with an owner and an explicit removal/deprecation condition. Do not remove legacy data without a documented migration and rollout plan.

| Legacy item | Owner | Deprecation / removal condition |
| --- | --- | --- |
| _(none currently documented — add rows as fields/tables are deprecated)_ | — | — |

When deprecating an item:

- Record the owner responsible for its removal.
- State the condition that must be met before removal (e.g. all consumers migrated, data backfilled, release shipped).
- Preserve existing data; document any backfill or rollout requirement in the migration.
