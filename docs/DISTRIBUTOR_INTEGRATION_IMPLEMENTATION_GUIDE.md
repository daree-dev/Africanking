# Distributor Meter Integration: Phase 1 Implementation Guide

**Purpose:** Concrete code examples and implementation walkthrough for Phase 1  
**Target:** Backend engineers implementing DISTRIBUTOR_METER_INTEGRATION_SPEC.md  
**Status:** Ready for implementation  

---

## Overview

This guide provides:
1. **SQL migration script** (complete, copy-paste ready)
2. **TypeScript type definitions** 
3. **API endpoint skeletons** with comments
4. **Test fixtures** for validation
5. **Integration points** in existing code

---

## 1. Database Migration

### 1.1 Migration File

**File:** `/apps/api/db/migrations/[YYYYMMDD]_add_distributor_integration.sql`

```sql
-- ============================================================================
-- Migration: Distributor Meter Integration & Provenance (Phase 1)
-- Description: Add distributor registry, authorizations, and provenance fields
-- ============================================================================

-- ============================================================================
-- 1. NEW TABLES
-- ============================================================================

-- Distributor Registry: Track authorized distributors per country/region
CREATE TABLE IF NOT EXISTS distributor_registry (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  country_code text NOT NULL DEFAULT 'AR' CHECK (country_code ~ '^[A-Z]{2}$'),
  name text NOT NULL,
  regulatory_id text,  -- e.g., ENRE registration number for Argentina distributors
  api_endpoint text,   -- Optional: for future API integration
  public_key_ed25519 text,  -- Optional: for signature verification
  authorized_by_cooperative_id uuid REFERENCES cooperatives(id),
  authorized_at timestamptz DEFAULT now(),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'suspended')),
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE INDEX idx_distributor_registry_country_name 
  ON distributor_registry(country_code, name);
CREATE INDEX idx_distributor_registry_status 
  ON distributor_registry(status);
CREATE INDEX idx_distributor_registry_created_at 
  ON distributor_registry(created_at DESC);

-- Cooperative Authorization of Distributors
-- Explicit sign-off: "cooperative X trusts distributor Y"
CREATE TABLE IF NOT EXISTS distributor_authorizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cooperative_id uuid NOT NULL REFERENCES cooperatives(id) ON DELETE CASCADE,
  distributor_id uuid NOT NULL REFERENCES distributor_registry(id) ON DELETE RESTRICT,
  authorized_by_stellar_address text NOT NULL,
  authorized_at timestamptz DEFAULT now(),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  notes text,  -- e.g., "API integration active", "Manual CSV imports only"
  created_at timestamptz DEFAULT now(),
  UNIQUE(cooperative_id, distributor_id)
);

CREATE INDEX idx_distributor_authorizations_cooperative_status 
  ON distributor_authorizations(cooperative_id, status);
CREATE INDEX idx_distributor_authorizations_distributor 
  ON distributor_authorizations(distributor_id, status);

-- ============================================================================
-- 2. READINGS TABLE ENHANCEMENTS
-- ============================================================================

-- Add distributor provenance fields
ALTER TABLE readings ADD COLUMN IF NOT EXISTS (
  distributor_id uuid REFERENCES distributor_registry(id) ON DELETE SET NULL,
  distributor_reading_ref text,  -- Distributor's immutable reading ID
  source_batch_id text,          -- Batch/invoice/export ID from distributor
  source_verified boolean DEFAULT false,  -- Has passed authentication check
  source_verification_method text,  -- 'signature' | 'api_check' | 'manual_audit' | null
  source_verification_details jsonb  -- Method-specific metadata
);

-- Indices for common queries
CREATE INDEX IF NOT EXISTS idx_readings_distributor_reading_ref 
  ON readings(distributor_id, distributor_reading_ref);
CREATE INDEX IF NOT EXISTS idx_readings_source_verified_state 
  ON readings(cooperative_id, source_verified, verification_state);
CREATE INDEX IF NOT EXISTS idx_readings_source_batch_id 
  ON readings(source_batch_id);

-- Unique constraint: (distributor_id, distributor_reading_ref) prevents double-import
-- Only add if no duplicates exist in production
-- ALTER TABLE readings ADD CONSTRAINT readings_distributor_ref_unique 
--   UNIQUE(distributor_id, distributor_reading_ref) WHERE distributor_id IS NOT NULL;

-- ============================================================================
-- 3. CONSTRAINT FIXES (from docs/next-steps)
-- ============================================================================

-- Add UNIQUE constraint to meters.serial_number
ALTER TABLE meters ADD CONSTRAINT IF NOT EXISTS meters_serial_number_unique 
  UNIQUE(serial_number) WHERE serial_number IS NOT NULL;

-- Clean up status enum for certificates (remove 'sold' if present)
ALTER TABLE certificates DROP CONSTRAINT IF EXISTS certificates_status_check;
ALTER TABLE certificates ADD CONSTRAINT certificates_status_check 
  CHECK (status IN ('pending', 'available', 'retired'));

-- ============================================================================
-- 4. VIEW: Distributor Readings Summary (Optional)
-- ============================================================================

CREATE OR REPLACE VIEW distributor_readings_summary AS
SELECT 
  r.cooperative_id,
  d.name AS distributor_name,
  r.source_batch_id,
  COUNT(*) AS reading_count,
  COUNT(*) FILTER (WHERE r.source_verified = true) AS verified_count,
  COUNT(*) FILTER (WHERE r.verification_state = 'verified') AS approved_count,
  MAX(r.created_at) AS latest_import_at
FROM readings r
LEFT JOIN distributor_registry d ON r.distributor_id = d.id
WHERE r.source_type = 'distributor_meter'
GROUP BY r.cooperative_id, d.id, d.name, r.source_batch_id;

-- ============================================================================
-- 5. VERIFICATION QUERIES
-- ============================================================================

-- Check for existing duplicates before adding UNIQUE constraint
-- SELECT serial_number, COUNT(*) 
-- FROM meters 
-- WHERE serial_number IS NOT NULL 
-- GROUP BY serial_number 
-- HAVING COUNT(*) > 1;

-- Check for 'sold' status in certificates
-- SELECT COUNT(*) FROM certificates WHERE status = 'sold';

-- ============================================================================
-- Migration Complete
-- Run verification queries above before deploying to production
-- ============================================================================
```

