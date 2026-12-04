import type { Pool } from 'pg';
import type { IdempotencyCache } from '../cache/idempotency-cache.js';
import type { SeatHolds } from '../cache/seat-holds.js';
import { createDb } from '../db/query.js';

export const DEMO_SHOW_ID = 1;
const DEMO_GA_SEATS = 50;

export interface ResetResult {
  showId: number;
  availableSeats: number;
  seatsSeeded: number;
  redisKeysFlushed: number;
  idempotencyKeysFlushed: number;
}

/**
 * Restores the demo fixture: show 1 with 50 GA seats and assigned seats A1-J10.
 * Prometheus counters are deliberately not reset: they are monotonic, and
 * rate()/increase() over the test window is the way to read them.
 */
export async function resetDemoState(
  pool: Pool,
  seatHolds: SeatHolds,
  idempotencyCache: IdempotencyCache,
): Promise<ResetResult> {
  const db = createDb(pool, 'admin');
  const seatsSeeded = await db.transaction(async (tx) => {
    await tx.query('TRUNCATE bookings');
    await tx.query(
      `INSERT INTO show_inventory (show_id, available_seats, version) VALUES ($1, $2, 1)
       ON CONFLICT (show_id) DO UPDATE SET available_seats = EXCLUDED.available_seats, version = 1`,
      [DEMO_SHOW_ID, DEMO_GA_SEATS],
    );
    await tx.query('DELETE FROM show_seats WHERE show_id = $1', [DEMO_SHOW_ID]);
    // Rows A-J x seats 1-10 -> A1 ... J10.
    const seeded = await tx.query(
      `INSERT INTO show_seats (show_id, seat_id)
       SELECT $1, chr(64 + r) || n
         FROM generate_series(1, 10) AS r, generate_series(1, 10) AS n`,
      [DEMO_SHOW_ID],
    );
    return seeded.rowCount ?? 0;
  });

  const redisKeysFlushed = await seatHolds.flushShow(DEMO_SHOW_ID);
  // Bookings were truncated, so cached replays would point at rows that no longer exist.
  const idempotencyKeysFlushed = await idempotencyCache.flushAll();
  return { showId: DEMO_SHOW_ID, availableSeats: DEMO_GA_SEATS, seatsSeeded, redisKeysFlushed, idempotencyKeysFlushed };
}
