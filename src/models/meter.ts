export type MeterLifecycleEventType =
  | 'commissioned'
  | 'maintenance'
  | 'decommissioned'
  | 'reassigned';

export interface MeterLifecycleEvent {
  id: string;
  type: MeterLifecycleEventType;
  effectiveDate: string;
  recordedAt: string;
  recordedBy: string;
  /** Member id the meter is assigned to after this event (reassignment/commissioning). */
  memberId?: string;
  /** Previous member id for reassignment events, preserving ownership history. */
  previousMemberId?: string;
  /** Free-form note, e.g. maintenance reason or replacement device reference. */
  note?: string;
  /** Source identity of the device at the time of the event, preserving provenance. */
  sourceId?: string;
}

export interface Meter {
  id: string;
  cooperativeId: string;
  /** Stable source identity of the physical device, preserved across lifecycle events. */
  sourceId: string;
  /** Unit of the readings produced by this meter (e.g. "kWh"). */
  unit: string;
  /** IANA timezone used to interpret interval boundaries for this meter. */
  timezone: string;
  /** Interval length in minutes for readings from this meter. */
  intervalMinutes: number;
  /** Current owning member, derived from the latest lifecycle event. */
  memberId?: string;
  /** Ordered lifecycle history; never rewritten, only appended. */
  lifecycle: MeterLifecycleEvent[];
}

export interface MeterReading {
  id: string;
  meterId: string;
  /** Source identity captured at ingestion, preserving provenance. */
  sourceId: string;
  unit: string;
  /** Interval start/end in the meter's timezone semantics. */
  intervalStart: string;
  intervalEnd: string;
  value: number;
  /** Ingestion provenance for duplicate delivery and safe replay handling. */
  ingestedAt: string;
  /** Idempotency key so duplicate delivery does not create a second reading. */
  idempotencyKey?: string;
  /** Member the meter was assigned to when the reading was accepted. */
  memberId?: string;
}

/**
 * Returns the lifecycle state of a meter as of the given effective date.
 * Events are ordered by effectiveDate; the latest event at or before the
 * date determines the state. Defaults to the current time.
 */
export function getMeterStateAt(
  meter: Meter,
  at: string = new Date().toISOString(),
): MeterLifecycleEventType | 'unknown' {
  const atTime = Date.parse(at);
  let state: MeterLifecycleEventType | 'unknown' = 'unknown';
  for (const event of meter.lifecycle) {
    if (Date.parse(event.effectiveDate) <= atTime) {
      state = event.type;
    }
  }
  return state;
}

/**
 * A meter is decommissioned when its latest lifecycle event is a
 * decommissioning. New readings must be rejected in that state while prior
 * readings and their member associations are retained.
 */
export function isMeterDecommissioned(
  meter: Meter,
  at: string = new Date().toISOString(),
): boolean {
  return getMeterStateAt(meter, at) === 'decommissioned';
}

/**
 * Returns the member the meter was assigned to at the given effective date,
 * derived from the lifecycle history so historical readings keep their
 * original association.
 */
export function getMeterMemberAt(
  meter: Meter,
  at: string = new Date().toISOString(),
): string | undefined {
  const atTime = Date.parse(at);
  let memberId = meter.memberId;
  for (const event of meter.lifecycle) {
    if (Date.parse(event.effectiveDate) <= atTime && event.memberId !== undefined) {
      memberId = event.memberId;
    }
  }
  return memberId;
}

/**
 * Appends a lifecycle event to the meter, updating the current member when the
 * event carries a member assignment. History is append-only to keep an
 * auditable record of commissioning, maintenance, decommissioning, and
 * reassignment.
 */
export function recordMeterLifecycleEvent(
  meter: Meter,
  event: MeterLifecycleEvent,
): Meter {
  const lifecycle = [...meter.lifecycle, event].sort(
    (a, b) => Date.parse(a.effectiveDate) - Date.parse(b.effectiveDate),
  );
  const memberId = event.memberId !== undefined ? event.memberId : meter.memberId;
  return { ...meter, lifecycle, memberId };
}

/**
 * Validates whether a new reading may be accepted for a meter at the given
 * effective date. Decommissioned meters reject new readings; prior readings
 * are untouched.
 */
export function canAcceptReading(
  meter: Meter,
  at: string = new Date().toISOString(),
): { accepted: boolean; reason?: string } {
  if (isMeterDecommissioned(meter, at)) {
    return { accepted: false, reason: 'Meter is decommissioned' };
  }
  return { accepted: true };
}
