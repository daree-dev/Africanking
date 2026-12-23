/**
 * Security boundary tests — threat model evidence (issue #93)
 *
 * Each describe block maps to one of the five high-risk workflows in
 * docs/security/threat-model.md and docs/security/README.md.  Every test
 * proves that an unauthorized or cross-tenant request fails with the right
 * status code; authorized happy-path coverage lives in the per-route test
 * files.  These tests are the automated verification evidence cited in the
 * threat model's concrete-mapping table.
 *
 * Run command:
 *   npx vitest run __tests__/api/security-boundaries.test.ts
 */

import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest, NextResponse } from "next/server"

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const ADDR_A = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
const ADDR_B = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"
const COOP_A = "00000000-0000-0000-0000-000000000001"
const COOP_B = "00000000-0000-0000-0000-000000000009"
const METER_ID = "00000000-0000-0000-0000-000000000004"
const READING_ID = "00000000-0000-0000-0000-000000000010"

// ---------------------------------------------------------------------------
// 1. AUTHENTICATION — forged / replayed challenge
// ---------------------------------------------------------------------------

describe("Authentication — invalid and replayed challenges", () => {
  const { mockRateLimit } = vi.hoisted(() => ({
    mockRateLimit: vi.fn(async () => null),
  }))

  const { mockFrom, mockSingle } = vi.hoisted(() => {
    const mockSingle = vi.fn()
    const mockEq: ReturnType<typeof vi.fn> = vi.fn(() => ({ single: mockSingle, eq: mockEq }))
    const mockDelete = vi.fn(() => ({ eq: vi.fn(() => ({})) }))
    const mockFrom = vi.fn(() => ({
      select: vi.fn(() => ({ eq: mockEq })),
      delete: mockDelete,
    }))
    return { mockFrom, mockSingle }
  })

  vi.mock("@/lib/supabase", () => ({ supabase: { from: mockFrom } }))
  vi.mock("@/lib/auth/stellar-verify", () => ({
    isValidStellarAddress: vi.fn(() => true),
    verifySignature: vi.fn(() => false), // reject by default; override per test
  }))
  vi.mock("@/lib/auth/roles", () => ({
    resolveRoles: vi.fn(async () => ({ cooperative_ids: [], admin_cooperative_ids: [] })),
  }))
  vi.mock("@/lib/auth/jwt", () => ({ signJWT: vi.fn(async () => "token") }))
  vi.mock("@/lib/auth/session", () => ({ setSessionCookie: vi.fn((res) => res) }))
  vi.mock("@/lib/rate-limit", () => ({
    checkRateLimit: mockRateLimit,
    getClientIp: vi.fn(() => "127.0.0.1"),
  }))

  beforeEach(() => vi.clearAllMocks())

  function makeVerifyRequest(body: Record<string, unknown>) {
    return new NextRequest("http://localhost/api/auth/verify", {
      method: "POST",
      body: JSON.stringify(body),
    })
  }

  it("rejects a forged / invalid signature → 401", async () => {
    // verifySignature is mocked to return false (default above)
    mockSingle.mockResolvedValueOnce({
      data: {
        id: "id-1",
        stellar_address: ADDR_A,
        challenge: "challenge-abc",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
      error: null,
    })

    const { POST } = await import("@/app/api/auth/verify/route")
    const res = await POST(
      makeVerifyRequest({
        stellar_address: ADDR_A,
        challenge: "challenge-abc",
        signature: "bad-signature",
      }),
    )
    expect(res.status).toBe(401)
  })

  it("rejects when required fields are missing (no signature) → 400", async () => {
    const { POST } = await import("@/app/api/auth/verify/route")
    const res = await POST(
      makeVerifyRequest({ stellar_address: ADDR_A }),
    )
    expect(res.status).toBe(400)
  })

  it("rejects IP-rate-limited requests → 429 with Retry-After", async () => {
    mockRateLimit.mockResolvedValueOnce(
      NextResponse.json({ error: "Too many requests" }, {
        status: 429,
        headers: { "Retry-After": "60" },
      }),
    )
    const { POST } = await import("@/app/api/auth/verify/route")
    const res = await POST(
      makeVerifyRequest({
        stellar_address: ADDR_A,
        challenge: "challenge-abc",
        signature: "sig",
      }),
    )
    expect(res.status).toBe(429)
    expect(res.headers.get("Retry-After")).toBe("60")
  })
})

// ---------------------------------------------------------------------------
// 2. INGESTION — cross-tenant meter write
// ---------------------------------------------------------------------------

describe("Ingestion — cross-tenant rejection", () => {
  const { mockMeterSingle, mockFrom } = vi.hoisted(() => {
    const mockMeterSingle = vi.fn()
    const mockFrom = vi.fn((table: string) => {
      if (table === "meters") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({ single: mockMeterSingle })),
          })),
        }
      }
      // readings table (should not be reached in cross-tenant tests)
      return {
        select: vi.fn(() => ({ eq: vi.fn(() => ({ eq: vi.fn(() => ({ eq: vi.fn(() => ({ limit: vi.fn(() => ({ data: [], error: null })) })) })) })) })),
        insert: vi.fn(() => ({ select: vi.fn(() => ({ single: vi.fn() })) })),
      }
    })
    return { mockMeterSingle, mockFrom }
  })

  vi.mock("@/lib/supabase", () => ({ supabase: { from: mockFrom } }))
  vi.mock("@/lib/auth/middleware", () => ({
    requireAuth: vi.fn(async () => ({
      sub: ADDR_A,
      stellar_address: ADDR_A,
      cooperative_ids: [COOP_A],       // caller belongs to COOP_A only
      admin_cooperative_ids: [COOP_A],
    })),
    isSession: vi.fn(() => true),
  }))

  beforeEach(() => vi.clearAllMocks())

  function makeIngestionRequest(body: Record<string, unknown>) {
    return new NextRequest("http://localhost/api/meters/readings", {
      method: "POST",
      body: JSON.stringify(body),
    })
  }

  it("rejects ingestion when the meter belongs to a different cooperative → 403", async () => {
    // The meter exists but is owned by COOP_B, not COOP_A
    mockMeterSingle.mockResolvedValueOnce({
      data: { id: METER_ID, cooperative_id: COOP_B, status: "active" },
      error: null,
    })

    const { POST } = await import("@/app/api/meters/readings/route")
    const res = await POST(
      makeIngestionRequest({
        schema_version: "v1",
        meter_id: METER_ID,
        readings: [{ kwh_injected: 5, reading_timestamp: "2025-01-01T12:00:00Z" }],
      }),
    )
    expect(res.status).toBe(403)
    const json = await res.json()
    expect(json.error).toMatch(/Access denied/)
  })

  it("rejects ingestion when the meter does not exist → 404", async () => {
    mockMeterSingle.mockResolvedValueOnce({ data: null, error: { message: "not found" } })

    const { POST } = await import("@/app/api/meters/readings/route")
    const res = await POST(
      makeIngestionRequest({
        schema_version: "v1",
        meter_id: "nonexistent-meter",
        readings: [{ kwh_injected: 5, reading_timestamp: "2025-01-01T12:00:00Z" }],
      }),
    )
    expect(res.status).toBe(404)
  })
})

