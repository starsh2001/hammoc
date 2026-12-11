/**
 * Story 46.1 (Task 1): sessionTurnLedger — pure outcome classification +
 * per-session last-record ledger (overwrite semantics, bounded growth).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  classifyTurnOutcome,
  recordTurnOutcome,
  getTurnOutcome,
  resetTurnLedger,
  type SessionTurnRecord,
} from '../sessionTurnLedger.js';

describe('classifyTurnOutcome', () => {
  const base = { sendSuccess: false, userInterrupted: false, timedOut: false, aborted: false };

  it('classifies a clean successful send as success', () => {
    expect(classifyTurnOutcome({ ...base, sendSuccess: true })).toBe('success');
  });

  it('classifies a failed send with no other signals as error', () => {
    expect(classifyTurnOutcome(base)).toBe('error');
  });

  describe('timedOut wins over everything (38.7 implements timeout via interrupt, so flags overlap)', () => {
    it('beats userInterrupted', () => {
      expect(classifyTurnOutcome({ ...base, timedOut: true, userInterrupted: true })).toBe('timeout');
    });

    it('beats a user-vocabulary abort', () => {
      expect(
        classifyTurnOutcome({ ...base, timedOut: true, aborted: true, abortReason: 'user-abort' }),
      ).toBe('timeout');
    });

    it('beats sendSuccess', () => {
      expect(classifyTurnOutcome({ ...base, timedOut: true, sendSuccess: true })).toBe('timeout');
    });
  });

  describe('user-intent stops classify as aborted', () => {
    it('userInterrupted flag alone', () => {
      expect(classifyTurnOutcome({ ...base, userInterrupted: true })).toBe('aborted');
    });

    it('userInterrupted beats sendSuccess', () => {
      expect(classifyTurnOutcome({ ...base, userInterrupted: true, sendSuccess: true })).toBe('aborted');
    });

    it.each(['user-abort', 'chain-item-removed', 'chain-cleared'])(
      'aborted signal with reason %s (the chain-cancel vocabulary)',
      (reason) => {
        expect(classifyTurnOutcome({ ...base, aborted: true, abortReason: reason })).toBe('aborted');
      },
    );
  });

  describe('non-user aborts are NOT intent — they classify as error', () => {
    it('aborted with an unknown string reason', () => {
      expect(classifyTurnOutcome({ ...base, aborted: true, abortReason: 'engine-crashed' })).toBe('error');
    });

    it('aborted with no reason at all', () => {
      expect(classifyTurnOutcome({ ...base, aborted: true })).toBe('error');
    });

    it('aborted with a non-string reason (DOMException-style object)', () => {
      expect(classifyTurnOutcome({ ...base, aborted: true, abortReason: new Error('x') })).toBe('error');
    });
  });

  it('a user-reason value WITHOUT the aborted signal does not classify as aborted', () => {
    // reason is only meaningful when the signal actually fired
    expect(
      classifyTurnOutcome({ ...base, sendSuccess: true, abortReason: 'user-abort' }),
    ).toBe('success');
  });
});

describe('turn ledger (record / get / overwrite / bound / reset)', () => {
  beforeEach(() => {
    resetTurnLedger();
  });

  const rec = (sessionId: string, overrides: Partial<SessionTurnRecord> = {}): SessionTurnRecord => ({
    sessionId,
    outcome: 'success',
    endedAt: 1000,
    ...overrides,
  });

  it('records and returns the last record per session', () => {
    recordTurnOutcome(rec('s1', { outcome: 'error', errorSummary: 'boom', projectSlug: 'p1' }));
    expect(getTurnOutcome('s1')).toEqual({
      sessionId: 's1', outcome: 'error', endedAt: 1000, errorSummary: 'boom', projectSlug: 'p1',
    });
    expect(getTurnOutcome('missing')).toBeUndefined();
  });

  it('overwrites: only the latest record per session is kept', () => {
    recordTurnOutcome(rec('s1', { outcome: 'error', endedAt: 1000 }));
    recordTurnOutcome(rec('s1', { outcome: 'success', endedAt: 2000 }));
    expect(getTurnOutcome('s1')).toMatchObject({ outcome: 'success', endedAt: 2000 });
  });

  it('re-recording refreshes eviction recency (delete-then-set) — a just-updated session must not be evicted as oldest', () => {
    // Fill to exactly the cap with s0..s1999; s0 is oldest.
    for (let i = 0; i < 2000; i++) {
      recordTurnOutcome(rec(`s${i}`));
    }
    // Refresh s0 — with plain set() its insertion position would NOT move and
    // the next overflow would evict it despite being the most recent write.
    recordTurnOutcome(rec('s0', { endedAt: 9999 }));
    recordTurnOutcome(rec('overflow'));
    expect(getTurnOutcome('s0')).toMatchObject({ endedAt: 9999 });
    // The actual oldest (s1) was evicted instead.
    expect(getTurnOutcome('s1')).toBeUndefined();
    expect(getTurnOutcome('overflow')).toBeDefined();
  });

  it('evicts the oldest entry once the bound is exceeded', () => {
    for (let i = 0; i < 2001; i++) {
      recordTurnOutcome(rec(`s${i}`));
    }
    expect(getTurnOutcome('s0')).toBeUndefined();
    expect(getTurnOutcome('s1')).toBeDefined();
    expect(getTurnOutcome('s2000')).toBeDefined();
  });

  it('resetTurnLedger clears everything', () => {
    recordTurnOutcome(rec('s1'));
    resetTurnLedger();
    expect(getTurnOutcome('s1')).toBeUndefined();
  });
});
