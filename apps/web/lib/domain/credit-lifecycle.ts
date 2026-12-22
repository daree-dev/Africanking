/**
 * Issue #8 — Internal credit lifecycle.
 *
 * Replaces the external-buyer (retirement/ESG) flow with an internal
 * cooperative credit lifecycle.  The old "certificates" and "retirements"
 * tables are retained for historical audit; new workflows operate on
 * "credits" with the states below.
 *
 * Credit state machine
 * ────────────────────
 *
 *   measured → validated → allocated → settled
 *                       ↘ cancelled
 *
 *   measured  : a generation event has been recorded from a verified reading
 *   validated : a cooperative admin has confirmed the measurement is correct
 *               and covers a coherent generation period
 *   allocated : the validated credit has been distributed to member accounts
 *               according to their share versions active at that time
 *   settled   : the allocation has been used for billing or token minting
 *   cancelled : the credit was invalidated (e.g. reading later corrected)
 *
 * Historic "pending", "available", "sold", and "retired" certificate rows
 * are preserved as-is; new certificate inserts are blocked in favour of
 * the credit workflow.
 *
 * Migration mapping
 * ─────────────────
 * pending   → measured   (reading recorded, not yet validated)
 * available → validated  (minted but not yet allocated)
 * sold      → allocated  (tokens distributed; treat "sold" as internal allocation)
 * retired   → settled    (closed for billing/external use — keep for audit only)
 */

export type CreditState =
  | "measured"
  | "validated"
  | "allocated"
  | "settled"
  | "cancelled"

/** Legacy states from the certificates table — retained for audit queries */
export type LegacyCertificateState = "pending" | "available" | "sold" | "retired"

/**
 * Maps a legacy certificate status to the equivalent internal credit state.
 * Used during read-time translation so old rows appear in the new lifecycle view.
 */
export function mapLegacyStatusToCreditState(
  legacyStatus: LegacyCertificateState
): CreditState {
  const mapping: Record<LegacyCertificateState, CreditState> = {
    pending:   "measured",
    available: "validated",
    sold:      "allocated",
    retired:   "settled",
  }
  return mapping[legacyStatus]
}

/**
 * Permitted state transitions for the internal credit lifecycle.
 * Any transition not listed here is a bug and should throw.
 */
const ALLOWED_TRANSITIONS: Record<CreditState, CreditState[]> = {
  measured:  ["validated", "cancelled"],
  validated: ["allocated", "cancelled"],
  allocated: ["settled", "cancelled"],
  settled:   [],
  cancelled: [],
}

export function assertValidCreditTransition(
  current: CreditState,
  next: CreditState
): void {
  const allowed = ALLOWED_TRANSITIONS[current]
  if (!allowed.includes(next)) {
    throw new CreditLifecycleError(
      `Invalid credit state transition: "${current}" → "${next}". ` +
        `Allowed from "${current}": [${allowed.join(", ") || "none"}].`
    )
  }
}

export interface CreditAllocation {
  credit_id: string
  member_id: string
  cooperative_id: string
  share_version_id: string  // provenance: which share version governed this allocation
  share_percentage: number
  allocated_kwh: number
  allocation_date: string
  state: CreditState
}

/**
 * Distributes `total_kwh` across members according to their share versions.
 * Each allocation row carries the `share_version_id` for full provenance.
 *
 * Rounding: the last member absorbs any remainder from floating-point
 * truncation so that the sum of allocated kWh always equals total_kwh
 * within one Wh (0.001 kWh).
 */
export function computeAllocations(params: {
  credit_id: string
  cooperative_id: string
  total_kwh: number
  allocation_date: string
  memberShares: Array<{
    member_id: string
    share_percentage: number
    share_version_id: string
  }>
}): CreditAllocation[] {
  const { credit_id, cooperative_id, total_kwh, allocation_date, memberShares } = params

  if (memberShares.length === 0) {
    throw new CreditLifecycleError(
      "Cannot allocate: no member shares provided for this cooperative."
    )
  }

  const PRECISION = 3
  const factor = 10 ** PRECISION

  let remaining = Math.round(total_kwh * factor)
  const allocations: CreditAllocation[] = []

  memberShares.forEach((ms, idx) => {
    const isLast = idx === memberShares.length - 1
    const rawKwh = isLast
      ? remaining / factor
      : Math.floor((ms.share_percentage / 100) * total_kwh * factor) / factor

    if (!isLast) {
      remaining -= Math.round(rawKwh * factor)
    }

    allocations.push({
      credit_id,
      member_id: ms.member_id,
      cooperative_id,
      share_version_id: ms.share_version_id,
      share_percentage: ms.share_percentage,
      allocated_kwh: rawKwh,
      allocation_date,
      state: "allocated",
    })
  })

  return allocations
}

/**
 * Issue #204 — Referential integrity for mint operations and transaction evidence.
 *
 * A mint log must always identify the logical source operation (the reading,
 * allocation, or credit operation that produced the mintable credit) and the
 * Stellar transaction that confirms it.  Failed mint attempts are recorded as
 * separate evidence rows and never share the confirmed-mint transaction hash
 * namespace.
 */

