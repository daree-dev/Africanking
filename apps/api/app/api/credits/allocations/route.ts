import { NextRequest, NextResponse } from "next/server"
import { supabase } from "@/lib/supabase"
import { requireAuth, isSession } from "@/lib/auth/middleware"
import { safeCatchError } from "@/lib/errors/safe-error"
import { fetchAllocations } from "@/lib/credits/allocations-repo"

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// GET: members of the credit's cooperative — per-member allocation rows.
// Supports the #204 reconciliation view by allowing callers to scope the
// listing to a single allocation reference (allocation_id) in addition to
// the certificate. Tenant boundaries are enforced on both the certificate
// and the allocation row so cross-tenant references are rejected.
export async function GET(req: NextRequest) {
  try {
    const session = await requireAuth()
    if (!isSession(session)) return session

    const params = new URL(req.url).searchParams
    const certificateId = params.get("certificate_id")
    const allocationId = params.get("allocation_id")

    if (!certificateId && !allocationId) {
      return NextResponse.json(
        { error: "certificate_id or allocation_id required" },
        { status: 400 }
      )
    }

    if (certificateId && !UUID_RE.test(certificateId)) {
      return NextResponse.json({ error: "Invalid certificate_id" }, { status: 400 })
    }
    if (allocationId && !UUID_RE.test(allocationId)) {
      return NextResponse.json({ error: "Invalid allocation_id" }, { status: 400 })
    }

    // Resolve the allocation reference first when provided so we can derive
    // and validate the owning certificate/cooperative boundary.
    let resolvedCertificateId = certificateId
    if (allocationId) {
      const { data: allocation, error: allocationError } = await supabase
        .from("credit_allocations")
        .select("id, certificate_id")
        .eq("id", allocationId)
        .single()

      if (allocationError && allocationError.code !== "PGRST116") {
        return safeCatchError(allocationError)
      }
      if (!allocation) {
        return NextResponse.json({ error: "Allocation not found" }, { status: 404 })
      }
      if (certificateId && allocation.certificate_id !== certificateId) {
        return NextResponse.json(
          { error: "Allocation does not belong to certificate" },
          { status: 400 }
        )
      }
      resolvedCertificateId = allocation.certificate_id
    }

    if (!resolvedCertificateId) {
      return NextResponse.json({ error: "certificate_id required" }, { status: 400 })
    }

    const { data: credit, error: creditError } = await supabase
      .from("certificates")
      .select("id, cooperative_id")
      .eq("id", resolvedCertificateId)
      .single()

    if (creditError && creditError.code !== "PGRST116") {
      return safeCatchError(creditError)
    }
    if (!credit) return NextResponse.json({ error: "Credit not found" }, { status: 404 })

    if (!session.cooperative_ids.includes(credit.cooperative_id)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 })
    }

    const allocations = await fetchAllocations({ certificateIds: [resolvedCertificateId] })

    if (allocationId) {
      const filtered = allocations.filter((a: { id?: string }) => a.id === allocationId)
      if (filtered.length === 0) {
        return NextResponse.json({ error: "Allocation not found" }, { status: 404 })
      }
      return NextResponse.json(filtered)
    }

    return NextResponse.json(allocations)
  } catch (err) {
    return safeCatchError(err)
  }
}