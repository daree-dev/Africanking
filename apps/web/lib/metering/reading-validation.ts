/**
 * Meter-reading ingestion validation.
 *
 * Issue #173 — per-item validation and partial batch outcomes.
 *
 * Every sample is validated on its own and receives a stable identity (its
 * zero-based `index` in the submitted `readings` array, plus `source_event_id`
 * when the caller supplies one). A sample that fails validation never blocks
 * the samples around it; its reason is machine readable so cooperative admins
 * can see exactly why it was not accepted.
 *
 * Issue #174/#175 — timestamps, interval bounds, unit/precision and physical
 * bounds are validated without rounding or clamping. The original source
 * timestamp (and its offset) are retained for traceability.
 *
 * This module owns the DB-aware helpers. Pure timestamp/interval rules live in
 * `@/lib/meters/timestamp-integrity`; pure energy rules in
 * `@/lib/energy/validation`.
 */
import {
  ENERGY_DECIMALS,
  ENERGY_SUBUNITS_PER_KWH,
  parseEnergyToSubunits,
} from "@/lib/energy/validation";
import { normalizeTimestamp } from "@/lib/meters/timestamp-integrity";

/** Machine-readable rejection reasons stored with quarantine records. */
export type QuarantineReason =
  | "invalid_timestamp"
  | "timestamp_in_future"
  | "invalid_interval_bounds"
  | "interval_too_short"
  | "interval_too_long"
  | "overlapping_interval"
  | "negative_energy"
  | "precision_exceeded"
  | "capacity_exceeded";

/** Ingestion policy. Bounds are explicit so behaviour is not hidden. */
export interface IngestionPolicy {
  /** Allowed future skew, in milliseconds. */
  maxFutureSkewMs: number;
  /** Shortest accepted interval, in minutes. */
  minIntervalMinutes: number;
  /** Longest accepted interval, in minutes. */
  maxIntervalMinutes: number;
  /** Default interval when a reading does not state one, in minutes. */
  defaultIntervalMinutes: number;
  /**
   * Capacity tolerance ratio used for the physical bound (2% absorbs metering
   * jitter). The bound is `capacityKw * intervalHours * (1 + ratio)`.
   */
  capacityToleranceRatio: number;
}

export const DEFAULT_INGESTION_POLICY: IngestionPolicy = {
  maxFutureSkewMs: 5 * 60 * 1000,
  minIntervalMinutes: 1,
  maxIntervalMinutes: 31 * 24 * 60,
  defaultIntervalMinutes: 15,
  capacityToleranceRatio: 0.02,
};

export type ValidationFailure = {
  ok: false;
  reason: QuarantineReason;
  message: string;
};

export type ReadingTimestampResult =
  | {
      ok: true;
      utcIso: string;
      utcMs: number;
      sourceTimestamp: string;
      sourceOffsetMinutes: number | null;
    }
  | ValidationFailure;

/**
 * Normalize a reading timestamp to UTC and enforce the future-skew bound.
 * The original source value and offset are always returned on success.
 */
export function normalizeReadingTimestamp(
  value: string | undefined,
  policy: IngestionPolicy = DEFAULT_INGESTION_POLICY,
  nowMs: number = Date.now(),
): ReadingTimestampResult {
  if (!value) {
    return { ok: false, reason: "invalid_timestamp", message: "reading_timestamp is required" };
  }

  const normalized = normalizeTimestamp(value);
  if (!normalized.ok) {
    return { ok: false, reason: "invalid_timestamp", message: normalized.message };
  }

  if (normalized.utcMs > nowMs + policy.maxFutureSkewMs) {
    return {
      ok: false,
      reason: "timestamp_in_future",
      message: `Timestamp is more than ${Math.round(policy.maxFutureSkewMs / 1000)}s in the future`,
    };
  }

  return {
    ok: true,
    utcIso: normalized.utcIso,
    utcMs: normalized.utcMs,
    sourceTimestamp: normalized.sourceValue,
    sourceOffsetMinutes: normalized.sourceOffsetMinutes,
  };
}

