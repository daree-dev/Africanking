/**
 * Shared reading-validation module.
 *
 * Implements the validation rules required by:
 *   - #174 [Metering] Enforce measurement interval and timestamp integrity
 *   - #175 [Metering] Validate energy precision, units, and physical bounds
 *
 * Design goals
 * ------------
 *  - Pure, deterministic functions (no I/O, no clock access except via injected `now`).
 *  - Structured, machine-readable rejection reasons so routes, ingestion jobs and
 *    cooperative-admin UIs can render the same explanation.
 *  - Explicit errors instead of silent rounding/clamping.
 *  - Traceability: the original source timestamp string and its offset are retained.
 *
 * Canonical energy representation
 * -------------------------------
 *  Energy is stored as a non-negative integer number of subunits at
 *  `ENERGY_DECIMALS = 7` (i.e. 1 kWh = 10_000_000 subunits), matching
 *  `src/lib/energy.ts`. Callers must convert to subunits *before* validation;
 *  this module never rounds or clamps a value on the caller's behalf.
 *
 * Timestamp semantics
 * -------------------
 *  A reading timestamp MUST carry an explicit UTC offset (`Z` or `±HH:MM`).
 *  Naive local timestamps are rejected with `INVALID_TIMESTAMP` because they are
 *  ambiguous across daylight-saving transitions. The parsed instant is normalized
 *  to UTC (epoch milliseconds) while the original source string and the parsed
 *  offset (in minutes) are preserved for audit.
 *
 * Interval / overlap semantics
 * ----------------------------
 *  Intervals are half-open: `[start, end)`. Two intervals for the same meter
 *  overlap when `a.start < b.end && b.start < a.end`. Overlapping intervals are
 *  rejected (`OVERLAPPING_INTERVAL`) unless the caller explicitly supplies a
 *  correction/supersede path (`supersedes` set), in which case the overlap is
 *  reported as `SUPERSEDES_EXISTING` and the caller is responsible for retaining
 *  the superseded row in an auditable history rather than deleting it.
 *
 *  Out-of-order arrival is allowed: intervals are compared by their UTC bounds,
 *  not by arrival order. A reading that arrives late but does not overlap any
 *  existing interval is accepted.
 *
 * Tolerance policy
 * ----------------
 *  - Future skew: timestamps may be at most `maxFutureSkewMs` (default 5 minutes)
 *    ahead of `now`. Beyond that -> `FUTURE_TIMESTAMP`.
 *  - Interval bounds: `minIntervalMs` (default 1 minute) and `maxIntervalMs`
 *    (default 31 days) bound the interval duration. Outside -> `INTERVAL_TOO_SHORT`
 *    / `INTERVAL_TOO_LONG`.
 *  - Capacity-derived energy bound: energy must not exceed
 *    `capacityKw * intervalHours * (1 + capacityToleranceRatio)`.
 *    Default tolerance ratio is 0.02 (2%) to absorb metering jitter.
 *    Exceeding -> `ENERGY_EXCEEDS_CAPACITY`.
 *  - Precision: energy must be an integer number of subunits. Non-integer or
 *    negative values -> `INVALID_ENERGY_PRECISION` / `NEGATIVE_ENERGY`.
 */

/** Canonical energy precision: 7 decimal places, matching `src/lib/energy.ts`. */
export const ENERGY_DECIMALS = 7;

/** 1 kWh expressed in canonical subunits. */
export const ENERGY_SUBUNITS_PER_KWH = 10 ** ENERGY_DECIMALS;

/** Default future-skew tolerance: 5 minutes. */
export const DEFAULT_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

/** Default minimum interval duration: 1 minute. */
export const DEFAULT_MIN_INTERVAL_MS = 60 * 1000;

/** Default maximum interval duration: 31 days. */
export const DEFAULT_MAX_INTERVAL_MS = 31 * 24 * 60 * 60 * 1000;

/** Default capacity tolerance ratio (2%). */
export const DEFAULT_CAPACITY_TOLERANCE_RATIO = 0.02;

/** Machine-readable rejection reason codes. */
export type ReadingRejectionCode =
  | 'INVALID_TIMESTAMP'
  | 'FUTURE_TIMESTAMP'
  | 'OUT_OF_WINDOW'
  | 'INVALID_INTERVAL'
  | 'INTERVAL_TOO_SHORT'
  | 'INTERVAL_TOO_LONG'
  | 'OVERLAPPING_INTERVAL'
  | 'SUPERSEDES_EXISTING'
  | 'INVALID_ENERGY_PRECISION'
  | 'NEGATIVE_ENERGY'
  | 'ENERGY_EXCEEDS_CAPACITY'
  | 'INVALID_CAPACITY';

