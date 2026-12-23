import { NextRequest, NextResponse } from "next/server"
import { supabase } from "@/lib/supabase"
import { requireAuth, isSession } from "@/lib/auth/middleware"
import { safeCatchError } from "@/lib/errors/safe-error"
import {
  SUPPORTED_METER_INGESTION_VERSIONS,
  type MeterIngestionVersion,
} from "@/lib/validation/schemas"
import {
  DEFAULT_INGESTION_POLICY,
  findOverlappingReadings,
  normalizeReadingTimestamp,
  quarantineReading,
  validateIntervalBounds,
  validateReadingEnergy,
  type IngestionPolicy,
  type QuarantineReason,
} from "@/lib/metering/reading-validation"
import { normalizeTimestamp } from "@/lib/meters/timestamp-integrity"

/**
 * POST /api/meters/readings
 *
 * Versioned bulk meter ingestion (issues #11, #12, #173).
 *
 * Full contract: docs/measurement/bulk-reading-semantics.md.
 *
 * - Every sample is validated before anything is persisted. Each outcome
 *   carries the zero-based `index` of the submitted sample and `source_event_id`
 *   when the caller supplied one, so callers can map outcomes to inputs.
 * - `acceptance_mode` selects batch semantics:
 *     * "partial" (default) — valid samples are committed; invalid/conflicting
 *       samples are reported per item and never block their siblings.
 *     * "all_or_nothing" — if any sample fails validation or conflicts with
 *       stored evidence, nothing in the batch is written (HTTP 422).
 * - Each accepted row carries `ingestion_idempotency_key`; the unique index on
 *   `(cooperative_id, ingestion_idempotency_key)` commits the reading and its
 *   idempotency record in the same statement. Duplicate delivery resolves to
 *   the stored row; a value conflict is reported, never merged or overwritten.
 */

type AcceptanceMode = "partial" | "all_or_nothing"
const ACCEPTANCE_MODES: readonly AcceptanceMode[] = ["partial", "all_or_nothing"]

type ReadingOutcomeStatus =
  | "created"
  | "duplicate"
  | "conflict"
  | "quarantined"
  | "rejected"

interface ReadingOutcome {
  /** Zero-based position in the submitted `readings` array. */
  index: number
  /** Stable source identity when the caller supplied one. */
  source_event_id?: string | null
  status: ReadingOutcomeStatus
  /** Stored row id for created/duplicate outcomes. */
  reading_id: string | null
  /** Stored row that caused a duplicate or conflict. */
  existing_id?: string
  /** Machine-readable rejection/quarantine reason. */
  reason?: QuarantineReason
  /** Quarantine record id when evidence was retained. */
  quarantine_id?: string
  /** Field-level errors for structurally invalid samples. */
  errors?: string[]
  error?: string
}

interface SubmittedReading {
  kwh_injected?: number
  kwh_generated?: number
  reading_timestamp?: string
  reading_date?: string
  reading_date_timestamp?: string
  power_watts?: number
  interval_minutes?: number
  kwh_self_consumed?: number
  interval_start?: string
  interval_end?: string
  source_event_id?: string
  source_metadata?: Record<string, unknown>
}

interface AcceptedSample {
  utcIso: string
  utcMs: number
  sourceTimestamp: string
  sourceOffsetMinutes: number | null
  intervalMinutes: number
  intervalEndMs: number
  kwhGenerated: number
  kwhInjected: number
  idempotencyKey: string
}

interface PlannedReading {
  index: number
  reading: SubmittedReading
  sourceEventId: string | null
  accepted?: AcceptedSample
  rejection?: {
    status: "rejected" | "quarantined"
    reason?: QuarantineReason
    errors?: string[]
    message: string
  }
}

type PreflightResult =
  | { kind: "ready" }
  | { kind: "duplicate"; existing: ExistingReading }
  | { kind: "conflict"; existing: ExistingReading; message: string }
  | { kind: "overlap"; existingId: string }

interface ExistingReading {
  id: string
  kwh_generated?: number | null
  kwh_injected?: number | null
  reading_timestamp?: string | null
}

interface MeterContext {
  meterId: string
  cooperativeId: string
  memberId: string | null
  capacityKw: number | null
  schemaVersion: MeterIngestionVersion
}

