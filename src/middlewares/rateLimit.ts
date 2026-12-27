import { NextFunction, Request, Response } from 'express';
import { redis, REDIS_KEYS } from '../config/redis';
import { Errors } from '../utils/errors';

interface RateLimitOptions {
  windowSeconds: number;
  maxRequests: number;
  keyPrefix: string;
}

/**
 * Lightweight Redis fixed-window rate limiter.
 * Fails open if Redis is momentarily unavailable so core API traffic isn't dropped.
 */
export function rateLimit({ windowSeconds, maxRequests, keyPrefix }: RateLimitOptions) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const identity = req.user?.sub || req.ip || 'anonymous';
      const bucket = `${keyPrefix}:${identity}:${Math.floor(Date.now() / (windowSeconds * 1000))}`;
      const key = REDIS_KEYS.rateLimit(bucket);

      const count = await redis.incr(key);
      if (count === 1) {
        await redis.expire(key, windowSeconds + 1);
      }

      const remaining = Math.max(0, maxRequests - count);
      res.setHeader('X-RateLimit-Limit', String(maxRequests));
      res.setHeader('X-RateLimit-Remaining', String(remaining));

      if (count > maxRequests) {
        next(Errors.tooManyRequests());
        return;
      }

      next();
    } catch {
      next();
    }
  };
}