/** Structured validation issue. */
export interface ReadingValidationIssue {
  code: ReadingRejectionCode;
  /** Human-readable message suitable for cooperative-admin display. */
  message: string;
  /** Optional machine-readable context (never contains secrets). */
  details?: Record<string, unknown>;
}

/** Result of parsing a source timestamp. */
export interface ParsedTimestamp {
  /** Normalized UTC instant in epoch milliseconds. */
  utcMs: number;
  /** Original source string, retained verbatim for traceability. */
  source: string;
  /** Parsed offset from UTC in minutes (e.g. -300 for -05:00, 0 for Z). */
  offsetMinutes: number;
}

/** Result of parsing a timestamp. */
export type ParseTimestampResult =
  | { ok: true; value: ParsedTimestamp }
  | { ok: false; issue: ReadingValidationIssue };

/** A normalized interval for a meter. */
export interface MeterInterval {
  meterId: string;
  /** Inclusive start, UTC epoch ms. */
  startMs: number;
  /** Exclusive end, UTC epoch ms. */
  endMs: number;
}

/** Configuration for reading validation. */
export interface ReadingValidationConfig {
  /** Reference "now" in epoch ms. Defaults to `Date.now()` at call time. */
  nowMs?: number;
  /** Maximum allowed future skew in ms. Default `DEFAULT_MAX_FUTURE_SKEW_MS`. */
  maxFutureSkewMs?: number;
  /** Minimum interval duration in ms. Default `DEFAULT_MIN_INTERVAL_MS`. */
  minIntervalMs?: number;
  /** Maximum interval duration in ms. Default `DEFAULT_MAX_INTERVAL_MS`. */
  maxIntervalMs?: number;
  /** Capacity tolerance ratio. Default `DEFAULT_CAPACITY_TOLERANCE_RATIO`. */
  capacityToleranceRatio?: number;
  /**
   * Optional configured window (UTC epoch ms) outside which timestamps are
   * rejected with `OUT_OF_WINDOW`. Both bounds are inclusive.
   */
  windowStartMs?: number;
  windowEndMs?: number;
}

/** Input to `validateReading`. */
export interface ReadingInput {
  meterId: string;
  /** Source timestamp string, must include an explicit offset. */
  timestamp: string;
  /** Interval end timestamp string, must include an explicit offset. */
  intervalEnd?: string;
  /** Energy in canonical subunits (integer, >= 0). */
  energySubunits: number;
  /** Optional meter capacity in kW used for the physical bound check. */
  capacityKw?: number;
  /** Optional id of an existing reading this one supersedes (correction path). */
  supersedes?: string;
}

/** Result of validating a reading. */
export interface ReadingValidationResult {
  ok: boolean;
  /** Normalized start timestamp, present when parsing succeeded. */
  start?: ParsedTimestamp;
  /** Normalized end timestamp, present when parsing succeeded. */
  end?: ParsedTimestamp;
  /** All issues found (empty when `ok` is true). */
  issues: ReadingValidationIssue[];
}

const TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})$/;

/**
 * Parse a timestamp string that carries an explicit UTC offset.
 *
 * Accepted forms:
 *   - `2024-03-10T02:30:00Z`
 *   - `2024-03-10T02:30:00-05:00`
 *   - `2024-03-10 02:30:00+0530`
 *   - fractional seconds up to nanoseconds (truncated to milliseconds)
 *
 * Naive timestamps (no offset) are rejected: they are ambiguous across
 * daylight-saving transitions.
 */
export function parseTimestamp(source: string): ParseTimestampResult {
  if (typeof source !== 'string' || source.length === 0) {
    return {
      ok: false,
      issue: {
        code: 'INVALID_TIMESTAMP',
        message: 'Timestamp is missing or not a string.',
        details: { source },
      },
    };
  }

  const match = TIMESTAMP_RE.exec(source.trim());
  if (!match) {
    return {
      ok: false,
      issue: {
        code: 'INVALID_TIMESTAMP',
        message:
          'Timestamp must be an ISO-8601 value with an explicit UTC offset (Z or ±HH:MM).',
        details: { source },
      },
    };
  }

  const [, y, mo, d, h, mi, s, frac, offsetRaw] = match;

  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = s ? Number(s) : 0;
  const millis = frac ? Number(frac.slice(0, 3).padEnd(3, '0')) : 0;

  // Validate calendar components (reject e.g. 2024-02-30).
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return {
      ok: false,
      issue: {
        code: 'INVALID_TIMESTAMP',
        message: 'Timestamp contains an out-of-range date or time component.',
        details: { source },
      },
    };
  }

  let offsetMinutes = 0;
  if (offsetRaw !== 'Z') {
    const sign = offsetRaw[0] === '-' ? -1 : 1;
    const digits = offsetRaw.slice(1).replace(':', '');
    const offH = Number(digits.slice(0, 2));
    const offM = Number(digits.slice(2, 4));
    if (offH > 23 || offM > 59) {
      return {
        ok: false,
        issue: {
          code: 'INVALID_TIMESTAMP',
          message: 'Timestamp contains an out-of-range UTC offset.',
          details: { source },
        },
      };
    }
    offsetMinutes = sign * (offH * 60 + offM);
  }

  // Build the UTC instant. `Date.UTC` treats the components as UTC; subtract
  // the source offset to normalize to UTC.
  const utcMs =
    Date.UTC(year, month - 1, day, hour, minute, second, millis) -
    offsetMinutes * 60 * 1000;

  if (!Number.isFinite(utcMs)) {
    return {
      ok: false,
      issue: {
        code: 'INVALID_TIMESTAMP',
        message: 'Timestamp could not be normalized to UTC.',
        details: { source },
      },
    };
  }

  // Guard against silent rollover (e.g. 2024-02-30 -> 2024-03-01).
  const check = new Date(utcMs + offsetMinutes * 60 * 1000);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute
  ) {
    return {
      ok: false,
      issue: {
        code: 'INVALID_TIMESTAMP',
        message: 'Timestamp refers to a non-existent calendar date.',
        details: { source },
      },
    };
  }

  return {
    ok: true,
    value: { utcMs, source, offsetMinutes },
  };
}

