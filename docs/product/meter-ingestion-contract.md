# Versioned Smart-Meter Ingestion Contract & Settlement Records

## Ingestion Contract (`v1`)
- Every bulk ingestion batch specifies `schemaVersion: "1.0"`, `cooperativeId`, `meterId`, and `idempotencyKey`.
- Individual readings are keyed deterministically by `(cooperativeId, meterId, intervalStartUtc)` so duplicate retries are idempotent no-ops.

## Auditable Member Settlement Records
- Each settlement record captures `settlementId`, `memberId`, `periodStart`, `periodEnd`, `shareVersionId`, `netSurplusKwh`, and `creditsIssued`.
- Retired marketplace buyer screens are removed from active cooperative member journeys.
