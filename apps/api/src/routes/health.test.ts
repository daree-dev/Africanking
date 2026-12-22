import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';

const checkDatabaseMock = vi.fn();
const checkStellarMock = vi.fn();
const checkOptionalIntegrationsMock = vi.fn();

vi.mock('../services/health', () => ({
  checkDatabase: (...args: unknown[]) => checkDatabaseMock(...args),
  checkStellar: (...args: unknown[]) => checkStellarMock(...args),
  checkOptionalIntegrations: (...args: unknown[]) => checkOptionalIntegrationsMock(...args),
}));

import { createApp } from '../app';

describe('health routes', () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    checkDatabaseMock.mockReset();
    checkStellarMock.mockReset();
    checkOptionalIntegrationsMock.mockReset();
    checkOptionalIntegrationsMock.mockResolvedValue({ status: 'ok', integrations: {} });
    app = createApp();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('GET /health/live', () => {
    it('returns alive status without dependency details', async () => {
      const res = await request(app).get('/health/live');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'alive' });
      expect(JSON.stringify(res.body)).not.toMatch(/database|stellar|url|secret|password/i);
    });

    it('does not invoke dependency checks', async () => {
      await request(app).get('/health/live');

      expect(checkDatabaseMock).not.toHaveBeenCalled();
      expect(checkStellarMock).not.toHaveBeenCalled();
    });
  });

  describe('GET /health/ready', () => {
    it('returns ready when mandatory dependencies are healthy', async () => {
      checkDatabaseMock.mockResolvedValue({ status: 'ok' });
      checkStellarMock.mockResolvedValue({ status: 'ok' });

      const res = await request(app).get('/health/ready');

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ready');
      expect(res.body.dependencies.database.status).toBe('ok');
      expect(res.body.dependencies.stellar.status).toBe('ok');
    });

    it('returns not ready when a mandatory dependency fails', async () => {
      checkDatabaseMock.mockResolvedValue({ status: 'error' });
      checkStellarMock.mockResolvedValue({ status: 'ok' });

      const res = await request(app).get('/health/ready');

      expect(res.status).toBe(503);
      expect(res.body.status).toBe('not_ready');
      expect(res.body.dependencies.database.status).toBe('error');
    });

    it('returns not ready when a mandatory dependency times out', async () => {
      checkDatabaseMock.mockResolvedValue({ status: 'timeout' });
      checkStellarMock.mockResolvedValue({ status: 'ok' });

      const res = await request(app).get('/health/ready');

      expect(res.status).toBe(503);
      expect(res.body.status).toBe('not_ready');
      expect(res.body.dependencies.database.status).toBe('timeout');
    });

    it('reports optional integration degradation separately from readiness', async () => {
      checkDatabaseMock.mockResolvedValue({ status: 'ok' });
      checkStellarMock.mockResolvedValue({ status: 'ok' });
      checkOptionalIntegrationsMock.mockResolvedValue({
        status: 'degraded',
        integrations: { notifications: { status: 'error' } },
      });

      const res = await request(app).get('/health/ready');

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ready');
      expect(res.body.optional.status).toBe('degraded');
      expect(res.body.optional.integrations.notifications.status).toBe('error');
    });

    it('does not expose secrets or internal dependency URLs', async () => {
      checkDatabaseMock.mockResolvedValue({
        status: 'error',
        url: 'postgres://user:secret@internal-db:5432/app',
        password: 'secret',
      });
      checkStellarMock.mockResolvedValue({
        status: 'error',
        url: 'https://horizon.internal.example.com',
        secret: 'stellar-secret',
      });

      const res = await request(app).get('/health/ready');
      const serialized = JSON.stringify(res.body);

      expect(res.status).toBe(503);
      expect(serialized).not.toMatch(/postgres:\/\/|internal-db|horizon\.internal|secret|password/i);
    });
  });
});
