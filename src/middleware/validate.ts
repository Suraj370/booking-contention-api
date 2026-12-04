import type { Request, RequestHandler } from 'express';
import type { z } from 'zod';

/**
 * Validates req.body against a Zod schema and replaces it with the parsed
 * output (so defaults, coercions and stripped unknown keys apply downstream).
 * Handlers placed after it on the same route get a typed req.body.
 * On failure the ZodError goes to the global error handler, which returns 400.
 */
export function validateBody<S extends z.ZodType>(
  schema: S,
): RequestHandler<Request['params'], unknown, z.output<S>> {
  return (req, _res, next) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      next(result.error);
      return;
    }
    req.body = result.data;
    next();
  };
}