function requestError(code: string, message: string, status: number, extra?: Record<string, unknown>) {
  return NextResponse.json({ error: code, message, ...(extra ?? {}) }, { status })
}

/**
 * Structural validation of one submitted sample. It never decides acceptance —
 * it only reports field-level errors so a malformed sample cannot abort the
 * batch.
 */
function structuralErrors(raw: unknown, version: MeterIngestionVersion): string[] {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return ["reading must be an object"]
  }

  const reading = raw as SubmittedReading
  const errors: string[] = []

  for (const field of [
    "kwh_injected",
    "kwh_generated",
    "kwh_self_consumed",
    "power_watts",
  ] as const) {
    const value = reading[field]
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
      errors.push(`${field} must be a finite number`)
    }
  }

  if (reading.interval_minutes !== undefined && !Number.isInteger(reading.interval_minutes)) {
    errors.push("interval_minutes must be an integer")
  }

  for (const field of [
    "reading_timestamp",
    "reading_date",
    "reading_date_timestamp",
    "interval_start",
    "interval_end",
    "source_event_id",
  ] as const) {
    const value = reading[field]
    if (value !== undefined && typeof value !== "string") {
      errors.push(`${field} must be a string`)
    }
  }

  if (reading.kwh_injected === undefined && reading.kwh_generated === undefined) {
    errors.push("kwh_injected or kwh_generated required")
  }
  if (
    reading.kwh_injected === undefined &&
    reading.kwh_generated !== undefined &&
    reading.kwh_self_consumed === undefined
  ) {
    errors.push("kwh_self_consumed required when kwh_injected is missing")
  }
  if (
    reading.kwh_generated !== undefined &&
    reading.kwh_self_consumed !== undefined &&
    reading.kwh_self_consumed > reading.kwh_generated
  ) {
    errors.push("kwh_self_consumed cannot exceed kwh_generated")
  }
  if (
    reading.source_metadata !== undefined &&
    (reading.source_metadata === null ||
      typeof reading.source_metadata !== "object" ||
      Array.isArray(reading.source_metadata))
  ) {
    errors.push("source_metadata must be an object")
  }
  if (version === "v2" && (typeof reading.source_event_id !== "string" || !reading.source_event_id)) {
    errors.push("source_event_id is required for schema_version v2")
  }

  return errors
}

/** Idempotency key for a sample: stable across retries, unique per meter. */
function buildIdempotencyKey(
  meterId: string,
  sourceEventId: string | null,
  utcIso: string,
  intervalMinutes: number,
): string {
  return `${meterId}:${sourceEventId ?? `ts-${utcIso}`}:${intervalMinutes}`
}

function getNetInjectedKwh(kwhGenerated: number, kwhSelfConsumed: number) {
  return Math.max(0, kwhGenerated - kwhSelfConsumed)
}

/**
 * Fetch a stored reading matching the sample's idempotency identity.
 * Kept as one query so the replay path stays cheap and deterministic.
 */
async function findExistingReading(
  meterId: string,
  sourceEventId: string | null,
  utcIso: string,
  intervalMinutes: number,
): Promise<ExistingReading | null> {
  let query = supabase
    .from("readings")
    .select("id, kwh_generated, kwh_injected, reading_timestamp")
    .eq("meter_id", meterId)
    .eq("interval_minutes", intervalMinutes)

  query = sourceEventId
    ? query.eq("source_event_id", sourceEventId)
    : query.eq("reading_timestamp", utcIso)

  const { data } = await query.limit(2)
  if (Array.isArray(data) && data.length > 0) {
    return data[0] as ExistingReading
  }
  return null
}

function classifyExisting(plan: PlannedReading, existing: ExistingReading): PreflightResult {
  const submitted = plan.accepted!
  const storedKwh = Number(existing.kwh_generated ?? existing.kwh_injected)
  const valueMatches = Math.abs(storedKwh - submitted.kwhGenerated) < 0.0001
  const timestampMatches =
    existing.reading_timestamp == null ||
    new Date(existing.reading_timestamp).getTime() === submitted.utcMs

  if (valueMatches && timestampMatches) {
    return { kind: "duplicate", existing }
  }

  return {
    kind: "conflict",
    existing,
    message:
      existing.reading_timestamp != null && !timestampMatches
        ? `Conflict: stored interval start=${existing.reading_timestamp}, submitted=${submitted.utcIso}. Submit a correction instead of rewriting evidence.`
        : `Value conflict: stored=${existing.kwh_generated ?? existing.kwh_injected}, submitted=${submitted.kwhGenerated}. Submit a correction instead of rewriting evidence.`,
  }
}

