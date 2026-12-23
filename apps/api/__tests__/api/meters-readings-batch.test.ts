/**
 * Tests for issues #13, #14, #15, and #173:
 * per-item validation, timestamp/interval integrity, energy bounds, and
 * partial vs all-or-nothing batch outcomes.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

const h = vi.hoisted(() => {
  const ADDR = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
  const COOP_ID = "00000000-0000-0000-0000-000000000001"
  const OTHER_COOP_ID = "00000000-0000-0000-0000-000000000002"
  const METER_ID = "00000000-0000-0000-0000-000000000004"
  const MEMBER_ID = "00000000-0000-0000-0000-000000000009"

  const defaultSession = {
    sub: ADDR,
    stellar_address: ADDR,
    cooperative_ids: [COOP_ID],
    admin_cooperative_ids: [COOP_ID],
  }

  const state = {
    session: { ...defaultSession } as Record<string, unknown>,
    meterResult: { data: null as unknown, error: null as unknown },
    existingQueue: [] as unknown[][],
    overlapRows: [] as unknown[],
    insertQueue: [] as Array<{ data: unknown; error: unknown }>,
    inserts: [] as Array<Record<string, unknown>>,
    quarantineRows: [] as Array<Record<string, unknown>>,
    quarantineError: null as unknown,
  }

  const from = vi.fn((table: string) => {
    if (table === "meters") {
      const q: Record<string, unknown> = {}
      q.eq = vi.fn(() => q)
      q.single = vi.fn(async () => state.meterResult)
      return { select: vi.fn(() => q) }
    }

    if (table === "reading_quarantine") {
      return {
        insert: vi.fn(async (row: Record<string, unknown>) => {
          state.quarantineRows.push(row)
          return { error: state.quarantineError }
        }),
      }
    }

    return {
      select: vi.fn((columns: string) => {
        const q: Record<string, unknown> = {}
        q.eq = vi.fn(() => q)
        q.limit = vi.fn(async () => {
          if (columns.includes("interval_start")) {
            return { data: state.overlapRows, error: null }
          }
          const rows = state.existingQueue.length > 0 ? state.existingQueue.shift()! : []
          return { data: rows, error: null }
        })
        return q
      }),
      insert: vi.fn((row: Record<string, unknown>) => {
        state.inserts.push(row)
        const insertIndex = state.inserts.length - 1
        const result = state.insertQueue.length > 0
          ? state.insertQueue.shift()!
          : { data: { id: `r-${insertIndex}` }, error: null }
        return {
          select: vi.fn(() => ({
            single: vi.fn(async () => result),
          })),
        }
      }),
    }
  })

  return {
    state,
    from,
    defaultSession,
    ADDR,
    COOP_ID,
    OTHER_COOP_ID,
    METER_ID,
    MEMBER_ID,
  }
})

const { ADDR, COOP_ID, OTHER_COOP_ID, METER_ID, MEMBER_ID } = h

vi.mock("@/lib/supabase", () => ({
  supabase: { from: h.from },
}))

vi.mock("@/lib/auth/middleware", () => ({
  requireAuth: vi.fn(async () => h.state.session),
  isSession: vi.fn(() => true),
}))

import { POST } from "@/app/api/meters/readings/route"

function makeRequest(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/meters/readings", {
    method: "POST",
    body: JSON.stringify(body),
  })
}

function activeMeter(overrides: Record<string, unknown> = {}) {
  return {
    id: METER_ID,
    cooperative_id: COOP_ID,
    status: "active",
    capacity_kw: 10,
    member_id: MEMBER_ID,
    ...overrides,
  }
}

/** Queue rows returned by the next findExistingReading query. */
function queueExisting(...rows: unknown[]) {
  h.state.existingQueue.push(rows)
}

function queueInsert(id: string) {
  h.state.insertQueue.push({ data: { id }, error: null })
}

beforeEach(() => {
  vi.clearAllMocks()
  h.state.session = { ...h.defaultSession }
  h.state.meterResult = { data: activeMeter(), error: null }
  h.state.existingQueue = []
  h.state.overlapRows = []
  h.state.insertQueue = []
  h.state.inserts = []
  h.state.quarantineRows = []
  h.state.quarantineError = null
})

