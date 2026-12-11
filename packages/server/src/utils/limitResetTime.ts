/**
 * Story 50.3: reset-time resolution for limit auto-resume — PURE functions only.
 *
 * Two ladder rungs, strictly separated by principle (epic correction 1):
 *  - {@link resolveResetFromUsage} — the AUTHORITATIVE path. Reads the usage API's
 *    per-window `reset` ISO timestamps (absolute instants) and contains ZERO date
 *    inference of any kind.
 *  - {@link parseResetPhrase} — the FALLBACK path. Parses the human-facing sentence
 *    the engine embeds in a limit turn's final text ("You've hit your session limit ·
 *    resets 5pm (Asia/Seoul)" family — the CLI screen scrape and the SDK synthetic
 *    error carry the same wording). EVERY fuzzy rule lives here and only here:
 *    "date-less time already past → tomorrow", parenthesised IANA timezone
 *    interpretation, am/pm and HH:MM forms. Anything it is not sure about resolves
 *    to null — the caller then schedules NOTHING (hard constraint 3): a parser that
 *    guesses wrong fires into a still-limited window; one that returns null merely
 *    downgrades to a notification.
 *
 * VERSION-FRAGILE (the cliModalDetect constraint, verbatim): the notice wording is
 * the engine's own human-facing copy and a TUI/SDK revision could reword it. The
 * structured path exists precisely so this parser is the LAST resort, not the norm.
 *
 * No I/O, no service state, `now` injected — the recurrence-util placement logic
 * (test-densest part split out pure).
 */

import type { SubscriptionRateLimit } from '@hammoc/shared';
import { LIMIT_CORROBORATION_THRESHOLD } from '../services/rateLimitProbeService.js';

/**
 * Rung 1: pick the reset instant out of authoritative usage data.
 *
 * Scans ALL window families (`fiveHour` · `sevenDay` · `scopedWeekly[]` — the same
 * exhaustive enumeration corroboration uses), keeps the BLOCKED ones (utilization at
 * or above the shared corroboration threshold), and returns the MAXIMUM parsable
 * `reset` epoch among them: when several windows are saturated at once, resuming at
 * the earliest reset would immediately re-hit the still-blocked sibling (SM
 * Decision 3) — only the instant they are ALL open again makes a resume meaningful.
 *
 * Returns null when there is no usage data, no blocked window, or every blocked
 * window lacks a parsable reset timestamp. `_now` is unused by design — this rung
 * deals exclusively in absolute ISO instants (signature parity with
 * {@link parseResetPhrase} only).
 */
export function resolveResetFromUsage(usage: SubscriptionRateLimit | null, _now: number): number | null {
  if (!usage) return null;
  const windows = [
    usage.fiveHour,
    usage.sevenDay,
    ...(usage.scopedWeekly ?? []),
  ];
  let latest: number | null = null;
  for (const w of windows) {
    if (!w || !Number.isFinite(w.utilization) || w.utilization < LIMIT_CORROBORATION_THRESHOLD) continue;
    if (!w.reset) continue;
    const epoch = Date.parse(w.reset);
    if (!Number.isFinite(epoch)) continue;
    if (latest === null || epoch > latest) latest = epoch;
  }
  return latest;
}

/** Matches "resets 5pm", "resets at 5:30 PM", "resets 17:00" — requires am/pm OR an
 *  explicit HH:MM so a bare "resets 5" (ambiguous) never parses. */
