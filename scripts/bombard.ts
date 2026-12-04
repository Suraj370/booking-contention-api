/**
 * Stampede tests against a running booking-contention-api, with reports.
 *
 *   npm run bombard
 *
 * Writes reports/results.json, reports/REPORT.md and reports/benchmark-report.html.
 *
 * Env (read from .env when present):
 *   BOMBARD_URL   API base URL           (default http://localhost:3000)
 *   DATABASE_URL  Postgres, for asserts  (default postgres://booking:booking@localhost:5432/booking)
 *   ADMIN_TOKEN   sent as x-admin-token to /api/v1/admin/reset, if set
 *
 * Exits 1 if any hard assertion fails. The optimistic hot-row shortfall in
 * Test 1 is expected behavior and is reported as a note, not a failure.
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { Agent, request } from 'undici';
import { OPTIMISTIC_RETRY, PG_POOL, REDIS_CLIENT, SEAT_HOLD_SECONDS } from '../src/tuning.js';
import { allAssertions, hardFailures } from './report/format.js';
import { renderHtml } from './report/html.js';
import { renderMarkdown } from './report/markdown.js';
import { bold, dim, green, printSummary, printTestTable, red, yellow } from './report/terminal.js';
import type { Assertion, AssertionKind, LatencyStats, Report, StrategyRun, TestId, TestResult } from './report/types.js';

const BASE_URL = (process.env.BOMBARD_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://booking:booking@localhost:5432/booking';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
const REPORTS_DIR = path.resolve(import.meta.dirname, '..', 'reports');

const SHOW_ID = 1;
const GA_SEATS = 50;
const MAX_CONCURRENCY = 300;

// One socket per in-flight request, kept alive across tests, so the client
// never queues requests and latency reflects the server, not the load generator.
const AGENT_OPTIONS = {
  connections: MAX_CONCURRENCY + 50,
  pipelining: 1,
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 120_000,
  headersTimeout: 60_000,
  bodyTimeout: 60_000,
} as const;
const agent = new Agent(AGENT_OPTIONS);

const VERIFY_POOL_MAX = 4;
const db = new pg.Pool({ connectionString: DATABASE_URL, max: VERIFY_POOL_MAX });

// ---------------------------------------------------------------------------
// HTTP

interface Reply {
  status: number; // 0 = network error
  code: string; // error.code for failures, "OK" for 2xx
  ms: number;
  body: unknown;
}

async function call(method: 'GET' | 'POST', urlPath: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const started = performance.now();
  try {
    const res = await request(BASE_URL + urlPath, {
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

/** Fires every request at once and waits for all of them. */
async function stampede(count: number, makeRequest: (i: number) => [string, unknown]): Promise<{ replies: Reply[]; wallMs: number }> {
  const started = performance.now();
  const replies = await Promise.all(
    Array.from({ length: count }, (_, i) => {
      const [urlPath, body] = makeRequest(i);
      return call('POST', urlPath, body);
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

function sumSeries(s: Scrape, name: string, labels: Record<string, string>): number {
  const wanted = Object.entries(labels).map(([k, v]) => `${k}="${v}"`);
  let sum = 0;
  for (const [key, value] of s) {
    if (key.startsWith(`${name}{`) && wanted.every((pair) => key.includes(pair))) sum += value;
  }
  return sum;
}

function serverDelta(before: Scrape, after: Scrape, strategy: string): StrategyRun['server'] {
  const d = (name: string, labels: Record<string, string> = {}) =>
    sumSeries(after, name, { strategy, ...labels }) - sumSeries(before, name, { strategy, ...labels });
  const operations = new Set<string>();
  for (const key of after.keys()) {
    const m = /^db_queries_total\{.*operation="([^"]+)"/.exec(key);
    if (m && key.includes(`strategy="${strategy}"`)) operations.add(m[1]!);
  }
  const dbQueriesByOperation: Record<string, number> = {};
  for (const op of [...operations].sort()) {
    const n = d('db_queries_total', { operation: op });
    if (n > 0) dbQueriesByOperation[op] = n;
  }
  return { retries: d('booking_retries_total'), dbQueries: d('db_queries_total'), dbQueriesByOperation };
}

// ---------------------------------------------------------------------------
// Postgres

async function scalar<T>(sql: string, params: unknown[] = []): Promise<T> {
  const { rows } = await db.query(sql, params);
  return Object.values(rows[0] as Record<string, unknown>)[0] as T;
}

const availableSeats = () => scalar<number>('SELECT available_seats FROM show_inventory WHERE show_id = $1', [SHOW_ID]);
const bookingCount = async () => Number(await scalar<string>('SELECT count(*) FROM bookings'));
const deadlockCount = async () =>
  Number(await scalar<string>('SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()'));

// ---------------------------------------------------------------------------
// Stats and assertions

function percentile(sortedMs: number[], p: number): number {
  if (sortedMs.length === 0) return Number.NaN;
  const rank = Math.ceil((p / 100) * sortedMs.length) - 1; // nearest-rank
  return sortedMs[Math.min(Math.max(rank, 0), sortedMs.length - 1)]!;
}

function latency(replies: Reply[]): LatencyStats {
  const ms = replies.map((r) => r.ms).sort((a, b) => a - b);
  return {
    min: ms[0] ?? Number.NaN,
    mean: ms.reduce((s, x) => s + x, 0) / ms.length,
    p50: percentile(ms, 50),
    p95: percentile(ms, 95),
    p99: percentile(ms, 99),
    max: ms[ms.length - 1] ?? Number.NaN,
  };
}

function responses(replies: Reply[]): StrategyRun['responses'] {
  const byCode: Record<string, number> = {};
  for (const r of replies) if (r.status !== 201) byCode[r.code] = (byCode[r.code] ?? 0) + 1;
  const success = replies.filter((r) => r.status === 201).length;
  const rejected = replies.filter((r) => r.status === 409).length;
  return { success, rejected, other: replies.length - success - rejected, byCode };
}

const codeSummary = (byCode: Record<string, number>) =>
  Object.entries(byCode).map(([code, n]) => `${code}×${n}`).join(', ') || '-';

function check(
  into: Assertion[],
  kind: AssertionKind,
  label: string,
  pass: boolean,
  detail: string,
  soft = false,
): void {
  into.push({ label, pass, detail, kind, soft });
  const tag = pass ? green('PASS') : soft ? yellow('NOTE') : red('FAIL');
  console.log(`  ${tag}  ${label}  ${dim(`(${detail})`)}`);
}

/** Assembles one run's result and prints its progress line. */
async function measure(
  test: TestId,
  strategy: string,
  name: string,
  requests: number,
  makeRequest: (i: number) => [string, unknown],
): Promise<{ run: StrategyRun; replies: Reply[] }> {
  await reset();
  const before = await scrape();
  const { replies, wallMs } = await stampede(requests, makeRequest);
  const after = await scrape();
  const run: StrategyRun = {
    test,
    strategy,
    name,
    requests,
    wallMs,
    responses: responses(replies),
    latencyMs: latency(replies),
    samplesMs: replies.map((r) => +r.ms.toFixed(2)),
    server: serverDelta(before, after, strategy),
    database: {},
    assertions: [],
    integrity: 'PASS',
  };
  console.log(
    `  ${bold(strategy)}: ${run.responses.success} × 201 in ${(wallMs / 1000).toFixed(2)} s; ` +
      `rejections: ${codeSummary(run.responses.byCode)}`,
  );
  return { run, replies };
}

function finalize(test: TestResult): TestResult {
  const shared = hardFailures(test.assertions).length > 0;
  for (const r of test.runs) r.integrity = shared || hardFailures(r.assertions).length > 0 ? 'FAIL' : 'PASS';
  return test;
}

const runId = Date.now().toString(36);

// ---------------------------------------------------------------------------
// Test 1: Hot-row stampede (GA inventory)

async function hotRow(strategy: 'optimistic' | 'pessimistic', name: string): Promise<StrategyRun> {
  const { run } = await measure('hot-row', `inventory/${strategy}`, name, 200, (i) => [
    `/api/v1/inventory/book/${strategy}`,
    { showId: SHOW_ID, userId: `t1-${strategy}-${i}`, idempotencyKey: `t1-${runId}-${strategy}-${i}` },
  ]);
  const available = await availableSeats();
  const bookings = await bookingCount();
  run.database = { capacity: GA_SEATS, availableSeats: available, bookings };

  const a = run.assertions;
  check(a, 'double-booking', `${strategy}: no oversell`, available >= 0 && bookings + available === GA_SEATS,
    `${bookings} booked + ${available} left = ${bookings + available}`);
  check(a, 'double-booking', `${strategy}: booking rows match 201 responses`, bookings === run.responses.success,
    `${bookings} rows, ${run.responses.success} × 201`);
  check(a, 'correctness', `${strategy}: no 5xx or network errors`, run.responses.other === 0, `${run.responses.other} other`);
  const sold = available === 0 && bookings === GA_SEATS;
  check(a, 'correctness', `${strategy}: sells all ${GA_SEATS} seats`, sold,
    sold ? 'available_seats = 0, 50 bookings' : `shortfall ${GA_SEATS - bookings}: retries exhausted while seats remained`,
    strategy === 'optimistic');
  return run;
}

// ---------------------------------------------------------------------------
// Test 2: Single-seat stampede (300 users, seat A1)

async function singleSeat(strategy: 'optimistic' | 'pessimistic-nowait' | 'redis-gate', name: string): Promise<StrategyRun> {
  const requests = 300;
  const { run } = await measure('single-seat', `seats/${strategy}`, name, requests, (i) => [
    `/api/v1/seats/lock/${strategy}`,
    { showId: SHOW_ID, userId: `t2-${strategy}-${i}`, seatIds: ['A1'], idempotencyKey: `t2-${runId}-${strategy}-${i}` },
  ]);
  const bookings = await bookingCount();
  run.database = { bookings };

  const a = run.assertions;
  check(a, 'double-booking', `${strategy}: exactly 1 winner (201)`, run.responses.success === 1, `${run.responses.success} × 201`);
  check(a, 'correctness', `${strategy}: ${requests - 1} rejected with 409`, run.responses.rejected === requests - 1,
    `${run.responses.rejected} × 409, ${run.responses.other} other`);
  check(a, 'double-booking', `${strategy}: exactly 1 booking row`, bookings === 1, `${bookings} rows`);
  if (strategy === 'redis-gate') {
    // Winner path: idempotency lookup + BEGIN + UPDATE (CTE) + INSERT + COMMIT.
    const winnerPath = 5;
    check(a, 'correctness', 'redis-gate: rejected requests made 0 PostgreSQL queries', run.server.dbQueries <= winnerPath,
      `${run.server.dbQueries} DB queries in total (winner path is ${winnerPath})`);
  }
  return run;
}

// ---------------------------------------------------------------------------
// Test 3: Overlapping multi-seat requests in opposite orders

async function overlap(strategy: 'pessimistic-nowait' | 'optimistic', name: string): Promise<StrategyRun> {
  // Interleave the two orders so both are in flight at the same moment.
  const { run } = await measure('overlap', `seats/${strategy}`, name, 100, (i) => [
    `/api/v1/seats/lock/${strategy}`,
    {
      showId: SHOW_ID,
      userId: `t3-${strategy}-${i}`,
      seatIds: i % 2 === 0 ? ['A1', 'A2'] : ['A2', 'A1'],
      idempotencyKey: `t3-${runId}-${strategy}-${i}`,
    },
  ]);

  const { rows: seats } = await db.query<{ seat_id: string; status: string; locked_by: string | null }>(
    `SELECT seat_id, status, locked_by FROM show_seats WHERE show_id = $1 AND seat_id IN ('A1', 'A2') ORDER BY seat_id`,
    [SHOW_ID],
  );
  const { rows: bookings } = await db.query<{ user_id: string; seat_ids: string[] }>('SELECT user_id, seat_ids FROM bookings');
  const owner = seats[0]?.locked_by ?? null;
  run.database = {
    seats: Object.fromEntries(seats.map((s) => [s.seat_id, { status: s.status, lockedBy: s.locked_by }])),
    bookings: bookings.map((b) => ({ userId: b.user_id, seatIds: b.seat_ids })),
  };

  const a = run.assertions;
  // A 40P01 surfaces as a 500: the API does not retry deadlocks.
  check(a, 'deadlock', `${strategy}: no 5xx (a deadlock would surface here)`, run.responses.other === 0,
    `${run.responses.other} × 5xx/network`);
  check(a, 'double-booking', `${strategy}: exactly 1 winner`, run.responses.success === 1,
    `${run.responses.success} × 201, ${run.responses.rejected} × 409`);
  const consistent =
    seats.length === 2 &&
    seats.every((s) => s.status === 'LOCKED' && s.locked_by === owner) &&
    bookings.length === 1 &&
    bookings[0]!.user_id === owner &&
    bookings[0]!.seat_ids.join() === 'A1,A2';
  check(a, 'double-booking', `${strategy}: no partial locks (A1 and A2 held by the one booking's user)`, consistent,
    `A1=${seats[0]?.locked_by ?? '-'}, A2=${seats[1]?.locked_by ?? '-'}, ` +
      `bookings=${bookings.map((b) => `${b.user_id}[${b.seat_ids}]`).join(' ')}`);
  return run;
}

// ---------------------------------------------------------------------------
// Report assembly

function git(...args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '****';
    return u.toString();
  } catch {
    return '(unparseable)';
  }
}

async function buildReport(tests: TestResult[], startedAt: number): Promise<Report> {
  const checks = tests.flatMap((t) => [...t.assertions, ...t.runs.flatMap((r) => r.assertions)]);
  const verdict = (kind?: AssertionKind) =>
    checks.some((a) => !a.pass && !a.soft && (kind === undefined || a.kind === kind)) ? 'FAIL' : 'PASS';
  const status = git('status', '--porcelain');
  const report: Report = {
    schemaVersion: 1,
    runId,
    generatedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - startedAt),
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      cpuModel: os.cpus()[0]?.model ?? 'unknown',
      totalMemoryGb: +(os.totalmem() / 1024 ** 3).toFixed(1),
      postgresVersion: await scalar<string>('SELECT version()'),
      git: { commit: git('rev-parse', 'HEAD'), dirty: status === null ? null : status.length > 0 },
      target: { baseUrl: BASE_URL, databaseUrl: redactUrl(DATABASE_URL) },
    },
    serverConfig: {
      source: 'src/tuning.ts in this checkout (matches the server only if it runs the same commit)',
      pgPool: PG_POOL,
      redisClient: REDIS_CLIENT,
      optimisticRetry: OPTIMISTIC_RETRY,
      seatHoldSeconds: SEAT_HOLD_SECONDS,
    },
    clientConfig: {
      httpClient: `undici ${(createRequire(import.meta.url)('undici/package.json') as { version: string }).version}`,
      undiciAgent: AGENT_OPTIONS,
      maxConcurrency: MAX_CONCURRENCY,
      warmUpRequests: MAX_CONCURRENCY,
      verificationPgPool: { max: VERIFY_POOL_MAX },
      latency: 'client-side, request start to fully read body; percentiles by nearest rank',
    },
    tests,
    integrity: {
      zeroDoubleBookings: verdict('double-booking'),
      zeroDeadlocks: verdict('deadlock'),
      allHardAssertions: verdict(),
      failures: [],
      notes: [],
    },
  };
  for (const a of allAssertions(report)) {
    if (a.pass) continue;
    (a.soft ? report.integrity.notes : report.integrity.failures).push(`${a.where}: ${a.label}: ${a.detail}`);
  }
  return report;
}

