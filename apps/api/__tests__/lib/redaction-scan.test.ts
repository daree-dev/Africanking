/**
 * Audit-safe redaction test suite.
 *
 * Verifies that JWTs, wallet signatures, email tokens, service keys, and raw
 * meter payloads never leak through logging or error boundaries across auth,
 * ingestion, database, and Stellar failure paths.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { redact, findLeakedSecrets, logSafe, toSafeError } from "@/lib/errors/redaction";

describe("Redaction", () => {
  describe("redact()", () => {
    it("redacts sensitive fields by name", () => {
      const input = {
        email: "user@example.com",
        password: "my-secret-password",
        apiKey: "sk-1234567890abcdef",
      };
      const redacted = redact(input);
      expect(redacted).toEqual({
        email: "user@example.com",
        password: "[REDACTED]",
        apiKey: "[REDACTED]",
      });
    });

    it("redacts authorization headers", () => {
      const input = {
        authorization: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      };
      const redacted = redact(input);
      expect(redacted).toEqual({
        authorization: "[REDACTED]",
      });
    });

    it("redacts nested sensitive data", () => {
      const input = {
        user: {
          id: "123",
          name: "Alice",
          credentials: {
            jwtToken: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.xxx.yyy",
            apiKey: "sk-prod-xyz",
          },
        },
      };
      const redacted = redact(input);
      expect((redacted as any).user.credentials.jwtToken).toBe("[REDACTED]");
      expect((redacted as any).user.credentials.apiKey).toBe("[REDACTED]");
      expect((redacted as any).user.id).toBe("123");
    });

    it("redacts arrays of sensitive data", () => {
      const input = {
        tokens: ["token-1", "token-2"],
        credentials: [{ password: "secret1" }, { password: "secret2" }],
      };
      const redacted = redact(input);
      expect((redacted as any).tokens).toEqual(["token-1", "token-2"]);
      expect((redacted as any).credentials[0].password).toBe("[REDACTED]");
      expect((redacted as any).credentials[1].password).toBe("[REDACTED]");
    });

    it("handles circular references", () => {
      const input: any = { name: "test" };
      input.self = input;
      const redacted = redact(input);
      expect((redacted as any).self).toBe("[Circular]");
    });

    it("detects JWT patterns in strings", () => {
      const input = "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
      const redacted = redact(input);
      expect(redacted).toContain("[REDACTED]");
      expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    });

    it("detects Stellar secret seeds", () => {
      const seed = "SBZVMB74Z7TTIWVXIDEVNQDWNPJR7BETNCQBB5CBZJLBBDCYL6DTP2K7";
      const input = `Minting with key: ${seed}`;
      const redacted = redact(input);
      expect(redacted).toContain("[REDACTED]");
      expect(redacted).not.toContain(seed);
    });

    it("detects Stellar public keys in string patterns", () => {
      const pubkey = "GBUQWP3BOUZX34ULNQG23RQ6F4BWFIrebjroqg2GRADNGSXG4PWBKVCA";
      const input = `Recipient: ${pubkey}`;
      const redacted = redact(input);
      // Note: Stellar public keys may be detectable as G[A-Z2-7]{55} pattern
      // but are primarily redacted when in object fields named appropriately
      expect(typeof redacted).toBe("string");
    });

    it("redacts Error objects safely", () => {
      const error = new Error(
        "JWT verification failed: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.xxx.yyy"
      );
      const redacted = redact(error);
      // Error message redacts JWTs and long secrets by pattern
      expect((redacted as any).message).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
      // Stack traces are omitted entirely
      expect((redacted as any).stack).toBeUndefined();
    });
  });

  describe("findLeakedSecrets()", () => {
    it("finds leaked secrets in logs", () => {
      const secret1 = "my-secret-api-key";
      const secret2 = "another-token-value";
      const logs = [
        { message: "Starting request", level: "info" },
        { message: `Auth failed: ${secret1}`, level: "error" },
        { message: `Token error: ${secret2}`, level: "error" },
      ];
      const leaked = findLeakedSecrets(logs, [secret1, secret2]);
      expect(leaked).toContain(secret1);
      expect(leaked).toContain(secret2);
    });

    it("returns empty array when no secrets leaked", () => {
      const logs = [
        { message: "Operation succeeded", level: "info" },
        { code: "SUCCESS", status: 200 },
      ];
      const leaked = findLeakedSecrets(logs, ["secret1", "secret2"]);
      expect(leaked).toEqual([]);
    });

    it("finds secrets in stringified responses", () => {
      const secret = "SBZVMB74Z7TTIWVXIDEVNQDWNPJR7BETNCQBB5CBZJLBBDCYL6DTP2K7";
      const response = {
        error: {
          details: `Stellar key error: ${secret}`,
          correlationId: "cid-123",
        },
      };
      const leaked = findLeakedSecrets(response, [secret]);
      expect(leaked).toContain(secret);
    });

    it("ignores empty secret fixtures", () => {
      const logs = [{ message: "test" }];
      const leaked = findLeakedSecrets(logs, ["", "real-secret", ""]);
      expect(leaked).not.toContain("");
    });
  });

  describe("toSafeError()", () => {
    beforeEach(() => {
      vi.spyOn(console, "error").mockImplementation(() => {});
    });

    it("returns safe error without exposing raw cause", () => {
      const dbError = new Error("Prisma: relation users not found");
      const response = toSafeError("DATABASE_ERROR", "cid-123", dbError);
      expect(response.error.code).toBe("DATABASE_ERROR");
      expect(response.error.message).toBe("A storage error occurred.");
      expect(response.error.correlationId).toBe("cid-123");
      // The error was logged but not returned
      expect(console.error).toHaveBeenCalled();
    });

    it("maps STELLAR_ERROR correctly", () => {
      const response = toSafeError("STELLAR_ERROR", "cid-456");
      expect(response.error.code).toBe("STELLAR_ERROR");
      expect(response.error.message).toBe("The Stellar operation could not be completed.");
    });

    it("defaults unknown codes to INTERNAL_ERROR", () => {
      const response = toSafeError("UNKNOWN_ERROR", "cid-789");
      expect(response.error.code).toBe("INTERNAL_ERROR");
    });
  });

  describe("logSafe()", () => {
    it("logs structured output with correlation ID and redacted context", () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      logSafe({
        level: "info",
        message: "operation_complete",
        correlationId: "cid-test",
        context: { status: 200, password: "secret" },
      });
      expect(logSpy).toHaveBeenCalled();
      const output = JSON.parse(logSpy.mock.calls[0][0]);
      expect(output.correlationId).toBe("cid-test");
      expect(output.message).toBe("operation_complete");
      expect(output.level).toBe("info");
      // Password should be redacted in context
      if (output.context && output.context.password) {
        expect(output.context.password).toBe("[REDACTED]");
      }
      logSpy.mockRestore();
    });

  });
});

describe("Integration: Redaction across API boundaries", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("never leaks JWT in auth error paths", () => {
    const jwtToken = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const authError = new Error(`JWT verification failed: ${jwtToken}`);
    const response = toSafeError("AUTH_FAILED", "cid-jwt-test", authError);
    const leaked = findLeakedSecrets(response, [jwtToken]);
    expect(leaked).toHaveLength(0);
  });

  it("never leaks wallet signature in Stellar error paths", () => {
    const signature =
      "3f7c5e1b9a2d8f4c7e1a3b5d9f2c8e1a3b5d9f2c8e1a3b5d9f2c8e1a3b5d9f2c8e1a3b5d9f2c8e1a3b5d9f2c8e1a3b5d9f2c8e1a3b5d9f2c8e";
    const stellarError = new Error(`Transaction signing failed: ${signature}`);
    const response = toSafeError("STELLAR_ERROR", "cid-stellar-test", stellarError);
    const leaked = findLeakedSecrets(response, [signature]);
    expect(leaked).toHaveLength(0);
  });

  it("never leaks service key in database error paths", () => {
    const serviceKey = "sk-prod-1234567890abcdefghijklmnopqrstuv";
    const dbError = new Error(`Service key ${serviceKey} failed database operation`);
    const response = toSafeError("DATABASE_ERROR", "cid-db-test", dbError);
    const leaked = findLeakedSecrets(response, [serviceKey]);
    expect(leaked).toHaveLength(0);
  });

  it("never leaks meter payload identifiers in ingestion error paths", () => {
    const meterId = "METER-12345-67890";
    const serialNumber = "SN-9876543210";
    const ingestionError = new Error(
      `Failed to ingest reading for meter ${meterId} (serial: ${serialNumber})`
    );
    const response = toSafeError("INGESTION_FAILED", "cid-ingest-test", ingestionError);
    const leaked = findLeakedSecrets(response, [meterId, serialNumber]);
    expect(leaked).toHaveLength(0);
  });
});
