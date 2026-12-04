import type { Pool } from 'pg';
import { CacheUnavailableError } from '../cache/errors.js';
import type { IdempotencyCache } from '../cache/idempotency-cache.js';
import type { RedisRecovery } from '../cache/redis-recovery.js';
import { type AcquireResult, type SeatHolds, seatHoldKey } from '../cache/seat-holds.js';
import { type Db, PG_LOCK_NOT_AVAILABLE, type Tx, createDb, isPgError } from '../db/query.js';
import { AppError } from '../errors.js';
import { logger } from '../logger.js';
import { redisGateFallbacksTotal } from '../metrics.js';
import type { SeatLockInput, SeatStrategy } from '../schemas/booking.js';
import {
  type Booking,
  type BookingOutcome,
  BookingRejection,
  assertSameRequest,
  findByIdempotencyKey,
  insertBooking,
  withIdempotency,
} from './bookings.js';

// A seat can be taken if it is free or its previous hold has lapsed.
const SEAT_IS_TAKEABLE = `(status = 'AVAILABLE' OR (status = 'LOCKED' AND locked_until < NOW()))`;

// Seat ids sort in JS by UTF-16 code unit; COLLATE "C" makes PostgreSQL agree,
// so row locks are always taken in the same order as the application's.
const SEAT_ORDER = 'seat_id COLLATE "C"';

/** Metric label for a seat strategy, e.g. "seats/redis-gate". */
export const seatStrategyLabel = (strategy: SeatStrategy) => `seats/${strategy}`;

interface SeatDeps {
  db: Db;
}

function seatsNotFound(showId: number, missing: string[]): AppError {
  return new AppError(404, 'SEATS_NOT_FOUND', `Seats not found for show ${showId}.`, { seatIds: missing });
}

function seatsUnavailable(unavailable: string[]): BookingRejection {
  return new BookingRejection('sold_out', 'SEATS_UNAVAILABLE', 'One or more seats are already held or booked.', {
    seatIds: unavailable,
  });
}

function missingFrom(requested: string[], found: Iterable<string>): string[] {
  const seen = new Set(found);
  return requested.filter((id) => !seen.has(id));
}

function recordHold(tx: Tx, input: SeatLockInput): Promise<Booking> {
  return insertBooking(tx, { ...input, status: 'HELD' });
}

/**
 * Optimistic: read versions without locks, then claim each seat (in canonical
 * order) only if its version is unchanged. Any miss means another request got
 * there first: roll back everything and report 409.
 */
async function lockOptimistic({ db }: SeatDeps, input: SeatLockInput): Promise<Booking> {
  const { showId, userId, seatIds, lockTtlSeconds } = input;

  const { rows } = await db.query<{ seat_id: string; version: number; takeable: boolean }>(
    `SELECT seat_id, version, ${SEAT_IS_TAKEABLE} AS takeable
       FROM show_seats
      WHERE show_id = $1 AND seat_id = ANY($2::text[])`,
    [showId, seatIds],
  );
  const missing = missingFrom(seatIds, rows.map((r) => r.seat_id));
  if (missing.length > 0) throw seatsNotFound(showId, missing);
  const taken = rows.filter((r) => !r.takeable).map((r) => r.seat_id);
  if (taken.length > 0) throw seatsUnavailable(taken.sort());

  const versions = new Map(rows.map((r) => [r.seat_id, r.version]));

  return db.transaction(async (tx) => {
    for (const seatId of seatIds) {
      const updated = await tx.query(
        `UPDATE show_seats
            SET status = 'LOCKED', locked_by = $4,
                locked_until = NOW() + $5 * INTERVAL '1 second',
                version = version + 1
          WHERE show_id = $1 AND seat_id = $2 AND version = $3 AND ${SEAT_IS_TAKEABLE}`,
        [showId, seatId, versions.get(seatId), userId, lockTtlSeconds],
      );
      if (updated.rowCount === 0) {
        throw new BookingRejection('contention', 'SEAT_VERSION_CONFLICT', `Seat ${seatId} changed while locking. Retry.`, {
          seatId,
        });
      }
    }
    return recordHold(tx, input);
  });
}

/**
 * Pessimistic with NOWAIT: lock all requested rows in canonical order, but
 * fail immediately (55P03) instead of queueing behind another transaction.
 */
