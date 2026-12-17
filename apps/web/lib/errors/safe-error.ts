import { NextResponse } from "next/server"
import { logSafe, redact, toSafeError, type SafeErrorCode } from "./redaction"

interface PostgrestError {
  code?: string
  message?: string
  details?: string
}

function generateCorrelationId(): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto
  if (cryptoObj?.randomUUID) return cryptoObj.randomUUID()
  return `cid_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

/** Map known Postgres error codes to safe client messages */
export function safeDbError(error: PostgrestError): NextResponse {
  const code = error.code
  const correlationId = generateCorrelationId()

  if (code === "23505") {
    logSafe({
      level: "warn",
      message: "database_constraint_violation",
      correlationId,
      code: "DATABASE_ERROR",
      context: { dbCode: code },
    })
    return toSafeErrorResponse("DATABASE_ERROR", correlationId, 409)
  }

  if (code === "23503") {
    logSafe({
      level: "warn",
      message: "database_foreign_key_violation",
      correlationId,
      code: "DATABASE_ERROR",
      context: { dbCode: code },
    })
    return toSafeErrorResponse("DATABASE_ERROR", correlationId, 400)
  }

  // Log full error server-side with redaction
  logSafe({
    level: "error",
    message: "database_error",
    correlationId,
    code: "DATABASE_ERROR",
    context: redact(error),
  })

  return toSafeErrorResponse("DATABASE_ERROR", correlationId, 500)
}

/** Safe wrapper for unexpected errors in route handlers */
export function safeCatchError(error: unknown): NextResponse {
  const correlationId = generateCorrelationId()

  if (error instanceof SyntaxError) {
    logSafe({
      level: "warn",
      message: "json_parse_error",
      correlationId,
      code: "VALIDATION_FAILED",
    })
    return toSafeErrorResponse("VALIDATION_FAILED", correlationId, 400)
  }

  // Log redacted error details
  logSafe({
    level: "error",
    message: "unhandled_error",
    correlationId,
    code: "INTERNAL_ERROR",
    context: redact(error),
  })

  return toSafeErrorResponse("INTERNAL_ERROR", correlationId, 500)
}

function toSafeErrorResponse(
  code: SafeErrorCode,
  correlationId: string,
  status: number
): NextResponse {
  const response = toSafeError(code, correlationId)
  return NextResponse.json(response, { status })
}
