import pg, { type Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';
import { AppError } from '../errors.js';
import { dbQueriesTotal, sqlOperation } from '../metrics.js';

/** SQLSTATE lock_not_available: FOR UPDATE NOWAIT on a held row, or lock_timeout. */
export const PG_LOCK_NOT_AVAILABLE = '55P03';
/** SQLSTATE unique_violation. */
export const PG_UNIQUE_VIOLATION = '23505';

export function isPgError(err: unknown, code: string, constraint?: string): err is pg.DatabaseError {
  return (
    err instanceof pg.DatabaseError &&
    err.code === code &&
    (constraint === undefined || err.constraint === constraint)
  );
}

export interface Tx {
  query<R extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<R>>;
}

export interface Db {
  /** One statement in autocommit mode, on a connection held only for its duration. */
  query<R extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<R>>;
  /**
   * Runs fn inside BEGIN/COMMIT on a dedicated connection. Any throw from fn
   * (including a rejection used to signal "sold out") rolls back.
   */
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

async function acquire(pool: Pool): Promise<PoolClient> {
  try {
    return await pool.connect();
  } catch (err) {
    // Pool exhausted past connectionTimeoutMillis, or the database is down.
    throw new AppError(503, 'DB_UNAVAILABLE', 'Database is busy or unavailable. Retry shortly.', undefined, {
      cause: err,
    });
  }
}

/**
 * Database access attributed to one strategy: every statement, including
 * BEGIN/COMMIT/ROLLBACK, increments db_queries_total{strategy, operation}.
 */
export function createDb(pool: Pool, strategy: string): Db {
  const send = <R extends QueryResultRow>(client: PoolClient, text: string, params?: unknown[]) => {
    dbQueriesTotal.inc({ strategy, operation: sqlOperation(text) });
    return client.query<R>(text, params);
  };

  return {
    async query(text, params) {
      const client = await acquire(pool);
      let failed = false;
      try {
        return await send(client, text, params);
      } catch (err) {
        failed = true;
        throw err;
      } finally {
        // Same policy as pool.query(): discard a connection whose query errored.
        client.release(failed);
      }
    },

    async transaction(fn) {
      const client = await acquire(pool);
      let poisoned = false;
      try {
        await send(client, 'BEGIN');
        const result = await fn({ query: (text, params) => send(client, text, params) });
        await send(client, 'COMMIT');
        return result;
      } catch (err) {
        try {
          await send(client, 'ROLLBACK');
        } catch {
          // Connection state unknown: destroy it rather than return it to the pool.
          poisoned = true;
        }
        throw err;
      } finally {
        client.release(poisoned);
      }
    },
  };
}
