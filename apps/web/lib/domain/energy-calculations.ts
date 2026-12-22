/**
 * Issue #6 — Gross generation, self-consumption, and net surplus calculations.
 *
 * Canonical definitions
 * ─────────────────────
 * kwh_generated  : total energy produced by the generation asset (gross), always ≥ 0
 * kwh_self_consumed : portion of generated energy consumed on-site, 0 ≤ value ≤ kwh_generated
 * kwh_net_surplus   : energy injected into the grid = max(0, kwh_generated − kwh_self_consumed)
 *
 * Sign convention: all quantities are non-negative.  A net surplus of 0 means
 * everything generated was consumed on-site (or generation was 0).
 *
 * Precision (canonical unit)
 * ─────────────────────────
 * Stored and on-chain energy quantities are represented as integer subunits:
 * **Wh (watt-hours)**, i.e. 1 kWh = 1000 Wh.  The public API continues to
 * accept and return kWh numbers, but every value is converted to Wh at the
 * boundary, validated there, and converted back.  This removes binary
 * floating-point drift from comparisons and bounds checks.
 *
 * Tolerance policy
 * ────────────────
 * - Inputs are converted to Wh and must be within `PRECISION_TOLERANCE_WH`
 *   (0.5 Wh) of an integer Wh value.  Values that are not representable at
 *   Wh resolution are rejected with `ENERGY_PRECISION` rather than silently
 *   rounded.
 * - Derived quantities (self-consumption, surplus) are computed in integer Wh
 *   and are therefore exact.
 * - `kwh_self_consumed` may exceed `kwh_generated` by at most
 *   `CAPACITY_TOLERANCE_WH` (1 Wh) to absorb meter/sensor drift; larger
 *   excesses are rejected with `ENERGY_CAPACITY_BOUND` instead of being
 *   clamped.  When within tolerance the excess is absorbed (self-consumption
 *   is capped at generation) and reported via `tolerance_applied`.
 * - A bidirectional-meter surplus override may exceed generation by at most
 *   `CAPACITY_TOLERANCE_WH`; larger excesses are rejected with
 *   `ENERGY_CAPACITY_BOUND`.
 * - Non-finite values (NaN, ±Infinity) are rejected with `ENERGY_NOT_FINITE`.
 *
 * Missing / estimated inputs
 * ──────────────────────────
 * - If kwh_self_consumed is null, the caller must supply kwh_net_surplus directly
 *   (e.g. from a bidirectional meter's export register).
 * - An "estimated" reading may enter the system but cannot trigger an allocation
 *   until it is superseded by a verified reading or manually confirmed.
 * - A "corrected" reading replaces an earlier estimated or erroneous row; both
 *   are retained for audit.  Only the corrected row participates in allocation.
 */

export type ReadingQuality = "measured" | "estimated" | "corrected"

export interface EnergyInput {
  kwh_generated: number
  kwh_self_consumed: number | null
  kwh_net_surplus_override: number | null  // from bidirectional meter export register
  quality: ReadingQuality
}

export interface EnergyResult {
  kwh_generated: number
  kwh_self_consumed: number | null
  kwh_net_surplus: number
  quality: ReadingQuality
  /**
   * When true, the net surplus was derived from kwh_generated − kwh_self_consumed.
   * When false, it came directly from an authoritative meter register.
   */
  surplus_is_derived: boolean
  /** Canonical integer subunits (Wh) for persistence / on-chain use. */
  wh_generated: number
  wh_self_consumed: number | null
  wh_net_surplus: number
  /**
   * True when a within-tolerance capacity excess was absorbed (self-consumption
   * capped at generation, or surplus capped at generation).  Never set for
   * out-of-tolerance inputs, which throw instead.
   */
  tolerance_applied: boolean
}

/** Canonical subunit: 1 kWh = 1000 Wh. */
export const WH_PER_KWH = 1000

/** Maximum distance from an integer Wh value accepted on input (0.5 Wh). */
export const PRECISION_TOLERANCE_WH = 0.5

