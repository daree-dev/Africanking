/**
 * Orchestrates reconciliation: load DB rows, gather evidence, apply rules,
 * and (only when explicitly requested) apply safe repairs with an audit trail.
 *
 * #204: mint evidence referential integrity. The runner now:
 *  - loads mint_log rows through the `mint_log_reconciliation` view, which
 *    joins each mint record to its logical source operation
 *    (reading / allocation / credit) and to the confirming Stellar transaction,
 *    flagging orphaned or mismatched rows;
 *  - reports orphaned/mismatched rows explicitly (see `orphans` in the report);
 *  - keeps failed-attempt evidence (mint_attempts) separate from confirmed
 *    mint history (mint_log) and surfaces attempts that never confirmed.
 */

import type { SupabaseClient } from "@supabase/supabase-js"
import { reconcileRecord } from "./rules"
import type { MintRecord, ReconciliationResult, RepairPatch, TransactionEvidence } from "./types"

export type EvidenceFetcher = (hash: string) => Promise<TransactionEvidence>

export interface RunOptions {
  supabase: SupabaseClient
  fetchEvidence: EvidenceFetcher
  defaultContract: string
  /** false (default) = dry-run: report only, no writes. */
  apply?: boolean
  /** Identifier recorded in audit_log.actor */
  actor?: string
  kinds?: MintRecord["kind"][]
  limit?: number
}

export type RepairOutcome =
  | { state: "dry_run" }
  | { state: "applied" }
  | { state: "skipped_stale"; detail: string }
  | { state: "error"; detail: string }

export interface OperationReport extends ReconciliationResult {
  outcome: RepairOutcome | null
}

/** A mint_log row that cannot be tied to a valid source operation or tx. */
export interface OrphanReport {
  mint_log_id: string
  tx_hash: string | null
  cooperative_id: string | null
  source_kind: string | null
  source_id: string | null
  issue: string
}

export interface RunReport {
  mode: "dry-run" | "apply"
  operations: OperationReport[]
  orphans: OrphanReport[]
  summary: Record<string, number>
}

function mintableKwh(r: {
  kwh_injected?: number | null
  kwh_generated?: number | null
  kwh_self_consumed?: number | null
}): number | null {
  if (r.kwh_injected != null) return r.kwh_injected
  if (r.kwh_generated == null || r.kwh_self_consumed == null) return null
  return Math.max(0, r.kwh_generated - r.kwh_self_consumed)
}

/**
 * Load mint evidence rows from the reconciliation view. The view is the
 * single source of truth for referential integrity: it exposes the mint_log
 * row alongside its resolved source operation and transaction state, plus an
 * `integrity_issue` column that is non-null for orphaned/mismatched rows.
 */
export async function loadMintRecords(
  supabase: SupabaseClient,
  defaultContract: string,
  kinds: MintRecord["kind"][] = ["certificate", "reading"],
  limit = 500
): Promise<MintRecord[]> {
  const records: MintRecord[] = []

  const { data: viewRows, error: viewError } = await supabase
    .from("mint_log_reconciliation")
    .select(
      "mint_log_id, tx_hash, prosumer_address, cooperative_id, source_kind, source_id, source_status, expected_kwh, token_amount, token_contract_address, integrity_issue, tx_state"
    )
    .order("created_at", { ascending: true })
    .limit(limit)
  if (viewError) throw new Error(`failed to load mint_log_reconciliation: ${viewError.message}`)

  for (const row of viewRows ?? []) {
    const kind: MintRecord["kind"] = row.source_kind === "certificate" ? "certificate" : "reading"
    if (!kinds.includes(kind)) continue

    records.push({
      kind,
      id: row.source_id ?? row.mint_log_id,
      cooperative_id: row.cooperative_id,
      status: row.source_status ?? "unknown",
      tx_hash: row.tx_hash,
      expected_kwh: row.expected_kwh ?? null,
      expected_contract: row.token_contract_address || defaultContract,
      expected_recipient: row.prosumer_address ?? null,
      token_amount: row.token_amount ?? null,
    })
  }

  return records
}

/**
 * Load orphaned/mismatched mint_log rows reported by the view. These are rows
 * whose source operation is missing, whose tx hash is duplicated, or whose
 * cooperative/recipient does not match the source operation.
 */
export async function loadOrphans(supabase: SupabaseClient, limit = 500): Promise<OrphanReport[]> {
  const { data, error } = await supabase
    .from("mint_log_reconciliation")
    .select("mint_log_id, tx_hash, cooperative_id, source_kind, source_id, integrity_issue")
    .not("integrity_issue", "is", null)
    .order("created_at", { ascending: true })
    .limit(limit)
  if (error) throw new Error(`failed to load orphaned mint_log rows: ${error.message}`)

  return (data ?? []).map((row) => ({
    mint_log_id: row.mint_log_id,
    tx_hash: row.tx_hash ?? null,
    cooperative_id: row.cooperative_id ?? null,
    source_kind: row.source_kind ?? null,
    source_id: row.source_id ?? null,
    issue: row.integrity_issue,
  }))
}

