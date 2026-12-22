import { NextRequest, NextResponse } from "next/server"
import { supabase } from "@/lib/supabase"
import { requireAuth, isSession } from "@/lib/auth/middleware"
import { validateBody } from "@/lib/validation/validate"
import { createProsumerSchema } from "@/lib/validation/schemas"
import { safeDbError, safeCatchError } from "@/lib/errors/safe-error"

// #205: Legacy prosumer rows remain readable until the documented sunset date.
// Canonical reads come from `members` joined with `cooperative_memberships`.
// Authentication identity (auth user id) is stored on `members.auth_user_id`
// and is never conflated with cooperative membership.
const LEGACY_PROSUMER_SUNSET_DATE = new Date("2026-12-31T00:00:00.000Z")

function isLegacyReadEnabled(): boolean {
  return Date.now() < LEGACY_PROSUMER_SUNSET_DATE.getTime()
}

type CanonicalMemberRow = {
  id: string
  auth_user_id: string | null
  stellar_address: string
  name: string | null
  panel_capacity_kw: number | null
  created_at: string
  cooperative_memberships?: Array<{
    cooperative_id: string
    role: string
    status: string
  }>
}

function toLegacyShape(row: CanonicalMemberRow) {
  const memberships = row.cooperative_memberships ?? []
  const active = memberships.filter((m) => m.status === "active")
  const primary = active[0] ?? memberships[0] ?? null
  return {
    id: row.id,
    stellar_address: row.stellar_address,
    name: row.name,
    panel_capacity_kw: row.panel_capacity_kw,
    cooperative_id: primary?.cooperative_id ?? null,
    role: primary?.role ?? null,
    created_at: row.created_at,
    memberships: memberships.map((m) => ({
      cooperative_id: m.cooperative_id,
      role: m.role,
      status: m.status,
    })),
    source: "canonical" as const,
  }
}

// GET: authenticated, scoped to caller's cooperatives
export async function GET(req: NextRequest) {
  const session = await requireAuth()
  if (!isSession(session)) return session

  const { searchParams } = new URL(req.url)
  const cooperativeId = searchParams.get("cooperative_id")
  const includeLegacy = searchParams.get("include_legacy") !== "false"

  if (cooperativeId && !session.cooperative_ids.includes(cooperativeId)) {
    return NextResponse.json({ error: "Access denied" }, { status: 403 })
  }

  const scopeIds = cooperativeId ? [cooperativeId] : session.cooperative_ids
  if (scopeIds.length === 0) {
    return NextResponse.json([])
  }

  // Canonical read: members joined with cooperative_memberships, scoped to
  // the caller's cooperatives (tenant boundary enforced by RLS as well).
  let memberQuery = supabase
    .from("members")
    .select(
      "id, auth_user_id, stellar_address, name, panel_capacity_kw, created_at, cooperative_memberships!inner(cooperative_id, role, status)"
    )
    .in("cooperative_memberships.cooperative_id", scopeIds)
    .order("created_at", { ascending: false })

  if (cooperativeId) {
    memberQuery = memberQuery.eq("cooperative_memberships.cooperative_id", cooperativeId)
  }

  const { data: members, error: membersError } = await memberQuery
  if (membersError) return safeDbError(membersError)

  const canonical = ((members ?? []) as CanonicalMemberRow[]).map(toLegacyShape)

  // Backward-compatible read path for legacy prosumer rows during the sunset
  // period. Rows that already have a canonical member are excluded to avoid
  // duplicate identity/membership entries.
  if (!includeLegacy || !isLegacyReadEnabled()) {
    return NextResponse.json(canonical)
  }

  const canonicalAddresses = new Set(canonical.map((m) => m.stellar_address))

  let legacyQuery = supabase
    .from("prosumers")
    .select("*")
    .in("cooperative_id", scopeIds)
    .order("created_at", { ascending: false })

  if (cooperativeId) {
    legacyQuery = legacyQuery.eq("cooperative_id", cooperativeId)
  }

  const { data: legacyRows, error: legacyError } = await legacyQuery
  if (legacyError) return safeDbError(legacyError)

  const legacy = (legacyRows ?? [])
    .filter((row) => !canonicalAddresses.has(row.stellar_address))
    .map((row) => ({
      ...row,
      memberships: row.cooperative_id
        ? [
            {
              cooperative_id: row.cooperative_id,
              role: row.role,
              status: "active",
            },
          ]
        : [],
      source: "legacy" as const,
    }))

  return NextResponse.json([...canonical, ...legacy])
}

// POST: creates a canonical member plus a cooperative membership.
// Authentication identity (auth_user_id) is kept separate from membership.
export async function POST(req: NextRequest) {
  try {
    const session = await requireAuth()
    if (!isSession(session)) return session

    const body = await req.json()
    const v = validateBody(createProsumerSchema, body)
    if (!v.success) return v.response

    const cooperativeId = v.data.cooperative_id ?? null
    if (cooperativeId && !session.cooperative_ids.includes(cooperativeId)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 })
    }

    const { data: member, error: memberError } = await supabase
      .from("members")
      .upsert(
        {
          auth_user_id: session.user_id ?? null,
          stellar_address: v.data.stellar_address,
          name: v.data.name ?? null,
          panel_capacity_kw: v.data.panel_capacity_kw ?? null,
        },
        { onConflict: "stellar_address" }
      )
      .select()
      .single()

    if (memberError) return safeDbError(memberError)

    if (cooperativeId) {
      const { error: membershipError } = await supabase
        .from("cooperative_memberships")
        .upsert(
          {
            member_id: member.id,
            cooperative_id: cooperativeId,
            role: v.data.role,
            status: "active",
          },
          { onConflict: "member_id,cooperative_id" }
        )

      if (membershipError) return safeDbError(membershipError)
    }

    return NextResponse.json(
      {
        ...member,
        cooperative_id: cooperativeId,
        role: v.data.role,
        memberships: cooperativeId
          ? [{ cooperative_id: cooperativeId, role: v.data.role, status: "active" }]
          : [],
        source: "canonical",
      },
      { status: 201 }
    )
  } catch (err) {
    return safeCatchError(err)
  }
}