describe("POST /api/meters/readings — request-level contract", () => {
  it("rejects missing meter_id → 400", async () => {
    const res = await POST(makeRequest({ readings: [{ kwh_injected: 1 }] }))
    expect(res.status).toBe(400)
    const json = await res.json()
    expect(json.error).toBe("invalid_meter")
  })

  it("rejects empty readings array → 400", async () => {
    const res = await POST(makeRequest({ meter_id: METER_ID, readings: [] }))
    expect(res.status).toBe(400)
    const json = await res.json()
    expect(json.error).toBe("invalid_readings")
  })

  it("rejects unknown acceptance_mode → 400 with supported modes", async () => {
    const res = await POST(
      makeRequest({
        meter_id: METER_ID,
        acceptance_mode: "atomic",
        readings: [{ kwh_injected: 1, reading_timestamp: "2025-01-01T12:00:00Z" }],
      })
    )
    expect(res.status).toBe(400)
    const json = await res.json()
    expect(json.error).toBe("invalid_acceptance_mode")
    expect(json.supported_acceptance_modes).toEqual(["partial", "all_or_nothing"])
  })

  it("rejects meter not found → 404", async () => {
    h.state.meterResult = { data: null, error: { message: "not found" } }
    const res = await POST(
      makeRequest({
        meter_id: METER_ID,
        readings: [{ kwh_injected: 1, reading_timestamp: "2025-01-01T12:00:00Z" }],
      })
    )
    expect(res.status).toBe(404)
    const json = await res.json()
    expect(json.error).toBe("meter_not_found")
  })

  it("rejects inactive meter → 400 with meter_inactive code", async () => {
    h.state.meterResult = { data: activeMeter({ status: "maintenance" }), error: null }
    const res = await POST(
      makeRequest({
        meter_id: METER_ID,
        readings: [{ kwh_injected: 1, reading_timestamp: "2025-01-01T12:00:00Z" }],
      })
    )
    expect(res.status).toBe(400)
    const json = await res.json()
    expect(json.code).toBe("meter_inactive")
    expect(json.error).toMatch(/maintenance/)
  })

  it("rejects a caller outside the meter's cooperative → 403", async () => {
    h.state.session = {
      ...h.defaultSession,
      cooperative_ids: [OTHER_COOP_ID],
      admin_cooperative_ids: [OTHER_COOP_ID],
    }
    const res = await POST(
      makeRequest({
        meter_id: METER_ID,
        readings: [{ kwh_injected: 1, reading_timestamp: "2025-01-01T12:00:00Z" }],
      })
    )
    expect(res.status).toBe(403)
    const json = await res.json()
    expect(json.error).toBe("access_denied")
    expect(h.state.inserts).toHaveLength(0)
  })
})

