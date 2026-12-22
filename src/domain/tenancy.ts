/**
 * Cooperative tenancy and data ownership model.
 *
 * Ownership graph (all edges are server-derived, never client-supplied):
 *
 *   Cooperative (tenant root)
 *     ├─ Membership (user ↔ cooperative, role: cooperative_admin | member)
 *     │     └─ User (platform identity)
 *     ├─ Meter (belongs to exactly one cooperative)
 *     │     └─ Reading (belongs to a meter, inherits cooperative)
 *     ├─ Credit (assigned to a cooperative member)
 *     │     └─ Membership (owner of the credit)
 *     └─ AuditEvent (records actor + cooperative + resource)
 *
 * Platform administrators are NOT members of any cooperative. They operate
 * across tenants for support/operations and are represented by a separate
 * principal kind, never by a cooperative membership row.
 */

export type PrincipalKind = "platform_admin" | "cooperative_admin" | "member";

export type CooperativeRole = "cooperative_admin" | "member";

export interface Principal {
  userId: string;
  kind: PrincipalKind;
  /** Cooperative the principal is acting within; null for platform admins. */
  cooperativeId: string | null;
  role: CooperativeRole | null;
}

export interface Membership {
  id: string;
  userId: string;
  cooperativeId: string;
  role: CooperativeRole;
}

export interface Meter {
  id: string;
  cooperativeId: string;
}

export interface Reading {
  id: string;
  meterId: string;
  cooperativeId: string;
}

export interface Credit {
  id: string;
  cooperativeId: string;
  /** Credit is assigned to a cooperative member (membership), not a bare user. */
  memberId: string;
}

export interface AuditEvent {
  id: string;
  cooperativeId: string;
  actorUserId: string;
  resourceType: "cooperative" | "membership" | "meter" | "reading" | "credit";
  resourceId: string;
}

/**
 * Inventory of every tenant-scoped table and the access paths that must be
 * covered by row-level security. This is the single source of truth used by
 * scripts/setup-rls.ts and the deployment checks: a tenant table without an
 * expected policy set is a deployment failure.
 */
export type TenantAccessPath = "select" | "insert" | "update" | "delete";

export interface TenantTablePolicyExpectation {
  table: string;
  /** Column that carries the owning cooperative (tenant boundary). */
  tenantColumn: string;
  /** Access paths that must have an explicit least-privilege policy. */
  requiredPaths: TenantAccessPath[];
  /** Whether the table is readable by cooperative members (not just admins). */
  memberReadable: boolean;
}

export const TENANT_TABLE_POLICIES: readonly TenantTablePolicyExpectation[] = [
  {
    table: "cooperatives",
    tenantColumn: "id",
    requiredPaths: ["select", "insert", "update", "delete"],
    memberReadable: true,
  },
  {
    table: "memberships",
    tenantColumn: "cooperative_id",
    requiredPaths: ["select", "insert", "update", "delete"],
    memberReadable: true,
  },
  {
    table: "meters",
    tenantColumn: "cooperative_id",
    requiredPaths: ["select", "insert", "update", "delete"],
    memberReadable: true,
  },
  {
    table: "readings",
    tenantColumn: "cooperative_id",
    requiredPaths: ["select", "insert", "update", "delete"],
    memberReadable: true,
  },
  {
    table: "credits",
    tenantColumn: "cooperative_id",
    requiredPaths: ["select", "insert", "update", "delete"],
    memberReadable: true,
  },
  {
    table: "audit_events",
    tenantColumn: "cooperative_id",
    requiredPaths: ["select", "insert"],
    memberReadable: false,
  },
] as const;

export function getTenantTablePolicy(
  table: string,
): TenantTablePolicyExpectation | undefined {
  return TENANT_TABLE_POLICIES.find((entry) => entry.table === table);
}

/**
 * Service-role credentials bypass RLS and therefore must never be reachable
 * from browser bundles. Callers pass the runtime context they are executing
 * in; anything other than server-side execution is rejected.
 */
export type ExecutionContext = "server" | "browser" | "edge";

export function assertServiceRoleServerOnly(context: ExecutionContext): void {
  if (context !== "server") {
    throw new Error(
      `Service-role access is restricted to server-only code (attempted in "${context}" context).`,
    );
  }
}

/**
 * Enforce the tenant boundary for a database access path. Mirrors the RLS
 * policies so application code and database policies agree on who may touch
 * which rows.
 */
export function canAccessTenantTable(
  principal: Principal,
  memberships: Membership[],
  table: string,
  resourceCooperativeId: string,
  path: TenantAccessPath,
): boolean {
  const expectation = getTenantTablePolicy(table);
  if (expectation === undefined) {
    return false;
  }
  if (!expectation.requiredPaths.includes(path)) {
    return false;
  }
  if (principal.kind === "platform_admin") {
    return true;
  }
  if (!canAccessResource(principal, memberships, resourceCooperativeId)) {
    return false;
  }
  if (path === "select" && expectation.memberReadable) {
    return true;
  }
  return canManageCooperative(principal, memberships, resourceCooperativeId);
}

/**
 * Derive the cooperative a principal is bound to from server-side membership
 * data. Client-supplied cooperative IDs are never trusted for authorization.
 */
export function deriveCooperativeId(
  principal: Principal,
  memberships: Membership[],
): string | null {
  if (principal.kind === "platform_admin") {
    return null;
  }
  const membership = memberships.find((m) => m.userId === principal.userId);
  return membership ? membership.cooperativeId : null;
}

/**
 * Resolve the owning cooperative for a resource, following the ownership graph
 * (reading → meter → cooperative, credit → cooperative, etc.).
 */
export function resolveResourceCooperativeId(
  resource:
    | { type: "cooperative"; cooperativeId: string }
    | { type: "membership"; cooperativeId: string }
    | { type: "meter"; cooperativeId: string }
    | { type: "reading"; cooperativeId: string }
    | { type: "credit"; cooperativeId: string }
    | { type: "audit_event"; cooperativeId: string },
): string {
  return resource.cooperativeId;
}

/**
 * Enforce tenancy: a principal may access a resource only when the resource's
 * derived cooperative matches the principal's derived cooperative. Platform
 * admins bypass the tenant check but are still audited.
 */
export function canAccessResource(
  principal: Principal,
  memberships: Membership[],
  resourceCooperativeId: string,
): boolean {
  if (principal.kind === "platform_admin") {
    return true;
  }
  const cooperativeId = deriveCooperativeId(principal, memberships);
  return cooperativeId !== null && cooperativeId === resourceCooperativeId;
}

/**
 * Cooperative admins manage members, meters, and credits within their own
 * cooperative. Members may only read their own cooperative's records.
 */
export function canManageCooperative(
  principal: Principal,
  memberships: Membership[],
  cooperativeId: string,
): boolean {
  if (principal.kind === "platform_admin") {
    return true;
  }
  const membership = memberships.find((m) => m.userId === principal.userId);
  return (
    membership !== undefined &&
    membership.cooperativeId === cooperativeId &&
    membership.role === "cooperative_admin"
  );
}