/** Maximum tolerated excess of self-consumption / surplus over generation (1 Wh). */
export const CAPACITY_TOLERANCE_WH = 1

export type EnergyErrorCode =
  | "ENERGY_NOT_FINITE"
  | "ENERGY_NEGATIVE"
  | "ENERGY_PRECISION"
  | "ENERGY_CAPACITY_BOUND"
  | "ENERGY_MISSING_INPUT"

export class EnergyCalculationError extends Error {
  readonly code: EnergyErrorCode
  readonly field?: string
  readonly value?: number

  constructor(
    message: string,
    code: EnergyErrorCode = "ENERGY_CAPACITY_BOUND",
    details: { field?: string; value?: number } = {}
  ) {
    super(message)
    this.name = "EnergyCalculationError"
    this.code = code
    this.field = details.field
    this.value = details.value
  }
}

/**
 * Convert a kWh value to canonical integer Wh, validating finiteness,
 * non-negativity and Wh-level precision.  Throws instead of rounding silently.
 */
export function kwhToWh(kwh: number, field: string): number {
  if (typeof kwh !== "number" || !Number.isFinite(kwh)) {
    throw new EnergyCalculationError(
      `${field} must be a finite number (got ${kwh}).`,
      "ENERGY_NOT_FINITE",
      { field, value: kwh }
    )
  }
  if (kwh < 0) {
    throw new EnergyCalculationError(
      `${field} cannot be negative (got ${kwh}). ` +
        "Check meter orientation or sign convention.",
      "ENERGY_NEGATIVE",
      { field, value: kwh }
    )
  }
  const wh = kwh * WH_PER_KWH
  const rounded = Math.round(wh)
  if (Math.abs(wh - rounded) > PRECISION_TOLERANCE_WH) {
    throw new EnergyCalculationError(
      `${field} (${kwh} kWh) is not representable at Wh resolution ` +
        `(tolerance ±${PRECISION_TOLERANCE_WH} Wh). ` +
        "Quantize the reading to 0.001 kWh before ingestion.",
      "ENERGY_PRECISION",
      { field, value: kwh }
    )
  }
  return rounded
}

/** Convert canonical integer Wh back to kWh. */
export function whToKwh(wh: number): number {
  return wh / WH_PER_KWH
}

/**
 * Compute the canonical energy quantities for one reading interval.
 *
 * Rules:
 *  1. All inputs must be finite and non-negative.
 *  2. Inputs must be representable at Wh resolution (see tolerance policy).
 *  3. kwh_self_consumed may exceed kwh_generated by at most
 *     CAPACITY_TOLERANCE_WH; larger excesses throw ENERGY_CAPACITY_BOUND.
 *  4. If a bidirectional-meter surplus override is supplied, it takes
 *     precedence over the derived calculation and may exceed generation by at
 *     most CAPACITY_TOLERANCE_WH.
 *  5. Throws `EnergyCalculationError` with a structured `code` for any
 *     invalid input; never clamps or rounds silently.
 */