const RESET_TIME_RE = /\bresets?\b(?:\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i;

/** Parenthesised IANA zone next to the time, e.g. "(Asia/Seoul)" or "(America/New_York)",
 *  or the slash-less UTC names "(UTC)" / "(GMT)" — missing those read a UTC subscription's
 *  reset on the server's local clock (RU-13.3 v2 #12). */
const TZ_PAREN_RE = /\(([A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+|UTC|GMT)\)/;

/**
 * Rung 2 (fallback): extract a reset instant from the notice sentence.
 *
 * Rules confined to this function (see module header):
 *  - the time is DATE-LESS → interpret as today; if that instant is not strictly
 *    after `now`, roll to the next day (the one rule epic correction 1 left to the
 *    fallback only),
 *  - a parenthesised IANA timezone is honoured via `Intl.DateTimeFormat` conversion
 *    (the engine reports the SUBSCRIPTION's zone, which may differ from the server's
 *    local zone); no parenthesised zone → server-local interpretation,
 *  - `am`/`pm` (12h) and `HH:MM` (24h) forms are accepted; a bare hour WITHOUT
 *    am/pm or minutes is ambiguous → null,
 *  - any doubt (no "resets" clause, out-of-range fields, unresolvable zone) → null.
 */
export function parseResetPhrase(text: string, now: number): number | null {
  const m = RESET_TIME_RE.exec(text);
  if (!m) return null;

  const rawHour = parseInt(m[1], 10);
  const minute = m[2] !== undefined ? parseInt(m[2], 10) : 0;
  const meridiem = m[3]?.toLowerCase();

  // A bare hour with neither am/pm nor minutes ("resets 5") is ambiguous — refuse.
  if (!meridiem && m[2] === undefined) return null;
  if (minute < 0 || minute > 59) return null;

  let hour: number;
  if (meridiem) {
    if (rawHour < 1 || rawHour > 12) return null;
    hour = rawHour % 12;
    if (meridiem === 'pm') hour += 12;
  } else {
    if (rawHour < 0 || rawHour > 23) return null;
    hour = rawHour;
  }

  const tzMatch = TZ_PAREN_RE.exec(text);
  const timeZone = tzMatch ? tzMatch[1] : undefined;
  if (timeZone && !isValidTimeZone(timeZone)) return null; // looks like a zone but isn't — no guessing

  // "Today at H:M" in the target zone; already past → the next day (in that zone).
  let candidate = zonedWallClockToEpoch(now, 0, hour, minute, timeZone);
  if (candidate === null) return null;
  if (candidate <= now) {
    candidate = zonedWallClockToEpoch(now, 1, hour, minute, timeZone);
  }
  return candidate;
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Epoch ms of "the calendar day of `now` (+`dayOffset`) at hour:minute" as read on the
 * wall clock of `timeZone` (undefined = server local). Uses the standard two-pass
 * offset fix-up: format a UTC guess in the target zone, correct by the difference,
 * and re-correct once for a DST boundary between guess and answer.
 */
function zonedWallClockToEpoch(
  now: number,
  dayOffset: number,
  hour: number,
  minute: number,
  timeZone: string | undefined,
): number | null {
  if (!timeZone) {
    const local = new Date(now);
    const candidate = new Date(
      local.getFullYear(), local.getMonth(), local.getDate() + dayOffset,
      hour, minute, 0, 0,
    );
    return candidate.getTime();
  }

  const parts = wallClockPartsIn(now, timeZone);
  if (!parts) return null;
  // Normalize the day offset through Date.UTC's own calendar arithmetic.
  const dayUtc = Date.UTC(parts.year, parts.month - 1, parts.day + dayOffset);
  const d = new Date(dayUtc);
  let guess = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour, minute, 0, 0);
  for (let i = 0; i < 2; i++) {
    const seen = wallClockPartsIn(guess, timeZone);
    if (!seen) return null;
    const seenUtc = Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute, seen.second);
    const targetUtc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour, minute, 0, 0);
    const diff = targetUtc - seenUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

function wallClockPartsIn(
  epochMs: number,
  timeZone: string,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } | null {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false,
    });
    const map: Record<string, string> = {};
    for (const p of fmt.formatToParts(new Date(epochMs))) {
      if (p.type !== 'literal') map[p.type] = p.value;
    }
    return {
      year: parseInt(map.year, 10),
      month: parseInt(map.month, 10),
      day: parseInt(map.day, 10),
      // hour12:false can yield "24" for midnight in some ICU versions — normalize.
      hour: parseInt(map.hour, 10) % 24,
      minute: parseInt(map.minute, 10),
      second: parseInt(map.second, 10),
    };
  } catch {
    return null;
  }
}
