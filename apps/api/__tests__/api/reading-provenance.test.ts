/**
 * Tests for Issue #7 — reading source and verification provenance.
 * Validates that unverified operational data cannot enter crediting workflows,
 * and that state transitions are enforced.
 */
import { describe, it, expect } from "vitest"
import {
  isAuthoritativeSource,
  isVerifiedForCrediting,
  assertVerifiedForCrediting,
  assertValidStateTransition,
  ProvenanceError,
  type ReadingSourceType,
  type VerificationState,
} from "@/lib/domain/reading-provenance"
import {
  normalizeReadingTimestamp,
  describeQuarantineReason,
  type QuarantineReasonCode,
} from "@/lib/domain/reading-timestamp"

// ── isAuthoritativeSource ─────────────────────────────────────

describe("isAuthoritativeSource", () => {
  const cases: Array<[ReadingSourceType, boolean]> = [
    ["distributor_meter", true],
    ["inverter", false],
    ["scada", false],
    ["manual", false],
  ]

  for (const [sourceType, expected] of cases) {
    it(`${sourceType} → ${expected}`, () => {
      expect(isAuthoritativeSource(sourceType)).toBe(expected)
    })
  }
})

// ── isVerifiedForCrediting ────────────────────────────────────

describe("isVerifiedForCrediting", () => {
  const cases: Array<[ReadingSourceType, VerificationState, boolean]> = [
    ["distributor_meter", "pending",   false],
    ["distributor_meter", "verified",  true],
    ["distributor_meter", "rejected",  false],
    ["distributor_meter", "corrected", false],
    ["inverter",          "pending",   false],
    ["inverter",          "verified",  true],
    ["scada",             "pending",   false],
    ["scada",             "verified",  true],
    ["manual",            "pending",   false],
    ["manual",            "verified",  true],
  ]

  for (const [sourceType, state, expected] of cases) {
    it(`source_type=${sourceType}, state=${state} → ${expected}`, () => {
      expect(isVerifiedForCrediting({ source_type: sourceType, verification_state: state })).toBe(expected)
    })
  }
})

// ── assertVerifiedForCrediting ────────────────────────────────

describe("assertVerifiedForCrediting", () => {
  it("does not throw for verified readings", () => {
    expect(() =>
      assertVerifiedForCrediting({ source_type: "distributor_meter", verification_state: "verified" })
    ).not.toThrow()
  })

  it("throws for pending inverter readings", () => {
    expect(() =>
      assertVerifiedForCrediting({ source_type: "inverter", verification_state: "pending", id: "r-1" })
    ).toThrow(ProvenanceError)
  })

  it("throws for pending distributor_meter readings (not yet verified)", () => {
    expect(() =>
      assertVerifiedForCrediting({ source_type: "distributor_meter", verification_state: "pending" })
    ).toThrow(/Only verified readings may enter crediting workflows/)
  })

  it("throws for rejected readings", () => {
    expect(() =>
      assertVerifiedForCrediting({ source_type: "manual", verification_state: "rejected" })
    ).toThrow(ProvenanceError)
  })

  it("includes the reading id in the error message when provided", () => {
    expect(() =>
      assertVerifiedForCrediting({ source_type: "scada", verification_state: "pending", id: "reading-xyz" })
    ).toThrow(/reading-xyz/)
  })
})

// ── assertValidStateTransition ────────────────────────────────

describe("assertValidStateTransition", () => {
  const validTransitions: Array<[VerificationState, VerificationState]> = [
    ["pending",  "verified"],
    ["pending",  "rejected"],
    ["verified", "corrected"],
  ]

  for (const [from, to] of validTransitions) {
    it(`${from} → ${to} is permitted`, () => {
      expect(() => assertValidStateTransition(from, to)).not.toThrow()
    })
  }

  const invalidTransitions: Array<[VerificationState, VerificationState]> = [
    ["verified",  "pending"],
    ["rejected",  "verified"],
    ["corrected", "pending"],
    ["corrected", "verified"],
    ["pending",   "corrected"],
    ["rejected",  "corrected"],
  ]

  for (const [from, to] of invalidTransitions) {
    it(`${from} → ${to} is rejected`, () => {
      expect(() => assertValidStateTransition(from, to)).toThrow(ProvenanceError)
    })
  }
})

