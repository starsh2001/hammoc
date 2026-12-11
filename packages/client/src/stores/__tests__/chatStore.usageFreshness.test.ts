/**
 * RU-06.2 v2 #26 (verify15 new-A) — the usage slice remembers when its value was read, and an
 * arriving value lifts a remembered stand-down only when it was read AFTER the stand-down.
 *
 * The setter used to clear the stand-down on ANY value ("fresh data means probing works again").
 * But while the usage API is throttled the server still answers with its last value, and the
 * REST fills (mount, reconnect catch-up, refresh) write the stand-down first and that value right
 * after — so the stand-down vanished the moment it was learned, and the held-over numbers looked
 * current.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

import { useChatStore } from '../chatStore';

const value = (checkedAgoMs?: number) => ({
  fiveHour: { utilization: 0.4, reset: null, status: 'normal' },
  ...(checkedAgoMs !== undefined && { checkedAgoMs }),
});

describe('chatStore usage freshness (RU-06.2 v2 #26)', () => {
  const T0 = 1_800_000_000_000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    useChatStore.setState({
      subscriptionRateLimit: null,
      subscriptionRateLimitCheckedAt: null,
      usageThrottledUntil: null,
      usageThrottleNotedAt: null,
      codexRateLimit: null,
      codexRateLimitReceivedAt: null,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('places the value on this clock from its read age', () => {
    useChatStore.getState().setSubscriptionRateLimit(value(90_000));
    expect(useChatStore.getState().subscriptionRateLimitCheckedAt).toBe(T0 - 90_000);
  });

  it('a held-over value written right after the stand-down (the REST fill order) keeps the stand-down', () => {
    const until = T0 + 240_000;
    const chat = useChatStore.getState();
    chat.setUsageThrottledUntil(until);
    chat.setSubscriptionRateLimit(value(60_000));
    expect(useChatStore.getState().usageThrottledUntil).toBe(until);
    expect(useChatStore.getState().subscriptionRateLimit?.fiveHour?.utilization).toBe(0.4);
  });

  it('a value read after the stand-down was learned lifts it', () => {
    useChatStore.getState().setUsageThrottledUntil(T0 + 240_000);
    vi.setSystemTime(T0 + 250_000);
    useChatStore.getState().setSubscriptionRateLimit(value(0));
    expect(useChatStore.getState().usageThrottledUntil).toBeNull();
    expect(useChatStore.getState().usageThrottleNotedAt).toBeNull();
  });

  it('clearing the value clears its read time but not the stand-down', () => {
    const chat = useChatStore.getState();
    chat.setSubscriptionRateLimit(value(0));
    chat.setUsageThrottledUntil(T0 + 240_000);
    chat.setSubscriptionRateLimit(null);
    expect(useChatStore.getState().subscriptionRateLimitCheckedAt).toBeNull();
    expect(useChatStore.getState().usageThrottledUntil).toBe(T0 + 240_000);
  });

  it('a Codex value is stamped on arrival and the stamp goes with a clear', () => {
    useChatStore.getState().setCodexRateLimit({ primary: { usedPercent: 10, windowMinutes: 300 } });
    expect(useChatStore.getState().codexRateLimitReceivedAt).toBe(T0);
    useChatStore.getState().clearCodexRateLimit();
    expect(useChatStore.getState().codexRateLimitReceivedAt).toBeNull();
  });
});
