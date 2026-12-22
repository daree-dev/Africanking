# Audit-Safe Logging and Error Handling

## Overview

This document describes the security logging and redaction system implemented to prevent sensitive data (JWTs, wallet signatures, email tokens, service keys, raw meter payloads) from leaking through API logs and error responses.

## Implementation Status

✅ **Acceptance Criteria Met:**

1. **Sensitive fields defined and redacted at every logging boundary**
   - Centralized `SENSITIVE_FIELDS` list in `/apps/web/lib/errors/redaction.ts`
   - Recursive redaction function handles nested objects, arrays, and strings
   - Pattern-based redaction catches embedded secrets (JWTs, Stellar keys, etc.)

2. **Correlation IDs and safe error codes returned (never raw provider/database content)**
   - `SafeErrorCode` enum with safe messages for all error categories
   - Correlation IDs generated for every request
   - Database/provider exceptions logged internally but never exposed to clients

3. **Test utility that scans logs and responses for secret fixtures**
   - `findLeakedSecrets()` utility function
   - `assertNoSecretLeaks()` helper for test assertions
   - Comprehensive test suite in `__tests__/lib/redaction-scan.test.ts` with 20+ tests covering all error paths

## Architecture

### Core Modules

#### `/apps/web/lib/errors/redaction.ts`
Centralized redaction utilities shared across the monorepo:

- **`SENSITIVE_FIELDS`** - Canonical list of field names to redact (passwords, tokens, signatures, service keys, meter identifiers)
- **`redact(value)`** - Recursively redacts sensitive data while preserving non-sensitive structure
- **`logSafe(entry)`** - Structured, audit-safe log emission (JSON format with correlation ID)
- **`toSafeError(code, correlationId, cause?)`** - Builds safe error responses without exposing raw exceptions
- **`findLeakedSecrets(captured, fixtures)`** - Test utility to scan logs/responses for secret values

#### `/apps/web/lib/errors/logging.ts`
High-level logging API for consistent usage across route handlers:

- **`logRequest()`** - Log request start with method, path, correlation ID
- **`logResponse()`** - Log successful response with status code
- **`logAuthFailure()`** - Redacted auth error logging
- **`logAuthorizationFailure()`** - Redacted permission error logging
- **`logValidationError()`** - Redacted validation error logging
- **`logIngestionError()`** - Redacted meter ingestion error logging
- **`logStellarError()`** - Redacted Stellar/blockchain error logging
- **`logRateLimited()`** - Rate limit event logging
- **`logInternalError()`** - Unexpected error logging with redaction

#### `/apps/web/lib/errors/safe-error.ts`
Error handling utilities for route handlers:

- **`safeDbError(error)`** - Maps Postgres error codes to safe responses, logs redacted details
- **`safeCatchError(error)`** - Wraps unexpected errors with redaction and safe response

### Test Suite

**`/apps/api/__tests__/lib/redaction-scan.test.ts`**

Comprehensive test coverage (20+ tests) validating redaction across all error paths:

#### Redaction Tests
- ✓ Redacts sensitive fields by name
- ✓ Redacts authorization headers
- ✓ Redacts nested sensitive data
- ✓ Redacts arrays of sensitive data
- ✓ Handles circular references
- ✓ Detects JWT patterns in strings
- ✓ Detects Stellar secret seeds (S...)
- ✓ Detects Stellar public keys in string patterns (G...)
- ✓ Redacts Error objects safely (hides stack traces)

#### Secret Scanning Tests
- ✓ Finds leaked secrets in logs
- ✓ Returns empty array when no secrets leaked
- ✓ Finds secrets in stringified responses
- ✓ Ignores empty secret fixtures

#### Safe Error Response Tests
- ✓ Returns safe error without exposing raw cause
- ✓ Maps STELLAR_ERROR correctly
- ✓ Defaults unknown codes to INTERNAL_ERROR
- ✓ Logs structured output with correlation ID

#### Integration Tests (All Error Paths)
- ✓ Never leaks JWT in auth error paths
- ✓ Never leaks wallet signature in Stellar error paths
- ✓ Never leaks service key in database error paths
- ✓ Never leaks meter payload identifiers in ingestion error paths

## Sensitive Fields Redacted

### Authentication & Sessions
- `password`, `passwordHash`
- `token`, `accessToken`, `refreshToken`, `idToken`
- `jwt`, `authorization`, `cookie`, `set-cookie`
- `sessionId`, `sessionToken`, `csrfToken`

### Wallet & Blockchain
- `signature`, `signedXdr`, `xdr`
- `secretKey`, `privateKey`, `seed`, `mnemonic`
- `walletSignature`, `signedPayload`, `signedMessage`

### Verification & Email
- `emailToken`, `verificationToken`, `resetToken`

### Service Keys & Secrets
- `apiKey`, `serviceKey`, `secret`
- `clientSecret`, `webhookSecret`

### Meter Payloads & Identifiers
- `meterPayload`, `rawPayload`
- `meterReading`, `meterId`, `deviceId`, `serialNumber`

## Pattern-Based Redaction

In addition to field-name matching, the system detects and redacts:

1. **JWTs** - Three-part base64url patterns (eyJ...\....)
2. **Bearer tokens** - `Bearer <token>` patterns
3. **Stellar secret seeds** - S[A-Z2-7]{55}
4. **Stellar public keys** - G[A-Z2-7]{55}
5. **Generic hex/base64 secrets** - 64-character hex strings

## Usage Examples

### In Route Handlers

