# Distributor Meter Integration & Provenance Specification

**Status:** Implementation Specification  
**Issue:** Tracks closure of issue #88 (distributor meter integration)  
**Scope:** Commercially authoritative meter values from distributor systems, distinct from operational inverter telemetry  
**Product Direction:** Generation credits assigned to cooperative members (not external certificate marketplace; no I-REC/ESG claims)  

---

## Executive Summary

Commercially authoritative meter readings must come from the utility distributor's certified bidirectional meter (Medidor Bidireccional, per Ley 27.424 Art. 12 and Res. 314/2018). These readings are distinct from operational telemetry (inverter SCADA) and must be:

1. **Imported through a versioned API** with defined format
2. **Validated and authorized by the cooperative** before marking as authoritative
3. **Traceable to the original distributor source** without storing sensitive distributor data
4. **Stored with full provenance** (source, timestamp, verification chain)

This specification ensures that operationally telemetry and commercially authoritative imports remain distinct, and that authorization/validation creates an auditable chain of custody.

---

## Acceptance Criteria Verification

### ✅ Criterion 1: Define supported import format/API, identity matching, and provenance for distributor-issued readings

**Current State:**
- ✅ Versioned meter ingestion API (`POST /api/meters/readings`) with schema_version v1 and v2
- ✅ Per-reading source tracking: `source_type`, `source_id`, `ingestion_time`, `measurement_time`
- ⚠️ **Gap:** No distributor company/system identity fields; no digital signature verification

