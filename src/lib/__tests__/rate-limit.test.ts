// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RateLimiter, createRateLimiter } from '../rate-limit';

describe('RateLimiter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should start with max tokens', () => {
    const limiter = new RateLimiter({ maxTokens: 10, refillRate: 1, refillInterval: 1000 });
    const result = limiter.check('test-key');
    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(10);
  });

  it('should decrement tokens on consume', () => {
    const limiter = new RateLimiter({ maxTokens: 10, refillRate: 1, refillInterval: 1000 });
    const result = limiter.consume('test-key');
    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(9);
  });

  it('should reject when tokens exhausted', () => {
    const limiter = new RateLimiter({ maxTokens: 2, refillRate: 1, refillInterval: 1000 });
    limiter.consume('test-key');
    limiter.consume('test-key');
    const result = limiter.consume('test-key');
    expect(result.allowed).toBe(false);
    expect(result.remaining).toBe(0);
  });

  it('should refill tokens after interval', () => {
    const limiter = new RateLimiter({ maxTokens: 10, refillRate: 2, refillInterval: 1000 });
    limiter.consume('test-key');
    limiter.consume('test-key');
    limiter.consume('test-key');
    expect(limiter.check('test-key').remaining).toBe(7);

    vi.advanceTimersByTime(1000);
    const result = limiter.check('test-key');
    expect(result.remaining).toBe(9);
  });

  it('should track different keys independently', () => {
    const limiter = new RateLimiter({ maxTokens: 5, refillRate: 1, refillInterval: 1000 });
    limiter.consume('key-a');
    limiter.consume('key-a');
    limiter.consume('key-b');

    expect(limiter.check('key-a').remaining).toBe(3);
    expect(limiter.check('key-b').remaining).toBe(4);
  });

  it('should not consume tokens on check', () => {
    const limiter = new RateLimiter({ maxTokens: 10, refillRate: 1, refillInterval: 1000 });
    limiter.check('test-key');
    limiter.check('test-key');
    limiter.check('test-key');
    expect(limiter.check('test-key').remaining).toBe(10);
  });

  it('should not exceed max tokens on refill', () => {
    const limiter = new RateLimiter({ maxTokens: 10, refillRate: 5, refillInterval: 1000 });
    vi.advanceTimersByTime(5000);
    const result = limiter.check('test-key');
    expect(result.remaining).toBe(10);
  });

  it('rejects new sources at capacity without resetting a restricted source', () => {
    const limiter = new RateLimiter({ maxTokens: 2, refillRate: 1, refillInterval: 1000, maxBuckets: 2 });
    limiter.consume('restricted');
    limiter.consume('restricted');
    limiter.consume('other');
    for (let i = 0; i < 100; i++) expect(limiter.consume(`new-${i}`).allowed).toBe(false);
    expect(limiter.consume('restricted')).toMatchObject({ allowed: false, remaining: 0 });
    vi.advanceTimersByTime(1000);
    expect(limiter.consume('new-after-idle').allowed).toBe(true);
    expect(limiter.check('restricted').remaining).toBe(1);
    expect(limiter.consume('restricted').remaining).toBe(0);
    expect(limiter.consume('restricted').allowed).toBe(false);
  });

  it('reclaims idle full buckets in bounded batches without discarding exhausted buckets', () => {
    const limiter = new RateLimiter({ maxTokens: 3, refillRate: 1, refillInterval: 1000, maxBuckets: 100 });
    for (let i = 0; i < 100; i++) {
      limiter.consume(`old-${i}`);
      if (i % 2) { limiter.consume(`old-${i}`); limiter.consume(`old-${i}`); }
    }
    expect(limiter.consume('overflow').allowed).toBe(false);
    vi.advanceTimersByTime(1000);
    for (let i = 0; i < 50; i++) expect(limiter.consume(`replacement-${i}`).allowed).toBe(true);
    for (let i = 1; i < 100; i += 2) expect(limiter.check(`old-${i}`).remaining).toBe(1);
    expect(limiter.consume('still-full').allowed).toBe(false);
  });
});

describe('createRateLimiter', () => {
  it('should create a rate limiter with provided options', () => {
    const limiter = createRateLimiter({ maxTokens: 100, refillRate: 10, refillInterval: 60000 });
    expect(limiter).toBeInstanceOf(RateLimiter);
  });
});
