import type { RequestHandler } from 'express';
import type { Pool } from 'pg';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/**
 * Prometheus instrumentation. A dedicated registry (instead of prom-client's
 * global one) keeps tests and multiple app instances in one process isolated.
 *
 * Label values for `strategy` are namespaced by route family, e.g.
 * "inventory/optimistic" vs "seats/optimistic", so the two optimistic
 * strategies never merge into one series.
 */
export const register = new Registry();

// Event-loop lag, CPU, memory, GC, handles: the process_* and nodejs_* series.
collectDefaultMetrics({ register });

export const BOOKING_OUTCOMES = ['success', 'replayed', 'sold_out', 'contention', 'error'] as const;
export type BookingOutcome = (typeof BOOKING_OUTCOMES)[number];

export const bookingRequestsTotal = new Counter({
  name: 'booking_requests_total',
  help: 'Booking and seat-lock requests by strategy and outcome.',
  labelNames: ['strategy', 'outcome'] as const,
  registers: [register],
});

export const bookingRetriesTotal = new Counter({
  name: 'booking_retries_total',
  help: 'Optimistic re-attempts after a version conflict.',
  labelNames: ['strategy'] as const,
  registers: [register],
});

export const dbQueriesTotal = new Counter({
  name: 'db_queries_total',
  help: 'Statements sent to PostgreSQL, including BEGIN/COMMIT/ROLLBACK.',
  labelNames: ['strategy', 'operation'] as const,
  registers: [register],
});

export const redisGateFallbacksTotal = new Counter({
  name: 'redis_gate_fallbacks_total',
  help: 'redis-gate requests served by the PostgreSQL fallback because Redis could not answer.',
  labelNames: ['operation'] as const,
  registers: [register],
});

export const bookingDurationSeconds = new Histogram({
  name: 'booking_duration_seconds',
  help: 'End-to-end booking request latency, including validation and retries.',
  labelNames: ['strategy'] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
  registers: [register],
});

let observedPool: Pool | undefined;

export const pgPoolWaitingClients = new Gauge({
  name: 'pg_pool_waiting_clients',
  help: 'Requests queued for a pg.Pool connection (pool.waitingCount), sampled at scrape time.',
  registers: [register],
  collect() {
    if (observedPool) this.set(observedPool.waitingCount);
  },
});

/** Binds the gauge to the pool it reports on. */
export function observePool(pool: Pool): void {
  observedPool = pool;
}

/** First SQL keyword, lowercased: select, insert, update, begin, with, ... */
export function sqlOperation(text: string): string {
  return /^\s*([a-z]+)/i.exec(text)?.[1]?.toLowerCase() ?? 'unknown';
}

/** GET /metrics in Prometheus text exposition format. */
export const metricsHandler: RequestHandler = async (_req, res) => {
  res.setHeader('Content-Type', register.contentType);
  res.send(await register.metrics());
};
