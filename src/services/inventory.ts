import { setTimeout as sleep } from 'node:timers/promises';
import type { Pool } from 'pg';
import { type Db, createDb } from '../db/query.js';
import { AppError } from '../errors.js';
import { bookingRetriesTotal } from '../metrics.js';
import type { InventoryBookingInput, InventoryStrategy } from '../schemas/booking.js';
import { OPTIMISTIC_RETRY } from '../tuning.js';
import {
  type Booking,
  type BookingOutcome,
  BookingRejection,
  GA_SEAT_IDS,
  insertBooking,
  withIdempotency,
} from './bookings.js';

const { maxRetries: OPTIMISTIC_MAX_RETRIES, jitterMinMs, jitterMaxMs } = OPTIMISTIC_RETRY;

export interface InventoryBookingResult extends BookingOutcome {
  /** Optimistic only: how many read-then-update attempts the booking took. */
  attempts?: number;
}

/** Metric label for a GA strategy, e.g. "inventory/optimistic". */
export const inventoryStrategyLabel = (strategy: InventoryStrategy) => `inventory/${strategy}`;

function showNotFound(showId: number): AppError {
  return new AppError(404, 'SHOW_NOT_FOUND', `Show ${showId} has no inventory.`);
}

function soldOut(showId: number): BookingRejection {
  return new BookingRejection('sold_out', 'SOLD_OUT', `Show ${showId} is sold out.`);
}

/** Signals a lost version race inside a transaction so it rolls back and the loop retries. */
const VERSION_CONFLICT = Symbol('VERSION_CONFLICT');

/**
 * Optimistic concurrency: read without locking, then update only if the row
 * still has the version we read. Losers retry with jitter; nobody ever waits
 * on a row lock longer than one competing UPDATE.
 */
async function bookOptimistic(db: Db, input: InventoryBookingInput): Promise<{ booking: Booking; attempts: number }> {
  const { showId, userId, idempotencyKey } = input;

  for (let retries = 0; ; retries++) {
    const { rows } = await db.query<{ available_seats: number; version: number }>(
      'SELECT available_seats, version FROM show_inventory WHERE show_id = $1',
      [showId],
    );
    const inventory = rows[0];
    if (!inventory) throw showNotFound(showId);
    if (inventory.available_seats <= 0) throw soldOut(showId);

    const booking = await db
      .transaction(async (tx) => {
        const updated = await tx.query(
          `UPDATE show_inventory
              SET available_seats = available_seats - 1, version = version + 1
            WHERE show_id = $1 AND version = $2 AND available_seats > 0`,
          [showId, inventory.version],
        );
        if (updated.rowCount === 0) throw VERSION_CONFLICT;
        return insertBooking(tx, { idempotencyKey, showId, userId, seatIds: GA_SEAT_IDS, status: 'CONFIRMED' });
      })
      .catch((err: unknown) => {
        if (err === VERSION_CONFLICT) return undefined;
        throw err;
      });

    if (booking) return { booking, attempts: retries + 1 };

    if (retries >= OPTIMISTIC_MAX_RETRIES) {
      throw new BookingRejection(
        'contention',
        'CONTENTION_RETRIES_EXHAUSTED',
        `Inventory for show ${showId} changed on every attempt (${retries + 1} tries). Retry later.`,
      );
    }
    bookingRetriesTotal.inc({ strategy: inventoryStrategyLabel('optimistic') });
    await sleep(jitterMinMs + Math.random() * (jitterMaxMs - jitterMinMs));
  }
}

/**
 * Pessimistic: lock the inventory row for the whole transaction. Concurrent
 * buyers queue on the row lock and are served one at a time, so there are no
 * retries, but throughput is bounded by how fast each holder commits.
 */
function bookPessimistic(db: Db, input: InventoryBookingInput): Promise<Booking> {
  const { showId, userId, idempotencyKey } = input;

  return db.transaction(async (tx) => {
    const { rows } = await tx.query<{ available_seats: number }>(
      'SELECT available_seats FROM show_inventory WHERE show_id = $1 FOR UPDATE',
      [showId],
    );
    const inventory = rows[0];
    if (!inventory) throw showNotFound(showId);
    if (inventory.available_seats <= 0) throw soldOut(showId); // rolls back, releasing the lock

    // version is bumped too, so optimistic readers notice this write.
    await tx.query(
      'UPDATE show_inventory SET available_seats = available_seats - 1, version = version + 1 WHERE show_id = $1',
      [showId],
    );
    return insertBooking(tx, { idempotencyKey, showId, userId, seatIds: GA_SEAT_IDS, status: 'CONFIRMED' });
  });
}

export async function bookInventory(
  pool: Pool,
  strategy: InventoryStrategy,
  input: InventoryBookingInput,
): Promise<InventoryBookingResult> {
  const db = createDb(pool, inventoryStrategyLabel(strategy));
  let attempts: number | undefined;
  const outcome = await withIdempotency(db, { ...input, seatIds: GA_SEAT_IDS }, async () => {
    if (strategy === 'pessimistic') return bookPessimistic(db, input);
    const result = await bookOptimistic(db, input);
    attempts = result.attempts;
    return result.booking;
  });
  return attempts === undefined ? outcome : { ...outcome, attempts };
}
