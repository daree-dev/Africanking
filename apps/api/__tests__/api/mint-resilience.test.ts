import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { NextRequest } from "next/server"

const ADDR = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
const COOP_ID = "00000000-0000-0000-0000-000000000001"
const CERT_ID = "00000000-0000-0000-0000-000000000002"
const READING_ID = "00000000-0000-0000-0000-000000000003"

const h = vi.hoisted(() => {
  const mockSingle = vi.fn()
  const updates: Array<{ table: string; values: Record<string, unknown> }> = []
  const inserts: Array<{ table: string; values: Record<string, unknown> }> = []
  const mockEq: ReturnType<typeof vi.fn> = vi.fn(() => ({ single: mockSingle, eq: mockEq }))
  const mockFrom = vi.fn((table: string) => ({
    select: vi.fn(() => ({ eq: mockEq })),
    update: vi.fn((values: Record<string, unknown>) => {
      updates.push({ table, values })
      return { eq: mockEq }
    }),
    insert: vi.fn((values: Record<string, unknown>) => {
      inserts.push({ table, values })
      return { error: null }
    }),
  }))
  return {
    mockSingle,
    mockFrom,
    updates,
    inserts,
    getAccount: vi.fn(),
    prepareTransaction: vi.fn(),
    sendTransaction: vi.fn(),
    getTransaction: vi.fn(),
    invokeContract: vi.fn(),
  }
})

vi.mock("@/lib/supabase", () => ({ supabase: { from: h.mockFrom } }))

vi.mock("@/lib/auth/middleware", () => ({
  requireAuth: vi.fn(async () => ({ sub: ADDR, cooperative_ids: [COOP_ID], admin_cooperative_ids: [COOP_ID] })),
  isSession: vi.fn(() => true),
}))

vi.mock("@/server/stellar/transaction-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/stellar/transaction-service")>()),
  getTransactionService: () => ({ invokeContract: h.invokeContract }),
}))

vi.mock("@/server/stellar/network-config", () => ({
  getStellarConfigReport: () => ({ writesEnabled: true, fingerprint: "sha256:test" }),
}))

vi.mock("@stellar/stellar-sdk", () => ({
  rpc: {
    Server: vi.fn(function MockServer() {
      return {
        getAccount: h.getAccount,
        prepareTransaction: h.prepareTransaction,
        sendTransaction: h.sendTransaction,
        getTransaction: h.getTransaction,
      }
    }),
  },
  Keypair: { fromSecret: vi.fn(() => ({ publicKey: () => ADDR })) },
  Contract: vi.fn(function MockContract() {
    return { call: vi.fn(() => ({ op: "mint_energy" })) }
  }),
  TransactionBuilder: vi.fn(function MockTransactionBuilder() {
    return { addOperation: vi.fn().mockReturnThis(), build: vi.fn(() => ({})) }
  }),
  nativeToScVal: vi.fn((v) => v),
  BASE_FEE: "100",
}))

vi.mock("@/lib/contracts-config", () => ({
  CONTRACTS: { ENERGY_TOKEN: "CFAKECONTRACT" },
  STELLAR_CONFIG: { RPC_URL: "https://fake-rpc.stellar.org" },
  NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
}))

import { POST as mint } from "@/app/api/mint/route"
import { POST as reconcile } from "@/app/api/mint/reconcile/route"
import { StellarTransactionError } from "@/server/stellar/transaction-service"

const req = (path: string, body: Record<string, unknown>) =>
  new NextRequest(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) })

const pendingCert = (overrides: Record<string, unknown> = {}) => ({
  data: {
    id: CERT_ID,
    cooperative_id: COOP_ID,
    status: "pending",
    total_kwh: 100,
    generation_period_start: "2026-11-01",
    generation_period_end: "2026-11-30",
    mint_tx_hash: null,
    cooperatives: { admin_stellar_address: ADDR, token_contract_address: null },
    ...overrides,
  },
  error: null,
})

const outage = () => new Error("connect ECONNREFUSED fake-rpc.stellar.org")