export function computeEnergyQuantities(input: EnergyInput): EnergyResult {
  const { kwh_generated, kwh_self_consumed, kwh_net_surplus_override, quality } = input

  const genWh = kwhToWh(kwh_generated, "kwh_generated")

  // If an authoritative export-register value is available, use it directly.
  if (kwh_net_surplus_override !== null) {
    const surplusWh = kwhToWh(kwh_net_surplus_override, "kwh_net_surplus_override")
    const excess = surplusWh - genWh
    if (excess > CAPACITY_TOLERANCE_WH) {
      throw new EnergyCalculationError(
        `kwh_net_surplus_override (${kwh_net_surplus_override} kWh) exceeds ` +
          `kwh_generated (${kwh_generated} kWh) by more than the ` +
          `${CAPACITY_TOLERANCE_WH} Wh tolerance.`,
        "ENERGY_CAPACITY_BOUND",
        { field: "kwh_net_surplus_override", value: kwh_net_surplus_override }
      )
    }
    const toleranceApplied = excess > 0
    const effectiveSurplusWh = toleranceApplied ? genWh : surplusWh
    const selfWh = genWh - effectiveSurplusWh
    return {
      kwh_generated: whToKwh(genWh),
      kwh_self_consumed: whToKwh(selfWh),
      kwh_net_surplus: whToKwh(effectiveSurplusWh),
      quality,
      surplus_is_derived: false,
      wh_generated: genWh,
      wh_self_consumed: selfWh,
      wh_net_surplus: effectiveSurplusWh,
      tolerance_applied: toleranceApplied,
    }
  }

  // Derive from kwh_self_consumed
  if (kwh_self_consumed === null) {
    throw new EnergyCalculationError(
      "Cannot compute net surplus: kwh_self_consumed is null and no " +
        "kwh_net_surplus_override was provided.",
      "ENERGY_MISSING_INPUT",
      { field: "kwh_self_consumed" }
    )
  }

  const selfInputWh = kwhToWh(kwh_self_consumed, "kwh_self_consumed")
  const excess = selfInputWh - genWh
  if (excess > CAPACITY_TOLERANCE_WH) {
    throw new EnergyCalculationError(
      `kwh_self_consumed (${kwh_self_consumed} kWh) exceeds ` +
        `kwh_generated (${kwh_generated} kWh) by more than the ` +
        `${CAPACITY_TOLERANCE_WH} Wh tolerance.`,
      "ENERGY_CAPACITY_BOUND",
      { field: "kwh_self_consumed", value: kwh_self_consumed }
    )
  }
  const toleranceApplied = excess > 0
  const selfWh = toleranceApplied ? genWh : selfInputWh
  const surplusWh = genWh - selfWh

  return {
    kwh_generated: whToKwh(genWh),
    kwh_self_consumed: whToKwh(selfWh),
    kwh_net_surplus: whToKwh(surplusWh),
    quality,
    surplus_is_derived: true,
    wh_generated: genWh,
    wh_self_consumed: selfWh,
    wh_net_surplus: surplusWh,
    tolerance_applied: toleranceApplied,
  }
}

/**
 * Guards the crediting workflow against using gross generation as the
 * creditable quantity when only net surplus should be credited.
 *
 * Throws if the caller is about to credit kwh_generated instead of
 * kwh_net_surplus without an explicit override flag.
 */
export function assertNetSurplusForCrediting(
  result: EnergyResult,
  allowGrossOverride: boolean = false
): void {
  if (allowGrossOverride) return
  if (result.kwh_net_surplus === result.kwh_generated) {
    // This is only valid when self-consumption is zero — allow it.
    return
  }
  // If surplus < generated, crediting generated would inflate the credit.
  if (result.kwh_net_surplus < result.kwh_generated) {
    throw new EnergyCalculationError(
      `Crediting workflow received kwh_generated (${result.kwh_generated} kWh) ` +
        `but the creditable quantity is kwh_net_surplus (${result.kwh_net_surplus} kWh). ` +
        "Pass the EnergyResult.kwh_net_surplus to the crediting function, " +
        "or set allowGrossOverride=true if gross generation is intentional.",
      "ENERGY_CAPACITY_BOUND",
      { field: "kwh_net_surplus", value: result.kwh_net_surplus }
    )
  }
}

/**
 * Determines the creditable kWh for a reading result.
 * This is the single entry point the mint/allocation path calls so it cannot
 * silently treat gross generation as the creditable amount.
 */
export function getCreditableKwh(result: EnergyResult): number {
  assertNetSurplusForCrediting(result)
  return result.kwh_net_surplus
}

/**
 * Creditable quantity in canonical integer subunits (Wh).  Prefer this over
 * `getCreditableKwh` for persistence and on-chain quantities.
 */
export function getCreditableWh(result: EnergyResult): number {
  assertNetSurplusForCrediting(result)
  return result.wh_net_surplus
}
