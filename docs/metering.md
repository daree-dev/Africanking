# Metering: Meter Identity and Serial-Number Policy

This document defines the physical meter identity policy for cooperative-managed
meters. It is scoped to cooperative management: generation credits are assigned
to cooperative members. It is not an external certificate marketplace and makes
no claim of I-REC/ESG certification.

## Serial-number presence

- A meter's `serialNumber` is **required** for any meter that is active or
  produces readings. It must be a non-empty, trimmed string.
- Meters that are retired or in draft may temporarily omit a serial number, but
  they cannot be activated or accept readings until one is recorded.
- Serial numbers are stored verbatim as source identity; do not normalize case or
  punctuation in a way that rewrites evidence. Trim surrounding whitespace only.

## Uniqueness scope

Serial-number uniqueness is **cooperative-scoped**, not global. Two different
cooperatives may legitimately own meters with the same manufacturer serial
number. Within a single cooperative, an active serial number must be unique.

## Duplicate detection (migration preflight)

Before adding a database uniqueness constraint, run the preflight to detect and
report existing duplicates:

- Group meters by `(cooperativeId, serialNumber)` where `serialNumber` is
  present.
- Report every group with more than one meter, including meter IDs, statuses,
  and creation timestamps.
- Report meters with a missing or blank serial number separately.

The preflight is read-only and must be run and reviewed before the constraint is
applied. It does not modify data.

## Safe resolution of legacy duplicates

Legacy duplicates must be resolved without merging unrelated meter histories:

1. Identify the canonical meter for each duplicate group (the meter with the
   authoritative reading history and provenance).
2. For each non-canonical duplicate, either:
   - correct its serial number to the true physical identity if known, or
   - retire it and mark it as superseded, preserving its readings and ingestion
     provenance.
3. Never delete readings or reassign reading history between meters. Corrections
   must retain an auditable history rather than silently rewriting evidence.
4. Re-run the preflight until it reports no active duplicates before applying the
   uniqueness constraint.

## Rollout and recovery

- Apply the cooperative-scoped uniqueness constraint only after the preflight is
  clean for active meters.
- Keep the preflight report as the recovery reference: if a constraint violation
  occurs, use the report to locate the conflicting meters.
- Duplicate delivery and safe replay remain explicit: replayed readings are
  deduplicated by source identity and interval boundaries, and corrections are
  recorded as auditable history rather than overwriting prior evidence.

## Validation

Migration preflight and database tests cover:

- duplicate serial numbers within a cooperative (detected and reported),
- the same serial number across different cooperatives (allowed),
- null or blank serial numbers (reported and rejected for active meters).
