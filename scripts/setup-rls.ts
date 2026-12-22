import { config } from "dotenv"
import { createClient } from "@supabase/supabase-js"

config({ path: "apps/web/.env.local" })

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY

if (!supabaseUrl || !supabaseServiceKey) {
  console.error("Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY")
  process.exit(1)
}

// Service-role client is server-only. This script must never be bundled into
// browser code; it is executed via `tsx`/`node` in CI and deployment pipelines.
const supabase = createClient(supabaseUrl, supabaseServiceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
})

// ============================================
// Tenant table inventory
// Each entry declares the least-privilege policies expected for that table.
// `expectedPolicies` is the auditable invariant: deployment fails if any
// listed policy is missing after the migration runs.
// ============================================
type PolicySpec = {
  name: string
  command: "SELECT" | "INSERT" | "UPDATE" | "DELETE" | "ALL"
  using?: string
  check?: string
}

type TableSpec = {
  table: string
  policies: PolicySpec[]
}

// Access-path helpers. Tenant boundaries are enforced in the database: a
// member may only read rows belonging to a cooperative they are a member of,
// and cooperative admins may additionally write within their cooperative.
// `auth.uid()` is NULL for the anon role, so every predicate below evaluates
// to false for anonymous callers (fail-closed).
const IS_MEMBER_OF_COOP = `EXISTS (
  SELECT 1 FROM cooperative_members cm
  WHERE cm.cooperative_id = cooperative_id
    AND cm.user_id = auth.uid()
)`

const IS_ADMIN_OF_COOP = `EXISTS (
  SELECT 1 FROM cooperative_members cm
  WHERE cm.cooperative_id = cooperative_id
    AND cm.user_id = auth.uid()
    AND cm.role = 'admin'
)`

const TENANT_TABLES: TableSpec[] = [
  {
    table: "cooperatives",
    policies: [
      { name: "cooperatives_select_member", command: "SELECT", using: IS_MEMBER_OF_COOP },
      { name: "cooperatives_update_admin", command: "UPDATE", using: IS_ADMIN_OF_COOP, check: IS_ADMIN_OF_COOP },
      { name: "cooperatives_deny_anon", command: "INSERT", check: "false" },
    ],
  },
  {
    table: "cooperative_members",
    policies: [
      { name: "cooperative_members_select_member", command: "SELECT", using: IS_MEMBER_OF_COOP },
      { name: "cooperative_members_write_admin", command: "ALL", using: IS_ADMIN_OF_COOP, check: IS_ADMIN_OF_COOP },
    ],
  },
  {
    table: "prosumers",
    policies: [
      { name: "prosumers_select_member", command: "SELECT", using: IS_MEMBER_OF_COOP },
      { name: "prosumers_write_admin", command: "ALL", using: IS_ADMIN_OF_COOP, check: IS_ADMIN_OF_COOP },
    ],
  },
  {
    table: "meters",
    policies: [
      { name: "meters_select_member", command: "SELECT", using: IS_MEMBER_OF_COOP },
      { name: "meters_write_admin", command: "ALL", using: IS_ADMIN_OF_COOP, check: IS_ADMIN_OF_COOP },
    ],
  },
  {
    table: "readings",
    policies: [
      { name: "readings_select_member", command: "SELECT", using: IS_MEMBER_OF_COOP },
      { name: "readings_write_admin", command: "ALL", using: IS_ADMIN_OF_COOP, check: IS_ADMIN_OF_COOP },
    ],
  },
  {
    table: "certificates",
    policies: [
      { name: "certificates_select_member", command: "SELECT", using: IS_MEMBER_OF_COOP },
      { name: "certificates_deny_write", command: "INSERT", check: "false" },
    ],
  },
  {
    table: "retirements",
    policies: [
      { name: "retirements_select_member", command: "SELECT", using: IS_MEMBER_OF_COOP },
      { name: "retirements_deny_write", command: "INSERT", check: "false" },
    ],
  },
  {
    table: "mint_log",
    policies: [{ name: "mint_log_deny_anon", command: "ALL", using: "false" }],
  },
  {
    table: "auth_challenges",
    policies: [{ name: "auth_challenges_deny_anon", command: "ALL", using: "false" }],
  },
  {
    table: "rate_limits",
    policies: [{ name: "rate_limits_deny_anon", command: "ALL", using: "false" }],
  },
  {
    table: "audit_log",
    policies: [{ name: "audit_log_deny_anon", command: "ALL", using: "false" }],
  },
]

function buildPolicySql(spec: PolicySpec, table: string): string {
  const parts = [`CREATE POLICY ${spec.name} ON ${table} FOR ${spec.command}`]
  if (spec.using !== undefined) parts.push(`USING (${spec.using})`)
  if (spec.check !== undefined) parts.push(`WITH CHECK (${spec.check})`)
  return parts.join(" ") + ";"
}

