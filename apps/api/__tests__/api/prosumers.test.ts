import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

const ADDR = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
const OTHER_ADDR = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"
const COOP_ID = "00000000-0000-0000-0000-000000000001"
const OTHER_COOP_ID = "00000000-0000-0000-0000-000000000002"

const { mockSingle, mockOrder, mockIn, mockFrom, mockRequireAuth } = vi.hoisted(() => {
  const mockSingle = vi.fn()
  const mockIn = vi.fn(() => ({ data: [], error: null }))
  const mockOrder = vi.fn(() => ({ data: [], error: null, in: mockIn }))
  const mockSelect = vi.fn(() => ({ single: mockSingle }))
  const mockInsert = vi.fn(() => ({ select: mockSelect }))
  const mockEq = vi.fn(() => ({ single: mockSingle }))
  const mockNot = vi.fn(() => ({ data: [], error: null }))
  const mockFrom = vi.fn(() => ({
    select: vi.fn((cols?: string) => {
      if (cols === "*") return { order: mockOrder, not: mockNot }
      return { eq: mockEq }
    }),
    insert: mockInsert,
  }))
  const mockRequireAuth = vi.fn(async () => ({
    sub: ADDR,
    cooperative_ids: [COOP_ID],
    admin_cooperative_ids: [COOP_ID],
  }))
  return { mockSingle, mockOrder, mockIn, mockFrom, mockRequireAuth }
})

vi.mock("@/lib/supabase", () => ({
  supabase: { from: mockFrom },
}))

vi.mock("@/lib/auth/middleware", () => ({
  requireAuth: mockRequireAuth,
  requireAdmin: vi.fn(async () => ({
    sub: ADDR,
    cooperative_ids: [COOP_ID],
    admin_cooperative_ids: [COOP_ID],
  })),
  isSession: vi.fn(() => true),
}))

import { POST, GET } from "@/app/api/prosumers/route"

function makeRequest(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/prosumers", {
    method: "POST",
    body: JSON.stringify(body),
  })
}

describe("POST /api/prosumers", () => {
  beforeEach(() => vi.clearAllMocks())

  it("rechaza sin campos requeridos → 400", async () => {
    const res = await POST(makeRequest({ name: "Test" }))
    expect(res.status).toBe(400)
    const json = await res.json()
    expect(json.error).toMatch(/Validation failed/)
  })

  it("crea prosumidor válido → 201", async () => {
    const fakeProsumer = {
      id: "uuid-1",
      stellar_address: ADDR,
      name: "Test",
      panel_capacity_kw: 3.5,
    }
    mockSingle.mockResolvedValueOnce({ data: fakeProsumer, error: null })

    const res = await POST(
      makeRequest({ stellar_address: ADDR, cooperative_id: COOP_ID, name: "Test", panel_capacity_kw: 3.5 })
    )
    expect(res.status).toBe(201)
    const json = await res.json()
    expect(json.stellar_address).toBe(ADDR)
  })
})

describe("GET /api/prosumers", () => {
  beforeEach(() => vi.clearAllMocks())

  it("lista prosumidores scoped a cooperativa", async () => {
    const fakeProsumers = [
      { id: "1", stellar_address: ADDR, name: "A" },
    ]
    mockIn.mockReturnValueOnce({ data: fakeProsumers, error: null })

    const res = await GET(new NextRequest("http://localhost/api/prosumers"))
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json).toHaveLength(1)
  })

  it("mantiene lectura backward-compatible de filas legacy (sin member_id)", async () => {
    const legacyRows = [
      { id: "legacy-1", stellar_address: ADDR, name: "Legacy", cooperative_id: COOP_ID },
    ]
    mockIn.mockReturnValueOnce({ data: legacyRows, error: null })

    const res = await GET(new NextRequest("http://localhost/api/prosumers"))
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json).toHaveLength(1)
    expect(json[0].stellar_address).toBe(ADDR)
    expect(json[0].member_id).toBeUndefined()
  })

  it("aísla tenant: solo consulta cooperativas de la sesión", async () => {
    mockIn.mockReturnValueOnce({ data: [], error: null })

    const res = await GET(new NextRequest("http://localhost/api/prosumers"))
    expect(res.status).toBe(200)
    expect(mockIn).toHaveBeenCalledWith("cooperative_id", [COOP_ID])
    expect(mockIn).not.toHaveBeenCalledWith("cooperative_id", [OTHER_COOP_ID])
  })

  it("rechaza acceso cross-tenant cuando la sesión no incluye la cooperativa", async () => {
    mockRequireAuth.mockResolvedValueOnce({
      sub: OTHER_ADDR,
      cooperative_ids: [OTHER_COOP_ID],
      admin_cooperative_ids: [OTHER_COOP_ID],
    })
    mockIn.mockReturnValueOnce({ data: [], error: null })

    const res = await GET(new NextRequest("http://localhost/api/prosumers"))
    expect(res.status).toBe(200)
    expect(mockIn).toHaveBeenCalledWith("cooperative_id", [OTHER_COOP_ID])
    expect(mockIn).not.toHaveBeenCalledWith("cooperative_id", [COOP_ID])
  })
})

describe("#205 migración de prosumers legacy", () => {
  beforeEach(() => vi.clearAllMocks())

  it("reporta conflicto por wallet duplicada en la misma cooperativa", async () => {
    const { detectMigrationConflicts } = await import("@/lib/members/migration")
    const conflicts = detectMigrationConflicts([
      { id: "p1", stellar_address: ADDR, cooperative_id: COOP_ID },
      { id: "p2", stellar_address: ADDR, cooperative_id: COOP_ID },
    ])
    expect(conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "duplicate_wallet", cooperative_id: COOP_ID, wallet: ADDR }),
      ])
    )
  })

  it("reporta conflicto por referencia de cooperativa faltante", async () => {
    const { detectMigrationConflicts } = await import("@/lib/members/migration")
    const conflicts = detectMigrationConflicts([
      { id: "p3", stellar_address: ADDR, cooperative_id: null },
    ])
    expect(conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "missing_cooperative", prosumer_id: "p3" }),
      ])
    )
  })

  it("permite múltiples membresías del mismo wallet en cooperativas distintas sin conflicto", async () => {
    const { detectMigrationConflicts } = await import("@/lib/members/migration")
    const conflicts = detectMigrationConflicts([
      { id: "p4", stellar_address: ADDR, cooperative_id: COOP_ID },
      { id: "p5", stellar_address: ADDR, cooperative_id: OTHER_COOP_ID },
    ])
    expect(conflicts).toHaveLength(0)
  })
})
