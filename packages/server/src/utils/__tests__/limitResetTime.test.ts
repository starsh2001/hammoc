/**
 * Story 50.3 (Task 2.3): reset-time resolution — pure-function tests.
 *
 * Rung 1 (resolveResetFromUsage): blocked-window selection across ALL families,
 * the max-of-resets rule, threshold boundary, and null on anything inconclusive.
 * Rung 2 (parseResetPhrase): am/pm + HH:MM forms, the "already past → next day"
 * boundary, parenthesised-IANA-zone interpretation (fixed-offset zones so the
 * expected epochs are exact), and null for everything the parser cannot be sure of.
 */

import { describe, it, expect } from 'vitest';
import type { SubscriptionRateLimit } from '@hammoc/shared';
import { resolveResetFromUsage, parseResetPhrase } from '../limitResetTime.js';

const T = (iso: string): number => Date.parse(iso);

function usage(partial: Partial<SubscriptionRateLimit>): SubscriptionRateLimit {
  return partial as SubscriptionRateLimit;
}

describe('resolveResetFromUsage — rung 1 (authoritative, zero date inference)', () => {
  const NOW = T('2026-09-17T00:00:00Z');

  it('returns null for null usage', () => {
    expect(resolveResetFromUsage(null, NOW)).toBeNull();
  });

  it('returns null for an empty usage object (no windows observed)', () => {
    expect(resolveResetFromUsage(usage({}), NOW)).toBeNull();
  });

  it('returns null when every window has ample headroom', () => {
    const u = usage({
      fiveHour: { utilization: 0.4, reset: '2026-09-17T03:00:00Z', status: 'normal' },
      sevenDay: { utilization: 0.7, reset: '2026-09-20T00:00:00Z', status: 'warning' },
      scopedWeekly: [{ modelName: 'Opus', utilization: 0.2, reset: '2026-09-21T00:00:00Z' }],
    });
    expect(resolveResetFromUsage(u, NOW)).toBeNull();
  });

  it('picks the single blocked window’s reset', () => {
    const u = usage({
      fiveHour: { utilization: 0.97, reset: '2026-09-17T03:00:00Z', status: 'critical' },
      sevenDay: { utilization: 0.3, reset: '2026-09-20T00:00:00Z', status: 'normal' },
    });
    expect(resolveResetFromUsage(u, NOW)).toBe(T('2026-09-17T03:00:00Z'));
  });

  it('multiple blocked windows → the MAXIMUM reset (all must be open for a resume to matter)', () => {
    const u = usage({
      fiveHour: { utilization: 1.0, reset: '2026-09-17T03:00:00Z', status: 'critical' },
      sevenDay: { utilization: 0.95, reset: '2026-09-20T00:00:00Z', status: 'critical' },
      scopedWeekly: [{ modelName: 'Opus', utilization: 0.99, reset: '2026-09-19T12:00:00Z' }],
    });
    expect(resolveResetFromUsage(u, NOW)).toBe(T('2026-09-20T00:00:00Z'));
  });

  it('threshold boundary: exactly 0.9 counts as blocked (same >= rule as corroboration)', () => {
    const u = usage({
      fiveHour: { utilization: 0.9, reset: '2026-09-17T05:00:00Z', status: 'critical' },
    });
    expect(resolveResetFromUsage(u, NOW)).toBe(T('2026-09-17T05:00:00Z'));
    const below = usage({
      fiveHour: { utilization: 0.8999, reset: '2026-09-17T05:00:00Z', status: 'critical' },
    });
    expect(resolveResetFromUsage(below, NOW)).toBeNull();
  });

  it('a blocked window with reset:null is skipped; all-null resets → null', () => {
    const skipped = usage({
      fiveHour: { utilization: 0.99, reset: null, status: 'critical' },
      sevenDay: { utilization: 0.95, reset: '2026-09-20T00:00:00Z', status: 'critical' },
    });
    expect(resolveResetFromUsage(skipped, NOW)).toBe(T('2026-09-20T00:00:00Z'));

    const allNull = usage({
      fiveHour: { utilization: 0.99, reset: null, status: 'critical' },
    });
    expect(resolveResetFromUsage(allNull, NOW)).toBeNull();
  });

  it('a scoped-weekly cap alone can be the blocked window', () => {
    const u = usage({
      fiveHour: { utilization: 0.1, reset: '2026-09-17T03:00:00Z', status: 'normal' },
      scopedWeekly: [{ modelName: 'Fable', utilization: 0.96, reset: '2026-09-22T09:00:00Z' }],
    });
    expect(resolveResetFromUsage(u, NOW)).toBe(T('2026-09-22T09:00:00Z'));
  });

  it('an unparsable reset string is treated as absent', () => {
    const u = usage({
      fiveHour: { utilization: 0.99, reset: 'not-a-date', status: 'critical' },
    });
    expect(resolveResetFromUsage(u, NOW)).toBeNull();
  });
});

