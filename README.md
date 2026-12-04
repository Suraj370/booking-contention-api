# booking-contention-api

Backend for a high-concurrency seat-booking system (BookMyShow-style). Every
row lock is taken with raw, parameterized SQL (no ORM), so the locking
behavior is fully visible in the code.

**Stack:** Node.js 26 · TypeScript (strict, ESM) · Express 5 · PostgreSQL 16 (`pg`) · Redis 7 (`ioredis`) · Zod · pino · Prometheus (`prom-client`) · Grafana

## Quick start

```bash
cp .env.example .env     # defaults match docker-compose.yml
npm install
npm run infra:up         # PostgreSQL 16, Redis 7, Prometheus, Grafana
npm run dev              # tsx watch; migrations run on boot
curl localhost:3000/health
curl -X POST localhost:3000/api/v1/admin/reset   # seed show 1 before booking
```

Grafana opens on the **Booking Contention** dashboard at
http://localhost:3001 (anonymous read-only access; log in as `admin`/`admin` to
edit). Prometheus runs at http://localhost:9090.

Production: `npm run build && npm start`.

| Script              | What it does                                      |
| ------------------- | ------------------------------------------------- |
| `npm run dev`       | Run from source with reload (`tsx watch`)         |
| `npm run build`     | Compile `src/` to `dist/`                         |
| `npm start`         | Run `dist/index.js` (loads `.env` if present)     |
| `npm run typecheck` | Type-check `src/`, `scripts/` and `tests/` without emitting |
| `npm test`          | Integration tests against real Postgres and Redis (see [Testing](#testing-npm-test)) |
| `npm run bombard`   | Run the stampede tests against a running server   |
| `npm run infra:up`  | Start Postgres, Redis, Prometheus and Grafana     |
| `npm run infra:down`| Stop them (data persists in named volumes)        |

Pipe logs through `npx pino-pretty` for readable output in development.

## Configuration

Read from the environment and validated with Zod at startup. The process exits
with a readable message if any value is invalid.

| Variable              | Default         | Notes                               |
| --------------------- | --------------- | ----------------------------------- |
| `DATABASE_URL`        | required        | `postgres://` or `postgresql://`    |
| `REDIS_URL`           | required        | `redis://` or `rediss://`           |
| `PORT` / `HOST`       | `3000`/`0.0.0.0`|                                     |
| `LOG_LEVEL`           | `info`          | pino level                          |
| `NODE_ENV`            | `development`   |                                     |
| `SHUTDOWN_TIMEOUT_MS` | `10000`         | Graceful-shutdown deadline before a forced exit |
| `ADMIN_TOKEN`         | unset           | If set, admin routes require `x-admin-token`. Admin routes are disabled in production when unset |

The `pg.Pool` is fixed at `max: 50`, `idleTimeoutMillis: 30000`,
`connectionTimeoutMillis: 5000` in [src/db/pool.ts](src/db/pool.ts).

## Layout

```
migrations/001_init.sql        schema (applied automatically on boot)
src/
  index.ts                     bootstrap, migrations, signals, graceful shutdown
  app.ts                       Express app: logging, JSON body, routes, errors
  config.ts                    Zod-validated environment
  logger.ts                    pino instance
  errors.ts                    AppError for expected HTTP failures
  metrics.ts                   Prometheus registry, metrics, GET /metrics handler
  tuning.ts                    pool, Redis, retry and hold settings (side-effect free)
  db/pool.ts                   pg.Pool
  db/query.ts                  strategy-scoped query/transaction helpers (count every statement)
  db/migrate.ts                migration runner
  cache/redis.ts               ioredis client
  cache/seat-holds.ts          Redis gate Lua scripts
  cache/idempotency-cache.ts   idem:<key> replay cache for redis-gate
  cache/redis-recovery.ts      replays hold releases and cache writes missed during a Redis outage
  cache/errors.ts              CacheUnavailableError (Redis could not answer)
  schemas/booking.ts           request bodies and strategy names
  services/bookings.ts         booking rows and idempotency
  services/inventory.ts        GA strategies: optimistic, pessimistic
  services/seats.ts            seat strategies: optimistic, pessimistic-nowait, redis-gate
  services/admin.ts            demo reset
  middleware/validate.ts       validateBody(schema)
  middleware/admin-auth.ts     ADMIN_TOKEN guard
  middleware/error-handler.ts  global error handler and 404 handler
  routes/health.ts             GET /health
  routes/api.ts                /api/v1 routes
scripts/
  bombard.ts                   stampede tests and verification (npm run bombard)
  report/                      terminal, Markdown and HTML report renderers
tests/
  booking-concurrency.test.ts  integration tests (npm test)
  helpers/harness.ts           boots the app in-process against booking_test + Redis DB 15
observability/
  prometheus/prometheus.yml    scrapes host.docker.internal:3000/metrics every 2s
  grafana/provisioning/        Prometheus datasource and dashboard provider
  grafana/dashboards/          Booking Contention dashboard JSON
```

## Schema

- **`show_inventory`** holds General Admission stock: one row per show, which
  every booking decrements. This is deliberately a hot row for contention
  testing. `CHECK (available_seats >= 0)` makes overselling impossible at the
  database level.
- **`show_seats`** holds assigned seats (A1, A2, ...): one row per seat, with
  status `AVAILABLE` → `LOCKED` (temporary hold via `locked_by` and
  `locked_until`) → `BOOKED`. A partial index on `locked_until WHERE status =
  'LOCKED'` lets a sweeper find expired holds cheaply.
- **`bookings`**: `idempotency_key UNIQUE` makes client retries safe.

`version` columns on both inventory tables support optimistic concurrency
(`UPDATE ... WHERE version = $n`).

### Migrations

On every boot, [src/db/migrate.ts](src/db/migrate.ts) applies any
`migrations/NNN_name.sql` file not yet recorded in `schema_migrations`. Each
file runs in its own transaction. The runner:

- takes a Postgres advisory lock, so several instances booting at once
  apply each migration exactly once;
- stores a SHA-256 checksum of each file and **refuses to start** if an
  applied migration has been edited. Add `002_*.sql` instead of editing an
  applied file.

## API

All booking routes take JSON. A new booking returns **201**. A repeat of an
earlier successful request with the same `idempotencyKey` returns **200** with
`"replayed": true` and the original booking. Reusing a key with a different
payload returns **422** `IDEMPOTENCY_KEY_REUSED`.

### `POST /api/v1/inventory/book/:strategy`: General Admission (hot row)

Body: `{ "showId": 1, "userId": "u1", "idempotencyKey": "..." }`. Decrements
`show_inventory.available_seats` and records a `CONFIRMED` booking in the same
transaction.

| Strategy      | How it works | Failure modes |
| ------------- | ------------ | ------------- |
| `optimistic`  | Reads `available_seats, version` without a lock, then runs `UPDATE ... WHERE version = $2 AND available_seats > 0`. On `rowCount = 0` it retries up to 15 times with 2-5 ms jitter. The response includes `attempts`. | 409 `SOLD_OUT`, 409 `CONTENTION_RETRIES_EXHAUSTED` |
| `pessimistic` | `SELECT ... FOR UPDATE`, then decrement, insert, and commit. Concurrent buyers queue on the row lock. | 409 `SOLD_OUT` |

### `POST /api/v1/seats/lock/:strategy`: assigned seats

Body: `{ "showId": 1, "userId": "u1", "seatIds": ["A2", "A1"], "idempotencyKey": "...", "lockTtlSeconds": 600 }`
(1-10 unique ids matching `[A-Z0-9]{1,10}`). Puts each seat on a hold
(`status = 'LOCKED'`, `locked_until = NOW() + lockTtlSeconds`) and records a
`HELD` booking. A seat is takeable if it is `AVAILABLE` or its earlier hold has
expired.

`lockTtlSeconds` is optional and defaults to 600 (`SEAT_HOLD_SECONDS` in
[src/tuning.ts](src/tuning.ts)), which is also the maximum. The minimum is 60 in
production (`SEAT_HOLD_MIN_SECONDS_PRODUCTION`) and 1 otherwise, so tests can
watch a hold expire. The same TTL is used for the Redis gate keys and the
PostgreSQL `locked_until`, so both layers release a seat at the same time.

`seatIds` are always sorted, and SQL orders rows by `seat_id COLLATE "C"`.
Ids are ASCII-only, so both layers use the same byte order: every strategy
locks rows in one canonical order, which rules out deadlocks even when
strategies run concurrently.

| Strategy             | How it works | Failure modes |
| -------------------- | ------------ | ------------- |
| `optimistic`         | Reads versions without locks, then runs one `UPDATE ... WHERE version = $3 AND <takeable>` per seat, in order. Any miss rolls back the whole request. | 409 `SEATS_UNAVAILABLE`, 409 `SEAT_VERSION_CONFLICT` |
| `pessimistic-nowait` | `SELECT ... ORDER BY seat_id FOR UPDATE NOWAIT`. If another transaction holds any row, it fails at once with 55P03 instead of queueing. | 409 `SEAT_LOCKED`, 409 `SEATS_UNAVAILABLE` |
| `redis-gate`         | Answers everything it can from Redis, so rejected requests never reach PostgreSQL (see below). Falls back to `pessimistic-nowait` while Redis is unavailable. | 409 `SEAT_HELD` (0 DB queries), 409 `SEATS_UNAVAILABLE`, 409 `REQUEST_IN_PROGRESS` |

#### The Redis gate path

1. **Idempotency cache.** `GET idem:<idempotencyKey>`. On a hit, the cached
   booking is replayed (200) with **0 PostgreSQL queries**. A different payload
   under the same key gets 422.
2. **Seat locks.** A Lua script checks every `show:<showId>:seat:<seatId>` key
   in canonical order and only then sets them all (`SET NX EX <lockTtlSeconds>`), so a
   request gets all its seats or none. If another request holds any seat, the
   response is 409 `SEAT_HELD` with **0 PostgreSQL queries**.
3. **Winner only.** The PostgreSQL idempotency check, the conditional
   `UPDATE show_seats`, and `INSERT INTO bookings` run in one transaction
   (5 queries in total).
4. **Cache the result.** After commit, `SET idem:<key> <booking JSON> EX 600`,
   so retries take step 1.

Each lock key's value is the request's idempotency key, which marks the
request that holds it. If a retry finds its own lock but no cache entry (the
cache write failed or was evicted), it falls back to one PostgreSQL lookup and
replays the booking instead of reporting `SEAT_HELD`. If the lookup finds
nothing, the original request is still in flight (409 `REQUEST_IN_PROGRESS`).

PostgreSQL stays the source of truth: if Redis loses every key, the gate lets
the retry through, the `UNIQUE` `idempotency_key` check finds the original
booking and replays it, and the freshly taken locks are released. On a
database failure, the winner releases its locks with a compare-and-delete on
its own token.

#### When Redis is down

Redis is an accelerator, not the source of truth, so its failure costs speed,
not correctness. The client is configured to fail fast (`enableOfflineQueue:
false`, `commandTimeout: 1000` in [src/tuning.ts](src/tuning.ts)): while Redis
is disconnected, reconnecting, timed out or refusing writes, a cache call
throws `CacheUnavailableError` at once instead of queueing.

`redis-gate` catches that and serves the request from PostgreSQL alone, using
the `pessimistic-nowait` path: row locks in canonical order give one winner
with no deadlocks against requests that did win the gate, and `NOWAIT` turns
losers away with 409 instead of letting them queue on a hot row and drain the
pool. Clients see the same status codes as with Redis up, never a 500 or 503.
Each fallback increments `redis_gate_fallbacks_total` and logs a warning (at
most one every 10 s).

Writes that Redis missed during the outage are replayed by
[src/cache/redis-recovery.ts](src/cache/redis-recovery.ts) when it reconnects:

- **Hold releases.** A gate winner that loses in PostgreSQL while Redis is
  down can't release its hold. Without the replay, that orphaned hold would
  refuse the seat with `SEAT_HELD` until it expires, even to the client whose
  fallback booking actually won it.
- **Cache entries** for bookings committed through the fallback, so their
  retries replay from Redis as usual.

The replay queue lives in process memory and is capped at 10,000 entries per
kind. If the process dies first, the stale holds still clear when their TTL
runs out.

Unknown seats return 404 `SEATS_NOT_FOUND` from `optimistic` and
`pessimistic-nowait`. `redis-gate` reports them as `SEATS_UNAVAILABLE`.
`redis-gate` uses multi-key Lua, so on Redis Cluster all of a request's keys
must hash to one slot (for example, wrap the show id in a hash tag `{1}`).

### `POST /api/v1/admin/reset`

Truncates `bookings` and resets show 1 to 50 GA seats (`version = 1`). It
re-seeds 100 assigned seats (A1-J10), and removes the `show:1:*` seat locks
and every `idem:*` cache entry from Redis with `SCAN`/`UNLINK` (never `KEYS`).
Cached replays would otherwise point at bookings that no longer exist. It does
not reset Prometheus counters, which
are monotonic. Read them with `rate()`/`increase()` over the test window.

### Measured locally

300 concurrent GA requests against 50 seats (one instance, pool of 50):

| Strategy      | Sold | Rejected                   | Retries | DB queries | Wall time |
| ------------- | ---- | -------------------------- | ------- | ---------- | --------- |
| `optimistic`  | 33   | 267 contention, 17 seats left unsold | 4,265 | 18,593 | 1.5 s |
| `pessimistic` | 50   | 250 sold out               | 0       | 1,300      | 0.36 s    |

On a single hot row, optimistic locking degrades into a retry storm and leaves
inventory unsold, while queueing on the row lock is both faster and complete.

## Metrics and dashboards

`GET /metrics` serves the Prometheus text format (`Content-Type:
register.contentType`) from a dedicated `prom-client` registry. It includes the
default process and Node.js metrics (`nodejs_eventloop_lag_*`,
`process_cpu_*`, memory, GC) and these series:

| Metric | Type | Labels | Meaning |
| ------ | ---- | ------ | ------- |
| `booking_requests_total` | Counter | `strategy`, `outcome` | Every request to a booking route. `outcome`: `success`, `replayed` (idempotent repeat), `sold_out`, `contention`, `error` |
| `booking_retries_total` | Counter | `strategy` | Optimistic re-attempts after a version conflict |
| `db_queries_total` | Counter | `strategy`, `operation` | Every statement sent to PostgreSQL. `operation` is the SQL verb (`select`, `update`, `begin`, `commit`, `rollback`, ...) |
| `booking_duration_seconds` | Histogram | `strategy` | End-to-end request latency, including validation, lock waits and retries. Buckets 5 ms to 2.5 s |
| `pg_pool_waiting_clients` | Gauge | none | `pool.waitingCount`, sampled at scrape time |
| `redis_gate_fallbacks_total` | Counter | `operation` | `redis-gate` requests served by PostgreSQL because Redis could not answer. `operation` is the Redis call that failed: `idempotency_cache_get` or `acquire_seat_holds` |

`strategy` values are namespaced by route, so the two optimistic strategies
stay separate: `inventory/optimistic`, `inventory/pessimistic`,
`seats/optimistic`, `seats/pessimistic-nowait`, `seats/redis-gate`. DB work
from the reset endpoint is labelled `admin`. An unknown `:strategy` path
segment is recorded as `inventory/invalid` or `seats/invalid`, so arbitrary
URLs cannot create new series.

Outcome rules: `sold_out` means committed state says no stock or the seat is
taken (`SOLD_OUT`, `SEATS_UNAVAILABLE`). `contention` means the request lost a
race and could succeed if retried (`CONTENTION_RETRIES_EXHAUSTED`,
`SEAT_LOCKED`, `SEAT_HELD`, `SEAT_VERSION_CONFLICT`). Everything else that
fails, including validation errors, is `error`.

`/metrics` is unauthenticated, like most scrape endpoints. Restrict it at the
network level in production.

### Grafana dashboard

The provisioned **Booking Contention** dashboard (refreshes every 5 s) has
these panels:

| Panel | Query |
| ----- | ----- |
| Retry Rate | `sum by (strategy) (rate(booking_retries_total[$__rate_interval]))` |
| DB Queries/sec | `sum by (strategy) (rate(db_queries_total[$__rate_interval]))` |
| p99 Latency | `histogram_quantile(0.99, sum by (le, strategy) (rate(booking_duration_seconds_bucket[$__rate_interval])))` |
| PG Pool Waiting Connections | `max by (instance) (pg_pool_waiting_clients)` |
| Booking Outcomes/sec | `sum by (strategy, outcome) (rate(booking_requests_total[$__rate_interval]))` (stacked) |

The datasource sets `timeInterval: 2s` to match the scrape interval, so
`$__rate_interval` resolves to about 8 s and short load bursts still show up.
Prometheus reaches the API through `host.docker.internal`. The compose file
maps that name with `host-gateway`, so it also works on Linux.

## Testing: `npm test`

[tests/booking-concurrency.test.ts](tests/booking-concurrency.test.ts) uses
Node's built-in runner (`node:test` and `node:assert/strict`, run through
`tsx --test`). It boots the real app in-process on an ephemeral port and sends
real HTTP requests. Start the containers first (`npm run infra:up`); no
server needs to be running. The whole suite takes about 10 s.

It runs against its own database, `booking_test` (created and migrated on
first run), and Redis DB 15, so it never touches dev or benchmark data.
Override them with `TEST_DATABASE_URL` and `TEST_REDIS_URL`. The database name
must contain `test`, because each test truncates `bookings`. Logs are silent;
set `TEST_LOG_LEVEL=debug` to see them. Each test starts from the reset demo
fixture.

| Test | Strategies | What it proves |
| ---- | ---------- | -------------- |
| A: 25 requests for seat A1 | `redis-gate`, `pessimistic-nowait` | Exactly one 201 and 24 409s, with one booking row. Retrying the winner's idempotency key returns 200 with the same booking id and adds no row. |
| B: hold expiry | all three | `user_A` holds B1 with `lockTtlSeconds: 2`, so the Redis key TTL and `locked_until` are both at most 2 s away. `user_B` gets 409 straight away. After 2.3 s, the same request gets 201, B1 shows `locked_by = 'user_B'`, and its version has gone up by one. |
| C: opposite seat orders | all three | 20 × `[C1,C2]` and 20 × `[C2,C1]` sent together give one winner holding both seats, no partial holds, and no change in `pg_stat_database.deadlocks` (each pool connection's stats are flushed with `pg_stat_force_next_flush()` before reading). |
| D1: connection drops mid-burst | `redis-gate` | 20 requests for D1. The first request takes the Redis hold, then the client is disconnected before any other request reaches Redis. Result: one 201, 19 409s, one booking row, and 19 fallbacks. After Redis reconnects, the hold on D1 is either gone or owned by the PostgreSQL winner, and retrying the winner returns 200. |
| D2: Redis stops answering | `redis-gate` | `CLIENT PAUSE` keeps connections open but leaves every command unanswered, so the commands time out. All 20 requests fall back: one 201, 19 409s, one row. |

New bookings return 201 Created, and idempotent replays return 200, so the
tests assert those codes.

## Load testing: `npm run bombard`

[scripts/bombard.ts](scripts/bombard.ts) runs three stampede tests one after
another against a running server, checks the results directly in
PostgreSQL, and prints comparison tables. Requests go through an undici
`Agent` with one keep-alive socket per in-flight request, opened before the
first test, so the client never queues requests or pays for TCP handshakes
during a stampede.

### Running it

```bash
npm run infra:up                       # Postgres, Redis, Prometheus, Grafana
npm run build && LOG_LEVEL=warn npm start   # in a second terminal
npm run bombard                        # takes about 20 s
```

Settings come from the environment (or `.env`): `BOMBARD_URL` (default
`http://localhost:3000`), `DATABASE_URL`, and `ADMIN_TOKEN` if the server sets
one. Keep the Grafana dashboard (http://localhost:3001) open while it runs to
watch each stampede as it happens.

The script exits 1 if any hard assertion fails, so it works as a CI gate.

### Reports

After the three tests, the script prints a comparison table per test (Strategy,
Success, Rejected (409), Retries, Total DB Queries, p50/p95/p99, Integrity
Check) and writes three files to `reports/` (gitignored, overwritten each run):

| File | Contents |
| ---- | -------- |
| `results.json` | Everything measured: per-run responses by error code, latency stats and every request's latency, DB queries by SQL operation, retries, post-run database state, and every assertion. Also records the timestamp, Node.js and PostgreSQL versions, host CPU and memory, git commit (and whether the tree was dirty), and the server's pool, Redis and retry settings from [src/tuning.ts](src/tuning.ts), so a run can be reproduced. |
| `REPORT.md` | GitHub-flavored Markdown tables for Tests 1–3 plus integrity results, ready to paste into this README. |
| `benchmark-report.html` | A standalone dark-theme dashboard: PASS/FAIL badges for zero double-bookings and zero deadlocks, and charts for hot-row retries vs DB queries, latency percentiles across strategies, and DB queries per seat strategy split by query type. Charts load Chart.js from jsDelivr (pinned with a subresource integrity hash). The data tables below them work offline. |

The run ends by printing a clickable `file://` link to the dashboard.

### What each test checks

| Test | Load | Hard assertions | What it shows |
| ---- | ---- | --------------- | ------------- |
| 1. Hot row | 200 concurrent GA bookings for 50 seats, optimistic then pessimistic | Booked + remaining = 50 (no overselling); booking rows = 201 responses; no 5xx. Pessimistic must sell all 50. | Optimistic runs out of retries and leaves seats unsold. This is reported as a `NOTE` with the exact shortfall, not a failure. |
| 2. Single seat | 300 concurrent requests for seat `A1`, once per seat strategy | Exactly 1 × 201, 299 × 409, 1 booking row. For `redis-gate`, no more than 5 DB queries in total (the winner's path), proving the 299 losers made none. | Compares DB queries and p99 latency. `redis-gate` turns losers away before they reach Postgres. |
| 3. Overlap | 50 × `[A1,A2]` + 50 × `[A2,A1]` at once, run against `pessimistic-nowait` and `optimistic` | No 5xx; `pg_stat_database.deadlocks` unchanged; exactly 1 winner; A1 and A2 both held by that winner's user | Canonical lock ordering. `NOWAIT` never waits, so it cannot deadlock by construction. `optimistic` is included because its `UPDATE`s do block on row locks. |

Prometheus counters only go up, so per-run "DB queries" and "Retries" are the
increase in `/metrics` between the start and end of each run, filtered by
strategy label. Test 3 waits 11 s before reading `pg_stat_database`, because
backends can take up to 10 s to flush their statistics when idle. A
deliberately caused deadlock was confirmed to appear in the counter within
that window.

### Sample run (local, pool of 50)

| Test | Strategy | Result | p99 | DB queries |
| ---- | -------- | ------ | --- | ---------- |
| 1 | inventory/optimistic | 34/50 sold, 2,803 retries | 1.31 s | 12,246 |
| 1 | inventory/pessimistic | 50/50 sold | 0.33 s | 900 |
| 2 | seats/optimistic | 1 winner | 560 ms | 1,405 (4.68/request) |
| 2 | seats/pessimistic-nowait | 1 winner | 478 ms | 1,211 (4.04/request) |
| 2 | seats/redis-gate | 1 winner | 362 ms | **5** (winner only; 299 losers made 0 queries) |
| 3 | both | 1 winner each, 0 deadlocks, no partial holds | 142–177 ms | n/a |

The optimistic shortfall varies between runs (16 to 26 unsold seats observed).

## Error responses

All errors share one shape:

```json
{ "error": { "code": "RESOURCE_LOCKED", "message": "...", "details": [], "requestId": "..." } }
```

| Cause                                                       | Status | `code`                |
| ----------------------------------------------------------- | ------ | --------------------- |
| Zod validation failure (`validateBody`)                     | 400    | `VALIDATION_ERROR`    |
| Malformed JSON body                                         | 400    | `INVALID_JSON`        |
| Body over 100 kB                                            | 413    | `PAYLOAD_TOO_LARGE`   |
| PostgreSQL `55P03` (`FOR UPDATE NOWAIT`, `lock_timeout`)    | 409    | `RESOURCE_LOCKED`     |
| Thrown `AppError(status, code, message)`                    | as set | as set                |
| Unknown route                                               | 404    | `NOT_FOUND`           |
| Anything else                                               | 500    | `INTERNAL_ERROR` (no internal details leaked; full error is logged) |

Express 5 forwards rejected promises from async handlers to the error
handler, so routes need no try/catch wrappers.

Every response carries an `x-request-id` header. A valid incoming
`x-request-id` is reused, which lets traces span services.

### Writing a validated route

```ts
const CreateBooking = z.object({ showId: z.number().int().positive(), seatIds: z.array(z.string()).min(1) });

router.post('/bookings', validateBody(CreateBooking), async (req, res) => {
  req.body.showId; // typed as number
});
```

## Health and shutdown

`GET /health` probes Postgres (`SELECT 1`) and Redis (`PING`) in parallel, each
with a 3 s timeout. It returns `200 {"status":"ok"}`, or `503` if a dependency
is down or the process is shutting down.

On `SIGINT` or `SIGTERM` the process:

1. switches `/health` to 503 and sends `Connection: close` on new responses;
2. calls `server.close()`, which stops accepting connections and waits for
   in-flight requests;
3. drains the `pg.Pool` (`pool.end()`);
4. disconnects Redis (`QUIT`).

If this takes longer than `SHUTDOWN_TIMEOUT_MS`, the process force-exits with
code 1. Uncaught exceptions and unhandled rejections trigger the same sequence,
also exiting with code 1.

> **Containers:** Node running as PID 1 ignores signals until its handlers are
> registered, and never reaps zombie processes. Run it with `docker run --init`
> (or `tini`) when containerizing.
