import React, { useMemo, useState } from 'react';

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
  note?: string;
  /** For reassignment events: the member the meter was assigned to before/after. */
  fromMemberId?: string;
  toMemberId?: string;
}

export interface Meter {
  id: string;
  serialNumber: string;
  label: string;
  /** Current owning cooperative member, if any. */
  memberId?: string;
  memberName?: string;
  /** Derived from lifecycle history; kept for display convenience. */
  status: 'active' | 'maintenance' | 'decommissioned';
  lifecycle: MeterLifecycleEvent[];
}

export interface MeterManagementProps {
  meters: Meter[];
  /** Whether the current user may record lifecycle events and reassign meters. */
  canManageLifecycle: boolean;
  /** Whether the current user may view meter identity and lifecycle history. */
  canViewHistory: boolean;
  onRecordEvent: (
    meterId: string,
    event: Omit<MeterLifecycleEvent, 'id' | 'recordedAt' | 'recordedBy'>,
  ) => void;
}

const EVENT_LABELS: Record<MeterLifecycleEventType, string> = {
  commissioned: 'Commissioned',
  maintenance: 'Maintenance',
  decommissioned: 'Decommissioned',
  reassigned: 'Reassigned',
};

function sortByEffectiveDate(events: MeterLifecycleEvent[]): MeterLifecycleEvent[] {
  return [...events].sort((a, b) => {
    const byDate = a.effectiveDate.localeCompare(b.effectiveDate);
    return byDate !== 0 ? byDate : a.recordedAt.localeCompare(b.recordedAt);
  });
}

/**
 * Derives the meter's current status from its lifecycle history. A decommissioned
 * event is terminal: once a meter is decommissioned it cannot accept new readings,
 * even if later events exist. Prior readings and associations are retained by the
 * caller and are never removed here.
 */
export function deriveMeterStatus(events: MeterLifecycleEvent[]): Meter['status'] {
  const ordered = sortByEffectiveDate(events);
  let status: Meter['status'] = 'active';
  for (const event of ordered) {
    if (event.type === 'decommissioned') {
      status = 'decommissioned';
    } else if (event.type === 'maintenance' && status !== 'decommissioned') {
      status = 'maintenance';
    } else if (event.type === 'commissioned' && status !== 'decommissioned') {
      status = 'active';
    }
  }
  return status;
}

/**
 * A meter accepts new readings only while it is active. Decommissioned meters
 * reject new readings while their historical readings remain intact.
 */
export function canAcceptReadings(meter: Meter): boolean {
  return deriveMeterStatus(meter.lifecycle) === 'active';
}

interface EventFormState {
  type: MeterLifecycleEventType;
  effectiveDate: string;
  note: string;
  toMemberId: string;
}

const EMPTY_FORM: EventFormState = {
  type: 'maintenance',
  effectiveDate: '',
  note: '',
  toMemberId: '',
};

