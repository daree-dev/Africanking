import { Router, Request, Response } from 'express';
import { Pool } from 'pg';

const DEFAULT_TIMEOUT_MS = 2000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function checkDatabase(pool: Pool | undefined, timeoutMs: number): Promise<boolean> {
  if (!pool) return false;
  try {
    await withTimeout(pool.query('SELECT 1'), timeoutMs);
    return true;
  } catch {
    return false;
  }
}

async function checkStellar(timeoutMs: number): Promise<boolean> {
  const horizonUrl = process.env.STELLAR_HORIZON_URL;
  if (!horizonUrl) return false;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${horizonUrl.replace(/\/$/, '')}/health`, {
        method: 'GET',
        signal: controller.signal,
      });
      return res.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

async function checkOptionalIntegrations(timeoutMs: number): Promise<Record<string, 'ok' | 'degraded'>> {
  const results: Record<string, 'ok' | 'degraded'> = {};
  const optionalChecks: Array<{ name: string; urlEnv: string }> = [
    { name: 'notifications', urlEnv: 'NOTIFICATIONS_SERVICE_URL' },
    { name: 'analytics', urlEnv: 'ANALYTICS_SERVICE_URL' },
  ];

  await Promise.all(
    optionalChecks.map(async ({ name, urlEnv }) => {
      const url = process.env[urlEnv];
      if (!url) {
        results[name] = 'degraded';
        return;
      }
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const res = await fetch(`${url.replace(/\/$/, '')}/health`, {
            method: 'GET',
            signal: controller.signal,
          });
          results[name] = res.ok ? 'ok' : 'degraded';
        } finally {
          clearTimeout(timer);
        }
      } catch {
        results[name] = 'degraded';
      }
    }),
  );

  return results;
}

export function createHealthRouter(pool?: Pool): Router {
  const router = Router();
  const timeoutMs = Number(process.env.HEALTH_CHECK_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;

  router.get('/health/live', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'alive' });
  });

  router.get('/health/ready', async (_req: Request, res: Response) => {
    const [database, stellar] = await Promise.all([
      checkDatabase(pool, timeoutMs),
      checkStellar(timeoutMs),
    ]);

    const ready = database && stellar;
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not_ready',
      dependencies: {
        database: database ? 'ok' : 'unavailable',
        stellar: stellar ? 'ok' : 'unavailable',
      },
    });
  });

  router.get('/health/optional', async (_req: Request, res: Response) => {
    const integrations = await checkOptionalIntegrations(timeoutMs);
    const degraded = Object.values(integrations).some((s) => s !== 'ok');
    res.status(200).json({
      status: degraded ? 'degraded' : 'ok',
      integrations,
    });
  });

  return router;
}

export default createHealthRouter;
