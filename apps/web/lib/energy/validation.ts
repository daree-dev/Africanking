/**
 * Shared energy and timestamp validation primitives.
 *
 * Used by the API request schemas (`apps/web/lib/validation/schemas.ts`) and by
 * the metering ingestion code. Everything here is pure and deterministic: no
 * I/O, no clock access. Callers inject "now" when a rule depends on time.
 *
 * Canonical energy representation
 * -------------------------------
 *  Energy is a non-negative decimal kWh value with at most
 *  `ENERGY_DECIMALS = 6` decimal places. Values that cannot be represented
 *  exactly in canonical subunits are rejected, never silently rounded.
 *
 * Timestamp semantics
 * -------------------
 *  `parseTimestampWithOffset` accepts only ISO-8601 values that carry an
 *  explicit UTC offset (`Z` or `±HH:MM`). A naive local timestamp is ambiguous
 *  across daylight-saving transitions and is rejected here. Callers that must
 *  support naive values (device clocks) use `@/lib/meters/timestamp-integrity`,
 *  which records that no offset was supplied.
 */

/** Canonical energy precision: 6 decimal places (1 subunit = 1e-6 kWh). */
export const ENERGY_DECIMALS = 6;

/** 1 kWh expressed in canonical subunits. */
export const ENERGY_SUBUNITS_PER_KWH = 10 ** ENERGY_DECIMALS;

/** Upper bound for a single energy quantity, in canonical subunits (1e6 kWh). */
export const MAX_ENERGY_SUBUNITS = 1_000_000 * ENERGY_SUBUNITS_PER_KWH;

/** Tolerance for future-dated readings, in seconds (5 minutes). */
export const DEFAULT_FUTURE_SKEW_SECONDS = 5 * 60;

/** Shortest accepted measurement interval, in minutes. */
export const MIN_INTERVAL_MINUTES = 1;

/** Longest accepted measurement interval, in minutes (31 days). */
export const MAX_INTERVAL_MINUTES = 31 * 24 * 60;

export type EnergyParseResult =
  | { ok: true; subunits: number }
  | { ok: false; error: string };

/**
 * Convert decimal kWh to canonical subunits without silent rounding.
 * Rejects non-finite, negative, out-of-range and over-precise values.
 */
export function parseEnergyToSubunits(value: number): EnergyParseResult {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return { ok: false, error: "Energy value must be a finite number" };
  }
  if (value < 0) {
    return { ok: false, error: "Energy value must be nonnegative" };
  }

  const scaled = value * ENERGY_SUBUNITS_PER_KWH;
  const rounded = Math.round(scaled);
  if (Math.abs(scaled - rounded) > 1e-6) {
    return {
      ok: false,
      error: `Energy value has more precision than ${ENERGY_DECIMALS} decimal places allow`,
    };
  }
  if (rounded > MAX_ENERGY_SUBUNITS) {
    return { ok: false, error: "Energy value exceeds the maximum supported quantity" };
  }

  return { ok: true, subunits: rounded };
}

const TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})$/;

export type TimestampParseResult =
  | { ok: true; utc: Date; sourceValue: string; sourceOffsetMinutes: number }
  | { ok: false; error: string };

/**
 * Parse an ISO-8601 timestamp that carries an explicit UTC offset.
 * The returned `utc` is the normalized instant; the source string and parsed
 * offset are preserved for traceability.
 */
export function parseTimestampWithOffset(value: string): TimestampParseResult {
  if (typeof value !== "string" || value.trim() === "") {
    return { ok: false, error: "Timestamp is required" };
  }

  const match = TIMESTAMP_RE.exec(value.trim());
  if (!match) {
    return {
      ok: false,
      error: "Timestamp is not a valid ISO 8601 datetime with an explicit UTC offset (Z or ±HH:MM)",
    };
  }

  const [, y, mo, d, h, mi, s, frac, offsetRaw] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = s ? Number(s) : 0;
  const millis = frac ? Number(frac.slice(0, 3).padEnd(3, "0")) : 0;

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return { ok: false, error: "Timestamp has an out-of-range date component" };
  }
  if (hour > 23 || minute > 59 || second > 59) {
    return { ok: false, error: "Timestamp has an out-of-range time component" };
  }

  let sourceOffsetMinutes = 0;
  if (offsetRaw !== "Z") {
    const sign = offsetRaw[0] === "-" ? -1 : 1;
    const digits = offsetRaw.slice(1).replace(":", "");
    const offsetHours = Number(digits.slice(0, 2));
    const offsetMinutes = Number(digits.slice(2, 4));
    if (offsetHours > 23 || offsetMinutes > 59) {
      return { ok: false, error: "Timestamp has an out-of-range UTC offset" };
    }
    sourceOffsetMinutes = sign * (offsetHours * 60 + offsetMinutes);
  }

  const utcMs =
    Date.UTC(year, month - 1, day, hour, minute, second, millis) -
    sourceOffsetMinutes * 60 * 1000;

  if (!Number.isFinite(utcMs)) {
    return { ok: false, error: "Timestamp could not be normalized to UTC" };
  }

  // Guard against silent rollover (2024-02-30 must not become 2024-03-01).
  const check = new Date(utcMs + sourceOffsetMinutes * 60 * 1000);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute
  ) {
    return { ok: false, error: "Timestamp refers to a non-existent calendar date" };
  }

  return {
    ok: true,
    utc: new Date(utcMs),
    sourceValue: value.trim(),
    sourceOffsetMinutes,
  };
}

/**
 * Validate a measurement interval in minutes against the configured bounds.
 * Returns the reason explicitly; the caller decides how to report it.
 */
export function validateIntervalBounds(
  minutes: number,
): { ok: true } | { ok: false; error: string } {
  if (typeof minutes !== "number" || !Number.isInteger(minutes)) {
    return { ok: false, error: "interval_minutes must be an integer" };
  }
  if (minutes < MIN_INTERVAL_MINUTES) {
    return {
      ok: false,
      error: `interval_minutes must be at least ${MIN_INTERVAL_MINUTES}`,
    };
  }
  if (minutes > MAX_INTERVAL_MINUTES) {
    return {
      ok: false,
      error: `interval_minutes must not exceed ${MAX_INTERVAL_MINUTES}`,
    };
  }
  return { ok: true };
}
