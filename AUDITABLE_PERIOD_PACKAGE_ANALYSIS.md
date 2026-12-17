# Auditable Period Package - Implementation Gap Analysis

**Issue:** Cooperatives need an auditable period package that combines verified source readings, allocation rules, approvals, and transaction evidence.

**Scope:** Cooperative reporting and audit API. Generation credits are assigned to cooperative members; this is not an external certificate marketplace or a claim of I-REC/ESG certification.

**Analysis Date:** December 17, 2024
**Repository:** Africanking (BeEnergy)

---

## Executive Summary

The repository **already has 70% of the infrastructure** needed to generate auditable period packages. The core settlement system, source data capture, and audit trails are in place. The gap is the **final export endpoint** and **package generator** that bundles everything into a reproducible, verifiable export.

**What's missing:**
1. Export endpoint (`POST /api/settlements/[id]/export`)
2. Export package generator that assembles and signs the data
3. Deterministic export ID for idempotency
4. Verification status tracking and completeness flags
5. Web UI for previewing and committing exports

**Effort estimate:** ~2-3 weeks (full implementation including tests and documentation).

---

## Current State (Implemented)

### 1. Settlement Infrastructure ✅

The foundation is robust:

- **Settlement periods** with lifecycle (draft → pending → approved → corrected → closed)
- **Member allocations** with versioning — every correction bumps the version
- **Settlement adjustments** table — full trail of corrections with who/when/why
- **Energy credits** — kWh-based allocation, NOT monetary amounts
- **API endpoints:**
  - `POST /api/settlements` — create settlement period
  - `GET /api/settlements` — list by cooperative
  - `GET /api/settlements/[id]` — full detail with all related data
  - `PATCH /api/settlements/[id]` — transition status
  - `POST /api/settlements/[id]/adjustments` — apply corrections

**Files:**
- `apps/api/app/api/settlements/route.ts` (create/list)
- `apps/api/app/api/settlements/[id]/route.ts` (detail/status)
- `apps/api/app/api/settlements/[id]/adjustments/route.ts` (corrections)
- `apps/web/lib/types/settlement.ts` (types)
- `apps/web/lib/validation/schemas.ts` (schemas)

### 2. Source Data Capture ✅

Meter readings and readings verification:

- **Readings table:** meter_id, kwh_generated, kwh_injected, kwh_self_consumed, reading_timestamp, source
- **Status lifecycle:** pending → verified → rejected → corrected
- **Settlement source readings snapshot:** preserves exact reading state at settlement time (immutable)
- **Meter metadata:** device_type, technology, capacity_kw, location, installed_at

**What's preserved:**
- Exact timestamp and interval per reading
- Meter serial number and manufacturer
- Original reading source (meter vs manual vs estimate)
- Member roster at settlement time

### 3. On-Chain Linkage ✅

Blockchain provenance is tracked:

- **Chain events table:** indexed by network, contract_id, ledger, tx_hash
- **Energy credits link to on-chain mints:** mint_tx_hash, onchain_status (pending_mint → minted → mint_failed)
- **Soroban contract events replayed** into chain_events table with full context
- **Ledger sequence and timestamp** recorded per event

**What's tracked:**
- Each mint transaction hash
- Ledger height and timestamp of on-chain activity
- Complete chain of events (queryable by cooperative)

### 4. Audit Trail ✅

Every action is logged:

- **audit_log table:** action, actor (user ID), resource_type, resource_id, ip_address, details
- **Settlement adjustments:** record applied_by and applied_at
- **Allocation versioning:** every correction increments allocation_version
- **Row-level security:** audit tables only readable by service role

**What's auditable:**
- Who made each adjustment
- When it was made
- Previous vs corrected values
- Full history (never overwritten)

---

## Current Gap Analysis

### Gap 1: Export Endpoint & Package Generator

**What's missing:**

1. **API endpoint:** `POST /api/settlements/[id]/export?mode=dry-run`
   - Should accept dry-run (no write) or commit (persist to settlement_exports table)
   - Should return deterministic export payload

2. **Export generator library:** `/apps/api/lib/settlement-export.ts`
   - Function to assemble all settlement data into a single reproducible package
   - Combine:
     - Settlement metadata (period, cooperative, status, approval chain)
     - Source readings snapshot + meter metadata + verification status
     - Member allocations (all versions, with allocation rule basis)
     - Energy credits with on-chain status (kWh + token_units + tx_hash)
     - Adjustment trail (chronological, with who/when/why)
     - On-chain transaction details (ledger, timestamp, status)
   - Compute deterministic export ID (SHA-256 of stable inputs)

