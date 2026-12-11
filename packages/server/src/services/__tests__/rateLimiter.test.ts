/**
 * Rate Limiter Service Tests
 * [Source: Story 2.2 - Task 10]
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';

// We need to reset the module between tests to get a fresh rateLimiter instance
let rateLimiter: typeof import('../rateLimiter').rateLimiter;

const ip = '127.0.0.1';

function attempt(times: number, key: string = ip) {
  for (let i = 0; i < times; i++) rateLimiter.recordAttempt(key);
}

describe('RateLimiter', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    // Reset module to get fresh instance
    vi.resetModules();
    const module = await import('../rateLimiter');
    rateLimiter = module.rateLimiter;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('per-client lockout', () => {
    it('should allow first attempt', () => {
      const result = rateLimiter.canAttempt(ip);
      expect(result.allowed).toBe(true);
      expect(result.retryAfter).toBeUndefined();
    });

    it('should allow attempts under limit', () => {
      attempt(4);
      expect(rateLimiter.canAttempt(ip).allowed).toBe(true);
    });

    it('should block after 5 attempts for 30 seconds', () => {
      attempt(5);
      const result = rateLimiter.canAttempt(ip);
      expect(result.allowed).toBe(false);
      expect(result.retryAfter).toBe(30);
    });

    it('should allow attempt after lockout expires (30 seconds)', () => {
      attempt(5);
      expect(rateLimiter.canAttempt(ip).allowed).toBe(false);

      vi.advanceTimersByTime(30 * 1000);

      expect(rateLimiter.canAttempt(ip).allowed).toBe(true);
    });

    it('should return decreasing retryAfter time', () => {
      attempt(5);
      expect(rateLimiter.canAttempt(ip).retryAfter).toBe(30);

      vi.advanceTimersByTime(10 * 1000);

      const result = rateLimiter.canAttempt(ip);
      expect(result.allowed).toBe(false);
      expect(result.retryAfter).toBe(20);
    });

    it('doubles each further lockout — guessing does not settle into a fixed rate', () => {
      const lockouts: number[] = [];
      for (let round = 0; round < 7; round++) {
        attempt(5);
        const result = rateLimiter.canAttempt(ip);
        expect(result.allowed).toBe(false);
        lockouts.push(result.retryAfter!);
        vi.advanceTimersByTime(result.retryAfter! * 1000);
        expect(rateLimiter.canAttempt(ip).allowed).toBe(true);
      }
      // 30s, 1m, 2m, 4m, 8m, then capped at 15m
      expect(lockouts).toEqual([30, 60, 120, 240, 480, 900, 900]);
    });

    it('starts over after a day without attempts', () => {
      attempt(5);
      vi.advanceTimersByTime(30 * 1000);
      attempt(5); // second lockout: 60s
      expect(rateLimiter.canAttempt(ip).retryAfter).toBe(60);

      vi.advanceTimersByTime(24 * 60 * 60 * 1000);
      expect(rateLimiter.canAttempt(ip).allowed).toBe(true);
      attempt(5);
      expect(rateLimiter.canAttempt(ip).retryAfter).toBe(30);
    });

    it('keeps clients apart', () => {
      attempt(5, '203.0.113.1');
      expect(rateLimiter.canAttempt('203.0.113.1').allowed).toBe(false);
      expect(rateLimiter.canAttempt('203.0.113.2').allowed).toBe(true);
    });
  });

  describe('reset (successful attempt)', () => {
    it('should reset attempt count', () => {
      attempt(4);
      rateLimiter.reset(ip);
      attempt(4);
      expect(rateLimiter.canAttempt(ip).allowed).toBe(true);
    });

    it('should clear lockout and its backoff', () => {
      attempt(5);
      expect(rateLimiter.canAttempt(ip).allowed).toBe(false);

      rateLimiter.reset(ip);
      expect(rateLimiter.canAttempt(ip).allowed).toBe(true);
      attempt(5);
      expect(rateLimiter.canAttempt(ip).retryAfter).toBe(30);
    });
  });

  describe('global ceiling', () => {
    // Fresh address per attempt: the per-client lockout never triggers, so only
    // the global ceiling can stop this — the IP-rotation attack it exists for.
    function rotate(times: number, offset = 0) {
      for (let i = 0; i < times; i++) {
        const key = `198.51.100.${offset + i}`;
        expect(rateLimiter.canAttempt(key).allowed).toBe(true);
        rateLimiter.recordAttempt(key);
      }
    }

    it('caps failed attempts across all clients at 100 per hour', () => {
      rotate(100);
      const result = rateLimiter.canAttempt('198.51.100.250');
      expect(result.allowed).toBe(false);
      expect(result.retryAfter).toBe(60 * 60);
    });

    it('frees slots as the oldest attempts leave the hour window', () => {
      rotate(50);
      vi.advanceTimersByTime(30 * 60 * 1000);
      rotate(50, 50);
      expect(rateLimiter.canAttempt('198.51.100.250').allowed).toBe(false);

      vi.advanceTimersByTime(30 * 60 * 1000);
      expect(rateLimiter.canAttempt('198.51.100.250').allowed).toBe(true);
    });

    it('leaves sign-ins on the server computer itself outside the ceiling', () => {
      rotate(100);
      expect(rateLimiter.canAttempt('198.51.100.250').allowed).toBe(false);

      // The owner at the machine still gets in…
      expect(rateLimiter.canAttempt('loopback').allowed).toBe(true);
      // …but keeps its own per-client lockout
      attempt(5, 'loopback');
      expect(rateLimiter.canAttempt('loopback').retryAfter).toBe(30);
    });

    it('does not count successful attempts', () => {
      for (let i = 0; i < 150; i++) {
        expect(rateLimiter.canAttempt(ip).allowed).toBe(true);
        rateLimiter.recordAttempt(ip);
        rateLimiter.reset(ip);
      }
      expect(rateLimiter.canAttempt('198.51.100.1').allowed).toBe(true);
    });
  });
});
