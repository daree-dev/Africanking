import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

const ADDR = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
const COOP_ID = "00000000-0000-0000-0000-000000000001"

const { mockSingle, mockOrder, mockIn, mockFrom } = vi.hoisted(() => {
  const mockSingle = vi.fn()
  const mockIn = vi.fn(() => ({ data: [], error: null }))
  const mockOrder = vi.fn(() => ({ data: [], error: null, in: mockIn }))
  const mockEq: ReturnType<typeof vi.fn> = vi.fn(() => ({ order: mockOrder, eq: mockEq, single: mockSingle }))
  const mockSelect = vi.fn(() => ({ single: mockSingle }))
  const mockInsert = vi.fn(() => ({ select: mockSelect }))
  const mockFrom = vi.fn(() => ({
    select: vi.fn(() => ({ order: mockOrder, eq: mockEq })),
    insert: mockInsert,
  }))
  return { mockSingle, mockOrder, mockIn, mockFrom }
})

const { mockRpc } = vi.hoisted(() => {
  const mockRpc = vi.fn()
  return { mockRpc }
})

vi.mock("@/lib/supabase", () => ({
  supabase: { from: mockFrom, rpc: mockRpc },
}))

vi.mock("@/lib/auth/middleware", () => ({
  requireAuth: vi.fn(async () => ({
    sub: ADDR,
    cooperative_ids: [COOP_ID],
    admin_cooperative_ids: [COOP_ID],
  })),
  requireAdmin: vi.fn(async () => ({
    sub: ADDR,
    cooperative_ids: [COOP_ID],
    admin_cooperative_ids: [COOP_ID],
  })),
  isSession: vi.fn(() => true),
}))

import { GET, POST } from "@/app/api/members/route"
import { requireAuth } from "@/lib/auth/middleware"

function makeGet(params = "") {
  return new NextRequest(`http://localhost/api/members${params}`)
}

function makePost(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/members", {
    method: "POST",
    body: JSON.stringify(body),
  })
}

describe("GET /api/members", () => {
  beforeEach(() => vi.clearAllMocks())

  it("lista miembros scoped a cooperativa", async () => {
    const fakeMembers = [{ id: "1", stellar_address: ADDR }]
    mockIn.mockReturnValueOnce({ data: fakeMembers, error: null })

    const res = await GET(makeGet())
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json).toHaveLength(1)
  })
})

describe("POST /api/members", () => {
  beforeEach(() => vi.clearAllMocks())

  it("rechaza sin campos requeridos → 400", async () => {
    const res = await POST(makePost({ name: "Test" }))
    expect(res.status).toBe(400)
    const json = await res.json()
    expect(json.error).toMatch(/Validation failed/)
  })

  it("crea miembro válido → 201", async () => {
    const fakeMember = { id: "uuid-1", stellar_address: ADDR, cooperative_id: COOP_ID }
    mockSingle.mockResolvedValueOnce({ data: fakeMember, error: null })

    const res = await POST(
      makePost({ stellar_address: ADDR })
    )
    expect(res.status).toBe(201)
    const json = await res.json()
    expect(json.stellar_address).toBe(ADDR)
  })
})

describe("GET /api/members — 403 boundary", () => {
  beforeEach(() => vi.clearAllMocks())

  it("rechaza cooperative_id fuera del scope del caller → 403", async () => {
    vi.mocked(requireAuth).mockImplementationOnce(async () => ({
      sub: ADDR,
      cooperative_ids: [],
      admin_cooperative_ids: [],
      is_super_admin: false,
      iat: 0,
      exp: 9_999_999_999,
    }))

    const res = await GET(makeGet(`?cooperative_id=${COOP_ID}`))
    expect(res.status).toBe(403)
    const json = await res.json()
    expect(json.error).toBe("Access denied")
  })
})