3. **Export schema (versioned):** Version 1.0
   - Explicit field separation: energy (kWh) separate from currency
   - Verification status per reading (verified/pending/rejected)
   - Completeness status (complete/incomplete_readings/incomplete_allocations)
   - Disclaimers (explicitly NOT I-REC/ESG)
   - Provenance metadata (exporter, timestamp, approval chain)

4. **Export history table:** `settlement_exports`
   - Track all exports (dry-run + committed)
   - Idempotency: committed exports keyed on (settlement_id, export_id)
   - Query: who exported, when, was it dry-run

**Impact:** Currently, there is no way to generate a reproducible, verifiable export of a settlement period.

---

### Gap 2: Verification Status & Completeness Tracking

**What's missing:**

1. **Verification status visibility**
   - Export should include verification_status per reading (verified/pending/rejected)
   - Export should flag if any reading is unverified
   - Export should flag if any member has no meter assigned

2. **Completeness checks**
   - Calculate if all source readings in the period have allocation entries
   - Detect incomplete member rosters (members without meters)
   - Check if any on-chain mint failed or is still pending
   - Return completeness_status field in export (complete/incomplete_readings/incomplete_allocations/mint_pending)

3. **Clear non-certification language**
   - Export must include disclaimers:
     - "This is an internal cooperative generation record."
     - "It is not an I-REC certificate, ESG certification, or regulatory certificate."
     - "Energy quantities (kWh) are assigned to members; monetary conversion is external."
   - Export schema documentation must emphasize unit separation

**Impact:** Currently, there's no way to verify completeness before exporting. Users might export incomplete data without knowing.

---

### Gap 3: Access Control & Audit Logging for Exports

**What's missing:**

1. **Authorization**
   - Only cooperative admins (admin_cooperative_ids) or super-admin can export
   - Members can view settlement detail but NOT export

2. **Audit trail for export actions**
   - Log to audit_log every export request (dry-run + committed)
   - Record: settlement_id, exporter_id, export_id, timestamp, is_dry_run, completeness_status
   - Enable auditors to trace who exported what and when

3. **Dry-run vs committed distinction**
   - Dry-run: returns preview payload, no database write (default)
   - Commit: writes to settlement_exports table, logged to audit_log
   - Query parameter or request body flag to distinguish

**Impact:** Currently, there's no audit trail for exports, and no authorization check.

---

## Acceptance Criteria Mapping

