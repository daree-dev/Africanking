import { createHash } from "crypto"

export const EVIDENCE_VERSION = 1

export type EvidenceFields = {
  cooperative_id: string
  period_start: string
  period_end: string
  operation_id: string
  evidence_hash: string
  evidence_version: number
  evidence_ref: string
}

export type SourceOperationKind = "reading" | "allocation" | "credit"

export type MintEvidenceSource = {
  kind: SourceOperationKind
  id: string
}

export type ConfirmedMintEvidence = EvidenceFields & {
  status: "confirmed"
  source_operation: MintEvidenceSource
  transaction_hash: string
}

export type FailedMintAttemptEvidence = {
  status: "failed"
  cooperative_id: string
  source_operation: MintEvidenceSource
  transaction_hash: string | null
  failure_reason: string
  attempted_at: string
}

const SOURCE_OPERATION_KINDS: readonly SourceOperationKind[] = ["reading", "allocation", "credit"]
const STELLAR_TX_HASH_PATTERN = /^[0-9a-f]{64}$/i

export function validateSourceOperation(source: MintEvidenceSource): MintEvidenceSource {
  if (!source || typeof source !== "object") {
    throw new Error("Mint evidence requires a source operation reference")
  }
  if (!SOURCE_OPERATION_KINDS.includes(source.kind)) {
    throw new Error(
      `Mint evidence source_operation.kind must be one of: ${SOURCE_OPERATION_KINDS.join(", ")}`,
    )
  }
  if (typeof source.id !== "string" || source.id.trim().length === 0) {
    throw new Error("Mint evidence source_operation.id must be a non-empty string")
  }
  return { kind: source.kind, id: source.id.trim() }
}

export function validateTransactionHash(hash: string): string {
  if (typeof hash !== "string" || !STELLAR_TX_HASH_PATTERN.test(hash)) {
    throw new Error("Mint evidence transaction_hash must be a 64-character hex Stellar transaction hash")
  }
  return hash.toLowerCase()
}

export function createConfirmedMintEvidence(input: {
  cooperativeId: string
  periodStart: string
  periodEnd: string
  operationId: string
  amountKwh: number
  sourceOperation: MintEvidenceSource
  transactionHash: string
}): ConfirmedMintEvidence {
  const sourceOperation = validateSourceOperation(input.sourceOperation)
  const transactionHash = validateTransactionHash(input.transactionHash)
  const base = createEvidenceReference({
    cooperativeId: input.cooperativeId,
    periodStart: input.periodStart,
    periodEnd: input.periodEnd,
    operationId: input.operationId,
    amountKwh: input.amountKwh,
  })
  return {
    ...base,
    status: "confirmed",
    source_operation: sourceOperation,
    transaction_hash: transactionHash,
  }
}

export function createFailedMintAttemptEvidence(input: {
  cooperativeId: string
  sourceOperation: MintEvidenceSource
  transactionHash?: string | null
  failureReason: string
  attemptedAt?: string
}): FailedMintAttemptEvidence {
  const sourceOperation = validateSourceOperation(input.sourceOperation)
  const transactionHash =
    input.transactionHash === undefined || input.transactionHash === null
      ? null
      : validateTransactionHash(input.transactionHash)
  if (typeof input.failureReason !== "string" || input.failureReason.trim().length === 0) {
    throw new Error("Failed mint attempt evidence requires a failure_reason")
  }
  const attemptedAt = input.attemptedAt ?? new Date().toISOString()
  if (Number.isNaN(Date.parse(attemptedAt))) {
    throw new Error("Failed mint attempt evidence attempted_at must be an ISO timestamp")
  }
  return {
    status: "failed",
    cooperative_id: input.cooperativeId,
    source_operation: sourceOperation,
    transaction_hash: transactionHash,
    failure_reason: input.failureReason.trim(),
    attempted_at: attemptedAt,
  }
}

export function createEvidenceReference(input: {
  cooperativeId: string
  periodStart: string
  periodEnd: string
  operationId: string
  amountKwh: number
}): EvidenceFields {
  const periodStart = validateIsoDate(input.periodStart, "period_start")
  const periodEnd = validateIsoDate(input.periodEnd, "period_end")
  if (periodStart > periodEnd) {
    throw new Error("Evidence period_start must be before or equal to period_end")
  }

  // Deliberately hashes only the reviewed, non-personal operation summary.
  // Raw meter samples, member names, emails, addresses, and payloads are never included.
  const manifest = JSON.stringify({
    cooperative_id: input.cooperativeId,
    period_start: periodStart,
    period_end: periodEnd,
    operation_id: input.operationId,
    amount_kwh: input.amountKwh,
    evidence_version: EVIDENCE_VERSION,
  })
  const evidenceHash = createHash("sha256").update(manifest).digest("hex")
  const evidenceRef =
    `beenergy://evidence/v1/${encodeURIComponent(input.cooperativeId)}/` +
    `${periodStart}/${periodEnd}/${encodeURIComponent(input.operationId)}#sha256=${evidenceHash}`

  return {
    cooperative_id: input.cooperativeId,
    period_start: periodStart,
    period_end: periodEnd,
    operation_id: input.operationId,
    evidence_hash: evidenceHash,
    evidence_version: EVIDENCE_VERSION,
    evidence_ref: evidenceRef,
  }
}

function validateIsoDate(value: string, field: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`Evidence ${field} must use YYYY-MM-DD`)
  }
  return value
}