/**
 * Persist one validated sample. The reading row and its idempotency record are
 * the same insert statement, so a crash between them is impossible. A unique
 * violation means a concurrent delivery won the race; the stored row is
 * reported instead of creating a duplicate.
 */
async function insertReading(
  plan: PlannedReading,
  context: MeterContext,
): Promise<ReadingOutcome> {
  const accepted = plan.accepted!
  const reading = plan.reading

  const row: Record<string, unknown> = {
    meter_id: context.meterId,
    cooperative_id: context.cooperativeId,
    kwh_generated: accepted.kwhGenerated,
    kwh_injected: accepted.kwhInjected,
    kwh_self_consumed: reading.kwh_self_consumed ?? null,
    power_watts: reading.power_watts ?? null,
    interval_minutes: accepted.intervalMinutes,
    reading_timestamp: accepted.utcIso,
    reading_date: reading.reading_date ?? null,
    interval_start: new Date(accepted.utcMs).toISOString(),
    interval_end: new Date(accepted.intervalEndMs).toISOString(),
    source: "meter",
    status: "pending",
    schema_version: context.schemaVersion,
    // Traceability: original source value and offset are retained verbatim.
    source_timestamp: accepted.sourceTimestamp,
    source_offset_minutes: accepted.sourceOffsetMinutes,
    // Idempotency record committed atomically with the reading row.
    ingestion_idempotency_key: accepted.idempotencyKey,
  }

  if (plan.sourceEventId) row.source_event_id = plan.sourceEventId
  if (reading.source_metadata) row.source_metadata = reading.source_metadata

  const result = await supabase.from("readings").insert(row).select("id").single()

  if (result?.error) {
    // 23505 = unique_violation: another delivery of the same sample committed
    // first. Resolve to the stored row instead of failing the batch item.
    if (isUniqueViolation(result.error)) {
      const winner = await findExistingReading(
        context.meterId,
        plan.sourceEventId,
        accepted.utcIso,
        accepted.intervalMinutes,
      )
      if (winner) {
        return existingOutcome(plan, classifyExisting(plan, winner))
      }
      return {
        index: plan.index,
        source_event_id: plan.sourceEventId,
        status: "conflict",
        reading_id: null,
        error: "Idempotency key already exists but the stored row could not be read",
      }
    }
    return {
      index: plan.index,
      source_event_id: plan.sourceEventId,
      status: "rejected",
      reading_id: null,
      error: result.error.message,
    }
  }

  if (!result?.data?.id) {
    return {
      index: plan.index,
      source_event_id: plan.sourceEventId,
      status: "rejected",
      reading_id: null,
      error: "Insert did not return a stored row id",
    }
  }

  return {
    index: plan.index,
    source_event_id: plan.sourceEventId,
    status: "created",
    reading_id: String(result.data.id),
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireAuth()
    if (!isSession(session)) return session

    let body: Record<string, unknown>
    try {
      const parsed = await req.json()
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return requestError("invalid_body", "Request body must be a JSON object", 400)
      }
      body = parsed as Record<string, unknown>
    } catch {
      return requestError("invalid_json", "Request body must be valid JSON", 400)
    }

    // --- Request-level validation (nothing is persisted yet) ---------------
    const rawVersion = body.schema_version
    if (rawVersion && !SUPPORTED_METER_INGESTION_VERSIONS.includes(rawVersion as MeterIngestionVersion)) {
      return requestError(
        "unsupported_schema_version",
        `Schema version '${String(rawVersion)}' is not supported.`,
        400,
        { supported_versions: SUPPORTED_METER_INGESTION_VERSIONS },
      )
    }
    // v1 stays the default so existing integrations keep working.
    const schemaVersion = (rawVersion as MeterIngestionVersion | undefined) ?? "v1"

    const rawMode = body.acceptance_mode
    if (rawMode !== undefined && !ACCEPTANCE_MODES.includes(rawMode as AcceptanceMode)) {
      return requestError(
        "invalid_acceptance_mode",
        `acceptance_mode must be one of: ${ACCEPTANCE_MODES.join(", ")}`,
        400,
        { supported_acceptance_modes: ACCEPTANCE_MODES },
      )
    }
    const acceptanceMode = (rawMode as AcceptanceMode | undefined) ?? "partial"

    const readings = body.readings
    if (!Array.isArray(readings) || readings.length === 0) {
      return requestError("invalid_readings", "readings must be a non-empty array", 400)
    }
    if (readings.length > 1000) {
      return requestError("batch_too_large", "readings must not exceed 1000 items", 400)
    }

    // v2 requires a stable source identity per sample. This is part of the
    // envelope contract, not a per-sample semantic value check.
    if (schemaVersion === "v2") {
      const missing = readings
        .map((raw, index) => ({ raw, index }))
        .filter(
          ({ raw }) =>
            raw === null ||
            typeof raw !== "object" ||
            Array.isArray(raw) ||
            typeof (raw as SubmittedReading).source_event_id !== "string" ||
            !(raw as SubmittedReading).source_event_id,
        )
      if (missing.length > 0) {
        return NextResponse.json(
          {
            error: "Validation failed",
            errors: missing.map(({ index }) => `readings.${index}.source_event_id: source_event_id is required for schema_version v2`),
            details: missing.map(({ index }) => ({
              field: `readings.${index}.source_event_id`,
              message: "source_event_id is required for schema_version v2",
            })),
          },
          { status: 400 },
        )
      }
    }

    // Resolve the meter (v2 may supply serial_number + cooperative_id instead).
    let meterId = typeof body.meter_id === "string" ? body.meter_id : ""
    if (!meterId && typeof body.serial_number === "string" && typeof body.cooperative_id === "string") {
      const { data: found } = await supabase
        .from("meters")
        .select("id")
        .eq("serial_number", body.serial_number)
        .eq("cooperative_id", body.cooperative_id)
        .single()
      if (!found) {
        return requestError("meter_not_found", "Meter not found by serial_number + cooperative_id", 404)
      }
      meterId = String(found.id)
    }
    if (!meterId) {
      return requestError("invalid_meter", "meter_id or (serial_number + cooperative_id) is required", 400)
    }

    const { data: meter, error: meterError } = await supabase
      .from("meters")
      .select("id, cooperative_id, status, capacity_kw, member_id")
      .eq("id", meterId)
      .single()

    if (meterError || !meter) {
      return requestError("meter_not_found", "Meter not found", 404)
    }
    if (meter.status !== "active") {
      return NextResponse.json(
        {
          error: `Meter status is '${meter.status}', expected 'active'`,
          code: "meter_inactive",
        },
        { status: 400 },
      )
    }
    if (!session.cooperative_ids.includes(meter.cooperative_id)) {
      return NextResponse.json({ error: "access_denied", message: "Access denied" }, { status: 403 })
    }

    const context: MeterContext = {
      meterId,
      cooperativeId: String(meter.cooperative_id),
      memberId: typeof meter.member_id === "string" ? meter.member_id : null,
      capacityKw: typeof meter.capacity_kw === "number" && Number.isFinite(meter.capacity_kw)
        ? meter.capacity_kw
        : null,
      schemaVersion,
    }

    // --- Phase 1: validate every sample before any persistence -------------
    const policy: IngestionPolicy = DEFAULT_INGESTION_POLICY
    const nowMs = Date.now()
    const plans: PlannedReading[] = []
    const batchIntervals: Array<{ index: number; startMs: number; endMs: number }> = []

    for (let index = 0; index < readings.length; index++) {
      const raw = readings[index]
      const rawSourceEventId =
        raw && typeof raw === "object" && typeof (raw as SubmittedReading).source_event_id === "string"
          ? ((raw as SubmittedReading).source_event_id as string)
          : ""
      const sourceEventId = rawSourceEventId.length > 0 ? rawSourceEventId : null

      const errors = structuralErrors(raw, schemaVersion)
      if (errors.length > 0) {
        plans.push({
          index,
          reading: (raw ?? {}) as SubmittedReading,
          sourceEventId,
          rejection: { status: "rejected", errors, message: errors[0]! },
        })
        continue
      }

      const reading = raw as SubmittedReading

      let startSource =
        reading.interval_start ?? reading.reading_timestamp ?? reading.reading_date ?? reading.reading_date_timestamp
      // A date-only daily reading maps to UTC midnight.
      if (typeof startSource === "string" && /^\d{4}-\d{2}-\d{2}$/.test(startSource)) {
        startSource = `${startSource}T00:00:00`
      }
      const ts = normalizeReadingTimestamp(startSource, policy, nowMs)
      if (!ts.ok) {
        plans.push({
          index,
          reading,
          sourceEventId,
          rejection: { status: "quarantined", reason: ts.reason, message: ts.message },
        })
        continue
      }

      // Explicit interval_end (when supplied) is authoritative over the
      // interval_minutes-derived end. Validate it before computing bounds.
      let explicitEndMs: number | null = null
      if (reading.interval_end !== undefined) {
        const end = normalizeTimestamp(reading.interval_end)
        if (!end.ok) {
          plans.push({
            index,
            reading,
            sourceEventId,
            rejection: {
              status: "quarantined",
              reason: "invalid_interval_bounds",
              message: `interval_end: ${end.message}`,
            },
          })
          continue
        }
        explicitEndMs = end.utcMs
      }

      let intervalMinutes: number
      let effectiveEndMs: number

      if (explicitEndMs !== null) {
        if (explicitEndMs <= ts.utcMs) {
          plans.push({
            index,
            reading,
            sourceEventId,
            rejection: {
              status: "quarantined",
              reason: "invalid_interval_bounds",
              message: "interval_end must be strictly after the interval start",
            },
          })
          continue
        }
        const durationMinutes = (explicitEndMs - ts.utcMs) / 60_000
        const interval = validateIntervalBounds(durationMinutes, policy)
        if (!interval.ok || !Number.isInteger(durationMinutes)) {
          plans.push({
            index,
            reading,
            sourceEventId,
            rejection: {
              status: "quarantined",
              reason: interval.ok ? "invalid_interval_bounds" : interval.reason,
              message: interval.ok
                ? "Interval duration must be a whole number of minutes"
                : interval.message,
            },
          })
          continue
        }
        intervalMinutes = durationMinutes
        effectiveEndMs = explicitEndMs
      } else {
        const interval = validateIntervalBounds(reading.interval_minutes, policy)
        if (!interval.ok) {
          plans.push({
            index,
            reading,
            sourceEventId,
            rejection: { status: "quarantined", reason: interval.reason, message: interval.message },
          })
          continue
        }
        intervalMinutes = interval.interval_minutes
        effectiveEndMs = ts.utcMs + intervalMinutes * 60_000
      }

      const generatedInput = reading.kwh_generated ?? reading.kwh_injected
      const injectedInput =
        reading.kwh_injected ??
        getNetInjectedKwh(generatedInput ?? 0, reading.kwh_self_consumed ?? 0)

      const energy = validateReadingEnergy(
        {
          kwh_generated: generatedInput,
          kwh_injected: injectedInput,
          kwh_self_consumed: reading.kwh_self_consumed,
          power_watts: reading.power_watts,
          interval_minutes: intervalMinutes,
          capacity_kw: context.capacityKw,
        },
        policy,
      )
      if (!energy.ok) {
        plans.push({
          index,
          reading,
          sourceEventId,
          rejection: { status: "quarantined", reason: energy.reason, message: energy.message },
        })
        continue
      }

      const intraBatchOverlap = batchIntervals.find(
        (b) => ts.utcMs < b.endMs && b.startMs < effectiveEndMs,
      )
      if (intraBatchOverlap) {
        plans.push({
          index,
          reading,
          sourceEventId,
          rejection: {
            status: "quarantined",
            reason: "overlapping_interval",
            message: `Interval overlaps reading at index ${intraBatchOverlap.index} in the same batch`,
          },
        })
        continue
      }

      batchIntervals.push({ index, startMs: ts.utcMs, endMs: effectiveEndMs })
      plans.push({
        index,
        reading,
        sourceEventId,
        accepted: {
          utcIso: ts.utcIso,
          utcMs: ts.utcMs,
          sourceTimestamp: ts.sourceTimestamp,
          sourceOffsetMinutes: ts.sourceOffsetMinutes,
          intervalMinutes,
          intervalEndMs: effectiveEndMs,
          kwhGenerated: energy.kwhGenerated,
          kwhInjected: energy.kwhInjected,
          idempotencyKey: buildIdempotencyKey(
            context.meterId,
            sourceEventId,
            ts.utcIso,
            intervalMinutes,
          ),
        },
      })
    }

    const rejectedPlans = plans.filter((p) => p.rejection)

    // --- All-or-nothing: stop before writing anything -----------------------
    if (acceptanceMode === "all_or_nothing" && rejectedPlans.length > 0) {
      return allOrNothingFailure(plans, context, schemaVersion, acceptanceMode)
    }

    // --- Phase 2: check stored evidence before any writes -------------------
    const preflight = new Map<number, PreflightResult>()
    for (const plan of plans) {
      if (plan.rejection) continue
      const accepted = plan.accepted!
      const existing = await findExistingReading(
        context.meterId,
        plan.sourceEventId,
        accepted.utcIso,
        accepted.intervalMinutes,
      )
      if (existing) {
        preflight.set(plan.index, classifyExisting(plan, existing))
        continue
      }
      const overlap = await findOverlappingReadings(
        supabase,
        context.meterId,
        context.cooperativeId,
        accepted.utcMs,
        accepted.intervalEndMs,
      )
      if (overlap) {
        preflight.set(plan.index, { kind: "overlap", existingId: overlap.id })
      } else {
        preflight.set(plan.index, { kind: "ready" })
      }
    }

    if (acceptanceMode === "all_or_nothing") {
      const blocking = plans.some((plan) => {
        const result = preflight.get(plan.index)
        return result?.kind === "conflict" || result?.kind === "overlap"
      })
      if (blocking) {
        return allOrNothingFailure(plans, context, schemaVersion, acceptanceMode, preflight)
      }
    }

    // --- Phase 3: commit ----------------------------------------------------
    const outcomes: ReadingOutcome[] = []

    for (const plan of plans) {
      if (plan.rejection) {
        const outcome = rejectionOutcome(plan)
        if (
          acceptanceMode === "partial" &&
          plan.rejection.status === "quarantined" &&
          plan.rejection.reason
        ) {
          const quarantineId = await quarantineReading(supabase, {
            meter_id: context.meterId,
            cooperative_id: context.cooperativeId,
            member_id: context.memberId,
            reason: plan.rejection.reason,
            message: plan.rejection.message,
            payload: plan.reading as Record<string, unknown>,
            schema_version: schemaVersion,
            source_event_id: plan.sourceEventId,
            ingestion_idempotency_key: null,
          })
          outcomes.push({ ...outcome, quarantine_id: quarantineId ?? undefined })
        } else {
          outcomes.push(outcome)
        }
        continue
      }

      const checked = preflight.get(plan.index) ?? { kind: "ready" as const }

      if (checked.kind === "duplicate" || checked.kind === "conflict") {
        outcomes.push(existingOutcome(plan, checked))
        continue
      }

      if (checked.kind === "overlap") {
        if (acceptanceMode === "all_or_nothing") {
          outcomes.push(pendingOutcome(plan))
        } else {
          outcomes.push(await quarantinedOverlapOutcome(plan, checked.existingId, context))
        }
        continue
      }

      outcomes.push(await insertReading(plan, context))
    }

    const summary = summaryOf(outcomes)

    return NextResponse.json(
      {
        schema_version: schemaVersion,
        acceptance_mode: acceptanceMode,
        persisted: summary.created + summary.duplicates > 0,
        summary,
        outcomes,
      },
      { status: 201 },
    )
  } catch (err) {
    return safeCatchError(err)
  }
}

