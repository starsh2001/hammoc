/**
 * Rate Limiter Service
 * In-memory rate limiting for login attempts
 * [Source: Story 2.2 - AC 5]
 *
 * Two layers, because Hammoc has one account and the password is the only
 * thing between the network and a shell on the host:
 *
 *  - Per client (IPv4 address / IPv6 /64, see throttleKeyForIP): every
 *    MAX_ATTEMPTS attempts lock that client out, and each further lockout
 *    doubles — 30s, 1m, 2m … up to MAX_LOCKOUT_MS. A fixed 30s lockout allowed
 *    one address ~14,000 guesses a day; at the cap it is under 500.
 *  - Global: at most GLOBAL_MAX_ATTEMPTS failed attempts per rolling hour
 *    across all clients, so spreading guesses over many addresses buys no
 *    extra speed. While an attack keeps the ceiling full, new sign-ins from
 *    the network wait for the window to drain; sessions already signed in
 *    are untouched, and sign-ins on the server computer itself
 *    (LOOPBACK_THROTTLE_KEY) are outside the global count — the owner always
 *    has a way in. They still have their own per-client lockout.
 */

import { LOOPBACK_THROTTLE_KEY } from '../utils/networkUtils.js';

const MAX_ATTEMPTS = 5;
const BASE_LOCKOUT_MS = 30 * 1000;
const MAX_LOCKOUT_MS = 15 * 60 * 1000;
/** A client with no attempt for this long starts over (backoff forgotten). */
const IDLE_FORGET_MS = 24 * 60 * 60 * 1000;
const GLOBAL_WINDOW_MS = 60 * 60 * 1000;
const GLOBAL_MAX_ATTEMPTS = 100;
/** Bound on tracked clients — the oldest records go first past it. */
const MAX_TRACKED_CLIENTS = 10_000;

interface AttemptRecord {
  /** Attempts in the current round (resets when a lockout starts). */
  count: number;
  /** Lockouts so far — the exponent of the next lockout's length. */
  lockouts: number;
  lockoutUntil: number | null;
  lastAttemptAt: number;
}

/**
 * Rate limiter for login attempts
 * Singleton class that tracks attempts per client key
 */
class RateLimiterService {
  private attempts: Map<string, AttemptRecord> = new Map();
  /** Times of attempts in the global window, oldest first. */
  private recentAttempts: number[] = [];

  /**
   * Check if a client may attempt now
   * @returns Object with allowed status and optional retryAfter seconds
   */
  canAttempt(key: string): { allowed: boolean; retryAfter?: number } {
    const now = Date.now();
    const record = this.attempts.get(key);

    if (record) {
      if (record.lockoutUntil !== null && now < record.lockoutUntil) {
        return { allowed: false, retryAfter: Math.ceil((record.lockoutUntil - now) / 1000) };
      }
      if (record.lockoutUntil !== null) {
        // Lockout served — a new round begins, but the backoff is remembered.
        record.lockoutUntil = null;
        record.count = 0;
      }
      if (now - record.lastAttemptAt >= IDLE_FORGET_MS) {
        this.attempts.delete(key);
      }
    }

    this.pruneGlobal(now);
    if (key !== LOOPBACK_THROTTLE_KEY && this.recentAttempts.length >= GLOBAL_MAX_ATTEMPTS) {
      const retryAfter = Math.ceil((this.recentAttempts[0] + GLOBAL_WINDOW_MS - now) / 1000);
      return { allowed: false, retryAfter: Math.max(1, retryAfter) };
    }

    return { allowed: true };
  }

  /**
   * Reserve one attempt SYNCHRONOUSLY, before any async verification.
   * Counting after the (async) password compare let a parallel burst pass
   * `canAttempt` en masse before the first failure was recorded — the cap
   * must consume budget at the door. A successful attempt calls reset().
   */
  recordAttempt(key: string): void {
    const now = Date.now();
    if (key !== LOOPBACK_THROTTLE_KEY) this.recentAttempts.push(now);

    let record = this.attempts.get(key);
    if (!record) {
      record = { count: 0, lockouts: 0, lockoutUntil: null, lastAttemptAt: now };
      this.attempts.set(key, record);
      this.evictOverflow();
    }

    record.count += 1;
    record.lastAttemptAt = now;

    if (record.count >= MAX_ATTEMPTS) {
      record.lockouts += 1;
      record.lockoutUntil = now + Math.min(BASE_LOCKOUT_MS * 2 ** (record.lockouts - 1), MAX_LOCKOUT_MS);
      record.count = 0;
    }
  }

  /**
   * Called on a successful attempt: forget the client's record and give back
   * the global slot its attempt reserved — only failures count globally.
   */
  reset(key: string): void {
    this.attempts.delete(key);
    if (key !== LOOPBACK_THROTTLE_KEY) this.recentAttempts.pop();
  }

  private pruneGlobal(now: number): void {
    const cutoff = now - GLOBAL_WINDOW_MS;
    let stale = 0;
    while (stale < this.recentAttempts.length && this.recentAttempts[stale] <= cutoff) stale++;
    if (stale > 0) this.recentAttempts.splice(0, stale);
  }

  private evictOverflow(): void {
    // Map iteration follows insertion order, so the first keys are the oldest.
    for (const key of this.attempts.keys()) {
      if (this.attempts.size <= MAX_TRACKED_CLIENTS) break;
      this.attempts.delete(key);
    }
  }
}

// Export singleton instance
export const rateLimiter = new RateLimiterService();
