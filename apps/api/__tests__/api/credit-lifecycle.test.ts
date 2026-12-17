/**
 * Tests for Issue #8 — internal credit lifecycle.
 * Covers: state machine transitions, legacy status mapping,
 * allocation computation with share provenance.
 */
import { describe, it, expect } from "vitest"
import {
  assertValidCreditTransition,
  computeAllocations,
  mapLegacyStatusToCreditState,
  CreditLifecycleError,
  type CreditState,
  type LegacyCertificateState,
} from "@/lib/domain/credit-lifecycle"
import {
  assertValidMintSourceReference,
  assertUniqueTransactionHash,
  reconcileMintEvidence,
  MintEvidenceError,
  type MintLogRecord,
  type SourceOperationKind,
} from "@/lib/domain/mint-evidence"

// ── assertValidCreditTransition ───────────────────────────────

describe("assertValidCreditTransition", () => {
  const permitted: Array<[CreditState, CreditState]> = [
    ["measured",  "validated"],
    ["measured",  "cancelled"],
    ["validated", "allocated"],
    ["validated", "cancelled"],
    ["allocated", "settled"],
    ["allocated", "cancelled"],
  ]

  for (const [from, to] of permitted) {
    it(`${from} → ${to} is permitted`, () => {
      expect(() => assertValidCreditTransition(from, to)).not.toThrow()
    })
  }

  const forbidden: Array<[CreditState, CreditState]> = [
    ["measured",  "allocated"],
    ["measured",  "settled"],
    ["validated", "measured"],
    ["allocated", "measured"],
    ["allocated", "validated"],
    ["settled",   "measured"],
    ["settled",   "validated"],
    ["cancelled", "measured"],
  ]

  for (const [from, to] of forbidden) {
    it(`${from} → ${to} is rejected`, () => {
      expect(() => assertValidCreditTransition(from, to)).toThrow(CreditLifecycleError)
    })
  }
})

// ── mapLegacyStatusToCreditState ──────────────────────────────

describe("mapLegacyStatusToCreditState", () => {
  const mapping: Array<[LegacyCertificateState, CreditState]> = [
    ["pending",   "measured"],
    ["available", "validated"],
    ["sold",      "allocated"],
    ["retired",   "settled"],
  ]

  for (const [legacy, creditState] of mapping) {
    it(`legacy "${legacy}" maps to credit state "${creditState}"`, () => {
      expect(mapLegacyStatusToCreditState(legacy)).toBe(creditState)
    })
  }
})

// ── computeAllocations ────────────────────────────────────────

describe("computeAllocations", () => {
  it("distributes kWh proportionally to share percentages", () => {
    const allocs = computeAllocations({
      credit_id: "cred-1",
      cooperative_id: "coop-1",
      total_kwh: 100,
      allocation_date: "2025-06-01",
      memberShares: [
        { member_id: "m1", share_percentage: 60, share_version_id: "sv1" },
        { member_id: "m2", share_percentage: 40, share_version_id: "sv2" },
      ],
    })

    expect(allocs).toHaveLength(2)
    expect(allocs[0]!.allocated_kwh).toBe(60)
    expect(allocs[1]!.allocated_kwh).toBe(40)
    // Sum equals total
    const sum = allocs.reduce((s, a) => s + a.allocated_kwh, 0)
    expect(Math.round(sum * 1000) / 1000).toBe(100)
  })

  it("last member absorbs rounding remainder so sum equals total", () => {
    const allocs = computeAllocations({
      credit_id: "cred-2",
      cooperative_id: "coop-1",
      total_kwh: 100,
      allocation_date: "2025-06-01",
      memberShares: [
        { member_id: "m1", share_percentage: 33.33, share_version_id: "sv1" },
        { member_id: "m2", share_percentage: 33.33, share_version_id: "sv2" },
        { member_id: "m3", share_percentage: 33.34, share_version_id: "sv3" },
      ],
    })

    const sum = allocs.reduce((s, a) => s + a.allocated_kwh, 0)
    // Allow ±1 Wh rounding
    expect(Math.abs(sum - 100)).toBeLessThanOrEqual(0.001)
  })

  it("stores share_version_id for provenance on each allocation", () => {
    const allocs = computeAllocations({
      credit_id: "cred-3",
      cooperative_id: "coop-1",
      total_kwh: 50,
      allocation_date: "2025-06-01",
      memberShares: [
        { member_id: "m1", share_percentage: 50, share_version_id: "sv-abc" },
        { member_id: "m2", share_percentage: 50, share_version_id: "sv-def" },
      ],
    })

    expect(allocs[0]!.share_version_id).toBe("sv-abc")
    expect(allocs[1]!.share_version_id).toBe("sv-def")
  })

  it("throws when no member shares are provided", () => {
    expect(() =>
      computeAllocations({
        credit_id: "cred-4",
        cooperative_id: "coop-1",
        total_kwh: 100,
        allocation_date: "2025-06-01",
        memberShares: [],
      })
    ).toThrow(CreditLifecycleError)
  })

  it("all allocations carry state='allocated'", () => {
    const allocs = computeAllocations({
      credit_id: "cred-5",
      cooperative_id: "coop-1",
      total_kwh: 10,
      allocation_date: "2025-06-01",
      memberShares: [{ member_id: "m1", share_percentage: 100, share_version_id: "sv1" }],
    })
    expect(allocs[0]!.state).toBe("allocated")
  })
})

// ── Issue #204: mint evidence referential integrity ───────────