function allOrNothingFailure(
  plans: PlannedReading[],
  context: MeterContext,
  schemaVersion: MeterIngestionVersion,
  acceptanceMode: AcceptanceMode,
  preflight?: Map<number, PreflightResult>,
) {
  const outcomes: ReadingOutcome[] = plans.map((plan) => {
    if (plan.rejection) return rejectionOutcome(plan)
    const checked = preflight?.get(plan.index)
    if (checked?.kind === "conflict") return existingOutcome(plan, checked)
    if (checked?.kind === "overlap") {
      return {
        index: plan.index,
        source_event_id: plan.sourceEventId,
        status: "quarantined",
        reading_id: null,
        existing_id: checked.existingId,
        reason: "overlapping_interval",
        error: `Interval overlaps existing reading ${checked.existingId}`,
      }
    }
    return pendingOutcome(plan)
  })

  return NextResponse.json(
    {
      schema_version: schemaVersion,
      acceptance_mode: acceptanceMode,
      persisted: false,
      message: "No reading was persisted: the batch failed validation in all_or_nothing mode.",
      summary: summaryOf(outcomes),
      outcomes,
    },
    { status: 422 },
  )
}

function rejectionOutcome(plan: PlannedReading): ReadingOutcome {
  const rejection = plan.rejection!
  return {
    index: plan.index,
    source_event_id: plan.sourceEventId,
    status: rejection.status,
    reading_id: null,
    ...(rejection.reason ? { reason: rejection.reason } : {}),
    ...(rejection.errors ? { errors: rejection.errors } : {}),
    error: rejection.message,
  }
}