describe('parseResetPhrase — rung 2 (fallback, all fuzzy rules live here)', () => {
  // Asia/Seoul is fixed UTC+9 (no DST) → exact expected epochs.
  it('am/pm with an IANA zone: "resets 5pm (Asia/Seoul)" still ahead today', () => {
    const now = T('2026-09-17T00:00:00Z'); // 09:00 in Seoul
    const result = parseResetPhrase("You've hit your session limit · resets 5pm (Asia/Seoul)", now);
    expect(result).toBe(T('2026-09-17T08:00:00Z')); // 17:00 Seoul
  });

  it('date-less time already past in its zone → the NEXT day', () => {
    const now = T('2026-09-17T10:00:00Z'); // 19:00 in Seoul — 5pm already gone
    const result = parseResetPhrase('resets 5pm (Asia/Seoul)', now);
    expect(result).toBe(T('2026-09-18T08:00:00Z'));
  });

  it('boundary: exactly AT the stated time rolls to the next day (<= now is "past")', () => {
    // 9pm America/Sao_Paulo (fixed UTC-3) on the zone's current date == now itself.
    const now = T('2026-09-17T00:00:00Z'); // Sao Paulo local: 2026-09-16 21:00
    const result = parseResetPhrase('resets 9pm (America/Sao_Paulo)', now);
    expect(result).toBe(T('2026-09-18T00:00:00Z')); // next day's 21:00 local
  });

  it('RU-13.3 v2 #12: slash-less "(UTC)" / "(GMT)" are zones, not the server-local clock', () => {
    // A server east of UTC: the old fallback read "5pm" as 17:00 Seoul — 9 hours early.
    const savedTz = process.env.TZ;
    process.env.TZ = 'Asia/Seoul';
    try {
      const now = T('2026-09-17T00:00:00Z');
      expect(parseResetPhrase('resets 5pm (UTC)', now)).toBe(T('2026-09-17T17:00:00Z'));
      expect(parseResetPhrase('resets at 17:00 (GMT)', now)).toBe(T('2026-09-17T17:00:00Z'));
    } finally {
      if (savedTz === undefined) delete process.env.TZ;
      else process.env.TZ = savedTz;
    }
  });

  it('minutes ride along: "resets 5:30pm (Asia/Seoul)"', () => {
    const now = T('2026-09-17T00:00:00Z');
    expect(parseResetPhrase('resets 5:30pm (Asia/Seoul)', now)).toBe(T('2026-09-17T08:30:00Z'));
  });

  it('24-hour form: "resets at 17:00 (Asia/Seoul)"', () => {
    const now = T('2026-09-17T00:00:00Z');
    expect(parseResetPhrase('weekly limit reached · resets at 17:00 (Asia/Seoul)', now)).toBe(
      T('2026-09-17T08:00:00Z'),
    );
  });

  it('12am is midnight and 12pm is noon', () => {
    const now = T('2026-09-17T00:00:00Z'); // Seoul 09:00
    // 12pm Seoul = 03:00Z today (future from 00:00Z)
    expect(parseResetPhrase('resets 12pm (Asia/Seoul)', now)).toBe(T('2026-09-17T03:00:00Z'));
    // 12am Seoul today (2026-09-17 00:00 Seoul = 2026-09-16 15:00Z) is past → next day
    expect(parseResetPhrase('resets 12am (Asia/Seoul)', now)).toBe(T('2026-09-17T15:00:00Z'));
  });

  it('no parenthesised zone → server-local interpretation, strictly in the future, within a day', () => {
    const now = Date.parse('2026-09-17T06:30:00Z');
    const result = parseResetPhrase('resets 6:15pm', now);
    expect(result).not.toBeNull();
    expect(result!).toBeGreaterThan(now);
    expect(result! - now).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
    const local = new Date(result!);
    expect(local.getHours()).toBe(18);
    expect(local.getMinutes()).toBe(15);
  });

  it('unconfident inputs are ALL null — no guessing (hard constraint 3)', () => {
    const now = T('2026-09-17T00:00:00Z');
    expect(parseResetPhrase('resets 5', now)).toBeNull(); // bare hour: ambiguous
    expect(parseResetPhrase('resets 25:00', now)).toBeNull(); // out of range
    expect(parseResetPhrase('resets 13pm', now)).toBeNull(); // impossible meridiem hour
    expect(parseResetPhrase('resets 5:75pm', now)).toBeNull(); // invalid minutes
    expect(parseResetPhrase('you are rate limited, try later', now)).toBeNull(); // no reset clause
    expect(parseResetPhrase('', now)).toBeNull();
    // Looks like a zone but is not one → refuse rather than silently fall back.
    expect(parseResetPhrase('resets 5pm (Fake/Zone)', now)).toBeNull();
  });

  it('a transient-throttle style message without a time never parses', () => {
    const now = T('2026-09-17T00:00:00Z');
    expect(parseResetPhrase('API Error: Server is temporarily limiting requests', now)).toBeNull();
  });
});