describe("POST /api/meters/readings — per-item outcomes (#13/#173)", () => {
  it("reports stable index and source_event_id outcomes for a mixed-validity batch", async () => {
    queueInsert("r-created-0")
    queueInsert("r-created-2")

    const res = await POST(
      makeRequest({
        schema_version: "v2",
        meter_id: METER_ID,
        readings: [
          {
            kwh_injected: 1.5,
            reading_timestamp: "2025-01-01T10:00:00Z",
            source_event_id: "evt-0",
          },
          {
            reading_timestamp: "2025-01-01T10:15:00Z",
            source_event_id: "evt-1",
          },
          {
            kwh_injected: 2.0,
            reading_timestamp: "2025-01-01T10:15:00Z",
            source_event_id: "evt-2",
          },
          {
            kwh_injected: 1.0,
            reading_timestamp: "not-a-date",
            source_event_id: "evt-3",
          },
        ],
      })
    )

    expect(res.status).toBe(201)
    const json = await res.json()
    expect(json.schema_version).toBe("v2")
    expect(json.acceptance_mode).toBe("partial")
    expect(json.persisted).toBe(true)
    expect(json.summary).toMatchObject({
      total: 4,
      accepted: 2,
      created: 2,
      duplicates: 0,
      conflicts: 0,
      quarantined: 1,
      rejected: 1,
      partial: true,
    })

    expect(json.outcomes).toHaveLength(4)
    expect(json.outcomes[0]).toMatchObject({
      index: 0,
      source_event_id: "evt-0",
      status: "created",
      reading_id: "r-created-0",
    })
    expect(json.outcomes[1]).toMatchObject({
      index: 1,
      source_event_id: "evt-1",
      status: "rejected",
      reading_id: null,
    })
    expect(json.outcomes[1].errors).toContain("kwh_injected or kwh_generated required")
    expect(json.outcomes[2]).toMatchObject({
      index: 2,
      source_event_id: "evt-2",
      status: "created",
      reading_id: "r-created-2",
    })
    expect(json.outcomes[3]).toMatchObject({
      index: 3,
      source_event_id: "evt-3",
      status: "quarantined",
      reading_id: null,
      reason: "invalid_timestamp",
    })
    expect(json.outcomes[3].quarantine_id).toEqual(expect.any(String))

    // Persisted records match exactly the created outcomes.
    expect(h.state.inserts).toHaveLength(2)
    expect(h.state.inserts[0]).toMatchObject({
      meter_id: METER_ID,
      cooperative_id: COOP_ID,
      kwh_generated: 1.5,
      kwh_injected: 1.5,
      reading_timestamp: "2025-01-01T10:00:00.000Z",
      source_event_id: "evt-0",
    })
    expect(h.state.inserts[1]).toMatchObject({
      meter_id: METER_ID,
      cooperative_id: COOP_ID,
      kwh_generated: 2.0,
      kwh_injected: 2.0,
      reading_timestamp: "2025-01-01T10:15:00.000Z",
      source_event_id: "evt-2",
    })

    // Quarantine retains the rejected sample as evidence.
    expect(h.state.quarantineRows).toHaveLength(1)
    expect(h.state.quarantineRows[0]).toMatchObject({
      meter_id: METER_ID,
      cooperative_id: COOP_ID,
      member_id: MEMBER_ID,
      reason_code: "timestamp_unparseable",
      schema_version: "v2",
      source_event_id: "evt-3",
      status: "quarantined",
    })
    expect(h.state.quarantineRows[0].payload).toMatchObject({
      source_event_id: "evt-3",
      reading_timestamp: "not-a-date",
    })
  })

  it("returns 201 with no writes when every sample is invalid in partial mode", async () => {
    const res = await POST(
      makeRequest({
        meter_id: METER_ID,
        readings: [
          { reading_timestamp: "2025-01-01T12:00:00Z" },
          { reading_timestamp: "2025-01-01T12:15:00Z" },
        ],
      })
    )
    expect(res.status).toBe(201)
    const json = await res.json()
    expect(json.persisted).toBe(false)
    expect(json.summary).toMatchObject({
      total: 2,
      accepted: 0,
      created: 0,
      rejected: 2,
      partial: false,
    })
    expect(json.outcomes.map((o: { index: number }) => o.index)).toEqual([0, 1])
    expect(h.state.inserts).toHaveLength(0)
  })

  it("supports all_or_nothing: a single invalid sample prevents all writes → 422", async () => {
    const res = await POST(
      makeRequest({
        meter_id: METER_ID,
        acceptance_mode: "all_or_nothing",
        readings: [
          { kwh_injected: 1.5, reading_timestamp: "2025-01-01T12:00:00Z" },
          { reading_timestamp: "2025-01-01T12:15:00Z" },
        ],
      })
    )
    expect(res.status).toBe(422)
    const json = await res.json()
    expect(json.acceptance_mode).toBe("all_or_nothing")
    expect(json.persisted).toBe(false)
    expect(json.summary.total).toBe(2)
    expect(json.summary.created).toBe(0)
    expect(json.outcomes[0]).toMatchObject({
      index: 0,
      status: "rejected",
      reading_id: null,
      error: "Not persisted: another sample in this batch failed validation",
    })
    expect(json.outcomes[1].index).toBe(1)
    expect(json.outcomes[1].errors).toContain("kwh_injected or kwh_generated required")
    expect(h.state.inserts).toHaveLength(0)
    expect(h.state.quarantineRows).toHaveLength(0)
  })

  it("supports all_or_nothing: a conflict with stored evidence aborts before writes → 422", async () => {
    queueExisting({
      id: "r-stored",
      kwh_generated: 1.0,
      reading_timestamp: "2025-01-01T10:00:00.000Z",
    })
    const res = await POST(
      makeRequest({
        schema_version: "v2",
        meter_id: METER_ID,
        acceptance_mode: "all_or_nothing",
        readings: [
          {
            kwh_injected: 2.0,
            reading_timestamp: "2025-01-01T10:00:00Z",
            source_event_id: "evt-conflict",
          },
          {
            kwh_injected: 1.0,
            reading_timestamp: "2025-01-01T10:15:00Z",
            source_event_id: "evt-ok",
          },
        ],
      })
    )
    expect(res.status).toBe(422)
    const json = await res.json()
    expect(json.persisted).toBe(false)
    expect(json.outcomes[0]).toMatchObject({
      index: 0,
      source_event_id: "evt-conflict",
      status: "conflict",
      existing_id: "r-stored",
    })
    expect(json.outcomes[1]).toMatchObject({
      index: 1,
      status: "rejected",
      reading_id: null,
    })
    expect(h.state.inserts).toHaveLength(0)
    expect(h.state.quarantineRows).toHaveLength(0)
  })

  it("all_or_nothing commits when every sample is valid", async () => {
    queueInsert("r-a")
    queueInsert("r-b")
    const res = await POST(
      makeRequest({
        meter_id: METER_ID,
        acceptance_mode: "all_or_nothing",
        readings: [
          { kwh_injected: 1.0, reading_timestamp: "2025-01-01T12:00:00Z" },
          { kwh_injected: 2.0, reading_timestamp: "2025-01-01T12:15:00Z" },
        ],
      })
    )
    expect(res.status).toBe(201)
    const json = await res.json()
    expect(json.persisted).toBe(true)
    expect(json.summary.created).toBe(2)
    expect(json.outcomes.map((o: { reading_id: string }) => o.reading_id)).toEqual([
      "r-a",
      "r-b",
    ])
    expect(h.state.inserts).toHaveLength(2)
  })
})

