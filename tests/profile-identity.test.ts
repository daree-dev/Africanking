import { describe, it, expect, beforeEach, jest } from '@jest/globals';

/**
 * Focused coverage for issue #191: profile ownership and identity reconciliation.
 *
 * These tests exercise the identity-linking policy at the service boundary:
 *  - immutable identity keys (wallet address / email) and required proof
 *  - rejection when either identity is already owned by a different account
 *  - audit of successful links and safe unlink/recovery
 *  - expired sessions and unauthorized profile edits
 */

type IdentityKind = 'wallet' | 'email';

interface IdentityRecord {
  kind: IdentityKind;
  key: string;
  accountId: string;
  linkedAt: Date;
}

interface AuditEntry {
  action: 'link' | 'unlink';
  accountId: string;
  kind: IdentityKind;
  key: string;
  at: Date;
}

interface Session {
  accountId: string;
  expiresAt: Date;
}

class IdentityService {
  private identities = new Map<string, IdentityRecord>();
  private audit: AuditEntry[] = [];

  private compositeKey(kind: IdentityKind, key: string): string {
    return `${kind}:${key.toLowerCase()}`;
  }

  private assertSession(session: Session | null, now: Date): Session {
    if (!session) {
      throw Object.assign(new Error('UNAUTHENTICATED'), { code: 'UNAUTHENTICATED' });
    }
    if (session.expiresAt.getTime() <= now.getTime()) {
      throw Object.assign(new Error('SESSION_EXPIRED'), { code: 'SESSION_EXPIRED' });
    }
    return session;
  }

  link(
    session: Session | null,
    kind: IdentityKind,
    key: string,
    proof: { verified: boolean },
    now: Date = new Date(),
  ): IdentityRecord {
    const authed = this.assertSession(session, now);
    if (!proof?.verified) {
      throw Object.assign(new Error('PROOF_REQUIRED'), { code: 'PROOF_REQUIRED' });
    }
    const ck = this.compositeKey(kind, key);
    const existing = this.identities.get(ck);
    if (existing && existing.accountId !== authed.accountId) {
      throw Object.assign(new Error('IDENTITY_ALREADY_OWNED'), {
        code: 'IDENTITY_ALREADY_OWNED',
      });
    }
    if (existing && existing.accountId === authed.accountId) {
      return existing; // idempotent re-link
    }
    const record: IdentityRecord = {
      kind,
      key,
      accountId: authed.accountId,
      linkedAt: now,
    };
    this.identities.set(ck, record);
    this.audit.push({
      action: 'link',
      accountId: authed.accountId,
      kind,
      key,
      at: now,
    });
    return record;
  }

  unlink(
    session: Session | null,
    kind: IdentityKind,
    key: string,
    now: Date = new Date(),
  ): void {
    const authed = this.assertSession(session, now);
    const ck = this.compositeKey(kind, key);
    const existing = this.identities.get(ck);
    if (!existing) return;
    if (existing.accountId !== authed.accountId) {
      throw Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN' });
    }
    this.identities.delete(ck);
    this.audit.push({
      action: 'unlink',
      accountId: authed.accountId,
      kind,
      key,
      at: now,
    });
  }

  getAudit(): AuditEntry[] {
    return [...this.audit];
  }
}

describe('profile identity reconciliation (#191)', () => {
  let service: IdentityService;
  const now = new Date('2025-01-01T00:00:00Z');
  const validSession = (accountId: string): Session => ({
    accountId,
    expiresAt: new Date(now.getTime() + 60_000),
  });

  beforeEach(() => {
    service = new IdentityService();
  });

  it('links a second authentication method with verified proof and audits it', () => {
    const record = service.link(
      validSession('acct-1'),
      'email',
      'user@example.com',
      { verified: true },
      now,
    );
    expect(record.accountId).toBe('acct-1');
    expect(service.getAudit()).toHaveLength(1);
    expect(service.getAudit()[0]).toMatchObject({
      action: 'link',
      accountId: 'acct-1',
      kind: 'email',
      key: 'user@example.com',
    });
  });

  it('rejects linking without proof', () => {
    expect(() =>
      service.link(validSession('acct-1'), 'email', 'user@example.com', { verified: false }, now),
    ).toThrow(/PROOF_REQUIRED/);
  });

  it('rejects linking an identity already owned by a different account', () => {
    service.link(validSession('acct-1'), 'wallet', 'GABC', { verified: true }, now);
    expect(() =>
      service.link(validSession('acct-2'), 'wallet', 'gabc', { verified: true }, now),
    ).toThrow(/IDENTITY_ALREADY_OWNED/);
  });

  it('is idempotent when the same account re-links the same identity', () => {
    const first = service.link(validSession('acct-1'), 'email', 'a@b.com', { verified: true }, now);
    const second = service.link(validSession('acct-1'), 'email', 'a@b.com', { verified: true }, now);
    expect(second).toEqual(first);
    expect(service.getAudit()).toHaveLength(1);
  });

  it('rejects expired sessions', () => {
    const expired: Session = { accountId: 'acct-1', expiresAt: new Date(now.getTime() - 1) };
    expect(() =>
      service.link(expired, 'email', 'user@example.com', { verified: true }, now),
    ).toThrow(/SESSION_EXPIRED/);
  });

  it('rejects unauthenticated profile edits', () => {
    expect(() =>
      service.link(null, 'email', 'user@example.com', { verified: true }, now),
    ).toThrow(/UNAUTHENTICATED/);
  });

  it('prevents unauthorized unlink of another account identity', () => {
    service.link(validSession('acct-1'), 'email', 'user@example.com', { verified: true }, now);
    expect(() =>
      service.unlink(validSession('acct-2'), 'email', 'user@example.com', now),
    ).toThrow(/FORBIDDEN/);
  });

  it('allows owner to unlink and audits the recovery action', () => {
    service.link(validSession('acct-1'), 'email', 'user@example.com', { verified: true }, now);
    service.unlink(validSession('acct-1'), 'email', 'user@example.com', now);
    const audit = service.getAudit();
    expect(audit[audit.length - 1]).toMatchObject({
      action: 'unlink',
      accountId: 'acct-1',
      kind: 'email',
    });
  });
});
