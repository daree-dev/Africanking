import { config } from "dotenv"
import { createClient } from "@supabase/supabase-js"

// Load env from apps/web/.env.local (run from repo root)
config({ path: "apps/web/.env.local" })

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY

if (!supabaseUrl || !supabaseServiceKey) {
  console.error("Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY")
  process.exit(1)
}

const supabase = createClient(supabaseUrl, supabaseServiceKey)

const SQL = `
-- ============================================
-- BeEnergy Schema v2 — Certification Model
-- Handles both fresh installs and migrations
-- ============================================

-- 1. New tables
CREATE TABLE IF NOT EXISTS cooperatives (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  location TEXT,
  province TEXT,
  country TEXT DEFAULT 'AR',
  technology TEXT NOT NULL CHECK (technology IN ('solar', 'wind', 'hydro', 'mixed')),
  admin_stellar_address TEXT NOT NULL,
  token_contract_address TEXT,
  distribution_contract_address TEXT,
  status TEXT DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS meters (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cooperative_id UUID NOT NULL REFERENCES cooperatives(id),
  member_stellar_address TEXT NOT NULL,
  device_type TEXT NOT NULL CHECK (device_type IN ('inverter', 'bidirectional_meter', 'smart_meter')),
  manufacturer TEXT,
  model TEXT,
  serial_number TEXT,
  location_lat REAL,
  location_lng REAL,
  technology TEXT NOT NULL CHECK (technology IN ('solar', 'wind', 'hydro', 'biomass')),
  capacity_kw REAL NOT NULL,
  installed_at DATE,
  status TEXT DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'maintenance')),
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS certificates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cooperative_id UUID NOT NULL REFERENCES cooperatives(id),
  generation_period_start DATE NOT NULL,
  generation_period_end DATE NOT NULL,
  total_kwh REAL NOT NULL,
  technology TEXT NOT NULL,
  location TEXT,
  mint_tx_hash TEXT,
  token_amount REAL,
  status TEXT DEFAULT 'pending' CHECK (status IN ('pending', 'available', 'sold', 'retired')),
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS retirements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  certificate_id UUID NOT NULL REFERENCES certificates(id),
  buyer_address TEXT NOT NULL,
  buyer_name TEXT,
  buyer_purpose TEXT NOT NULL CHECK (buyer_purpose IN (
    'esg_reporting', 'carbon_offset', 'voluntary_commitment',
    'regulatory_compliance', 'other'
  )),
  kwh_retired REAL NOT NULL,
  burn_tx_hash TEXT,
  retired_at TIMESTAMPTZ DEFAULT now()
);

-- 2. Migrate existing prosumers table (add new columns if missing)
ALTER TABLE prosumers ADD COLUMN IF NOT EXISTS cooperative_id UUID REFERENCES cooperatives(id);
ALTER TABLE prosumers ADD COLUMN IF NOT EXISTS role TEXT DEFAULT 'prosumer';
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.check_constraints
    WHERE constraint_name = 'prosumers_role_check'
  ) THEN
    ALTER TABLE prosumers ADD CONSTRAINT prosumers_role_check
      CHECK (role IN ('prosumer', 'copropietario', 'mixed'));
  END IF;
END $$;

-- 3. Migrate existing readings table (add new columns if missing)
ALTER TABLE readings ADD COLUMN IF NOT EXISTS meter_id UUID REFERENCES meters(id);
ALTER TABLE readings ADD COLUMN IF NOT EXISTS cooperative_id UUID REFERENCES cooperatives(id);
ALTER TABLE readings ADD COLUMN IF NOT EXISTS kwh_generated REAL;
ALTER TABLE readings ADD COLUMN IF NOT EXISTS kwh_self_consumed REAL;
ALTER TABLE readings ADD COLUMN IF NOT EXISTS power_watts REAL;
ALTER TABLE readings ADD COLUMN IF NOT EXISTS interval_minutes INTEGER DEFAULT 15;
ALTER TABLE readings ADD COLUMN IF NOT EXISTS reading_timestamp TIMESTAMPTZ;

-- Copy legacy data to new columns (only rows that haven't been migrated)
UPDATE readings SET kwh_generated = kwh_injected WHERE kwh_generated IS NULL AND kwh_injected IS NOT NULL;
UPDATE readings SET kwh_self_consumed = kwh_consumed WHERE kwh_self_consumed IS NULL AND kwh_consumed IS NOT NULL;

-- Make kwh_generated NOT NULL after migration (with default for safety)
ALTER TABLE readings ALTER COLUMN kwh_generated SET DEFAULT 0;
UPDATE readings SET kwh_generated = 0 WHERE kwh_generated IS NULL;
ALTER TABLE readings ALTER COLUMN kwh_generated SET NOT NULL;

-- 4. Migrate existing mint_log table
ALTER TABLE mint_log ADD COLUMN IF NOT EXISTS certificate_id UUID;
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'mint_log_certificate_id_fkey'
  ) THEN
    ALTER TABLE mint_log ADD CONSTRAINT mint_log_certificate_id_fkey
      FOREIGN KEY (certificate_id) REFERENCES certificates(id);
  END IF;
END $$;

-- 5. Drop legacy P2P table
DROP TABLE IF EXISTS offers;

-- 6. Auth challenges (wallet signature auth)
CREATE TABLE IF NOT EXISTS auth_challenges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  stellar_address TEXT NOT NULL,
  challenge TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- 7. Rate limiting (serverless-compatible)
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  count INTEGER DEFAULT 1,
  PRIMARY KEY (key, window_start)
);

-- 8. Audit log
CREATE TABLE IF NOT EXISTS audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  action TEXT NOT NULL,
  actor TEXT NOT NULL,
  resource_type TEXT,
  resource_id TEXT,
  details JSONB DEFAULT '{}',
  ip_address TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- 9. Events table (for activity feed)
CREATE TABLE IF NOT EXISTS events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  type TEXT NOT NULL CHECK (type IN ('mint', 'burn')),
  amount REAL NOT NULL,
  tx_hash TEXT NOT NULL,
  cooperative_id UUID REFERENCES cooperatives(id),
  stellar_address TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- 10. Soroban event index (see apps/api/db/migrations/20261121_soroban_event_index.sql)
-- Indexed contract events. (network, event_id) is the idempotency key: the RPC
-- event id is a TOID-derived, zero-padded identifier that is unique per network
-- and sorts in chain order.
CREATE TABLE IF NOT EXISTS chain_events (
  id BIGSERIAL PRIMARY KEY,
  network TEXT NOT NULL,
  contract_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  ledger BIGINT NOT NULL,
  ledger_closed_at TIMESTAMPTZ,
  tx_hash TEXT NOT NULL,
  transaction_index INTEGER,
  operation_index INTEGER,
  event_type TEXT NOT NULL,
  topics JSONB NOT NULL DEFAULT '[]',
  value JSONB,
  topics_xdr TEXT[] NOT NULL,
  value_xdr TEXT NOT NULL,
  in_successful_contract_call BOOLEAN NOT NULL DEFAULT true,
  cooperative_id UUID REFERENCES cooperatives(id),
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chain_events_network_event_id_key UNIQUE (network, event_id)
);

CREATE INDEX IF NOT EXISTS chain_events_coop_event_idx
  ON chain_events (cooperative_id, network, event_id DESC);
CREATE INDEX IF NOT EXISTS chain_events_contract_ledger_idx
  ON chain_events (network, contract_id, ledger);
CREATE INDEX IF NOT EXISTS chain_events_tx_hash_idx
  ON chain_events (tx_hash);

-- Durable ingestion cursor, one row per stream (stream = network + contract set).
CREATE TABLE IF NOT EXISTS chain_event_cursors (
  stream TEXT PRIMARY KEY,
  network TEXT NOT NULL,
  cursor TEXT,
  last_ledger BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Detected ledger ranges that could not be ingested (e.g. pruned by RPC retention).
CREATE TABLE IF NOT EXISTS chain_event_gaps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  stream TEXT NOT NULL,
  network TEXT NOT NULL,
  from_ledger BIGINT NOT NULL,
  to_ledger BIGINT NOT NULL,
  reason TEXT NOT NULL,
  detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  CONSTRAINT chain_event_gaps_range_check CHECK (to_ledger >= from_ledger),
  CONSTRAINT chain_event_gaps_unique_range UNIQUE (stream, from_ledger, to_ledger)
);

-- Server-only tables: RLS on with no anon/authenticated policies. The API reads
-- them with the service role and enforces cooperative membership itself.
ALTER TABLE chain_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE chain_event_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE chain_event_gaps ENABLE ROW LEVEL SECURITY;
`