describe("POST /api/meters/readings — idempotency and atomic commit (#12/#173)", () => {
  it("commits a reading with its idempotency key and resolves replay to duplicate", async () => {
    const payload = {
      schema_version: "v2",
      meter_id: METER_ID,
      readings: [
        {
          kwh_injected: 1.5,
          reading_timestamp: "2025-01-01T10:00:00Z",
          source_event_id: "evt-replay",
        },
      ],
    }

    queueInsert("r-stored")
    const first = await POST(makeRequest(payload))
    expect(first.status).toBe(201)
    expect((await first.json()).outcomes[0]).toMatchObject({
      status: "created",
      reading_id: "r-stored",
    })
    expect(h.state.inserts).toHaveLength(1)
    expect(h.state.inserts[0].ingestion_idempotency_key).toBe(
      `${METER_ID}:evt-replay:15`
    )

    queueExisting({
      id: "r-stored",
      kwh_generated: 1.5,
      reading_timestamp: "2025-01-01T10:00:00.000Z",
    })
    const replay = await POST(makeRequest(payload))
    expect(replay.status).toBe(201)
    const replayJson = await replay.json()
    expect(replayJson.persisted).toBe(true)
    expect(replayJson.summary).toMatchObject({
      accepted: 1,
      created: 0,
      duplicates: 1,
      partial: false,
    })
    expect(replayJson.outcomes[0]).toMatchObject({
      status: "duplicate",
      reading_id: "r-stored",
      existing_id: "r-stored",
    })
    expect(h.state.inserts).toHaveLength(1)
  })

  it("reports a value conflict without overwriting evidence", async () => {
    queueExisting({
      id: "r-stored",
      kwh_generated: 1.0,
      reading_timestamp: "2025-01-01T10:00:00.000Z",
    })
    const res = await POST(
      makeRequest({
        schema_version: "v2",
        meter_id: METER_ID,
        readings: [
          {
            kwh_injected: 2.0,
            reading_timestamp: "2025-01-01T10:00:00Z",
            source_event_id: "evt-conflict",
          },
        ],
      })
    )
    expect(res.status).toBe(201)
    const json = await res.json()
    expect(json.persisted).toBe(false)
    expect(json.summary.conflicts).toBe(1)
    expect(json.outcomes[0]).toMatchObject({
      status: "conflict",
      reading_id: null,
      existing_id: "r-stored",
    })
    expect(json.outcomes[0].error).toMatch(/Submit a correction/)
    expect(h.state.inserts).toHaveLength(0)
    expect(h.state.quarantineRows).toHaveLength(0)
  })

  it("resolves a unique-key race to the stored row instead of failing the item", async () => {
    queueExisting()
    queueExisting({
      id: "r-winner",
      kwh_generated: 1.5,
      reading_timestamp: "2025-01-01T10:00:00.000Z",
    })
    h.state.insertQueue.push({
      data: null,
      error: { code: "23505", message: "duplicate key value violates unique constraint" },
    })

    const res = await POST(
      makeRequest({
        schema_version: "v2",
        meter_id: METER_ID,
        readings: [
          {
            kwh_injected: 1.5,
            reading_timestamp: "2025-01-01T10:00:00Z",
            source_event_id: "evt-race",
          },
        ],
      })
    )
    expect(res.status).toBe(201)
    const json = await res.json()
    expect(json.summary).toMatchObject({
      created: 0,
      duplicates: 1,
      conflicts: 0,
    })
    expect(json.outcomes[0]).toMatchObject({
      status: "duplicate",
      reading_id: "r-winner",
      existing_id: "r-winner",
    })
    expect(h.state.inserts).toHaveLength(1)
  })

  it("reports a unique-key race with a different value as a conflict", async () => {
    queueExisting()
    queueExisting({
      id: "r-winner",
      kwh_generated: 1.0,
      reading_timestamp: "2025-01-01T10:00:00.000Z",
    })
    h.state.insertQueue.push({
      data: null,
      error: { code: "23505", message: "duplicate key value violates unique constraint" },
    })

    const res = await POST(
      makeRequest({
        schema_version: "v2",
        meter_id: METER_ID,
        readings: [
          {
            kwh_injected: 1.5,
            reading_timestamp: "2025-01-01T10:00:00Z",
            source_event_id: "evt-race-conflict",
          },
        ],
      })
    )
    const json = await res.json()
    expect(json.summary.conflicts).toBe(1)
    expect(json.outcomes[0]).toMatchObject({
      status: "conflict",
      existing_id: "r-winner",
    })
  })
})

