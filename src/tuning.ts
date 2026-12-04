/**
 * Tunables that shape contention behavior. scripts/bombard.ts imports this
 * module to record the exact configuration in its reports, so it must stay
 * free of side effects (no connections, no env parsing).
 */

export const PG_POOL = {
  max: 50,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
} as const;

export const REDIS_CLIENT = {
  // Connect explicitly at boot so startup fails fast if Redis is unreachable.
  lazyConnect: true,
  connectTimeout: 5_000,
  maxRetriesPerRequest: 3,
  enableReadyCheck: true,
} as const;

export const OPTIMISTIC_RETRY = {
  maxRetries: 15,
  jitterMinMs: 2,
  jitterMaxMs: 5,
} as const;

/** Seat hold length in seconds: Redis gate key TTL and show_seats.locked_until. */
export const SEAT_HOLD_SECONDS = 600;

/** TTL of the Redis idempotency cache (idem:<key>) written after a redis-gate commit. */
export const IDEMPOTENCY_CACHE_SECONDS = 600;
