/**
 * Energy amount representation.
 *
 * Energy amounts are stored and transported as exact decimal strings, never as
 * JavaScript `number` (binary floating point), to avoid rounding drift when
 * converting to Soroban integer subunits.
 *
 * Canonical scale: contract decimals = 7 (Stellar/Soroban stroop-style scale).
 * Database representation: NUMERIC(38, 7) — exact, fixed scale, no drift.
 */

/** Canonical number of decimal places shared with contract decimals. */
export const ENERGY_DECIMALS = 7 as const;

/** Canonical conversion scale: 1 energy unit = 10^7 contract subunits. */
export const ENERGY_SCALE = 10n ** BigInt(ENERGY_DECIMALS);

/** Maximum integer digits supported by NUMERIC(38, 7). */
export const ENERGY_MAX_INTEGER_DIGITS = 38 - ENERGY_DECIMALS;

/** Exact decimal string, e.g. "123.4567890". Never a JS number. */
export type EnergyAmount = string;

/** Exact integer subunit string, e.g. "1234567890". Never a JS number. */
export type EnergySubunits = string;

const DECIMAL_PATTERN = /^-?\d+(\.\d+)?$/;

export interface EnergyConversionResult {
  ok: boolean;
  value?: EnergySubunits;
  error?: string;
}

/**
 * Structured validation error codes for energy precision, units and bounds.
 * Consumers should branch on these codes rather than on message text.
 */
export type EnergyValidationErrorCode =
  | 'INVALID_TYPE'
  | 'INVALID_FORMAT'
  | 'EXCESS_PRECISION'
  | 'OVERFLOW'
  | 'NEGATIVE_VALUE'
  | 'OUT_OF_BOUNDS'
  | 'UNIT_MISMATCH'
  | 'INTERVAL_INVALID'
  | 'CAPACITY_EXCEEDED';

export interface EnergyValidationError {
  code: EnergyValidationErrorCode;
  message: string;
  /** Optional machine-readable context (field, limit, observed value). */
  details?: Record<string, string | number | boolean | null>;
}

export interface EnergyValidationResult {
  ok: boolean;
  /** Canonical decimal string (ENERGY_DECIMALS places) when ok. */
  value?: EnergyAmount;
  /** Canonical integer subunit string when ok. */
  subunits?: EnergySubunits;
  errors?: EnergyValidationError[];
}

/**
 * Tolerance policy for capacity/interval-derived bounds.
 *
 * Bounds are evaluated in exact integer subunits, so no floating-point
 * tolerance is applied to the comparison itself. A small relative tolerance
 * is permitted only to absorb rounding introduced by upstream metering
 * hardware that reports at coarser precision than ENERGY_DECIMALS.
 *
 * Policy:
 *  - Absolute tolerance: 0 subunits (exact comparison by default).
 *  - Relative tolerance: 1 part per 10^6 (1 ppm) of the bound, floored to
 *    whole subunits, and only when explicitly enabled by the caller.
 *  - Values outside the bound by more than the tolerance are rejected with
 *    OUT_OF_BOUNDS / CAPACITY_EXCEEDED; values are never clamped or rounded.
 */
export const ENERGY_TOLERANCE_PPM = 1_000_000 as const;

/** Default absolute tolerance in subunits (exact comparison). */
export const ENERGY_ABS_TOLERANCE_SUBUNITS = 0n as const;

/**
 * Compute the allowed tolerance in subunits for a given bound.
 * Returns 0 when relative tolerance is disabled.
 */
export function energyToleranceSubunits(
  boundSubunits: bigint,
  options: { relative?: boolean } = {},
): bigint {
  if (!options.relative) return ENERGY_ABS_TOLERANCE_SUBUNITS;
  const absBound = boundSubunits < 0n ? -boundSubunits : boundSubunits;
  return absBound / BigInt(ENERGY_TOLERANCE_PPM);
}

/**
 * Parse an exact decimal string into integer subunits at ENERGY_DECIMALS.
 * Rejects lossy inputs (numbers, exponent notation, excess precision).
 */
