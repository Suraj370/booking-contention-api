import { Redis } from 'ioredis';
import { config } from '../config.js';
import { logger } from '../logger.js';

export const redis = new Redis(config.REDIS_URL, {
  // Connect explicitly at boot so startup fails fast if Redis is unreachable.
  lazyConnect: true,
  connectTimeout: 5_000,
  maxRetriesPerRequest: 3,
  enableReadyCheck: true,
});

redis.on('error', (err) => {
  logger.error({ err }, 'Redis error');
});
redis.on('reconnecting', (delayMs: number) => {
  logger.warn({ delayMs }, 'Redis reconnecting');
});
