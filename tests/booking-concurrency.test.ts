import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Redis } from 'ioredis';
import {
  type ApiResponse,
  type Harness,
  type SeatLockRequest,
  type SeatStrategy,
  startHarness,
} from './helpers/harness.js';

/**
 * Concurrency guarantees of the seat-lock endpoints, exercised over real HTTP
 * against real PostgreSQL and Redis. Requires `npm run infra:up`.
 *
 * Status codes: a new booking is 201 Created, an idempotent replay is 200.
 */

const SHOW_ID = 1;
const SEAT_STRATEGIES: SeatStrategy[] = ['optimistic', 'pessimistic-nowait', 'redis-gate'];

let h: Harness;
// Undo steps registered by a test (restore a patched method, ...), run in afterEach.
const cleanups: Array<() => void> = [];

before(async () => {
  h = await startHarness();
});

beforeEach(async () => {
  await h.reset();
});

afterEach(async () => {
  for (const undo of cleanups.splice(0).reverse()) undo();
  await h.restoreRedis();
});

after(async () => {
  await h?.close();
});

function seatRequest(userId: string, idempotencyKey: string, seatIds: string[], lockTtlSeconds?: number): SeatLockRequest {
  return { showId: SHOW_ID, userId, idempotencyKey, seatIds, ...(lockTtlSeconds !== undefined && { lockTtlSeconds }) };
}

/** e.g. { '201': 1, '409': 24 }: compared as a whole so a stray 500 or 503 fails loudly. */
function tally(responses: ApiResponse[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const r of responses) counts[r.status] = (counts[r.status] ?? 0) + 1;
  return counts;
}

/** Bodies of anything that was neither a win nor a 409, for assertion messages. */
function unexpected(responses: ApiResponse[]): string {
  return JSON.stringify(responses.filter((r) => r.status !== 201 && r.status !== 409));
}

function soleWinner(responses: ApiResponse[]): { index: number; response: ApiResponse } {
  const index = responses.findIndex((r) => r.status === 201);
  assert.notEqual(index, -1, 'expected a winner');
  return { index, response: responses[index]! };
}

describe('Test A: 25 concurrent requests for one seat', () => {
  for (const strategy of ['redis-gate', 'pessimistic-nowait'] as const) {
    test(`${strategy}: exactly one winner, and its retry replays the same booking`, async () => {
      const requests = Array.from({ length: 25 }, (_, i) =>
        seatRequest(`user_${i}`, `A-${strategy}-${i}`, ['A1']),
      );

      const responses = await Promise.all(requests.map((body) => h.lockSeats(strategy, body)));

      assert.deepEqual(tally(responses), { 201: 1, 409: 24 }, unexpected(responses));
      assert.equal(await h.bookingCount(), 1);

      const { index, response: won } = soleWinner(responses);
      const [seat] = await h.seats(['A1']);
      assert.equal(seat?.status, 'LOCKED');
      assert.equal(seat?.locked_by, requests[index]!.userId);

      // The client retries the winning request, e.g. after a timeout.
      const replay = await h.lockSeats(strategy, requests[index]!);
      assert.equal(replay.status, 200);
      assert.equal(replay.replayed, true);
      assert.equal(replay.booking?.id, won.booking?.id);
      assert.equal(await h.bookingCount(), 1);
    });
  }
});

describe('Test B: an expired hold can be taken over', () => {
  for (const strategy of SEAT_STRATEGIES) {
    test(`${strategy}: user_B is refused while user_A holds B1, then wins once the 2 s TTL lapses`, async () => {
      const [initial] = await h.seats(['B1']);

      const userA = await h.lockSeats(strategy, seatRequest('user_A', `B-${strategy}-A`, ['B1'], 2));
      assert.equal(userA.status, 201, JSON.stringify(userA));

      // The short TTL reached both layers.
      const [heldByA] = await h.seats(['B1']);
      assert.ok(heldByA?.locked_for_seconds != null && heldByA.locked_for_seconds <= 2,
        `locked_until should be <= 2 s away, got ${heldByA?.locked_for_seconds}`);
      if (strategy === 'redis-gate') {
        const pttl = await h.redis.pttl(`show:${SHOW_ID}:seat:B1`);
        assert.ok(pttl > 0 && pttl <= 2_000, `Redis hold TTL should be <= 2000 ms, got ${pttl}`);
      }

      const userB = seatRequest('user_B', `B-${strategy}-B`, ['B1'], 60);
      const refused = await h.lockSeats(strategy, userB);
      assert.equal(refused.status, 409, JSON.stringify(refused));

      await sleep(2_300);

      // Same idempotency key: a 409 is not recorded, so the retry is a fresh attempt.
      const taken = await h.lockSeats(strategy, userB);
      assert.equal(taken.status, 201, JSON.stringify(taken));

      const [heldByB] = await h.seats(['B1']);
      assert.equal(heldByB?.locked_by, 'user_B');
      assert.equal(heldByB?.version, heldByA!.version + 1, 'takeover must bump the version');
      assert.equal(heldByA!.version, initial!.version + 1);
      assert.ok(heldByB!.locked_for_seconds! > 50, 'user_B holds for its own 60 s TTL');
      assert.equal(await h.bookingCount(), 2);
    });
  }
});

