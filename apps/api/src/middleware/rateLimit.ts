import type { NextFunction, Response } from 'express';
import type { AuthenticatedRequest } from './auth.js';

export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  message: string;
}

/**
 * Per-user sliding-window rate limiter middleware. Always runs after requireAuth
 * so limits are strictly isolated per authenticated userId.
 */
export function createUserRateLimiter(options: RateLimiterOptions) {
  const buckets = new Map<string, number[]>();

  return function rateLimit(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): void {
    const key = req.auth?.userId ?? req.ip ?? 'anonymous';
    const now = Date.now();
    const cutoff = now - options.windowMs;

    const existing = buckets.get(key) ?? [];
    const active = existing.filter((ts) => ts > cutoff);

    // Periodically prune expired keys to keep memory bounded
    if (buckets.size > 500) {
      for (const [k, stamps] of buckets.entries()) {
        if (stamps.every((ts) => ts <= cutoff)) {
          buckets.delete(k);
        }
      }
    }

    res.setHeader('X-RateLimit-Limit', String(options.maxRequests));

    if (active.length >= options.maxRequests) {
      const oldestActive = active[0] ?? now;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldestActive + options.windowMs - now) / 1000)
      );
      buckets.set(key, active);
      res.setHeader('X-RateLimit-Remaining', '0');
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({
        error: `${options.message} Please wait ${retryAfterSeconds}s and try again.`,
        retryAfterSeconds,
      });
      return;
    }

    active.push(now);
    buckets.set(key, active);
    res.setHeader(
      'X-RateLimit-Remaining',
      String(Math.max(0, options.maxRequests - active.length))
    );
    next();
  };
}
