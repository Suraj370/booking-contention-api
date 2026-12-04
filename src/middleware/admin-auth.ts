import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import { config } from '../config.js';
import { AppError } from '../errors.js';

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Guards destructive admin routes.
 * - ADMIN_TOKEN set: require a matching x-admin-token header.
 * - Unset outside production: open, for local benchmarking.
 * - Unset in production: disabled.
 */
export const requireAdmin: RequestHandler = (req, _res, next) => {
  const expected = config.ADMIN_TOKEN;
  if (expected === undefined) {
    if (config.NODE_ENV === 'production') {
      throw new AppError(403, 'ADMIN_DISABLED', 'Admin routes are disabled. Set ADMIN_TOKEN to enable them.');
    }
    next();
    return;
  }
  const given = req.get('x-admin-token');
  // Compare fixed-length digests so timing reveals nothing about the token.
  if (given === undefined || !timingSafeEqual(digest(given), digest(expected))) {
    throw new AppError(401, 'UNAUTHORIZED', 'Missing or invalid x-admin-token header.');
  }
  next();
};