// ── normalizeReadingTimestamp ─────────────────────────────────

describe("normalizeReadingTimestamp", () => {
  it("normalizes a positive-offset timestamp to UTC and retains the source value", () => {
    const result = normalizeReadingTimestamp("2025-03-01T10:00:00+02:00")
    expect(result.utcTimestamp).toBe("2025-03-01T08:00:00.000Z")
    expect(result.sourceTimestamp).toBe("2025-03-01T10:00:00+02:00")
    expect(result.sourceOffsetMinutes).toBe(120)
  })

  it("normalizes a negative-offset timestamp to UTC and retains the source value", () => {
    const result = normalizeReadingTimestamp("2025-03-01T03:00:00-05:00")
    expect(result.utcTimestamp).toBe("2025-03-01T08:00:00.000Z")
    expect(result.sourceTimestamp).toBe("2025-03-01T03:00:00-05:00")
    expect(result.sourceOffsetMinutes).toBe(-300)
  })

  it("treats a trailing Z as a zero offset", () => {
    const result = normalizeReadingTimestamp("2025-03-01T08:00:00Z")
    expect(result.utcTimestamp).toBe("2025-03-01T08:00:00.000Z")
    expect(result.sourceOffsetMinutes).toBe(0)
  })

  it("handles the spring-forward daylight-saving transition without shifting the instant", () => {
    // Europe/Berlin: 02:00 local does not exist on 2025-03-30; 03:00+02:00 is 01:00Z.
    const before = normalizeReadingTimestamp("2025-03-30T01:30:00+01:00")
    const after = normalizeReadingTimestamp("2025-03-30T03:30:00+02:00")
    expect(before.utcTimestamp).toBe("2025-03-30T00:30:00.000Z")
    expect(after.utcTimestamp).toBe("2025-03-30T01:30:00.000Z")
    expect(after.sourceOffsetMinutes).toBe(120)
  })

  it("handles the fall-back daylight-saving transition and keeps both offsets distinct", () => {
    // Europe/Berlin: 02:30 local occurs twice on 2025-10-26.
    const first = normalizeReadingTimestamp("2025-10-26T02:30:00+02:00")
    const second = normalizeReadingTimestamp("2025-10-26T02:30:00+01:00")
    expect(first.utcTimestamp).toBe("2025-10-26T00:30:00.000Z")
    expect(second.utcTimestamp).toBe("2025-10-26T01:30:00.000Z")
    expect(first.sourceOffsetMinutes).toBe(120)
    expect(second.sourceOffsetMinutes).toBe(60)
  })

  it("rejects a timestamp without an explicit offset", () => {
    expect(() => normalizeReadingTimestamp("2025-03-01T08:00:00")).toThrow()
  })
})

// ── describeQuarantineReason ──────────────────────────────────

describe("describeQuarantineReason", () => {
  const codes: QuarantineReasonCode[] = [
    "future_timestamp",
    "out_of_window",
    "overlapping_interval",
    "invalid_interval",
    "missing_offset",
  ]

  for (const code of codes) {
    it(`produces an administrator-visible message for ${code}`, () => {
      const message = describeQuarantineReason(code)
      expect(typeof message).toBe("string")
      expect(message.length).toBeGreaterThan(0)
    })
  }

  it("includes the offending timestamp in the message when supplied", () => {
    const message = describeQuarantineReason("future_timestamp", {
      sourceTimestamp: "2099-01-01T00:00:00Z",
    })
    expect(message).toContain("2099-01-01T00:00:00Z")
  })
})