describe("assertValidMintSourceReference", () => {
  const validKinds: SourceOperationKind[] = ["reading", "allocation", "credit"]

  for (const kind of validKinds) {
    it(`accepts a mint record referencing a ${kind} operation`, () => {
      expect(() =>
        assertValidMintSourceReference({
          source_operation_kind: kind,
          source_operation_id: `${kind}-123`,
          cooperative_id: "coop-1",
        })
      ).not.toThrow()
    })
  }

  it("rejects a mint record with no source operation reference", () => {
    expect(() =>
      assertValidMintSourceReference({
        source_operation_kind: "credit",
        source_operation_id: "",
        cooperative_id: "coop-1",
      })
    ).toThrow(MintEvidenceError)
  })

  it("rejects a mint record with an unknown source operation kind", () => {
    expect(() =>
      assertValidMintSourceReference({
        source_operation_kind: "certificate" as SourceOperationKind,
        source_operation_id: "cert-1",
        cooperative_id: "coop-1",
      })
    ).toThrow(MintEvidenceError)
  })

  it("rejects a mint record with a missing cooperative boundary", () => {
    expect(() =>
      assertValidMintSourceReference({
        source_operation_kind: "reading",
        source_operation_id: "reading-1",
        cooperative_id: "",
      })
    ).toThrow(MintEvidenceError)
  })
})

describe("assertUniqueTransactionHash", () => {
  const confirmed: MintLogRecord = {
    id: "mint-1",
    cooperative_id: "coop-1",
    source_operation_kind: "credit",
    source_operation_id: "cred-1",
    transaction_hash: "abc123",
    status: "confirmed",
  }

  it("accepts a transaction hash not present in confirmed mint history", () => {
    expect(() => assertUniqueTransactionHash("def456", [confirmed])).not.toThrow()
  })

  it("rejects a duplicate transaction hash in confirmed mint history", () => {
    expect(() => assertUniqueTransactionHash("abc123", [confirmed])).toThrow(MintEvidenceError)
  })

  it("allows reusing a hash that only appears in failed-attempt evidence", () => {
    const failed: MintLogRecord = {
      ...confirmed,
      id: "mint-2",
      transaction_hash: "failed789",
      status: "failed",
    }
    expect(() => assertUniqueTransactionHash("failed789", [confirmed, failed])).not.toThrow()
  })

  it("scopes uniqueness checks to the tenant boundary", () => {
    const otherTenant: MintLogRecord = { ...confirmed, cooperative_id: "coop-2" }
    expect(() => assertUniqueTransactionHash("abc123", [otherTenant], "coop-1")).not.toThrow()
  })
})

describe("reconcileMintEvidence", () => {
  it("reports no issues when every confirmed mint matches its credit", () => {
    const result = reconcileMintEvidence({
      mints: [
        {
          id: "mint-1",
          cooperative_id: "coop-1",
          source_operation_kind: "credit",
          source_operation_id: "cred-1",
          transaction_hash: "tx-1",
          status: "confirmed",
        },
      ],
      credits: [{ id: "cred-1", cooperative_id: "coop-1", state: "settled" }],
    })

    expect(result.orphaned).toHaveLength(0)
    expect(result.mismatched).toHaveLength(0)
  })

  it("flags a confirmed mint whose source operation does not exist", () => {
    const result = reconcileMintEvidence({
      mints: [
        {
          id: "mint-1",
          cooperative_id: "coop-1",
          source_operation_kind: "credit",
          source_operation_id: "cred-missing",
          transaction_hash: "tx-1",
          status: "confirmed",
        },
      ],
      credits: [],
    })

    expect(result.orphaned.map((m) => m.id)).toEqual(["mint-1"])
  })

  it("flags a confirmed mint whose credit belongs to another tenant", () => {
    const result = reconcileMintEvidence({
      mints: [
        {
          id: "mint-1",
          cooperative_id: "coop-1",
          source_operation_kind: "credit",
          source_operation_id: "cred-1",
          transaction_hash: "tx-1",
          status: "confirmed",
        },
      ],
      credits: [{ id: "cred-1", cooperative_id: "coop-2", state: "settled" }],
    })

    expect(result.mismatched.map((m) => m.id)).toEqual(["mint-1"])
  })

  it("ignores failed attempts when reconciling confirmed mint history", () => {
    const result = reconcileMintEvidence({
      mints: [
        {
          id: "mint-1",
          cooperative_id: "coop-1",
          source_operation_kind: "credit",
          source_operation_id: "cred-missing",
          transaction_hash: "tx-1",
          status: "failed",
        },
      ],
      credits: [],
    })

    expect(result.orphaned).toHaveLength(0)
    expect(result.mismatched).toHaveLength(0)
  })

  it("flags duplicate transaction hashes across confirmed mints", () => {
    const result = reconcileMintEvidence({
      mints: [
        {
          id: "mint-1",
          cooperative_id: "coop-1",
          source_operation_kind: "credit",
          source_operation_id: "cred-1",
          transaction_hash: "tx-dup",
          status: "confirmed",
        },
        {
          id: "mint-2",
          cooperative_id: "coop-1",
          source_operation_kind: "credit",
          source_operation_id: "cred-1",
          transaction_hash: "tx-dup",
          status: "confirmed",
        },
      ],
      credits: [{ id: "cred-1", cooperative_id: "coop-1", state: "settled" }],
    })

    expect(result.duplicateHashes).toContain("tx-dup")
  })
})
