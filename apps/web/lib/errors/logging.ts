/**
 * Audit-safe logging utilities for API endpoints.
 *
 * All logging must pass through this module to ensure sensitive data is never
 * exposed in logs or error responses.
 */

import { logSafe, redact, type SafeLogEntry } from "./redaction";

/**
 * Log an API request at the entry point.
 * Includes method, path, and status (when available) but redacts sensitive headers.
 */
export function logRequest(
  method: string,
  path: string,
  correlationId: string,
  headers?: Record<string, string | string[] | undefined>,
): void {
  const safeHeaders: Record<string, unknown> = {};
  if (headers) {
    for (const [key, value] of Object.entries(headers)) {
      // Keep only non-sensitive headers
      if (!['authorization', 'cookie', 'x-api-key'].includes(key.toLowerCase())) {
        safeHeaders[key] = value;
      }
    }
  }

  logSafe({
    level: "info",
    message: "request_started",
    correlationId,
    context: {
      method,
      path,
      headersCount: headers ? Object.keys(headers).length : 0,
    },
  });
}

/**
 * Log a successful API response.
 * Include status code but not response body (which may contain sensitive data).
 */
export function logResponse(
  status: number,
  correlationId: string,
  metadata?: Record<string, unknown>,
): void {
  logSafe({
    level: "info",
    message: "request_completed",
    correlationId,
    context: {
      status,
      ...metadata,
    },
  });
}

/**
 * Log authentication failures with safe context.
 */
export function logAuthFailure(
  reason: string,
  correlationId: string,
  context?: Record<string, unknown>,
): void {
  logSafe({
    level: "warn",
    message: "authentication_failed",
    correlationId,
    code: "AUTH_FAILED",
    context: context ? redact(context) : undefined,
  });
}

/**
 * Log authorization/permission failures.
 */
export function logAuthorizationFailure(
  reason: string,
  correlationId: string,
  context?: Record<string, unknown>,
): void {
  logSafe({
    level: "warn",
    message: "authorization_failed",
    correlationId,
    code: "FORBIDDEN",
    context: context ? redact(context) : undefined,
  });
}

/**
 * Log validation errors with safe context.
 */
export function logValidationError(
  reason: string,
  correlationId: string,
  context?: Record<string, unknown>,
): void {
  logSafe({
    level: "warn",
    message: "validation_failed",
    correlationId,
    code: "VALIDATION_FAILED",
    context: context ? redact(context) : undefined,
  });
}

/**
 * Log ingestion/metering errors with safe context.
 */
export function logIngestionError(
  reason: string,
  correlationId: string,
  context?: Record<string, unknown>,
): void {
  logSafe({
    level: "warn",
    message: "ingestion_failed",
    correlationId,
    code: "INGESTION_FAILED",
    context: context ? redact(context) : undefined,
  });
}

/**
 * Log Stellar/blockchain operation errors with safe context.
 */
export function logStellarError(
  reason: string,
  correlationId: string,
  context?: Record<string, unknown>,
): void {
  logSafe({
    level: "warn",
    message: "stellar_operation_failed",
    correlationId,
    code: "STELLAR_ERROR",
    context: context ? redact(context) : undefined,
  });
}

/**
 * Log rate limit events.
 */
export function logRateLimited(
  correlationId: string,
  clientInfo?: Record<string, unknown>,
): void {
  logSafe({
    level: "warn",
    message: "rate_limit_exceeded",
    correlationId,
    code: "RATE_LIMITED",
    context: clientInfo,
  });
}

/**
 * Log unexpected/internal errors with safe context.
 * The original error is redacted before logging.
 */
export function logInternalError(
  error: unknown,
  correlationId: string,
  context?: Record<string, unknown>,
): void {
  logSafe({
    level: "error",
    message: "internal_error",
    correlationId,
    code: "INTERNAL_ERROR",
    context: {
      error: redact(error),
      ...context,
    },
  });
}

/**
 * Log a debug-level message with redacted context (safe for development).
 */
export function logDebug(
  message: string,
  correlationId: string,
  context?: Record<string, unknown>,
): void {
  logSafe({
    level: "debug",
    message,
    correlationId,
    context: context ? redact(context) : undefined,
  });
}
