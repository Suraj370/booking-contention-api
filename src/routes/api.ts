import { type RequestHandler, type Response, Router } from 'express';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { createIdempotencyCache } from '../cache/idempotency-cache.js';
import { createRedisRecovery } from '../cache/redis-recovery.js';
import { createSeatHolds } from '../cache/seat-holds.js';
import { type BookingOutcome, bookingDurationSeconds, bookingRequestsTotal } from '../metrics.js';
import { requireAdmin } from '../middleware/admin-auth.js';
import { validateBody } from '../middleware/validate.js';
import {
  InventoryBookingBody,
  InventoryStrategy,
  SeatLockBody,
  SeatStrategy,
} from '../schemas/booking.js';
import { resetDemoState } from '../services/admin.js';
import { type Booking, BookingRejection } from '../services/bookings.js';
import { bookInventory } from '../services/inventory.js';
import { lockSeats } from '../services/seats.js';

export interface ApiDeps {
  pool: Pool;
  redis: Redis;
}

function bookingView(b: Booking) {
  return {
    id: b.id,
    showId: b.showId,
    userId: b.userId,
    seatIds: b.seatIds,
    status: b.status,
    createdAt: b.createdAt.toISOString(),
  };
}

const OUTCOME = 'bookingOutcome';

/**
 * Times every request on a booking route and counts it by outcome once the
 * response closes. Placed before validation, so malformed requests are
 * measured too (outcome "error"). The :strategy param is user input: values
 * outside the known set become "<family>/invalid" to keep label cardinality bounded.
 */
function instrument(family: 'inventory' | 'seats', strategies: readonly string[]): RequestHandler {
  return (req, res, next) => {
    const raw = req.params.strategy;
    const strategy = `${family}/${typeof raw === 'string' && strategies.includes(raw) ? raw : 'invalid'}`;
    const stopTimer = bookingDurationSeconds.startTimer({ strategy });
    // 'close' fires for completed and aborted responses alike.
    res.once('close', () => {
      stopTimer();
      const outcome = (res.locals[OUTCOME] as BookingOutcome | undefined) ?? 'error';
      bookingRequestsTotal.inc({ strategy, outcome });
    });
    next();
  };
}

/** Records how a booking attempt ended; unset means "error". */
async function recordOutcome<T extends { replayed: boolean }>(res: Response, work: () => Promise<T>): Promise<T> {
  try {
    const result = await work();
    res.locals[OUTCOME] = result.replayed ? 'replayed' : 'success';
    return result;
  } catch (err) {
    if (err instanceof BookingRejection) res.locals[OUTCOME] = err.outcome;
    throw err;
  }
}

export function apiRouter({ pool, redis }: ApiDeps): Router {
  const seatHolds = createSeatHolds(redis);
  const idempotencyCache = createIdempotencyCache(redis);
  const redisRecovery = createRedisRecovery(redis, seatHolds, idempotencyCache);
  const router = Router();

  router.post(
    '/inventory/book/:strategy',
    instrument('inventory', InventoryStrategy.options),
    validateBody(InventoryBookingBody),
    async (req, res) => {
      const strategy = InventoryStrategy.parse(req.params.strategy);
      const result = await recordOutcome(res, () => bookInventory(pool, strategy, req.body));
      res.status(result.replayed ? 200 : 201).json({
        strategy,
        replayed: result.replayed,
        ...(result.attempts !== undefined && { attempts: result.attempts }),
        booking: bookingView(result.booking),
      });
    },
  );

  router.post(
    '/seats/lock/:strategy',
    instrument('seats', SeatStrategy.options),
    validateBody(SeatLockBody),
    async (req, res) => {
      const strategy = SeatStrategy.parse(req.params.strategy);
      const result = await recordOutcome(res, () => lockSeats({ pool, seatHolds, idempotencyCache, redisRecovery }, strategy, req.body));
      res.status(result.replayed ? 200 : 201).json({
        strategy,
        replayed: result.replayed,
        booking: bookingView(result.booking),
      });
    },
  );

  router.post('/admin/reset', requireAdmin, async (_req, res) => {
    res.json(await resetDemoState(pool, seatHolds, idempotencyCache));
  });

  return router;
}
