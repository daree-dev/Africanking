/**
 * Cooperative member lifecycle.
 *
 * Members join, change roles, become suspended/inactive, and depart without
 * deleting historical readings or allocations that reference them. Historical
 * records are preserved by keeping member records (never hard-deleting) and by
 * snapshotting the member's role/state onto allocations at creation time.
 *
 * Generation credits are assigned to cooperative members; this is not an
 * external certificate marketplace or a claim of I-REC/ESG certification.
 */

export type MembershipState =
  | "invited"
  | "active"
  | "suspended"
  | "inactive"
  | "departed";

export type MemberRole = "member" | "operator" | "admin";

/**
 * Canonical member record.
 *
 * Identity and membership are deliberately separated:
 * - `authIdentityId` references the authentication identity (login/credentials).
 *   One authentication identity may be linked to at most one canonical member.
 * - `cooperativeId` is the cooperative membership. A member belongs to exactly
 *   one cooperative; multiple memberships require multiple member records that
 *   share the same `authIdentityId`.
 *
 * Legacy prosumer rows are migrated into this shape; see `LEGACY_PROSUMER_SUNSET`
 * and `readLegacyProsumerAsMember` for the documented backward-compatible read
 * path that is retained only for the sunset period.
 */
export interface MemberRecord {
  id: string;
  cooperativeId: string;
  /** Authentication identity linked to this membership (nullable for legacy rows). */
  authIdentityId?: string;
  displayName: string;
  state: MembershipState;
  role: MemberRole;
  /** ISO date (YYYY-MM-DD) the current state/role took effect. */
  effectiveFrom: string;
  /** ISO date the member departed, if applicable. */
  departedAt?: string;
  /** Provenance marker for rows migrated from the legacy prosumers table. */
  legacyProsumerId?: string;
}

/**
 * Documented sunset period for backward-compatible reads of legacy prosumer
 * rows. After this ISO date, legacy reads are rejected and callers must use the
 * canonical member record.
 */
export const LEGACY_PROSUMER_SUNSET = "2026-12-31";

export class LegacyProsumerReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LegacyProsumerReadError";
  }
}

/** Shape of a row in the legacy prosumers table before migration. */
export interface LegacyProsumerRow {
  id: string;
  cooperativeId?: string | null;
  walletAddress?: string | null;
  authIdentityId?: string | null;
  displayName?: string | null;
  state?: MembershipState | null;
  role?: MemberRole | null;
  effectiveFrom?: string | null;
  departedAt?: string | null;
}

/**
 * Backward-compatible read path for legacy prosumer rows. Only valid during the
 * documented sunset period; throws `LegacyProsumerReadError` afterwards or when
 * the row cannot be mapped to a canonical member (e.g. missing cooperative).
 */
export function readLegacyProsumerAsMember(
  row: LegacyProsumerRow,
  asOf: string = new Date().toISOString().slice(0, 10),
): MemberRecord {
  if (asOf > LEGACY_PROSUMER_SUNSET) {
    throw new LegacyProsumerReadError(
      `legacy prosumer reads ended on ${LEGACY_PROSUMER_SUNSET}; use the canonical member record`,
    );
  }
  if (!row.cooperativeId) {
    throw new LegacyProsumerReadError(
      `legacy prosumer ${row.id} has no cooperative reference and cannot be read as a member`,
    );
  }
  return {
    id: row.id,
    cooperativeId: row.cooperativeId,
    authIdentityId: row.authIdentityId ?? undefined,
    displayName: row.displayName ?? row.walletAddress ?? row.id,
    state: row.state ?? "active",
    role: row.role ?? "member",
    effectiveFrom: row.effectiveFrom ?? "1970-01-01",
    ...(row.departedAt ? { departedAt: row.departedAt } : {}),
    legacyProsumerId: row.id,
  };
}

export interface MemberAuditEntry {
  memberId: string;
  cooperativeId: string;
  operation: MemberOperation;
  fromState: MembershipState;
  toState: MembershipState;
  fromRole: MemberRole;
  toRole: MemberRole;
  effectiveFrom: string;
  recordedAt: string;
  actorId: string;
  reason?: string;
}

export type MemberOperation =
  | "join"
  | "role-change"
  | "suspend"
  | "reactivate"
  | "depart";

/**
 * Permitted state transitions. A member may only move along these edges.
 * Departed is terminal; history is retained rather than deleted.
 */
