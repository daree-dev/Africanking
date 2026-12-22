import { supabase } from "@/lib/supabase"
import type { CreditAllocation } from "@/lib/types/database"

/** Postgres "undefined_table" — the credit_allocations migration is not applied yet. */
const UNDEFINED_TABLE = "42P01"

/**
 * Read allocations without breaking existing pages during rollout: if the
 * migration has not been applied, behave as if nothing was allocated.
 */
export async function fetchAllocations(filter: {
  certificateIds?: string[]
  cooperativeId?: string
  memberAddress?: string
}): Promise<CreditAllocation[]> {
  let query = supabase.from("credit_allocations").select("*")
  if (filter.certificateIds) {
    if (filter.certificateIds.length === 0) return []
    query = query.in("certificate_id", filter.certificateIds)
  }
  if (filter.cooperativeId) query = query.eq("cooperative_id", filter.cooperativeId)
  if (filter.memberAddress) query = query.eq("member_stellar_address", filter.memberAddress)

  const { data, error } = await query
  if (error) {
    if (error.code !== UNDEFINED_TABLE) console.error("[credit_allocations] read failed", error.message)
    return []
  }
  return (data ?? []) as CreditAllocation[]
}

export function countByCertificate(allocations: Pick<CreditAllocation, "certificate_id">[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const a of allocations) counts.set(a.certificate_id, (counts.get(a.certificate_id) ?? 0) + 1)
  return counts
}

/**
 * #204: a mint_log row must reference a logical source operation
 * (reading / allocation / credit) and the Stellar transaction that confirms it.
 * These helpers validate those references before a mint record is written and
 * provide reconciliation queries for orphaned or mismatched evidence.
 */

export type MintOperationKind = "reading" | "allocation" | "credit"

export interface MintOperationReference {
  kind: MintOperationKind
  id: string
  cooperativeId?: string
}

export interface MintReferenceValidation {
  valid: boolean
  /** Machine-readable reason when `valid` is false. */
  reason?:
    | "missing_reference"
    | "unknown_operation"
    | "cross_tenant"
    | "table_unavailable"
    | "query_failed"
  message?: string
}

const OPERATION_TABLES: Record<MintOperationKind, string> = {
  reading: "meter_readings",
  allocation: "credit_allocations",
  credit: "credit_certificates",
}

/**
 * Validate that a mint record's logical source operation exists and belongs to
 * the same cooperative (tenant boundary). Returns `table_unavailable` during
 * rollout when the backing table/migration is not applied yet, so callers can
 * decide whether to block or degrade.
 */
export async function validateMintOperationReference(
  ref: MintOperationReference | null | undefined,
): Promise<MintReferenceValidation> {
  if (!ref || !ref.id || !ref.kind) {
    return { valid: false, reason: "missing_reference", message: "Mint record requires a source operation reference." }
  }
  const table = OPERATION_TABLES[ref.kind]
  if (!table) {
    return { valid: false, reason: "unknown_operation", message: `Unsupported operation kind: ${String(ref.kind)}` }
  }

  let query = supabase.from(table).select("id, cooperative_id").eq("id", ref.id).limit(1)
  const { data, error } = await query
  if (error) {
    if (error.code === UNDEFINED_TABLE) {
      return { valid: false, reason: "table_unavailable", message: `${table} is not available yet.` }
    }
    return { valid: false, reason: "query_failed", message: error.message }
  }
  const row = (data ?? [])[0] as { id: string; cooperative_id?: string | null } | undefined
  if (!row) {
    return { valid: false, reason: "unknown_operation", message: `No ${ref.kind} found for id ${ref.id}.` }
  }
  if (ref.cooperativeId && row.cooperative_id && row.cooperative_id !== ref.cooperativeId) {
    return {
      valid: false,
      reason: "cross_tenant",
      message: `Operation ${ref.id} belongs to a different cooperative.`,
    }
  }
  return { valid: true }
}

export interface MintReconciliationRow {
  mintLogId: string
  operationKind: MintOperationKind | null
  operationId: string | null
  transactionHash: string | null
  status: string | null
  issue: "orphaned_operation" | "missing_transaction_hash" | "duplicate_transaction_hash" | "tenant_mismatch"
  detail?: string
}

/**
 * Reconciliation query for mint_log evidence: surfaces rows whose source
 * operation is missing, whose transaction hash is absent or duplicated, or
 * whose cooperative does not match the referenced operation.
 *
 * Scoped by cooperativeId when provided (tenant boundary). Returns an empty
 * list during rollout if the mint_log table is not present yet.
 */
export async function reconcileMintLog(filter: {
  cooperativeId?: string
  limit?: number
} = {}): Promise<MintReconciliationRow[]> {
  let query = supabase
    .from("mint_log")
    .select("id, operation_kind, operation_id, transaction_hash, status, cooperative_id")
    .order("created_at", { ascending: false })
    .limit(filter.limit ?? 500)
  if (filter.cooperativeId) query = query.eq("cooperative_id", filter.cooperativeId)

  const { data, error } = await query
  if (error) {
    if (error.code !== UNDEFINED_TABLE) console.error("[mint_log] reconciliation read failed", error.message)
    return []
  }

  const rows = (data ?? []) as Array<{
    id: string
    operation_kind: MintOperationKind | null
    operation_id: string | null
    transaction_hash: string | null
    status: string | null
    cooperative_id?: string | null
  }>

  const hashCounts = new Map<string, number>()
  for (const r of rows) {
    if (r.transaction_hash) hashCounts.set(r.transaction_hash, (hashCounts.get(r.transaction_hash) ?? 0) + 1)
  }

  const findings: MintReconciliationRow[] = []
  for (const r of rows) {
    const base = {
      mintLogId: r.id,
      operationKind: r.operation_kind,
      operationId: r.operation_id,
      transactionHash: r.transaction_hash,
      status: r.status,
    }
    if (!r.transaction_hash) {
      findings.push({ ...base, issue: "missing_transaction_hash", detail: "Confirmed mint has no transaction hash." })
    } else if ((hashCounts.get(r.transaction_hash) ?? 0) > 1) {
      findings.push({ ...base, issue: "duplicate_transaction_hash", detail: "Transaction hash reused across mint rows." })
    }
    if (!r.operation_kind || !r.operation_id) {
      findings.push({ ...base, issue: "orphaned_operation", detail: "Mint row has no source operation reference." })
      continue
    }
    const validation = await validateMintOperationReference({
      kind: r.operation_kind,
      id: r.operation_id,
      cooperativeId: r.cooperative_id ?? filter.cooperativeId,
    })
    if (!validation.valid) {
      if (validation.reason === "cross_tenant") {
        findings.push({ ...base, issue: "tenant_mismatch", detail: validation.message })
      } else if (validation.reason === "unknown_operation") {
        findings.push({ ...base, issue: "orphaned_operation", detail: validation.message })
      }
    }
  }
  return findings
}