describe("POST /api/meters/readings — timestamp integrity (#14)", () => {
  it("quarantines a future timestamp per item with a visible reason", async () => {
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
    const res = await POST(
      makeRequest({
        meter_id: METER_ID,
        readings: [{ kwh_injected: 1.5, reading_timestamp: future }],
      })
    )
    expect(res.status).toBe(201)
    const json = await res.json()
    expect(json.persisted).toBe(false)
    expect(json.summary).toMatchObject({ created: 0, quarantined: 1 })
    expect(json.outcomes[0]).toMatchObject({
      index: 0,
      status: "quarantined",
      reason: "timestamp_in_future",
    })
    expect(json.outcomes[0].error).toMatch(/future/)
    expect(h.state.quarantineRows[0]).toMatchObject({
      reason_code: "out_of_window_future",
    })
    expect(h.state.inserts).toHaveLength(0)
  })

  it("quarantines a duplicate timestamp within the same batch", async () => {
    queueInsert("r-first")
    const ts = "2025-03-10T10:00:00Z"
    const res = await POST(
      makeRequest({
        meter_id: METER_ID,
        readings: [
          { kwh_injected: 1.5, reading_timestamp: ts },
          { kwh_injected: 2.0, reading_timestamp: ts },
        ],
      })
    )
    expect(res.status).toBe(201)
    const json = await res.json()
    expect(json.summary).toMatchObject({
      created: 1,
      quarantined: 1,
      partial: true,
    })
    expect(json.outcomes[0]).toMatchObject({ index: 0, status: "created" })
    expect(json.outcomes[1]).toMatchObject({
      index: 1,
      status: "quarantined",
      reason: "overlapping_interval",
    })
    expect(json.outcomes[1].error).toMatch(/overlaps reading at index 0/i)
    expect(h.state.quarantineRows[0]).toMatchObject({
      reason_code: "interval_overlap",
    })
  })

  it("normalizes offset-aware timestamps to UTC and preserves source provenance", async () => {
    queueInsert("r-normalized")
    const sourceTs = "2025-06-15T09:00:00-03:00"
    const res = await POST(
      makeRequest({
        schema_version: "v2",
        meter_id: METER_ID,
        readings: [
          {
            kwh_injected: 1.5,
            reading_timestamp: sourceTs,
            interval_minutes: 15,
            source_event_id: "evt-norm",
            source_metadata: { firmware: "2.1.0", protocol: "DLMS" },
          },
        ],
      })
    )
    expect(res.status).toBe(201)
    const json = await res.json()
    expect(json.outcomes[0].status).toBe("created")
    expect(h.state.inserts).toHaveLength(1)
    expect(h.state.inserts[0]).toMatchObject({
      reading_timestamp: "2025-06-15T12:00:00.000Z",
      source_timestamp: sourceTs,
      source_offset_minutes: -180,
      interval_start: "2025-06-15T12:00:00.000Z",
      interval_end: "2025-06-15T12:15:00.000Z",
      interval_minutes: 15,
      schema_version: "v2",
      source_event_id: "evt-norm",
      source_metadata: { firmware: "2.1.0", protocol: "DLMS" },
    })
  })

  it("quarantines an invalid ISO timestamp per item", async () => {
    const res = await POST(
      makeRequest({
        meter_id: METER_ID,
        readings: [{ kwh_injected: 1.5, reading_timestamp: "not-a-date" }],
      })
    )
    const json = await res.json()
    expect(json.summary.quarantined).toBe(1)
    expect(json.outcomes[0]).toMatchObject({
      status: "quarantined",
      reason: "invalid_timestamp",
    })
    expect(json.outcomes[0].error).toMatch(/valid ISO 8601/)
    expect(h.state.quarantineRows[0].reason_code).toBe("timestamp_unparseable")
  })

  it("normalizes each item independently across a DST transition", async () => {
    queueInsert("r-dst-0")
    queueInsert("r-dst-1")
    const beforeDst = "2025-03-09T01:30:00-05:00"
    const afterDst = "2025-03-09T03:30:00-04:00"

    const res = await POST(
      makeRequest({
        meter_id: METER_ID,
        readings: [
          { kwh_injected: 1.0, reading_timestamp: beforeDst },
          { kwh_injected: 1.0, reading_timestamp: afterDst },
        ],
      })
    )
    expect(res.status).toBe(201)
    const json = await res.json()
    expect(json.summary.created).toBe(2)
    expect(h.state.inserts).toHaveLength(2)
    expect(h.state.inserts[0].reading_timestamp).toBe("2025-03-09T06:30:00.000Z")
    expect(h.state.inserts[1].reading_timestamp).toBe("2025-03-09T07:30:00.000Z")
    expect(h.state.inserts[0].source_timestamp).toBe(beforeDst)
    expect(h.state.inserts[1].source_timestamp).toBe(afterDst)
    expect(h.state.inserts[0].source_offset_minutes).toBe(-300)
    expect(h.state.inserts[1].source_offset_minutes).toBe(-240)
  })

  it("quarantines an interval that overlaps stored evidence for the meter", async () => {
    queueExisting()
    h.state.overlapRows = [
      {
        id: "r-existing",
        interval_start: "2025-01-01T10:00:00Z",
        interval_end: "2025-01-01T11:00:00Z",
        reading_timestamp: "2025-01-01T10:00:00Z",
        interval_minutes: 60,
      },
    ]
    const res = await POST(
      makeRequest({
        meter_id: METER_ID,
        readings: [
          { kwh_injected: 1.0, reading_timestamp: "2025-01-01T10:30:00Z" },
        ],
      })
    )
    const json = await res.json()
    expect(json.summary.quarantined).toBe(1)
    expect(json.outcomes[0]).toMatchObject({
      status: "quarantined",
      reason: "overlapping_interval",
      existing_id: "r-existing",
    })
    expect(h.state.quarantineRows[0]).toMatchObject({
      reason_code: "interval_overlap",
    })
    expect(h.state.inserts).toHaveLength(0)
  })

  it("accepts out-of-order arrival and preserves explicit interval boundaries", async () => {
    queueInsert("r-late")
    queueInsert("r-early")

    const res = await POST(
      makeRequest({
        meter_id: METER_ID,
        readings: [
          {
            kwh_injected: 2.0,
            reading_timestamp: "2025-04-01T12:00:00Z",
            interval_start: "2025-04-01T12:00:00Z",
            interval_end: "2025-04-01T13:00:00Z",
          },
          {
            kwh_injected: 1.0,
            reading_timestamp: "2025-04-01T10:00:00Z",
            interval_end: "2025-04-01T11:00:00Z",
          },
        ],
      })
    )
    expect(res.status).toBe(201)
    const json = await res.json()
    expect(json.summary).toMatchObject({ created: 2, quarantined: 0 })
    expect(h.state.inserts).toHaveLength(2)
    expect(h.state.inserts[0]).toMatchObject({
      interval_start: "2025-04-01T12:00:00.000Z",
      interval_end: "2025-04-01T13:00:00.000Z",
      interval_minutes: 60,
    })
    expect(h.state.inserts[1]).toMatchObject({
      interval_start: "2025-04-01T10:00:00.000Z",
      interval_end: "2025-04-01T11:00:00.000Z",
      interval_minutes: 60,
    })
  })

  it("quarantines interval_end before or equal to the start", async () => {
    const res = await POST(
      makeRequest({
        meter_id: METER_ID,
        readings: [
          {
            kwh_injected: 1.5,
            reading_timestamp: "2025-04-01T10:00:00Z",
            interval_end: "2025-04-01T10:00:00Z",
          },
        ],
      })
    )
    const json = await res.json()
    expect(json.outcomes[0]).toMatchObject({
      status: "quarantined",
      reason: "invalid_interval_bounds",
    })
    expect(h.state.quarantineRows[0].reason_code).toBe("interval_invalid")
  })
})

