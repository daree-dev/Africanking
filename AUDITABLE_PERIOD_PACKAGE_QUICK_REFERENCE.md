# Auditable Period Package - Quick Reference

**TL;DR:** Cooperatives need auditable export packages. 70% of infrastructure exists. Need to add export endpoint + generator.

## Status Summary

| Component | Status | Notes |
|-----------|--------|-------|
| **Settlement periods** | ✅ | Full lifecycle: draft→pending→approved→corrected→closed |
| **Member allocations** | ✅ | Versioned, audit trail for corrections |
| **Source readings** | ✅ | Snapshot preserved at settlement time |
| **Energy credits** | ✅ | kWh-based, linked to on-chain mints |
| **Audit log** | ✅ | action, actor, resource_type, timestamp |
| **On-chain linkage** | ✅ | chain_events indexed by ledger/tx_hash |
| **Export endpoint** | ❌ | Need: POST /api/settlements/[id]/export |
| **Export generator** | ❌ | Need: library to assemble all data |
| **Completeness checks** | ❌ | Need: verification status, flags |
| **Access control** | ❌ | Need: auth check on export |

## Acceptance Criteria vs Implementation

| Criterion | What's Needed | Timeline |
|-----------|---|---|
| Reproducible export with provenance | Export endpoint + deterministic ID (SHA-256) | Phase 1-3 (3 days) |
| Unit definitions + corrections | Schema with kWh/currency separation | Phase 4 (2 days) |
| Mark missing/unverified clearly | completeness_status field + warnings | Phase 2 (3 days) |
| Restrict to authorized roles | Authorization check | Phase 3 (1 day) |
| Record export actions | Audit log entries | Phase 3 (1 day) |

## Key Files to Read

1. **Settlement endpoints** (already implemented):
   - `apps/api/app/api/settlements/route.ts` — create/list
   - `apps/api/app/api/settlements/[id]/route.ts` — detail/status
   - `apps/api/app/api/settlements/[id]/adjustments/route.ts` — corrections

2. **Data models** (already defined):
   - `apps/web/lib/types/settlement.ts` — TypeScript types
   - `apps/web/lib/validation/schemas.ts` — Zod schemas
   - Migration: `apps/api/db/migrations/20261121_soroban_event_index.sql` — chain events

3. **To be created**:
   - `/apps/api/lib/settlement-export.ts` — export generator
   - `/apps/api/app/api/settlements/[id]/export/route.ts` — export endpoint
   - Migration: `settlement_exports` table

## Export Endpoint Specification

```bash
# Dry-run preview (default)
POST /api/settlements/{id}/export?mode=dry-run

# Commit export
POST /api/settlements/{id}/export?mode=commit

# Response (both modes)
{
  "exportId": "sha256...",
  "payload": { ... full export data ... },
  "isDryRun": true,
  "completenessStatus": "complete|incomplete_readings|incomplete_allocations|mint_pending",
  "validationWarnings": ["..."],
  "exportTimestamp": "2024-12-17T12:00:00Z"
}
```

## Export Payload Structure (v1.0)

```json
{
  "schemaVersion": "1.0",
  "exportId": "deterministic-sha256",
  "exportTimestamp": "...",
  "isDryRun": false,
  "cooperative": { "id", "name", "technology", "location" },
  "period": { "start", "end", "timezone" },
  "completenessStatus": "complete|incomplete",
  "sourceReadings": [ { readingId, meterId, kwh_generated, verificationStatus } ],
  "allocations": [ { memberAddress, allocatedKwh, allocationBasis } ],
  "energyCredits": [ { creditId, memberAddress, creditKwh, mintTxHash, onchainStatus } ],
  "adjustments": [ { adjustmentId, reason, appliedBy, appliedAt } ],
  "disclaimers": [ "Internal record", "Not I-REC/ESG", "Energy only, no currency" ],
  "exportedBy": "admin-id",
  "exportedAt": "..."
}
```

## Implementation Checklist

- [ ] Phase 1: Create `settlement_exports` table + migration
- [ ] Phase 1: Add "export_settlement" to audit.ts AuditAction
- [ ] Phase 2: Create `/apps/api/lib/settlement-export.ts` with:
  - [ ] `generateSettlementExport()` function
  - [ ] Deterministic export ID (SHA-256)
  - [ ] Completeness checks (3 failure modes)
  - [ ] Verification status propagation
- [ ] Phase 3: Create `POST /api/settlements/[id]/export` endpoint with:
  - [ ] Dry-run vs commit modes
  - [ ] Authorization check (admin only)
  - [ ] Audit logging
  - [ ] Idempotency guarantee
- [ ] Phase 3: Create `GET /api/settlements/[id]/exports` list endpoint
- [ ] Phase 3: Create `GET /api/settlements/[id]/exports/[exportId]` detail endpoint
- [ ] Phase 3: Add tests (unit + integration)
- [ ] Phase 4: Document schema version 1.0
- [ ] Phase 5 (opt): Add Web UI

## Deployment Notes

- **Database:** Use Supabase migrations (new migration file)
- **No external dependencies:** Uses built-in crypto.subtle for SHA-256
- **Backward compatible:** Additive only; existing settlement tables unchanged
- **RLS:** settlement_exports table enabled with RLS (service role for reads)
- **Idempotency:** Committed exports keyed on (settlement_id, export_id)

## Testing Strategy

**Unit tests:**
- Deterministic export ID generation
- Completeness status calculation (4 scenarios)
- Verification status propagation

**Integration tests:**
- Dry-run export (no database write)
- Commit export (write + audit log)
- Idempotency (same inputs = same ID)
- Access control (admin vs non-admin)

**Manual tests:**
- Create settlement with mixed verification states
- Export with corrections applied
- Verify dry-run vs committed behavior

## Success Criteria

✅ All 3 acceptance criteria met
✅ Export endpoint live and tested
✅ Idempotency guaranteed
✅ Authorization enforced
✅ Audit trail complete
✅ No external certification language
✅ Documentation published

## Questions for Product

1. Should exports be signed with cooperative's cryptographic key? (Deferred to Phase 2)
2. Should export ID be recorded on-chain? (Deferred to Phase 2)
3. Any external billing system integration needed? (Deferred to Phase 2)
4. Language/localization for export content?

---

**Analysis Date:** December 17, 2024
**Repository:** Africanking (BeEnergy)
**Effort:** ~2-3 weeks (MVP: Phases 1-4)