/**
 * Validate a single reading against timestamp, interval, overlap and energy
 * rules. Pure: all configuration (including `nowMs`) is injected.
 *
 * `existingIntervals` are the already-persisted intervals for the same meter.
 * Overlap detection is deterministic and independent of arrival order.
 */
export function validateReading(
  input: ReadingInput,
  existingIntervals: readonly MeterInterval[],
  config: ReadingValidationConfig = {},
): ReadingValidationResult {
  const issues: ReadingValidationIssue[] = [];

  const nowMs = config.nowMs ?? Date.now();
  const maxFutureSkewMs = config.maxFutureSkewMs ?? DEFAULT_MAX_FUTURE_SKEW_MS;
  const minIntervalMs = config.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  const maxIntervalMs = config.maxIntervalMs ?? DEFAULT_MAX_INTERVAL_MS;
  const capacityToleranceRatio =
    config.capacityToleranceRatio ?? DEFAULT_CAPACITY_TOLERANCE_RATIO;

  // --- Timestamp parsing -------------------------------------------------
  const startParsed = parseTimestamp(input.timestamp);
  if (!startParsed.ok) {
    issues.push(startParsed.issue);
  }

  let endParsed: ParseTimestampResult | undefined;
  if (input.intervalEnd !== undefined) {
    endParsed = parseTimestamp(input.intervalEnd);
    if (!endParsed.ok) {
      issues.push(endParsed.issue);
    }
  }

  const start = startParsed.ok ? startParsed.value : undefined;
  const end = endParsed?.ok ? endParsed.value : undefined;

  // --- Future skew -------------------------------------------------------
  if (start) {
    if (start.utcMs > nowMs + maxFutureSkewMs) {
      issues.push({
        code: 'FUTURE_TIMESTAMP',
        message: `Timestamp is more than ${Math.round(
          maxFutureSkewMs / 1000,
        )}s in the future.`,
        details: {
          utcMs: start.utcMs,
          nowMs,
          maxFutureSkewMs,
          source: start.source,
        },
      });
    }
  }

  // --- Configured window -------------------------------------------------
  if (start && (config.windowStartMs !== undefined || config.windowEndMs !== undefined)) {
    const beforeStart =
      config.windowStartMs !== undefined && start.utcMs < config.windowStartMs;
    const afterEnd =
      config.windowEndMs !== undefined && start.utcMs > config.windowEndMs;
    if (beforeStart || afterEnd) {
      issues.push({
        code: 'OUT_OF_WINDOW',
        message: 'Timestamp falls outside the configured ingestion window.',
        details: {
          utcMs: start.utcMs,
          windowStartMs: config.windowStartMs,
          windowEndMs: config.windowEndMs,
          source: start.source,
        },
      });
    }
  }

  // --- Interval bounds ---------------------------------------------------
  if (start && end) {
    const durationMs = end.utcMs - start.utcMs;
    if (durationMs <= 0) {
      issues.push({
        code: 'INVALID_INTERVAL',
        message: 'Interval end must be strictly after interval start.',
        details: { startMs: start.utcMs, endMs: end.utcMs },
      });
    } else if (durationMs < minIntervalMs) {
      issues.push({
        code: 'INTERVAL_TOO_SHORT',
        message: `Interval duration is shorter than the minimum of ${minIntervalMs}ms.`,
        details: { durationMs, minIntervalMs },
      });
    } else if (durationMs > maxIntervalMs) {
      issues.push({
        code: 'INTERVAL_TOO_LONG',
        message: `Interval duration is longer than the maximum of ${maxIntervalMs}ms.`,
        details: { durationMs, maxIntervalMs },
      });
    }
  }

  // --- Overlap detection -------------------------------------------------
  if (start && end && end.utcMs > start.utcMs) {
    const candidate: MeterInterval = {
      meterId: input.meterId,
      startMs: start.utcMs,
      endMs: end.utcMs,
    };
    const overlapping = existingIntervals.filter(
      (existing) =>
        existing.meterId === input.meterId &&
        intervalsOverlap(candidate, existing),
    );
    if (overlapping.length > 0) {
      if (input.supersedes) {
        issues.push({
          code: 'SUPERSEDES_EXISTING',
          message:
            'Reading overlaps an existing interval and supersedes it; retain the superseded row in history.',
          details: {
            supersedes: input.supersedes,
            overlapping: overlapping.map((o) => ({
              startMs: o.startMs,
              endMs: o.endMs,
            })),
          },
        });
      } else {
        issues.push({
          code: 'OVERLAPPING_INTERVAL',
          message:
            'Reading overlaps an existing interval for this meter. Use an explicit correction/supersede path.',
          details: {
            overlapping: overlapping.map((o) => ({
              startMs: o.startMs,
              endMs: o.endMs,
            })),
          },
        });
      }
    }
  }

  // --- Energy precision & sign ------------------------------------------
  const energy = input.energySubunits;
  if (typeof energy !== 'number' || !Number.isFinite(energy)) {
    issues.push({
      code: 'INVALID_ENERGY_PRECISION',
      message: 'Energy must be a finite number of canonical subunits.',
      details: { energySubunits: energy },
    });
  } else if (!Number.isInteger(energy)) {
    issues.push({
      code: 'INVALID_ENERGY_PRECISION',
      message: `Energy must be an integer number of subunits (${ENERGY_DECIMALS} decimal places).`,
      details: { energySubunits: energy, decimals: ENERGY_DECIMALS },
    });
  } else if (energy < 0) {
    issues.push({
      code: 'NEGATIVE_ENERGY',
      message: 'Energy must be non-negative.',
      details: { energySubunits: energy },
    });
  }

  // --- Capacity-derived bound -------------------------------------------
  if (input.capacityKw !== undefined) {
    if (
      typeof input.capacityKw !== 'number' ||
      !Number.isFinite(input.capacityKw) ||
      input.capacityKw < 0
    ) {
      issues.push({
        code: 'INVALID_CAPACITY',
        message: 'Capacity must be a non-negative finite number of kW.',
        details: { capacityKw: input.capacityKw },
      });
    } else if (
      start &&
      end &&
      end.utcMs > start.utcMs &&
      typeof energy === 'number' &&
      Number.isFinite(energy) &&
      energy >= 0
    ) {
      const intervalHours = (end.utcMs - start.utcMs) / (60 * 60 * 1000);
      const maxEnergyKwh =
        input.capacityKw * intervalHours * (1 + capacityToleranceRatio);
      const maxEnergySubunits = maxEnergyKwh * ENERGY_SUBUNITS_PER_KWH;
      if (energy > maxEnergySubunits) {
        issues.push({
          code: 'ENERGY_EXCEEDS_CAPACITY',
          message:
            'Energy exceeds the capacity-derived bound for this interval (with tolerance).',
          details: {
            energySubunits: energy,
            maxEnergySubunits,
            capacityKw: input.capacityKw,
            intervalHours,
            capacityToleranceRatio,
          },
        });
      }
    }
  }

  return {
    ok: issues.length === 0,
    start,
    end,
    issues,
  };
}

/**
 * Half-open interval overlap test: `[a.start, a.end)` vs `[b.start, b.end)`.
 * Adjacent intervals (a.end === b.start) do NOT overlap.
 */
export function intervalsOverlap(a: MeterInterval, b: MeterInterval): boolean {
  return a.startMs < b.endMs && b.startMs < a.endMs;
}

/**
 * Convert a decimal kWh value to canonical subunits without silent rounding.
 * Returns `null` when the value cannot be represented exactly at
 * `ENERGY_DECIMALS` precision.
 */
export function kwhToSubunits(kwh: number): number | null {
  if (typeof kwh !== 'number' || !Number.isFinite(kwh)) return null;
  const scaled = kwh * ENERGY_SUBUNITS_PER_KWH;
  const rounded = Math.round(scaled);
  // Reject values that would lose precision beyond a tiny float epsilon.
  if (Math.abs(scaled - rounded) > 1e-6) return null;
  return rounded;
}

/** Convert canonical subunits back to kWh (exact for representable values). */
export function subunitsToKwh(subunits: number): number {
  return subunits / ENERGY_SUBUNITS_PER_KWH;
}