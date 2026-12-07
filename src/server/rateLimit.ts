import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';

export interface RateLimitConfig {
  windowMs: number;
  maxRequests: number;
  duplicateBurstWindowMs?: number;
  maxDuplicateBurst?: number;
  keyPrefix: string;
  message?: string;
}

interface SlidingBucket {
  timestamps: number[];
}

export function extractClientIp(req: Request): string {
  const raw = req.ip || req.socket?.remoteAddress || '127.0.0.1';
  const normalized = raw.trim();
  if (normalized.startsWith('::ffff:')) {
    return normalized.slice(7);
  }
  return normalized || '127.0.0.1';
}

export function hashIdentifier(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 24);
}

export function computeBodyDigest(body: unknown, rawBody?: Buffer): string {
  try {
    if (rawBody && rawBody.length > 0) {
      return crypto.createHash('sha256').update(rawBody).digest('hex');
    }
    const serialized = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    return crypto.createHash('sha256').update(serialized).digest('hex');
  } catch {
    return crypto.createHash('sha256').update('unserializable').digest('hex');
  }
}

/**
 * Sliding-window per-IP rate limiter with duplicate-repeat burst throttling.
 * Emits standard HTTP 429 + Retry-After header + structured JSON body.
 */
export function createRateLimiter(config: RateLimitConfig) {
  const windowMs = Math.max(1000, config.windowMs);
  const maxRequests = Math.max(1, config.maxRequests);
  const dupWindowMs = Math.max(0, config.duplicateBurstWindowMs ?? 15_000);
  const maxDupBurst = Math.max(1, config.maxDuplicateBurst ?? 4);

  const buckets = new Map<string, SlidingBucket>();
  const dupBuckets = new Map<string, SlidingBucket>();

  const pruneBuckets = (map: Map<string, SlidingBucket>, ttl: number, now: number) => {
    if (map.size < 2000) return;
    const cutoff = now - ttl;
    for (const [k, b] of map.entries()) {
      b.timestamps = b.timestamps.filter((t) => t > cutoff);
      if (b.timestamps.length === 0) {
        map.delete(k);
      }
    }
  };

  return function rateLimitMiddleware(req: Request, res: Response, next: NextFunction) {
    const now = Date.now();
    const clientIp = extractClientIp(req);
    const key = `${config.keyPrefix}:${clientIp}`;

    pruneBuckets(buckets, windowMs, now);
    const bucket = buckets.get(key) ?? { timestamps: [] };
    const cutoff = now - windowMs;
    bucket.timestamps = bucket.timestamps.filter((ts) => ts > cutoff);

    if (bucket.timestamps.length >= maxRequests) {
      const oldest = bucket.timestamps[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.setHeader('X-RateLimit-Limit', String(maxRequests));
      res.setHeader('X-RateLimit-Remaining', '0');
      return res.status(429).json({
        error:
          config.message ||
          `Terlalu banyak permintaan dalam waktu singkat. Coba lagi dalam ${retryAfterSec} detik.`,
        code: 'RATE_LIMITED',
        retryAfterSec,
      });
    }

    // Duplicate identical POST payload burst throttle (prevents accidental double-tap / abuse loops)
    if (dupWindowMs > 0 && req.method === 'POST' && req.body && typeof req.body === 'object') {
      pruneBuckets(dupBuckets, dupWindowMs, now);
      const bodyHash = computeBodyDigest(req.body, req.rawBody).slice(0, 20);
      const dupKey = `${key}:${req.path}:${bodyHash}`;
      const dupBucket = dupBuckets.get(dupKey) ?? { timestamps: [] };
      const dupCutoff = now - dupWindowMs;
      dupBucket.timestamps = dupBucket.timestamps.filter((ts) => ts > dupCutoff);

      if (dupBucket.timestamps.length >= maxDupBurst) {
        const oldestDup = dupBucket.timestamps[0] ?? now;
        const retryAfterSec = Math.max(1, Math.ceil((oldestDup + dupWindowMs - now) / 1000));
        res.setHeader('Retry-After', String(retryAfterSec));
        return res.status(429).json({
          error: `Permintaan berulang yang identik terdeteksi terlalu cepat. Tunggu ${retryAfterSec} detik sebelum mencoba lagi.`,
          code: 'DUPLICATE_REQUEST_THROTTLED',
          retryAfterSec,
        });
      }

      dupBucket.timestamps.push(now);
      dupBuckets.set(dupKey, dupBucket);
    }

    bucket.timestamps.push(now);
    buckets.set(key, bucket);

    res.setHeader('X-RateLimit-Limit', String(maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, maxRequests - bucket.timestamps.length)));
    return next();
  };
}
