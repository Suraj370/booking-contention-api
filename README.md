# booking-contention-api

Backend for a high-concurrency seat-booking system (BookMyShow-style). Every
row lock is taken with raw, parameterized SQL (no ORM), so the locking
behavior is fully visible in the code.

**Stack:** Node.js 26 · TypeScript (strict, ESM) · Express 5 · PostgreSQL 16 (`pg`) · Redis 7 (`ioredis`) · Zod · pino

## Quick start

```bash
cp .env.example .env     # defaults match docker-compose.yml
npm install
npm run db:up            # PostgreSQL 16 + Redis 7, waits until healthy
npm run dev              # tsx watch; migrations run on boot
curl localhost:3000/health
```

Production: `npm run build && npm start`.

| Script              | What it does                                      |
| ------------------- | ------------------------------------------------- |
| `npm run dev`       | Run from source with reload (`tsx watch`)         |
| `npm run build`     | Compile `src/` to `dist/`                         |
| `npm start`         | Run `dist/index.js` (loads `.env` if present)     |
| `npm run typecheck` | Type-check without emitting                       |
| `npm run db:up`     | Start Postgres and Redis containers               |
| `npm run db:down`   | Stop them (data persists in named volumes)        |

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
  db/pool.ts                   pg.Pool
  db/migrate.ts                migration runner
  cache/redis.ts               ioredis client
  middleware/validate.ts       validateBody(schema)
  middleware/error-handler.ts  global error handler and 404 handler
  routes/health.ts             GET /health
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
