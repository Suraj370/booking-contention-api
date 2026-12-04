import type { ErrorRequestHandler, RequestHandler } from 'express';
import pg from 'pg';
import { ZodError } from 'zod';
import { AppError, type ErrorBody } from '../errors.js';

// SQLSTATE lock_not_available: raised by FOR UPDATE NOWAIT and by lock_timeout.
const PG_LOCK_NOT_AVAILABLE = '55P03';

interface Mapped {
  status: number;
  code: string;
  message: string;
  details?: unknown;
}

/** Errors from body-parser / http-errors carry a status and an expose flag. */
interface HttpLikeError {
  status: number;
  expose?: boolean;
  type?: string;
  message: string;
}

function isHttpLikeError(err: unknown): err is HttpLikeError {
  return (
    err instanceof Error &&
    typeof (err as Partial<HttpLikeError>).status === 'number'
  );
}

const CLIENT_ERROR_CODES: Record<number, string> = {
  400: 'BAD_REQUEST',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
};

function mapError(err: unknown): Mapped {
  if (err instanceof ZodError) {
    return {
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      details: err.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
        code: issue.code,
      })),
    };
  }

  if (err instanceof pg.DatabaseError && err.code === PG_LOCK_NOT_AVAILABLE) {
    return {
      status: 409,
      code: 'RESOURCE_LOCKED',
      message: 'The requested resource is locked by another transaction. Retry shortly.',
    };
  }

  if (err instanceof AppError) {
    return { status: err.status, code: err.code, message: err.message, details: err.details };
  }

  // Malformed JSON, oversized body, bad charset, etc. from express.json().
  if (isHttpLikeError(err) && err.status >= 400 && err.status < 500 && err.expose !== false) {
    return {
      status: err.status,
      code:
        err.type === 'entity.parse.failed'
          ? 'INVALID_JSON'
          : (CLIENT_ERROR_CODES[err.status] ?? 'CLIENT_ERROR'),
      message: err.message,
    };
  }

  return { status: 500, code: 'INTERNAL_ERROR', message: 'Internal server error' };
}

export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  // Response already streaming: let Express abort the connection.
  if (res.headersSent) {
    next(err);
    return;
  }

  const mapped = mapError(err);

  if (mapped.status >= 500) {
    req.log.error({ err }, 'unhandled error');
  } else if (mapped.status === 409) {
    req.log.info({ code: mapped.code }, 'lock contention');
  }

  const body: ErrorBody = {
    error: {
      code: mapped.code,
      message: mapped.message,
      ...(mapped.details !== undefined && { details: mapped.details }),
      requestId: String(req.id),
    },
  };
  res.status(mapped.status).json(body);
};

export const notFoundHandler: RequestHandler = (req, res) => {
  const body: ErrorBody = {
    error: {
      code: 'NOT_FOUND',
      message: `Route ${req.method} ${req.path} not found`,
      requestId: String(req.id),
    },
  };
  res.status(404).json(body);
};
