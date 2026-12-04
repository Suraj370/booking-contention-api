import { randomUUID } from 'node:crypto';
import type { Redis, Result } from 'ioredis';
import { AppError } from '../errors.js';

/** Hold length in seconds; also used for show_seats.locked_until. */
export const SEAT_HOLD_SECONDS = 600;

// Check-then-set inside one script is atomic: Redis runs scripts serially, so
// a request gets all of its seats or none of them (no partial holds to undo).
// KEYS: hold keys in canonical order. ARGV[1]: owner token. ARGV[2]: TTL seconds.
// Returns 0 on success, else the 1-based index of the first key already held.
const ACQUIRE_LUA = `
for i, key in ipairs(KEYS) do
  if redis.call('EXISTS', key) == 1 then
    return i
  end
end
for _, key in ipairs(KEYS) do
  redis.call('SET', key, ARGV[1], 'NX', 'EX', ARGV[2])
end
return 0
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
    acquireSeatHolds(numKeys: number, ...keysAndArgs: Array<string | number>): Result<number, Context>;
    releaseSeatHolds(numKeys: number, ...keysAndArgs: Array<string | number>): Result<number, Context>;
  }
}

/** Key layout: show:<showId>:<seatId>. Admin reset flushes show:<showId>:*. */
export function seatHoldKey(showId: number, seatId: string): string {
  return `show:${showId}:${seatId}`;
}

export interface SeatHold {
  keys: string[];
  token: string;
}

export type AcquireResult = { ok: true; hold: SeatHold } | { ok: false; heldSeatId: string };

export interface SeatHolds {
  acquire(showId: number, sortedSeatIds: string[]): Promise<AcquireResult>;
  release(hold: SeatHold): Promise<number>;
  flushShow(showId: number): Promise<number>;
}

export function createSeatHolds(redis: Redis): SeatHolds {
  // EVALSHA with automatic fallback to EVAL on NOSCRIPT.
  redis.defineCommand('acquireSeatHolds', { lua: ACQUIRE_LUA });
  redis.defineCommand('releaseSeatHolds', { lua: RELEASE_LUA });

  return {
    async acquire(showId, sortedSeatIds) {
      const keys = sortedSeatIds.map((id) => seatHoldKey(showId, id));
      const token = randomUUID();
      let conflict: number;
      try {
        conflict = await redis.acquireSeatHolds(keys.length, ...keys, token, SEAT_HOLD_SECONDS);
      } catch (err) {
        throw new AppError(503, 'CACHE_UNAVAILABLE', 'Seat hold service unavailable. Retry shortly.', undefined, {
          cause: err,
        });
      }
      if (conflict === 0) return { ok: true, hold: { keys, token } };
      return { ok: false, heldSeatId: sortedSeatIds[conflict - 1]! };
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
