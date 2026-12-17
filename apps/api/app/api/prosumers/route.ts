import { NextRequest, NextResponse } from "next/server"
import { supabase } from "@/lib/supabase"
import { requireAuth, requireAdmin, isSession } from "@/lib/auth/middleware"
import { validateBody } from "@/lib/validation/validate"
import { createMemberSchema } from "@/lib/validation/schemas"
import { safeDbError, safeCatchError } from "@/lib/errors/safe-error"

// Backward-compatible reads for the legacy /api/prosumers surface are served
// from the canonical member + cooperative_memberships model (#205) until the
// documented sunset date below. After sunset this route should be removed.
const DEPRECATION_HEADERS = {
  Deprecation: "true",
  Sunset: "Wed, 31 Dec 2026 23:59:59 GMT",
  Link: '</api/members>; rel="successor-version"',
  Warning: '299 - "The /api/prosumers endpoint is deprecated. Use /api/members instead."',
}

type LegacyProsumerRow = {
  id: string
  stellar_address: string
  cooperative_id: string
  name: string | null
  panel_capacity_kw: number | null
  role: string
  created_at: string
}

type MembershipRow = {
  id: string
  member_id: string
  cooperative_id: string
  role: string | null
  panel_capacity_kw: number | null
  created_at: string
  members: {
    id: string
    stellar_address: string
    name: string | null
    created_at: string
  } | null
}

// GET: authenticated, scoped to caller's cooperatives (deprecated: use /api/members)
// Reads are served from the canonical member/membership model and projected
// into the legacy prosumer shape. Rows that cannot be represented without
// ambiguity (e.g. a member with multiple memberships in the requested scope)
// are reported explicitly in `conflicts` rather than silently duplicated.
export async function GET(req: NextRequest) {
  const session = await requireAuth()
  if (!isSession(session)) return session

  const { searchParams } = new URL(req.url)
  const cooperativeId = searchParams.get("cooperative_id")

  let scopeIds: string[]
  if (cooperativeId) {
    if (!session.cooperative_ids.includes(cooperativeId)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403, headers: DEPRECATION_HEADERS })
    }
    scopeIds = [cooperativeId]
  } else {
    scopeIds = session.cooperative_ids
  }

  if (scopeIds.length === 0) {
    return NextResponse.json([], { headers: DEPRECATION_HEADERS })
  }

  const { data, error } = await supabase
    .from("cooperative_memberships")
    .select(
      "id, member_id, cooperative_id, role, panel_capacity_kw, created_at, members(id, stellar_address, name, created_at)"
    )
    .in("cooperative_id", scopeIds)
    .order("created_at", { ascending: false })

  if (error) return safeDbError(error)

  const memberships = (data ?? []) as unknown as MembershipRow[]

  // Detect members with more than one membership inside the requested scope;
  // the legacy prosumer shape can only express one cooperative per member.
  const membershipsByMember = new Map<string, MembershipRow[]>()
  for (const m of memberships) {
    const list = membershipsByMember.get(m.member_id) ?? []
    list.push(m)
    membershipsByMember.set(m.member_id, list)
  }

  const conflicts: Array<{
    member_id: string
    stellar_address: string | null
    reason: string
    cooperative_ids: string[]
  }> = []

  const rows: LegacyProsumerRow[] = []
  for (const [memberId, list] of membershipsByMember) {
    if (list.length > 1) {
      conflicts.push({
        member_id: memberId,
        stellar_address: list[0]?.members?.stellar_address ?? null,
        reason: "multiple_memberships",
        cooperative_ids: list.map((m) => m.cooperative_id),
      })
      continue
    }
    const m = list[0]
    if (!m.members) {
      conflicts.push({
        member_id: memberId,
        stellar_address: null,
        reason: "missing_member_record",
        cooperative_ids: [m.cooperative_id],
      })
      continue
    }
    rows.push({
      id: m.member_id,
      stellar_address: m.members.stellar_address,
      cooperative_id: m.cooperative_id,
      name: m.members.name,
      panel_capacity_kw: m.panel_capacity_kw,
      role: m.role ?? "member",
      created_at: m.created_at,
    })
  }

  rows.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))

  if (conflicts.length > 0) {
    return NextResponse.json(rows, {
      headers: {
        ...DEPRECATION_HEADERS,
        "X-Legacy-Conflicts": String(conflicts.length),
      },
    })
  }

  return NextResponse.json(rows, { headers: DEPRECATION_HEADERS })
}

// POST: admin — adds member to cooperative (deprecated: use /api/members)
export async function POST(req: NextRequest) {
  try {
    const body = await req.json()
    const v = validateBody(createMemberSchema, body)
    if (!v.success) return v.response

    const session = await requireAdmin(v.data.cooperative_id)
    if (!isSession(session)) return session

    // Write through the canonical member + membership model so legacy and
    // canonical surfaces stay consistent during the sunset period.
    const { data: member, error: memberError } = await supabase
      .from("members")
      .upsert(
        {
          stellar_address: v.data.stellar_address,
          name: v.data.name ?? null,
        },
        { onConflict: "stellar_address" }
      )
      .select("id, stellar_address, name, created_at")
      .single()

    if (memberError) return safeDbError(memberError)

    const { data: membership, error: membershipError } = await supabase
      .from("cooperative_memberships")
      .upsert(
        {
          member_id: member.id,
          cooperative_id: v.data.cooperative_id,
          role: v.data.role,
          panel_capacity_kw: v.data.panel_capacity_kw ?? null,
        },
        { onConflict: "member_id,cooperative_id" }
      )
      .select("id, member_id, cooperative_id, role, panel_capacity_kw, created_at")
      .single()

    if (membershipError) return safeDbError(membershipError)

    const legacyShape: LegacyProsumerRow = {
      id: member.id,
      stellar_address: member.stellar_address,
      cooperative_id: membership.cooperative_id,
      name: member.name,
      panel_capacity_kw: membership.panel_capacity_kw,
      role: membership.role ?? "member",
      created_at: membership.created_at,
    }

    return NextResponse.json(legacyShape, { status: 201, headers: DEPRECATION_HEADERS })
  } catch (err) {
    return safeCatchError(err)
  }
}