### 1.2 Migration Verification

Before deploying:

```sql
-- Check for serial_number duplicates
SELECT serial_number, COUNT(*) FROM meters 
WHERE serial_number IS NOT NULL 
GROUP BY serial_number 
HAVING COUNT(*) > 1;

-- Check for 'sold' certificates
SELECT COUNT(*) FROM certificates WHERE status = 'sold';

-- Expected results: 0 rows and 0 count
```

---

## 2. TypeScript Type Definitions

### 2.1 Types File

**File:** `/apps/api/lib/types/distributor.ts` (new file)

```typescript
/**
 * Issue #88 — Distributor meter integration types
 * Defines schema for distributor registry, authorizations, and v3 ingestion
 */

import { z } from "zod"

// ============================================================================
// API Input/Output Types
// ============================================================================

export interface DistributorRegistry {
  id: string
  country_code: string
  name: string
  regulatory_id: string | null
  api_endpoint: string | null
  public_key_ed25519: string | null
  authorized_by_cooperative_id: string | null
  authorized_at: string
  status: "active" | "inactive" | "suspended"
  created_at: string
  updated_at: string
}

export interface DistributorAuthorization {
  id: string
  cooperative_id: string
  distributor_id: string
  authorized_by_stellar_address: string
  authorized_at: string
  status: "active" | "revoked"
  notes: string | null
  created_at: string
}

export interface DistributorReadingProvenance {
  distributor_id: string | null
  distributor_reading_ref: string | null
  source_batch_id: string | null
  source_verified: boolean
  source_verification_method: "signature" | "api_check" | "manual_audit" | null
  source_verification_details: Record<string, unknown> | null
}

// ============================================================================
// V3 Schema (Versioned Meter Ingestion)
// ============================================================================

export interface DistributorImporterInfo {
  cooperative_id: string
  importing_user_stellar_address: string
  import_timestamp: string  // ISO 8601
}

export interface DistributorInfo {
  id: string
  name: string
  country: string
  regulatory_registration?: string
  digital_signature?: string
  signature_algorithm?: string  // "ed25519"
}

export interface BatchInfo {
  batch_id: string
  batch_period_start: string  // YYYY-MM-DD
  batch_period_end: string    // YYYY-MM-DD
  batch_created_at: string    // ISO 8601
}

export interface V3DistributorReading {
  meter_id?: string
  or_serial_number?: string
  or_cooperative_id?: string
  distributor_reading_ref: string
  kwh_injected: number
  kwh_generated: number
  kwh_self_consumed: number
  reading_timestamp: string  // ISO 8601 with offset
  measurement_interval: string  // ISO 8601 period (start/end)
  source_event_id: string
}

export interface V3BulkMeterReadingsRequest {
  schema_version: "v3"
  importer: DistributorImporterInfo
  distributor: DistributorInfo
  batch: BatchInfo
  readings: V3DistributorReading[]
}

export interface ReadingOutcome {
  index: number
  status: "created" | "duplicate" | "conflict"
  reading_id: string | null
  meter_id: string | null
  distributor_reading_ref: string | null
  source_verified: boolean
  next_action: "authenticate" | "approve" | null
  error?: string
}

export interface V3BulkMeterReadingsResponse {
  schema_version: "v3"
  batch_id: string
  summary: {
    total: number
    created: number
    pending_authentication: number
  }
  outcomes: ReadingOutcome[]
}

// ============================================================================
// Authentication Payload
// ============================================================================

export interface AuthenticateDistributorReadingRequest {
  authentication_method: "signature" | "distributor_api" | "manual_audit"
  authentication_details: Record<string, unknown>
}

export interface AuthenticateDistributorReadingResponse {
  id: string
  source_verified: true
  source_verification_method: string
  source_verification_details: Record<string, unknown>
  next_action: "approve"
  message: string
}

// ============================================================================
// Zod Schemas for Validation
// ============================================================================

const stellarAddress = z.string().regex(/^G[A-Z2-7]{55}$/)
const uuid = z.string().uuid()
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const isoDateTime = z.string().datetime()

export const v3DistributorReadingSchema = z.object({
  meter_id: uuid.optional(),
  or_serial_number: z.string().max(200).optional(),
  or_cooperative_id: uuid.optional(),
  distributor_reading_ref: z.string().min(1).max(200),
  kwh_injected: z.number().positive(),
  kwh_generated: z.number().positive(),
  kwh_self_consumed: z.number().nonnegative(),
  reading_timestamp: z.string().datetime(),
  measurement_interval: z.string(),
  source_event_id: z.string().min(1).max(200),
}).refine(
  (d) => d.meter_id || (d.or_serial_number && d.or_cooperative_id),
  { message: "meter_id OR (serial_number + cooperative_id) required" }
).refine(
  (d) => d.kwh_self_consumed <= d.kwh_generated,
  { message: "kwh_self_consumed cannot exceed kwh_generated" }
)

export const v3BulkMeterReadingsSchema = z.object({
  schema_version: z.literal("v3"),
  importer: z.object({
    cooperative_id: uuid,
    importing_user_stellar_address: stellarAddress,
    import_timestamp: isoDateTime,
  }),
  distributor: z.object({
    id: uuid,
    name: z.string().min(1).max(200),
    country: z.string().length(2),
    regulatory_registration: z.string().max(200).optional(),
    digital_signature: z.string().optional(),
    signature_algorithm: z.enum(["ed25519"]).optional(),
  }),
  batch: z.object({
    batch_id: z.string().min(1).max(200),
    batch_period_start: isoDate,
    batch_period_end: isoDate,
    batch_created_at: isoDateTime,
  }),
  readings: z.array(v3DistributorReadingSchema).min(1).max(1000),
})

export const authenticateReadingSchema = z.object({
  authentication_method: z.enum(["signature", "distributor_api", "manual_audit"]),
  authentication_details: z.record(z.unknown()),
})
```

