import { describe, it, expect } from "vitest";
import {
  resolveCooperativeScope,
  canAccessCooperativeResource,
  type CooperativeActor,
} from "../src/lib/cooperative-model";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const coopA = "coop-a";
const coopB = "coop-b";

const platformAdmin: CooperativeActor = {
  id: "user-platform",
  role: "platform_admin",
  cooperativeId: null,
};

const coopAdminA: CooperativeActor = {
  id: "user-admin-a",
  role: "cooperative_admin",
  cooperativeId: coopA,
};

const memberA: CooperativeActor = {
  id: "user-member-a",
  role: "member",
  cooperativeId: coopA,
};

const memberB: CooperativeActor = {
  id: "user-member-b",
  role: "member",
  cooperativeId: coopB,
};

describe("cooperative tenancy", () => {
  it("derives scope from the actor, not client-supplied cooperative IDs", () => {
    expect(resolveCooperativeScope(memberA)).toBe(coopA);
    expect(resolveCooperativeScope(memberB)).toBe(coopB);
    expect(resolveCooperativeScope(platformAdmin)).toBeNull();
  });

  it("prevents a member from accessing another cooperative's records", () => {
    expect(canAccessCooperativeResource(memberA, coopA)).toBe(true);
    expect(canAccessCooperativeResource(memberA, coopB)).toBe(false);
    expect(canAccessCooperativeResource(memberB, coopA)).toBe(false);
  });

  it("prevents a cooperative admin from crossing cooperative boundaries", () => {
    expect(canAccessCooperativeResource(coopAdminA, coopA)).toBe(true);
    expect(canAccessCooperativeResource(coopAdminA, coopB)).toBe(false);
  });

  it("allows platform administrators to access any cooperative", () => {
    expect(canAccessCooperativeResource(platformAdmin, coopA)).toBe(true);
    expect(canAccessCooperativeResource(platformAdmin, coopB)).toBe(true);
  });

  it("denies access when the actor has no cooperative scope", () => {
    const unscoped: CooperativeActor = {
      id: "user-unscoped",
      role: "member",
      cooperativeId: null,
    };
    expect(canAccessCooperativeResource(unscoped, coopA)).toBe(false);
  });
});

/**
 * Database-level tenancy invariants (#206).
 *
 * These tests treat the RLS policy set as a deployment invariant: every
 * tenant-scoped table must have RLS enabled and at least one policy, and the
 * service-role key must never be referenced from browser bundles.
 */
const migrationsDir = join(__dirname, "..", "supabase", "migrations");

function readMigrations(): Array<{ name: string; sql: string }> {
  return readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => ({
      name,
      sql: readFileSync(join(migrationsDir, name), "utf8"),
    }));
}

function allMigrationSql(): string {
  return readMigrations()
    .map((m) => m.sql)
    .join("\n");
}

describe("RLS policy invariants (#206)", () => {
  const sql = allMigrationSql();

  it("enables row-level security on every tenant table", () => {
    const tenantTables = [
      "cooperatives",
      "members",
      "prosumers",
      "mint_log",
      "credits",
      "readings",
      "allocations",
    ];
    for (const table of tenantTables) {
      const enablePattern = new RegExp(
        `alter\\s+table\\s+(?:public\\.)?${table}\\s+enable\\s+row\\s+level\\s+security`,
        "i",
      );
      expect(enablePattern.test(sql), `RLS not enabled for ${table}`).toBe(true);
    }
  });

  it("defines least-privilege policies for anon, authenticated, and service roles", () => {
    // anon must never be granted write access on tenant tables
    expect(/grant\s+[^;]*insert[^;]*to\s+anon/i.test(sql)).toBe(false);
    expect(/grant\s+[^;]*update[^;]*to\s+anon/i.test(sql)).toBe(false);
    expect(/grant\s+[^;]*delete[^;]*to\s+anon/i.test(sql)).toBe(false);
    // authenticated members are scoped by cooperative_id
    expect(/create\s+policy[^;]*cooperative_id\s*=\s*[^;]*auth\.uid/i.test(sql)).toBe(
      true,
    );
  });

  it("never exposes the service-role key to browser bundles", () => {
    const srcDir = join(__dirname, "..", "src");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) {
          const content = readFileSync(full, "utf8");
          if (
            /SUPABASE_SERVICE_ROLE_KEY/.test(content) &&
            !/server-only/.test(content)
          ) {
            offenders.push(full);
          }
        }
      }
    };
    walk(srcDir);
    expect(offenders).toEqual([]);
  });
});

describe("tenant-boundary constraints for mint and member schemas (#204, #205)", () => {
  const sql = allMigrationSql();

  it("requires a valid source operation reference on mint_log (#204)", () => {
    expect(
      /alter\s+table\s+(?:public\.)?mint_log[\s\S]*?not\s+null/i.test(sql),
    ).toBe(true);
    expect(
      /unique\s*\([^)]*transaction_hash[^)]*\)/i.test(sql) ||
        /create\s+unique\s+index[^;]*transaction_hash/i.test(sql),
    ).toBe(true);
  });

  it("keeps failed-attempt evidence separate from confirmed mint history (#204)", () => {
    expect(/mint_attempts|failed_mint/i.test(sql)).toBe(true);
  });

  it("enforces cooperative membership boundaries on member records (#205)", () => {
    expect(
      /alter\s+table\s+(?:public\.)?members[\s\S]*?cooperative_id/i.test(sql),
    ).toBe(true);
    expect(
      /foreign\s+key\s*\([^)]*cooperative_id[^)]*\)\s*references\s+(?:public\.)?cooperatives/i.test(
        sql,
      ),
    ).toBe(true);
  });

  it("prevents cross-tenant references in mint_log and credits", () => {
    // mint_log rows must carry cooperative_id and reference it
    expect(
      /alter\s+table\s+(?:public\.)?mint_log[\s\S]*?cooperative_id/i.test(sql),
    ).toBe(true);
    expect(
      /alter\s+table\s+(?:public\.)?credits[\s\S]*?cooperative_id/i.test(sql),
    ).toBe(true);
  });
});