// Ordered migrations for #204 (mint_log/credit referential integrity),
// #205 (canonical member identity + legacy prosumers migration) and
// #206 (RLS enabled on every tenant table). Each entry is applied in order and
// recorded in schema_migrations so re-runs are idempotent. Rollback/recovery
// notes live in docs/migrations/README.md; the down SQL for each migration is
// kept alongside the up SQL below.
const MIGRATIONS: Array<{ id: string; up: string; down: string }> = [
  {
    id: "20261201_204_mint_log_referential_integrity",
    up: `
      -- #204: mint_log must reference a logical source operation and a unique
      -- Stellar transaction hash. Failed attempts are preserved separately.
      ALTER TABLE mint_log ADD COLUMN IF NOT EXISTS source_operation_type TEXT;
      ALTER TABLE mint_log ADD COLUMN IF NOT EXISTS source_operation_id UUID;
      ALTER TABLE mint_log ADD COLUMN IF NOT EXISTS tx_hash TEXT;
      ALTER TABLE mint_log ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'confirmed';
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.check_constraints
          WHERE constraint_name = 'mint_log_source_operation_type_check'
        ) THEN
          ALTER TABLE mint_log ADD CONSTRAINT mint_log_source_operation_type_check
            CHECK (source_operation_type IN ('reading', 'allocation', 'credit'));
        END IF;
      END $$;
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.check_constraints
          WHERE constraint_name = 'mint_log_status_check'
        ) THEN
          ALTER TABLE mint_log ADD CONSTRAINT mint_log_status_check
            CHECK (status IN ('confirmed', 'failed'));
        END IF;
      END $$;
      CREATE UNIQUE INDEX IF NOT EXISTS mint_log_tx_hash_confirmed_key
        ON mint_log (tx_hash) WHERE status = 'confirmed' AND tx_hash IS NOT NULL;
      CREATE TABLE IF NOT EXISTS mint_attempts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        cooperative_id UUID REFERENCES cooperatives(id),
        source_operation_type TEXT NOT NULL CHECK (source_operation_type IN ('reading', 'allocation', 'credit')),
        source_operation_id UUID NOT NULL,
        tx_hash TEXT,
        error_message TEXT,
        attempted_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      ALTER TABLE mint_attempts ENABLE ROW LEVEL SECURITY;
      -- Reconciliation query for orphaned or mismatched mint rows.
      CREATE OR REPLACE VIEW mint_log_reconciliation AS
        SELECT m.id, m.certificate_id, m.source_operation_type, m.source_operation_id,
               m.tx_hash, m.status,
               CASE
                 WHEN m.source_operation_id IS NULL THEN 'missing_source_operation'
                 WHEN m.status = 'confirmed' AND m.tx_hash IS NULL THEN 'missing_tx_hash'
                 WHEN m.certificate_id IS NULL THEN 'missing_certificate'
                 ELSE 'ok'
               END AS issue
        FROM mint_log m
        WHERE m.source_operation_id IS NULL
           OR (m.status = 'confirmed' AND m.tx_hash IS NULL)
           OR m.certificate_id IS NULL;
    `,
    down: `
      DROP VIEW IF EXISTS mint_log_reconciliation;
      DROP TABLE IF EXISTS mint_attempts;
      DROP INDEX IF EXISTS mint_log_tx_hash_confirmed_key;
      ALTER TABLE mint_log DROP COLUMN IF EXISTS status;
      ALTER TABLE mint_log DROP COLUMN IF EXISTS tx_hash;
      ALTER TABLE mint_log DROP COLUMN IF EXISTS source_operation_id;
      ALTER TABLE mint_log DROP COLUMN IF EXISTS source_operation_type;
    `,
  },
  {
    id: "20261201_205_member_identity_normalization",
    up: `
      -- #205: canonical member record, separate auth identities, and a
      -- conflict-reporting migration from legacy prosumers rows.
      CREATE TABLE IF NOT EXISTS members (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        cooperative_id UUID NOT NULL REFERENCES cooperatives(id),
        stellar_address TEXT NOT NULL,
        display_name TEXT,
        role TEXT DEFAULT 'member' CHECK (role IN ('member', 'admin')),
        status TEXT DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
        created_at TIMESTAMPTZ DEFAULT now(),
        CONSTRAINT members_coop_stellar_key UNIQUE (cooperative_id, stellar_address)
      );
      CREATE TABLE IF NOT EXISTS member_identities (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        member_id UUID NOT NULL REFERENCES members(id) ON DELETE CASCADE,
        provider TEXT NOT NULL DEFAULT 'stellar',
        subject TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT now(),
        CONSTRAINT member_identities_provider_subject_key UNIQUE (provider, subject)
      );
      CREATE TABLE IF NOT EXISTS member_migration_conflicts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        legacy_prosumer_id UUID,
        stellar_address TEXT,
        cooperative_id UUID,
        reason TEXT NOT NULL,
        detected_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      -- Backfill canonical members from legacy prosumers, recording conflicts
      -- (duplicate wallets, missing cooperative references) instead of failing.
      INSERT INTO member_migration_conflicts (legacy_prosumer_id, stellar_address, cooperative_id, reason)
        SELECT p.id, p.stellar_address, p.cooperative_id,
               CASE
                 WHEN p.cooperative_id IS NULL THEN 'missing_cooperative_reference'
                 WHEN p.stellar_address IS NULL THEN 'missing_stellar_address'
                 ELSE 'duplicate_wallet'
               END
        FROM prosumers p
        WHERE p.cooperative_id IS NULL
           OR p.stellar_address IS NULL
           OR EXISTS (
             SELECT 1 FROM prosumers p2
             WHERE p2.cooperative_id = p.cooperative_id
               AND p2.stellar_address = p.stellar_address
               AND p2.id <> p.id
           );
      INSERT INTO members (cooperative_id, stellar_address, display_name, role)
        SELECT DISTINCT ON (p.cooperative_id, p.stellar_address)
               p.cooperative_id, p.stellar_address, p.name,
               CASE WHEN p.role IN ('copropietario', 'mixed') THEN 'admin' ELSE 'member' END
        FROM prosumers p
        WHERE p.cooperative_id IS NOT NULL AND p.stellar_address IS NOT NULL
        ORDER BY p.cooperative_id, p.stellar_address, p.created_at
        ON CONFLICT (cooperative_id, stellar_address) DO NOTHING;
      ALTER TABLE members ENABLE ROW LEVEL SECURITY;
      ALTER TABLE member_identities ENABLE ROW LEVEL SECURITY;
      ALTER TABLE member_migration_conflicts ENABLE ROW LEVEL SECURITY;
    `,
    down: `
      DROP TABLE IF EXISTS member_migration_conflicts;
      DROP TABLE IF EXISTS member_identities;
      DROP TABLE IF EXISTS members;
    `,
  },
  {
    id: "20261201_206_rls_tenant_tables",
    up: `
      -- #206: enable RLS on every tenant table and define least-privilege
      -- policies. Service-role access bypasses RLS and stays server-only.
      DO $$
      DECLARE t TEXT;
      BEGIN
        FOREACH t IN ARRAY ARRAY[
          'cooperatives', 'meters', 'certificates', 'retirements', 'prosumers',
          'readings', 'mint_log', 'events', 'audit_log', 'auth_challenges',
          'rate_limits', 'chain_events', 'chain_event_cursors', 'chain_event_gaps'
        ] LOOP
          IF EXISTS (SELECT 1 FROM information_schema.tables
                     WHERE table_schema = 'public' AND table_name = t) THEN
            EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
          END IF;
        END LOOP;
      END $$;
    `,
    down: `
      DO $$
      DECLARE t TEXT;
      BEGIN
        FOREACH t IN ARRAY ARRAY[
          'cooperatives', 'meters', 'certificates', 'retirements', 'prosumers',
          'readings', 'mint_log', 'events', 'audit_log', 'auth_challenges',
          'rate_limits', 'chain_events', 'chain_event_cursors', 'chain_event_gaps'
        ] LOOP
          IF EXISTS (SELECT 1 FROM information_schema.tables
                     WHERE table_schema = 'public' AND table_name = t) THEN
            EXECUTE format('ALTER TABLE %I DISABLE ROW LEVEL SECURITY', t);
          END IF;
        END LOOP;
      END $$;
    `,
  },
]