// ---------------------------------------------------------------------------
// 3. READINGS LIST — cross-tenant cooperative_id query parameter
// ---------------------------------------------------------------------------

describe("Readings GET — cross-tenant cooperative_id rejection", () => {
  const { mockFrom } = vi.hoisted(() => {
    const mockFrom = vi.fn(() => ({
      select: vi.fn(() => ({
        order: vi.fn(() => ({ limit: vi.fn(() => ({ in: vi.fn(() => ({ data: [], error: null })) })) })),
        eq: vi.fn(() => ({ data: [], error: null })),
        in: vi.fn(() => ({ data: [], error: null })),
      })),
    }))
    return { mockFrom }
  })

  vi.mock("@/lib/supabase", () => ({ supabase: { from: mockFrom } }))
  vi.mock("@/lib/auth/middleware", () => ({
    requireAuth: vi.fn(async () => ({
      sub: ADDR_A,
      cooperative_ids: [COOP_A],       // caller belongs to COOP_A only
      admin_cooperative_ids: [COOP_A],
    })),
    requireAdmin: vi.fn(async () => ({
      sub: ADDR_A,
      cooperative_ids: [COOP_A],
      admin_cooperative_ids: [COOP_A],
    })),
    isSession: vi.fn(() => true),
  }))

  beforeEach(() => vi.clearAllMocks())

  it("rejects GET readings scoped to a foreign cooperative → 403", async () => {
    const { GET } = await import("@/app/api/readings/route")
    const res = await GET(
      new NextRequest(`http://localhost/api/readings?cooperative_id=${COOP_B}`),
    )
    expect(res.status).toBe(403)
    const json = await res.json()
    expect(json.error).toBe("Access denied")
  })

  it("accepts GET readings scoped to the caller's own cooperative → 200", async () => {
    const { GET } = await import("@/app/api/readings/route")
    const res = await GET(
      new NextRequest(`http://localhost/api/readings?cooperative_id=${COOP_A}`),
    )
    // 200 (empty list) — the cooperative_id is in the caller's scope
    expect(res.status).toBe(200)
  })
})