function lockPessimisticNowait({ db }: SeatDeps, input: SeatLockInput): Promise<Booking> {
  const { showId, userId, seatIds, lockTtlSeconds } = input;

  return db.transaction(async (tx) => {
    let locked;
    try {
      locked = await tx.query<{ seat_id: string; status: string; locked_until: Date | null }>(
        `SELECT seat_id, status, locked_until
           FROM show_seats
          WHERE show_id = $1 AND seat_id = ANY($2::text[])
          ORDER BY ${SEAT_ORDER}
          FOR UPDATE NOWAIT`,
        [showId, seatIds],
      );
    } catch (err) {
      if (isPgError(err, PG_LOCK_NOT_AVAILABLE)) {
        throw new BookingRejection('contention', 'SEAT_LOCKED', 'Seats are being booked by another request. Retry shortly.', {
          sqlState: PG_LOCK_NOT_AVAILABLE,
        });
      }
      throw err;
    }

    const missing = missingFrom(seatIds, locked.rows.map((r) => r.seat_id));
    if (missing.length > 0) throw seatsNotFound(showId, missing);

    // Rows are locked, so this conditional update cannot race; it lets the
    // database clock decide whether earlier holds have expired.
    const updated = await tx.query<{ seat_id: string }>(
      `UPDATE show_seats
          SET status = 'LOCKED', locked_by = $3,
              locked_until = NOW() + $4 * INTERVAL '1 second',
              version = version + 1
        WHERE show_id = $1 AND seat_id = ANY($2::text[]) AND ${SEAT_IS_TAKEABLE}
        RETURNING seat_id`,
      [showId, seatIds, userId, lockTtlSeconds],
    );
    if (updated.rowCount !== seatIds.length) {
      throw seatsUnavailable(missingFrom(seatIds, updated.rows.map((r) => r.seat_id)));
    }
    return recordHold(tx, input);
  });
}

export interface RedisGateDeps {
  seatHolds: SeatHolds;
  idempotencyCache: IdempotencyCache;
  redisRecovery: RedisRecovery;
}

/** The conditional seat update + booking insert, run only by the gate winner. */
function claimSeatsInDb(db: Db, input: SeatLockInput): Promise<Booking> {
  const { showId, userId, seatIds, lockTtlSeconds } = input;
  return db.transaction(async (tx) => {
    // The CTE takes row locks in canonical order, so this cannot deadlock
    // with other strategies writing the same seats concurrently.
    const updated = await tx.query<{ seat_id: string }>(
      `WITH target AS (
         SELECT seat_id FROM show_seats
          WHERE show_id = $1 AND seat_id = ANY($2::text[])
          ORDER BY ${SEAT_ORDER}
          FOR UPDATE
       )
       UPDATE show_seats s
          SET status = 'LOCKED', locked_by = $3,
              locked_until = NOW() + $4 * INTERVAL '1 second',
              version = s.version + 1
         FROM target t
        WHERE s.show_id = $1 AND s.seat_id = t.seat_id
          AND (s.status = 'AVAILABLE' OR (s.status = 'LOCKED' AND s.locked_until < NOW()))
        RETURNING s.seat_id`,
      [showId, seatIds, userId, lockTtlSeconds],
    );
    if (updated.rowCount !== seatIds.length) {
      // Missing or not takeable (e.g. held via another strategy).
      throw seatsUnavailable(missingFrom(seatIds, updated.rows.map((r) => r.seat_id)));
    }
    return recordHold(tx, input);
  });
}

// One warning per interval is enough to page someone; the counter has the rate.
const FALLBACK_LOG_INTERVAL_MS = 10_000;
let lastFallbackLogAt = 0;

/**
 * Layer 2 of redis-gate, used while Redis cannot answer: the pessimistic
 * NOWAIT path. Row locks keep it correct on their own (one winner, no double
 * booking, canonical lock order so no deadlocks against gate winners), and
 * NOWAIT stops losers from queueing on a hot row and draining the pool, so
 * they still get a fast 409. Redis writes (cache entry, release of a hold
 * that may have been taken) go through redisRecovery, which replays them
 * once Redis is back.
 */