/**
 * Validate the measurement interval length in minutes.
 * Returns the effective interval; never silently clamps.
 */
export function validateIntervalBounds(
  minutes: number | undefined,
  policy: IngestionPolicy = DEFAULT_INGESTION_POLICY,
): { ok: true; interval_minutes: number } | ValidationFailure {
  const effective = minutes ?? policy.defaultIntervalMinutes;
  if (!Number.isInteger(effective)) {
    return { ok: false, reason: "invalid_interval_bounds", message: "interval_minutes must be an integer" };
  }
  if (effective < policy.minIntervalMinutes) {
    return {
      ok: false,
      reason: "interval_too_short",
      message: `interval_minutes must be at least ${policy.minIntervalMinutes}`,
    };
  }
  if (effective > policy.maxIntervalMinutes) {
    return {
      ok: false,
      reason: "interval_too_long",
      message: `interval_minutes must not exceed ${policy.maxIntervalMinutes}`,
    };
  }
  return { ok: true, interval_minutes: effective };
}

export interface ReadingEnergyInput {
  kwh_generated?: number;
  kwh_injected?: number;
  kwh_self_consumed?: number;
  power_watts?: number;
  interval_minutes: number;
  capacity_kw?: number | null;
}

/**
 * Validate energy precision and physical bounds.
 *
 * Canonical precision is `ENERGY_DECIMALS` (6) decimal places. Values that do
 * not fit are rejected with `precision_exceeded`; they are never rounded. The
 * capacity-derived bound is enforced when the meter capacity is known.
 */
export function validateReadingEnergy(
  input: ReadingEnergyInput,
  policy: IngestionPolicy = DEFAULT_INGESTION_POLICY,
): { ok: true; kwhGenerated: number; kwhInjected: number } | ValidationFailure {
  const generated = input.kwh_generated ?? input.kwh_injected;
  const injected = input.kwh_injected ?? generated;

  for (const value of [generated, injected, input.kwh_self_consumed, input.power_watts]) {
    if (value === undefined || value === null) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return {
        ok: false,
        reason: "precision_exceeded",
        message: `Energy values must be finite numbers of kWh with at most ${ENERGY_DECIMALS} decimal places`,
      };
    }
    if (value < 0) {
      return { ok: false, reason: "negative_energy", message: "Energy values must be nonnegative" };
    }
  }

  if (generated === undefined || injected === undefined) {
    return {
      ok: false,
      reason: "precision_exceeded",
      message: "kwh_injected or kwh_generated is required",
    };
  }

  const generatedSubunits = parseEnergyToSubunits(generated);
  if (!generatedSubunits.ok) {
    return { ok: false, reason: "precision_exceeded", message: generatedSubunits.error };
  }
  const injectedSubunits = parseEnergyToSubunits(injected);
  if (!injectedSubunits.ok) {
    return { ok: false, reason: "precision_exceeded", message: injectedSubunits.error };
  }

  // Capacities are expressed in kW. When the capacity is known, a reading can
  // never exceed what the meter could physically produce in the interval.
  if (typeof input.capacity_kw === "number" && Number.isFinite(input.capacity_kw) && input.capacity_kw > 0) {
    const intervalHours = input.interval_minutes / 60;
    const maxKwh = input.capacity_kw * intervalHours * (1 + policy.capacityToleranceRatio);
    const maxSubunits = Math.round(maxKwh * ENERGY_SUBUNITS_PER_KWH);
    if (generatedSubunits.subunits > maxSubunits) {
      return {
        ok: false,
        reason: "capacity_exceeded",
        message: `kwh_generated (${generated} kWh) exceeds the capacity-derived bound of ${maxKwh.toFixed(3)} kWh for ${input.interval_minutes} minutes at ${input.capacity_kw} kW`,
      };
    }
  }

  return { ok: true, kwhGenerated: generated, kwhInjected: injected };
}