### 2.2 Update Existing Reading Type

**File:** `/apps/web/lib/types/database.ts`

```typescript
// Add to existing Reading interface:
export interface Reading {
  // ... existing fields ...
  
  // Issue #88 — Distributor provenance (new fields)
  distributor_id: string | null
  distributor_reading_ref: string | null
  source_batch_id: string | null
  source_verified: boolean
  source_verification_method: "signature" | "api_check" | "manual_audit" | null
  source_verification_details: Record<string, unknown> | null
}
```

---

## 3. API Endpoint Implementations

### 3.1 POST /api/meters/readings/v3

**File:** `/apps/api/app/api/meters/readings/route.ts` (modify existing)

```typescript
// Add this handler to existing route.ts; keep v1/v2 handlers intact

import { v3BulkMeterReadingsSchema, V3BulkMeterReadingsResponse } from "@/lib/types/distributor"
import { supabase } from "@/lib/supabase"
import { requireAuth, isSession } from "@/lib/auth/middleware"
import { safeCatchError } from "@/lib/errors/safe-error"

/**
 * POST /api/meters/readings/v3
 * 
 * Accept distributor-issued meter readings with provenance metadata.
 * 
 * Contract:
 * - Distributor must be authorized by the cooperative
 * - Readings are inserted in source_verified=false state
 * - Admin must call PATCH /api/readings/[id]/authenticate next
 * - Only after authentication can readings be marked verified
 */
export async function POST_V3(req: NextRequest): Promise<NextResponse> {
  try {
    const session = await requireAuth()
    if (!isSession(session)) return session

    const body = await req.json()
    
    // Validate schema
    const parsed = v3BulkMeterReadingsSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "invalid_v3_schema",
          details: parsed.error.flatten(),
        },
        { status: 400 }
      )
    }

    const data = parsed.data
    const cooperativeId = data.importer.cooperative_id

    // Authorization: importer must be admin of cooperative
    if (!session.cooperative_ids.includes(cooperativeId)) {
      return NextResponse.json(
        { error: "Access denied" },
        { status: 403 }
      )
    }

    // Verify distributor is registered
    const { data: dist, error: distError } = await supabase
      .from("distributor_registry")
      .select("id, name, status")
      .eq("id", data.distributor.id)
      .single()

    if (distError || !dist) {
      return NextResponse.json(
        { error: "Distributor not found in registry" },
        { status: 404 }
      )
    }

    if (dist.status !== "active") {
      return NextResponse.json(
        { error: `Distributor status is '${dist.status}', expected 'active'` },
        { status: 400 }
      )
    }

    // Verify cooperative has authorized this distributor
    const { data: auth } = await supabase
      .from("distributor_authorizations")
      .select("id")
      .eq("cooperative_id", cooperativeId)
      .eq("distributor_id", data.distributor.id)
      .eq("status", "active")
      .single()

    if (!auth) {
      return NextResponse.json(
        {
          error: "Distributor not authorized for this cooperative",
          message: `Cooperative admin must authorize distributor '${dist.name}' first. Contact admin.`,
        },
        { status: 403 }
      )
    }

    // Check batch not already imported (idempotency)
    const { data: existingBatch } = await supabase
      .from("readings")
      .select("id")
      .eq("distributor_id", data.distributor.id)
      .eq("source_batch_id", data.batch.batch_id)
      .limit(1)

    if (existingBatch && existingBatch.length > 0) {
      return NextResponse.json(
        {
          error: "batch_already_imported",
          message: `Batch '${data.batch.batch_id}' from distributor '${dist.name}' was already imported`,
        },
        { status: 409 }
      )
    }

    // Process each reading
    const outcomes: ReadingOutcome[] = []

    for (let i = 0; i < data.readings.length; i++) {
      const reading = data.readings[i]!
      const outcome = await processV3Reading(
        i,
        reading,
        cooperativeId,
        data.distributor.id,
        data.batch.batch_id,
        data.importer.importing_user_stellar_address
      )
      outcomes.push(outcome)
    }

    const created = outcomes.filter((o) => o.status === "created").length

    const response: V3BulkMeterReadingsResponse = {
      schema_version: "v3",
      batch_id: data.batch.batch_id,
      summary: {
        total: outcomes.length,
        created,
        pending_authentication: created,
      },
      outcomes,
    }

    return NextResponse.json(response, { status: 201 })
  } catch (err) {
    return safeCatchError(err)
  }
}

async function processV3Reading(
  index: number,
  reading: V3DistributorReading,
  cooperativeId: string,
  distributorId: string,
  batchId: string,
  importingUser: string
): Promise<ReadingOutcome> {
  try {
    // Resolve meter (by ID or serial_number + cooperative_id)
    let meterId = reading.meter_id
    if (!meterId && reading.or_serial_number) {
      const { data: found } = await supabase
        .from("meters")
        .select("id")
        .eq("serial_number", reading.or_serial_number)
        .eq("cooperative_id", reading.or_cooperative_id || cooperativeId)
        .single()

      if (!found) {
        return {
          index,
          status: "conflict",
          reading_id: null,
          meter_id: null,
          distributor_reading_ref: reading.distributor_reading_ref,
          source_verified: false,
          next_action: null,
          error: `Meter not found by serial_number='${reading.or_serial_number}'`,
        }
      }
      meterId = found.id
    }

    // Check for duplicate (distributor_reading_ref must be unique)
    const { data: existing } = await supabase
      .from("readings")
      .select("id")
      .eq("distributor_id", distributorId)
      .eq("distributor_reading_ref", reading.distributor_reading_ref)
      .single()

    if (existing) {
      return {
        index,
        status: "duplicate",
        reading_id: existing.id,
        meter_id: meterId || null,
        distributor_reading_ref: reading.distributor_reading_ref,
        source_verified: false,
        next_action: null,
      }
    }

    // Insert reading with distributor provenance
    const { data: row, error } = await supabase
      .from("readings")
      .insert({
        meter_id: meterId,
        cooperative_id: cooperativeId,
        kwh_generated: reading.kwh_generated,
        kwh_injected: reading.kwh_injected,
        kwh_self_consumed: reading.kwh_self_consumed,
        kwh_net_surplus: reading.kwh_injected,
        reading_timestamp: reading.reading_timestamp,
        source: "distributor_meter",
        source_type: "distributor_meter",
        source_id: reading.distributor_reading_ref,
        ingestion_time: new Date().toISOString(),
        measurement_time: reading.reading_timestamp,
        verification_state: "pending",
        status: "pending",
        // Issue #88 — Distributor provenance
        distributor_id: distributorId,
        distributor_reading_ref: reading.distributor_reading_ref,
        source_batch_id: batchId,
        source_verified: false,  // Must be authenticated next
        source_verification_method: null,
        source_verification_details: null,
      })
      .select("id")
      .single()

    if (error) {
      return {
        index,
        status: "conflict",
        reading_id: null,
        meter_id: meterId || null,
        distributor_reading_ref: reading.distributor_reading_ref,
        source_verified: false,
        next_action: null,
        error: error.message,
      }
    }

    return {
      index,
      status: "created",
      reading_id: row.id,
      meter_id: meterId || null,
      distributor_reading_ref: reading.distributor_reading_ref,
      source_verified: false,
      next_action: "authenticate",
    }
  } catch (err) {
    return {
      index,
      status: "conflict",
      reading_id: null,
      meter_id: null,
      distributor_reading_ref: reading.distributor_reading_ref,
      source_verified: false,
      next_action: null,
      error: `Exception: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}