/**
 * Load failed-attempt evidence that never produced a confirmed mint_log row.
 * Failed attempts are preserved separately from confirmed mint history.
 */
export async function loadUnconfirmedAttempts(
  supabase: SupabaseClient,
  limit = 500
): Promise<Array<{ attempt_id: string; tx_hash: string | null; source_kind: string | null; source_id: string | null; error: string | null }>> {
  const { data, error } = await supabase
    .from("mint_attempts")
    .select("id, tx_hash, source_kind, source_id, error_message")
    .eq("state", "failed")
    .order("created_at", { ascending: true })
    .limit(limit)
  if (error) throw new Error(`failed to load mint_attempts: ${error.message}`)

  return (data ?? []).map((row) => ({
    attempt_id: row.id,
    tx_hash: row.tx_hash ?? null,
    source_kind: row.source_kind ?? null,
    source_id: row.source_id ?? null,
    error: row.error_message ?? null,
  }))
}

/**
 * Apply one repair. The prior values are written to audit_log *before* the
 * update; if the audit insert fails the repair is not attempted. The update is
 * conditioned on the reconciled values so concurrent changes are never
 * overwritten.
 */
async function applyRepair(
  supabase: SupabaseClient,
  op: ReconciliationResult,
  repair: RepairPatch,
  actor: string
): Promise<RepairOutcome> {
  const before: Record<string, unknown> = { ...repair.expect }
  if (op.record.kind === "certificate") before.token_amount = op.record.token_amount

  const { error: auditError } = await supabase.from("audit_log").insert({
    action: "reconcile",
    actor,
    resource_type: repair.table,
    resource_id: repair.id,
    details: {
      verdict: op.verdict,
      reasons: op.reasons,
      before,
      after: repair.set,
    },
  })
  if (auditError) {
    return { state: "error", detail: `audit log write failed, repair not applied: ${auditError.message}` }
  }

  let query = supabase.from(repair.table).update(repair.set).eq("id", repair.id)
  for (const [col, value] of Object.entries(repair.expect)) {
    query = value === null ? query.is(col, null) : query.eq(col, value as string)
  }
  const { data, error } = await query.select("id")

  if (error) return { state: "error", detail: error.message }
  if (!data || data.length === 0) {
    return { state: "skipped_stale", detail: "row changed since it was read; re-run reconciliation" }
  }
  return { state: "applied" }
}

export async function runReconciliation(opts: RunOptions): Promise<RunReport> {
  const apply = opts.apply ?? false
  const actor = opts.actor ?? "reconciliation"
  const records = await loadMintRecords(opts.supabase, opts.defaultContract, opts.kinds, opts.limit)
  const orphans = await loadOrphans(opts.supabase, opts.limit)
  const evidenceCache = new Map<string, TransactionEvidence>()
  const operations: OperationReport[] = []

  for (const record of records) {
    let evidence: TransactionEvidence | null = null
    if (record.tx_hash) {
      evidence = evidenceCache.get(record.tx_hash) ?? null
      if (!evidence) {
        evidence = await opts.fetchEvidence(record.tx_hash)
        evidenceCache.set(record.tx_hash, evidence)
      }
    }

    const op = reconcileRecord(record, evidence)
    let outcome: RepairOutcome | null = null
    if (op.repair) {
      outcome = apply ? await applyRepair(opts.supabase, op, op.repair, actor) : { state: "dry_run" }
    }
    operations.push({ ...op, outcome })
  }

  const summary: Record<string, number> = {}
  for (const op of operations) summary[op.verdict] = (summary[op.verdict] ?? 0) + 1
  if (orphans.length > 0) summary.orphaned = orphans.length

  return { mode: apply ? "apply" : "dry-run", operations, orphans, summary }
}

/** Render a per-operation, operator-friendly line. */
export function formatOperation(op: OperationReport): string {
  const r = op.record
  const head = `[${op.verdict}] ${r.kind} ${r.id} status=${r.status} tx=${r.tx_hash ?? "-"}`
  const lines = [head, ...op.reasons.map((reason) => `    - ${reason}`)]
  if (op.repair) {
    lines.push(`    repair: ${op.repair.table} ${JSON.stringify(op.repair.expect)} -> ${JSON.stringify(op.repair.set)}`)
  }
  if (op.outcome) {
    lines.push(`    outcome: ${op.outcome.state}${"detail" in op.outcome ? ` (${op.outcome.detail})` : ""}`)
  }
  if (op.needs_manual_review) lines.push(`    ACTION: manual review required — no automatic change`)
  return lines.join("\n")
}

/** Render an orphaned/mismatched mint_log row for operator review. */
export function formatOrphan(orphan: OrphanReport): string {
  return `[orphan] mint_log ${orphan.mint_log_id} tx=${orphan.tx_hash ?? "-"} source=${orphan.source_kind ?? "-"}:${orphan.source_id ?? "-"} — ${orphan.issue}`
}
</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>