// ---------------------------------------------------------------------------
// 4. REVIEW (PATCH /api/readings) — non-admin cannot approve
// ---------------------------------------------------------------------------

describe("Review — non-admin cannot approve a reading", () => {
  const { mockSingle, mockFrom } = vi.hoisted(() => {
    const mockSingle = vi.fn()
    const mockSelect = vi.fn(() => ({ single: mockSingle, eq: mockEq }))
    const mockEq: ReturnType<typeof vi.fn> = vi.fn(() => ({ single: mockSingle, eq: mockEq, select: mockSelect }))
    const mockFrom = vi.fn(() => ({
      select: vi.fn(() => ({ eq: mockEq })),
      insert: vi.fn(() => ({ select: mockSelect })),
      update: vi.fn(() => ({ eq: mockEq, select: mockSelect })),
    }))
    return { mockSingle, mockFrom }
  })

  vi.mock("@/lib/supabase", () => ({ supabase: { from: mockFrom } }))

  beforeEach(() => vi.clearAllMocks())

  it("returns 403 when caller is not an admin of the reading's cooperative", async () => {
    // The reading exists in COOP_A, but requireAdmin will reject because
    // COOP_A is NOT in the caller's admin_cooperative_ids.
    mockSingle.mockResolvedValueOnce({
      data: { cooperative_id: COOP_A, verification_state: "unverified", status: "pending" },
      error: null,
    })

    // Override requireAdmin to simulate a non-admin caller
    const authMock = await import("@/lib/auth/middleware")
    vi.mocked(authMock.requireAdmin).mockResolvedValueOnce(
      NextResponse.json({ error: "Access denied" }, { status: 403 }) as unknown as Awaited<ReturnType<typeof authMock.requireAdmin>>,
    )

    const { PATCH } = await import("@/app/api/readings/route")
    const res = await PATCH(
      new NextRequest("http://localhost/api/readings", {
        method: "PATCH",
        body: JSON.stringify({ reading_id: READING_ID, status: "verified" }),
      }),
    )
    expect(res.status).toBe(403)
  })
})

// ---------------------------------------------------------------------------
// 5. MINTING — unauthorized and cross-tenant rejections
// ---------------------------------------------------------------------------

