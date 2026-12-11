/**
 * Story 50.1 (Task 2.2): the recurrence judgment — pure function, driven directly.
 *
 * Expectations are built with the SAME local-field Date arithmetic the implementation
 * uses, so these tests are timezone-independent: they assert the local-time contract
 * (AC2 — server-local interpretation), not any particular UTC offset.
 */

import { describe, it, expect } from 'vitest';
import { computeNextFireAt, invalidRecurrenceReason } from '../promptScheduleRecurrence.js';

/** Monday 2026-01-05 10:00:00.000 local — a fixed, unambiguous local anchor. */
const MONDAY_10 = new Date(2026, 0, 5, 10, 0, 0, 0).getTime();

const localTime = (
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): number => new Date(year, month, day, hour, minute, 0, 0).getTime();

describe('computeNextFireAt', () => {
  describe('once', () => {
    it('has no next occurrence — at is fixed at creation and never advances', () => {
      expect(computeNextFireAt({ kind: 'once', at: MONDAY_10 }, MONDAY_10 - 1)).toBeUndefined();
      expect(computeNextFireAt({ kind: 'once', at: MONDAY_10 }, MONDAY_10 + 1)).toBeUndefined();
    });
  });

  describe('interval', () => {
    it('is after + hours in milliseconds', () => {
      expect(computeNextFireAt({ kind: 'interval', hours: 2 }, MONDAY_10)).toBe(
        MONDAY_10 + 2 * 3_600_000,
      );
    });

    it('accumulates cleanly when chained (each next feeds the following judgment)', () => {
      const first = computeNextFireAt({ kind: 'interval', hours: 3 }, MONDAY_10)!;
      const second = computeNextFireAt({ kind: 'interval', hours: 3 }, first)!;
      expect(second).toBe(MONDAY_10 + 6 * 3_600_000);
    });
  });

  describe('daily', () => {
    it("fires today when the local HH:MM is still ahead of 'after'", () => {
      expect(computeNextFireAt({ kind: 'daily', hour: 11, minute: 30 }, MONDAY_10)).toBe(
        localTime(2026, 0, 5, 11, 30),
      );
    });

    it("rolls to tomorrow when today's HH:MM already passed", () => {
      expect(computeNextFireAt({ kind: 'daily', hour: 9, minute: 0 }, MONDAY_10)).toBe(
        localTime(2026, 0, 6, 9, 0),
      );
    });

    it("is strictly after: 'after' exactly at HH:MM rolls to tomorrow", () => {
      expect(computeNextFireAt({ kind: 'daily', hour: 10, minute: 0 }, MONDAY_10)).toBe(
        localTime(2026, 0, 6, 10, 0),
      );
    });

    it('crosses the midnight boundary correctly (23:59 → next day 00:05)', () => {
      const justBeforeMidnight = localTime(2026, 0, 5, 23, 59);
      expect(computeNextFireAt({ kind: 'daily', hour: 0, minute: 5 }, justBeforeMidnight)).toBe(
        localTime(2026, 0, 6, 0, 5),
      );
    });
  });

  describe('weekly', () => {
    it('fires later the same day when the weekday matches and HH:MM is ahead', () => {
      expect(
        computeNextFireAt({ kind: 'weekly', day: 1, hour: 12, minute: 0 }, MONDAY_10),
      ).toBe(localTime(2026, 0, 5, 12, 0));
    });

    it("rolls a full week when the matching weekday's HH:MM already passed", () => {
      expect(
        computeNextFireAt({ kind: 'weekly', day: 1, hour: 9, minute: 0 }, MONDAY_10),
      ).toBe(localTime(2026, 0, 12, 9, 0));
    });

    it("is strictly after: 'after' exactly at the weekly slot rolls a full week", () => {
      expect(
        computeNextFireAt({ kind: 'weekly', day: 1, hour: 10, minute: 0 }, MONDAY_10),
      ).toBe(localTime(2026, 0, 12, 10, 0));
    });

    it('crosses the week boundary to a later weekday correctly (Mon → Wed)', () => {
      expect(
        computeNextFireAt({ kind: 'weekly', day: 3, hour: 9, minute: 0 }, MONDAY_10),
      ).toBe(localTime(2026, 0, 7, 9, 0));
    });

    it('wraps backwards weekdays into next week (Mon → Sun)', () => {
      expect(
        computeNextFireAt({ kind: 'weekly', day: 0, hour: 9, minute: 0 }, MONDAY_10),
      ).toBe(localTime(2026, 0, 11, 9, 0));
    });
  });

  describe('domain validation (VAL-001)', () => {
    it('accepts every in-domain shape', () => {
      expect(invalidRecurrenceReason({ kind: 'once', at: MONDAY_10 })).toBeUndefined();
      expect(invalidRecurrenceReason({ kind: 'interval', hours: 0.5 })).toBeUndefined();
      expect(invalidRecurrenceReason({ kind: 'daily', hour: 0, minute: 0 })).toBeUndefined();
      expect(invalidRecurrenceReason({ kind: 'daily', hour: 23, minute: 59 })).toBeUndefined();
      expect(
        invalidRecurrenceReason({ kind: 'weekly', day: 6, hour: 23, minute: 59 }),
      ).toBeUndefined();
    });

    it('rejects interval hours that would collapse the advance to now or nothing (firing-runaway guard)', () => {
      for (const hours of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(invalidRecurrenceReason({ kind: 'interval', hours })).toContain('interval.hours');
      }
    });

    it('rejects a sub-5-minute interval (every-60s-tick firing runaway)', () => {
      // 36 seconds — passes `> 0` but fires on every judgment sweep.
      expect(invalidRecurrenceReason({ kind: 'interval', hours: 0.01 })).toContain('interval.hours');
      // Exactly the floor is accepted.
      expect(invalidRecurrenceReason({ kind: 'interval', hours: 5 / 60 })).toBeUndefined();
    });

    it('rejects out-of-range or non-integer daily/weekly fields (silent Date rollover guard)', () => {
      expect(invalidRecurrenceReason({ kind: 'daily', hour: 24, minute: 0 })).toContain('hour');
      expect(invalidRecurrenceReason({ kind: 'daily', hour: -1, minute: 0 })).toContain('hour');
      expect(invalidRecurrenceReason({ kind: 'daily', hour: 3.5, minute: 0 })).toContain('hour');
      expect(invalidRecurrenceReason({ kind: 'daily', hour: Number.NaN, minute: 0 })).toContain('hour');
      expect(invalidRecurrenceReason({ kind: 'daily', hour: 3, minute: 60 })).toContain('minute');
      expect(
        invalidRecurrenceReason({ kind: 'weekly', day: 7 as never, hour: 3, minute: 0 }),
      ).toContain('weekly.day');
      expect(
        invalidRecurrenceReason({ kind: 'weekly', day: -1 as never, hour: 3, minute: 0 }),
      ).toContain('weekly.day');
    });

    it('rejects a non-finite once.at (would sit dormant, consuming the cap)', () => {
      expect(invalidRecurrenceReason({ kind: 'once', at: Number.NaN })).toContain('once.at');
      expect(invalidRecurrenceReason({ kind: 'once', at: Number.POSITIVE_INFINITY })).toContain('once.at');
    });
  });

  describe('no past occurrence — the AC7 no-backlog foundation', () => {
    it("every recurring kind yields a time strictly after 'after' when judged from now", () => {
      const now = Date.now();
      const candidates = [
        computeNextFireAt({ kind: 'interval', hours: 1 }, now),
        computeNextFireAt({ kind: 'daily', hour: 3, minute: 0 }, now),
        computeNextFireAt({ kind: 'weekly', day: 2, hour: 3, minute: 0 }, now),
      ];
      for (const next of candidates) {
        expect(next).toBeDefined();
        expect(next!).toBeGreaterThan(now);
      }
    });
  });
});
