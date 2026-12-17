import { NextRequest, NextResponse } from "next/server"
import * as StellarSdk from "@stellar/stellar-sdk"
import { supabase } from "@/lib/supabase"
import { CONTRACTS } from "@/lib/contracts-config"
import { requireAuth, isSession } from "@/lib/auth/middleware"
import { validateBody } from "@/lib/validation/validate"
import { mintSchema } from "@/lib/validation/schemas"
import { safeCatchError } from "@/lib/errors/safe-error"
import { createEvidenceReference, type EvidenceFields } from "@/lib/evidence"

async function withRetry<T>(fn: () => Promise<T>, label: string): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    console.warn(`[MINT] ${label} failed, retrying in 2s...`, err instanceof Error ? err.message : err)
    await new Promise((r) => setTimeout(r, 2000))
    return fn()
  }
}

async function markFailed(readingId: string, reason: string) {
  await supabase
    .from("readings")
    .update({ status: "failed" })
    .eq("id", readingId)
  return NextResponse.json({ error: reason }, { status: 500 })
}

type MintOperationType = "reading" | "allocation" | "credit"

interface MintOperationRef {
  operationType: MintOperationType
  operationId: string
  cooperativeId: string
}

/**
 * Issue #204 — every mint_log row must reference a valid logical source
 * operation (reading, allocation or credit) that belongs to the same
 * cooperative (tenant boundary). Returns null when the reference is invalid.
 */
async function resolveMintOperation(
  operationType: MintOperationType,
  operationId: string,
  cooperativeId: string
): Promise<MintOperationRef | null> {
  const table =
    operationType === "reading"
      ? "readings"
      : operationType === "allocation"
        ? "allocations"
        : "credits"

  const { data, error } = await supabase
    .from(table)
    .select("id, cooperative_id")
    .eq("id", operationId)
    .eq("cooperative_id", cooperativeId)
    .maybeSingle()

  if (error || !data) return null
  return { operationType, operationId, cooperativeId }
}

/**
 * Issue #204 — failed mint attempts are preserved in a separate evidence
 * table so confirmed mint history (mint_log) stays clean and unique.
 */
async function recordFailedMintAttempt(params: {
  operationType: MintOperationType
  operationId: string
  cooperativeId: string
  txHash: string | null
  reason: string
  actor: string | null
}) {
  const { error } = await supabase.from("mint_failed_attempts").insert({
    operation_type: params.operationType,
    operation_id: params.operationId,
    cooperative_id: params.cooperativeId,
    tx_hash: params.txHash,
    reason: params.reason,
    actor: params.actor,
  })
  if (error) {
    console.error("[MINT] Failed to record failed mint attempt:", error.message)
  }
}

/**
 * Issue #204 — confirmed mints must have a unique transaction hash. The
 * database enforces this with a unique constraint; this helper surfaces a
 * clear conflict instead of a generic 500 when a duplicate is detected.
 */
async function assertUniqueConfirmedTxHash(txHash: string, operationId: string) {
  const { data, error } = await supabase
    .from("mint_log")
    .select("id, operation_id")
    .eq("tx_hash", txHash)
    .maybeSingle()

  if (error) {
    console.error("[MINT] Failed to check tx_hash uniqueness:", error.message)
    return
  }
  if (data && data.operation_id !== operationId) {
    throw new Error(`Duplicate confirmed mint transaction hash: ${txHash}`)
  }
}

function getMintableKwh(reading: {
  kwh_injected?: number | null
  kwh_generated?: number | null
  kwh_self_consumed?: number | null
  kwh_net_surplus?: number | null
}) {
  // Issue #6 — use kwh_net_surplus when available (the canonical creditable quantity)
  if (reading.kwh_net_surplus != null) {
    return reading.kwh_net_surplus
  }

  if (reading.kwh_generated == null) {
    throw new EnergyCalculationError("Reading is missing both kwh_net_surplus and kwh_generated")
  }

  const gen = reading.kwh_generated
  const self = reading.kwh_self_consumed ?? null

  // If a direct injection value exists (from bidirectional meter), use it.
  if (reading.kwh_injected != null) {
    // Delegate to getCreditableKwh with the net surplus from kwh_injected
    return getCreditableKwh({
      kwh_generated: gen,
      kwh_self_consumed: self != null ? Math.min(self, gen) : null,
      kwh_net_surplus: reading.kwh_injected,
      quality: "measured",
      surplus_is_derived: false,
    })
  }

  if (self == null) {
    throw new EnergyCalculationError(
      "Reading requires kwh_self_consumed when kwh_injected and kwh_net_surplus are unavailable"
    )
  }

  const surplus = Math.max(0, gen - self)
  return getCreditableKwh({
    kwh_generated: gen,
    kwh_self_consumed: Math.min(self, gen),
    kwh_net_surplus: surplus,
    quality: "measured",
    surplus_is_derived: true,
  })
}