function pendingOutcome(plan: PlannedReading): ReadingOutcome {
  // Validation passed but nothing was written because a sibling sample failed
  // in all_or_nothing mode. The outcome is explicit, not silent.
  return {
    index: plan.index,
    source_event_id: plan.sourceEventId,
    status: "rejected",
    reading_id: null,
    error: "Not persisted: another sample in this batch failed validation",
  }
}

function existingOutcome(plan: PlannedReading, result: PreflightResult): ReadingOutcome {
  if (result.kind === "duplicate") {
    return {
      index: plan.index,
      source_event_id: plan.sourceEventId,
      status: "duplicate",
      reading_id: String(result.existing.id),
      existing_id: String(result.existing.id),
    }
  }
  if (result.kind === "conflict") {
    return {
      index: plan.index,
      source_event_id: plan.sourceEventId,
      status: "conflict",
      reading_id: null,
      existing_id: String(result.existing.id),
      error: result.message,
    }
  }
  return pendingOutcome(plan)
}

async function quarantinedOverlapOutcome(
  plan: PlannedReading,
  existingId: string,
  context: MeterContext,
): Promise<ReadingOutcome> {
  const message = `Interval overlaps existing reading ${existingId}`
  const quarantineId = await quarantineReading(supabase, {
    meter_id: context.meterId,
    cooperative_id: context.cooperativeId,
    member_id: context.memberId,
    reason: "overlapping_interval",
    message,
    payload: plan.reading as Record<string, unknown>,
    schema_version: context.schemaVersion,
    source_event_id: plan.sourceEventId,
    ingestion_idempotency_key: null,
  })
  return {
    index: plan.index,
    source_event_id: plan.sourceEventId,
    status: "quarantined",
    reading_id: null,
    existing_id: existingId,
    reason: "overlapping_interval",
    ...(quarantineId ? { quarantine_id: quarantineId } : {}),
    error: message,
  }
}

function summaryOf(outcomes: readonly ReadingOutcome[]) {
  const created = outcomes.filter((o) => o.status === "created").length
  const duplicates = outcomes.filter((o) => o.status === "duplicate").length
  const conflicts = outcomes.filter((o) => o.status === "conflict").length
  const quarantined = outcomes.filter((o) => o.status === "quarantined").length
  const rejected = outcomes.filter((o) => o.status === "rejected").length
  const accepted = created + duplicates
  return {
    total: outcomes.length,
    accepted,
    created,
    duplicates,
    conflicts,
    quarantined,
    rejected,
    partial: accepted > 0 && accepted < outcomes.length,
  }
}

function isUniqueViolation(error: { code?: string; message?: string }): boolean {
  return error.code === "23505" || /duplicate key|unique constraint/i.test(error.message ?? "")
}
