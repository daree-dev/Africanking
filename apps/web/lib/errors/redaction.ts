/**
 * Audit-safe redaction utilities.
 *
 * Central place to define sensitive fields and scrub them from logs and
 * error responses. Logs and error paths must never expose JWTs, wallet
 * signatures, email tokens, service keys, or raw meter payloads that
 * contain sensitive identifiers.
 */

/** Canonical set of field names whose values must never be logged. */
export const SENSITIVE_FIELDS = [
  // Auth / session
  'password',
  'passwordHash',
  'token',
  'accessToken',
  'refreshToken',
  'idToken',
  'jwt',
  'authorization',
  'cookie',
  'set-cookie',
  'sessionId',
  'sessionToken',
  'csrfToken',
  // Wallet / Stellar
  'signature',
  'signedXdr',
  'xdr',
  'secretKey',
  'privateKey',
  'seed',
  'mnemonic',
  'walletSignature',
  'signedPayload',
  'signedMessage',
  // Email / verification
  'emailToken',
  'verificationToken',
  'resetToken',
  // Service keys / secrets
  'apiKey',
  'serviceKey',
  'secret',
  'clientSecret',
  'webhookSecret',
  // Raw meter payloads with sensitive identifiers
  'meterPayload',
  'rawPayload',
  'meterReading',
  'meterId',
  'deviceId',
  'serialNumber',
] as const;

export type SensitiveField = (typeof SENSITIVE_FIELDS)[number];

const SENSITIVE_FIELD_SET: ReadonlySet<string> = new Set(
  SENSITIVE_FIELDS.map((f) => f.toLowerCase()),
);

const REDACTED = '[REDACTED]';

/**
 * Patterns that catch secrets embedded in free-form strings (e.g. error
 * messages or stack traces) even when they are not keyed by a known field.
 */
const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  // JWT (three base64url segments)
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
  // Bearer tokens
  /\bBearer\s+[A-Za-z0-9._-]+/gi,
  // Stellar secret seeds (S...)
  /\bS[A-Z2-7]{55}\b/g,
  // Stellar public keys (G...) — sensitive identifier in meter payloads
  /\bG[A-Z2-7]{55}\b/g,
  // Generic long hex/base64 secrets
  /\b[A-Fa-f0-9]{64}\b/g,
];

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_FIELD_SET.has(key.toLowerCase());
}

function redactString(value: string): string {
  let result = value;
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, REDACTED);
  }
  return result;
}

/**
 * Recursively redact sensitive fields and embedded secrets from an arbitrary
 * value. Safe to call on objects, arrays, strings, and primitives. Handles
 * circular references.
 */
export function redact<T>(value: T, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === 'string') {
    return redactString(value);
  }

  if (typeof value !== 'object') {
    return value;
  }

  if (seen.has(value as object)) {
    return '[Circular]';
  }
  seen.add(value as object);

  if (Array.isArray(value)) {
    return value.map((item) => redact(item, seen));
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
      // Stack traces can leak provider/database internals; omit them.
    };
  }

  const output: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    output[key] = isSensitiveKey(key) ? REDACTED : redact(val, seen);
  }
  return output;
}

export interface SafeLogEntry {
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  correlationId: string;
  code?: string;
  context?: unknown;
}

/**
 * Build a structured, audit-safe log entry. Always includes a correlation ID
 * so operators can trace a request without exposing raw payloads.
 */
export function safeLog(
  level: 'debug' | 'info' | 'warn' | 'error',
  message: string,
  context: Record<string, unknown> = {},
  correlationId?: string,
): Record<string, unknown> {
  return {
    level,
    message: redactString(message),
    correlationId: correlationId ?? null,
    context: redact(context),
    timestamp: new Date().toISOString(),
  };
}

/**
 * Emit a structured log line with all context redacted. This is the single
 * logging boundary; do not call console.* directly with raw payloads.
 */
export function logSafe(entry: SafeLogEntry): void {
  const payload = {
    level: entry.level,
    message: entry.message,
    correlationId: entry.correlationId,
    ...(entry.code ? { code: entry.code } : {}),
    ...(entry.context !== undefined ? { context: redact(entry.context) } : {}),
    timestamp: new Date().toISOString(),
  };
  const line = JSON.stringify(payload);
  if (entry.level === 'error') console.error(line);
  else if (entry.level === 'warn') console.warn(line);
  else console.log(line);
}

/** Safe error codes returned to clients instead of raw exception content. */
export const SAFE_ERROR_CODES = {
  AUTH_FAILED: 'AUTH_FAILED',
  FORBIDDEN: 'FORBIDDEN',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  INGESTION_FAILED: 'INGESTION_FAILED',
  DATABASE_ERROR: 'DATABASE_ERROR',
  STELLAR_ERROR: 'STELLAR_ERROR',
  RATE_LIMITED: 'RATE_LIMITED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type SafeErrorCode = (typeof SAFE_ERROR_CODES)[keyof typeof SAFE_ERROR_CODES];

const SAFE_MESSAGES: Readonly<Record<SafeErrorCode, string>> = {
  AUTH_FAILED: 'Authentication failed.',
  FORBIDDEN: 'You do not have permission to perform this action.',
  VALIDATION_FAILED: 'The request could not be validated.',
  INGESTION_FAILED: 'The meter reading could not be processed.',
  DATABASE_ERROR: 'A storage error occurred.',
  STELLAR_ERROR: 'The Stellar operation could not be completed.',
  RATE_LIMITED: 'Too many requests. Please try again later.',
  INTERNAL_ERROR: 'An unexpected error occurred.',
};

export interface SafeErrorResponse {
  error: {
    code: SafeErrorCode;
    message: string;
    correlationId: string;
  };
}

/**
 * Build a safe error response. Raw provider/database exception content is
 * logged (redacted) but never returned to the caller.
 */
export function toSafeError(
  code: SafeErrorCode | string,
  correlationId: string,
  cause?: unknown,
): SafeErrorResponse {
  const safeCode = (SAFE_MESSAGES as Record<string, string>)[code]
    ? (code as SafeErrorCode)
    : ('INTERNAL_ERROR' as SafeErrorCode);

  if (cause !== undefined) {
    logSafe({
      level: 'error',
      message: 'request_failed',
      correlationId,
      code: safeCode,
      context: cause,
    });
  }

  return {
    error: {
      code: safeCode,
      message: SAFE_MESSAGES[safeCode],
      correlationId,
    },
  };
}

/**
 * Test utility: scan captured logs and responses for any secret fixture value.
 * Returns the list of leaked secrets (empty when clean).
 */
export function findLeakedSecrets(
  captured: unknown,
  secretFixtures: ReadonlyArray<string>,
): string[] {
  const haystack = JSON.stringify(captured ?? '');
  return secretFixtures.filter(
    (secret) => secret.length > 0 && haystack.includes(secret),
  );
}