export function energyToSubunits(amount: EnergyAmount): EnergyConversionResult {
  if (typeof amount !== 'string') {
    return { ok: false, error: 'energy amount must be a decimal string' };
  }
  const trimmed = amount.trim();
  if (!DECIMAL_PATTERN.test(trimmed)) {
    return { ok: false, error: `invalid decimal amount: ${amount}` };
  }

  const negative = trimmed.startsWith('-');
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [intPart, fracPart = ''] = unsigned.split('.');

  if (fracPart.length > ENERGY_DECIMALS) {
    return {
      ok: false,
      error: `amount has more than ${ENERGY_DECIMALS} decimal places: ${amount}`,
    };
  }

  const paddedFrac = fracPart.padEnd(ENERGY_DECIMALS, '0');
  const digits = `${intPart}${paddedFrac}`.replace(/^0+(?=\d)/, '');
  const subunits = BigInt(digits);

  if (intPart.replace(/^0+/, '').length > ENERGY_MAX_INTEGER_DIGITS) {
    return { ok: false, error: `amount overflows NUMERIC(38, ${ENERGY_DECIMALS}): ${amount}` };
  }

  return { ok: true, value: (negative ? -subunits : subunits).toString() };
}

/**
 * Format integer subunits back into an exact decimal string at ENERGY_DECIMALS.
 * Round-trips with energyToSubunits without loss.
 */
export function subunitsToEnergy(subunits: EnergySubunits): EnergyConversionResult {
  if (typeof subunits !== 'string' || !/^-?\d+$/.test(subunits)) {
    return { ok: false, error: `invalid subunit amount: ${String(subunits)}` };
  }

  const negative = subunits.startsWith('-');
  const digits = (negative ? subunits.slice(1) : subunits).padStart(ENERGY_DECIMALS + 1, '0');
  const intPart = digits.slice(0, digits.length - ENERGY_DECIMALS);
  const fracPart = digits.slice(digits.length - ENERGY_DECIMALS);

  return { ok: true, value: `${negative ? '-' : ''}${intPart}.${fracPart}` };
}

/**
 * Normalize a decimal string to the canonical NUMERIC(38, 7) form.
 * Used by API serialization so responses are explicit and lossless.
 */
export function normalizeEnergyAmount(amount: EnergyAmount): EnergyConversionResult {
  const subunits = energyToSubunits(amount);
  if (!subunits.ok) return subunits;
  return subunitsToEnergy(subunits.value as EnergySubunits);
}

/**
 * Validate an energy amount and return both canonical representations.
 * Rejects negative values, excess precision, overflow and malformed input
 * with structured errors; never rounds or clamps.
 */
export function validateEnergyAmount(
  amount: unknown,
  options: { allowNegative?: boolean } = {},
): EnergyValidationResult {
  if (typeof amount !== 'string') {
    return {
      ok: false,
      errors: [{ code: 'INVALID_TYPE', message: 'energy amount must be a decimal string' }],
    };
  }

  const trimmed = amount.trim();
  if (!DECIMAL_PATTERN.test(trimmed)) {
    return {
      ok: false,
      errors: [{ code: 'INVALID_FORMAT', message: `invalid decimal amount: ${amount}` }],
    };
  }

  const negative = trimmed.startsWith('-');
  if (negative && !options.allowNegative) {
    return {
      ok: false,
      errors: [{ code: 'NEGATIVE_VALUE', message: `energy amount must be nonnegative: ${amount}` }],
    };
  }

  const conversion = energyToSubunits(trimmed);
  if (!conversion.ok) {
    const code: EnergyValidationErrorCode = /decimal places/.test(conversion.error ?? '')
      ? 'EXCESS_PRECISION'
      : /overflows/.test(conversion.error ?? '')
        ? 'OVERFLOW'
        : 'INVALID_FORMAT';
    return {
      ok: false,
      errors: [{ code, message: conversion.error ?? 'invalid energy amount' }],
    };
  }

  const normalized = subunitsToEnergy(conversion.value as EnergySubunits);
  if (!normalized.ok) {
    return {
      ok: false,
      errors: [{ code: 'INVALID_FORMAT', message: normalized.error ?? 'invalid energy amount' }],
    };
  }

  return {
    ok: true,
    value: normalized.value as EnergyAmount,
    subunits: conversion.value as EnergySubunits,
  };
}