export const MeterManagement: React.FC<MeterManagementProps> = ({
  meters,
  canManageLifecycle,
  canViewHistory,
  onRecordEvent,
}) => {
  const [expandedMeterId, setExpandedMeterId] = useState<string | null>(null);
  const [formMeterId, setFormMeterId] = useState<string | null>(null);
  const [form, setForm] = useState<EventFormState>(EMPTY_FORM);

  const sortedMeters = useMemo(
    () => [...meters].sort((a, b) => a.serialNumber.localeCompare(b.serialNumber)),
    [meters],
  );

  const openForm = (meterId: string) => {
    setFormMeterId(meterId);
    setForm(EMPTY_FORM);
  };

  const closeForm = () => {
    setFormMeterId(null);
    setForm(EMPTY_FORM);
  };

  const submitForm = (meter: Meter) => {
    if (!form.effectiveDate) {
      return;
    }
    const event: Omit<MeterLifecycleEvent, 'id' | 'recordedAt' | 'recordedBy'> = {
      type: form.type,
      effectiveDate: form.effectiveDate,
      note: form.note.trim() || undefined,
    };
    if (form.type === 'reassigned') {
      event.fromMemberId = meter.memberId;
      event.toMemberId = form.toMemberId.trim() || undefined;
    }
    onRecordEvent(meter.id, event);
    closeForm();
  };

  return (
    <section className="meter-management">
      <header className="meter-management__header">
        <h2>Meters</h2>
      </header>

      {sortedMeters.length === 0 ? (
        <p className="meter-management__empty">No meters registered.</p>
      ) : (
        <ul className="meter-management__list">
          {sortedMeters.map((meter) => {
            const status = deriveMeterStatus(meter.lifecycle);
            const acceptsReadings = canAcceptReadings(meter);
            const isExpanded = expandedMeterId === meter.id;
            const isFormOpen = formMeterId === meter.id;
            const history = sortByEffectiveDate(meter.lifecycle);

            return (
              <li key={meter.id} className="meter-management__item">
                <div className="meter-management__identity">
                  <span className="meter-management__serial">{meter.serialNumber}</span>
                  <span className="meter-management__label">{meter.label}</span>
                  <span className={`meter-management__status meter-management__status--${status}`}>
                    {status}
                  </span>
                  {meter.memberName ? (
                    <span className="meter-management__member">{meter.memberName}</span>
                  ) : null}
                  {!acceptsReadings ? (
                    <span className="meter-management__readings-blocked">
                      New readings blocked
                    </span>
                  ) : null}
                </div>

                <div className="meter-management__actions">
                  {canViewHistory ? (
                    <button
                      type="button"
                      onClick={() => setExpandedMeterId(isExpanded ? null : meter.id)}
                    >
                      {isExpanded ? 'Hide history' : 'View history'}
                    </button>
                  ) : null}
                  {canManageLifecycle ? (
                    <button type="button" onClick={() => openForm(meter.id)}>
                      Record event
                    </button>
                  ) : null}
                </div>

                {canViewHistory && isExpanded ? (
                  <div className="meter-management__history">
                    {history.length === 0 ? (
                      <p>No lifecycle events recorded.</p>
                    ) : (
                      <ol className="meter-management__history-list">
                        {history.map((event) => (
                          <li key={event.id} className="meter-management__history-item">
                            <span className="meter-management__history-type">
                              {EVENT_LABELS[event.type]}
                            </span>
                            <span className="meter-management__history-date">
                              Effective {event.effectiveDate}
                            </span>
                            {event.type === 'reassigned' ? (
                              <span className="meter-management__history-reassign">
                                {event.fromMemberId ?? 'unassigned'} →{' '}
                                {event.toMemberId ?? 'unassigned'}
                              </span>
                            ) : null}
                            {event.note ? (
                              <span className="meter-management__history-note">{event.note}</span>
                            ) : null}
                            <span className="meter-management__history-meta">
                              Recorded {event.recordedAt} by {event.recordedBy}
                            </span>
                          </li>
                        ))}
                      </ol>
                    )}
                  </div>
                ) : null}

                {canManageLifecycle && isFormOpen ? (
                  <form
                    className="meter-management__form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      submitForm(meter);
                    }}
                  >
                    <label>
                      Event type
                      <select
                        value={form.type}
                        onChange={(e) =>
                          setForm((prev) => ({
                            ...prev,
                            type: e.target.value as MeterLifecycleEventType,
                          }))
                        }
                      >
                        <option value="commissioned">Commissioned</option>
                        <option value="maintenance">Maintenance</option>
                        <option value="decommissioned">Decommissioned</option>
                        <option value="reassigned">Reassigned</option>
                      </select>
                    </label>
                    <label>
                      Effective date
                      <input
                        type="date"
                        value={form.effectiveDate}
                        onChange={(e) =>
                          setForm((prev) => ({ ...prev, effectiveDate: e.target.value }))
                        }
                        required
                      />
                    </label>
                    {form.type === 'reassigned' ? (
                      <label>
                        Assign to member
                        <input
                          type="text"
                          value={form.toMemberId}
                          onChange={(e) =>
                            setForm((prev) => ({ ...prev, toMemberId: e.target.value }))
                          }
                          placeholder="Member ID"
                        />
                      </label>
                    ) : null}
                    <label>
                      Note
                      <textarea
                        value={form.note}
                        onChange={(e) => setForm((prev) => ({ ...prev, note: e.target.value }))}
                      />
                    </label>
                    <div className="meter-management__form-actions">
                      <button type="submit">Save event</button>
                      <button type="button" onClick={closeForm}>
                        Cancel
                      </button>
                    </div>
                  </form>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
};

export default MeterManagement;
