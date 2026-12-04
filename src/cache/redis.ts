import { Redis } from 'ioredis';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { REDIS_CLIENT } from '../tuning.js';

export const redis = new Redis(config.REDIS_URL, { ...REDIS_CLIENT });

redis.on('error', (err) => {
  logger.error({ err }, 'Redis error');
});
redis.on('reconnecting', (delayMs: number) => {
  logger.warn({ delayMs }, 'Redis reconnecting');
});
