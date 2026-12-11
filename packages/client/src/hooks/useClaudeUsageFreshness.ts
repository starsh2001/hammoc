/**
 * How current the Claude usage value on screen is (RU-06.2 v2 #26) — the one judgment the chat
 * input's usage dots and the account settings section both draw from, so the two screens can't
 * disagree about the same numbers.
 *
 * A value is STALE when the server announced a usage-API stand-down that hasn't ended yet, or when
 * it was last read longer ago than the server's own freshness bound. The second condition also
 * covers failures nothing announces — the usage API erroring or unreachable, a socket asleep on a
 * phone — where the last value would otherwise sit on screen looking current.
 */

import { useEffect, useState } from 'react';
import { USAGE_FRESHNESS_MS } from '@hammoc/shared';
import { useChatStore } from '../stores/chatStore';

/** How often the clock is re-read while a value is shown: staleness has to appear on its own,
 *  with no event to trigger a render, and the "about N min" countdown has to keep moving. */
const CLOCK_TICK_MS = 30_000;

export interface ClaudeUsageFreshness {
  /** When the shown value was read from the usage API (epoch ms, this browser's clock), or null. */
  checkedAt: number | null;
  stale: boolean;
  /** Whole minutes (≥1) until the announced stand-down ends, or null when none is active. */
  retryMinutes: number | null;
}

export function useClaudeUsageFreshness(): ClaudeUsageFreshness {
  const checkedAt = useChatStore((s) => s.subscriptionRateLimitCheckedAt);
  const throttledUntil = useChatStore((s) => s.usageThrottledUntil);
  // The tick only forces a render; the clock itself is read during render, so a render caused by
  // anything else is never judged against an old reading.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (checkedAt === null) return;
    const timer = setInterval(() => setTick((n) => n + 1), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, [checkedAt]);

  const now = Date.now();
  const throttled = throttledUntil !== null && throttledUntil > now;
  return {
    checkedAt,
    stale: checkedAt !== null && (throttled || now - checkedAt > USAGE_FRESHNESS_MS),
    retryMinutes: throttled ? Math.max(1, Math.ceil((throttledUntil - now) / 60_000)) : null,
  };
}
