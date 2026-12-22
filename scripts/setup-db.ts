import { config } from "dotenv"
import { createClient } from "@supabase/supabase-js"
import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

// Load env from apps/web/.env.local (run from repo root)
config({ path: "apps/web/.env.local" })

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY

if (!supabaseUrl || !supabaseServiceKey) {
  console.error("Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY")
  process.exit(1)
}

const supabase = createClient(supabaseUrl, supabaseServiceKey)

const MIGRATIONS_DIR = process.env.MIGRATIONS_DIR ?? "supabase/migrations"
const DRY_RUN = process.argv.includes("--dry-run")
const PREFLIGHT_ONLY = process.argv.includes("--preflight")

interface Migration {
  version: string
  name: string
  path: string
  sql: string
  checksum: string
}

interface AppliedMigration {
  version: string
  name: string
  checksum: string
}

function loadMigrations(): Migration[] {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort()

  return files.map((file) => {
    const match = file.match(/^(\d+)[_-](.+)\.sql$/)
    if (!match) {
      throw new Error(`Migration file must be prefixed with an ordered version: ${file}`)
    }
    const [, version, name] = match
    const path = join(MIGRATIONS_DIR, file)
    const sql = readFileSync(path, "utf8")
    const checksum = createHash("sha256").update(sql).digest("hex")
    return { version, name, path, sql, checksum }
  })
}

async function ensureMigrationTable(): Promise<void> {
  const { error } = await supabase.rpc("exec_sql", {
    sql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `,
  })
  if (error) throw new Error(`Failed to ensure schema_migrations: ${error.message}`)
}

async function getAppliedMigrations(): Promise<Map<string, AppliedMigration>> {
  const { data, error } = await supabase
    .from("schema_migrations")
    .select("version, name, checksum")
  if (error) throw new Error(`Failed to read schema_migrations: ${error.message}`)
  return new Map((data ?? []).map((row) => [row.version, row as AppliedMigration]))
}

async function preflight(migrations: Migration[], applied: Map<string, AppliedMigration>): Promise<void> {
  const problems: string[] = []

  for (const migration of migrations) {
    const existing = applied.get(migration.version)
    if (existing && existing.checksum !== migration.checksum) {
      problems.push(
        `Checksum mismatch for applied migration ${migration.version}_${migration.name}: ` +
          `recorded=${existing.checksum} current=${migration.checksum}`
      )
    }
  }

  // Detect legacy ad hoc schema variants that predate versioned migrations.
  const { data: legacyTables, error: legacyError } = await supabase.rpc("exec_sql", {
    sql: `
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_name IN ('prosumers', 'readings', 'mint_log', 'offers');
    `,
  })
  if (legacyError) {
    problems.push(`Legacy schema preflight query failed: ${legacyError.message}`)
  } else if (Array.isArray(legacyTables) && legacyTables.length > 0 && applied.size === 0) {
    const names = legacyTables.map((t: { table_name: string }) => t.table_name).join(", ")
    problems.push(
      `Legacy schema detected (${names}) with no recorded migrations. ` +
        `Run the baseline migration explicitly before applying new migrations.`
    )
  }

  if (problems.length > 0) {
    console.error("Preflight checks failed:")
    for (const problem of problems) console.error(`  - ${problem}`)
    process.exit(1)
  }
}

async function applyMigration(migration: Migration): Promise<void> {
  const { error } = await supabase.rpc("exec_sql", { sql: migration.sql })
  if (error) {
    throw new Error(`Migration ${migration.version}_${migration.name} failed: ${error.message}`)
  }
  const { error: recordError } = await supabase.from("schema_migrations").insert({
    version: migration.version,
    name: migration.name,
    checksum: migration.checksum,
  })
  if (recordError) {
    throw new Error(
      `Migration ${migration.version}_${migration.name} applied but could not be recorded: ${recordError.message}`
    )
  }
}

async function main(): Promise<void> {
  const migrations = loadMigrations()
  await ensureMigrationTable()
  const applied = await getAppliedMigrations()

  await preflight(migrations, applied)
  if (PREFLIGHT_ONLY) {
    console.log("Preflight checks passed.")
    return
  }

  const pending = migrations.filter((m) => !applied.has(m.version))
  if (pending.length === 0) {
    console.log("No pending migrations.")
    return
  }

  for (const migration of pending) {
    if (DRY_RUN) {
      console.log(`[dry-run] would apply ${migration.version}_${migration.name}`)
      continue
    }
    console.log(`Applying ${migration.version}_${migration.name}...`)
    await applyMigration(migration)
  }

  console.log(DRY_RUN ? "Dry run complete." : "All migrations applied.")
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
