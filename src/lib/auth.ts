import { createHash, randomBytes } from "crypto";

export type AuthMethod = "wallet" | "email";

export interface IdentityKey {
  readonly method: AuthMethod;
  readonly value: string;
}

export interface IdentityLinkProof {
  method: AuthMethod;
  value: string;
  /** Nonce issued by the server for this link attempt. */
  nonce: string;
  /** Signature (wallet) or verification token (email) proving control. */
  proof: string;
  /** Session that initiated the link; must be unexpired. */
  sessionId: string;
  expiresAt: number;
}

export interface IdentityRecord {
  key: string;
  accountId: string;
  linkedAt: number;
  linkedBy: string;
}

export interface IdentityAuditEntry {
  action: "link" | "unlink";
  identityKey: string;
  accountId: string;
  actorAccountId: string;
  at: number;
  reason?: string;
}

export type LinkResult =
  | { ok: true; identity: IdentityRecord; audit: IdentityAuditEntry }
  | { ok: false; code: LinkErrorCode; message: string };

export type LinkErrorCode =
  | "INVALID_IDENTITY"
  | "INVALID_PROOF"
  | "SESSION_EXPIRED"
  | "IDENTITY_OWNED_BY_OTHER_ACCOUNT"
  | "ACCOUNT_ALREADY_HAS_METHOD"
  | "UNAUTHORIZED";

export interface IdentityStore {
  getByKey(key: string): Promise<IdentityRecord | undefined>;
  getByAccount(accountId: string): Promise<IdentityRecord[]>;
  put(record: IdentityRecord): Promise<void>;
  delete(key: string): Promise<void>;
  appendAudit(entry: IdentityAuditEntry): Promise<void>;
}

export interface SessionInfo {
  id: string;
  accountId: string;
  expiresAt: number;
}

export interface ProofVerifier {
  verify(proof: IdentityLinkProof): Promise<boolean>;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const WALLET_RE = /^G[A-Z2-7]{55}$/;

/**
 * Immutable identity key. Normalizes the value so the same identity cannot be
 * registered twice under different casing/whitespace. Keys are never mutated
 * after creation; ownership changes go through link/unlink only.
 */
export function identityKey(method: AuthMethod, value: string): string {
  const normalized = method === "email" ? value.trim().toLowerCase() : value.trim();
  const digest = createHash("sha256").update(`${method}:${normalized}`).digest("hex");
  return `${method}:${digest}`;
}

export function isValidIdentity(method: AuthMethod, value: string): boolean {
  const v = value.trim();
  if (method === "email") return EMAIL_RE.test(v);
  if (method === "wallet") return WALLET_RE.test(v);
  return false;
}

export function createLinkNonce(): string {
  return randomBytes(24).toString("hex");
}

/**
 * Links a second authentication method to the authenticated account.
 *
 * Policy:
 * - The caller must be authenticated and the session must be unexpired.
 * - The identity value must be well-formed and the proof must verify.
 * - An identity already owned by a different account is rejected (no takeover).
 * - An account may hold at most one identity per method.
 * - Successful links are audited.
 */
export async function linkIdentity(params: {
  session: SessionInfo | undefined;
  proof: IdentityLinkProof;
  store: IdentityStore;
  verifier: ProofVerifier;
  now?: number;
}): Promise<LinkResult> {
  const now = params.now ?? Date.now();
  const { session, proof, store, verifier } = params;

  if (!session) {
    return { ok: false, code: "UNAUTHORIZED", message: "Authentication required" };
  }
  if (session.expiresAt <= now || proof.expiresAt <= now) {
    return { ok: false, code: "SESSION_EXPIRED", message: "Session or link proof expired" };
  }
  if (proof.sessionId !== session.id) {
    return { ok: false, code: "UNAUTHORIZED", message: "Link proof does not match session" };
  }
  if (!isValidIdentity(proof.method, proof.value)) {
    return { ok: false, code: "INVALID_IDENTITY", message: "Malformed identity value" };
  }

  const verified = await verifier.verify(proof);
  if (!verified) {
    return { ok: false, code: "INVALID_PROOF", message: "Identity proof verification failed" };
  }

  const key = identityKey(proof.method, proof.value);
  const existing = await store.getByKey(key);
  if (existing && existing.accountId !== session.accountId) {
    return {
      ok: false,
      code: "IDENTITY_OWNED_BY_OTHER_ACCOUNT",
      message: "Identity is already owned by another account",
    };
  }

  const owned = await store.getByAccount(session.accountId);
  if (owned.some((r) => r.key.startsWith(`${proof.method}:`) && r.key !== key)) {
    return {
      ok: false,
      code: "ACCOUNT_ALREADY_HAS_METHOD",
      message: `Account already has a ${proof.method} identity`,
    };
  }

  // Idempotent: re-linking the same identity to the same account is a no-op.
  if (existing && existing.accountId === session.accountId) {
    return {
      ok: true,
      identity: existing,
      audit: {
        action: "link",
        identityKey: key,
        accountId: session.accountId,
        actorAccountId: session.accountId,
        at: now,
        reason: "idempotent-relink",
      },
    };
  }

  const record: IdentityRecord = {
    key,
    accountId: session.accountId,
    linkedAt: now,
    linkedBy: session.accountId,
  };
  await store.put(record);

  const audit: IdentityAuditEntry = {
    action: "link",
    identityKey: key,
    accountId: session.accountId,
    actorAccountId: session.accountId,
    at: now,
  };
  await store.appendAudit(audit);

  return { ok: true, identity: record, audit };
}

/**
 * Safe unlink/recovery policy: an account may only unlink an identity it owns,
 * and must retain at least one authentication method so it cannot be orphaned.
 */
export async function unlinkIdentity(params: {
  session: SessionInfo | undefined;
  key: string;
  store: IdentityStore;
  now?: number;
}): Promise<{ ok: true; audit: IdentityAuditEntry } | { ok: false; code: LinkErrorCode; message: string }> {
  const now = params.now ?? Date.now();
  const { session, key, store } = params;

  if (!session) {
    return { ok: false, code: "UNAUTHORIZED", message: "Authentication required" };
  }
  if (session.expiresAt <= now) {
    return { ok: false, code: "SESSION_EXPIRED", message: "Session expired" };
  }

  const existing = await store.getByKey(key);
  if (!existing || existing.accountId !== session.accountId) {
    return { ok: false, code: "UNAUTHORIZED", message: "Identity not owned by account" };
  }

  const owned = await store.getByAccount(session.accountId);
  if (owned.length <= 1) {
    return {
      ok: false,
      code: "ACCOUNT_ALREADY_HAS_METHOD",
      message: "Cannot unlink the last authentication method",
    };
  }

  await store.delete(key);
  const audit: IdentityAuditEntry = {
    action: "unlink",
    identityKey: key,
    accountId: session.accountId,
    actorAccountId: session.accountId,
    at: now,
  };
  await store.appendAudit(audit);
  return { ok: true, audit };
}
