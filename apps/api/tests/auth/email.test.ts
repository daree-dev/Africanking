import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';

// NOTE: These tests exercise the email authentication routes under
// apps/api/app/api/auth/email. They assert the acceptance criteria for
// issue #192: token binding, expiry, single-use/replay resistance,
// rate limiting by account + network context, safe error envelopes,
// mail-provider failure handling, and enumeration resistance.

const app = (await import('../../../app')).default;

const VALID_EMAIL = 'member@coop.example';
const UNKNOWN_EMAIL = 'nobody@coop.example';

function extractToken(body: any): string | undefined {
  return body?.token ?? body?.data?.token ?? body?.verificationToken;
}

describe('email authentication verification and abuse controls (#192)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('send path', () => {
    it('returns a generic success envelope for known and unknown accounts (no enumeration)', async () => {
      const known = await request(app)
        .post('/api/auth/email/send')
        .send({ email: VALID_EMAIL });
      const unknown = await request(app)
        .post('/api/auth/email/send')
        .send({ email: UNKNOWN_EMAIL });

      expect(known.status).toBeLessThan(300);
      expect(unknown.status).toBeLessThan(300);
      // Response shape and status must not reveal whether the account exists.
      expect(unknown.status).toBe(known.status);
      expect(Object.keys(unknown.body ?? {}).sort()).toEqual(
        Object.keys(known.body ?? {}).sort(),
      );
    });

    it('rate-limits repeated send requests by account and network context', async () => {
      const email = `ratelimit-${Date.now()}@coop.example`;
      const statuses: number[] = [];
      for (let i = 0; i < 10; i += 1) {
        const res = await request(app)
          .post('/api/auth/email/send')
          .set('X-Forwarded-For', '203.0.113.10')
          .send({ email });
        statuses.push(res.status);
      }
      expect(statuses.some((s) => s === 429)).toBe(true);
    });

    it('returns a safe error envelope when the mail provider fails', async () => {
      const mailer = await import('../../../app/api/auth/email/mailer');
      const sendSpy = vi
        .spyOn(mailer as any, 'sendVerificationEmail')
        .mockRejectedValue(new Error('provider down'));

      const res = await request(app)
        .post('/api/auth/email/send')
        .send({ email: VALID_EMAIL });

      // Must not leak provider internals; must return a stable envelope.
      expect([200, 202, 500, 502, 503]).toContain(res.status);
      expect(JSON.stringify(res.body)).not.toContain('provider down');
      expect(res.body).toHaveProperty('error');
      sendSpy.mockRestore();
    });
  });

  describe('verify path', () => {
    async function issueToken(email: string): Promise<string> {
      const res = await request(app)
        .post('/api/auth/email/send')
        .send({ email });
      const token = extractToken(res.body);
      expect(token).toBeTruthy();
      return token as string;
    }

    it('accepts a valid token once and rejects replay (single-use)', async () => {
      const token = await issueToken(VALID_EMAIL);

      const first = await request(app)
        .post('/api/auth/email/verify')
        .send({ email: VALID_EMAIL, token });
      expect(first.status).toBeLessThan(300);

      const replay = await request(app)
        .post('/api/auth/email/verify')
        .send({ email: VALID_EMAIL, token });
      expect(replay.status).toBeGreaterThanOrEqual(400);
      expect(replay.status).toBeLessThan(500);
      expect(replay.body).toHaveProperty('error');
    });

    it('rejects a token bound to a different account/email', async () => {
      const token = await issueToken(VALID_EMAIL);
      const res = await request(app)
        .post('/api/auth/email/verify')
        .send({ email: UNKNOWN_EMAIL, token });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expect(res.body).toHaveProperty('error');
    });

    it('rejects an expired token with a safe, actionable outcome', async () => {
      const token = await issueToken(VALID_EMAIL);
      vi.useFakeTimers();
      vi.setSystemTime(Date.now() + 1000 * 60 * 60 * 24);
      try {
        const res = await request(app)
          .post('/api/auth/email/verify')
          .send({ email: VALID_EMAIL, token });
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
        expect(res.body).toHaveProperty('error');
      } finally {
        vi.useRealTimers();
      }
    });

    it('rejects an invalid token with a safe error envelope', async () => {
      const res = await request(app)
        .post('/api/auth/email/verify')
        .send({ email: VALID_EMAIL, token: 'not-a-real-token' });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expect(res.body).toHaveProperty('error');
    });

    it('throttles brute-force verify attempts by account and network context', async () => {
      const email = `bruteforce-${Date.now()}@coop.example`;
      const statuses: number[] = [];
      for (let i = 0; i < 15; i += 1) {
        const res = await request(app)
          .post('/api/auth/email/verify')
          .set('X-Forwarded-For', '198.51.100.7')
          .send({ email, token: `guess-${i}` });
        statuses.push(res.status);
      }
      expect(statuses.some((s) => s === 429)).toBe(true);
    });

    it('does not leak account existence via verify error differences', async () => {
      const known = await request(app)
        .post('/api/auth/email/verify')
        .send({ email: VALID_EMAIL, token: 'invalid' });
      const unknown = await request(app)
        .post('/api/auth/email/verify')
        .send({ email: UNKNOWN_EMAIL, token: 'invalid' });

      expect(unknown.status).toBe(known.status);
      expect(Object.keys(unknown.body ?? {}).sort()).toEqual(
        Object.keys(known.body ?? {}).sort(),
      );
    });
  });
});
