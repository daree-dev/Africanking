import { NextResponse } from "next/server"
import type { ZodSchema, ZodError } from "zod"

export type ValidationIssue = {
  field: string
  code: string
  reason: string
  message: string
}

type ValidationResult<T> =
  | { success: true; data: T }
  | { success: false; response: NextResponse }

function toFieldPath(path: ReadonlyArray<PropertyKey>): string {
  if (!path || path.length === 0) return ""
  return path
    .map((segment) => (typeof segment === "symbol" ? segment.toString() : String(segment)))
    .join(".")
}

export function validateBody<T>(schema: ZodSchema<T>, body: unknown): ValidationResult<T> {
  const result = schema.safeParse(body)

  if (!result.success) {
    const issues = (result.error as ZodError).issues
    const errors = issues.map((i) => i.message)
    const details: ValidationIssue[] = issues.map((i) => {
      const field = toFieldPath(i.path)
      const code = i.code
      return {
        field,
        code,
        reason: i.message,
        message: field ? `${field}: ${i.message}` : i.message,
      }
    })

    return {
      success: false,
      response: NextResponse.json(
        { error: "Validation failed", details, errors },
        { status: 400 }
      ),
    }
  }

  return { success: true, data: result.data }
}