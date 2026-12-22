/**
 * Meter lifecycle, commissioning, and ownership history.
 *
 * Tracks commissioning, maintenance, decommissioning, and reassignment events
 * with effective dates so historical readings can always be attributed to the
 * device and member that produced them. This is cooperative-management
 * bookkeeping only; it is not an external certificate marketplace or a claim
 * of I-REC/ESG certification.
 */

export type MeterLifecycleEventType =
  | 'commissioning'
  | 'maintenance'
  | 'decommissioning'
  | 'reassignment';

export type MeterStatus = 'active' | 'maintenance' | 'decommissioned';

export interface MeterLifecycleEvent {
  id: string;
  meterId: string;
  type: MeterLifecycleEventType;
  /** ISO-8601 timestamp at which the event takes effect. */
  effectiveAt: string;
  /** ISO-8601 timestamp at which the event was recorded (audit trail). */
  recordedAt: string;
  /** Member the meter is assigned to after this event, when applicable. */
  memberId?: string;
  /** Previous member for reassignment events. */
  previousMemberId?: string;
  /** Free-form note (reason, work order, etc.). */
  note?: string;
  /** Actor who recorded the event. */
  recordedBy?: string;
}

export interface MeterLifecycleState {
  meterId: string;
  status: MeterStatus;
  /** Member currently responsible for the meter, if any. */
  currentMemberId?: string;
  /** Effective date of the current status. */
  statusEffectiveAt?: string;
  /** Full ordered history of lifecycle events. */
  history: MeterLifecycleEvent[];
}

export interface ReadingAcceptanceResult {
  accepted: boolean;
  reason?: string;
}

const STATUS_BY_EVENT: Record<MeterLifecycleEventType, MeterStatus> = {
  commissioning: 'active',
  maintenance: 'maintenance',
  decommissioning: 'decommissioned',
  reassignment: 'active',
};

function sortByEffectiveAt(events: MeterLifecycleEvent[]): MeterLifecycleEvent[] {
  return [...events].sort((a, b) => {
    const diff = Date.parse(a.effectiveAt) - Date.parse(b.effectiveAt);
    if (diff !== 0) return diff;
    return Date.parse(a.recordedAt) - Date.parse(b.recordedAt);
  });
}

/**
 * Derive the current lifecycle state of a meter from its event history.
 * Events are applied in effective-date order so out-of-order ingestion still
 * yields a deterministic state.
 */
export function deriveMeterLifecycle(
  meterId: string,
  events: MeterLifecycleEvent[],
): MeterLifecycleState {
  const ordered = sortByEffectiveAt(events.filter((e) => e.meterId === meterId));
  let status: MeterStatus = 'active';
  let currentMemberId: string | undefined;
  let statusEffectiveAt: string | undefined;

  for (const event of ordered) {
    status = STATUS_BY_EVENT[event.type];
    statusEffectiveAt = event.effectiveAt;
    if (event.type === 'reassignment' && event.memberId) {
      currentMemberId = event.memberId;
    } else if (event.type === 'commissioning' && event.memberId) {
      currentMemberId = event.memberId;
    }
  }

  return {
    meterId,
    status,
    currentMemberId,
    statusEffectiveAt,
    history: ordered,
  };
}

/**
 * Determine whether a new reading may be accepted for a meter at a given
 * timestamp. Readings from decommissioned meters are rejected, while prior
 * readings and their associations are retained untouched.
 */
export function canAcceptReading(
  state: MeterLifecycleState,
  readingTimestamp: string,
): ReadingAcceptanceResult {
  if (state.status !== 'decommissioned') {
    return { accepted: true };
  }

  const decommissionedAt = state.statusEffectiveAt
    ? Date.parse(state.statusEffectiveAt)
    : undefined;
  const readingAt = Date.parse(readingTimestamp);

  // Readings that predate decommissioning remain valid historical evidence.
  if (decommissionedAt !== undefined && readingAt < decommissionedAt) {
    return { accepted: true };
  }

  return {
    accepted: false,
    reason: 'Meter is decommissioned; new readings are not accepted.',
  };
}

/**
 * Resolve which member owned a meter at a given timestamp, using the
 * effective-dated reassignment history. Returns undefined when no ownership
 * event precedes the timestamp.
 */
export function resolveOwnerAt(
  events: MeterLifecycleEvent[],
  meterId: string,
  timestamp: string,
): string | undefined {
  const target = Date.parse(timestamp);
  const ordered = sortByEffectiveAt(events.filter((e) => e.meterId === meterId));
  let owner: string | undefined;

  for (const event of ordered) {
    if (Date.parse(event.effectiveAt) > target) break;
    if (event.memberId) {
      owner = event.memberId;
    }
  }

  return owner;
}

/**
 * Build a lifecycle event with a generated id and recorded timestamp.
 * Callers supply the effective date and event-specific fields.
 */
export function createLifecycleEvent(
  input: Omit<MeterLifecycleEvent, 'id' | 'recordedAt'> & {
    id?: string;
    recordedAt?: string;
  },
): MeterLifecycleEvent {
  const recordedAt = input.recordedAt ?? new Date().toISOString();
  const id =
    input.id ??
    `${input.meterId}:${input.type}:${input.effectiveAt}:${recordedAt}`;

  return {
    ...input,
    id,
    recordedAt,
  };
}