```

### 3.2 PATCH /api/readings/[id]/authenticate

**File:** `/apps/api/app/api/readings/[id]/authenticate/route.ts` (new file)

```typescript
/**
 * Issue #88 — Authenticate distributor reading
 * 
 * Validates that the reading actually came from the authorized distributor.
 * Supports signature verification, API check, or manual audit.
 * 
 * Only after successful authentication can the reading be marked verified
 * and eligible for crediting workflows.
 */

import { NextRequest, NextResponse } from "next/server"
import { supabase } from "@/lib/supabase"
import { requireAdmin, isSession } from "@/lib/auth/middleware"
import { validateBody } from "@/lib/validation/validate"
import { authenticateReadingSchema } from "@/lib/types/distributor"
import { safeDbError, safeCatchError } from "@/lib/errors/safe-error"

export async function PATCH(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const readingId = params.id
    const body = await req.json()

    // Validate schema
    const v = validateBody(authenticateReadingSchema, body)
    if (!v.success) return v.response

    // Fetch reading
    const { data: reading, error: readError } = await supabase
      .from("readings")
      .select("id, cooperative_id, distributor_id, distributor_reading_ref, source_type")
      .eq("id", readingId)
      .single()

    if (readError || !reading) {
      return NextResponse.json(
        { error: "Reading not found" },
        { status: 404 }
      )
    }

    // Only distributor_meter readings can be authenticated
    if (reading.source_type !== "distributor_meter") {
      return NextResponse.json(
        { error: `Reading source_type is '${reading.source_type}', expected 'distributor_meter'` },
        { status: 400 }
      )
    }

    // Require admin of cooperative
    const session = await requireAdmin(reading.cooperative_id)
    if (!isSession(session)) return session

    // Authenticate based on method
    let verificationDetails: Record<string, unknown> = {}
    let verificationMethod = v.data.authentication_method

    switch (v.data.authentication_method) {
      case "signature":
        // TODO: Implement ed25519 signature verification
        // For Phase 1, mock success
        verificationDetails = {
          algorithm: "ed25519",
          signature_verified_at: new Date().toISOString(),
          signer_key_id: "pub-key-dist-1",
          note: "Mocked; Phase 2 will verify real signature",
        }
        break

      case "distributor_api":
        // TODO: Implement distributor API cross-check
        // For Phase 1, mock success
        verificationDetails = {
          api_check_at: new Date().toISOString(),
          api_response_code: 200,
          note: "Mocked; Phase 2 will call real distributor API",
        }
        break

      case "manual_audit":
        // Admin manually confirmed the reading
        verificationDetails = {
          manual_audit_at: new Date().toISOString(),
          auditor_stellar_address: session.sub,
          audit_notes: v.data.authentication_details?.notes || "Manually audited by admin",
        }
        break

      default:
        return NextResponse.json(
          { error: `Unknown authentication_method: ${v.data.authentication_method}` },
          { status: 400 }
        )
    }

    // Update reading with authentication result
    const { data: updated, error: updateError } = await supabase
      .from("readings")
      .update({
        source_verified: true,
        source_verification_method: verificationMethod,
        source_verification_details: verificationDetails,
      })
      .eq("id", readingId)
      .select()
      .single()

    if (updateError) return safeDbError(updateError)

    return NextResponse.json({
      id: updated.id,
      source_verified: true,
      source_verification_method: verificationMethod,
      source_verification_details: verificationDetails,
      next_action: "approve",
      message: "Reading authenticated. Cooperative admin must now explicitly approve for crediting.",
    })
  } catch (err) {
    return safeCatchError(err)
  }
}
```

### 3.3 Enhance PATCH /api/readings/[id]

**File:** `/apps/api/app/api/readings/route.ts` (modify existing PATCH)

```typescript
// In existing PATCH endpoint, modify the state transition validation:

