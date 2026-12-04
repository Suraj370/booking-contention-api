import { z } from 'zod';
import { config } from '../config.js';
import { SEAT_HOLD_MIN_SECONDS_PRODUCTION, SEAT_HOLD_SECONDS } from '../tuning.js';

export const MAX_SEATS_PER_REQUEST = 10;

const showId = z.number().int().positive().max(2_147_483_647);
const userId = z.string().trim().min(1).max(64);
const idempotencyKey = z.string().trim().min(1).max(64);

// ASCII only, so JS default sort (UTF-16 code units) equals PostgreSQL
// COLLATE "C" order: both layers then acquire row locks in the same order.
const seatId = z
  .string()
  .regex(/^[A-Z0-9]{1,10}$/, 'seat ids are 1-10 uppercase letters or digits, e.g. "A1"');

export const InventoryBookingBody = z.object({ showId, userId, idempotencyKey });
export type InventoryBookingInput = z.output<typeof InventoryBookingBody>;

// Optional hold length. Production enforces a floor so a client cannot churn
// holds; elsewhere 1 s is allowed so tests can watch a hold expire.
const lockTtlSeconds = z
  .number()
  .int()
  .min(config.NODE_ENV === 'production' ? SEAT_HOLD_MIN_SECONDS_PRODUCTION : 1)
  .max(SEAT_HOLD_SECONDS)
  .default(SEAT_HOLD_SECONDS);

export const SeatLockBody = z.object({
  showId,
  userId,
  idempotencyKey,
  seatIds: z
    .array(seatId)
    .min(1)
    .max(MAX_SEATS_PER_REQUEST)
    .refine((ids) => new Set(ids).size === ids.length, 'seatIds must not contain duplicates')
    // Canonical lock ordering: every strategy locks seats in this order.
    .transform((ids) => [...ids].sort()),
  lockTtlSeconds,
});
export type SeatLockInput = z.output<typeof SeatLockBody>;

export const InventoryStrategy = z.enum(['optimistic', 'pessimistic']);
export type InventoryStrategy = z.output<typeof InventoryStrategy>;

export const SeatStrategy = z.enum(['optimistic', 'pessimistic-nowait', 'redis-gate']);
export type SeatStrategy = z.output<typeof SeatStrategy>;
