import { NextRequest, NextResponse } from "next/server"
import { supabase } from "@/lib/supabase"
import { requireMember, isSession } from "@/lib/auth/middleware"
import { safeCatchError } from "@/lib/errors/safe-error"

const VALID_STATUSES = new Set(["accepted", "quarantined", "rejected"])

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params
    const session = await requireMember(id)
    if (!isSession(session)) return session

    const { searchParams } = new URL(req.url)
    const limit = Math.min(Number(searchParams.get("limit")) || 50, 100)

    // Optional filtering by ingestion status (accepted | quarantined | rejected).
    // Unknown values are ignored to preserve backwards compatibility.
    const statusParam = searchParams.get("status")
    const status = statusParam && VALID_STATUSES.has(statusParam) ? statusParam : null

    let query = supabase
      .from("readings")
      .select(
        "*, prosumers(name, stellar_address), " +
          "ingestion_status, rejection_reason, quarantine_reason, " +
          "timestamp_utc, source_timestamp, source_offset_minutes, " +
          "interval_start_utc, interval_end_utc, interval_seconds, " +
          "source_identity, ingestion_provenance"
      )
      .eq("cooperative_id", id)

    if (status) {
      query = query.eq("ingestion_status", status)
    }

    const { data, error } = await query
      .order("created_at", { ascending: false })
      .limit(limit)

    if (error) {
      return NextResponse.json({ error: "Failed to fetch readings" }, { status: 500 })
    }

    // Preserve existing response shape (array of reading rows) while adding
    // normalized/source timestamp fields and quarantine/rejection reasons so
    // cooperative administrators can see why a reading was not accepted.
    const readings = (data ?? []).map((row: Record<string, unknown>) => ({
      ...row,
      ingestion_status: row.ingestion_status ?? "accepted",
      rejection_reason: row.rejection_reason ?? null,
      quarantine_reason: row.quarantine_reason ?? null,
      timestamp_utc: row.timestamp_utc ?? null,
      source_timestamp: row.source_timestamp ?? null,
      source_offset_minutes: row.source_offset_minutes ?? null,
      interval_start_utc: row.interval_start_utc ?? null,
      interval_end_utc: row.interval_end_utc ?? null,
      interval_seconds: row.interval_seconds ?? null,
      source_identity: row.source_identity ?? null,
      ingestion_provenance: row.ingestion_provenance ?? null,
    }))

    return NextResponse.json(readings)
  } catch (err) {
    return safeCatchError(err)
  }
}