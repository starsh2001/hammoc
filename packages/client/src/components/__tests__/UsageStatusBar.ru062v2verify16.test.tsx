/**
 * RU-06.2 v2 verify16 new-A — the tap bubble of the chat input's usage bar must stay legible
 * and on screen: it must not inherit the stale fade (CSS opacity flattens a whole subtree, so a
 * bubble inside the faded element is itself see-through), and since the bar sits at the right
 * end of the input row it must open leftward from the bar's right edge, no wider than the room
 * left of that edge (a phone's row leaves too little room to the right).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import type { SubscriptionRateLimit } from '@hammoc/shared';
import { UsageStatusBar, CodexUsageStatusBar } from '../UsageStatusBar';
import { useChatStore } from '../../stores/chatStore';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

const T0 = 1_800_000_000_000;

function Bar() {
  const rateLimit = useChatStore((s) => s.subscriptionRateLimit);
  return <UsageStatusBar rateLimit={rateLimit} />;
}

function showStaleValue() {
  act(() => useChatStore.getState().setUsageThrottledUntil(T0 + 240_000));
  const value: SubscriptionRateLimit = {
    fiveHour: { utilization: 0.4, reset: null, status: 'normal' },
    sevenDay: { utilization: 0.2, reset: null, status: 'normal' },
    checkedAgoMs: 60_000,
  };
  act(() => useChatStore.getState().setSubscriptionRateLimit(value));
}

/** Places the bar's right edge at `right` px from the screen's left edge. */
function placeBar(testId: string, right: number) {
  const bar = screen.getByTestId(testId);
  bar.getBoundingClientRect = () =>
    ({ left: right - 70, right, top: 600, bottom: 620, width: 70, height: 20, x: right - 70, y: 600, toJSON: () => ({}) }) as DOMRect;
  return bar;
}

function translucentAncestor(el: HTMLElement): HTMLElement | null {
  for (let n: HTMLElement | null = el; n; n = n.parentElement) {
    if (/\bopacity-(?!100\b)\d+/.test(n.className)) return n;
  }
  return null;
}

describe('UsageStatusBar tap bubble — legible and on screen (RU-06.2 v2 verify16 new-A)', () => {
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

  it('while the bar is faded, the bubble is not inside any translucent element', () => {
    showStaleValue();
    render(<Bar />);
    const bar = screen.getByTestId('usage-status-bar');
    expect(bar).toHaveAttribute('data-stale', 'true');
    // The dots themselves still fade.
    expect(screen.getByTestId('usage-status-bar-faces').className).toContain('opacity-50');
    fireEvent.click(bar);
    const bubble = screen.getByTestId('usage-status-bar-details');
    expect(bubble.textContent).toContain('usage.staleRetry');
    expect(translucentAncestor(bubble)).toBeNull();
  });

  it('opens leftward from the bar\'s right edge, capped to the room on a phone', () => {
    showStaleValue();
    render(<Bar />);
    // 360px phone: the row's right-hand buttons leave the bar's right edge ~250px in.
    const bar = placeBar('usage-status-bar', 250);
    fireEvent.click(bar);
    const bubble = screen.getByTestId('usage-status-bar-details');
    expect(bubble.className).toContain('right-0');
    expect(bubble.className).not.toContain('left-0');
    expect(bubble.style.maxWidth).toBe('242px');
  });

  it('keeps its full width where there is room (desktop)', () => {
    showStaleValue();
    render(<Bar />);
    const bar = placeBar('usage-status-bar', 1200);
    fireEvent.click(bar);
    expect(screen.getByTestId('usage-status-bar-details').style.maxWidth).toBe('256px');
  });

  it('the Codex bar\'s bubble uses the same placement', () => {
    act(() => useChatStore.getState().setCodexRateLimit({ primary: { usedPercent: 10, windowMinutes: 300 } }));
    function CodexBar() {
      const rateLimit = useChatStore((s) => s.codexRateLimit);
      return <CodexUsageStatusBar rateLimit={rateLimit} />;
    }
    render(<CodexBar />);
    const bar = placeBar('codex-usage-status-bar', 250);
    fireEvent.click(bar);
    const bubble = screen.getByTestId('codex-usage-status-bar-details');
    expect(bubble.className).toContain('right-0');
    expect(bubble.style.maxWidth).toBe('242px');
    expect(translucentAncestor(bubble)).toBeNull();
  });
});