/**
 * Build, sign once and submit a mint.
 *
 * Preparation (getAccount / prepareTransaction) is a read-only simulation and
 * is retried with bounded backoff; if the RPC stays down we throw
 * ChainUnavailableError before anything is signed. The signed envelope is
 * only ever re-sent as-is (see submitSignedTransaction), so a retry cannot
 * mint twice.
 */
async function mintOnChain(
  toAddress: string,
  amountKwh: number,
  minterSecret: string,
  contractAddress: string,
  onSubmitted?: (hash: string) => Promise<void>,
  evidence?: EvidenceFields
) {
  const amountInStroops = BigInt(Math.round(amountKwh * 1e7))
  const server = new StellarSdk.rpc.Server(STELLAR_CONFIG.RPC_URL)
  const minterKeypair = StellarSdk.Keypair.fromSecret(minterSecret)
  const minterPublic = minterKeypair.publicKey()
  const contract = new StellarSdk.Contract(contractAddress)
  const maxTime = Math.floor(Date.now() / 1000) + 300

  const transaction = new StellarSdk.TransactionBuilder(minterAccount, {
    fee: "100000",
    networkPassphrase: NETWORK_PASSPHRASE,
    timebounds: { minTime: 0, maxTime },
  })
    .addOperation(
      evidence
        ? contract.call(
        "mint_energy_with_evidence",
        StellarSdk.nativeToScVal(toAddress, { type: "address" }),
        StellarSdk.nativeToScVal(amountInStroops, { type: "i128" }),
        StellarSdk.nativeToScVal(minterPublic, { type: "address" }),
        StellarSdk.nativeToScVal(evidence.cooperative_id, { type: "string" }),
        StellarSdk.nativeToScVal(evidence.period_start, { type: "string" }),
        StellarSdk.nativeToScVal(evidence.period_end, { type: "string" }),
        StellarSdk.nativeToScVal(evidence.operation_id, { type: "string" }),
        StellarSdk.nativeToScVal(Buffer.from(evidence.evidence_hash, "hex"), { type: "bytes" }),
        StellarSdk.nativeToScVal(evidence.evidence_version, { type: "u32" }),
        StellarSdk.nativeToScVal(evidence.evidence_ref, { type: "string" })
          )
        : contract.call(
        "mint_energy",
        StellarSdk.nativeToScVal(toAddress, { type: "address" }),
        StellarSdk.nativeToScVal(amountInStroops, { type: "i128" }),
        StellarSdk.nativeToScVal(minterPublic, { type: "address" })
          )
    )
    .build()

  let preparedTx: StellarSdk.Transaction
  try {
    preparedTx = await withBackoff(async () => {
      const minterAccount = await server.getAccount(minterPublic)
      const maxTime = Math.floor(Date.now() / 1000) + 300
      const transaction = new StellarSdk.TransactionBuilder(minterAccount, {
        fee: "100000",
        networkPassphrase: NETWORK_PASSPHRASE,
        timebounds: { minTime: 0, maxTime },
      })
        .addOperation(
          contract.call(
            "mint_energy",
            StellarSdk.nativeToScVal(toAddress, { type: "address" }),
            StellarSdk.nativeToScVal(amountInStroops, { type: "i128" }),
            StellarSdk.nativeToScVal(minterPublic, { type: "address" })
          )
        )
        .build()
      return server.prepareTransaction(transaction)
    })
  } catch (err) {
    if (isTransientChainError(err)) throw new ChainUnavailableError(undefined, err)
    throw err
  }

  preparedTx.sign(minterKeypair)

  return submitSignedTransaction(server as unknown as RpcWriteClient, preparedTx, {
    onSubmitted,
    confirmTimeoutMs: confirmTimeoutMs(),
  })
}

function pendingResponse(txHash: string, extra: Record<string, unknown>) {
  return NextResponse.json(
    {
      status: "pending_confirmation",
      tx_hash: txHash,
      message:
        "Transaction submitted but not yet confirmed. It will not be resubmitted; " +
        "use /api/mint/reconcile to check its status.",
      ...extra,
    },
    { status: 202 }
  )
}

function unavailableResponse() {
  return NextResponse.json(
    { error: "Stellar network unavailable — no transaction was submitted. Safe to retry later.", submitted: false },
    { status: 503 }
  )
}