const SQL = `
-- ============================================
-- BeEnergy RLS Policies (defense in depth)
-- Service role key bypasses all RLS — this is expected for API routes and
-- must only ever be used from server-only code (never browser bundles).
-- ============================================

-- Enable RLS on all tenant tables
${TENANT_TABLES.map((t) => `ALTER TABLE ${t.table} ENABLE ROW LEVEL SECURITY;`).join("\n")}

-- Least-privilege policies per access path
${TENANT_TABLES.map((t) =>
  t.policies
    .map(
      (p) =>
        `DROP POLICY IF EXISTS ${p.name} ON ${t.table};\n${buildPolicySql(p, t.table)}`,
    )
    .join("\n"),
).join("\n\n")}
`

// Verification query 1: returns every (table, policy) pair that is expected but
// missing from pg_policies. Deployment fails if any rows are returned.
const VERIFY_SQL = `
WITH expected(table_name, policy_name) AS (
  VALUES ${TENANT_TABLES.flatMap((t) =>
    t.policies.map((p) => `('${t.table}', '${p.name}')`),
  ).join(",\n         ")}
)
SELECT e.table_name, e.policy_name
FROM expected e
LEFT JOIN pg_policies p
  ON p.schemaname = 'public'
 AND p.tablename = e.table_name
 AND p.policyname = e.policy_name
WHERE p.policyname IS NULL;
`

// Verification query 2: returns every tenant table that does not have RLS
// enabled. Deployment fails if any rows are returned.
const VERIFY_RLS_ENABLED_SQL = `
WITH expected(table_name) AS (
  VALUES ${TENANT_TABLES.map((t) => `('${t.table}')`).join(",\n         ")}
)
SELECT e.table_name
FROM expected e
LEFT JOIN pg_class c
  ON c.relname = e.table_name
 AND c.relnamespace = 'public'::regnamespace
WHERE c.oid IS NULL
   OR c.relrowsecurity IS NOT TRUE;
`

// Verification query 3: returns every public table that is not covered by the
// inventory above. This catches newly added tenant tables that would otherwise
// silently ship without RLS.
const VERIFY_UNINVENTORIED_SQL = `
SELECT c.relname AS table_name
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind = 'r'
  AND c.relname NOT IN (${TENANT_TABLES.map((t) => `'${t.table}'`).join(", ")})
ORDER BY c.relname;
`

async function runVerify(query: string): Promise<Array<Record<string, unknown>>> {
  const { data, error } = await supabase.rpc("exec_sql", { query })
  if (error) {
    console.error("Could not verify RLS policies:", error.message)
    process.exit(1)
  }
  return Array.isArray(data) ? (data as Array<Record<string, unknown>>) : []
}

async function main() {
  console.log("Setting up Row Level Security policies...")
  const { error } = await supabase.rpc("exec_sql", { query: SQL })

  if (error) {
    console.error("Could not execute SQL via RPC:", error.message)
    console.log("\nRun the following SQL directly in the Supabase SQL Editor:\n")
    console.log(SQL)
    process.exit(1)
  }

  console.log("RLS policies created successfully!")

  // Deployment invariant 1: every tenant table must have its expected policies.
  const missingPolicies = await runVerify(VERIFY_SQL)
  if (missingPolicies.length > 0) {
    console.error("RLS verification failed — missing policies:")
    for (const row of missingPolicies as Array<{ table_name: string; policy_name: string }>) {
      console.error(`  - ${row.table_name}.${row.policy_name}`)
    }
    process.exit(1)
  }

  // Deployment invariant 2: every tenant table must have RLS enabled.
  const rlsDisabled = await runVerify(VERIFY_RLS_ENABLED_SQL)
  if (rlsDisabled.length > 0) {
    console.error("RLS verification failed — RLS not enabled on:")
    for (const row of rlsDisabled as Array<{ table_name: string }>) {
      console.error(`  - ${row.table_name}`)
    }
    process.exit(1)
  }

  // Deployment invariant 3: no public table may exist outside the inventory.
  const uninventoried = await runVerify(VERIFY_UNINVENTORIED_SQL)
  if (uninventoried.length > 0) {
    console.error(
      "RLS verification failed — public tables missing from TENANT_TABLES inventory:",
    )
    for (const row of uninventoried as Array<{ table_name: string }>) {
      console.error(`  - ${row.table_name}`)
    }
    console.error(
      "Add each table to TENANT_TABLES with least-privilege policies before deploying.",
    )
    process.exit(1)
  }

  console.log(
    "RLS verification passed: all tenant tables have RLS enabled and expected policies.",
  )
}

main()