| Criterion | Required Implementation | Current Status |
|-----------|---|---|
| **Generate reproducible export** | Export endpoint + generator + deterministic ID | ❌ Missing |
| **Provenance links** | mint_tx_hash, ledger, timestamp in export | ✅ Available (chain_events indexed) |
| **Unit definitions** | Schema separates kWh from currency | ✅ Partially (types exist, export doesn't) |
| **Corrections** | Adjustment trail in export | ✅ Partially (trail exists, not in export) |
| **Contract transaction references** | tx_hash, ledger in export | ✅ Available (not aggregated) |
| **Mark missing/unverified clearly** | completeness_status + verification_status fields | ❌ Missing |
| **Never label as external certification** | Disclaimers in export schema | ❌ Missing |
| **Restrict to authorized roles** | Authorization check on export endpoint | ❌ Missing |
| **Record export actions** | Audit log entries | ❌ Missing |

**Summary:** 7 of 9 requirements need implementation. 2 of 9 have infrastructure in place but need aggregation.

---

## Implementation Plan

### Phase 1: Export Data Model & Storage

**Duration:** 1 day

**Tasks:**

1. Create Supabase migration:
   ```sql
   CREATE TABLE settlement_exports (
     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
     settlement_id UUID NOT NULL REFERENCES settlement_periods(id),
     cooperative_id UUID NOT NULL REFERENCES cooperatives(id),
     export_id TEXT NOT NULL,  -- deterministic SHA-256 hash
     schema_version VARCHAR(10) NOT NULL DEFAULT '1.0',
     export_payload JSONB NOT NULL,
     is_dry_run BOOLEAN NOT NULL DEFAULT false,
     completeness_status TEXT NOT NULL DEFAULT 'unknown',
     exported_by TEXT NOT NULL,  -- user ID
     exported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     
     UNIQUE (settlement_id, export_id) WHERE NOT is_dry_run,
     CONSTRAINT settlement_exports_coop_fk 
       CHECK (cooperative_id = (SELECT cooperative_id FROM settlement_periods WHERE id = settlement_id))
   );

   CREATE INDEX settlement_exports_coop_idx 
     ON settlement_exports (cooperative_id, exported_at DESC);
   CREATE INDEX settlement_exports_settlement_idx 
     ON settlement_exports (settlement_id, is_dry_run);

   ALTER TABLE settlement_exports ENABLE ROW LEVEL SECURITY;
   -- RLS: authenticated users can read exports for their cooperative
   -- (service role bypasses RLS when needed)
   ```

2. Add "export_settlement" action to audit.ts AuditAction enum

3. Create settlement_exports TypeScript interface in `apps/web/lib/types/settlement.ts`

### Phase 2: Export Generator Library

**Duration:** 2-3 days

**Tasks:**

1. Create `/apps/api/lib/settlement-export.ts`:

   ```typescript
   export interface SettlementExportOptions {
     mode?: 'dry-run' | 'commit'
     withPayload?: boolean  // if false, only return exportId
   }

   export interface SettlementExportResult {
     exportId: string
     payload?: SettlementExportPayload
     isDryRun: boolean
     completenessStatus: 'complete' | 'incomplete_readings' | 'incomplete_allocations' | 'mint_pending'
     validationWarnings: string[]
     exportTimestamp: string
   }

   export async function generateSettlementExport(
     settlementId: string,
     supabase: SupabaseClient,
     options?: SettlementExportOptions
   ): Promise<SettlementExportResult>
   ```

   Implementation steps:
   - Fetch settlement period with cooperative details
   - Fetch all settlement_source_readings (immutable snapshot)
   - Fetch all member_allocations (versioned)
   - Fetch all energy_credits with on-chain status
   - Fetch all settlement_adjustments (chronological)
   - Fetch cooperative member roster at settlement time
   - Join with chain_events to get mint details (ledger, timestamp)
   - Calculate completeness_status:
     - If any reading.status = 'rejected': incomplete_readings
     - If any member without energy_credit: incomplete_allocations
     - If any energy_credit.onchain_status = 'pending_mint': mint_pending
     - Else: complete
   - Compute deterministic exportId: SHA-256(schemaVersion + period_start + period_end + sorted_allocations)
   - Return result with payload

2. Create `/apps/api/lib/settlement-export-schema.ts`:
   - Define SettlementExportPayload interface
   - Zod schema for validation
   - Version 1.0 structure (see Gap Analysis)

3. Add completeness checks:
   - Track verification_status per reading
   - Flag unassigned members (member with no readings/allocations)
   - Detect failed on-chain mints
   - Return validation warnings

### Phase 3: Export Endpoints

**Duration:** 1-2 days

**Tasks:**

1. Create `POST /api/settlements/[id]/export`:

   ```typescript
   // POST /api/settlements/:id/export?mode=dry-run
   export async function POST(
     req: NextRequest,
     { params }: { params: Promise<{ id: string }> }
   ) {
     const session = await requireAuth()
     if (!isSession(session)) return session

     const { id: settlementId } = await params
     const mode = req.nextUrl.searchParams.get('mode') || 'dry-run'
     const isDryRun = mode === 'dry-run'

     // Fetch settlement & check authorization
     const { data: period } = await supabase
       .from('settlement_periods')
       .select('cooperative_id, status')
       .eq('id', settlementId)
       .single()

     if (!session.admin_cooperative_ids.includes(period.cooperative_id)) {
       return NextResponse.json({ error: 'Access denied' }, { status: 403 })
     }

     // Generate export
     const exportResult = await generateSettlementExport(
       settlementId,
       supabase,
       { mode: isDryRun ? 'dry-run' : 'commit' }
     )

     // If commit, persist to settlement_exports
     if (!isDryRun) {
       const { error } = await supabase
         .from('settlement_exports')
         .insert({
           settlement_id: settlementId,
           cooperative_id: period.cooperative_id,
           export_id: exportResult.exportId,
           schema_version: '1.0',
           export_payload: exportResult.payload,
           is_dry_run: false,
           completeness_status: exportResult.completenessStatus,
           exported_by: session.user_id,
         })

       if (error) return safeDbError(error)

       // Audit log
       auditLog({
         action: 'export_settlement',
         actor: session.stellar_address,
         resource_type: 'settlement',
         resource_id: settlementId,
         details: {
           export_id: exportResult.exportId,
           completeness_status: exportResult.completenessStatus,
         },
       })
     }

     return NextResponse.json(exportResult)
   }
   ```

   - Query param: `?mode=dry-run` (default) or `?mode=commit`
   - Authorization: cooperative admin only
   - Dry-run: returns payload, no database write
   - Commit: persists to settlement_exports, logs to audit_log
   - Response: { exportId, payload, isDryRun, completenessStatus, validationWarnings }

2. Create `GET /api/settlements/[id]/exports`:

   ```typescript
   // List all exports for a settlement
   ```

   - Query params: `?includePayload=false` (default for lists)
   - Returns: array of { exportId, isDryRun, exportedBy, exportedAt, completenessStatus }

3. Create `GET /api/settlements/[id]/exports/[exportId]`:

   ```typescript
   // Retrieve a specific export by its deterministic ID
   ```

   - Returns: full export result with payload

### Phase 4: Export Schema & Documentation

**Duration:** 1-2 days

**Tasks:**

1. Document export schema (1.0):

   File: `docs/settlement-export-schema.md`

   ```json
   {
     "schemaVersion": "1.0",
     "exportId": "sha256(stable_inputs)",
     "exportTimestamp": "2024-12-17T12:00:00Z",
     "isDryRun": false,
     "cooperative": {
       "id": "uuid",
       "name": "Example Cooperative",
       "technology": "solar",
       "location": "Argentina"
     },
     "period": {
       "start": "2024-11-01T00:00:00Z",
       "end": "2024-12-01T00:00:00Z",
       "timezone": "America/Argentina/Buenos_Aires"
     },
     "completenessStatus": "complete|incomplete_readings|incomplete_allocations|mint_pending",
     "validationWarnings": ["...", "..."],
     "sourceReadings": [
       {
         "readingId": "uuid",
         "meterId": "uuid",
         "memberAddress": "G...",
         "kwh_generated": 500.0,
         "kwh_injected": 450.0,
         "readingTimestamp": "2024-11-15T10:00:00Z",
         "verificationStatus": "verified|pending|rejected"
       }
     ],
     "allocations": [
       {
         "memberAddress": "G...",
         "allocationVersion": 1,
         "allocatedKwh": 300.0,
         "allocationBasis": "installed_capacity",
         "adjustmentReference": null
       }
     ],
     "energyCredits": [
       {
         "creditId": "uuid",
         "memberAddress": "G...",
         "creditKwh": 300.0,
         "tokenUnits": 300,
         "mintTxHash": "abc123...",
         "ledger": 123456,
         "ledgerClosedAt": "2024-11-15T10:00:00Z",
         "onchainStatus": "minted|pending_mint|mint_failed"
       }
     ],
     "adjustments": [
       {
         "adjustmentId": "uuid",
         "memberAddress": "G...",
         "previousKwh": 300.0,
         "correctedKwh": 280.0,
         "reason": "meter-malfunction",
         "appliedBy": "admin-uuid",
         "appliedAt": "2024-12-01T14:00:00Z"
       }
     ],
     "disclaimers": [
       "This is an internal cooperative generation record.",
       "It is not an I-REC certificate, ESG certification, or regulatory certificate.",
       "Energy quantities are assigned to members; monetary conversion is external."
     ],
     "exportedBy": "admin-uuid",
     "exportedAt": "2024-12-17T12:00:00Z"
   }
   ```

2. Document export design decisions:
   - Deterministic export ID ensures idempotency
   - Verification status per reading prevents unverified exports from appearing "complete"
   - Explicit disclaimers prevent misuse as external certificates
   - kWh and currency fields separated to prevent confusion

3. Update API documentation (OpenAPI schema)

### Phase 5: Web UI for Export (Optional, Phase 2)

**Duration:** 1-2 weeks (lower priority; can be deferred)

**Tasks:**

1. Settlement detail page: add "Export" button
2. Modal: Preview export, choose dry-run vs commit
3. Export history panel: show all exports with timestamps, completeness status
4. Download as JSON (with copy-to-clipboard)

---

## Testing Strategy

### Unit Tests (Phase 2-3)

**File:** `apps/api/__tests__/settlement-export.test.ts`

1. `generateSettlementExport()` with complete data
   - Assert: exportId is deterministic (same inputs = same ID)
   - Assert: payload includes all required fields
   - Assert: completenessStatus is correct

2. Completeness checks
   - Assert: incomplete_readings when reading.status = rejected
   - Assert: incomplete_allocations when member without credit
   - Assert: mint_pending when credit.onchain_status = pending_mint

3. Verification status propagation
   - Assert: reading.verificationStatus flows to export

4. Deterministic ID generation
   - Assert: SHA-256(stable inputs) is repeatable
   - Assert: different allocations produce different IDs

### Integration Tests (Phase 3)

**File:** `apps/api/__tests__/settlement-export-integration.test.ts`

1. Dry-run export
   - Assert: no write to settlement_exports
   - Assert: no audit log entry

2. Commit export
   - Assert: insert into settlement_exports
   - Assert: audit log entry created
   - Assert: idempotency: same inputs produce same export_id

3. Access control
   - Assert: non-admin user gets 403
   - Assert: different cooperative admin gets 403
   - Assert: super-admin can export any settlement

### Manual Testing

1. Create settlement with multiple readings (some verified, some pending)
2. Create allocations with corrections
3. Mint on-chain credits (some succeed, some fail)
4. Export dry-run, verify payload
5. Export commit, check settlement_exports table
6. Re-export same settlement, verify same exportId

---

## Documentation

### For Developers

**File:** `docs/settlement-export-api.md`

- API endpoint reference (POST/GET endpoints)
- Schema version 1.0 structure
- Example payloads
- Error codes and handling
- Authorization model

### For Cooperatives / Users

**File:** `docs/settlement-export-guide.md` (or in-app help)

- How to generate a settlement export
- How to verify completeness
- What each field means
- How to identify unverified readings
- Disclaimer: not an external certificate

### For Auditors

**File:** `docs/settlement-export-audit.md`

- Deterministic export ID and reproducibility
- Audit log tracing
- Verification status semantics
- On-chain linkage verification

---

## Dependencies & Prerequisites

- Supabase client (already used throughout)
- Zod for schema validation (already used)
- crypto.subtle for SHA-256 (built-in Node.js)
- No new npm dependencies

---

## Risk & Mitigation

| Risk | Mitigation |
|---|---|
| Export ID collision | Use SHA-256, test with large dataset |
| Completeness status miscalculation | Add unit tests for all 4 states |
| Authorization bypass | Explicit admin check, test coverage |
| Non-idempotent exports | Assert same inputs produce same ID in tests |
| Payload size (JSONB in Postgres) | JSONB max ~1 GB per row; test with 1000+ readings |

---

## Remaining Open Questions

1. **Signing & cryptographic proof:** Should exported packages be signed with cooperative's key?
   - Current plan: no, but add space in schema for future signature field
   - Deferred to Phase 2

2. **External system integration:** Should export support pushing to external billing systems?
   - Current plan: no, but export can be POST'd to external system by user
   - Deferred to Phase 2

3. **Blockchain commitment:** Should export ID be recorded on-chain as a contract event?
   - Current plan: no, but export_id can be queried with on-chain tx references
   - Deferred to Phase 2

4. **Localization:** Any language/timezone requirements for cooperative reporting?
   - Current plan: timezone passed in period object, language is external concern
   - For documentation: add language variants as needed

---

## Success Criteria

- ✅ All three acceptance criteria met
- ✅ Export endpoint deployed and tested
- ✅ Export schema documented (version 1.0)
- ✅ Audit trail for all export actions
- ✅ Authorization enforced
- ✅ Idempotency guaranteed (same inputs = same export ID)
- ✅ Completeness status accurately computed
- ✅ No external certification language in export
- ✅ Full test coverage (unit + integration)
- ✅ Documentation complete

---

## Timeline

| Phase | Effort | Start | End | Deliverable |
|-------|--------|-------|-----|-------------|
| 1 | 1 day | Week 1 | Week 1 | Migration + settlement_exports table |
| 2 | 2-3 days | Week 1 | Week 2 | Export generator library |
| 3 | 1-2 days | Week 2 | Week 2 | API endpoints + tests |
| 4 | 1-2 days | Week 2 | Week 3 | Schema documentation |
| 5 (opt) | 1-2 weeks | Week 3+ | — | Web UI |
| **Total** | **~2-3 weeks** | — | — | **Production-ready export API** |

---

## Conclusion

The repository has a solid foundation. The settlement system is well-designed with versioning, audit trails, and on-chain linkage. The main gap is the **export package generator** that bundles all this data into a reproducible, verifiable export.

**Key insight:** The hardest part (settlement infrastructure) is already done. The export is a **data aggregation and presentation layer** on top of existing tables. Implementation is straightforward; risk is low.

**Recommendation:** Prioritize Phase 1-3 for MVP (export endpoint + generator + tests). Phase 5 (Web UI) is lower priority and can follow once backend is stable.

---

**Next Steps:**
1. Review this analysis with the team
2. Approve implementation plan (Phases 1-4)
3. Allocate developer resources
4. Create Jira/GitHub tickets for each phase
5. Schedule review for Phase 1 (migration + types)