describe('Test C: opposite seat orders cannot deadlock', () => {
  for (const strategy of SEAT_STRATEGIES) {
    test(`${strategy}: 20 x [C1,C2] + 20 x [C2,C1] -> one winner holding both, no deadlocks`, async () => {
      const deadlocksBefore = await h.deadlocks();

      // Interleaved so both orders are in flight at the same time.
      const requests = Array.from({ length: 40 }, (_, i) =>
        seatRequest(`user_${i}`, `C-${strategy}-${i}`, i % 2 === 0 ? ['C1', 'C2'] : ['C2', 'C1']),
      );
      const responses = await Promise.all(requests.map((body) => h.lockSeats(strategy, body)));

      assert.deepEqual(tally(responses), { 201: 1, 409: 39 }, unexpected(responses));
      assert.equal(await h.bookingCount(), 1);

      // No partial holds: both seats belong to the one winner.
      const { index, response: won } = soleWinner(responses);
      const winner = requests[index]!.userId;
      const seats = await h.seats(['C1', 'C2']);
      assert.deepEqual(
        seats.map((s) => [s.seat_id, s.status, s.locked_by]),
        [['C1', 'LOCKED', winner], ['C2', 'LOCKED', winner]],
      );
      assert.deepEqual(won.booking?.seatIds, ['C1', 'C2']);

      assert.equal(await h.deadlocks(), deadlocksBefore, 'pg_stat_database.deadlocks must not move');
    });
  }
});

describe('Test D: redis-gate survives a Redis outage via PostgreSQL', () => {
  const burst = (tag: string) =>
    Array.from({ length: 20 }, (_, i) => seatRequest(`user_${i}`, `D-${tag}-${i}`, ['D1']));

  test('connection drops mid-burst, right after the first request wins the gate', async () => {
    // Fault injection: the first acquire runs against real Redis and takes the
    // hold; the client is then disconnected before any other request reaches
    // Redis, so they find it gone. Waiting on the first call keeps this
    // deterministic instead of a race against the socket.
    const original = h.redis.acquireSeatHolds;
    let firstDone: Promise<void> | undefined;
    h.redis.acquireSeatHolds = function (this: Redis, ...args: Parameters<typeof original>) {
      if (!firstDone) {
        const result = original.apply(this, args);
        firstDone = result.then(
          () => h.redis.disconnect(),
          () => h.redis.disconnect(),
        );
        return result;
      }
      return firstDone.then(() => original.apply(this, args));
    } as typeof original;
    cleanups.push(() => {
      h.redis.acquireSeatHolds = original;
    });

    const fallbacksBefore = await h.redisGateFallbacks();
    const requests = burst('drop');
    const responses = await Promise.all(requests.map((body) => h.lockSeats('redis-gate', body)));

    assert.equal(h.redis.status, 'end', 'Redis should have been disconnected mid-burst');
    assert.deepEqual(tally(responses), { 201: 1, 409: 19 }, unexpected(responses));
    assert.equal(await h.bookingCount(), 1, 'no double booking in PostgreSQL');
    assert.equal(await h.redisGateFallbacks(), fallbacksBefore + 19, 'the 19 requests behind the winner fell back');

    // Once Redis is back, retrying the winner still replays the same booking.
    const { index, response: won } = soleWinner(responses);
    await h.restoreRedis();

    // Redis must agree with PostgreSQL again. If the gate winner lost the
    // PostgreSQL race to a fallback request, its hold was orphaned while Redis
    // was down; the deferred release has to clear it (a hold's value is its
    // owner's idempotency key).
    const holder = await h.redis.get(`show:${SHOW_ID}:seat:D1`);
    assert.ok(holder === null || holder === requests[index]!.idempotencyKey,
      `D1 is held in Redis by ${holder}, but ${requests[index]!.idempotencyKey} won in PostgreSQL`);

    const replay = await h.lockSeats('redis-gate', requests[index]!);
    assert.equal(replay.status, 200, JSON.stringify(replay));
    assert.equal(replay.booking?.id, won.booking?.id);
    assert.equal(await h.bookingCount(), 1);
  });

  test('Redis stops answering (paused): commands time out and every request falls back', async () => {
    // CLIENT PAUSE keeps connections open but stops Redis answering anyone:
    // the hung-server case, caught by the client's commandTimeout.
    const operator = new Redis(h.redis.options);
    await operator.connect();
    await operator.client('PAUSE', 1_500, 'ALL');
    operator.disconnect(); // QUIT would wait for the pause to end

    const fallbacksBefore = await h.redisGateFallbacks();
    const responses = await Promise.all(burst('pause').map((body) => h.lockSeats('redis-gate', body)));

    assert.deepEqual(tally(responses), { 201: 1, 409: 19 }, unexpected(responses));
    assert.equal(await h.bookingCount(), 1, 'no double booking in PostgreSQL');
    assert.equal(await h.redisGateFallbacks(), fallbacksBefore + 20, 'every request fell back');
  });
});
