import type { Redis, Result } from 'ioredis';
import { AppError } from '../errors.js';
import { SEAT_HOLD_SECONDS } from '../tuning.js';

export { SEAT_HOLD_SECONDS };

// Check-then-set inside one script is atomic: Redis runs scripts serially, so
// a request gets all of its seats or none of them (no partial holds to undo).
// KEYS: hold keys in canonical order. ARGV[1]: owner token. ARGV[2]: TTL seconds.
// Returns {0, ''} on success, else {1-based index of the first held key, its owner token}.
const ACQUIRE_LUA = `
for i, key in ipairs(KEYS) do
  local owner = redis.call('GET', key)
  if owner then
    return {i, owner}
  end
end
for _, key in ipairs(KEYS) do
  redis.call('SET', key, ARGV[1], 'NX', 'EX', ARGV[2])
end
return {0, ''}
`;

// Deletes only keys still owned by this token, so a request whose hold
// expired can never release a hold that someone else has since taken.
const RELEASE_LUA = `
local released = 0
for _, key in ipairs(KEYS) do
  if redis.call('GET', key) == ARGV[1] then
    redis.call('DEL', key)
    released = released + 1
  end
end
return released
`;

declare module 'ioredis' {
  interface RedisCommander<Context> {
    acquireSeatHolds(numKeys: number, ...keysAndArgs: Array<string | number>): Result<[number, string], Context>;
    releaseSeatHolds(numKeys: number, ...keysAndArgs: Array<string | number>): Result<number, Context>;
  }
}

/** Key layout: show:<showId>:seat:<seatId>. Admin reset flushes show:<showId>:*. */
export function seatHoldKey(showId: number, seatId: string): string {
  return `show:${showId}:seat:${seatId}`;
}

export interface SeatHold {
  keys: string[];
  token: string;
}

export type AcquireResult =
  | { ok: true; hold: SeatHold }
  | { ok: false; heldSeatId: string; /** owner token of the blocking hold */ heldBy: string };

export interface SeatHolds {
  /**
   * Claims every seat or none. `ownerToken` is stored as each key's value; the
   * redis-gate flow passes the request's idempotency key, so a retry can
   * recognize a hold as its own.
   */
  acquire(showId: number, sortedSeatIds: string[], ownerToken: string): Promise<AcquireResult>;
  release(hold: SeatHold): Promise<number>;
  flushShow(showId: number): Promise<number>;
}

export function createSeatHolds(redis: Redis): SeatHolds {
  // EVALSHA with automatic fallback to EVAL on NOSCRIPT.
  redis.defineCommand('acquireSeatHolds', { lua: ACQUIRE_LUA });
  redis.defineCommand('releaseSeatHolds', { lua: RELEASE_LUA });

  return {
    async acquire(showId, sortedSeatIds, token) {
      const keys = sortedSeatIds.map((id) => seatHoldKey(showId, id));
      let conflict: number;
      let heldBy: string;
      try {
        [conflict, heldBy] = await redis.acquireSeatHolds(keys.length, ...keys, token, SEAT_HOLD_SECONDS);
      } catch (err) {
        throw new AppError(503, 'CACHE_UNAVAILABLE', 'Seat hold service unavailable. Retry shortly.', undefined, {
          cause: err,
        });
      }
      if (conflict === 0) return { ok: true, hold: { keys, token } };
      return { ok: false, heldSeatId: sortedSeatIds[conflict - 1]!, heldBy };
    },

    release({ keys, token }) {
      return redis.releaseSeatHolds(keys.length, ...keys, token);
    },

    async flushShow(showId) {
      // SCAN, never KEYS: KEYS blocks Redis for the whole keyspace walk.
      let removed = 0;
      const stream = redis.scanStream({ match: `show:${showId}:*`, count: 500 });
      for await (const batch of stream as AsyncIterable<string[]>) {
        if (batch.length > 0) removed += await redis.unlink(...batch);
      }
      return removed;
    },
  };
}