**To Be Implemented:**
- v3 schema addition: `distributor_id`, `distributor_name`, `distributor_ref_number`, `digital_signature` (optional)
- Distributor registry table for identity matching
- Signature verification logic (future; v2 supports but doesn't require)

### ⚠️ Criterion 2: Require cooperative authorization and validation of source authenticity before marking a measurement authoritative

**Current State:**
- ✅ Verification state machine (pending → verified)
- ✅ Admin-only approval via `PATCH /api/readings`
- ❌ **Gap:** No explicit authorization workflow; no cooperative sign-off mechanism
- ❌ **Gap:** No source authenticity validation step (e.g., digital signature verification, distributor API confirmation)

**To Be Implemented:**
- Authorization workflow: cooperative admin reviews and approves distributor import
- Source authenticity check: validate signature (if present) or cross-reference with distributor API
- Explicit state: `source_verified` flag before marking `verification_state=verified`

### ✅ Criterion 3: Keep imported records traceable to the original source artifact without storing unnecessary sensitive data

**Current State:**
- ✅ `source_id` field captures meter serial number
- ✅ `ingestion_time` / `measurement_time` for temporal traceability
- ⚠️ **Gap:** No reference to distributor export/batch identifier

**To Be Implemented:**
- Add `source_batch_id` (distributor export/invoice number) for batch traceability
- Add `distributor_ref_number` (distributor's internal reading ID) as immutable reference
- Document: do NOT store full distributor invoices or private keys; only reference identifiers

---

## 1. Distributor Meter Import Format

### 1.1 Supported Distributor Systems

Initial scope: **Argentina, Ley 27.424 / Res. 314/2018**

| System | Standard | Status | Notes |
|--------|----------|--------|-------|
| **HES / MDM Genérico** | Distribuidora provides CSV or API | ✅ Planned | Generic meter data export |
| **ESIOS (Spain)** | XML / JSON standard | 🔧 Reference | May apply to multinational cooperatives |
| **CAMMESA (Argentina)** | Specific to MEM/MATER | 🗓️ Future | Only if cooperative operates on MEM/MATER, not Ley 27.424 |
| **Manual / One-off** | CSV template | ✅ Planned | Fallback for cooperatives without automated exports |

### 1.2 Versioned Import Schema

#### v3 Schema: Distributor-Issued Reading (New)

```json
{
  "schema_version": "v3",
  "importer": {
    "cooperative_id": "<uuid>",
    "importing_user_stellar_address": "<G...>",
    "import_timestamp": "2025-06-01T12:00:00Z"
  },
  "distributor": {
    "id": "<distributor_id>",
    "name": "Example Distribuidora",
    "country": "AR",
    "regulatory_registration": "optional-registry-id",
    "digital_signature": "optional-sig-hex",
    "signature_algorithm": "optional-ed25519"
  },
  "batch": {
    "batch_id": "DIST-2025-06-001",
    "batch_period_start": "2025-06-01",
    "batch_period_end": "2025-06-30",
    "batch_created_at": "2025-06-01T12:00:00Z"
  },
  "readings": [
    {
      "meter_id": "<uuid>",
      "or_serial_number": "serial-12345",
      "or_cooperative_id": "<uuid>",
      "distributor_reading_ref": "METER-12345-2025-06",
      "kwh_injected": 150.5,
      "kwh_generated": 200.0,
      "kwh_self_consumed": 49.5,
      "reading_timestamp": "2025-06-30T23:59:59-03:00",
      "measurement_interval": "2025-06-01T00:00:00Z/2025-07-01T00:00:00Z",
      "source_event_id": "DIST-EVT-2025-06-001-12345"
    }
  ]
}
```

**Backward Compatibility:**
- v1 and v2 schemas remain supported (unmarked readings default to `source_type: "scada"` or `"manual"`)
- v3 is additive; unknown v3 fields are ignored by older clients

#### v3 Schema Constraints

- `distributor.id` is required; must exist in `distributor_registry` table
- `distributor.digital_signature` is optional in v3 but recommended
- `batch.batch_id` is required; must be unique per distributor per period
- `readings[].distributor_reading_ref` is required; must be unique per distributor
- If both `meter_id` and `serial_number` are supplied, they must resolve to the same meter or error
- `source_type` is auto-set to `"distributor_meter"` for v3 reads; cannot be overridden

### 1.3 Distributor Registry

New table `distributor_registry`:

```sql
CREATE TABLE distributor_registry (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  country_code text NOT NULL DEFAULT 'AR',
  name text NOT NULL,
  regulatory_id text,
  api_endpoint text,
  public_key_ed25519 text,
  authorized_by_cooperative_id uuid REFERENCES cooperatives(id),
  authorized_at timestamptz DEFAULT now(),
  status text NOT NULL DEFAULT 'active', -- active, inactive, suspended
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE INDEX idx_distributor_registry_country_name 
  ON distributor_registry(country_code, name);
CREATE INDEX idx_distributor_registry_status 
  ON distributor_registry(status);
```

**Migration:** Existing distributor references are created on first import; cooperative must authorize them explicitly.

---

## 2. Identity Matching & Provenance

### 2.1 Meter Identity Resolution

When a v3 distributor reading arrives, resolve the meter using this precedence:

1. **Explicit meter_id (UUID):** Use if supplied
2. **Serial number + cooperative_id:** Query `meters(serial_number, cooperative_id)`
3. **Distributor's meter ID + distributor registry:** Future extension for cross-cooperative scenarios

If resolution fails → return 404 with machine-readable error.

### 2.2 Provenance Fields Added to Readings Table

```sql
ALTER TABLE readings ADD COLUMN IF NOT EXISTS (
  distributor_id uuid REFERENCES distributor_registry(id),
  distributor_reading_ref text,
  source_batch_id text,
  source_verified boolean DEFAULT false,
  source_verification_method text, -- 'signature' | 'api_check' | 'manual_audit' | null
  source_verification_details jsonb
);

CREATE INDEX idx_readings_distributor_reading_ref 
  ON readings(distributor_id, distributor_reading_ref);
CREATE INDEX idx_readings_source_verified 
  ON readings(cooperative_id, source_verified, verification_state);
```

### 2.3 Provenance Audit Trail

Do NOT store full distributor export files or sensitive keys in the readings record.  
Instead, record:

- `distributor_id`: References authorized distributor in registry
- `distributor_reading_ref`: Distributor's immutable reading ID
- `source_batch_id`: Batch/export identifier (e.g., invoice number)
- `source_verification_method`: How authenticity was confirmed
- `source_verification_details`: JSON with method-specific metadata (sig timestamp, API response code, etc.)

**Example:**
```json
{
  "distributor_id": "uuid-123",
  "distributor_reading_ref": "METER-12345-2025-06",
  "source_batch_id": "INV-2025-06-001",
  "source_verification_method": "signature",
  "source_verification_details": {
    "algorithm": "ed25519",
    "signature_verified_at": "2025-06-01T13:05:00Z",
    "signer_key_id": "pub-key-dist-1"
  }
}
```

---

## 3. Cooperative Authorization & Validation Workflow

### 3.1 Three-Step Approval Process

```
1. IMPORT
   POST /api/meters/readings/v3
   - Cooperative admin submits distributor reading(s)
   - System validates format, resolves meters, checks distributor_id
   - Reading inserted with:
     * verification_state: "pending"
     * source_verified: false
     * source_type: "distributor_meter"
   
2. AUTHENTICATE
   PATCH /api/readings/[id]/authenticate
   - System validates digital signature (if supplied) or hits distributor API
   - On success: source_verified = true, source_verification_method recorded
   - On failure: returns 400 with reason
   - Requires: cooperative admin role
   
3. APPROVE
   PATCH /api/readings/[id]
   - Cooperative admin reviews authenticated reading
   - Explicitly sets verification_state: "verified"
   - Transition: pending → verified (only allowed if source_verified = true)
   - Requires: cooperative admin role
   - On approval: reading becomes eligible for crediting workflows
```

### 3.2 Approval Workflow API

#### `POST /api/meters/readings/v3`

**Request:**
```json
{
  "schema_version": "v3",
  "distributor": { ... },
  "batch": { ... },
  "readings": [ ... ]
}
```

**Response:**
```json
{
  "schema_version": "v3",
  "batch_id": "DIST-2025-06-001",
  "summary": {
    "total": 10,
    "created": 10,
    "pending_authentication": 10
  },
  "outcomes": [
    {
      "index": 0,
      "status": "created",
      "reading_id": "uuid",
      "meter_id": "uuid",
      "distributor_reading_ref": "METER-12345-2025-06",
      "source_verified": false,
      "next_action": "authenticate"
    }
  ]
}
```

#### `PATCH /api/readings/[id]/authenticate`

Validates source authenticity (signature verification or API check).

**Request:**
```json
{
  "authentication_method": "signature" | "distributor_api" | "manual_audit",
  "authentication_details": {
    // method-specific: signature hex, API credentials, audit notes, etc.
  }
}
```

**Response:**
```json
{
  "id": "reading-uuid",
  "source_verified": true,
  "source_verification_method": "signature",
  "source_verification_details": { ... },
  "next_action": "approve",
  "message": "Reading authenticated. Cooperative admin must now explicitly approve for crediting."
}
```

**Errors:**
- `400 Bad Request`: Invalid authentication method or missing credentials
- `401 Unauthorized`: Signature verification failed or API rejected
- `403 Forbidden`: Cooperative admin role required

#### `PATCH /api/readings/[id]` (Enhanced)

**Constraint:** If `source_type="distributor_meter"`, then `source_verified=true` is required before allowing `verification_state="verified"`.

**Response:**
```json
{
  "id": "reading-uuid",
  "verification_state": "verified",
  "verified_by": "admin-stellar-address",
  "verified_at": "2025-06-01T13:10:00Z",
  "can_enter_crediting_workflows": true
}
```

### 3.3 Cooperative Sign-Off

Add a new table `distributor_authorizations` to track which cooperatives have authorized which distributors:

```sql
CREATE TABLE distributor_authorizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cooperative_id uuid NOT NULL REFERENCES cooperatives(id),
  distributor_id uuid NOT NULL REFERENCES distributor_registry(id),
  authorized_by_stellar_address text NOT NULL,
  authorized_at timestamptz DEFAULT now(),
  status text NOT NULL DEFAULT 'active', -- active, revoked
  notes text,
  created_at timestamptz DEFAULT now(),
  UNIQUE (cooperative_id, distributor_id)
);

CREATE INDEX idx_distributor_authorizations_cooperative 
  ON distributor_authorizations(cooperative_id, status);
```

**Flow:**
1. Cooperative admin registers a distributor in `distributor_registry` (or uses existing)
2. Cooperative explicitly authorizes distributor: `distributor_authorizations.insert`
3. Only authorized distributor readings are accepted for that cooperative
4. Cooperative can revoke authorization at any time (future readings rejected)

---

## 4. Implementation Checklist

### Phase 1: Core Infrastructure (Priority: P1 - Blocking)

- [ ] **Schema Migration**
  - [ ] Add `distributor_registry` table
  - [ ] Add `distributor_authorizations` table
  - [ ] Add provenance fields to `readings` table (distributor_id, distributor_reading_ref, source_batch_id, source_verified, source_verification_method, source_verification_details)
  - [ ] Add unique constraint on `meters.serial_number` (from docs/next-steps)
  - [ ] Create indices for performance

- [ ] **Domain Logic**
  - [ ] Copy/adapt `reading-provenance.ts` from web lib to API lib (or create shared package)
  - [ ] Add `authenticateDistributorReading()` function with signature verification
  - [ ] Add `resolveDistributorMeter()` function (meter_id or serial_number lookup)

- [ ] **API Endpoints**
  - [ ] `POST /api/meters/readings/v3` — Accept v3 schema, validate distributor, insert readings in `source_verified=false` state
  - [ ] `PATCH /api/readings/[id]/authenticate` — Verify source authenticity (signature or API check)
  - [ ] Enhance `PATCH /api/readings/[id]` — Enforce `source_verified=true` for distributor_meter type before allowing `verified` state

- [ ] **Distributor Registry Management**
  - [ ] `GET /api/admin/distributors` — List registered distributors
  - [ ] `POST /api/admin/distributors` — Super-admin registers new distributor
  - [ ] `POST /api/cooperatives/[id]/distributors` — Cooperative authorizes a distributor

### Phase 2: Validation & Testing (Priority: P1 - Blocking)

- [ ] **Unit Tests**
  - [ ] Test meter resolution (by ID, by serial number, by reference)
  - [ ] Test signature verification (mocked)
  - [ ] Test state transitions (pending → verified only if source_verified)
  - [ ] Test batch idempotency

- [ ] **Integration Tests**
  - [ ] v3 schema ingestion end-to-end
  - [ ] Cooperative authorization workflow
  - [ ] Authentication failure cases

- [ ] **Documentation**
  - [ ] Distributor integration guide (for HES/MDM providers)
  - [ ] Cooperative admin workflow documentation
  - [ ] API reference (v3 schema, new endpoints)

### Phase 3: Future Extensions (Priority: P2+)

- [ ] **Signature Verification**
  - [ ] Implement ed25519 signature verification
  - [ ] Store distributor public keys securely
  - [ ] Support certificate pinning for HTTPS APIs

- [ ] **Distributor API Integration**
  - [ ] Polling/webhook for real-time HES/MDM exports
  - [ ] API error handling and retry logic

- [ ] **Audit & Compliance**
  - [ ] Detailed audit log for each approval step
  - [ ] Blockchain notarization of approved readings (optional)
  - [ ] Export of audit trail for regulatory submissions

- [ ] **Multi-Distributor Support**
  - [ ] Cooperatives with multiple distributor connections
  - [ ] Conflict resolution if readings overlap

---

## 5. Data Model Changes

### New Tables

#### `distributor_registry`
```sql
CREATE TABLE distributor_registry (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  country_code text NOT NULL DEFAULT 'AR',
  name text NOT NULL,
  regulatory_id text,
  api_endpoint text,
  public_key_ed25519 text,
  authorized_by_cooperative_id uuid REFERENCES cooperatives(id),
  authorized_at timestamptz DEFAULT now(),
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);
```

#### `distributor_authorizations`
```sql
CREATE TABLE distributor_authorizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cooperative_id uuid NOT NULL REFERENCES cooperatives(id),
  distributor_id uuid NOT NULL REFERENCES distributor_registry(id),
  authorized_by_stellar_address text NOT NULL,
  authorized_at timestamptz DEFAULT now(),
  status text NOT NULL DEFAULT 'active',
  notes text,
  created_at timestamptz DEFAULT now(),
  UNIQUE (cooperative_id, distributor_id)
);
```

### Modified Tables

#### `readings` - Add Columns
```sql
ALTER TABLE readings ADD COLUMN IF NOT EXISTS (
  distributor_id uuid REFERENCES distributor_registry(id),
  distributor_reading_ref text,
  source_batch_id text,
  source_verified boolean DEFAULT false,
  source_verification_method text,
  source_verification_details jsonb
);
```

#### `readings` - Add Indices
```sql
CREATE INDEX IF NOT EXISTS idx_readings_distributor_reading_ref 
  ON readings(distributor_id, distributor_reading_ref);
CREATE INDEX IF NOT EXISTS idx_readings_source_verified 
  ON readings(cooperative_id, source_verified, verification_state);
```

---

## 6. Security Considerations

### Threat Model

| Threat | Mitigation |
|--------|-----------|
| **Forged distributor reading** | Digital signature verification; distributor public key pinned in registry |
| **Distributor impersonation** | distributor_id tied to cooperative authorization; unknown distributors rejected |
| **Replay attack** | distributor_reading_ref + batch_id must be unique; idempotency key prevents duplicates |
| **Unauthorized approval** | PATCH /readings only allowed for cooperative admins; source_verified must be true |
| **Man-in-the-middle (HTTPS)** | Certificate pinning for distributor API calls (future) |
| **Cooperative double-counts reading** | Unique constraint on (distributor_id, distributor_reading_ref) |

### No Sensitive Data Storage

- ❌ Do NOT store full distributor export files (CSV, XML, etc.)
- ❌ Do NOT store distributor private keys
- ✅ DO store references: distributor_id, batch_id, reading_ref
- ✅ DO store public keys (optional, for signature verification)

---

## 7. Product Scope & Limitations

### What This IS

✅ A mechanism for cooperatives to import and track commercially authoritative meter readings from their licensed distributor  
✅ Full provenance and audit trail for every distributor reading  
✅ Approval workflow ensuring cooperative sign-off before crediting  
✅ Foundation for future I-REC integration (if decided)  

### What This IS NOT

❌ A replacement for the official distributor billing system  
❌ A certificate marketplace or external buyer channel  
❌ An I-REC registry or ESG claim (still subject to domain-model.md §3)  
❌ A direct connection to CAMMESA or ESIOS (unless explicitly integrated)  

---

## 8. Acceptance Criteria Closure

Upon completion of Phase 1 & 2:

- ✅ **Criterion 1:** Define supported import format/API, identity matching, and provenance
  - v3 schema defined and implemented
  - Meter identity resolution (by ID or serial number)
  - Full provenance fields: distributor_id, distributor_reading_ref, source_batch_id, source_verified, source_verification_method

- ✅ **Criterion 2:** Require cooperative authorization and validation of source authenticity
  - Cooperative authorization workflow (register → authorize → approve)
  - Source authenticity validation endpoint (signature or API check)
  - Explicit approval before marking verified

- ✅ **Criterion 3:** Keep imported records traceable without storing unnecessary sensitive data
  - distributor_reading_ref + source_batch_id for traceability
  - No full documents or private keys stored
  - source_verification_details records only method metadata

---

## 9. References

- **Ley 27.424** — Régimen de Fomento a la Generación Distribuida de Energía Renovable
- **Res. 314/2018** — Anexo, procedimiento de conexión y balance neto
- **Res. 287/2025** — Categorías de Usuario-Generador Comunitario
- **docs/domain-model.md** — Argentine regulatory context and credit definitions
- **docs/settlement-export.md** — Settlement boundary (cooperative internal, not I-REC)

---

## Revision History

| Version | Date | Author | Notes |
|---------|------|--------|-------|
| 1.0 | 2025-06-01 | Kiro | Initial specification |

