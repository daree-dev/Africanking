/**
 * Issue #5 — Member participation share versioning.
 *
 * Share percentages are stored as effective-dated versions instead of a single
 * mutable value.  Every allocation resolves which share version was active on
 * the allocation date and stores that provenance (share_version_id) alongside
 * the allocation row.
 *
 * Canonical unit: percentage, stored as a decimal in [0, 100] with two decimal
 * places of precision.
 */

/**
 * Issue #205 — Canonical member identity and cooperative membership.
 *
 * Authentication identities (wallets / login credentials) are deliberately
 * kept separate from cooperative membership.  A single auth identity may be
 * linked to several cooperative memberships (e.g. one per cooperative), and a
 * cooperative membership belongs to exactly one canonical member record.
 *
 * Legacy `prosumers` rows are migrated into these records; reads against the
 * legacy shape are only supported for the documented sunset period.
 */

/** Canonical, cooperative-agnostic member record. */
export interface Member {
  id: string
  /** Stable human-readable reference used in exports and support tooling. */
  member_ref: string
  display_name: string
  created_at: string
  updated_at: string
}

/**
 * Authentication identity (wallet address, passkey, ...).  Never carries
 * cooperative or share information.
 */
export interface AuthIdentity {
  id: string
  member_id: string
  /** e.g. "stellar" | "email" | "passkey" */
  provider: string
  /** Normalized identifier, e.g. a lower-cased wallet address. */
  identifier: string
  created_at: string
}

/** Membership of a canonical member in a single cooperative. */
export interface CooperativeMembership {
  id: string
  member_id: string
  cooperative_id: string
  status: "active" | "suspended" | "left"
  joined_at: string
  left_at: string | null
  created_at: string
  updated_at: string
}

export interface MemberShareVersion {
  id: string
  /** Canonical member record id (not a legacy prosumer id). */
  member_id: string
  /** Cooperative membership the share version applies to. */
  membership_id: string
  cooperative_id: string
  share_percentage: number  // 0–100, two decimal precision
  effective_from: string    // ISO date
  effective_until: string | null  // null = currently active
  created_by: string        // stellar address of admin who set this
  created_at: string
}

/**
 * Resolves the canonical member + membership for a share version, rejecting
 * rows that still reference a legacy prosumer identity or that cross
 * cooperative boundaries.
 */
export function resolveMembershipForShare(
  version: MemberShareVersion,
  memberships: CooperativeMembership[]
): CooperativeMembership {
  const membership = memberships.find((m) => m.id === version.membership_id)
  if (!membership) {
    throw new Error(
      `Share version ${version.id} references unknown membership ${version.membership_id}.`
    )
  }
  if (membership.member_id !== version.member_id) {
    throw new Error(
      `Share version ${version.id} member ${version.member_id} does not match ` +
        `membership ${membership.id} member ${membership.member_id}.`
    )
  }
  if (membership.cooperative_id !== version.cooperative_id) {
    throw new Error(
      `Share version ${version.id} crosses cooperative boundary: ` +
        `version cooperative ${version.cooperative_id} != membership cooperative ${membership.cooperative_id}.`
    )
  }
  return membership
}

/**
 * Normalizes a wallet identifier so duplicate legacy rows collapse onto a
 * single auth identity.  Returns null for blank input.
 */
export function normalizeWalletIdentifier(wallet: string | null | undefined): string | null {
  if (!wallet) return null
  const trimmed = wallet.trim().toLowerCase()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Returns the share version that was active on `allocationDate`.
 * Throws when no version covers that date, which prevents silent
 * mis-allocation.
 */
export function resolveShareVersion(
  versions: MemberShareVersion[],
  allocationDate: string
): MemberShareVersion {
  const target = new Date(allocationDate)
  const active = versions
    .filter((v) => {
      const from = new Date(v.effective_from)
      const until = v.effective_until ? new Date(v.effective_until) : null
      return from <= target && (until === null || target <= until)
    })
    .sort((a, b) => new Date(b.effective_from).getTime() - new Date(a.effective_from).getTime())

  if (active.length === 0) {
    throw new Error(
      `No active share version found for member on date ${allocationDate}. ` +
        `Create a share version that covers this period before allocating.`
    )
  }
  return active[0]!
}

/**
 * Validates that the total shares for all active members in a cooperative
 * do not exceed the cooperative's allocation cap (default 100 %).
 * Returns the sum so callers can include it in error messages.
 */
export function validateShareTotal(
  activeMemberShares: {
    share_percentage: number
    member_id: string
    cooperative_id?: string
  }[],
  allocationCap: number = 100,
  cooperativeId?: string
): { valid: boolean; total: number; excess: number } {
  const scoped = cooperativeId
    ? activeMemberShares.filter(
        (m) => m.cooperative_id === undefined || m.cooperative_id === cooperativeId
      )
    : activeMemberShares
  const total = scoped.reduce((sum, m) => sum + m.share_percentage, 0)
  // Round to two decimal places to avoid floating-point drift
  const rounded = Math.round(total * 100) / 100
  const excess = Math.max(0, Math.round((rounded - allocationCap) * 100) / 100)
  return { valid: excess === 0, total: rounded, excess }
}

/**
 * Builds the effective period for a new share version being added for a member.
 * Closes the previous open-ended version the day before the new effective_from.
 */
export function computeEffectiveUntil(
  existingActiveVersion: MemberShareVersion | undefined,
  newEffectiveFrom: string
): { closeDate: string | null } {
  if (!existingActiveVersion) return { closeDate: null }
  if (existingActiveVersion.effective_until !== null) {
    throw new Error(
      `Share version ${existingActiveVersion.id} is already closed ` +
        `(effective_until ${existingActiveVersion.effective_until}).`
    )
  }

  const from = new Date(newEffectiveFrom)
  const dayBefore = new Date(from)
  dayBefore.setDate(dayBefore.getDate() - 1)
  const closeDate = dayBefore.toISOString().split("T")[0]!

  return { closeDate }
}
