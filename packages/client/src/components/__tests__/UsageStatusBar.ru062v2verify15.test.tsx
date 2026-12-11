/**
 * RU-06.2 v2 #26 (verify15 new-A) — the chat input's usage dots say when their numbers were
 * checked, and fade (same size and placement) while the numbers may be stale: the usage API is
 * stood down, or the value is older than the freshness bound — the latter also catches failures
 * nothing announces (an erroring API, a sleeping socket). A tap opens the same lines in a bubble,
 * since touch screens have no hover. The Codex bar gets the read time but never fades.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import { USAGE_FRESHNESS_MS } from '@hammoc/shared';
import type { SubscriptionRateLimit } from '@hammoc/shared';
import { UsageStatusBar, CodexUsageStatusBar } from '../UsageStatusBar';
import { useChatStore } from '../../stores/chatStore';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

const T0 = 1_800_000_000_000;

function showValue(checkedAgoMs: number): SubscriptionRateLimit {
  const value: SubscriptionRateLimit = {
    fiveHour: { utilization: 0.4, reset: null, status: 'normal' },
    sevenDay: { utilization: 0.2, reset: null, status: 'normal' },
    checkedAgoMs,
  };
  act(() => useChatStore.getState().setSubscriptionRateLimit(value));
  return value;
}

function Bar() {
  const rateLimit = useChatStore((s) => s.subscriptionRateLimit);
  return <UsageStatusBar rateLimit={rateLimit} />;
}

describe('UsageStatusBar — read time and staleness (RU-06.2 v2 #26)', () => {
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

  it('a current value is not faded and its tooltip says when it was checked', () => {
    showValue(0);
    render(<Bar />);
    const bar = screen.getByTestId('usage-status-bar');
    expect(bar).not.toHaveAttribute('data-stale');
    expect(bar).toHaveAttribute('aria-label', 'usage.ariaLabel');
    expect(bar.querySelector('[title]')?.getAttribute('title')).toBe('usage.tooltip\nusage.checkedAt');
  });

  it('numbers held over a stand-down fade and say when the next check is due', () => {
    act(() => useChatStore.getState().setUsageThrottledUntil(T0 + 240_000));
    showValue(60_000);
    render(<Bar />);
    const bar = screen.getByTestId('usage-status-bar');
    expect(bar).toHaveAttribute('data-stale', 'true');
    expect(screen.getByTestId('usage-status-bar-faces').className).toContain('opacity-50');
    expect(bar).toHaveAttribute('aria-label', 'usage.ariaLabelStale');
    expect(bar.querySelector('[title]')?.getAttribute('title')).toContain('usage.staleRetry');
  });

  it('with no event at all, the bar fades once the value outlives the freshness bound', () => {
    showValue(0);
    render(<Bar />);
    expect(screen.getByTestId('usage-status-bar')).not.toHaveAttribute('data-stale');
    act(() => {
      vi.advanceTimersByTime(USAGE_FRESHNESS_MS + 30_000);
    });
    const bar = screen.getByTestId('usage-status-bar');
    expect(bar).toHaveAttribute('data-stale', 'true');
    expect(bar.querySelector('[title]')?.getAttribute('title')).toContain('usage.stale');
    expect(bar.querySelector('[title]')?.getAttribute('title')).not.toContain('usage.staleRetry');
  });

  it('a newer read brings it back', () => {
    act(() => useChatStore.getState().setUsageThrottledUntil(T0 + 240_000));
    showValue(60_000);
    render(<Bar />);
    expect(screen.getByTestId('usage-status-bar')).toHaveAttribute('data-stale', 'true');
    act(() => {
      vi.setSystemTime(T0 + 250_000);
    });
    showValue(0);
    expect(screen.getByTestId('usage-status-bar')).not.toHaveAttribute('data-stale');
  });

  it('a tap opens the same lines in a bubble; a tap elsewhere closes it', () => {
    act(() => useChatStore.getState().setUsageThrottledUntil(T0 + 240_000));
    showValue(60_000);
    render(<Bar />);
    expect(screen.queryByTestId('usage-status-bar-details')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('usage-status-bar'));
    const bubble = screen.getByTestId('usage-status-bar-details');
    expect(bubble).toHaveAttribute('role', 'tooltip');
    expect(bubble.textContent).toBe('usage.tooltip\nusage.tooltip\nusage.checkedAt\nusage.staleRetry');
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId('usage-status-bar-details')).not.toBeInTheDocument();
  });

  it('the Codex bar says when its numbers arrived and never fades', () => {
    act(() => useChatStore.getState().setCodexRateLimit({ primary: { usedPercent: 10, windowMinutes: 300 } }));
    function CodexBar() {
      const rateLimit = useChatStore((s) => s.codexRateLimit);
      return <CodexUsageStatusBar rateLimit={rateLimit} />;
    }
    render(<CodexBar />);
    act(() => {
      vi.advanceTimersByTime(60 * 60_000);
    });
    const bar = screen.getByTestId('codex-usage-status-bar');
    expect(bar).not.toHaveAttribute('data-stale');
    expect(bar.querySelector('[title]')?.getAttribute('title')).toBe('usage.tooltip\nusage.checkedAt');
    fireEvent.click(bar);
    expect(screen.getByTestId('codex-usage-status-bar-details').textContent).toBe('usage.tooltip\nusage.checkedAt');
  });
});
