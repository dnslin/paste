export interface RateLimitOptions {
  maxTokens: number;
  refillRate: number;
  refillInterval: number;
  maxBuckets?: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
}

interface Bucket {
  tokens: number;
  lastRefill: number;
  lastSeen: number;
}

export class RateLimiter {
  private readonly maxTokens: number;
  private readonly refillRate: number;
  private readonly refillInterval: number;
  private readonly maxBuckets: number;
  private readonly buckets: Map<string, Bucket> = new Map();
  private cleanupCursor = this.buckets.entries();

  constructor(options: RateLimitOptions) {
    this.maxTokens = options.maxTokens;
    this.refillRate = options.refillRate;
    this.refillInterval = options.refillInterval;
    this.maxBuckets = options.maxBuckets ?? 10000;
  }

  private getBucket(key: string): Bucket | undefined {
    const now = Date.now();
    this.cleanup(now, key);
    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= this.maxBuckets) return undefined;
      bucket = { tokens: this.maxTokens, lastRefill: now, lastSeen: now };
      this.buckets.set(key, bucket);
    }
    bucket.lastSeen = now;
    return bucket;
  }

  private cleanup(now: number, activeKey: string): void {
    for (let i = 0; i < 32; i++) {
      const entry = this.cleanupCursor.next();
      if (entry.done) {
        this.cleanupCursor = this.buckets.entries();
        break;
      }
      const [key, bucket] = entry.value;
      if (key === activeKey || now - bucket.lastSeen < this.refillInterval) continue;
      this.refill(bucket, now);
      if (bucket.tokens === this.maxTokens) this.buckets.delete(key);
    }
  }

  private refill(bucket: Bucket, now = Date.now()): void {
    const elapsed = now - bucket.lastRefill;
    const intervals = Math.floor(elapsed / this.refillInterval);
    if (intervals > 0) {
      bucket.tokens = Math.min(this.maxTokens, bucket.tokens + intervals * this.refillRate);
      bucket.lastRefill = bucket.lastRefill + intervals * this.refillInterval;
    }
  }

  check(key: string): RateLimitResult {
    const bucket = this.getBucket(key);
    if (!bucket) return { allowed: false, remaining: 0, resetAt: Date.now() + this.refillInterval };
    this.refill(bucket);
    const resetAt = bucket.lastRefill + this.refillInterval;
    return {
      allowed: bucket.tokens > 0,
      remaining: bucket.tokens,
      resetAt,
    };
  }

  consume(key: string): RateLimitResult {
    const bucket = this.getBucket(key);
    if (!bucket) return { allowed: false, remaining: 0, resetAt: Date.now() + this.refillInterval };
    this.refill(bucket);
    const resetAt = bucket.lastRefill + this.refillInterval;
    if (bucket.tokens > 0) {
      bucket.tokens--;
      return { allowed: true, remaining: bucket.tokens, resetAt };
    }
    return { allowed: false, remaining: 0, resetAt };
  }
}

export function createRateLimiter(options: RateLimitOptions): RateLimiter {
  return new RateLimiter(options);
}

export const defaultRateLimiter = createRateLimiter({ maxTokens: 10, refillRate: 10, refillInterval: 60000 });
