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
  // While Redis is down, fail commands at once instead of queueing them until
  // it returns, and cap how long a hung Redis can stall a request. Either
  // failure sends redis-gate to its PostgreSQL fallback.
  enableOfflineQueue: false,
  commandTimeout: 1_000,
} as const;

export const OPTIMISTIC_RETRY = {
  maxRetries: 15,
  jitterMinMs: 2,
  jitterMaxMs: 5,
} as const;

/**
 * Default seat hold length in seconds: Redis gate key TTL and
 * show_seats.locked_until. Also the longest hold a client may request.
 */
export const SEAT_HOLD_SECONDS = 600;

/**
 * Shortest hold a client may request via lockTtlSeconds in production.
 * Outside production the floor is 1 second, so tests can watch holds expire.
 */
export const SEAT_HOLD_MIN_SECONDS_PRODUCTION = 60;

/** TTL of the Redis idempotency cache (idem:<key>) written after a redis-gate commit. */
export const IDEMPOTENCY_CACHE_SECONDS = 600;