describe("POST /api/mint — RPC outage handling", () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.clearAllMocks()
    h.updates.length = 0
    h.inserts.length = 0
    process.env = { ...originalEnv, MINTER_SECRET_KEY: "SFAKE", MINT_CONFIRM_TIMEOUT_MS: "0" }
    h.getAccount.mockResolvedValue({ id: "account" })
    h.prepareTransaction.mockResolvedValue({ sign: vi.fn() })
    h.sendTransaction.mockResolvedValue({ status: "PENDING", hash: "tx-pending" })
    h.getTransaction.mockResolvedValue({ status: "SUCCESS" })
    h.invokeContract.mockImplementation(async (request: { onSubmitted?: (hash: string) => Promise<void> }) => {
      await request.onSubmitted?.("tx-pending")
      return { status: "SUCCESS", hash: "tx-pending", ledger: 42, pollAttempts: 1 }
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    process.env = originalEnv
  })

  it("fails closed with 503 when the RPC is down before submission, without touching state", async () => {
    h.mockSingle.mockResolvedValueOnce(pendingCert())
    h.invokeContract.mockRejectedValueOnce(
      new StellarTransactionError({
        code: "RPC_UNAVAILABLE",
        message: "RPC unavailable",
        submitted: false,
        retryable: true,
      }),
    )
    const res = await mint(req("/api/mint", { certificate_id: CERT_ID }))

    expect(res.status).toBe(503)
    expect((await res.json()).submitted).toBe(false)
    expect(h.invokeContract).toHaveBeenCalledTimes(1)
    expect(h.updates).toEqual([])
  })

  it("returns 202 pending and records the hash when confirmation does not arrive", async () => {
    h.mockSingle.mockResolvedValueOnce(pendingCert())
    h.invokeContract.mockImplementationOnce(async (request: { onSubmitted?: (hash: string) => Promise<void> }) => {
      await request.onSubmitted?.("tx-pending")
      throw new StellarTransactionError({
        code: "TIMEOUT",
        message: "Transaction confirmation timed out",
        hash: "tx-pending",
        submitted: true,
        retryable: false,
      })
    })

    const res = await mint(req("/api/mint", { certificate_id: CERT_ID }))
    expect(res.status).toBe(202)
    const json = await res.json()
    expect(json).toMatchObject({ status: "pending_confirmation", tx_hash: "tx-pending" })
    expect(h.updates).toContainEqual({ table: "certificates", values: { mint_tx_hash: "tx-pending" } })
    // Not marked available, no mint_log written.
    expect(h.updates.some((u) => u.values.status === "available")).toBe(false)
    expect(h.inserts).toEqual([])
    expect(h.invokeContract).toHaveBeenCalledTimes(1)
  })

  it("returns 202 when the RPC goes down after submission", async () => {
    h.mockSingle.mockResolvedValueOnce(pendingCert())
    h.invokeContract.mockImplementationOnce(async (request: { onSubmitted?: (hash: string) => Promise<void> }) => {
      await request.onSubmitted?.("tx-pending")
      throw new StellarTransactionError({
        code: "TIMEOUT",
        message: "RPC unavailable during confirmation",
        hash: "tx-pending",
        submitted: true,
        retryable: false,
      })
    })

    const res = await mint(req("/api/mint", { certificate_id: CERT_ID }))
    expect(res.status).toBe(202)
    expect((await res.json()).tx_hash).toBe("tx-pending")
  })

  it("clears the guard hash only on a definitive on-chain failure", async () => {
    h.mockSingle.mockResolvedValueOnce(pendingCert())
    h.invokeContract.mockImplementationOnce(async (request: { onSubmitted?: (hash: string) => Promise<void> }) => {
      await request.onSubmitted?.("tx-pending")
      throw new StellarTransactionError({
        code: "FAILED",
        message: "Transaction failed on-chain",
        hash: "tx-pending",
        submitted: true,
        retryable: false,
      })
    })

    const res = await mint(req("/api/mint", { certificate_id: CERT_ID }))
    expect(res.status).toBe(502)
    expect(h.updates.at(-1)).toEqual({ table: "certificates", values: { mint_tx_hash: null } })
  })

  it("refuses to mint again while a submitted hash is unconfirmed", async () => {
    h.mockSingle.mockResolvedValueOnce(pendingCert({ mint_tx_hash: "tx-old" }))
    const res = await mint(req("/api/mint", { certificate_id: CERT_ID }))
    expect(res.status).toBe(409)
    expect(h.sendTransaction).not.toHaveBeenCalled()
  })

  it("does not mark a legacy reading failed when the RPC is unreachable", async () => {
    h.mockSingle.mockResolvedValueOnce({
      data: {
        id: READING_ID,
        cooperative_id: COOP_ID,
        status: "pending",
        kwh_injected: 3,
        reading_date: "2026-11-01",
        tx_hash: null,
        prosumers: { stellar_address: ADDR },
      },
      error: null,
    })
    h.invokeContract.mockRejectedValueOnce(
      new StellarTransactionError({
        code: "RPC_UNAVAILABLE",
        message: "RPC unavailable",
        submitted: false,
        retryable: true,
      }),
    )
    const res = await mint(req("/api/mint", { reading_id: READING_ID }))

    expect(res.status).toBe(503)
    expect(h.updates.some((u) => u.values.status === "failed")).toBe(false)
  })

  it("refuses to re-mint a reading with an unconfirmed tx", async () => {
    h.mockSingle.mockResolvedValueOnce({
      data: { id: READING_ID, cooperative_id: COOP_ID, status: "pending", kwh_injected: 3, tx_hash: "tx-old", prosumers: { stellar_address: ADDR } },
      error: null,
    })
    const res = await mint(req("/api/mint", { reading_id: READING_ID }))
    expect(res.status).toBe(409)
  })
})