// POST: admin — mints tokens for certificate (or legacy reading)
export async function POST(req: NextRequest) {
  try {
    const session = await requireAuth()
    if (!isSession(session)) return session
    actor = session.sub

    const body = await req.json()
    const v = validateBody(mintSchema, body)
    if (!v.success) return v.response

    const readingId = v.data.reading_id
    const certificateId = v.data.certificate_id

    const minterSecret = process.env.MINTER_SECRET_KEY
    if (!minterSecret) {
      console.error("[MINT] MINTER_SECRET_KEY not configured")
      return NextResponse.json({ error: "Server configuration error: missing minter key" }, { status: 500 })
    }

    const contractAddress = CONTRACTS.ENERGY_TOKEN
    if (!contractAddress) {
      console.error("[MINT] ENERGY_TOKEN contract not configured")
      return NextResponse.json({ error: "Server configuration error: missing contract" }, { status: 500 })
    }

    const stellarConfig = getStellarConfigReport()
    if (!stellarConfig.writesEnabled) {
      return NextResponse.json(
        {
          error: "Stellar write operations are disabled: configuration is invalid or incomplete",
          code: "WRITES_DISABLED",
          config_fingerprint: stellarConfig.fingerprint,
        },
        { status: 503 }
      )
    }

    // --- Certificate flow ---
    if (certificateId) {
      const { data: cert, error: certError } = await supabase
        .from("certificates")
        .select("*, cooperatives(admin_stellar_address, token_contract_address)")
        .eq("id", certificateId)
        .single()

      if (certError || !cert) {
        return NextResponse.json({ error: "Certificate not found" }, { status: 404 })
      }

      // Must be admin of the certificate's cooperative
      if (!session.admin_cooperative_ids.includes(cert.cooperative_id)) {
        return NextResponse.json({ error: "Admin access required" }, { status: 403 })
      }

      if (cert.status !== "pending") {
        return NextResponse.json(
          { error: `Certificate status is '${cert.status}', expected 'pending'` },
          { status: 400 }
        )
      }

      if (cert.mint_tx_hash) {
        return NextResponse.json(
          {
            error:
              `This certificate already has a submitted mint transaction (${cert.mint_tx_hash}) ` +
              `that has not been confirmed. Use /api/mint/reconcile to check it — ` +
              `minting again may create duplicate tokens.`,
            tx_hash: cert.mint_tx_hash,
          },
          { status: 409 }
        )
      }

      const coop = cert.cooperatives as {
        admin_stellar_address: string
        token_contract_address: string | null
      }
      // Custodial model: tokens go to minter (platform holds them)
      const minterKeypair = StellarSdk.Keypair.fromSecret(minterSecret)
      const mintTo = minterKeypair.publicKey()
      const tokenContract = coop.token_contract_address || contractAddress

      // Issue #204 — require a valid logical source operation reference
      // (reading/allocation/credit) within the certificate's cooperative.
      const requestedOpType = (v.data.operation_type ?? "credit") as MintOperationType
      const requestedOpId = v.data.operation_id ?? certificateId!
      const operationRef = await resolveMintOperation(
        requestedOpType,
        requestedOpId,
        cert.cooperative_id
      )
      if (!operationRef) {
        return NextResponse.json(
          {
            error:
              `Invalid source operation reference: ${requestedOpType} '${requestedOpId}' ` +
              `was not found for this cooperative.`,
            code: "INVALID_OPERATION_REFERENCE",
          },
          { status: 400 }
        )
      }

      const evidence = createEvidenceReference({
        cooperativeId: cert.cooperative_id,
        periodStart: cert.generation_period_start,
        periodEnd: cert.generation_period_end,
        operationId: operationRef.operationId,
        amountKwh: cert.total_kwh,
      })

      const txHash = await mintOnChain(
        mintTo,
        cert.total_kwh,
        minterSecret,
        tokenContract,
        async (submittedHash) => {
          await supabase
            .from("certificates")
            .update({ mint_tx_hash: submittedHash })
            .eq("id", certificateId)
        },
        evidence
      )

      await supabase
        .from("certificates")
        .update({
          status: "available",
          mint_tx_hash: txHash,
          token_amount: cert.total_kwh,
        })
      } catch (err) {
        if (err instanceof ChainUnavailableError) return unavailableResponse()
        throw err
      }

      if (outcome.status === "pending") {
        return pendingResponse(outcome.hash, { certificate_id: certificateId })
      }

      if (outcome.status === "failed") {
        // Definitive on-chain rejection: nothing was minted, so the guard hash
        // can be cleared and the admin may try again. Preserve the failed
        // attempt as separate evidence (Issue #204).
        await recordFailedMintAttempt({
          operationType: operationRef.operationType,
          operationId: operationRef.operationId,
          cooperativeId: cert.cooperative_id,
          txHash: outcome.hash,
          reason: outcome.reason,
          actor,
        })
        await supabase.from("certificates").update({ mint_tx_hash: null }).eq("id", certificateId)
        return NextResponse.json({ error: outcome.reason, tx_hash: outcome.hash }, { status: 502 })
      }

      await assertUniqueConfirmedTxHash(outcome.hash, operationRef.operationId)

      await finalizeCertificateMint({
        certificateId,
        cooperativeId: cert.cooperative_id,
        totalKwh: cert.total_kwh,
        mintTo,
        txHash: outcome.hash,
        operationType: operationRef.operationType,
        operationId: operationRef.operationId,
      })

      return NextResponse.json({
        success: true,
        tx_hash: outcome.hash,
        certificate_id: certificateId,
        amount_kwh: cert.total_kwh,
        mint_to: mintTo,
      })
    }

    // --- Legacy reading flow ---
    const { data: reading, error: readingError } = await supabase
      .from("readings")
      .select("*, prosumers(stellar_address)")
      .eq("id", readingId!)
      .single()

    if (readingError || !reading) {
      return NextResponse.json({ error: "Reading not found" }, { status: 404 })
    }

    if (reading.status !== "pending" && reading.status !== "verified") {
      return NextResponse.json(
        { error: `Reading status is '${reading.status}', expected 'pending' or 'verified'` },
        { status: 400 }
      )
    }

    if (reading.tx_hash) {
      return NextResponse.json(
        {
          error:
            `This reading already has a submitted mint transaction (${reading.tx_hash}) that has not been confirmed. ` +
            `Use /api/mint/reconcile before minting again.`,
          tx_hash: reading.tx_hash,
        },
        { status: 409 }
      )
    }

    const prosumerAddress = reading.prosumers.stellar_address
    let kwhAmount: number

    try {
      kwhAmount = getMintableKwh(reading)
    } catch (err) {
      const message = err instanceof Error ? err.message : "Invalid reading energy data"
      return NextResponse.json({ error: message }, { status: 400 })
    }

    const periodDate =
      reading.reading_date ??
      (typeof reading.reading_timestamp === "string"
        ? reading.reading_timestamp.slice(0, 10)
        : null)
    if (!periodDate) {
      return NextResponse.json(
        { error: "Reading requires reading_date or reading_timestamp for evidence period binding" },
        { status: 400 }
      )
    }
    // Issue #204 — require a valid logical source operation reference
    // (reading/allocation/credit) within the reading's cooperative.
    const requestedOpType = (v.data.operation_type ?? "reading") as MintOperationType
    const requestedOpId = v.data.operation_id ?? readingId!
    const operationRef = await resolveMintOperation(
      requestedOpType,
      requestedOpId,
      reading.cooperative_id
    )
    if (!operationRef) {
      return NextResponse.json(
        {
          error:
            `Invalid source operation reference: ${requestedOpType} '${requestedOpId}' ` +
            `was not found for this cooperative.`,
          code: "INVALID_OPERATION_REFERENCE",
        },
        { status: 400 }
      )
    }

    const evidence = createEvidenceReference({
      cooperativeId: reading.cooperative_id,
      periodStart: periodDate,
      periodEnd: periodDate,
      operationId: operationRef.operationId,
      amountKwh: kwhAmount,
    })

    const txHash = await mintOnChain(
      prosumerAddress,
      kwhAmount,
      minterSecret,
      contractAddress,
      undefined,
      evidence
    )

    if (outcome.status === "pending") {
      return pendingResponse(outcome.hash, { reading_id: readingId })
    }

    if (outcome.status === "failed") {
      await recordFailedMintAttempt({
        operationType: operationRef.operationType,
        operationId: operationRef.operationId,
        cooperativeId: reading.cooperative_id,
        txHash: outcome.hash,
        reason: outcome.reason,
        actor,
      })
      await supabase.from("readings").update({ status: "failed" }).eq("id", readingId!)
      return NextResponse.json({ error: outcome.reason, tx_hash: outcome.hash }, { status: 502 })
    }

    await assertUniqueConfirmedTxHash(outcome.hash, operationRef.operationId)

    await finalizeReadingMint({
      readingId: readingId!,
      cooperativeId: reading.cooperative_id,
      prosumerAddress,
      kwhAmount,
      txHash: outcome.hash,
      operationType: operationRef.operationType,
      operationId: operationRef.operationId,
    })

    return NextResponse.json({
      success: true,
      tx_hash: outcome.hash,
      amount_hdrop: kwhAmount,
      prosumer_address: prosumerAddress,
    })
  } catch (error) {
    // Unexpected errors carry no on-chain evidence: never mark records failed here.
    console.error("[MINT ERROR]", error instanceof Error ? error.message : error)
    return safeCatchError(error)
  }
}