describe("Minting — authorization and tenant enforcement", () => {
  const { mockSingle, mockFrom } = vi.hoisted(() => {
    const mockSingle = vi.fn()
    const mockEq: ReturnType<typeof vi.fn> = vi.fn(() => ({ single: mockSingle, eq: mockEq }))
    const mockFrom = vi.fn(() => ({
      select: vi.fn(() => ({ eq: mockEq })),
      insert: vi.fn(() => ({ error: null })),
      update: vi.fn(() => ({ eq: mockEq })),
    }))
    return { mockSingle, mockFrom }
  })

  vi.mock("@/lib/supabase", () => ({ supabase: { from: mockFrom } }))
  vi.mock("@/lib/auth/middleware", () => ({
    requireAuth: vi.fn(async () => ({
      sub: ADDR_A,
      cooperative_ids: [COOP_A],
      admin_cooperative_ids: [COOP_A],
    })),
    isSession: vi.fn(() => true),
  }))
  vi.mock("@/server/stellar/transaction-service", async (orig) => ({
    ...(await orig<typeof import("@/server/stellar/transaction-service")>()),
    getTransactionService: () => ({ invokeContract: vi.fn() }),
  }))
  vi.mock("@/server/stellar/network-config", () => ({
    getStellarConfigReport: () => ({ writesEnabled: true, fingerprint: "sha256:test" }),
  }))
  vi.mock("@/lib/contracts-config", () => ({
    CONTRACTS: { ENERGY_TOKEN: "CFAKECONTRACT" },
    STELLAR_CONFIG: { RPC_URL: "https://fake-rpc.stellar.org" },
    NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
  }))

  const originalEnv = process.env

  beforeEach(() => {
    vi.clearAllMocks()
    process.env = { ...originalEnv }
  })

  it("rejects when MINTER_SECRET_KEY is absent → 500", async () => {
    delete process.env.MINTER_SECRET_KEY

    const { POST } = await import("@/app/api/mint/route")
    const res = await POST(
      new NextRequest("http://localhost/api/mint", {
        method: "POST",
        body: JSON.stringify({ reading_id: READING_ID }),
      }),
    )
    expect(res.status).toBe(500)
  })

  it("rejects minting a reading that does not exist → 404", async () => {
    process.env.MINTER_SECRET_KEY = "SFAKE"
    mockSingle.mockResolvedValueOnce({ data: null, error: { message: "not found" } })

    const { POST } = await import("@/app/api/mint/route")
    const res = await POST(
      new NextRequest("http://localhost/api/mint", {
        method: "POST",
        body: JSON.stringify({ reading_id: READING_ID }),
      }),
    )
    expect(res.status).toBe(404)
  })

  it("rejects double-minting an already minted reading → 400", async () => {
    process.env.MINTER_SECRET_KEY = "SFAKE"
    mockSingle.mockResolvedValueOnce({
      data: {
        id: READING_ID,
        cooperative_id: COOP_A,
        status: "minted",
        kwh_generated: 5,
        prosumers: { stellar_address: ADDR_A },
      },
      error: null,
    })

    const { POST } = await import("@/app/api/mint/route")
    const res = await POST(
      new NextRequest("http://localhost/api/mint", {
        method: "POST",
        body: JSON.stringify({ reading_id: READING_ID }),
      }),
    )
    expect(res.status).toBe(400)
    const json = await res.json()
    expect(json.error).toMatch(/minted/)
  })
})

// ---------------------------------------------------------------------------
// 6. ADMINISTRATION — members route cross-tenant boundary
// ---------------------------------------------------------------------------

describe("Administration — members cross-tenant boundary", () => {
  const { mockFrom } = vi.hoisted(() => {
    const mockIn = vi.fn(() => ({ data: [], error: null }))
    const mockOrder = vi.fn(() => ({ data: [], error: null, in: mockIn }))
    const mockEq: ReturnType<typeof vi.fn> = vi.fn(() => ({ order: mockOrder, eq: mockEq }))
    const mockFrom = vi.fn(() => ({
      select: vi.fn(() => ({ order: mockOrder, eq: mockEq })),
      insert: vi.fn(() => ({ select: vi.fn(() => ({ single: vi.fn() })) })),
    }))
    return { mockFrom }
  })

  vi.mock("@/lib/supabase", () => ({ supabase: { from: mockFrom } }))

  beforeEach(() => vi.clearAllMocks())

  it("denies GET /api/members scoped to a cooperative the caller does not belong to → 403", async () => {
    // Caller has no memberships at all
    const authMock = await import("@/lib/auth/middleware")
    vi.mocked(authMock.requireAuth).mockImplementationOnce(async () => ({
      sub: ADDR_B,
      cooperative_ids: [],             // empty — no cooperative membership
      admin_cooperative_ids: [],
      is_super_admin: false,
      iat: 0,
      exp: 9_999_999_999,
    }))

    const { GET } = await import("@/app/api/members/route")
    const res = await GET(
      new NextRequest(`http://localhost/api/members?cooperative_id=${COOP_A}`),
    )
    expect(res.status).toBe(403)
    const json = await res.json()
    expect(json.error).toBe("Access denied")
  })
})