describe("POST /api/mint/reconcile — recovery", () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.clearAllMocks()
    h.updates.length = 0
    h.inserts.length = 0
    process.env = { ...originalEnv, MINTER_SECRET_KEY: "SFAKE" }
  })

  afterEach(() => {
    vi.useRealTimers()
    process.env = originalEnv
  })

  it("finalizes a certificate once the chain confirms the pending mint", async () => {
    h.mockSingle.mockResolvedValueOnce(pendingCert({ mint_tx_hash: "tx-pending" }))
    h.getTransaction.mockResolvedValue({ status: "SUCCESS" })

    const res = await reconcile(req("/api/mint/reconcile", { certificate_id: CERT_ID }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: "confirmed", tx_hash: "tx-pending" })
    expect(h.updates).toContainEqual({
      table: "certificates",
      values: { status: "available", mint_tx_hash: "tx-pending", token_amount: 100 },
    })
    expect(h.inserts.map((i) => i.table)).toEqual(["mint_log", "events"])
  })

  it("keeps the certificate pending while the tx is not found", async () => {
    h.mockSingle.mockResolvedValueOnce(pendingCert({ mint_tx_hash: "tx-pending" }))
    h.getTransaction.mockResolvedValue({ status: "NOT_FOUND" })

    const res = await reconcile(req("/api/mint/reconcile", { certificate_id: CERT_ID }))
    expect(res.status).toBe(202)
    expect(h.updates).toEqual([])
  })

  it("keeps the certificate pending while the RPC is still down", async () => {
    vi.useFakeTimers()
    h.mockSingle.mockResolvedValueOnce(pendingCert({ mint_tx_hash: "tx-pending" }))
    h.getTransaction.mockRejectedValue(outage())

    const pending = reconcile(req("/api/mint/reconcile", { certificate_id: CERT_ID }))
    await vi.runAllTimersAsync()
    const res = await pending
    expect(res.status).toBe(202)
    expect((await res.json()).reason).toBe("rpc_unavailable")
    expect(h.updates).toEqual([])
  })

  it("clears the hash when the chain reports FAILED so the admin can retry", async () => {
    h.mockSingle.mockResolvedValueOnce(pendingCert({ mint_tx_hash: "tx-pending" }))
    h.getTransaction.mockResolvedValue({ status: "FAILED" })

    const res = await reconcile(req("/api/mint/reconcile", { certificate_id: CERT_ID }))
    expect((await res.json()).status).toBe("failed")
    expect(h.updates).toEqual([{ table: "certificates", values: { mint_tx_hash: null } }])
  })

  it("rejects non-admins", async () => {
    h.mockSingle.mockResolvedValueOnce(pendingCert({ cooperative_id: "other-coop", mint_tx_hash: "tx-pending" }))
    const res = await reconcile(req("/api/mint/reconcile", { certificate_id: CERT_ID }))
    expect(res.status).toBe(403)
    expect(h.getTransaction).not.toHaveBeenCalled()
  })
})