/** The kind of logical source operation a mint record must reference. */
export type MintSourceOperationType = "reading" | "allocation" | "credit"

export interface MintSourceOperationRef {
  type: MintSourceOperationType
  /** Primary key of the referenced reading / allocation / credit row. */
  id: string
  /** Tenant (cooperative) that owns the referenced operation. */
  cooperative_id: string
}

export interface MintLogRecord {
  id: string
  cooperative_id: string
  source_operation: MintSourceOperationRef
  /** Stellar transaction hash that confirmed the mint. */
  transaction_hash: string
  /** Confirmed mint history only; failed attempts live in MintAttemptEvidence. */
  status: "confirmed"
  minted_at: string
}

export interface MintAttemptEvidence {
  id: string
  cooperative_id: string
  source_operation: MintSourceOperationRef
  /** Hash of the attempted (unconfirmed) transaction, if one was submitted. */
  attempted_transaction_hash: string | null
  failure_reason: string
  attempted_at: string
}

const SOURCE_OPERATION_TYPES: readonly MintSourceOperationType[] = [
  "reading",
  "allocation",
  "credit",
]

/**
 * Validates that a mint record references a well-formed source operation.
 * Throws when the reference is missing, malformed, or crosses tenant
 * boundaries (the referenced operation must belong to the same cooperative).
 */
export function assertValidMintSourceOperation(
  ref: MintSourceOperationRef | null | undefined,
  cooperativeId: string
): void {
  if (!ref) {
    throw new CreditLifecycleError(
      "Mint record must reference a reading, allocation, or credit operation."
    )
  }
  if (!SOURCE_OPERATION_TYPES.includes(ref.type)) {
    throw new CreditLifecycleError(
      `Invalid mint source operation type: "${String(ref.type)}". ` +
        `Expected one of: [${SOURCE_OPERATION_TYPES.join(", ")}].`
    )
  }
  if (typeof ref.id !== "string" || ref.id.trim().length === 0) {
    throw new CreditLifecycleError(
      "Mint source operation reference must include a non-empty operation id."
    )
  }
  if (ref.cooperative_id !== cooperativeId) {
    throw new CreditLifecycleError(
      `Cross-tenant mint source reference: operation belongs to cooperative ` +
        `"${ref.cooperative_id}" but mint record belongs to "${cooperativeId}".`
    )
  }
}

/**
 * Validates that a confirmed mint transaction hash is present and unique
 * across the confirmed mint history.  Failed-attempt evidence is tracked
 * separately and must not be passed here.
 */
export function assertUniqueConfirmedTransactionHash(
  transactionHash: string | null | undefined,
  existingConfirmedHashes: Iterable<string>
): void {
  if (typeof transactionHash !== "string" || transactionHash.trim().length === 0) {
    throw new CreditLifecycleError(
      "Confirmed mint record must include a non-empty transaction hash."
    )
  }
  for (const existing of existingConfirmedHashes) {
    if (existing === transactionHash) {
      throw new CreditLifecycleError(
        `Duplicate confirmed mint transaction hash: "${transactionHash}".`
      )
    }
  }
}

/**
 * Validates a full mint log record before persistence: source operation
 * integrity, tenant boundary, and confirmed transaction hash uniqueness.
 */
export function assertValidMintLogRecord(
  record: MintLogRecord,
  existingConfirmedHashes: Iterable<string>
): void {
  assertValidMintSourceOperation(record.source_operation, record.cooperative_id)
  assertUniqueConfirmedTransactionHash(record.transaction_hash, existingConfirmedHashes)
}

/**
 * Reconciliation query: returns mint log rows that are orphaned (missing or
 * invalid source operation reference) or mismatched (source operation belongs
 * to a different cooperative, or confirmed transaction hash is duplicated).
 *
 * `sourceOperations` maps operation id → owning cooperative id for the
 * reading/allocation/credit rows that currently exist.
 */
export function reconcileMintLogs(params: {
  mintLogs: MintLogRecord[]
  sourceOperations: Map<string, string>
}): {
  orphaned: MintLogRecord[]
  mismatched: MintLogRecord[]
  duplicateTransactionHashes: MintLogRecord[]
} {
  const { mintLogs, sourceOperations } = params
  const orphaned: MintLogRecord[] = []
  const mismatched: MintLogRecord[] = []
  const duplicateTransactionHashes: MintLogRecord[] = []

  const hashCounts = new Map<string, number>()
  for (const log of mintLogs) {
    hashCounts.set(log.transaction_hash, (hashCounts.get(log.transaction_hash) ?? 0) + 1)
  }

  for (const log of mintLogs) {
    const ref = log.source_operation
    const owner = ref ? sourceOperations.get(ref.id) : undefined

    if (!ref || !SOURCE_OPERATION_TYPES.includes(ref.type) || !owner) {
      orphaned.push(log)
    } else if (owner !== log.cooperative_id || ref.cooperative_id !== log.cooperative_id) {
      mismatched.push(log)
    }

    if ((hashCounts.get(log.transaction_hash) ?? 0) > 1) {
      duplicateTransactionHashes.push(log)
    }
  }

  return { orphaned, mismatched, duplicateTransactionHashes }
}

export class CreditLifecycleError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CreditLifecycleError"
  }
}