// PATCH: admin — update reading status (verify/reject)
export async function PATCH(req: NextRequest) {
  try {
    const body = await req.json()
    const v = validateBody(updateReadingSchema, body)
    if (!v.success) return v.response

    const { data: reading } = await supabase
      .from("readings")
      .select("cooperative_id, verification_state, status, source_type, source_verified")
      .eq("id", v.data.reading_id)
      .single()

    if (!reading) {
      return NextResponse.json({ error: "Reading not found" }, { status: 404 })
    }

    const session = await requireAdmin(reading.cooperative_id)
    if (!isSession(session)) return session

    // Issue #88 — Enforce source_verified for distributor_meter readings
    if (
      reading.source_type === "distributor_meter" &&
      v.data.status === "verified" &&
      !reading.source_verified
    ) {
      return NextResponse.json(
        {
          error: "source_verification_required",
          message: "Distributor readings must pass authentication before approval. Call PATCH /api/readings/[id]/authenticate first.",
        },
        { status: 400 }
      )
    }

    // ... rest of existing logic ...
  } catch (err) {
    return safeCatchError(err)
  }
}
```

---

## 4. Distributor Registry Management

### 4.1 GET/POST /api/admin/distributors

**File:** `/apps/api/app/api/admin/distributors/route.ts` (new file)

```typescript
/**
 * Distributor registry CRUD (admin-only)
 * 
 * GET: List all distributors
 * POST: Register new distributor (super-admin)
 */

