/**
 * Story 50.1: the ONE recurrence-judgment function for the prompt-schedule ledger.
 *
 * Pure over its inputs — no I/O, no service imports, no Date.now(). The 49.3 rule
 * ("judgment and display are one function") applies here too: the scheduler's dueness
 * check and the list summary's "next fire" both read the value this function produced,
 * so the screen cannot disagree with the actual firing time.
 *
 * Local-time arithmetic on purpose: daily/weekly hours are interpreted in the server's
 * local timezone via `Date`'s local-field setters, with no UTC conversion. Across a DST
 * boundary this follows the natural behaviour of local-field arithmetic (a shifted or
 * skipped wall-clock hour resolves however the platform resolves it) — precise DST
 * correction would be a cron-parser-sized project and is out of scope for Epic 50.
 */

import type { PromptScheduleRecurrence } from '@hammoc/shared';

/**
 * Smallest accepted recurring interval (5 minutes, in hours). The `> 0` guard
 * alone still admitted sub-minute intervals, which the 60-second judgment
 * sweep turns into an every-tick firing runaway (a new-session target then
 * spawns one session per minute until cancelled). Five minutes matches the
 * system's own fastest designed cadence (TRANSIENT_RETRY_DELAY_MS).
 */
export const MIN_INTERVAL_HOURS = 5 / 60;

/**
 * RU-05.2 v2 #6: the largest time a JS Date holds (ECMAScript, ±8.64e15 ms). A fire time
 * beyond it was stored fine, but every Date conversion of it threw (the creation log, the
 * list summary), so one such entry broke every hammoc_schedule_list call.
 */
export const MAX_DATE_MS = 8.64e15;

/**
 * Largest recurring interval: one billion hours (~114,000 years) keeps `now + interval`
 * inside the Date range for any present-day now (pure — no clock read here).
 */
export const MAX_INTERVAL_HOURS = 1e9;

/**
 * The first fire time STRICTLY AFTER `after` (epoch ms), or `undefined` when the rule
 * has no next occurrence.
 *
 *  · `once`     → undefined — `at` is fixed as `nextFireAt` at creation; there is no
 *                 occurrence after it. (This is also why a missed-then-recovered ledger
 *                 can never re-fire a once entry: advancing it yields nothing.)
 *  · `daily`    → the next local HH:MM after `after` (today if still ahead, else tomorrow).
 *  · `weekly`   → the next local weekday+HH:MM after `after`.
 *  · `interval` → `after + hours` in milliseconds.
 *
 * "Strictly after" is what makes catch-up bounded: passing `now` as `after` can never
 * produce a past occurrence, so missed cycles collapse into at most one firing and the
 * schedule then advances into the future (AC7 — no backlog draining).
 */
/**
 * Domain validation for a recurrence rule (VAL-001) — the reason it is invalid, or
 * `undefined` when the rule is sound. Lives beside `computeNextFireAt` because it
 * guards THAT function's preconditions: the TypeScript shapes cannot seal runtime
 * inputs (the 50.2 MCP entrance carries model-generated values), and out-of-domain
 * fields break the judgment silently —
 *
 *  · `interval` hours ≤ 0 or NaN → the advance lands at/before `now` every tick,
 *    a 60-second firing runaway (the exact loop AC8 declares structurally impossible);
 *  · `daily`/`weekly` hour/minute out of range → `Date` local-field setters roll them
 *    over silently, firing at a time nobody asked for; NaN → a permanently dormant
 *    entry that only consumes the active cap;
 *  · `once` with a non-finite `at` → dormant likewise (NaN compares false to everything).
 *
 * Same ownership logic as the past-once rejection (SM Decision 4): the ledger service
 * is the three entrances' common counter, so the domain guard lives at this layer,
 * once — not in each entrance.
 */
export function invalidRecurrenceReason(
  recurrence: PromptScheduleRecurrence,
): string | undefined {
  const intIn = (v: number, lo: number, hi: number): boolean =>
    Number.isInteger(v) && v >= lo && v <= hi;
  switch (recurrence.kind) {
    case 'once':
      if (!Number.isFinite(recurrence.at)) return 'once.at must be a finite epoch-ms time';
      if (Math.abs(recurrence.at) > MAX_DATE_MS) {
        return `once.at must be an epoch-ms time within ±${MAX_DATE_MS} (milliseconds — not micro- or nanoseconds)`;
      }
      return undefined;
    case 'interval':
      if (!Number.isFinite(recurrence.hours) || recurrence.hours <= 0) {
        return 'interval.hours must be a finite positive number';
      }
      if (recurrence.hours < MIN_INTERVAL_HOURS) {
        return `interval.hours must be at least ${MIN_INTERVAL_HOURS} (5 minutes) — shorter intervals fire on every 60s sweep`;
      }
      if (recurrence.hours > MAX_INTERVAL_HOURS) return `interval.hours must be at most ${MAX_INTERVAL_HOURS}`;
      return undefined;
    case 'daily':
    case 'weekly':
      if (recurrence.kind === 'weekly' && !intIn(recurrence.day, 0, 6)) {
        return 'weekly.day must be an integer 0–6';
      }
      if (!intIn(recurrence.hour, 0, 23)) return `${recurrence.kind}.hour must be an integer 0–23`;
      if (!intIn(recurrence.minute, 0, 59)) return `${recurrence.kind}.minute must be an integer 0–59`;
      return undefined;
  }
}

export function computeNextFireAt(
  recurrence: PromptScheduleRecurrence,
  after: number,
): number | undefined {
  switch (recurrence.kind) {
    case 'once':
      return undefined;
    case 'interval':
      return after + recurrence.hours * 3_600_000;
    case 'daily': {
      const next = new Date(after);
      next.setHours(recurrence.hour, recurrence.minute, 0, 0);
      if (next.getTime() <= after) next.setDate(next.getDate() + 1);
      return next.getTime();
    }
    case 'weekly': {
      const next = new Date(after);
      next.setHours(recurrence.hour, recurrence.minute, 0, 0);
      let daysAhead = (recurrence.day - next.getDay() + 7) % 7;
      if (daysAhead === 0 && next.getTime() <= after) daysAhead = 7;
      next.setDate(next.getDate() + daysAhead);
      return next.getTime();
    }
  }
}
