import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Redis } from 'ioredis';
import pg, { type Pool } from 'pg';

/**
 * Boots the real app (Express + pg.Pool + ioredis) in-process on an ephemeral
 * port, against a dedicated database and Redis DB so a test run never touches
 * dev or benchmark data. Requires `npm run infra:up`.
 *
 * Override with TEST_DATABASE_URL / TEST_REDIS_URL. The database is created if
 * missing and migrated on start; its name must contain "test" because every
 * test truncates bookings.
 */
const DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://booking:booking@localhost:5432/booking_test';
const REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/15';

export type SeatStrategy = 'optimistic' | 'pessimistic-nowait' | 'redis-gate';

export interface SeatLockRequest {
  showId: number;
  userId: string;
  idempotencyKey: string;
  seatIds: string[];
  lockTtlSeconds?: number;
}

export interface BookingView {
  id: string;
  showId: number;
  userId: string;
  seatIds: string[];
  status: string;
  createdAt: string;
}

export interface ApiResponse {
  status: number;
  /** Present on 200/201. */
  booking?: BookingView;
  replayed?: boolean;
  /** Present on errors. */
  error?: { code: string; message: string; details?: unknown };
}

export interface SeatRow {
  seat_id: string;
  status: string;
  locked_by: string | null;
  version: number;
  /** Seconds until locked_until, by the database clock; null when unlocked. */
  locked_for_seconds: number | null;
}

export interface Harness {
  pool: Pool;
  /** The app's own ioredis client: disconnect it to simulate an outage. */
  redis: Redis;
  /** Restores the demo fixture (show 1, seats A1-J10) and flushes Redis keys. */
  reset(): Promise<void>;
  lockSeats(strategy: SeatStrategy, body: SeatLockRequest): Promise<ApiResponse>;
  bookingCount(): Promise<number>;
  seats(seatIds: string[]): Promise<SeatRow[]>;
  /** pg_stat_database.deadlocks for the test database, with pending stats flushed first. */
  deadlocks(): Promise<number>;
  /** Total of redis_gate_fallbacks_total across labels. */
  redisGateFallbacks(): Promise<number>;
  /** Reconnects the app's Redis client if a test disconnected it, then waits until Redis answers. */
  restoreRedis(): Promise<void>;
  close(): Promise<void>;
}

function databaseName(url: string): string {
  return decodeURIComponent(new URL(url).pathname.slice(1));
}

async function ensureDatabase(url: string): Promise<void> {
  const name = databaseName(url);
  if (!/test/i.test(name)) {
    throw new Error(`Refusing to run tests against database "${name}": its name must contain "test".`);
  }
  const admin = new URL(url);
  admin.pathname = '/postgres';
  const client = new pg.Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    const { rowCount } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (rowCount === 0) await client.query(`CREATE DATABASE "${name.replaceAll('"', '""')}"`);
  } finally {
    await client.end();
  }
}

export async function startHarness(): Promise<Harness> {
  await ensureDatabase(DATABASE_URL);

  // src/config.ts parses the environment once, when first imported, so the
  // app modules are loaded only after it is set.
  Object.assign(process.env, {
    NODE_ENV: 'test',
    LOG_LEVEL: process.env.TEST_LOG_LEVEL ?? 'silent',
    DATABASE_URL,
    REDIS_URL,
  });
  const [{ createApp }, { redis }, { pool }, { runMigrations }, { logger }, admin, seatHolds, idemCache, metrics] =
    await Promise.all([
      import('../../src/app.js'),
      import('../../src/cache/redis.js'),
      import('../../src/db/pool.js'),
      import('../../src/db/migrate.js'),
      import('../../src/logger.js'),
      import('../../src/services/admin.js'),
      import('../../src/cache/seat-holds.js'),
      import('../../src/cache/idempotency-cache.js'),
      import('../../src/metrics.js'),
    ]);

  await redis.connect();
  await runMigrations(pool, logger);

  const server: Server = createServer(createApp({ pool, redis, isShuttingDown: () => false }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}/api/v1`;

  async function restoreRedis(): Promise<void> {
    if (redis.status === 'end') await redis.connect();
    // Connected is not enough: a paused Redis accepts commands but does not
    // answer them. Each failed ping takes up to the client's commandTimeout.
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        await redis.ping();
        return;
      } catch (err) {
        if (Date.now() > deadline) throw new Error('Redis did not recover', { cause: err });
        await sleep(50);
      }
    }
  }

  return {
    pool,
    redis,

    async reset() {
      await restoreRedis();
      await admin.resetDemoState(pool, seatHolds.createSeatHolds(redis), idemCache.createIdempotencyCache(redis));
    },

    async lockSeats(strategy, body) {
      const res = await fetch(`${baseUrl}/seats/lock/${strategy}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = (await res.json()) as Omit<ApiResponse, 'status'>;
      return { status: res.status, ...json };
    },

    async bookingCount() {
      const { rows } = await pool.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM bookings');
      return rows[0]!.n;
    },

    async seats(seatIds) {
      const { rows } = await pool.query<SeatRow>(
        `SELECT seat_id, status, locked_by, version,
                EXTRACT(EPOCH FROM locked_until - NOW())::float8 AS locked_for_seconds
           FROM show_seats
          WHERE show_id = 1 AND seat_id = ANY($1::text[]) ORDER BY seat_id COLLATE "C"`,
        [seatIds],
      );
      return rows;
    },

    async deadlocks() {
      // Backends buffer their stats and flush them when idle, up to ~10 s
      // later. pg_stat_force_next_flush() makes each pool connection flush as
      // soon as this statement finishes, so the counter below is current.
      const clients = await Promise.all(Array.from({ length: pool.totalCount }, () => pool.connect()));
      try {
        await Promise.all(clients.map((c) => c.query('SELECT pg_stat_force_next_flush()')));
      } finally {
        for (const c of clients) c.release();
      }
      const { rows } = await pool.query<{ deadlocks: string }>(
        'SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()',
      );
      return Number(rows[0]!.deadlocks);
    },

    async redisGateFallbacks() {
      const { values } = await metrics.redisGateFallbacksTotal.get();
      return values.reduce((sum, v) => sum + v.value, 0);
    },

    restoreRedis,

    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      await pool.end();
      if (redis.status === 'ready') await redis.quit();
      else redis.disconnect();
    },
  };
}
