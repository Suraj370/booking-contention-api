import type { Redis } from 'ioredis';
import { z } from 'zod';
import { AppError } from '../errors.js';
import { logger } from '../logger.js';
import type { Booking } from '../services/bookings.js';
import { IDEMPOTENCY_CACHE_SECONDS } from '../tuning.js';

/**
 * Redis copy of committed redis-gate bookings, keyed idem:<idempotencyKey>, so
 * client retries are answered without touching PostgreSQL. PostgreSQL (the
 * UNIQUE idempotency_key) stays the source of truth: a miss here just falls
 * through to the database path.
 */
export interface IdempotencyCache {
  get(idempotencyKey: string): Promise<Booking | undefined>;
  /** Best effort: a failed write is logged, never surfaced to the client. */
  set(booking: Booking): Promise<void>;
  /** Removes every idem:* entry (used when bookings are truncated). */
  flushAll(): Promise<number>;
}

const PREFIX = 'idem:';

const CachedBooking = z.object({
  id: z.string(),
  idempotencyKey: z.string(),
  showId: z.number(),
  userId: z.string(),
  seatIds: z.array(z.string()),
  status: z.enum(['CONFIRMED', 'HELD']),
  createdAt: z.iso.datetime().transform((s) => new Date(s)),
});

export function createIdempotencyCache(redis: Redis): IdempotencyCache {
  return {
    async get(idempotencyKey) {
      let raw: string | null;
      try {
        raw = await redis.get(PREFIX + idempotencyKey);
      } catch (err) {
        throw new AppError(503, 'CACHE_UNAVAILABLE', 'Seat hold service unavailable. Retry shortly.', undefined, {
          cause: err,
        });
      }
      if (raw === null) return undefined;
      try {
        return CachedBooking.parse(JSON.parse(raw));
      } catch (err) {
        // Corrupt or outdated entry: ignore it and let PostgreSQL answer.
        logger.warn({ err, idempotencyKey }, 'discarding unreadable idempotency cache entry');
        return undefined;
      }
    },

    async set(booking) {
      try {
        await redis.set(PREFIX + booking.idempotencyKey, JSON.stringify(booking), 'EX', IDEMPOTENCY_CACHE_SECONDS);
      } catch (err) {
        logger.warn({ err, idempotencyKey: booking.idempotencyKey }, 'failed to cache idempotent booking');
      }
    },

    async flushAll() {
      let removed = 0;
      const stream = redis.scanStream({ match: `${PREFIX}*`, count: 500 });
      for await (const batch of stream as AsyncIterable<string[]>) {
        if (batch.length > 0) removed += await redis.unlink(...batch);
      }
      return removed;
    },
  };
}
