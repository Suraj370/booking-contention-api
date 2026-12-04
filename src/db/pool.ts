import pg from 'pg';
import { config } from '../config.js';
import { logger } from '../logger.js';

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 50,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  application_name: 'booking-contention-api',
});

// An idle client can error when the server terminates it (restart, failover,
// pg_terminate_backend). Without a listener this event crashes the process.
pool.on('error', (err) => {
  logger.error({ err }, 'idle PostgreSQL client error');
});