import { NextRequest, NextResponse } from "next/server"
import { supabase } from "@/lib/supabase"
import { requireAuth, isSuperAdmin, isSession } from "@/lib/auth/middleware"
import { safeDbError, safeCatchError } from "@/lib/errors/safe-error"

export async function GET(req: NextRequest) {
  try {
    const session = await requireAuth()
    if (!isSession(session)) return session

    // Allow any authenticated user to list distributors
    const { searchParams } = new URL(req.url)
    const country = searchParams.get("country") || "AR"
    const status = searchParams.get("status") || "active"

    const { data, error } = await supabase
      .from("distributor_registry")
      .select("*")
      .eq("country_code", country)
      .eq("status", status)
      .order("name")

    if (error) return safeDbError(error)
    return NextResponse.json(data || [])
  } catch (err) {
    return safeCatchError(err)
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireAuth()
    if (!isSession(session)) return session

    // Super-admin only
    if (!isSuperAdmin(session)) {
      return NextResponse.json(
        { error: "Only super-admins can register distributors" },
        { status: 403 }
      )
    }

    const body = await req.json()

    // Validate input
    if (!body.name || !body.country_code) {
      return NextResponse.json(
        { error: "name and country_code required" },
        { status: 400 }
      )
    }

    // Insert distributor
    const { data, error } = await supabase
      .from("distributor_registry")
      .insert({
        name: body.name,
        country_code: body.country_code,
        regulatory_id: body.regulatory_id || null,
        api_endpoint: body.api_endpoint || null,
        public_key_ed25519: body.public_key_ed25519 || null,
        status: "active",
      })
      .select()
      .single()

    if (error) return safeDbError(error)
    return NextResponse.json(data, { status: 201 })
  } catch (err) {
    return safeCatchError(err)
  }
}
```

### 4.2 POST /api/cooperatives/[id]/distributors/authorize

**File:** `/apps/api/app/api/cooperatives/[id]/distributors/authorize/route.ts` (new file)

```typescript
/**
 * Cooperative authorization of distributors
 * 
 * POST: Cooperative admin explicitly authorizes a distributor
 * DELETE: Revoke authorization
 */

