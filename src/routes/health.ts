import { Router } from 'express';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { Logger } from 'pino';

export interface HealthDeps {
  pool: Pool;
  redis: Redis;
  isShuttingDown: () => boolean;
}

type ProbeResult = 'up' | 'down';

// Kept below typical load-balancer probe timeouts so we answer 503 rather than hang.
const PROBE_TIMEOUT_MS = 3_000;

async function probe(name: string, check: () => Promise<unknown>, log: Logger): Promise<ProbeResult> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${name} probe timed out`)), PROBE_TIMEOUT_MS);
  });
  try {
    await Promise.race([check(), timeout]);
    return 'up';
  } catch (err) {
    log.warn({ err, dependency: name }, 'health probe failed');
    return 'down';
  } finally {
    clearTimeout(timer);
  }
}

export function healthRouter({ pool, redis, isShuttingDown }: HealthDeps): Router {
  const router = Router();

  router.get('/health', async (req, res) => {
    // Fail fast while draining so the load balancer stops routing here.
    if (isShuttingDown()) {
      res.status(503).json({ status: 'shutting_down' });
      return;
    }

    const [postgres, redisStatus] = await Promise.all([
      probe('postgres', () => pool.query('SELECT 1'), req.log),
      probe('redis', () => redis.ping(), req.log),
    ]);
    const healthy = postgres === 'up' && redisStatus === 'up';

    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'unavailable',
      uptimeSeconds: Math.round(process.uptime()),
      checks: { postgres, redis: redisStatus },
    });
  });

  return router;
}