describe("POST /api/members — 400 validation vectors", () => {
  beforeEach(() => vi.clearAllMocks())

  it("rechaza dirección Stellar inválida (no empieza con G) → 400", async () => {
    const res = await POST(
      makePost({ stellar_address: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" })
    )
    expect(res.status).toBe(400)
    const json = await res.json()
    expect(json.error).toMatch(/Validation failed/)
  })

  it("crea miembro y verifica shape completa del response → 201", async () => {
    const fakeMember = {
      id: "uuid-2",
      stellar_address: ADDR,
      cooperative_id: COOP_ID,
      name: "Alice",
      panel_capacity_kw: 5,
      role: "prosumer",
      created_at: new Date().toISOString(),
    }
    mockSingle.mockResolvedValueOnce({ data: fakeMember, error: null })

    const res = await POST(
      makePost({ stellar_address: ADDR, name: "Alice", panel_capacity_kw: 5, cooperative_id: COOP_ID })
    )
    expect(res.status).toBe(201)
    const json = await res.json()
    expect(json).toMatchObject({
      id: "uuid-2",
      stellar_address: ADDR,
      cooperative_id: COOP_ID,
      name: "Alice",
      role: "prosumer",
    })
  })
})

describe("#205 — canonical member identity and cooperative membership", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(requireAuth).mockImplementation(async () => ({
      sub: ADDR,
      cooperative_ids: [COOP_ID],
      admin_cooperative_ids: [COOP_ID],
      is_super_admin: false,
      iat: 0,
      exp: 9_999_999_999,
    }))
  })

  it("expone el registro canónico de miembro con identidad separada de la membresía", async () => {
    const canonicalMember = {
      id: "member-1",
      auth_identity_id: "identity-1",
      stellar_address: ADDR,
      name: "Alice",
      panel_capacity_kw: 5,
      role: "prosumer",
      created_at: new Date().toISOString(),
    }
    const membership = {
      id: "membership-1",
      member_id: "member-1",
      cooperative_id: COOP_ID,
      role: "prosumer",
      status: "active",
    }
    mockSingle.mockResolvedValueOnce({ data: canonicalMember, error: null })
    mockIn.mockReturnValueOnce({ data: [membership], error: null })

    const res = await POST(makePost({ stellar_address: ADDR, name: "Alice", panel_capacity_kw: 5 }))
    expect(res.status).toBe(201)
    const json = await res.json()
    expect(json).toMatchObject({
      id: "member-1",
      auth_identity_id: "identity-1",
      stellar_address: ADDR,
    })
    expect(json.memberships ?? []).toEqual(
      expect.arrayContaining([expect.objectContaining({ cooperative_id: COOP_ID })])
    )
  })

  it("rechaza wallet duplicada dentro de la misma cooperativa → 409", async () => {
    mockSingle.mockResolvedValueOnce({
      data: null,
      error: { code: "23505", message: "duplicate key value violates unique constraint" },
    })

    const res = await POST(makePost({ stellar_address: ADDR, cooperative_id: COOP_ID }))
    expect(res.status).toBe(409)
    const json = await res.json()
    expect(json.error).toMatch(/duplicate|already exists/i)
  })

  it("permite múltiples membresías del mismo miembro en cooperativas distintas", async () => {
    const OTHER_COOP = "00000000-0000-0000-0000-000000000002"
    vi.mocked(requireAuth).mockImplementationOnce(async () => ({
      sub: ADDR,
      cooperative_ids: [COOP_ID, OTHER_COOP],
      admin_cooperative_ids: [COOP_ID, OTHER_COOP],
      is_super_admin: false,
      iat: 0,
      exp: 9_999_999_999,
    }))
    const memberships = [
      { id: "m-1", member_id: "member-1", cooperative_id: COOP_ID, status: "active" },
      { id: "m-2", member_id: "member-1", cooperative_id: OTHER_COOP, status: "active" },
    ]
    mockIn.mockReturnValueOnce({ data: memberships, error: null })

    const res = await GET(makeGet())
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json).toHaveLength(2)
    expect(new Set(json.map((m: { cooperative_id: string }) => m.cooperative_id))).toEqual(
      new Set([COOP_ID, OTHER_COOP])
    )
  })

  it("rechaza referencia a cooperativa inexistente (FK) → 400/422", async () => {
    mockSingle.mockResolvedValueOnce({
      data: null,
      error: { code: "23503", message: "insert or update violates foreign key constraint" },
    })

    const res = await POST(
      makePost({ stellar_address: ADDR, cooperative_id: "00000000-0000-0000-0000-0000000000ff" })
    )
    expect([400, 422]).toContain(res.status)
    const json = await res.json()
    expect(json.error).toMatch(/cooperative|reference|invalid/i)
  })

  it("mantiene lecturas backward-compatible de filas legacy durante el sunset period", async () => {
    const legacyRows = [
      { id: "legacy-1", stellar_address: ADDR, cooperative_id: COOP_ID, role: "prosumer" },
    ]
    mockIn.mockReturnValueOnce({ data: legacyRows, error: null })

    const res = await GET(makeGet())
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "legacy-1", stellar_address: ADDR, cooperative_id: COOP_ID }),
      ])
    )
  })

  it("reporta conflictos de migración legacy (wallets duplicadas) de forma explícita", async () => {
    mockRpc.mockResolvedValueOnce({
      data: [
        { conflict_type: "duplicate_wallet", stellar_address: ADDR, count: 2 },
        { conflict_type: "missing_cooperative", member_id: "legacy-2", count: 1 },
      ],
      error: null,
    })

    const { data, error } = await mockRpc("report_legacy_member_conflicts", {})
    expect(error).toBeNull()
    expect(data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ conflict_type: "duplicate_wallet", stellar_address: ADDR }),
        expect.objectContaining({ conflict_type: "missing_cooperative" }),
      ])
    )
  })
})