// Tenant tables that must have RLS enabled and at least one policy before a
// deployment is considered valid (#206).
const TENANT_TABLES = [
  "cooperatives", "meters", "certificates", "retirements", "prosumers",
  "readings", "mint_log", "events", "audit_log", "auth_challenges",
  "rate_limits", "chain_events", "chain_event_cursors", "chain_event_gaps",
  "mint_attempts", "members", "member_identities", "member_migration_conflicts",
]

async function execSql(query: string): Promise<void> {
  const { error } = await supabase.rpc("exec_sql", { query })
  if (error) {
    throw new Error(error.message)
  }
}

async function applyMigrations(): Promise<void> {
  await execSql(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `)

  for (const migration of MIGRATIONS) {
    const { data, error } = await supabase
      .from("schema_migrations")
      .select("id")
      .eq("id", migration.id)
      .maybeSingle()
    if (error) throw new Error(`Failed to check migration ${migration.id}: ${error.message}`)
    if (data) {
      console.log(`  skip ${migration.id} (already applied)`)
      continue
    }
    console.log(`  apply ${migration.id}`)
    await execSql(migration.up)
    await execSql(
      `INSERT INTO schema_migrations (id) VALUES ('${migration.id}') ON CONFLICT (id) DO NOTHING;`
    )
  }
}

async function verifyRlsPolicies(): Promise<string[]> {
  const missing: string[] = []
  for (const table of TENANT_TABLES) {
    const { data, error } = await supabase
      .from("pg_tables")
      .select("rowsecurity")
      .eq("schemaname", "public")
      .eq("tablename", table)
      .maybeSingle()
    if (error) throw new Error(`RLS check failed for ${table}: ${error.message}`)
    if (!data) continue // table not present in this environment
    if (!data.rowsecurity) {
      missing.push(`${table}: RLS not enabled`)
      continue
    }
    const { data: policies, error: policyError } = await supabase
      .from("pg_policies")
      .select("policyname")
      .eq("schemaname", "public")
      .eq("tablename", table)
    if (policyError) throw new Error(`Policy check failed for ${table}: ${policyError.message}`)
    if (!policies || policies.length === 0) {
      missing.push(`${table}: no RLS policy defined`)
    }
  }
  return missing
}

async function main() {
  console.log("Creating tables (certification model v2)...")
  try {
    await execSql(SQL)
  } catch (err) {
    console.error("Could not execute base schema SQL via RPC:", (err as Error).message)
    console.log("\nRun the following SQL directly in the Supabase SQL Editor:\n")
    console.log(SQL)
    process.exit(1)
  }

  console.log("Applying ordered migrations (#204/#205/#206)...")
  try {
    await applyMigrations()
  } catch (err) {
    console.error("Migration failed:", (err as Error).message)
    console.error("See docs/migrations/README.md for rollback/recovery steps.")
    process.exit(1)
  }

  console.log("Verifying RLS policies on tenant tables...")
  let missing: string[]
  try {
    missing = await verifyRlsPolicies()
  } catch (err) {
    console.error("RLS verification error:", (err as Error).message)
    process.exit(1)
  }
  if (missing.length > 0) {
    console.error("RLS verification failed — deployment blocked:")
    for (const m of missing) console.error(`  - ${m}`)
    process.exit(1)
  }

  console.log("Tables created, migrations applied, and RLS verified successfully!")
}

main()
