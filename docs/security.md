# Security

This document covers the security posture of the cooperative-management API and web app. Generation credits are assigned to cooperative members; this is not an external certificate marketplace and makes no I-REC/ESG certification claim.

## CSRF protection for cookie-authenticated mutations

SameSite cookie settings alone may not cover every deployment or proxy configuration for state-changing requests. Cookie-authenticated mutation routes therefore enforce an additional origin/CSRF check.

### Which routes are protected

Any state-changing request (`POST`, `PUT`, `PATCH`, `DELETE`) that is authenticated via the session cookie is treated as a cookie-authenticated mutation. This includes credit assignment, member management, and other write endpoints under the API. Read-only (`GET`/`HEAD`) requests are not subject to the CSRF check.

### Requirements

A cookie-authenticated mutation is accepted only when **both** of the following hold:

1. **Origin check** — the request `Origin` header (falling back to `Referer` when `Origin` is absent) matches the configured application origin. Requests with a missing or mismatched origin are rejected.
2. **CSRF token check** — the request carries a valid CSRF token that matches the token bound to the session (double-submit / session-bound token). Missing or invalid tokens are rejected.

Cross-site requests are rejected **before** any write or external transaction is performed, so no partial state is created on a failed check.

### Safe behavior for local development

- Local development runs on a single origin (e.g. `http://localhost:3000`). The origin check compares against the configured app origin, so same-origin requests from the dev server pass without extra setup.
- The CSRF token is issued with the session and must be sent on mutations. The web client reads it from the session response and includes it automatically; no manual configuration is required for the standard dev flow.

### Same-origin API proxying

- When the web app proxies API calls through the same origin, the browser sends the app origin in `Origin`/`Referer`, so the origin check passes.
- If a reverse proxy terminates TLS or rewrites hosts, ensure the configured application origin reflects the public origin the browser uses. Do not disable the origin check in production; instead align the configured origin with the proxy's public host.

### Rollout and migration

- No data migration is required. The CSRF check is enforced at the request boundary and does not alter stored records.
- Existing sessions remain valid; clients must include the CSRF token on mutations. Deploy the client change that sends the token together with (or before) enabling strict enforcement to avoid rejected writes.
- During rollout, monitor rejected mutation responses (missing/invalid token, hostile origin) to confirm legitimate clients are sending the token before tightening enforcement.

### Validation

Representative mutation routes should be tested for:

- same-origin request with a valid token → accepted
- missing token → rejected
- invalid token → rejected
- hostile (cross-site) origin → rejected before any write

## Row-level security (RLS) for tenant tables

Every tenant-scoped table is protected by Postgres row-level security. The policy set defined in `scripts/setup-rls.ts` is an auditable deployment invariant, not an optional one-time script: migrations enable RLS on each tenant table, and deployment checks fail when a tenant table lacks an expected policy.

### Policy inventory and least-privilege access paths

Each tenant table has explicit policies per access path. Policies are default-deny: with RLS enabled and no matching policy, no rows are visible or writable.

| Access path | Identity | Select | Insert / Update / Delete |
| --- | --- | --- | --- |
| Anonymous | `anon` | None on tenant tables | None |
| Authenticated member | `authenticated` (member of the tenant) | Rows where the tenant id matches the member's tenant | Writes only on rows where the tenant id matches the member's tenant and the member's role permits the operation |
| Cooperative admin | `authenticated` (admin of the tenant) | Rows where the tenant id matches the admin's tenant | Writes on rows where the tenant id matches the admin's tenant |
| Server-only code | `service_role` | Bypasses RLS | Bypasses RLS |

Tenant boundaries are enforced in the database itself: policies compare the row's tenant id against the caller's tenant claim, so cross-tenant reads and writes are rejected even if application code is wrong. Generation credits are assigned to cooperative members; no policy grants access to an external certificate marketplace or implies I-REC/ESG certification.

### Deployment check

The deployment check enumerates every tenant table and verifies that:

1. RLS is enabled on the table.
2. The expected policies (select and write, per access path above) exist.

If any tenant table is missing RLS or an expected policy, the check fails and deployment must not proceed. Run the check as part of the migration/deploy pipeline and in CI so drift is caught before release.

### Service-role usage

The `service_role` key bypasses RLS and must be treated as a server-only secret:

- It is only read in server-side code (API routes, server actions, background jobs) from server-only environment variables.
- It is never exposed to browser bundles; do not prefix it with a public/client env prefix and do not pass it to client components.
- Client and member-facing requests use the `anon` or `authenticated` identities so RLS applies.

### Rollout, migration, and rollback

- Migrations are ordered and additive: enable RLS and create policies before relying on them, and backfill any rows missing a tenant id before enabling strict policies.
- Existing data is preserved; enabling RLS does not modify rows. Verify existing rows carry the expected tenant id so they remain visible to their tenant.
- Rollback: policies can be dropped and RLS disabled per table in a reverse migration if a regression is found, but doing so removes tenant isolation — treat it as an emergency-only step and re-apply promptly.

### Validation

Policy tests exercise the following identities against tenant tables:

- `anon` → no access to tenant rows
- authenticated member → can read/write only their own tenant's rows; cross-tenant access rejected
- cooperative admin → can read/write their own tenant's rows; cross-tenant access rejected
- `service_role` → server-only access, verified not present in browser bundles