export const PERMITTED_TRANSITIONS: Record<MembershipState, MembershipState[]> = {
  invited: ["active", "departed"],
  active: ["suspended", "inactive", "departed"],
  suspended: ["active", "inactive", "departed"],
  inactive: ["active", "departed"],
  departed: [],
};

export class MemberLifecycleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemberLifecycleError";
  }
}

function assertIsoDate(value: string, field: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
    throw new MemberLifecycleError(`${field} must be an ISO date (YYYY-MM-DD)`);
  }
}

function assertEffectiveDate(current: string, next: string): void {
  assertIsoDate(next, "effectiveFrom");
  if (next < current) {
    throw new MemberLifecycleError(
      `effectiveFrom ${next} precedes current effective date ${current}`,
    );
  }
}

function assertTransition(from: MembershipState, to: MembershipState): void {
  if (!PERMITTED_TRANSITIONS[from].includes(to)) {
    throw new MemberLifecycleError(
      `transition ${from} -> ${to} is not permitted`,
    );
  }
}

function audit(
  member: MemberRecord,
  operation: MemberOperation,
  fromState: MembershipState,
  fromRole: MemberRole,
  actorId: string,
  recordedAt: string,
  reason?: string,
): MemberAuditEntry {
  return {
    memberId: member.id,
    cooperativeId: member.cooperativeId,
    operation,
    fromState,
    toState: member.state,
    fromRole,
    toRole: member.role,
    effectiveFrom: member.effectiveFrom,
    recordedAt,
    actorId,
    reason,
  };
}

export interface JoinInput {
  id: string;
  cooperativeId: string;
  authIdentityId?: string;
  displayName: string;
  role?: MemberRole;
  effectiveFrom: string;
  actorId: string;
  recordedAt: string;
}

export function joinMember(input: JoinInput): {
  member: MemberRecord;
  audit: MemberAuditEntry;
} {
  assertIsoDate(input.effectiveFrom, "effectiveFrom");
  const member: MemberRecord = {
    id: input.id,
    cooperativeId: input.cooperativeId,
    ...(input.authIdentityId ? { authIdentityId: input.authIdentityId } : {}),
    displayName: input.displayName,
    state: "active",
    role: input.role ?? "member",
    effectiveFrom: input.effectiveFrom,
  };
  return {
    member,
    audit: audit(
      member,
      "join",
      "invited",
      "member",
      input.actorId,
      input.recordedAt,
    ),
  };
}

export interface ChangeRoleInput {
  role: MemberRole;
  effectiveFrom: string;
  actorId: string;
  recordedAt: string;
  reason?: string;
}

export function changeMemberRole(
  member: MemberRecord,
  input: ChangeRoleInput,
): { member: MemberRecord; audit: MemberAuditEntry } {
  if (member.state === "departed") {
    throw new MemberLifecycleError("cannot change role of a departed member");
  }
  assertEffectiveDate(member.effectiveFrom, input.effectiveFrom);
  const fromRole = member.role;
  const updated: MemberRecord = {
    ...member,
    role: input.role,
    effectiveFrom: input.effectiveFrom,
  };
  return {
    member: updated,
    audit: audit(
      updated,
      "role-change",
      member.state,
      fromRole,
      input.actorId,
      input.recordedAt,
      input.reason,
    ),
  };
}

export interface StateChangeInput {
  effectiveFrom: string;
  actorId: string;
  recordedAt: string;
  reason?: string;
}

function transitionState(
  member: MemberRecord,
  to: MembershipState,
  operation: MemberOperation,
  input: StateChangeInput,
): { member: MemberRecord; audit: MemberAuditEntry } {
  assertTransition(member.state, to);
  assertEffectiveDate(member.effectiveFrom, input.effectiveFrom);
  const updated: MemberRecord = {
    ...member,
    state: to,
    effectiveFrom: input.effectiveFrom,
    ...(to === "departed" ? { departedAt: input.effectiveFrom } : {}),
  };
  return {
    member: updated,
    audit: audit(
      updated,
      operation,
      member.state,
      member.role,
      input.actorId,
      input.recordedAt,
      input.reason,
    ),
  };
}

export function suspendMember(
  member: MemberRecord,
  input: StateChangeInput,
): { member: MemberRecord; audit: MemberAuditEntry } {
  return transitionState(member, "suspended", "suspend", input);
}

export function reactivateMember(
  member: MemberRecord,
  input: StateChangeInput,
): { member: MemberRecord; audit: MemberAuditEntry } {
  return transitionState(member, "active", "reactivate", input);
}

