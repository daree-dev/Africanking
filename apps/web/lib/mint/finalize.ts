import { supabase } from "@/lib/supabase"

/**
 * Database side-effects of a mint that the chain has *confirmed*.
 * Only call these with a hash for which getTransaction returned SUCCESS.
 *
 * #204: every mint_log row must reference a logical source operation
 * (certificate, reading, allocation or credit) and carry a unique tx hash.
 * Failed attempts are recorded in `mint_attempts` (separate evidence path)
 * and never written to `mint_log`.
 */

export type MintSourceType = "certificate" | "reading" | "allocation" | "credit"

export type MintSourceRef = {
  sourceType: MintSourceType
  sourceId: string
}

function assertValidTxHash(txHash: string) {
  if (!txHash || !/^[0-9a-f]{64}$/i.test(txHash)) {
    throw new Error(`Invalid Stellar transaction hash: ${txHash}`)
  }
}

function assertValidSourceRef(ref: MintSourceRef) {
  if (!ref.sourceId) {
    throw new Error(`Mint operation requires a ${ref.sourceType} reference`)
  }
}

function sourceColumns(ref: MintSourceRef) {
  switch (ref.sourceType) {
    case "certificate":
      return { certificate_id: ref.sourceId }
    case "reading":
      return { reading_id: ref.sourceId }
    case "allocation":
      return { allocation_id: ref.sourceId }
    case "credit":
      return { credit_id: ref.sourceId }
  }
}

async function assertTxHashUnused(txHash: string) {
  const { data, error } = await supabase
    .from("mint_log")
    .select("id")
    .eq("tx_hash", txHash)
    .limit(1)
  if (error) throw new Error(`Failed to verify tx hash uniqueness: ${error.message}`)
  if (data && data.length > 0) {
    throw new Error(`Transaction hash already recorded in mint_log: ${txHash}`)
  }
}

/**
 * Record a failed mint attempt in the separate evidence table so that
 * confirmed mint history (`mint_log`) stays clean.
 */
export async function recordFailedMintAttempt(params: {
  sourceType: MintSourceType
  sourceId: string
  cooperativeId: string | null
  prosumerAddress: string
  amountHdrop: number
  txHash: string | null
  errorMessage: string
}) {
  assertValidSourceRef({ sourceType: params.sourceType, sourceId: params.sourceId })
  await supabase.from("mint_attempts").insert({
    ...sourceColumns({ sourceType: params.sourceType, sourceId: params.sourceId }),
    cooperative_id: params.cooperativeId,
    prosumer_address: params.prosumerAddress,
    amount_hdrop: params.amountHdrop,
    tx_hash: params.txHash,
    status: "failed",
    error_message: params.errorMessage,
  })
}

export async function finalizeCertificateMint(params: {
  certificateId: string
  cooperativeId: string
  totalKwh: number
  mintTo: string
  txHash: string
}) {
  assertValidTxHash(params.txHash)
  assertValidSourceRef({ sourceType: "certificate", sourceId: params.certificateId })
  await assertTxHashUnused(params.txHash)

  const { error: certError } = await supabase
    .from("certificates")
    .update({ status: "available", mint_tx_hash: params.txHash, token_amount: params.totalKwh })
    .eq("id", params.certificateId)
    .eq("cooperative_id", params.cooperativeId)
  if (certError) throw new Error(`Failed to update certificate: ${certError.message}`)

  const { error: logError } = await supabase.from("mint_log").insert({
    certificate_id: params.certificateId,
    cooperative_id: params.cooperativeId,
    prosumer_address: params.mintTo,
    amount_hdrop: params.totalKwh,
    tx_hash: params.txHash,
  })
  if (logError) throw new Error(`Failed to insert mint_log: ${logError.message}`)

  await supabase.from("events").insert({
    type: "mint",
    amount: params.totalKwh,
    tx_hash: params.txHash,
    cooperative_id: params.cooperativeId,
    stellar_address: params.mintTo,
  })
}