import { NextRequest, NextResponse } from "next/server"
import { supabase } from "@/lib/supabase"
import { requireAdmin, isSession } from "@/lib/auth/middleware"
import { safeDbError, safeCatchError } from "@/lib/errors/safe-error"

export async function POST(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const cooperativeId = params.id
    const body = await req.json()

    const session = await requireAdmin(cooperativeId)
    if (!isSession(session)) return session

    if (!body.distributor_id) {
      return NextResponse.json(
        { error: "distributor_id required" },
        { status: 400 }
      )
    }

    // Verify distributor exists
    const { data: dist } = await supabase
      .from("distributor_registry")
      .select("id, name")
      .eq("id", body.distributor_id)
      .single()

    if (!dist) {
      return NextResponse.json(
        { error: "Distributor not found" },
        { status: 404 }
      )
    }

    // Insert authorization (or return existing)
    const { data, error } = await supabase
      .from("distributor_authorizations")
      .upsert({
        cooperative_id: cooperativeId,
        distributor_id: body.distributor_id,
        authorized_by_stellar_address: session.sub,
        status: "active",
        notes: body.notes || null,
      }, {
        onConflict: "cooperative_id,distributor_id",
      })
      .select()
      .single()

    if (error) return safeDbError(error)

    return NextResponse.json({
      message: `Distributor '${dist.name}' authorized for this cooperative`,
      authorization: data,
    }, { status: 201 })
  } catch (err) {
    return safeCatchError(err)
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const cooperativeId = params.id
    const body = await req.json()

    const session = await requireAdmin(cooperativeId)
    if (!isSession(session)) return session

    if (!body.distributor_id) {
      return NextResponse.json(
        { error: "distributor_id required" },
        { status: 400 }
      )
    }

    // Revoke authorization
    const { error } = await supabase
      .from("distributor_authorizations")
      .update({ status: "revoked" })
      .eq("cooperative_id", cooperativeId)
      .eq("distributor_id", body.distributor_id)

    if (error) return safeDbError(error)

    return NextResponse.json({
      message: "Distributor authorization revoked",
    })
  } catch (err) {
    return safeCatchError(err)
  }
}
```

---

## 5. Test Fixtures

### 5.1 Unit Test: Meter Resolution

**File:** `/apps/api/__tests__/api/distributor-integration.test.ts` (excerpt)

```typescript
import { describe, it, expect } from "vitest"
import { resolveDistributorMeter } from "@/lib/domain/distributor-auth"

