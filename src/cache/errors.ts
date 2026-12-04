import { AppError } from '../errors.js';

/**
 * Redis could not answer: disconnected, reconnecting, timed out, or refusing
 * commands (OOM, LOADING, READONLY after a failover). Callers that have a
 * PostgreSQL fallback catch this; anywhere else it surfaces as a 503.
 */
export class CacheUnavailableError extends AppError {
  /** What the cache was asked to do, e.g. "acquire_seat_holds". */
  readonly operation: string;

  constructor(operation: string, cause: unknown) {
    super(503, 'CACHE_UNAVAILABLE', 'Seat hold service unavailable. Retry shortly.', undefined, { cause });
    this.name = 'CacheUnavailableError';
    this.operation = operation;
  }
}
