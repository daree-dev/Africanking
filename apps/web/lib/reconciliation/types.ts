/**
 * Types for Stellar mint/allocation reconciliation.
 *
 * Reconciliation compares what the database claims about a mint (certificate
 * or legacy reading) against finalized transaction evidence from the
 * configured Stellar network. Generation credits are assigned to cooperative
 * members; this tooling only verifies that on-chain issuance matches the
 * cooperative's records — it makes no certification claim.
 */

export type MintRecordKind = "certificate" | "reading"

/**
 * The logical source operation a mint record must reference. A mint log row
 * is never allowed to be orphaned: it must point at exactly one of these
 * domain operations (enforced by the mint_log schema constraints).
 */
export type SourceOperationKind = "reading" | "allocation" | "credit"

/** A validated reference to the logical source operation of a mint. */
export interface SourceOperationRef {
  kind: SourceOperationKind
  id: string
  /** Cooperative that owns the source operation (tenant boundary). */
  cooperative_id: string
}

/** A database row that tracks a mint, normalised for reconciliation. */
export interface MintRecord {
  kind: MintRecordKind
  id: string
  cooperative_id: string | null
  /** Raw DB status (certificate: pending|available|sold|retired, reading: pending|minted|failed) */
  status: string
  /** Hash stored on the row (certificates.mint_tx_hash / readings.tx_hash) */
  tx_hash: string | null
  /** kWh the row expects to have been minted */
  expected_kwh: number | null
  /** Token contract the mint must have been executed against */
  expected_contract: string
  /** Recipient recorded at mint time, if known (mint_log / prosumer address) */
  expected_recipient: string | null
  /** token_amount for certificates, null for readings */
  token_amount: number | null
  /** Logical source operation referenced by the mint log, when present. */
  source_operation: SourceOperationRef | null
}

/** A decoded `mint` contract event. */
export interface MintEvent {
  contract_id: string
  to: string
  /** Amount in stroops (7 decimals) as a decimal string so fixtures stay JSON-safe. */
  amount: string
}

export type EvidenceStatus = "SUCCESS" | "FAILED" | "NOT_FOUND"

/**
 * How a transaction hash is classified in the mint evidence store.
 * Confirmed history and failed-attempt evidence are kept in separate tables
 * so a failed attempt never overwrites or hides a confirmed mint.
 */
export type MintEvidenceKind = "confirmed" | "failed_attempt"

/** A persisted mint evidence row (confirmed history or failed attempt). */
export interface MintEvidenceRow {
  kind: MintEvidenceKind
  tx_hash: string
  cooperative_id: string
  /** Source operation the evidence belongs to, if recorded. */
  source_operation: SourceOperationRef | null
  ledger: number | null
  /** Failure reason for failed attempts; null for confirmed mints. */
  failure_reason: string | null
  created_at: string
}

/**
 * Finalized evidence for one transaction hash. Stellar has deterministic
 * finality: SUCCESS/FAILED returned by RPC are already in a closed ledger.
 * NOT_FOUND is ambiguous — the transaction may never have landed, or may be
 * older than the RPC retention window (see `oldest_ledger`).
 */
export interface TransactionEvidence {
  hash: string
  status: EvidenceStatus
  ledger: number | null
  latest_ledger: number
  oldest_ledger: number | null
  mint_events: MintEvent[]
}

export type Verdict =
  /** DB and chain agree */
  | "consistent"
  /** DB says completed but chain says the tx failed */
  | "completed_but_failed"
  /** DB still pending although the tx is finalized as SUCCESS */
  | "pending_but_confirmed"
  /** DB pending with a hash whose tx finalized as FAILED (blocks retries) */
  | "pending_but_failed"
  /** No finalized evidence available for the stored hash */
  | "missing_evidence"
  /** Pending row with no hash — nothing to reconcile yet */
  | "not_submitted"
  /** Row claims completion without any hash */
  | "completed_without_hash"
  /** Evidence exists but disagrees with the row (amount, recipient, contract) */
  | "conflicting_evidence"
  /** Mint log row has no valid source-operation reference (orphaned evidence) */
  | "orphaned_mint_log"
  /** Source-operation reference points at a row in another tenant or that does not exist */
  | "invalid_source_operation"
  /** Transaction hash is recorded more than once (uniqueness violation) */
  | "duplicate_tx_hash"
  /** A failed attempt exists for a hash that is also recorded as confirmed */
  | "failed_attempt_conflict"

/** A single field change proposed by reconciliation. */
export interface RepairPatch {
  table: "certificates" | "readings"
  id: string
  /** Values the update is conditioned on (optimistic concurrency). */
  expect: Record<string, unknown>
  /** Values to write. */
  set: Record<string, unknown>
}

export interface ReconciliationResult {
  record: MintRecord
  verdict: Verdict
  /** Human-readable reasons, one per check that failed or passed notably. */
  reasons: string[]
  /** Present only when the correction is a safe derived-state change. */
  repair: RepairPatch | null
  /** True when an operator must look at this row; no automatic change is made. */
  needs_manual_review: boolean
}

/** A row returned by the orphan/mismatch reconciliation query. */
export interface ReconciliationMismatchRow {
  /** Table the offending row lives in. */
  table: "mint_log" | "mint_evidence" | "certificates" | "readings"
  id: string
  cooperative_id: string | null
  tx_hash: string | null
  /** Machine-readable mismatch category. */
  mismatch: Exclude<
    Verdict,
    | "consistent"
    | "pending_but_confirmed"
    | "not_submitted"
  >
  /** Human-readable explanation of the mismatch. */
  detail: string
}

/** Aggregate output of the reconciliation query. */
export interface ReconciliationReport {
  generated_at: string
  /** Cooperative scope the report was run for (null = all tenants, admin only). */
  cooperative_id: string | null
  mismatches: ReconciliationMismatchRow[]
  counts_by_mismatch: Partial<Record<ReconciliationMismatchRow["mismatch"], number>>
}