export function departMember(
  member: MemberRecord,
  input: StateChangeInput,
): { member: MemberRecord; audit: MemberAuditEntry } {
  return transitionState(member, "departed", "depart", input);
}

/**
 * A historical allocation references a member by id and snapshots the role and
 * state at allocation time, so later lifecycle changes never rewrite history.
 */
export interface AllocationSnapshot {
  memberId: string;
  role: MemberRole;
  state: MembershipState;
  effectiveFrom: string;
}

export function snapshotForAllocation(member: MemberRecord): AllocationSnapshot {
  return {
    memberId: member.id,
    role: member.role,
    state: member.state,
    effectiveFrom: member.effectiveFrom,
  };
}

/**
 * Whether a member is eligible to receive new generation credits. Inactive,
 * suspended, and departed members keep their history but receive no new
 * allocations.
 */
export function isEligibleForAllocation(member: MemberRecord): boolean {
  return member.state === "active";
}

/**
 * Migration conflict kinds reported when normalizing legacy prosumer rows into
 * canonical member records.
 */
export type MigrationConflictKind =
  | "duplicate-wallet"
  | "multiple-memberships"
  | "missing-cooperative"
  | "duplicate-member-id";

export interface MigrationConflict {
  kind: MigrationConflictKind;
  legacyProsumerId: string;
  detail: string;
}

export interface MigrationResult {
  members: MemberRecord[];
  conflicts: MigrationConflict[];
}

/**
 * Normalize legacy prosumer rows into canonical member records.
 *
 * - Rows without a cooperative reference are reported as `missing-cooperative`
 *   and skipped (they cannot be represented as a membership).
 * - Rows sharing a wallet address are reported as `duplicate-wallet`; the first
 *   row wins and later duplicates are skipped.
 * - Rows sharing an auth identity across different cooperatives are reported as
 *   `multiple-memberships`; each membership is preserved as its own member
 *   record keyed by a distinct member id.
 * - Rows sharing a member id are reported as `duplicate-member-id`; the first
 *   row wins.
 *
 * The migration is idempotent: re-running it over the same input yields the
 * same members and conflicts.
 */
export function migrateLegacyProsumers(
  rows: LegacyProsumerRow[],
): MigrationResult {
  const members: MemberRecord[] = [];
  const conflicts: MigrationConflict[] = [];
  const seenMemberIds = new Set<string>();
  const seenWallets = new Set<string>();
  const seenAuthByCoop = new Map<string, Set<string>>();

  for (const row of rows) {
    if (!row.cooperativeId) {
      conflicts.push({
        kind: "missing-cooperative",
        legacyProsumerId: row.id,
        detail: "legacy prosumer has no cooperative reference",
      });
      continue;
    }
    if (seenMemberIds.has(row.id)) {
      conflicts.push({
        kind: "duplicate-member-id",
        legacyProsumerId: row.id,
        detail: `member id ${row.id} already migrated`,
      });
      continue;
    }
    if (row.walletAddress && seenWallets.has(row.walletAddress)) {
      conflicts.push({
        kind: "duplicate-wallet",
        legacyProsumerId: row.id,
        detail: `wallet ${row.walletAddress} already mapped to another member`,
      });
      continue;
    }
    if (row.authIdentityId) {
      const coops = seenAuthByCoop.get(row.authIdentityId) ?? new Set<string>();
      if (coops.size > 0 && !coops.has(row.cooperativeId)) {
        conflicts.push({
          kind: "multiple-memberships",
          legacyProsumerId: row.id,
          detail: `auth identity ${row.authIdentityId} already has a membership in another cooperative`,
        });
      }
      coops.add(row.cooperativeId);
      seenAuthByCoop.set(row.authIdentityId, coops);
    }
    seenMemberIds.add(row.id);
    if (row.walletAddress) seenWallets.add(row.walletAddress);
    members.push({
      id: row.id,
      cooperativeId: row.cooperativeId,
      ...(row.authIdentityId ? { authIdentityId: row.authIdentityId } : {}),
      displayName: row.displayName ?? row.walletAddress ?? row.id,
      state: row.state ?? "active",
      role: row.role ?? "member",
      effectiveFrom: row.effectiveFrom ?? "1970-01-01",
      ...(row.departedAt ? { departedAt: row.departedAt } : {}),
      legacyProsumerId: row.id,
    });
  }

  return { members, conflicts };
}
