import { randomUUID } from 'node:crypto';
import express, { type Express } from 'express';
import { pinoHttp } from 'pino-http';
import { logger } from './logger.js';
import { metricsHandler } from './metrics.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { apiRouter } from './routes/api.js';
import { healthRouter, type HealthDeps } from './routes/health.js';

export type AppDeps = HealthDeps;

// Accept an upstream request id (gateway, LB) only if it looks sane.
const REQUEST_ID = /^[\w.:-]{1,128}$/;

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');

  app.use(
    pinoHttp({
      logger,
      genReqId: (req, res) => {
        const incoming = req.headers['x-request-id'];
        const id = typeof incoming === 'string' && REQUEST_ID.test(incoming) ? incoming : randomUUID();
        res.setHeader('x-request-id', id);
        return id;
      },
      customLogLevel: (_req, res, err) => {
        if (err || res.statusCode >= 500) return 'error';
        if (res.statusCode >= 400) return 'warn';
        return 'info';
      },
      // Probes and the 2s Prometheus scrape would otherwise dominate the logs.
      autoLogging: {
        ignore: (req) => req.url === '/health' || req.url === '/metrics',
      },
    }),
  );

  // While draining, ask keep-alive clients to reconnect elsewhere.
  app.use((_req, res, next) => {
    if (deps.isShuttingDown()) res.setHeader('Connection', 'close');
    next();
  });

  app.use(express.json({ limit: '100kb' }));

  app.use(healthRouter(deps));
  app.get('/metrics', metricsHandler);
  app.use('/api/v1', apiRouter(deps));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