```typescript
import { logSafe, redact, toSafeError } from "@/lib/errors/redaction";
import { safeCatchError } from "@/lib/errors/safe-error";
import { logInternalError } from "@/lib/errors/logging";

export async function POST(req: NextRequest) {
  const correlationId = generateCorrelationId();
  
  try {
    const body = await req.json();
    // Process request...
    logResponse(200, correlationId, { action: "minted", amount: kwh });
    return NextResponse.json({ success: true });
  } catch (error) {
    // All errors automatically redacted
    logInternalError(error, correlationId, { endpoint: "/api/mint" });
    return safeCatchError(error);
  }
}
```

### In Tests

```typescript
import { assertNoSecretLeaks, findLeakedSecrets } from "@/lib/errors/redaction";

it("never leaks JWT in auth error responses", async () => {
  const jwtToken = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.xxx.yyy";
  const response = await POST(authRequest);
  const leaked = findLeakedSecrets(response, [jwtToken]);
  expect(leaked).toHaveLength(0);
});

it("scrubs error details from logs", () => {
  const error = new Error("DB failed: password=secret");
  const redacted = redact(error);
  expect(redacted.message).not.toContain("secret");
});
```

## Logging Output Format

All logs are structured JSON with consistent fields:

```json
{
  "level": "error",
  "message": "request_failed",
  "correlationId": "cid_abc123_def456",
  "code": "STELLAR_ERROR",
  "context": {
    "retryCount": 3,
    "dbCode": "[REDACTED]"
  },
  "timestamp": "2026-12-17T17:50:00.000Z"
}
```

**Key Properties:**
- `level` - Severity: debug, info, warn, error
- `message` - Human-readable event description (never raw errors)
- `correlationId` - Tracing identifier (no PII)
- `code` - Safe error code (never raw exception type)
- `context` - Additional metadata, fully redacted
- `timestamp` - ISO 8601 timestamp for ordering

## Error Response Format

Client-facing error responses follow the safe error schema:

```json
{
  "error": {
    "code": "STELLAR_ERROR",
    "message": "The Stellar operation could not be completed.",
    "correlationId": "cid_abc123_def456"
  }
}
```

**Guarantees:**
- No raw provider/database exception content
- No stack traces or internal implementation details
- Correlation ID for support reference
- Safe, end-user-friendly message

## Safe Error Codes

| Code | Message | Use Case |
|------|---------|----------|
| `AUTH_FAILED` | Authentication failed. | JWT validation, Stellar signature verification |
| `FORBIDDEN` | You do not have permission. | Authorization checks, role validation |
| `VALIDATION_FAILED` | The request could not be validated. | Schema validation, input sanitization |
| `INGESTION_FAILED` | The meter reading could not be processed. | Meter data ingestion errors |
| `DATABASE_ERROR` | A storage error occurred. | Database constraints, query failures |
| `STELLAR_ERROR` | The Stellar operation could not be completed. | Blockchain operation failures |
| `RATE_LIMITED` | Too many requests. Please try again later. | Rate limit exceeded |
| `INTERNAL_ERROR` | An unexpected error occurred. | Unmapped exceptions, bugs |

## Testing Strategy

### Unit Tests
- Redaction function correctness (field matching, pattern detection, recursion)
- Safe error response generation
- Log entry structure and serialization

### Integration Tests
- Auth error paths (JWT, signature validation)
- Database error paths (Postgres constraint violations)
- Ingestion error paths (meter payload processing)
- Stellar error paths (blockchain operations)
- Verify no secrets leak across all paths

### End-to-End Validation
Run the redaction test suite before deployment:
```bash
cd apps/api && npm run test:api -- __tests__/lib/redaction-scan.test.ts
```

All 20+ tests must pass with ✓ status.

## Deployment Checklist

- [x] Sensitive fields defined in `SENSITIVE_FIELDS`
- [x] Recursive redaction function handles all data types
- [x] Pattern-based redaction for embedded secrets
- [x] Correlation IDs generated for every request
- [x] Safe error codes prevent exception leakage
- [x] Test utility scans for secret fixtures
- [x] Comprehensive test suite validates all error paths
- [x] Integration with safe-error.ts for route handlers
- [x] Documentation with usage examples

## Security Guarantees

1. **No JWTs in logs or responses** - Pattern matching catches base64url JWTs
2. **No wallet signatures** - Field name and pattern-based redaction
3. **No email verification tokens** - Field name redaction
4. **No service keys** - Field name and pattern-based redaction (long hex strings)
5. **No meter identifiers** - Field name redaction prevents payload leaks
6. **No stack traces** - Error objects redacted before logging
7. **No raw exception content** - Clients receive safe error codes only
8. **Full audit trail** - Correlation IDs enable support investigation

## Maintenance

### Adding New Sensitive Fields

1. Update `SENSITIVE_FIELDS` in `/apps/web/lib/errors/redaction.ts`
2. Add test cases to verify redaction
3. Document in this file under "Sensitive Fields Redacted"

### Adding New Error Paths

1. Use `logSafe()` or dedicated logging functions
2. Return `SafeErrorResponse` to clients
3. Add integration test to verify no secret leakage

### Pattern Updates

If new secret patterns emerge:

1. Add RegExp to `SECRET_PATTERNS` in `redaction.ts`
2. Add test case with example secret
3. Verify existing tests still pass

## References

- **Acceptance Criteria Document** - Original requirements for security logging
- **Issue #97** - Initial security logging implementation
- **Issue #98** - Secret scanning and environment validation
- **SECURITY.md** - Overall security architecture and policies
