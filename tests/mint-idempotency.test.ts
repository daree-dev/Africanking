import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { db } from '../src/db';
import { mintOperations } from '../src/db/schema';
import { eq } from 'drizzle-orm';

/**
 * Issue #188: mint and allocation requests must be idempotent across
 * transaction retries. A timeout after Stellar submission must not cause a
 * retried HTTP request to submit a second mint or update a credit twice.
 */
describe('mint idempotency (#188)', () => {
  const app = createApp();
  const cooperativeId = 'coop-idempotency-test';
  const memberId = 'member-idempotency-test';
  const authHeader = { Authorization: 'Bearer test-token' };

  beforeEach(async () => {
    await db.delete(mintOperations).where(eq(mintOperations.cooperativeId, cooperativeId));
  });

  afterEach(async () => {
    await db.delete(mintOperations).where(eq(mintOperations.cooperativeId, cooperativeId));
  });

  it('requires authentication at the server boundary', async () => {
    const res = await request(app)
      .post('/api/mint')
      .send({ cooperativeId, memberId, amount: 10, operationId: 'op-unauth' });

    expect(res.status).toBe(401);
    expect(res.body.error).toBeDefined();
  });

  it('derives a stable operation ID when the caller omits one', async () => {
    const payload = { cooperativeId, memberId, amount: 10 };

    const first = await request(app).post('/api/mint').set(authHeader).send(payload);
    const second = await request(app).post('/api/mint').set(authHeader).send(payload);

    expect(first.status).toBe(200);
    expect(first.body.operationId).toBeDefined();
    expect(second.body.operationId).toBe(first.body.operationId);
    expect(second.body.transactionHash).toBe(first.body.transactionHash);
  });

  it('persists operation state and transaction hash before returning an ambiguous result', async () => {
    const operationId = 'op-ambiguous-timeout';

    const res = await request(app)
      .post('/api/mint')
      .set(authHeader)
      .send({ cooperativeId, memberId, amount: 25, operationId });

    // Even when the upstream submission times out, the operation row must
    // already exist with a recorded state and transaction hash so retries can
    // recover the original result.
    const [row] = await db
      .select()
      .from(mintOperations)
      .where(eq(mintOperations.operationId, operationId));

    expect(row).toBeDefined();
    expect(row.cooperativeId).toBe(cooperativeId);
    expect(row.state).toBeDefined();
    expect(row.transactionHash).toBeDefined();
    expect([200, 202, 409, 504]).toContain(res.status);
  });

  it('returns the original operation result on retry instead of minting twice', async () => {
    const operationId = 'op-retry-once';
    const payload = { cooperativeId, memberId, amount: 50, operationId };

    const first = await request(app).post('/api/mint').set(authHeader).send(payload);
    const retry = await request(app).post('/api/mint').set(authHeader).send(payload);

    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);
    expect(retry.body.operationId).toBe(first.body.operationId);
    expect(retry.body.transactionHash).toBe(first.body.transactionHash);

    const rows = await db
      .select()
      .from(mintOperations)
      .where(eq(mintOperations.operationId, operationId));

    expect(rows).toHaveLength(1);
  });

  it('flags payload conflicts when the same operation ID is reused with different data', async () => {
    const operationId = 'op-conflict';

    const first = await request(app)
      .post('/api/mint')
      .set(authHeader)
      .send({ cooperativeId, memberId, amount: 10, operationId });

    expect(first.status).toBe(200);

    const conflict = await request(app)
      .post('/api/mint')
      .set(authHeader)
      .send({ cooperativeId, memberId, amount: 999, operationId });

    expect(conflict.status).toBe(409);
    expect(conflict.body.error).toBeDefined();
  });

  it('enforces cooperative-level authorization for status lookups', async () => {
    const operationId = 'op-authz';

    await request(app)
      .post('/api/mint')
      .set(authHeader)
      .send({ cooperativeId, memberId, amount: 5, operationId });

    const res = await request(app)
      .get(`/api/mint/${operationId}`)
      .set({ Authorization: 'Bearer other-coop-token' });

    expect([403, 404]).toContain(res.status);
  });
});
