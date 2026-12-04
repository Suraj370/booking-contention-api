/**
 * Stampede tests against a running booking-contention-api.
 *
 *   npm run bombard
 *
 * Env (read from .env when present):
 *   BOMBARD_URL   API base URL           (default http://localhost:3000)
 *   DATABASE_URL  Postgres, for asserts  (default postgres://booking:booking@localhost:5432/booking)
 *   ADMIN_TOKEN   sent as x-admin-token to /api/v1/admin/reset, if set
 *
 * Exits 1 if any hard assertion fails. The optimistic hot-row shortfall in
 * Test 1 is expected behavior and is reported, not failed.
 */
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { Agent, request } from 'undici';

const BASE_URL = (process.env.BOMBARD_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://booking:booking@localhost:5432/booking';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;

const SHOW_ID = 1;
const GA_SEATS = 50;
const MAX_CONCURRENCY = 300;

// One socket per in-flight request, kept alive across tests, so the client
// never queues requests and latency reflects the server, not the load generator.
const agent = new Agent({
  connections: MAX_CONCURRENCY + 50,
  pipelining: 1,
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 120_000,
  headersTimeout: 60_000,
  bodyTimeout: 60_000,
});

const db = new pg.Pool({ connectionString: DATABASE_URL, max: 4 });

// ---------------------------------------------------------------------------
// HTTP

interface Reply {
  status: number; // 0 = network error
  code: string; // error.code for failures, "OK" for 2xx
  ms: number;
  body: unknown;
}

async function call(method: 'GET' | 'POST', path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const started = performance.now();
  try {
    const res = await request(BASE_URL + path, {
      method,
      dispatcher: agent,
      headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.body.text(); // always drain, or the socket is not reused
    const ms = performance.now() - started;
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* non-JSON (e.g. /metrics) */
    }
    const code =
      res.statusCode < 300 ? 'OK' : ((parsed as { error?: { code?: string } })?.error?.code ?? `HTTP_${res.statusCode}`);
    return { status: res.statusCode, code, ms, body: parsed };
  } catch (err) {
    // Connection failures are often AggregateErrors (IPv4 + IPv6 attempts) with an empty message.
    const e = err as Error & { code?: string };
    return { status: 0, code: `NETWORK_${e.code ?? (e.message || e.name)}`, ms: performance.now() - started, body: undefined };
  }
}

async function reset(): Promise<void> {
  const r = await call('POST', '/api/v1/admin/reset', {}, ADMIN_TOKEN ? { 'x-admin-token': ADMIN_TOKEN } : {});
  if (r.status !== 200) {
    throw new Error(`admin reset failed: ${r.status} ${r.code}${r.status === 401 || r.status === 403 ? ' (set ADMIN_TOKEN)' : ''}`);
  }
}

interface Stampede {
  replies: Reply[];
  wallMs: number;
}

/** Fires every request at once and waits for all of them. */
async function stampede(count: number, makeRequest: (i: number) => [string, unknown]): Promise<Stampede> {
  const started = performance.now();
  const replies = await Promise.all(
    Array.from({ length: count }, (_, i) => {
      const [path, body] = makeRequest(i);
      return call('POST', path, body);
    }),
  );
  return { replies, wallMs: performance.now() - started };
}

/** Opens the agent's sockets ahead of time so the first stampede doesn't pay for TCP handshakes. */
async function warmUp(): Promise<void> {
  await Promise.all(Array.from({ length: MAX_CONCURRENCY }, () => call('GET', '/metrics')));
}

// ---------------------------------------------------------------------------
// Prometheus: counters are monotonic, so each run is measured as after - before.

type Scrape = Map<string, number>;

async function scrape(): Promise<Scrape> {
  const r = await call('GET', '/metrics');
  const series: Scrape = new Map();
  for (const line of String(r.body).split('\n')) {
    const m = /^([a-zA-Z_:][\w:]*)(\{[^}]*\})?\s+(\S+)$/.exec(line);
    if (m) series.set(m[1]! + (m[2] ?? ''), Number(m[3]));
  }
  return series;
}

/** Sum of all series of `name` whose labels include every pair in `labels`. */
function total(s: Scrape, name: string, labels: Record<string, string>): number {
  const wanted = Object.entries(labels).map(([k, v]) => `${k}="${v}"`);
  let sum = 0;
  for (const [key, value] of s) {
    if (!key.startsWith(`${name}{`) && key !== name) continue;
    if (wanted.every((pair) => key.includes(pair))) sum += value;
  }
  return sum;
}

interface ServerDelta {
  dbQueries: number;
  retries: number;
}

function serverDelta(before: Scrape, after: Scrape, strategy: string): ServerDelta {
  const d = (name: string) => total(after, name, { strategy }) - total(before, name, { strategy });
  return { dbQueries: d('db_queries_total'), retries: d('booking_retries_total') };
}

// ---------------------------------------------------------------------------
// Postgres assertions

async function scalar<T>(sql: string, params: unknown[] = []): Promise<T> {
  const { rows } = await db.query(sql, params);
  return Object.values(rows[0] as Record<string, unknown>)[0] as T;
}

const availableSeats = () => scalar<number>('SELECT available_seats FROM show_inventory WHERE show_id = $1', [SHOW_ID]);
const bookingCount = async () => Number(await scalar<string>('SELECT count(*) FROM bookings'));
const deadlockCount = async () =>
  Number(await scalar<string>('SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()'));

// ---------------------------------------------------------------------------
// Stats and reporting

function percentile(sortedMs: number[], p: number): number {
  if (sortedMs.length === 0) return Number.NaN;
  const rank = Math.ceil((p / 100) * sortedMs.length) - 1; // nearest-rank
  return sortedMs[Math.min(Math.max(rank, 0), sortedMs.length - 1)]!;
}

interface Latency {
  p50: number;
  p95: number;
  p99: number;
}

function latency(replies: Reply[]): Latency {
  const ms = replies.map((r) => r.ms).sort((a, b) => a - b);
  return { p50: percentile(ms, 50), p95: percentile(ms, 95), p99: percentile(ms, 99) };
}

const countStatus = (replies: Reply[], status: number) => replies.filter((r) => r.status === status).length;
const countOther = (replies: Reply[]) => replies.filter((r) => r.status !== 201 && r.status !== 409).length;

function codeBreakdown(replies: Reply[]): string {
  const counts = new Map<string, number>();
  for (const r of replies) if (r.status !== 201) counts.set(r.code, (counts.get(r.code) ?? 0) + 1);
  return [...counts].map(([code, n]) => `${code}×${n}`).join(', ') || '-';
}

// ANSI styling only on a terminal (and not when NO_COLOR is set), so logs and CI output stay clean.
const useColor = process.stdout.isTTY === true && process.env.NO_COLOR === undefined;
const style = (code: number) => (text: string) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);
const bold = style(1);
const green = style(32);
const yellow = style(33);
const red = style(31);

