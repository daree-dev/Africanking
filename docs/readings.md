# Reading Review and Correction Workflow

This document defines the review states, correction record, and post-minting
behavior for cooperative meter readings. It is the contract that the reading
review UI and API must implement. Generation credits are assigned to
cooperative members; this is not an external certificate marketplace and does
not claim I-REC/ESG certification.

## Review states

A reading moves through the following states. The original measurement is
never deleted or overwritten in place.

| State | Meaning |
| --- | --- |
| `received` | Ingested from a source; not yet reviewed. |
| `under_review` | Flagged for review (e.g. outlier, gap, or manual flag). |
| `corrected` | A correction record has been applied; the original reading is retained. |
| `approved` | Reviewed and accepted as-is. |
| `rejected` | Reviewed and excluded from allocation; original retained. |

State transitions are append-only. Every transition records actor, timestamp,
and reason.

## Correction record

A correction is a separate record linked to the original reading by its stable
source identity. It must include:

- `originalReadingId` — link to the original reading (never mutated).
- `actor` — authenticated user who made the correction.
- `reason` — free-text justification (required, non-empty).
- `timestamp` — server-assigned correction time (UTC).
- `before` — the original value(s), including units and interval boundaries.
- `after` — the corrected value(s), including units and interval boundaries.
- `timezone` — timezone semantics of the interval, preserved from the source.
- `provenance` — ingestion source and delivery metadata, preserved.

Corrections preserve source identity, units, interval boundaries, timezone
semantics, and ingestion provenance. Duplicate delivery and safe replay are
explicit: re-delivering the same source record is idempotent and does not
create a second correction or silently overwrite an existing one.

## Post-minting behavior

Whether a correction triggers reallocation, an adjustment, or manual review
depends on whether credits have already been minted for the affected interval:

- **Before minting** — the correction updates the pending reading used for the
  next allocation cycle. No finalized allocation is touched.
- **After minting** — finalized allocations are immutable. A correction does
  **not** silently rewrite them. Instead it creates an adjustment record and
  routes the case to **manual review** so a reviewer can decide whether to
  issue a compensating adjustment in a later cycle.

Finalized allocations can never be silently rewritten. Any change to a
finalized allocation requires an explicit, auditable adjustment record with
actor, reason, timestamp, and before/after values.

## Audit trail

The original reading, every state transition, and every correction record are
retained. The audit trail is append-only; corrections reference the original
reading rather than replacing it.

## Migration and rollout

- No destructive migration: existing readings remain valid and default to
  `received` until reviewed.
- Correction records are additive; existing allocation data is unchanged.
- Rollout is backward compatible: clients that do not send correction fields
  continue to work, and corrections are opt-in via the review workflow.
- Recovery: because the audit trail is append-only, a mistaken correction can
  be superseded by a new correction record rather than deleted.

## Validation

Focused tests must cover:

- The expected path: a reading is flagged, corrected with actor/reason/
  timestamp/before/after, and the original reading remains intact.
- Boundary/failure cases: missing actor, reason, or before/after values are
  rejected; duplicate delivery is idempotent; corrections after minting do not
  rewrite finalized allocations and instead create an adjustment + manual
  review.
- Tenant isolation and authorization: corrections are scoped to the owning
  cooperative and require an authorized actor.
