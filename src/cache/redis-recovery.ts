import type { Redis } from 'ioredis';
import { logger } from '../logger.js';
import type { Booking } from '../services/bookings.js';
import type { IdempotencyCache } from './idempotency-cache.js';
import type { SeatHold, SeatHolds } from './seat-holds.js';

/**
 * Repairs the Redis side of redis-gate after a failure. When Redis can't take
 * a write, two kinds would otherwise be lost, each leaving a stale answer:
 *
 *  - a hold release: the orphaned hold makes the gate refuse the seat with
 *    SEAT_HELD until the key expires, even after PostgreSQL has moved on;
 *  - the idem:<key> entry of a booking committed via the PostgreSQL fallback:
 *    without it, that client's retry can find the seat held (by an orphan, or
 *    by anyone) and be told 409 instead of getting its own booking back.
 *
 * Each write is tried at once if the client is connected (Redis runs one
 * connection's commands in order, so a release sent behind a timed-out
 * acquire still lands after it), and otherwise queued and replayed on the
 * next 'ready' event. The queues are per process and capped; if the process
 * dies or a queue overflows, the stale state still clears when the hold keys
 * expire (lockTtlSeconds).
 */
export interface RedisRecovery {
  releaseHold(hold: SeatHold): void;
  cacheBooking(booking: Booking): void;
  /** Writes waiting for Redis (for tests and diagnostics). */
  pending(): { releases: number; cacheWrites: number };
}

const MAX_PENDING = 10_000;

function enqueue<V>(queue: Map<string, V>, key: string, value: V, what: string): void {
  queue.delete(key); // re-insert at the end so eviction drops the oldest
  queue.set(key, value);
  if (queue.size > MAX_PENDING) {
    const oldest = queue.keys().next().value!;
    queue.delete(oldest);
    logger.warn({ what, dropped: oldest }, 'Redis recovery queue full; dropping oldest entry');
  }
}

const holdId = (hold: SeatHold) => `${hold.token}|${hold.keys.join(',')}`;

export function createRedisRecovery(redis: Redis, seatHolds: SeatHolds, idempotencyCache: IdempotencyCache): RedisRecovery {
  const releases = new Map<string, SeatHold>();
  const cacheWrites = new Map<string, Booking>();

  // Each attempt issues its Redis command synchronously, so writes replayed
  // on 'ready' reach Redis ahead of any request that arrives afterwards.
  function attemptRelease(hold: SeatHold): void {
    seatHolds.release(hold).catch((err: unknown) => {
      logger.warn({ err, keys: hold.keys }, 'seat hold release failed; will retry when Redis reconnects');
      enqueue(releases, holdId(hold), hold, 'release');
    });
  }

  function attemptCacheWrite(booking: Booking): void {
    void idempotencyCache.set(booking).then((written) => {
      if (!written) enqueue(cacheWrites, booking.idempotencyKey, booking, 'cacheWrite');
    });
  }

  redis.on('ready', () => {
    if (releases.size === 0 && cacheWrites.size === 0) return;
    const holds = [...releases.values()];
    const bookings = [...cacheWrites.values()];
    releases.clear();
    cacheWrites.clear();
    logger.info({ releases: holds.length, cacheWrites: bookings.length }, 'Redis is back: replaying deferred writes');
    holds.forEach(attemptRelease);
    bookings.forEach(attemptCacheWrite);
  });

  return {
    releaseHold(hold) {
      if (redis.status === 'ready') attemptRelease(hold);
      else enqueue(releases, holdId(hold), hold, 'release');
    },
    cacheBooking(booking) {
      if (redis.status === 'ready') attemptCacheWrite(booking);
      else enqueue(cacheWrites, booking.idempotencyKey, booking, 'cacheWrite');
    },
    pending() {
      return { releases: releases.size, cacheWrites: cacheWrites.size };
    },
  };
}
