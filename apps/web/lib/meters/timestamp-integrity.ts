/**
 * Timestamp integrity and intra-batch interval checks for meter ingestion.
 *
 * Issue #174 — measurement timestamps must be normalized to UTC while the
 * original source value and offset are retained for traceability. Intervals are
 * half-open: `[start, end)`. Adjacent intervals do not overlap; out-of-order
 * arrival is allowed because ordering is derived from interval bounds, not from
 * arrival order.
 *
 * The functions here are pure. Callers inject `now` so results are reproducible.
 */
import {
  DEFAULT_FUTURE_SKEW_SECONDS,
  MAX_INTERVAL_MINUTES,
  MIN_INTERVAL_MINUTES,
  parseTimestampWithOffset,
} from "@/lib/energy/validation";

/** Maximum allowed future skew in milliseconds. */
export const DEFAULT_MAX_FUTURE_SKEW_MS = DEFAULT_FUTURE_SKEW_SECONDS * 1000;

/** Default interval assumed when a reading does not state one. */
export const DEFAULT_INTERVAL_MINUTES = 15;

export type TimestampRejectionReason =
  | "invalid_timestamp"
  | "timestamp_in_future"
  | "invalid_interval_bounds"
  | "interval_too_short"
  | "interval_too_long"
  | "overlapping_interval";

export interface NormalizedTimestamp {
  ok: true;
  /** Normalized UTC instant. */
  utcIso: string;
  utcMs: number;
  /** Original source value, retained verbatim. */
  sourceValue: string;
  /** Parsed UTC offset; null when the source value had no offset. */
  sourceOffsetMinutes: number | null;
}

export type NormalizeTimestampResult =
  | NormalizedTimestamp
  | { ok: false; reason: "invalid_timestamp"; message: string };

const NAIVE_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/;

/**
 * Normalize a source timestamp to UTC.
 *
 * Timestamps with an explicit offset are normalized by subtracting the offset.
 * Naive timestamps (no offset) are accepted as UTC and reported with a null
 * offset so the caller can record that the device supplied no zone information.
 */
export function normalizeTimestamp(value: string): NormalizeTimestampResult {
  const withOffset = parseTimestampWithOffset(value);
  if (withOffset.ok) {
    return {
      ok: true,
      utcIso: withOffset.utc.toISOString(),
      utcMs: withOffset.utc.getTime(),
      sourceValue: withOffset.sourceValue,
      sourceOffsetMinutes: withOffset.sourceOffsetMinutes,
    };
  }

  if (typeof value === "string" && NAIVE_TIMESTAMP_RE.test(value.trim())) {
    const iso = `${value.trim().replace(" ", "T")}Z`;
    const parsed = parseTimestampWithOffset(iso);
    if (parsed.ok) {
      return {
        ok: true,
        utcIso: parsed.utc.toISOString(),
        utcMs: parsed.utc.getTime(),
        sourceValue: value.trim(),
        sourceOffsetMinutes: null,
      };
    }
  }

  return {
    ok: false,
    reason: "invalid_timestamp",
    message: withOffset.error,
  };
}

export interface TimestampValidationItem {
  index: number;
  reading_timestamp?: string;
  interval_start?: string;
  interval_end?: string;
  interval_minutes?: number;
}

export type TimestampValidationResult =
  | {
      index: number;
      ok: true;
      utcIso: string;
      utcMs: number;
      sourceValue: string;
      sourceOffsetMinutes: number | null;
      intervalStartMs: number;
      intervalEndMs: number;
      intervalMinutes: number;
    }
  | {
      index: number;
      ok: false;
      reason: TimestampRejectionReason;
      message: string;
    };

export interface TimestampValidationOptions {
  now?: Date;
  maxFutureSkewMs?: number;
  minIntervalMinutes?: number;
  maxIntervalMinutes?: number;
}

/**
 * Validate every item's timestamp and interval before persistence.
 *
 * Each item gets an independent result keyed by its zero-based `index`, so a
 * single bad sample never hides the outcome of the other samples. Overlaps are
 * detected within the batch only; overlaps with stored rows are checked by the
 * caller against the database.
 */
export function validateReadingTimestamps(
  items: readonly TimestampValidationItem[],
  options: TimestampValidationOptions = {},
): TimestampValidationResult[] {
  const nowMs = (options.now ?? new Date()).getTime();
  const maxFutureSkewMs = options.maxFutureSkewMs ?? DEFAULT_MAX_FUTURE_SKEW_MS;
  const minIntervalMinutes = options.minIntervalMinutes ?? MIN_INTERVAL_MINUTES;
  const maxIntervalMinutes = options.maxIntervalMinutes ?? MAX_INTERVAL_MINUTES;

  const accepted: Array<{ index: number; startMs: number; endMs: number }> = [];
  const results: TimestampValidationResult[] = [];

  for (const item of items) {
    const source = item.interval_start ?? item.reading_timestamp;
    if (!source) {
      results.push({
        index: item.index,
        ok: false,
        reason: "invalid_timestamp",
        message: "reading_timestamp is required",
      });
      continue;
    }

    const start = normalizeTimestamp(source);
    if (!start.ok) {
      results.push({
        index: item.index,
        ok: false,
        reason: start.reason,
        message: start.message,
      });
      continue;
    }

    if (start.utcMs > nowMs + maxFutureSkewMs) {
      results.push({
        index: item.index,
        ok: false,
        reason: "timestamp_in_future",
        message: `Timestamp is more than ${Math.round(maxFutureSkewMs / 1000)}s in the future`,
      });
      continue;
    }

    const intervalMinutes = item.interval_minutes ?? DEFAULT_INTERVAL_MINUTES;
    let intervalEndMs = start.utcMs + intervalMinutes * 60_000;

    if (item.interval_end !== undefined) {
      const end = normalizeTimestamp(item.interval_end);
      if (!end.ok) {
        results.push({
          index: item.index,
          ok: false,
          reason: end.reason,
          message: `interval_end: ${end.message}`,
        });
        continue;
      }
      intervalEndMs = end.utcMs;
    }

    const durationMinutes = (intervalEndMs - start.utcMs) / 60_000;
    if (durationMinutes <= 0) {
      results.push({
        index: item.index,
        ok: false,
        reason: "invalid_interval_bounds",
        message: "interval_end must be strictly after interval_start",
      });
      continue;
    }
    if (durationMinutes < minIntervalMinutes) {
      results.push({
        index: item.index,
        ok: false,
        reason: "interval_too_short",
        message: `Interval is shorter than the minimum of ${minIntervalMinutes} minutes`,
      });
      continue;
    }
    if (durationMinutes > maxIntervalMinutes) {
      results.push({
        index: item.index,
        ok: false,
        reason: "interval_too_long",
        message: `Interval is longer than the maximum of ${maxIntervalMinutes} minutes`,
      });
      continue;
    }

    const overlap = accepted.find(
      (a) => start.utcMs < a.endMs && a.startMs < intervalEndMs,
    );
    if (overlap) {
      results.push({
        index: item.index,
        ok: false,
        reason: "overlapping_interval",
        message: `Interval overlaps reading at index ${overlap.index} in the same batch`,
      });
      continue;
    }

    accepted.push({ index: item.index, startMs: start.utcMs, endMs: intervalEndMs });
    results.push({
      index: item.index,
      ok: true,
      utcIso: start.utcIso,
      utcMs: start.utcMs,
      sourceValue: start.sourceValue,
      sourceOffsetMinutes: start.sourceOffsetMinutes,
      intervalStartMs: start.utcMs,
      intervalEndMs,
      intervalMinutes: Math.round(durationMinutes),
    });
  }

  return results;
}
