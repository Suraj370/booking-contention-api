import { type Db, PG_UNIQUE_VIOLATION, type Tx, isPgError } from '../db/query.js';
import { AppError } from '../errors.js';

/** seat_ids value recorded for General Admission bookings. */
export const GA_SEAT_IDS = ['GA'];

export type BookingStatus = 'CONFIRMED' | 'HELD';

export interface Booking {
  id: string;
  idempotencyKey: string;
  showId: number;
  userId: string;
  seatIds: string[];
  status: BookingStatus;
  createdAt: Date;
}

/**
 * An expected 409: the request was valid but lost. `outcome` feeds the
 * booking_requests_total{outcome} label.
 *  - sold_out:   committed state says no stock is left or the seat is taken
 *  - contention: lost a race (retries exhausted, NOWAIT lock busy, Redis gate
 *                held, seat version moved); the same request could succeed later
 */
export class BookingRejection extends AppError {
  readonly outcome: 'sold_out' | 'contention';

  constructor(outcome: 'sold_out' | 'contention', code: string, message: string, details?: unknown) {
    super(409, code, message, details);
    this.name = 'BookingRejection';
    this.outcome = outcome;
  }
}

export interface BookingOutcome {
  booking: Booking;
  /** true when an earlier request with the same idempotency key already succeeded. */
  replayed: boolean;
}

interface BookingRow {
  id: string;
  idempotency_key: string;
  show_id: number;
  user_id: string;
  seat_ids: string[];
  status: BookingStatus;
  created_at: Date;
}

const BOOKING_COLUMNS = 'id, idempotency_key, show_id, user_id, seat_ids, status, created_at';

function toBooking(row: BookingRow): Booking {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    showId: row.show_id,
    userId: row.user_id,
    seatIds: row.seat_ids,
    status: row.status,
    createdAt: row.created_at,
  };
}

export async function insertBooking(
  tx: Tx,
  b: { idempotencyKey: string; showId: number; userId: string; seatIds: string[]; status: BookingStatus },
): Promise<Booking> {
  const { rows } = await tx.query<BookingRow>(
    `INSERT INTO bookings (idempotency_key, show_id, user_id, seat_ids, status)
     VALUES ($1, $2, $3, $4::text[], $5)
     RETURNING ${BOOKING_COLUMNS}`,
    [b.idempotencyKey, b.showId, b.userId, b.seatIds, b.status],
  );
  return toBooking(rows[0]!);
}

export async function findByIdempotencyKey(db: Db, key: string): Promise<Booking | undefined> {
  const { rows } = await db.query<BookingRow>(
    `SELECT ${BOOKING_COLUMNS} FROM bookings WHERE idempotency_key = $1`,
    [key],
  );
  return rows[0] && toBooking(rows[0]);
}

export interface RequestIdentity {
  idempotencyKey: string;
  showId: number;
  userId: string;
  seatIds: string[];
}

export function assertSameRequest(existing: Booking, req: RequestIdentity): Booking {
  const same =
    existing.showId === req.showId &&
    existing.userId === req.userId &&
    existing.seatIds.length === req.seatIds.length &&
    existing.seatIds.every((id, i) => id === req.seatIds[i]);
  if (!same) {
    throw new AppError(
      422,
      'IDEMPOTENCY_KEY_REUSED',
      'This idempotency key was already used for a different request.',
    );
  }
  return existing;
}

/**
 * Makes a booking attempt safe to retry. A key that already produced a booking
 * replays it instead of booking again; this check runs before touching
 * inventory, so a client retrying after a lost response for the last seat
 * gets its booking back, not "sold out".
 *
 * Two in-flight requests with the same key both pass the check; the loser hits
 * the unique constraint, its transaction rolls back (releasing the seat it
 * took), and it replays the winner's booking.
 */
export async function withIdempotency(
  db: Db,
  req: RequestIdentity,
  book: () => Promise<Booking>,
): Promise<BookingOutcome> {
  const existing = await findByIdempotencyKey(db, req.idempotencyKey);
  if (existing) return { booking: assertSameRequest(existing, req), replayed: true };

  try {
    return { booking: await book(), replayed: false };
  } catch (err) {
    if (isPgError(err, PG_UNIQUE_VIOLATION, 'bookings_idempotency_key_key')) {
      const winner = await findByIdempotencyKey(db, req.idempotencyKey);
      if (winner) return { booking: assertSameRequest(winner, req), replayed: true };
    }
    throw err;
  }
}
