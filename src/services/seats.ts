import type { Pool } from 'pg';
import { SEAT_HOLD_SECONDS, type SeatHolds } from '../cache/seat-holds.js';
import { type Db, PG_LOCK_NOT_AVAILABLE, type Tx, createDb, isPgError } from '../db/query.js';
import { AppError } from '../errors.js';
import { logger } from '../logger.js';
import type { SeatLockInput, SeatStrategy } from '../schemas/booking.js';
import { type Booking, type BookingOutcome, BookingRejection, insertBooking, withIdempotency } from './bookings.js';

// A seat can be taken if it is free or its previous hold has lapsed.
const SEAT_IS_TAKEABLE = `(status = 'AVAILABLE' OR (status = 'LOCKED' AND locked_until < NOW()))`;

// Seat ids sort in JS by UTF-16 code unit; COLLATE "C" makes PostgreSQL agree,
// so row locks are always taken in the same order as the application's.
const SEAT_ORDER = 'seat_id COLLATE "C"';

/** Metric label for a seat strategy, e.g. "seats/redis-gate". */
export const seatStrategyLabel = (strategy: SeatStrategy) => `seats/${strategy}`;

interface SeatDeps {
  db: Db;
  seatHolds: SeatHolds;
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
  const { showId, userId, seatIds } = input;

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
        [showId, seatId, versions.get(seatId), userId, SEAT_HOLD_SECONDS],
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
  const { showId, userId, seatIds } = input;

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
      [showId, seatIds, userId, SEAT_HOLD_SECONDS],
    );
    if (updated.rowCount !== seatIds.length) {
      throw seatsUnavailable(missingFrom(seatIds, updated.rows.map((r) => r.seat_id)));
    }
    return recordHold(tx, input);
  });
}

/**
 * Redis gate: claim every seat key atomically in Redis first, so losers are
 * turned away without touching PostgreSQL. Only the gate winner runs the
 * database update; if that fails, its Redis keys are released.
 */
async function lockRedisGate({ db, seatHolds }: SeatDeps, input: SeatLockInput): Promise<Booking> {
  const { showId, userId, seatIds } = input;

  const gate = await seatHolds.acquire(showId, seatIds);
  if (!gate.ok) {
    throw new BookingRejection('contention', 'SEAT_HELD', `Seat ${gate.heldSeatId} is held by another request.`, {
      seatId: gate.heldSeatId,
    });
  }

  try {
    return await db.transaction(async (tx) => {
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
        [showId, seatIds, userId, SEAT_HOLD_SECONDS],
      );
      if (updated.rowCount !== seatIds.length) {
        // Missing or not takeable (e.g. held via another strategy).
        throw seatsUnavailable(missingFrom(seatIds, updated.rows.map((r) => r.seat_id)));
      }
      return recordHold(tx, input);
    });
  } catch (err) {
    try {
      await seatHolds.release(gate.hold);
    } catch (releaseErr) {
      // Keys still expire after SEAT_HOLD_SECONDS; until then the gate blocks these seats.
      logger.error({ err: releaseErr, keys: gate.hold.keys }, 'failed to release Redis seat holds');
    }
    throw err;
  }
}

const STRATEGIES: Record<SeatStrategy, (deps: SeatDeps, input: SeatLockInput) => Promise<Booking>> = {
  optimistic: lockOptimistic,
  'pessimistic-nowait': lockPessimisticNowait,
  'redis-gate': lockRedisGate,
};

export function lockSeats(
  { pool, seatHolds }: { pool: Pool; seatHolds: SeatHolds },
  strategy: SeatStrategy,
  input: SeatLockInput,
): Promise<BookingOutcome> {
  const db = createDb(pool, seatStrategyLabel(strategy));
  return withIdempotency(db, input, () => STRATEGIES[strategy]({ db, seatHolds }, input));
}