async function writeReports(report: Report): Promise<string> {
  await mkdir(REPORTS_DIR, { recursive: true });
  const htmlPath = path.join(REPORTS_DIR, 'benchmark-report.html');
  await Promise.all([
    writeFile(path.join(REPORTS_DIR, 'results.json'), `${JSON.stringify(report, null, 2)}\n`),
    writeFile(path.join(REPORTS_DIR, 'REPORT.md'), renderMarkdown(report)),
    writeFile(htmlPath, renderHtml(report)),
  ]);
  return htmlPath;
}

// ---------------------------------------------------------------------------

function heading(text: string): void {
  console.log(`\n${bold(text)}`);
}

async function main(): Promise<void> {
  const startedAt = performance.now();
  console.log(`${bold('bombard')} → ${BASE_URL}  (run ${runId})`);
  const health = await call('GET', '/health');
  if (health.status !== 200) {
    throw new Error(`server not healthy at ${BASE_URL}/health: ${health.status} ${health.code}. Is it running?`);
  }
  await db.query('SELECT 1');
  await warmUp();

  heading('Test 1: Hot-row stampede, 200 concurrent GA bookings for 50 seats');
  const t1 = finalize({
    id: 'hot-row',
    number: 1,
    title: 'Hot-row stampede',
    description: '200 concurrent General Admission bookings against one inventory row holding 50 seats.',
    runs: [await hotRow('optimistic', 'Optimistic'), await hotRow('pessimistic', 'Pessimistic')],
    assertions: [],
  });
  printTestTable(t1);

  heading('Test 2: Single-seat stampede, 300 concurrent requests for seat A1');
  const t2 = finalize({
    id: 'single-seat',
    number: 2,
    title: 'Single-seat stampede',
    description: '300 concurrent requests for seat A1, once per seat strategy. Exactly one may win.',
    runs: [
      await singleSeat('optimistic', 'Optimistic'),
      await singleSeat('pessimistic-nowait', 'Pessimistic NOWAIT'),
      await singleSeat('redis-gate', 'Redis gate'),
    ],
    assertions: [],
  });
  printTestTable(t2);
  console.log(dim('  optimistic and NOWAIT check idempotency in PostgreSQL first (1 query/request); redis-gate checks'));
  console.log(dim('  idempotency and seat holds in Redis, so only the winner reaches PostgreSQL.'));

  heading('Test 3: Overlapping multi-seat stampede, 50 × [A1,A2] + 50 × [A2,A1]');
  console.log(dim('  The API sorts seatIds, so both orders lock A1 then A2. pessimistic-nowait never waits and cannot'));
  console.log(dim('  deadlock by construction; optimistic is also run because its UPDATEs do block on row locks.'));
  const deadlocksBefore = await deadlockCount();
  const t3Runs = [await overlap('pessimistic-nowait', 'Pessimistic NOWAIT'), await overlap('optimistic', 'Optimistic')];
  // Backends flush their stats to pg_stat_database when idle, at most every 10 s
  // (PGSTAT_IDLE_INTERVAL); wait past that so a deadlock could not be missed.
  process.stdout.write(dim('  waiting 11 s for PostgreSQL to flush deadlock statistics...'));
  await sleep(11_000);
  const deadlocks = (await deadlockCount()) - deadlocksBefore;
  console.log(dim(' done'));
  const t3Shared: Assertion[] = [];
  check(t3Shared, 'deadlock', 'pg_stat_database: 0 deadlocks (40P01) during Test 3', deadlocks === 0, `${deadlocks} deadlocks`);
  const t3 = finalize({
    id: 'overlap',
    number: 3,
    title: 'Overlapping multi-seat stampede',
    description: '50 requests for [A1, A2] and 50 for [A2, A1], fired together. Exactly one may win, with no deadlocks.',
    runs: t3Runs,
    assertions: t3Shared,
  });
  printTestTable(t3);

  heading('Summary');
  const report = await buildReport([t1, t2, t3], startedAt);
  printSummary(report);

  const htmlPath = await writeReports(report);
  const passed = report.integrity.allHardAssertions === 'PASS';
  console.log(passed ? `\n${green('All hard assertions passed.')}` : `\n${red(`${report.integrity.failures.length} assertion(s) failed.`)}`);
  console.log(`\nReports written to ${path.relative(process.cwd(), REPORTS_DIR) || '.'}/: results.json, REPORT.md, benchmark-report.html`);
  console.log(`Open the dashboard: ${bold(pathToFileURL(htmlPath).href)}`);
  process.exitCode = passed ? 0 : 1;
}

try {
  await main();
} catch (err) {
  console.error(`\n${red('bombard aborted:')} ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await Promise.allSettled([db.end(), agent.close()]);
}
