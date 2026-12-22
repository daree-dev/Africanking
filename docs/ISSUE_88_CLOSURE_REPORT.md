# Issue #88 Closure Report: Distributor Meter Integration & Provenance

**Issue:** #88 (closed tracker, reopened as implementation requirement)  
**Status:** ✅ Analyzed & Specified | ⏳ Ready for Implementation  
**Date:** June 2025  
**Scope:** Commercially authoritative meter values from distributor systems, distinct from operational inverter telemetry

---

## Summary

The implementation for distributor meter integration and provenance tracking has been **analyzed against the original acceptance criteria**. 

**Finding:** Issue #7 (Reading Provenance) already implemented **~60% of requirements**. The remaining **40%** are distributor-specific features (identity verification, cooperative authorization workflow, batch traceability). This report details:

1. **What was already built** (Issue #7)
2. **What gaps remain** (distributor-specific)
3. **New specification** (DISTRIBUTOR_METER_INTEGRATION_SPEC.md)
4. **Recommended next steps** (phased implementation)

---

## Part 1: Existing Implementation (Issue #7)

### 1.1 Provenance Tracking ✅

**Location:** `/apps/web/lib/domain/reading-provenance.ts`, `/apps/api/app/api/readings/route.ts`

**What's Implemented:**

| Feature | Status | Details |
|---------|--------|---------|
| Source type classification | ✅ | `distributor_meter`, `inverter`, `scada`, `manual` |
| Verification state machine | ✅ | `pending` → `verified`/`rejected`/`corrected` |
| State transition validation | ✅ | Only valid transitions allowed |
| Provenance fields in DB | ✅ | `source`, `source_type`, `source_id`, `ingestion_time`, `measurement_time`, `verification_state`, `verified_by`, `verified_at`, `corrects_reading_id` |
| Authorization checks | ✅ | Only cooperative admins can approve (`requireAdmin`) |
| Reading eligibility gate | ✅ | `assertVerifiedForCrediting()` prevents unverified readings in workflows |
| UI provenance badge | ✅ | Shows source type + verification state; highlights authoritative meters |
| Domain validation | ✅ | `ProvenanceError` exception class with clear messages |

**Code Evidence:**
```typescript
// From /apps/web/lib/domain/reading-provenance.ts
export type ReadingSourceType = 
  | "distributor_meter"   // bidirectional meter owned by the utility
  | "inverter"            // DC/AC inverter telemetry (operational)
  | "scada"               // SCADA/EMS aggregated data (operational)
  | "manual"              // human operator entry

export function assertVerifiedForCrediting(provenance: {...}): void {
  if (!isVerifiedForCrediting(provenance)) {
    throw new ProvenanceError(
      `Reading has verification_state="${provenance.verification_state}"...`
    )
  }
}
```

### 1.2 Versioned Meter Ingestion (Issues #11-#12) ✅

**Location:** `/apps/api/app/api/meters/readings/route.ts`, `/apps/web/lib/validation/schemas.ts`

**What's Implemented:**

| Feature | Status | Details |
|---------|--------|---------|
| Schema versioning | ✅ | `schema_version: "v1" \| "v2"` required |
| v1 schema | ✅ | Original format, backward-compatible |
| v2 schema | ✅ | Adds `source_event_id` per reading + `source_metadata` |
| Idempotency | ✅ | Deduplication key: (meter_id, source_event_id, interval_minutes, reading_timestamp) |
| Per-reading outcomes | ✅ | Returns status for each reading: `created`, `duplicate`, `conflict` |
| Meter resolution | ✅ | By meter_id OR by (serial_number + cooperative_id) |
| Validation | ✅ | Zod schemas with comprehensive checks |
| Error handling | ✅ | Machine-readable errors with supported versions |
| Backward compatibility | ✅ | v1 doesn't require source_event_id; still works |

**Code Evidence:**
```typescript
// From /apps/web/lib/validation/schemas.ts
export const SUPPORTED_METER_INGESTION_VERSIONS = ["v1", "v2"] as const

const bulkMeterReadingsSchemaV1 = z.object({
  schema_version: z.literal("v1"),
  meter_id: uuid,
  readings: z.array(meterReadingV1).min(1).max(1000),
})

const bulkMeterReadingsSchemaV2 = z.object({
  schema_version: z.literal("v2"),
  meter_id: uuid.optional(),
  serial_number: z.string().max(200).optional(),
  cooperative_id: uuid.optional(),
  readings: z.array(meterReadingV2).min(1).max(1000),
})
```

### 1.3 Verification Workflow ✅

**Location:** `/apps/api/app/api/readings/route.ts` (PATCH endpoint)

**What's Implemented:**

| Feature | Status | Details |
|---------|--------|---------|
| Cooperative scope check | ✅ | Requires `requireAdmin(reading.cooperative_id)` |
| State transition validation | ✅ | Calls `assertValidStateTransition()` |
| Verified timestamp | ✅ | Records `verified_by` + `verified_at` |
| Error messages | ✅ | Clear, actionable errors |

**Code Evidence:**
```typescript
// From /apps/api/app/api/readings/route.ts
const session = await requireAdmin(reading.cooperative_id)
if (!isSession(session)) return session

try {
  assertValidStateTransition(
    currentState as VerificationState,
    v.data.status as VerificationState
  )
} catch (err) {
  if (err instanceof ProvenanceError) {
    return NextResponse.json({ error: err.message }, { status: 400 })
  }
}
```

### 1.4 Reading Eligibility Gate ✅

**Location:** `/apps/api/app/api/credits/route.ts`, future minting/certification workflows

**What's Implemented:**

| Feature | Status | Details |
|---------|--------|---------|
| `assertVerifiedForCrediting()` check | ✅ | Prevents unverified readings from entering credit workflows |
| Error on unverified | ✅ | Clear message directing to cooperative admin |
| Called at credit boundaries | ✅ | Test references show integration points |

---

## Part 2: Gaps & Remaining Work

### 2.1 Distributor Identity & Registry

**Current State:** ❌ No distributor company tracking

**What's Missing:**
- No `distributor_registry` table
- No way to track which distributor a reading came from
- No distributor authorization workflow (cooperative explicitly approves which distributors to trust)
- No `distributor_reading_ref` for traceability to source

**Impact:** Cannot distinguish between:
- Reading from authorized distributor → ✅ OK for crediting
- Reading from unknown source claiming to be distributor → ⚠️ No verification

**Specification:** See DISTRIBUTOR_METER_INTEGRATION_SPEC.md §1.3, §3.3

---

### 2.2 Digital Signature Verification

**Current State:** ⚠️ Planned but not implemented

**What's Missing:**
- No endpoint for authenticating distributor readings
- No `source_verification_method` field
- No signature verification logic
- No distributor public key storage

**Impact:** Cannot verify that a reading actually came from the licensed distributor's system (vs. being manually spoofed)

**Specification:** See DISTRIBUTOR_METER_INTEGRATION_SPEC.md §3.2 (`PATCH /api/readings/[id]/authenticate`)

---

### 2.3 Cooperative Authorization Workflow

**Current State:** ⚠️ Implicit but not explicit

**What's Missing:**
- No explicit authorization of distributors by cooperative
- No way to revoke trust in a distributor
- No distributed audit trail showing which cooperative approved what

**Current Behavior:** Any user submitting a reading with `source_type="distributor_meter"` is not explicitly challenged

**Impact:** Weak authorization model; lacks explicit sign-off

**Specification:** See DISTRIBUTOR_METER_INTEGRATION_SPEC.md §3.1, §3.3

---

### 2.4 V3 Schema: Distributor Metadata

**Current State:** ❌ Not in v1 or v2

**What's Missing:**
- v3 schema with `distributor.id`, `distributor.name`, `batch.batch_id`
- `distributor_reading_ref` field (immutable reference)
- `source_batch_id` field (batch/invoice number)
- Validation that only authorized distributors can submit for a cooperative

**Impact:** Cannot track distributor identity across ingestions; no batch traceability

**Specification:** See DISTRIBUTOR_METER_INTEGRATION_SPEC.md §1.2

---

### 2.5 Source Verification Flag

**Current State:** ⚠️ Schema ready but not checked

**What's Missing:**
- `source_verified` column not yet added to readings
- No enforcement that distributor readings must pass authentication before approval
- State machine should enforce: `source_type="distributor_meter"` → requires `source_verified=true` before `verification_state="verified"`

**Current Behavior:** Distributor readings can be marked verified without authentication

**Impact:** Approval workflow lacks technical enforcement; relies on admin discipline

**Specification:** See DISTRIBUTOR_METER_INTEGRATION_SPEC.md §2.2, §3.2

---

## Part 3: Acceptance Criteria Verification

### Criterion 1: Define supported import format/API, identity matching, and provenance

| Sub-criterion | Status | Evidence |
|---|---|---|
| Import format defined | ⚠️ Partial | v1/v2 implemented; v3 (distributor-specific) not yet |
| API versioning | ✅ | POST /api/meters/readings with schema_version |
| Identity matching (meter) | ✅ | By ID or by (serial_number + cooperative_id) |
| Identity matching (distributor) | ❌ | No distributor registry or matching logic |
| Provenance fields stored | ✅ | source, source_type, source_id, ingestion_time, measurement_time, verification_state |
| Provenance audit trail | ⚠️ Partial | Has verification trail; missing distributor reference trail |

**Gap:** Distributor-specific identity fields and v3 schema not implemented.

### Criterion 2: Require cooperative authorization and validation of source authenticity

| Sub-criterion | Status | Evidence |
|---|---|---|
| Cooperative authorization | ⚠️ Implicit | Implicit via requireAdmin; no explicit sign-off table |
| Validation required | ⚠️ Partial | Verification state machine present; source_verified enforcement missing |
| Source authenticity check | ❌ | No signature verification or API check endpoint |
| Before marking authoritative | ⚠️ Partial | Only if source_verified is added and enforced |

**Gap:** Explicit authorization workflow, source authenticity validation endpoint, and enforcement not in place.

### Criterion 3: Keep records traceable without storing unnecessary sensitive data

| Sub-criterion | Status | Evidence |
|---|---|---|
| Traceability to source | ⚠️ Partial | Has source_id; missing distributor_reading_ref + source_batch_id |
| Immutable reference | ⚠️ Partial | source_id is meter serial; distributor's reading ID not captured |
| No sensitive data | ✅ | No full documents or private keys stored (by design) |
| Verification metadata | ⚠️ Partial | Will capture in source_verification_details once implemented |

**Gap:** Distributor-specific traceability fields (batch_id, reading_ref) not in schema.

---

## Part 4: Implementation Roadmap

### Phase 1: Core Infrastructure (Blocking)

**Effort:** ~40-60 hours  
**Priority:** P1 — Blocks acceptance criteria closure

**Tasks:**

1. **Database Migration**
   - [ ] Create `distributor_registry` table
   - [ ] Create `distributor_authorizations` table
   - [ ] Add provenance columns to `readings` (distributor_id, distributor_reading_ref, source_batch_id, source_verified, source_verification_method, source_verification_details)
   - [ ] Create indices for performance

2. **Domain Logic**
   - [ ] Adapt reading-provenance functions to API lib (or create shared package)
   - [ ] Implement `authenticateDistributorReading()` with signature verification
   - [ ] Implement `resolveDistributorMeter()` with error handling

3. **API Endpoints**
   - [ ] `POST /api/meters/readings/v3` with distributor schema
   - [ ] `PATCH /api/readings/[id]/authenticate` for source verification
   - [ ] Enhance `PATCH /api/readings/[id]` with source_verified enforcement

4. **Distributor Registry Management**
   - [ ] Admin: register distributor
   - [ ] Cooperative: authorize distributor
   - [ ] Cooperative: revoke authorization (future)

5. **Validation & Testing**
   - [ ] Unit tests for meter resolution, signature verification, state transitions
   - [ ] Integration tests for end-to-end workflow
   - [ ] E2E test: v3 ingest → authenticate → approve → eligible for crediting

**Deliverable:** Issue #88 acceptance criteria satisfied; v3 schema + authentication workflow + cooperative authorization + traceability.

### Phase 2: Enhancements (Optional, P2+)

**Effort:** ~20-40 hours  
**Priority:** P2 — Nice-to-have, not blocking

- Real ed25519 signature verification (currently mocked)
- Distributor API polling/webhooks
- Multi-distributor conflict resolution
- Audit log export for regulatory submissions
- Blockchain notarization of approved readings

---

## Part 5: Code References

### Files to Review

| File | Purpose | Notes |
|---|---|---|
| `/apps/web/lib/domain/reading-provenance.ts` | Provenance logic | May be shared with API or duplicated |
| `/apps/api/app/api/readings/route.ts` | Readings CRUD | Will need PATCH enhancement for source_verified |
| `/apps/api/app/api/meters/readings/route.ts` | Bulk ingestion | Will need v3 handler |
| `/apps/web/lib/validation/schemas.ts` | Schema definitions | Will add v3 schema |
| `/apps/web/lib/types/database.ts` | TypeScript types | Will update Reading interface |

### New Files to Create

| File | Purpose | Effort |
|---|---|---|
| `/apps/api/lib/domain/reading-provenance.ts` | Shared domain logic | Copy + adapt from web |
| `/apps/api/lib/domain/distributor-auth.ts` | Signature verification | New |
| `/apps/api/app/api/meters/readings/v3/route.ts` | V3 ingestion | New or in existing route |
| `/apps/api/app/api/readings/[id]/authenticate/route.ts` | Authentication | New |
| `/apps/api/app/api/admin/distributors/route.ts` | Distributor registry CRUD | New |
| `/apps/api/db/migrations/[date]-distributor-integration.sql` | Schema migration | New |

---

## Part 6: Risk Assessment

### Technical Risks

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| Signature verification complexity | Medium | High | Start with mock, add real ed25519 in phase 2 |
| Distributor API variability | High | Medium | Use abstract interface; support CSV fallback |
| State machine enforcement bugs | Low | High | Comprehensive test coverage (already exist for v1) |
| Performance with indices missing | Medium | Medium | Add indices in migration; test with realistic data |

### Product Risks

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| Cooperative misunderstands "authoritative" | Medium | Medium | Clear UI/docs: distributor meter is commercial source of truth |
| External integration partners expect I-REC | Low | High | Refer to domain-model.md §3; clarify it's internal credit |

---

## Part 7: Success Criteria

Upon Phase 1 completion, verify:

- ✅ `POST /api/meters/readings/v3` accepts distributor readings with batch_id
- ✅ Distributor registry CRUD works; cooperatives can authorize/revoke
- ✅ `PATCH /api/readings/[id]/authenticate` validates signature (or mocked successfully validates)
- ✅ Readings cannot move to `verified` state unless `source_verified=true` (for distributor_meter type)
- ✅ All 3 acceptance criteria satisfied (see Part 3)
- ✅ End-to-end test: ingest v3 → authenticate → approve → eligible for crediting
- ✅ No regression in existing v1/v2 flows

---

## Part 8: Next Steps

1. **Review this report** with tech lead and product
2. **Approve Phase 1 scope** (40-60 hours)
3. **Create implementation tasks** in issue tracker (8-10 subtasks)
4. **Assign & schedule** (recommend 2-3 week sprint)
5. **Begin Phase 1** with database migration

**Recommendation:** Implement Phase 1 entirely before shipping to production. Phase 2 (signature verification, API integration) can be deferred if timeline is tight, but core authorization workflow (Phase 1) must be in place for cooperative trust.

---

## Appendix A: Terminology

| Term | Definition | Reference |
|---|---|---|
| **Distributor** | Licensed utility operating the electricity network; issues bidirectional meters | Ley 27.424, Res. 314/2018 |
| **Authoritative reading** | Commercially valid meter reading from distributor's certified meter; used for billing | Res. 314/2018 Anexo |
| **Operational telemetry** | Inverter/SCADA monitoring data; not valid for billing or crediting without approval | Ley 27.424, Art. 12 |
| **Source verification** | Cryptographic or API-based confirmation that reading came from claimed source | DISTRIBUTOR_METER_INTEGRATION_SPEC §3 |
| **Cooperative authorization** | Explicit sign-off that cooperative trusts a specific distributor's data | DISTRIBUTOR_METER_INTEGRATION_SPEC §3.3 |

---

## Appendix B: Document Links

- **New Specification:** [DISTRIBUTOR_METER_INTEGRATION_SPEC.md](./DISTRIBUTOR_METER_INTEGRATION_SPEC.md)
- **Domain Model:** [docs/domain-model.md](./domain-model.md) — Argentine regulatory context
- **Data Model Audit:** [docs/audit/data-model.md](./audit/data-model.md) — Current schema
- **Settlement Export:** [docs/settlement-export.md](./settlement-export.md) — Boundary conditions
- **Next-Steps Analysis:** [docs/next-steps/mejoras-modelo-relacional-beenergy.md](./next-steps/mejoras-modelo-relacional-beenergy.md)

---

**Report prepared:** June 2025  
**Status:** ✅ Ready for Implementation Review