async function lockViaPostgres(
  { db, redisRecovery }: { db: Db; redisRecovery: RedisRecovery },
  input: SeatLockInput,
  cause: CacheUnavailableError,
): Promise<BookingOutcome> {
  redisGateFallbacksTotal.inc({ operation: cause.operation });
  const now = Date.now();
  if (now - lastFallbackLogAt >= FALLBACK_LOG_INTERVAL_MS) {
    lastFallbackLogAt = now;
    logger.warn({ err: cause, operation: cause.operation }, 'Redis unavailable: redis-gate falling back to PostgreSQL');
  }

  let outcome: BookingOutcome;
  try {
    outcome = await withIdempotency(db, input, () => lockPessimisticNowait({ db }, input));
  } catch (err) {
    if (cause.operation === 'acquire_seat_holds') {
      // The acquire may have run with its reply lost, leaving holds owned by
      // this request. It lost in PostgreSQL, so they must not block the seats.
      const keys = input.seatIds.map((id) => seatHoldKey(input.showId, id));
      redisRecovery.releaseHold({ keys, token: input.idempotencyKey });
    }
    throw err;
  }
  // Retries must find this booking in Redis, as they would after a gate win.
  redisRecovery.cacheBooking(outcome.booking);
  return outcome;
}

/**
 * Redis gate: everything that can be answered from Redis is, so rejected
 * requests never reach PostgreSQL.
 *
 *  1. idem:<key> cache hit  -> replay the committed booking (0 DB queries)
 *  2. seat locks held by another request -> 409 SEAT_HELD (0 DB queries)
 *  3. gate won -> PostgreSQL idempotency check + conditional UPDATE + INSERT,
 *     then cache the result so retries take path 1
 *  4. Redis cannot answer (down, reconnecting, timed out) -> lockViaPostgres
 *
 * Each hold key stores the request's idempotency key as its owner. If a
 * retry finds its own hold but no cache entry (the cache write failed or was
 * evicted), it asks PostgreSQL instead of wrongly reporting SEAT_HELD. The
 * UNIQUE idempotency_key constraint keeps this correct even if Redis loses
 * every key.
 */
async function lockRedisGate(deps: RedisGateDeps & { db: Db }, input: SeatLockInput): Promise<BookingOutcome> {
  const { db, seatHolds, idempotencyCache, redisRecovery } = deps;
  const { idempotencyKey, showId, seatIds, lockTtlSeconds } = input;

  let cached: Booking | undefined;
  try {
    cached = await idempotencyCache.get(idempotencyKey);
  } catch (err) {
    if (err instanceof CacheUnavailableError) return lockViaPostgres(deps, input, err);
    throw err;
  }
  if (cached) return { booking: assertSameRequest(cached, input), replayed: true };

  let gate: AcquireResult;
  try {
    gate = await seatHolds.acquire(showId, seatIds, idempotencyKey, lockTtlSeconds);
  } catch (err) {
    // If the script ran but its reply was lost, our keys may exist:
    // lockViaPostgres releases them if this request loses.
    if (err instanceof CacheUnavailableError) return lockViaPostgres(deps, input, err);
    throw err;
  }
  if (!gate.ok) {
    if (gate.heldBy === idempotencyKey) {
      // Our own hold: an earlier attempt with this key committed or is in flight.
      const existing = await findByIdempotencyKey(db, idempotencyKey);
      if (existing) {
        redisRecovery.cacheBooking(existing);
        return { booking: assertSameRequest(existing, input), replayed: true };
      }
      throw new BookingRejection('contention', 'REQUEST_IN_PROGRESS',
        'A request with this idempotency key is still being processed. Retry shortly.');
    }
    throw new BookingRejection('contention', 'SEAT_HELD', `Seat ${gate.heldSeatId} is held by another request.`, {
      seatId: gate.heldSeatId,
    });
  }

  let outcome: BookingOutcome;
  try {
    outcome = await withIdempotency(db, input, () => claimSeatsInDb(db, input));
  } catch (err) {
    redisRecovery.releaseHold(gate.hold);
    throw err;
  }
  if (outcome.replayed) {
    // PostgreSQL already had this key (Redis lost it): the holds we just took
    // belong to no new booking, so free them instead of blocking the seats.
    redisRecovery.releaseHold(gate.hold);
  }
  redisRecovery.cacheBooking(outcome.booking);
  return outcome;
}

type DbStrategy = Exclude<SeatStrategy, 'redis-gate'>;

const DB_STRATEGIES: Record<DbStrategy, (deps: { db: Db }, input: SeatLockInput) => Promise<Booking>> = {
  optimistic: lockOptimistic,
  'pessimistic-nowait': lockPessimisticNowait,
};

export function lockSeats(
  { pool, ...gate }: RedisGateDeps & { pool: Pool },
  strategy: SeatStrategy,
  input: SeatLockInput,
): Promise<BookingOutcome> {
  const db = createDb(pool, seatStrategyLabel(strategy));
  if (strategy === 'redis-gate') return lockRedisGate({ db, ...gate }, input);
  return withIdempotency(db, input, () => DB_STRATEGIES[strategy]({ db }, input));
}