describe("POST /api/meters/readings — energy precision and bounds (#15)", () => {
  it("quarantines negative energy with an explicit reason", async () => {
    const res = await POST(
      makeRequest({
        meter_id: METER_ID,
        readings: [{ kwh_injected: -1.5, reading_timestamp: "2025-05-01T12:00:00Z" }],
      })
    )
    const json = await res.json()
    expect(json.summary.quarantined).toBe(1)
    expect(json.outcomes[0]).toMatchObject({
      status: "quarantined",
      reason: "negative_energy",
    })
    expect(json.outcomes[0].error).toMatch(/nonnegative/i)
    expect(h.state.inserts).toHaveLength(0)
  })

  it("quarantines energy with more precision than the canonical subunit allows", async () => {
    const res = await POST(
      makeRequest({
        meter_id: METER_ID,
        readings: [{ kwh_injected: 1.23456789, reading_timestamp: "2025-05-01T12:00:00Z" }],
      })
    )
    const json = await res.json()
    expect(json.summary.quarantined).toBe(1)
    expect(json.outcomes[0]).toMatchObject({
      status: "quarantined",
      reason: "precision_exceeded",
    })
    expect(json.outcomes[0].error).toMatch(/precision|decimal|subunit/i)
    expect(h.state.inserts).toHaveLength(0)
  })

  it("quarantines energy exceeding the meter's capacity-derived bound", async () => {
    const res = await POST(
      makeRequest({
        meter_id: METER_ID,
        readings: [{ kwh_injected: 1000, reading_timestamp: "2025-05-01T12:00:00Z" }],
      })
    )
    const json = await res.json()
    expect(json.summary.quarantined).toBe(1)
    expect(json.outcomes[0]).toMatchObject({
      status: "quarantined",
      reason: "capacity_exceeded",
    })
    expect(json.outcomes[0].error).toMatch(/capacity|bound|exceed/i)
    expect(h.state.inserts).toHaveLength(0)
  })

  it("accepts zero and the capacity-derived boundary value", async () => {
    // 10 kW for 15 minutes = 2.5 kWh; +2% tolerance allows 2.55 kWh.
    queueInsert("r-zero")
    queueInsert("r-limit")
    const res = await POST(
      makeRequest({
        meter_id: METER_ID,
        readings: [
          { kwh_injected: 0, reading_timestamp: "2025-05-01T12:00:00Z" },
          { kwh_injected: 2.55, reading_timestamp: "2025-05-01T12:15:00Z" },
        ],
      })
    )
    expect(res.status).toBe(201)
    const json = await res.json()
    expect(json.summary).toMatchObject({
      accepted: 2,
      created: 2,
      quarantined: 0,
      rejected: 0,
    })
    expect(h.state.inserts).toHaveLength(2)
  })
})
