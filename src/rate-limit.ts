export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
  remaining: number;
}

interface Bucket {
  count: number;
  resetAt: number;
}

/**
 * Bounded in-memory fixed-window rate limiter for per-IP abuse protection.
 */
export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly windowMs: number,
    private readonly maxRequests: number,
    private readonly maxKeys = 10_000,
  ) {}

  check(key: string, nowMs = Date.now()): RateLimitDecision {
    if (this.maxRequests <= 0) {
      return { allowed: true, retryAfterSeconds: 0, remaining: Number.MAX_SAFE_INTEGER };
    }

    const existing = this.buckets.get(key);
    if (!existing || existing.resetAt <= nowMs) {
      if (this.buckets.size >= this.maxKeys) {
        this.pruneExpired(nowMs);
        if (this.buckets.size >= this.maxKeys) {
          const oldestKey = this.buckets.keys().next().value;
          if (oldestKey !== undefined) this.buckets.delete(oldestKey);
        }
      }
      this.buckets.set(key, { count: 1, resetAt: nowMs + this.windowMs });
      return {
        allowed: true,
        retryAfterSeconds: Math.ceil(this.windowMs / 1000),
        remaining: Math.max(0, this.maxRequests - 1),
      };
    }

    if (existing.count >= this.maxRequests) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000)),
        remaining: 0,
      };
    }

    existing.count += 1;
    return {
      allowed: true,
      retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000)),
      remaining: Math.max(0, this.maxRequests - existing.count),
    };
  }

  private pruneExpired(nowMs: number): void {
    for (const [k, bucket] of this.buckets) {
      if (bucket.resetAt <= nowMs) {
        this.buckets.delete(k);
      }
    }
  }
}