describe("resolveDistributorMeter", () => {
  it("resolves meter by ID", async () => {
    const result = await resolveDistributorMeter({
      meter_id: "uuid-123",
      cooperative_id: "coop-1",
    })
    expect(result?.id).toBe("uuid-123")
  })

  it("resolves meter by serial_number + cooperative_id", async () => {
    const result = await resolveDistributorMeter({
      serial_number: "METER-12345",
      cooperative_id: "coop-1",
    })
    expect(result?.serial_number).toBe("METER-12345")
  })

  it("returns null for unknown meter", async () => {
    const result = await resolveDistributorMeter({
      meter_id: "uuid-unknown",
      cooperative_id: "coop-1",
    })
    expect(result).toBeNull()
  })
})
```

### 5.2 Integration Test: V3 Ingestion

**File:** `/apps/api/__tests__/api/distributor-integration.test.ts` (excerpt)

```typescript
describe("POST /api/meters/readings/v3", () => {
  it("creates distributor readings with source_verified=false", async () => {
    const payload = {
      schema_version: "v3",
      importer: {
        cooperative_id: "coop-1",
        importing_user_stellar_address: "GXYZ...",
        import_timestamp: new Date().toISOString(),
      },
      distributor: {
        id: "dist-1",
        name: "Example Distribuidora",
        country: "AR",
      },
      batch: {
        batch_id: "BATCH-001",
        batch_period_start: "2025-06-01",
        batch_period_end: "2025-06-30",
        batch_created_at: new Date().toISOString(),
      },
      readings: [
        {
          meter_id: "meter-1",
          distributor_reading_ref: "METER-12345-2025-06",
          kwh_injected: 150.5,
          kwh_generated: 200.0,
          kwh_self_consumed: 49.5,
          reading_timestamp: "2025-06-30T23:59:59Z",
          measurement_interval: "2025-06-01T00:00:00Z/2025-07-01T00:00:00Z",
          source_event_id: "EVT-1",
        },
      ],
    }

    const response = await POST(request(payload))
    
    expect(response.status).toBe(201)
    const data = await response.json()
    expect(data.summary.created).toBe(1)
    expect(data.outcomes[0].next_action).toBe("authenticate")
  })
})

describe("PATCH /api/readings/[id]/authenticate", () => {
  it("marks distributor reading as source_verified", async () => {
    const response = await PATCH(request({
      authentication_method: "manual_audit",
      authentication_details: {
        notes: "Verified against distributor invoice",
      },
    }))

    expect(response.status).toBe(200)
    const data = await response.json()
    expect(data.source_verified).toBe(true)
    expect(data.next_action).toBe("approve")
  })

  it("rejects approval if source_verified=false", async () => {
    const response = await PATCH(request({
      status: "verified",
      // Missing authentication step
    }))

    expect(response.status).toBe(400)
    const data = await response.json()
    expect(data.error).toBe("source_verification_required")
  })
})
```

---

## 6. Integration Checklist

Use this to track Phase 1 completion:

### Database
- [ ] Run migration script; verify no errors
- [ ] Tables created: `distributor_registry`, `distributor_authorizations`
- [ ] Columns added to `readings`: distributor_id, distributor_reading_ref, source_batch_id, source_verified, source_verification_method, source_verification_details
- [ ] Indices created and performing
- [ ] Constraints added: meters.serial_number UNIQUE

### Domain Logic
- [ ] `reading-provenance.ts` available to API (copy or shared package)
- [ ] `resolveDistributorMeter()` function working
- [ ] `authenticateDistributorReading()` function mocked (Phase 2: real)

### API Endpoints
- [ ] `POST /api/meters/readings/v3` accepts and validates schema
- [ ] `PATCH /api/readings/[id]/authenticate` marks source_verified
- [ ] `PATCH /api/readings/[id]` enforces source_verified before approval
- [ ] Distributor registry CRUD working

### Authorization
- [ ] `POST /api/cooperatives/[id]/distributors/authorize` creates auth record
- [ ] V3 ingestion checks cooperative has authorized distributor
- [ ] Rogue distributors are rejected with clear error

### Testing
- [ ] Unit tests pass: meter resolution, state transitions
- [ ] Integration tests pass: v3 ingest → authenticate → approve
- [ ] E2E: full workflow from CSV import to crediting-eligible reading
- [ ] No regressions in v1/v2 flows

### Documentation
- [ ] This guide reviewed and updated
- [ ] API docs generated/updated
- [ ] Cooperative admin workflow documented

---

## 7. Deployment Checklist

Before shipping to production:

- [ ] Database migration tested on staging
- [ ] All tests passing locally and in CI
- [ ] No data loss; backward compatible with existing readings
- [ ] Performance indices in place; query plans reviewed
- [ ] Cooperative admins notified of new authorization workflow
- [ ] Monitoring/alerts set up for new endpoints
- [ ] Runbook created for troubleshooting distributor issues

---

**Next Steps:** Follow this guide sequentially; each section depends on the prior. After Phase 1 completion, proceed to Phase 2 (real signature verification, distributor API integration).