/** Minimal query surface of the Supabase client that the helpers use. */
type SupabaseLike = {
  from: (table: string) => any;
};

/**
 * Find a stored reading whose interval overlaps `[startMs, endMs)` for the
 * same meter. Rows without interval data are ignored: they cannot be compared
 * without inventing a boundary. The lookup is bounded; the accepted interval
 * is authoritative only after it is stored.
 */
export async function findOverlappingReadings(
  supabase: SupabaseLike,
  meterId: string,
  cooperativeId: string,
  startMs: number,
  endMs: number,
): Promise<{ id: string } | null> {
  const { data } = await supabase
    .from("readings")
    .select("id, interval_start, interval_end, reading_timestamp, interval_minutes")
    .eq("meter_id", meterId)
    .eq("cooperative_id", cooperativeId)
    .limit(200);

  if (!Array.isArray(data)) return null;

  for (const row of data as Array<Record<string, unknown>>) {
    const rowStart = row.interval_start
      ? Date.parse(String(row.interval_start))
      : Date.parse(String(row.reading_timestamp ?? ""));
    if (!Number.isFinite(rowStart)) continue;

    const rowInterval = Number(row.interval_minutes ?? 15);
    const rowEnd = row.interval_end
      ? Date.parse(String(row.interval_end))
      : rowStart + rowInterval * 60_000;
    if (!Number.isFinite(rowEnd)) continue;

    if (startMs < rowEnd && rowStart < endMs) {
      return { id: String(row.id) };
    }
  }

  return null;
}

export interface QuarantineInput {
  meter_id: string;
  cooperative_id: string;
  member_id?: string | null;
  reason: QuarantineReason;
  message: string;
  payload: Record<string, unknown>;
  schema_version: string;
  source_event_id: string | null;
  ingestion_idempotency_key?: string | null;
}

/**
 * Map the ingestion reason codes to the reason codes persisted by the
 * quarantine table. The response keeps the finer-grained reason; the stored
 * evidence uses the stable operational vocabulary.
 */
const QUARANTINE_REASON_CODES: Record<QuarantineReason, string> = {
  invalid_timestamp: "timestamp_unparseable",
  timestamp_in_future: "out_of_window_future",
  invalid_interval_bounds: "interval_invalid",
  interval_too_short: "interval_too_short",
  interval_too_long: "interval_too_long",
  overlapping_interval: "interval_overlap",
  negative_energy: "negative_energy",
  precision_exceeded: "precision_exceeded",
  capacity_exceeded: "capacity_exceeded",
};

function newQuarantineId(): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
  if (cryptoObj?.randomUUID) return cryptoObj.randomUUID();
  return `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Persist a rejected sample as quarantine evidence.
 *
 * Quarantined rows are never accepted evidence and never feed allocation or
 * credit operations, but they keep the full provenance so an administrator can
 * inspect and replay them explicitly.
 *
 * Returns null when the quarantine store is unavailable. The caller still
 * reports the rejection reason, so evidence is never silently accepted; it is
 * simply not retained in that case.
 */
export async function quarantineReading(
  supabase: SupabaseLike,
  input: QuarantineInput,
): Promise<string | null> {
  try {
    const id = newQuarantineId();
    const result = await supabase.from("reading_quarantine").insert({
      id,
      meter_id: input.meter_id,
      cooperative_id: input.cooperative_id,
      member_id: input.member_id ?? null,
      reason_code: QUARANTINE_REASON_CODES[input.reason],
      reason_detail: input.message,
      schema_version: input.schema_version,
      source_event_id: input.source_event_id,
      ingestion_idempotency_key: input.ingestion_idempotency_key ?? null,
      payload: input.payload,
      status: "quarantined",
    });

    if (result?.error) return null;
    return id;
  } catch {
    return null;
  }
}