const fmtMs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms.toFixed(1)} ms`);
const fmtInt = (n: number) => n.toLocaleString('en-US');

function printTable(headers: string[], rows: string[][]): void {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (l: string, m: string, r: string) => l + widths.map((w) => '─'.repeat(w + 2)).join(m) + r;
  const row = (cells: string[]) =>
    '│' + cells.map((c, i) => ` ${i === 0 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!)} `).join('│') + '│';
  console.log(line('┌', '┬', '┐'));
  console.log(row(headers));
  console.log(line('├', '┼', '┤'));
  rows.forEach((r) => console.log(row(r)));
  console.log(line('└', '┴', '┘'));
}

interface Assertion {
  test: string;
  label: string;
  pass: boolean;
  detail: string;
  /** Soft assertions document expected weaknesses; they never fail the run. */
  soft?: boolean;
}

const assertions: Assertion[] = [];

function expect(test: string, label: string, pass: boolean, detail: string, soft = false): void {
  assertions.push({ test, label, pass, detail, soft });
  const tag = pass ? green('PASS') : soft ? yellow('NOTE') : red('FAIL');
  console.log(`  ${tag}  ${label}  (${detail})`);
}

function heading(text: string): void {
  console.log(`\n${bold(text)}`);
}

const runId = Date.now().toString(36);

// ---------------------------------------------------------------------------
// Test 1: Hot-row stampede (GA inventory)

interface HotRowResult {
  strategy: string;
  run: Stampede;
  server: ServerDelta;
  available: number;
  bookings: number;
}

async function hotRow(strategy: 'optimistic' | 'pessimistic'): Promise<HotRowResult> {
  const requests = 200;
  await reset();
  const before = await scrape();
  const run = await stampede(requests, (i) => [
    `/api/v1/inventory/book/${strategy}`,
    { showId: SHOW_ID, userId: `t1-${strategy}-${i}`, idempotencyKey: `t1-${runId}-${strategy}-${i}` },
  ]);
  const after = await scrape();
  const result: HotRowResult = {
    strategy,
    run,
    server: serverDelta(before, after, `inventory/${strategy}`),
    available: await availableSeats(),
    bookings: await bookingCount(),
  };

  const test = 'Test 1';
  const won = countStatus(run.replies, 201);
  console.log(`  inventory/${strategy}: ${won} booked in ${fmtMs(run.wallMs)}; rejections: ${codeBreakdown(run.replies)}`);
  expect(test, `${strategy}: no oversell`, result.available >= 0 && result.bookings + result.available === GA_SEATS,
    `${result.bookings} booked + ${result.available} left = ${result.bookings + result.available}`);
  expect(test, `${strategy}: booking rows match 201 responses`, result.bookings === won, `${result.bookings} rows, ${won} × 201`);
  expect(test, `${strategy}: no 5xx or network errors`, countOther(run.replies) === 0, `${countOther(run.replies)} other`);
  const sold = result.available === 0 && result.bookings === GA_SEATS;
  expect(test, `${strategy}: sells all ${GA_SEATS} seats`, sold,
    sold ? 'available_seats = 0, 50 bookings' : `shortfall ${GA_SEATS - result.bookings}: retries exhausted while seats remained`,
    strategy === 'optimistic');
  return result;
}

// ---------------------------------------------------------------------------
// Test 2: Single-seat stampede (300 users, seat A1)

interface SingleSeatResult {
  strategy: string;
  run: Stampede;
  server: ServerDelta;
  bookings: number;
}

async function singleSeat(strategy: 'optimistic' | 'pessimistic-nowait' | 'redis-gate'): Promise<SingleSeatResult> {
  const requests = 300;
  await reset();
  const before = await scrape();
  const run = await stampede(requests, (i) => [
    `/api/v1/seats/lock/${strategy}`,
    { showId: SHOW_ID, userId: `t2-${strategy}-${i}`, seatIds: ['A1'], idempotencyKey: `t2-${runId}-${strategy}-${i}` },
  ]);
  const after = await scrape();
  const result: SingleSeatResult = {
    strategy,
    run,
    server: serverDelta(before, after, `seats/${strategy}`),
    bookings: await bookingCount(),
  };

  const test = 'Test 2';
  const won = countStatus(run.replies, 201);
  const lost = countStatus(run.replies, 409);
  console.log(`  seats/${strategy}: rejections: ${codeBreakdown(run.replies)}`);
  expect(test, `${strategy}: exactly 1 winner (201)`, won === 1, `${won} × 201`);
  expect(test, `${strategy}: ${requests - 1} rejected with 409`, lost === requests - 1, `${lost} × 409, ${countOther(run.replies)} other`);
  expect(test, `${strategy}: exactly 1 booking row`, result.bookings === 1, `${result.bookings} rows`);
  return result;
}

// ---------------------------------------------------------------------------
// Test 3: Overlapping multi-seat requests in opposite orders

interface OverlapResult {
  strategy: string;
  run: Stampede;
}

async function overlap(strategy: 'pessimistic-nowait' | 'optimistic'): Promise<OverlapResult> {
  const perOrder = 50;
  await reset();
  // Interleave the two orders so both are in flight at the same moment.
  const run = await stampede(perOrder * 2, (i) => [
    `/api/v1/seats/lock/${strategy}`,
    {
      showId: SHOW_ID,
      userId: `t3-${strategy}-${i}`,
      seatIds: i % 2 === 0 ? ['A1', 'A2'] : ['A2', 'A1'],
      idempotencyKey: `t3-${runId}-${strategy}-${i}`,
    },
  ]);

  const test = 'Test 3';
  const won = countStatus(run.replies, 201);
  const serverErrors = run.replies.filter((r) => r.status >= 500 || r.status === 0);
  console.log(`  seats/${strategy}: rejections: ${codeBreakdown(run.replies)}`);
  // A 40P01 surfaces as a 500: the API does not retry deadlocks.
  expect(test, `${strategy}: no 5xx (a deadlock would surface here)`, serverErrors.length === 0,
    serverErrors.length ? codeBreakdown(serverErrors) : '0 × 5xx');
  expect(test, `${strategy}: exactly 1 winner`, won === 1, `${won} × 201, ${countStatus(run.replies, 409)} × 409`);

  const { rows: seats } = await db.query<{ seat_id: string; status: string; locked_by: string | null }>(
    `SELECT seat_id, status, locked_by FROM show_seats WHERE show_id = $1 AND seat_id IN ('A1', 'A2') ORDER BY seat_id`,
    [SHOW_ID],
  );
  const { rows: bookings } = await db.query<{ user_id: string; seat_ids: string[] }>('SELECT user_id, seat_ids FROM bookings');
  const owner = seats[0]?.locked_by;
  const consistent =
    seats.length === 2 &&
    seats.every((s) => s.status === 'LOCKED' && s.locked_by === owner) &&
    bookings.length === 1 &&
    bookings[0]!.user_id === owner &&
    bookings[0]!.seat_ids.join() === 'A1,A2';
  expect(test, `${strategy}: no partial locks (A1 and A2 held by the same user as the one booking)`, consistent,
    `A1=${seats[0]?.locked_by ?? '-'}, A2=${seats[1]?.locked_by ?? '-'}, bookings=${bookings.map((b) => `${b.user_id}[${b.seat_ids}]`).join(' ')}`);

  return { strategy, run };
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log(`${bold('bombard')} → ${BASE_URL}  (run ${runId})`);
  const health = await call('GET', '/health');
  if (health.status !== 200) {
    throw new Error(`server not healthy at ${BASE_URL}/health: ${health.status} ${health.code}. Is it running?`);
  }
  await db.query('SELECT 1');
  await warmUp();

  // ----- Test 1
  heading('Test 1: Hot-row stampede, 200 concurrent GA bookings for 50 seats');
  const t1 = [await hotRow('optimistic'), await hotRow('pessimistic')];
  printTable(
    ['Strategy', 'Wall', 'p50', 'p95', 'p99', '201', '409', 'Booked', 'Left', 'Retries', 'DB queries'],
    t1.map((r) => {
      const l = latency(r.run.replies);
      return [
        `inventory/${r.strategy}`, fmtMs(r.run.wallMs), fmtMs(l.p50), fmtMs(l.p95), fmtMs(l.p99),
        String(countStatus(r.run.replies, 201)), String(countStatus(r.run.replies, 409)),
        String(r.bookings), String(r.available), fmtInt(r.server.retries), fmtInt(r.server.dbQueries),
      ];
    }),
  );

  // ----- Test 2
  heading('Test 2: Single-seat stampede, 300 concurrent requests for seat A1');
  const t2 = [await singleSeat('optimistic'), await singleSeat('pessimistic-nowait'), await singleSeat('redis-gate')];
  printTable(
    ['Strategy', 'Wall', 'p50', 'p99', '201', '409', 'Bookings', 'DB queries', 'DB q/request'],
    t2.map((r) => {
      const l = latency(r.run.replies);
      return [
        `seats/${r.strategy}`, fmtMs(r.run.wallMs), fmtMs(l.p50), fmtMs(l.p99),
        String(countStatus(r.run.replies, 201)), String(countStatus(r.run.replies, 409)), String(r.bookings),
        fmtInt(r.server.dbQueries), (r.server.dbQueries / r.run.replies.length).toFixed(2),
      ];
    }),
  );
  console.log('  DB queries include the per-request idempotency-key lookup (1 query) that every strategy does first.');

  // ----- Test 3
  heading('Test 3: Overlapping multi-seat stampede, 50 × [A1,A2] + 50 × [A2,A1]');
  console.log('  The API sorts seatIds, so both orders lock A1 then A2. pessimistic-nowait never waits and');
  console.log('  cannot deadlock by construction; optimistic is also run because its UPDATEs do block on row locks.');
  const deadlocksBefore = await deadlockCount();
  const t3 = [await overlap('pessimistic-nowait'), await overlap('optimistic')];
  // Backends flush their stats to pg_stat_database when idle, at most every 10 s
  // (PGSTAT_IDLE_INTERVAL); wait past that so a deadlock could not be missed.
  process.stdout.write('  waiting 11 s for PostgreSQL to flush deadlock statistics...');
  await sleep(11_000);
  const deadlocks = (await deadlockCount()) - deadlocksBefore;
  console.log(' done');
  expect('Test 3', 'pg_stat_database: 0 deadlocks (40P01) during Test 3', deadlocks === 0, `${deadlocks} deadlocks`);
  printTable(
    ['Strategy', 'Wall', 'p50', 'p99', '201', '409', '5xx'],
    t3.map((r) => {
      const l = latency(r.run.replies);
      return [
        `seats/${r.strategy}`, fmtMs(r.run.wallMs), fmtMs(l.p50), fmtMs(l.p99),
        String(countStatus(r.run.replies, 201)), String(countStatus(r.run.replies, 409)),
        String(r.run.replies.filter((x) => x.status >= 500 || x.status === 0).length),
      ];
    }),
  );

  // ----- Summary
  heading('Summary');
  const failed = assertions.filter((a) => !a.pass && !a.soft);
  const notes = assertions.filter((a) => !a.pass && a.soft);
  printTable(
    ['Test', 'Passed', 'Failed', 'Notes'],
    ['Test 1', 'Test 2', 'Test 3'].map((t) => {
      const mine = assertions.filter((a) => a.test === t);
      return [t, String(mine.filter((a) => a.pass).length), String(mine.filter((a) => !a.pass && !a.soft).length),
        String(mine.filter((a) => !a.pass && a.soft).length)];
    }),
  );
  for (const n of notes) console.log(`  ${yellow('NOTE')}  ${n.test}: ${n.label}: ${n.detail}`);
  for (const f of failed) console.log(`  ${red('FAIL')}  ${f.test}: ${f.label}: ${f.detail}`);
  console.log(failed.length === 0 ? `\n${green('All hard assertions passed.')}` : `\n${red(`${failed.length} assertion(s) failed.`)}`);
  process.exitCode = failed.length === 0 ? 0 : 1;
}

try {
  await main();
} catch (err) {
  console.error(`\n${red('bombard aborted:')} ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await Promise.allSettled([db.end(), agent.close()]);
}
