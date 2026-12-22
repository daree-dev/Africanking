export type MeterLifecycleEventType =
  | 'commissioned'
  | 'maintenance'
  | 'decommissioned'
  | 'reassigned';

export interface MeterLifecycleEvent {
  id: string;
  meterId: string;
  type: MeterLifecycleEventType;
  effectiveDate: string;
  recordedAt: string;
  recordedBy: string;
  /** Member the meter is assigned to after this event (cooperative member ownership). */
  memberId?: string;
  /** Previous member for reassignment events, preserved for audit history. */
  previousMemberId?: string;
  notes?: string;
}

export interface Meter {
  id: string;
  cooperativeId: string;
  /** Stable source identity of the physical device, preserved across lifecycle events. */
  sourceIdentity: string;
  unit: string;
  timezone: string;
  intervalMinutes: number;
  /** Current owning cooperative member, if assigned. */
  memberId?: string;
  status: 'active' | 'maintenance' | 'decommissioned';
  commissionedAt?: string;
  decommissionedAt?: string;
  lifecycle: MeterLifecycleEvent[];
}

export interface MeterReading {
  id: string;
  meterId: string;
  /** Source identity captured at ingestion time so historical readings stay attributable. */
  sourceIdentity: string;
  unit: string;
  intervalStart: string;
  intervalEnd: string;
  timezone: string;
  value: number;
  /** Ingestion provenance for duplicate delivery and safe replay handling. */
  ingestedAt: string;
  ingestionSource: string;
  /** Idempotency key used to detect duplicate delivery. */
  deliveryKey?: string;
  /** Set when a reading is superseded by an auditable correction. */
  supersededBy?: string;
  correctionOf?: string;
}

export interface MeterLifecycleEventInput {
  type: MeterLifecycleEventType;
  effectiveDate: string;
  memberId?: string;
  notes?: string;
}

export interface ReadingAcceptanceResult {
  accepted: boolean;
  reason?: 'meter_decommissioned' | 'duplicate_delivery' | 'invalid_interval';
}

/**
 * Determine whether a new reading may be accepted for a meter.
 * Decommissioned meters reject new readings while prior readings are retained.
 */
export function canAcceptReading(
  meter: Meter,
  reading: Pick<MeterReading, 'intervalStart' | 'intervalEnd' | 'deliveryKey'>,
  existing: MeterReading[] = [],
): ReadingAcceptanceResult {
  if (meter.status === 'decommissioned') {
    return { accepted: false, reason: 'meter_decommissioned' };
  }
  if (new Date(reading.intervalEnd) <= new Date(reading.intervalStart)) {
    return { accepted: false, reason: 'invalid_interval' };
  }
  if (
    reading.deliveryKey &&
    existing.some((r) => r.deliveryKey === reading.deliveryKey)
  ) {
    return { accepted: false, reason: 'duplicate_delivery' };
  }
  return { accepted: true };
}

/**
 * Apply a lifecycle event to a meter, recording it with its effective date and
 * updating the current status/ownership. Prior events are never removed.
 */
export function applyLifecycleEvent(
  meter: Meter,
  input: MeterLifecycleEventInput,
  recordedBy: string,
): Meter {
  const event: MeterLifecycleEvent = {
    id: `${meter.id}-${input.type}-${input.effectiveDate}`,
    meterId: meter.id,
    type: input.type,
    effectiveDate: input.effectiveDate,
    recordedAt: new Date().toISOString(),
    recordedBy,
    memberId: input.memberId,
    previousMemberId: input.type === 'reassigned' ? meter.memberId : undefined,
    notes: input.notes,
  };

  const next: Meter = {
    ...meter,
    lifecycle: [...meter.lifecycle, event],
  };

  switch (input.type) {
    case 'commissioned':
      next.status = 'active';
      next.commissionedAt = input.effectiveDate;
      if (input.memberId) next.memberId = input.memberId;
      break;
    case 'maintenance':
      next.status = 'maintenance';
      break;
    case 'decommissioned':
      next.status = 'decommissioned';
      next.decommissionedAt = input.effectiveDate;
      break;
    case 'reassigned':
      if (input.memberId) next.memberId = input.memberId;
      break;
  }

  return next;
}

/**
 * Return the meter identity and lifecycle history for display to authorized
 * cooperative roles. Callers are responsible for authorization checks.
 */
export function getMeterLifecycleHistory(meter: Meter): {
  identity: Pick<Meter, 'id' | 'sourceIdentity' | 'unit' | 'timezone' | 'intervalMinutes'>;
  history: MeterLifecycleEvent[];
} {
  return {
    identity: {
      id: meter.id,
      sourceIdentity: meter.sourceIdentity,
      unit: meter.unit,
      timezone: meter.timezone,
      intervalMinutes: meter.intervalMinutes,
    },
    history: [...meter.lifecycle].sort(
      (a, b) => new Date(a.effectiveDate).getTime() - new Date(b.effectiveDate).getTime(),
    ),
  };
}