describe("POST /api/mint — #204 referential integrity", () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.clearAllMocks()
    h.updates.length = 0
    h.inserts.length = 0
    process.env = { ...originalEnv, MINTER_SECRET_KEY: "SFAKE", MINT_CONFIRM_TIMEOUT_MS: "0" }
    h.getAccount.mockResolvedValue({ id: "account" })
    h.prepareTransaction.mockResolvedValue({ sign: vi.fn() })
    h.sendTransaction.mockResolvedValue({ status: "PENDING", hash: "tx-pending" })
    h.getTransaction.mockResolvedValue({ status: "SUCCESS" })
  })

  afterEach(() => {
    vi.useRealTimers()
    process.env = originalEnv
  })

  it("rejects a mint request with no reading, allocation, or credit reference", async () => {
    const res = await mint(req("/api/mint", {}))
    expect(res.status).toBe(400)
    expect(h.sendTransaction).not.toHaveBeenCalled()
    expect(h.inserts).toEqual([])
  })

  it("rejects a mint request whose certificate reference is not a valid UUID", async () => {
    const res = await mint(req("/api/mint", { certificate_id: "not-a-uuid" }))
    expect(res.status).toBe(400)
    expect(h.sendTransaction).not.toHaveBeenCalled()
  })

  it("rejects a mint request whose reading reference is not a valid UUID", async () => {
    const res = await mint(req("/api/mint", { reading_id: "not-a-uuid" }))
    expect(res.status).toBe(400)
    expect(h.sendTransaction).not.toHaveBeenCalled()
  })

  it("does not write a mint_log when the referenced certificate does not exist", async () => {
    h.mockSingle.mockResolvedValueOnce({ data: null, error: { message: "no rows" } })
    const res = await mint(req("/api/mint", { certificate_id: CERT_ID }))
    expect(res.status).toBe(404)
    expect(h.inserts).toEqual([])
  })

  it("does not write a mint_log when the referenced reading does not exist", async () => {
    h.mockSingle.mockResolvedValueOnce({ data: null, error: { message: "no rows" } })
    const res = await mint(req("/api/mint", { reading_id: READING_ID }))
    expect(res.status).toBe(404)
    expect(h.inserts).toEqual([])
  })

  it("rejects a duplicate transaction hash instead of writing a second mint_log", async () => {
    h.mockSingle.mockResolvedValueOnce(pendingCert())
    h.sendTransaction.mockResolvedValue({ status: "PENDING", hash: "tx-dup" })
    h.getTransaction.mockResolvedValue({ status: "SUCCESS" })
    // Simulate the unique constraint on mint_log.tx_hash firing on insert.
    h.mockFrom.mockImplementationOnce(() => ({
      select: vi.fn(() => ({ eq: mockEq })),
      update: vi.fn(() => ({ eq: mockEq })),
      insert: vi.fn(() => ({ error: { code: "23505", message: "duplicate key value violates unique constraint" } })),
    }))

    const res = await mint(req("/api/mint", { certificate_id: CERT_ID }))
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(h.inserts.filter((i) => i.table === "mint_log").length).toBeLessThanOrEqual(1)
  })

  it("preserves failed-attempt evidence separately from confirmed mint history", async () => {
    h.mockSingle.mockResolvedValueOnce(pendingCert())
    h.getTransaction.mockResolvedValue({ status: "FAILED" })

    const res = await mint(req("/api/mint", { certificate_id: CERT_ID }))
    expect(res.status).toBe(502)
    // The certificate guard hash is cleared so the admin can retry…
    expect(h.updates.at(-1)).toEqual({ table: "certificates", values: { mint_tx_hash: null } })
    // …but no confirmed mint_log row is written for the failed attempt.
    expect(h.inserts.filter((i) => i.table === "mint_log")).toEqual([])
  })

  it("records the source operation reference on a confirmed mint_log", async () => {
    h.mockSingle.mockResolvedValueOnce(pendingCert())
    h.getTransaction.mockResolvedValue({ status: "SUCCESS" })

    const res = await mint(req("/api/mint", { certificate_id: CERT_ID }))
    expect(res.status).toBe(200)
    const mintLog = h.inserts.find((i) => i.table === "mint_log")
    expect(mintLog).toBeDefined()
    expect(mintLog?.values).toMatchObject({ certificate_id: CERT_ID, tx_hash: "tx-pending" })
  })
})

describe("POST /api/mint/reconcile — #204 orphan and mismatch detection", () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.clearAllMocks()
    h.updates.length = 0
    h.inserts.length = 0
    process.env = { ...originalEnv, MINTER_SECRET_KEY: "SFAKE" }
  })

  afterEach(() => {
    vi.useRealTimers()
    process.env = originalEnv
  })

  it("reports an orphaned mint_log whose certificate no longer exists", async () => {
    h.mockSingle.mockResolvedValueOnce({ data: null, error: { message: "no rows" } })
    const res = await reconcile(req("/api/mint/reconcile", { certificate_id: CERT_ID }))
    expect(res.status).toBe(404)
    expect(h.getTransaction).not.toHaveBeenCalled()
  })

  it("reports a mismatched tx hash between certificate and chain", async () => {
    h.mockSingle.mockResolvedValueOnce(pendingCert({ mint_tx_hash: "tx-pending" }))
    h.getTransaction.mockResolvedValue({ status: "SUCCESS", hash: "tx-other" })

    const res = await reconcile(req("/api/mint/reconcile", { certificate_id: CERT_ID }))
    expect(res.status).toBe(409)
    expect(h.updates.some((u) => u.values.status === "available")).toBe(false)
  })

  it("does not finalize a certificate whose cooperative does not match the session", async () => {
    h.mockSingle.mockResolvedValueOnce(pendingCert({ cooperative_id: "other-coop", mint_tx_hash: "tx-pending" }))
    const res = await reconcile(req("/api/mint/reconcile", { certificate_id: CERT_ID }))
    expect(res.status).toBe(403)
    expect(h.updates).toEqual([])
  })
})
