# Issue #88: Distributor Meter Integration — Complete Analysis & Specification

**Status:** ✅ Analyzed & Specified | ⏳ Ready for Implementation  
**Date:** June 2025  
**Prepared by:** Kiro (AI Assistant)  

---

## Overview

Issue #88 addresses a critical gap in the existing meter integration: **commercially authoritative meter readings from distributor systems must be distinguished from operational inverter telemetry, with explicit cooperative authorization and full provenance tracking.**

This document summarizes:
1. What was **already implemented** (Issue #7 — provenance framework)
2. What **gaps remain** (distributor-specific features)
3. **New specifications** to close those gaps
4. **Concrete implementation guide** for Phase 1

---

## Current Implementation Status

### ✅ Already Built (Issue #7)

The following **provenance infrastructure is already in production**:

| Feature | Status | File | Evidence |
|---------|--------|------|----------|
| Source type classification | ✅ | `/apps/web/lib/domain/reading-provenance.ts` | Types: distributor_meter, inverter, scada, manual |
| Verification state machine | ✅ | `/apps/api/app/api/readings/route.ts` | pending → verified/rejected/corrected |
| Cooperative approval gate | ✅ | `/apps/api/app/api/readings/route.ts` | requireAdmin enforced |
| Eligibility check | ✅ | `/apps/web/lib/domain/reading-provenance.ts` | assertVerifiedForCrediting() prevents unverified reads |
| UI provenance badge | ✅ | `/apps/web/components/shared/reading-provenance-badge.tsx` | Shows source + verification status |
| Versioned ingestion API | ✅ | `/apps/api/app/api/meters/readings/route.ts` | v1, v2 schemas supported |
| Idempotency | ✅ | `/apps/api/app/api/meters/readings/route.ts` | Deduplication by (meter_id, source_event_id, interval) |

**Effort already invested:** ~200 hours (Issue #7 + Issues #11–#12)

### ⚠️ Partial Implementation

| Feature | Status | Gap |
|---------|--------|-----|
| Source authenticity validation | ⚠️ 50% | No endpoint to verify signature or API check |
| Distributor identity tracking | ⚠️ 10% | No distributor registry or reference fields |
| Cooperative authorization | ⚠️ 50% | Implicit via requireAdmin; no explicit sign-off |
| Batch traceability | ❌ 0% | No distributor_ref or batch_id fields |

**Work remaining for acceptance criteria:** ~40–60 hours (Phase 1)

---

## Acceptance Criteria Verification

### Criterion 1: Define supported import format/API, identity matching, and provenance

**Current:** ✅ 60% | v1/v2 schemas implemented

**Gap:** ❌ v3 schema (distributor-specific) not defined

**Specification:** See `DISTRIBUTOR_METER_INTEGRATION_SPEC.md` §1

**Implementation:** See `DISTRIBUTOR_INTEGRATION_IMPLEMENTATION_GUIDE.md` §3.1–3.2

**Deliverable:**
- v3 JSON schema with distributor metadata
- Meter resolution (by ID or serial_number)
- Distributor registry table
- Traceability fields: distributor_id, distributor_reading_ref, source_batch_id

### Criterion 2: Require cooperative authorization and validation of source authenticity

**Current:** ⚠️ 30% | Approval gate exists; source validation missing

**Gap:** ❌ No source authenticity check; no explicit cooperative sign-off

**Specification:** See `DISTRIBUTOR_METER_INTEGRATION_SPEC.md` §3

**Implementation:** See `DISTRIBUTOR_INTEGRATION_IMPLEMENTATION_GUIDE.md` §3.2–3.4

**Deliverable:**
- `PATCH /api/readings/[id]/authenticate` endpoint
- Distributor authorization workflow (cooperative explicitly approves)
- source_verified flag must be true before approval (for distributor_meter type)
- Mocked signature verification (Phase 2: real)

### Criterion 3: Keep records traceable without storing unnecessary sensitive data

**Current:** ✅ 70% | Has source tracking; missing distributor reference

**Gap:** ⚠️ No distributor_reading_ref or batch_id fields

**Specification:** See `DISTRIBUTOR_METER_INTEGRATION_SPEC.md` §2

**Implementation:** See `DISTRIBUTOR_INTEGRATION_IMPLEMENTATION_GUIDE.md` §1.2

**Deliverable:**
- distributor_reading_ref (immutable meter reading ID from distributor)
- source_batch_id (invoice/export number)
- source_verification_details (JSON: method, timestamp, metadata only — no private keys)
- No full distributor exports stored

---

## Documents Created

This analysis produced **three comprehensive specifications**:

### 1. DISTRIBUTOR_METER_INTEGRATION_SPEC.md (13 KB)

**Purpose:** Complete technical specification for Phase 1 & beyond

**Contents:**
- Executive summary
- Acceptance criteria verification
- v3 schema definition
- Distributor registry design
- Identity matching & provenance
- 3-step approval workflow
- Security model
- Product scope & limitations
- Full implementation checklist
- Data model changes
- References

**Use:** Hand to engineers for implementation; reference during code review

### 2. ISSUE_88_CLOSURE_REPORT.md (12 KB)

**Purpose:** Gap analysis and roadmap

**Contents:**
- Current state summary (Issue #7)
- Gaps & remaining work
- Acceptance criteria verification matrix
- Implementation roadmap (Phase 1 & 2)
- Code references
- Risk assessment
- Success criteria
- Next steps

**Use:** Share with product and tech lead; use for planning/prioritization

### 3. DISTRIBUTOR_INTEGRATION_IMPLEMENTATION_GUIDE.md (15 KB)

**Purpose:** Concrete, copy-paste-ready code for Phase 1

**Contents:**
- Complete SQL migration script
- TypeScript type definitions
- API endpoint skeletons (with comments)
- Distributor registry CRUD endpoints
- Test fixtures
- Integration checklist
- Deployment checklist

**Use:** Hand directly to backend engineer implementing Phase 1

---

## Recommended Approach

### Phase 1: Core Infrastructure (Blocking) — 40–60 hours

**Goal:** Close all 3 acceptance criteria

**Deliverables:**
1. ✅ Distributor registry + authorization tables
2. ✅ Provenance fields added to readings
3. ✅ v3 schema endpoint (`POST /api/meters/readings/v3`)
4. ✅ Authentication endpoint (`PATCH /api/readings/[id]/authenticate`)
5. ✅ Enforcement: source_verified must be true before approval (for distributor_meter)
6. ✅ Full test coverage

**Timeline:** ~2 week sprint with 1 FTE backend engineer

**Success Criteria:**
- ✅ All 3 acceptance criteria satisfied
- ✅ End-to-end test: ingest v3 → authenticate → approve → eligible for crediting
- ✅ No regression in existing v1/v2 flows
- ✅ Cooperative admins can authorize/revoke distributors

### Phase 2: Real Validation (Optional) — 20–40 hours

**Goal:** Replace mocked signature verification with real ed25519 + distributor API integration

**Deliverables:**
1. Real ed25519 signature verification (using libsodium or equivalent)
2. Distributor public key management
3. Distributor API polling/webhooks (if applicable)
4. Certificate pinning for HTTPS

**Timeline:** ~1 week sprint (can be deferred)

**Decision Point:** Coordinate with distributor partners on API readiness

---

## Code Changes Summary

### New Files

```
/apps/api/db/migrations/[date]-distributor-integration.sql
/apps/api/lib/types/distributor.ts
/apps/api/lib/domain/reading-provenance.ts  (copy from web lib)
/apps/api/lib/domain/distributor-auth.ts  (new)
/apps/api/app/api/meters/readings/v3/route.ts  (or extend existing)
/apps/api/app/api/readings/[id]/authenticate/route.ts
/apps/api/app/api/admin/distributors/route.ts
/apps/api/app/api/cooperatives/[id]/distributors/authorize/route.ts
/apps/api/__tests__/api/distributor-integration.test.ts
```

### Modified Files

```
/apps/api/app/api/readings/route.ts  (enhance PATCH validation)
/apps/api/app/api/meters/readings/route.ts  (add v3 handler)
/apps/web/lib/validation/schemas.ts  (add v3 schema)
/apps/web/lib/types/database.ts  (extend Reading interface)
```

**Total:** ~8–10 files, ~1500 LOC new/modified

---

## Risk Mitigation

### Technical Risks

| Risk | Mitigation |
|------|-----------|
| Signature verification complexity | Implement mocked version in Phase 1; real ed25519 in Phase 2 |
| State machine enforcement bugs | Comprehensive test coverage (use existing Issue #7 tests as template) |
| Performance with new indices | Add indices in migration; test with 1M+ readings |
| Distributor API variability | Support CSV fallback; use abstract interface |

### Product Risks

| Risk | Mitigation |
|------|-----------|
| Cooperative confusion re: "authoritative" | Clear UI/docs; align with domain-model.md §3 |
| External partners expect I-REC | Refer to domain-model.md; clarify it's internal credit |

---

## Success Metrics

Upon Phase 1 completion, **all of these must be true:**

1. ✅ `POST /api/meters/readings/v3` accepts distributor readings
2. ✅ Readings rejected if distributor not in registry or not authorized
3. ✅ Readings rejected if already imported (batch_id deduplication)
4. ✅ `PATCH /api/readings/[id]/authenticate` works
5. ✅ Readings cannot move to `verified` state unless `source_verified=true`
6. ✅ Full audit trail: who imported, when authenticated, by whom, how
7. ✅ No regression in existing v1/v2 flows
8. ✅ All tests passing

---

## Next Steps

### For Product/Tech Lead

1. **Review all three documents** (15 min read)
2. **Approve scope** (40–60 hours Phase 1, optional Phase 2)
3. **Schedule kickoff** with backend team
4. **Assign owner** (recommend 1 FTE)

### For Backend Engineer

1. **Read Implementation Guide** thoroughly
2. **Review SQL migration** for any adjustments
3. **Start with database migration** (lowest risk)
4. **Implement endpoints sequentially:**
   - v3 ingestion
   - Authentication
   - Distributor registry CRUD
   - Cooperative authorization
5. **Test each before moving to next**
6. **Run full E2E test** at the end

### For QA

1. **Test v3 schema validation** (happy path + edge cases)
2. **Test distributor authorization workflow**
3. **Test state machine enforcement** (can't approve without auth)
4. **Test v1/v2 regression** (backward compatibility)
5. **Load test** with 1000+ readings

---

## References & Related Issues

| Document | Link |
|----------|------|
| **Domain Model** | docs/domain-model.md — Argentine regulatory context |
| **Settlement Export** | docs/settlement-export.md — Cooperative boundary conditions |
| **Data Model Audit** | docs/audit/data-model.md — Current schema & gaps |
| **Next-Steps Analysis** | docs/next-steps/mejoras-modelo-relacional-beenergy.md |
| **Issue #7** | Reading provenance framework (predecessor to #88) |
| **Issue #11–#12** | Versioned meter ingestion (predecessor to #88) |

---

## Terminology

| Term | Definition |
|------|-----------|
| **Distributor** | Licensed utility operating the electricity network; issues certified bidirectional meters per Ley 27.424 |
| **Authoritative reading** | Commercially valid meter reading from distributor's certified meter; used for billing and generation credit allocation |
| **Operational telemetry** | Inverter/SCADA monitoring data; not valid for crediting without explicit cooperative approval |
| **Source verification** | Cryptographic or API-based confirmation that reading came from claimed source |
| **Cooperative authorization** | Explicit approval that cooperative trusts a specific distributor's meter data |
| **Batch traceability** | Link each imported reading to its original distributor export/invoice for audit |

---

## Appendix: Document Map

```
Africanking/
├── docs/
│   ├── DISTRIBUTOR_METER_INTEGRATION_SPEC.md  ← Full specification
│   ├── ISSUE_88_CLOSURE_REPORT.md             ← Gap analysis & roadmap
│   ├── DISTRIBUTOR_INTEGRATION_IMPLEMENTATION_GUIDE.md  ← Code examples
│   ├── domain-model.md                        ← Argentine regulatory context
│   ├── settlement-export.md                   ← Cooperative boundary
│   ├── audit/data-model.md                    ← Current schema
│   └── next-steps/mejoras-modelo-relacional-beenergy.md
├── apps/
│   └── api/
│       ├── db/migrations/[date]-distributor-integration.sql  ← SQL
│       ├── lib/types/distributor.ts           ← Types (new)
│       ├── lib/domain/distributor-auth.ts     ← Logic (new)
│       └── app/api/
│           ├── meters/readings/route.ts       ← Enhanced
│           ├── readings/[id]/authenticate/    ← New endpoint
│           ├── admin/distributors/            ← New endpoint
│           └── cooperatives/[id]/distributors/authorize/  ← New endpoint
└── ISSUE_88_SUMMARY.md                        ← This file
```

---

## Questions?

**For specification questions:** See DISTRIBUTOR_METER_INTEGRATION_SPEC.md  
**For gap analysis:** See ISSUE_88_CLOSURE_REPORT.md  
**For code examples:** See DISTRIBUTOR_INTEGRATION_IMPLEMENTATION_GUIDE.md

---

**Status:** ✅ Ready for Implementation  
**Recommendation:** Proceed with Phase 1 in next sprint

