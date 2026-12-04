import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { createApp } from './app.js';
import { redis } from './cache/redis.js';
import { config } from './config.js';
import { runMigrations } from './db/migrate.js';
import { pool } from './db/pool.js';
import { logger } from './logger.js';
import { observePool } from './metrics.js';

let shuttingDown = false;
let server: Server | undefined;

function closeServer(srv: Server): Promise<void> {
  // Stops accepting connections, closes idle keep-alive sockets (Node >= 19),
  // and resolves once in-flight requests have finished.
  return new Promise((resolve, reject) => {
    srv.close((err) => (err ? reject(err) : resolve()));
  });
}

async function closeRedis(): Promise<void> {
  if (redis.status === 'ready') {
    await redis.quit(); // flushes pending commands, then sends QUIT
  } else {
    redis.disconnect(); // not connected: don't wait on a reconnect loop
  }
}

async function shutdown(reason: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ reason }, 'graceful shutdown started');

  const forceExit = setTimeout(() => {
    logger.fatal({ timeoutMs: config.SHUTDOWN_TIMEOUT_MS }, 'graceful shutdown timed out; forcing exit');
    process.exit(1);
  }, config.SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();

  // Each step runs even if an earlier one fails, so we never leak a resource.
  const steps: Array<[string, () => Promise<void>]> = [];
  const srv = server;
  if (srv) steps.push(['HTTP server closed', () => closeServer(srv)]); // absent if startup failed
  steps.push(['PostgreSQL pool drained', () => pool.end()], ['Redis disconnected', closeRedis]);
  for (const [done, step] of steps) {
    try {
      await step();
      logger.info(done);
    } catch (err) {
      exitCode = 1;
      logger.error({ err, step: done }, 'shutdown step failed');
    }
  }

  clearTimeout(forceExit);
  logger.info({ exitCode }, 'shutdown complete');
  process.exit(exitCode);
}

async function main(): Promise<void> {
  await redis.connect();
  logger.info('Redis connected');

  await runMigrations(pool, logger);
  logger.info('migrations up to date');

  observePool(pool);
  const app = createApp({ pool, redis, isShuttingDown: () => shuttingDown });
  server = createServer(app);
  // Outlive common LB idle timeouts (AWS ALB: 60s) so the LB, not us,
  // closes idle sockets; avoids racing a request onto a closing socket.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  server.listen(config.PORT, config.HOST);
  await once(server, 'listening');
  logger.info({ host: config.HOST, port: config.PORT }, 'HTTP server listening');
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));

process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'unhandled promise rejection');
  void shutdown('unhandledRejection', 1);
});
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'uncaught exception');
  void shutdown('uncaughtException', 1);
});

main().catch((err: unknown) => {
  logger.fatal({ err }, 'startup failed');
  void shutdown('startup failure', 1);
});