export async function finalizeReadingMint(params: {
  readingId: string
  cooperativeId: string | null
  prosumerAddress: string
  kwhAmount: number
  txHash: string
}) {
  assertValidTxHash(params.txHash)
  assertValidSourceRef({ sourceType: "reading", sourceId: params.readingId })
  await assertTxHashUnused(params.txHash)

  let readingQuery = supabase
    .from("readings")
    .update({ status: "minted", tx_hash: params.txHash })
    .eq("id", params.readingId)
  if (params.cooperativeId) {
    readingQuery = readingQuery.eq("cooperative_id", params.cooperativeId)
  }
  const { error: readingError } = await readingQuery
  if (readingError) throw new Error(`Failed to update reading: ${readingError.message}`)

  const { error: logError } = await supabase.from("mint_log").insert({
    reading_id: params.readingId,
    cooperative_id: params.cooperativeId,
    prosumer_address: params.prosumerAddress,
    amount_hdrop: params.kwhAmount,
    tx_hash: params.txHash,
  })
  if (logError) throw new Error(`Failed to insert mint_log: ${logError.message}`)

  await supabase.from("events").insert({
    type: "mint",
    amount: params.kwhAmount,
    tx_hash: params.txHash,
    cooperative_id: params.cooperativeId,
    stellar_address: params.prosumerAddress,
  })
}

/**
 * Reconciliation query: returns mint_log rows that are orphaned (no valid
 * source operation) or mismatched (source row missing / tx hash differs).
 */
export async function reconcileMintLog(cooperativeId?: string) {
  let query = supabase
    .from("mint_log")
    .select(
      "id, certificate_id, reading_id, allocation_id, credit_id, tx_hash, cooperative_id, prosumer_address, amount_hdrop",
    )
  if (cooperativeId) query = query.eq("cooperative_id", cooperativeId)
  const { data: logs, error } = await query
  if (error) throw new Error(`Failed to load mint_log: ${error.message}`)

  const issues: Array<{ id: string; reason: string }> = []
  for (const row of logs ?? []) {
    const refs = [row.certificate_id, row.reading_id, row.allocation_id, row.credit_id].filter(Boolean)
    if (refs.length !== 1) {
      issues.push({ id: row.id, reason: "orphaned: expected exactly one source reference" })
      continue
    }
    if (row.certificate_id) {
      const { data: cert } = await supabase
        .from("certificates")
        .select("id, mint_tx_hash")
        .eq("id", row.certificate_id)
        .maybeSingle()
      if (!cert) issues.push({ id: row.id, reason: "mismatched: certificate not found" })
      else if (cert.mint_tx_hash !== row.tx_hash)
        issues.push({ id: row.id, reason: "mismatched: certificate tx hash differs" })
    } else if (row.reading_id) {
      const { data: reading } = await supabase
        .from("readings")
        .select("id, tx_hash")
        .eq("id", row.reading_id)
        .maybeSingle()
      if (!reading) issues.push({ id: row.id, reason: "mismatched: reading not found" })
      else if (reading.tx_hash !== row.tx_hash)
        issues.push({ id: row.id, reason: "mismatched: reading tx hash differs" })
    }
  }
  return issues
}

/** Mintable energy for a legacy reading: injected kWh, else generated − self-consumed. */
export function getMintableKwh(reading: {
  kwh_injected?: number | null
  kwh_generated?: number | null
  kwh_self_consumed?: number | null
}) {
  if (reading.kwh_injected != null) return reading.kwh_injected
  if (reading.kwh_generated == null) {
    throw new Error("Reading is missing both kwh_injected and kwh_generated")
  }
  if (reading.kwh_self_consumed == null) {
    throw new Error("Reading requires kwh_self_consumed when kwh_injected is unavailable")
  }
  return Math.max(0, reading.kwh_generated - reading.kwh_self_consumed)
}
