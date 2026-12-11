import { describe, it, expect } from 'vitest';
import {
  normalizeResidencyConfig,
  selectIdleExpired,
  selectLruEvictions,
  RESIDENCY_LIMITS,
  type ResidencyEntryInfo,
} from '../residencyPolicy.js';

// Story 38.5 (Task 6a/6b): the resident-engine resource bounds as a pure classifier —
// idle-timeout sweep + LRU count cap — unit-testable without the (pre-red) socket harness.
describe('residencyPolicy (Story 38.5)', () => {
  const entry = (sessionId: string, lastActivityAt: number): ResidencyEntryInfo => ({ sessionId, lastActivityAt });
  /** A silence cap that is present and plausible, for cases that are not about it. */
  const CAP = 30 * 60_000;

  describe('normalizeResidencyConfig', () => {
    it('lifts a too-small idle timeout to the floor, keeps a valid one', () => {
      expect(normalizeResidencyConfig({ idleTimeoutMs: 500, maxEngines: 8, silenceCapMs: CAP }).idleTimeoutMs)
        .toBe(RESIDENCY_LIMITS.MIN_IDLE_TIMEOUT_MS);
      expect(normalizeResidencyConfig({ idleTimeoutMs: 300_000, maxEngines: 8, silenceCapMs: CAP }).idleTimeoutMs)
        .toBe(300_000);
    });

    it('treats 0/negative as disabled (preserved), not floored', () => {
      expect(normalizeResidencyConfig({ idleTimeoutMs: 0, maxEngines: 0, silenceCapMs: 0 }))
        .toEqual({ idleTimeoutMs: 0, maxEngines: 0, silenceCapMs: 0 });
      expect(normalizeResidencyConfig({ idleTimeoutMs: -5, maxEngines: -1, silenceCapMs: -1 }))
        .toEqual({ idleTimeoutMs: 0, maxEngines: 0, silenceCapMs: 0 });
    });

    it('carries the silence cap through, treating a negative one as "no budget" (Story BS-20)', () => {
      // The value arrives already clamped by resolveLedgerHoldInactivityMs, so this only
      // has to pass it along — and answer a nonsense one with 0, which the registry reads
      // as "the tail axis protects nothing", never as "protect forever".
      //
      // There is deliberately no "absent" case to assert: the cap is REQUIRED of callers
      // while the two bounds stay optional, so a wiring site that drops it fails to
      // compile. Omission would otherwise normalize to 0 and disable the whole tail axis
      // with no type error, no failing test and no log line.
      expect(normalizeResidencyConfig({ silenceCapMs: 45 * 60_000 }).silenceCapMs).toBe(45 * 60_000);
      expect(normalizeResidencyConfig({ idleTimeoutMs: 60_000, maxEngines: 4, silenceCapMs: CAP }).silenceCapMs).toBe(CAP);
      expect(normalizeResidencyConfig({ silenceCapMs: -1 }).silenceCapMs).toBe(0);
    });

    it('clamps the engine cap to the ceiling', () => {
      expect(normalizeResidencyConfig({ idleTimeoutMs: 60_000, maxEngines: 9999, silenceCapMs: CAP }).maxEngines)
        .toBe(RESIDENCY_LIMITS.MAX_ENGINES_CEILING);
    });
  });

  describe('selectIdleExpired', () => {
    it('returns sessions idle beyond the timeout, oldest-first', () => {
      const now = 100_000;
      const entries = [
        entry('fresh', now - 5_000),
        entry('old', now - 90_000),
        entry('older', now - 120_000),
      ];
      expect(selectIdleExpired(entries, 60_000, now)).toEqual(['older', 'old']);
    });

    it('is inclusive at exactly the timeout boundary', () => {
      const now = 100_000;
      expect(selectIdleExpired([entry('a', now - 60_000)], 60_000, now)).toEqual(['a']);
      expect(selectIdleExpired([entry('a', now - 59_999)], 60_000, now)).toEqual([]);
    });

    it('returns [] when the idle sweep is disabled', () => {
      const now = 100_000;
      expect(selectIdleExpired([entry('a', now - 999_999)], 0, now)).toEqual([]);
    });
  });

  describe('selectLruEvictions', () => {
    it('returns [] when under or at the cap', () => {
      const entries = [entry('a', 1), entry('b', 2)];
      expect(selectLruEvictions(entries, 3)).toEqual([]);
      expect(selectLruEvictions(entries, 2)).toEqual([]);
    });

    it('evicts the least-recently-active first when over the cap', () => {
      const entries = [entry('a', 30), entry('b', 10), entry('c', 20)];
      // cap 2, 3 resident → evict 1 (the oldest: b@10)
      expect(selectLruEvictions(entries, 2)).toEqual(['b']);
    });

    it('accounts for an incoming engine (make room before adding)', () => {
      const entries = [entry('a', 30), entry('b', 10), entry('c', 20)];
      // cap 3, 3 resident + 1 incoming = 4 → evict 1 oldest (b)
      expect(selectLruEvictions(entries, 3, 1)).toEqual(['b']);
      // cap 3, 3 resident + 2 incoming = 5 → evict 2 oldest (b, c)
      expect(selectLruEvictions(entries, 3, 2)).toEqual(['b', 'c']);
    });

    it('never evicts a protected session, evicting further into the LRU pool instead', () => {
      const entries = [entry('a', 30), entry('b', 10), entry('c', 20)];
      // cap 2 → normally evict b(10); but b is protected → evict next oldest c(20)
      expect(selectLruEvictions(entries, 2, 0, ['b'])).toEqual(['c']);
    });

    it('cannot evict more than the evictable pool (protected entries stay)', () => {
      const entries = [entry('a', 30), entry('b', 10)];
      // cap 1, both would need to drop to 1 → overflow 1, but 'a' protected and
      // 'b' is the only evictable → evict just b (a stays even though still over? no:
      // total 2, cap 1, overflow 1, evict 1 from evictable {b}) → ['b']
      expect(selectLruEvictions(entries, 1, 0, ['a'])).toEqual(['b']);
      // If ALL are protected, nothing is evicted even over cap (never kill a live turn).
      expect(selectLruEvictions(entries, 1, 0, ['a', 'b'])).toEqual([]);
    });

    it('returns [] when the cap is disabled', () => {
      const entries = [entry('a', 1), entry('b', 2), entry('c', 3)];
      expect(selectLruEvictions(entries, 0)).toEqual([]);
    });
  });
});
