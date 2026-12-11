/**
 * UsageStatusBar: subscription glow dots + credit alternation.
 * When a subscription window is fully exhausted (100%) while extra usage is actively enabled,
 * the bar alternates between the subscription dots and the credit standing on a fixed interval;
 * in every other state it must show the plain dots only (a maxed window with NO active credit
 * is a genuine hard stop and must not be softened by a credit face).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import type { SubscriptionRateLimit } from '@hammoc/shared';
import { UsageStatusBar, CodexUsageStatusBar } from '../UsageStatusBar';
import { formatMinorCurrency } from '../../utils/formatters';

// Passthrough translation so assertions are key-based, not locale-coupled. The bars read the chat
// store (read times — RU-06.2 v2 #26), whose import graph runs the i18n init, so the mock must
// provide `initReactI18next` too.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

const credit: NonNullable<SubscriptionRateLimit['credit']> = {
  usedMinor: 12537,
  limitMinor: 20000,
  utilization: 0.63,
  currency: 'USD',
  exponent: 2,
  enabled: true,
  disabledReason: null,
};

describe('UsageStatusBar', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('alternates between subscription dots and the credit face when a window is at 100% with credit enabled', () => {
    render(
      <UsageStatusBar
        rateLimit={{
          fiveHour: { utilization: 1, reset: null, status: 'critical' },
          sevenDay: { utilization: 0.4, reset: null, status: 'normal' },
          credit,
        }}
      />,
    );

    // Starts on the subscription face.
    expect(screen.getAllByText(/5h/).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('usage-credit-glow')).not.toBeInTheDocument();

    // One interval later: the credit face, with the cap percentage.
    act(() => vi.advanceTimersByTime(4000));
    expect(screen.getByTestId('usage-credit-glow')).toBeInTheDocument();
    expect(screen.getAllByText(/63%/).length).toBeGreaterThan(0);
    expect(screen.queryAllByText(/5h/)).toHaveLength(0);

    // Another interval: back to the subscription face.
    act(() => vi.advanceTimersByTime(4000));
    expect(screen.getAllByText(/5h/).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('usage-credit-glow')).not.toBeInTheDocument();
  });

  it('does NOT alternate below 100% even with credit enabled', () => {
    render(
      <UsageStatusBar
        rateLimit={{
          fiveHour: { utilization: 0.99, reset: null, status: 'critical' },
          credit,
        }}
      />,
    );
    act(() => vi.advanceTimersByTime(12000));
    expect(screen.getAllByText(/5h/).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('usage-credit-glow')).not.toBeInTheDocument();
  });

  it('does NOT alternate at 100% when extra usage is disabled (out of credits = genuine hard stop)', () => {
    render(
      <UsageStatusBar
        rateLimit={{
          fiveHour: { utilization: 1, reset: null, status: 'critical' },
          credit: { ...credit, enabled: false, disabledReason: 'out_of_credits' },
        }}
      />,
    );
    act(() => vi.advanceTimersByTime(12000));
    expect(screen.getAllByText(/5h/).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('usage-credit-glow')).not.toBeInTheDocument();
  });

  it('the credit face leads with the remaining balance when available (not the monthly cap %)', () => {
    render(
      <UsageStatusBar
        rateLimit={{
          fiveHour: { utilization: 1, reset: null, status: 'critical' },
          credit: { ...credit, balanceMinor: 5420 },
        }}
      />,
    );
    act(() => vi.advanceTimersByTime(4000));
    expect(screen.getByTestId('usage-credit-glow')).toBeInTheDocument();
    // Balance shown instead of the 63% monthly figure. Expected text computed with the same
    // formatter so the assertion holds regardless of the runner's ICU locale.
    expect(screen.getAllByText(formatMinorCurrency(5420, 'USD', 2)).length).toBeGreaterThan(0);
    expect(screen.queryAllByText(/63%/)).toHaveLength(0);
  });

  it('stops alternating the moment credit turns disabled between polls (genuine hard stop)', () => {
    const exhausted = { utilization: 1, reset: null, status: 'critical' };
    const { rerender } = render(<UsageStatusBar rateLimit={{ fiveHour: exhausted, credit }} />);
    act(() => vi.advanceTimersByTime(4000));
    expect(screen.getByTestId('usage-credit-glow')).toBeInTheDocument();

    // Next poll reports the credits ran out — the credit face must vanish immediately (the
    // window is now a real block) and never come back on later ticks.
    rerender(
      <UsageStatusBar
        rateLimit={{ fiveHour: exhausted, credit: { ...credit, enabled: false, disabledReason: 'out_of_credits' } }}
      />,
    );
    expect(screen.queryByTestId('usage-credit-glow')).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(12000));
    expect(screen.queryByTestId('usage-credit-glow')).not.toBeInTheDocument();
    expect(screen.getAllByText(/5h/).length).toBeGreaterThan(0);
  });

  it('does NOT render per-model weekly caps as their own dot (bottom bar is width-constrained)', () => {
    // The bottom bar shows only 5h/7d — an extra scoped dot would push the mobile Send button.
    // A scoped cap at 100% must NOT trigger the alternation either (only 5h/7d do), since it is
    // not displayed here (its bar lives in the settings account section).
    render(
      <UsageStatusBar
        rateLimit={{
          fiveHour: { utilization: 0.2, reset: null, status: 'normal' },
          scopedWeekly: [{ modelName: 'Fable', utilization: 1, reset: null }],
          credit,
        }}
      />,
    );
    expect(screen.getAllByText(/5h/).length).toBeGreaterThan(0);
    expect(screen.queryAllByText(/Fable/)).toHaveLength(0);
    act(() => vi.advanceTimersByTime(12000));
    expect(screen.queryByTestId('usage-credit-glow')).not.toBeInTheDocument();
  });

  it('renders nothing on a credit-only payload (no subscription window)', () => {
    render(<UsageStatusBar rateLimit={{ credit }} />);
    expect(screen.queryByTestId('usage-status-bar')).not.toBeInTheDocument();
  });

  it('a scopedWeekly-only payload renders nothing on the bottom bar', () => {
    render(
      <UsageStatusBar
        rateLimit={{ scopedWeekly: [{ modelName: 'Fable', utilization: 0.4, reset: null }] }}
      />,
    );
    expect(screen.queryByTestId('usage-status-bar')).not.toBeInTheDocument();
  });

  it('an UNKNOWN enabled flag never triggers the alternation (only an explicit true does)', () => {
    // Transitional shapes can omit the flag entirely — treating unknown as "actively covering"
    // would soften a possibly hard-stopped account. `enabled` deliberately absent here.
    render(
      <UsageStatusBar
        rateLimit={{
          fiveHour: { utilization: 1, reset: null, status: 'critical' },
          credit: { usedMinor: 500, limitMinor: null, currency: 'USD', exponent: 2, disabledReason: null },
        }}
      />,
    );
    act(() => vi.advanceTimersByTime(12000));
    expect(screen.queryByTestId('usage-credit-glow')).not.toBeInTheDocument();
    expect(screen.getAllByText(/5h/).length).toBeGreaterThan(0);
  });

  it('a window that DISPLAYS as 100% (≥99.5, toFixed rounding) triggers the alternation', () => {
    render(
      <UsageStatusBar
        rateLimit={{
          fiveHour: { utilization: 0.996, reset: null, status: 'critical' },
          credit,
        }}
      />,
    );
    act(() => vi.advanceTimersByTime(4000));
    expect(screen.getByTestId('usage-credit-glow')).toBeInTheDocument();
  });
});

describe('CodexUsageStatusBar (Story 44.5 — codex face)', () => {
  it('renders glow dots for both windows with derived labels (300→5h, 10080→7d)', () => {
    render(
      <CodexUsageStatusBar
        rateLimit={{
          primary: { usedPercent: 12, windowMinutes: 300, resetsAt: 1785284347 },
          secondary: { usedPercent: 3, windowMinutes: 10080, resetsAt: 1785284900 },
          planType: 'plus',
        }}
      />,
    );

    expect(screen.getByTestId('codex-usage-status-bar')).toBeInTheDocument();
    expect(screen.getAllByText(/5h/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/7d/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/12%/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/3%/).length).toBeGreaterThan(0);
    // No credit face exists on the codex bar (measured: subscription accounts
    // report {hasCredits:false} — the credit signal is Claude-only here).
    expect(screen.queryByTestId('usage-credit-glow')).not.toBeInTheDocument();
  });

  it('labels a non-standard window duration honestly in minutes', () => {
    render(
      <CodexUsageStatusBar rateLimit={{ primary: { usedPercent: 50, windowMinutes: 90 } }} />,
    );
    expect(screen.getAllByText(/90m/).length).toBeGreaterThan(0);
  });

  it('handles a single-window snapshot (idle account: weekly-only primary — run13)', () => {
    render(
      <CodexUsageStatusBar
        rateLimit={{ primary: { usedPercent: 0, windowMinutes: 10080, resetsAt: 1785284347 } }}
      />,
    );
    expect(screen.getAllByText(/7d/).length).toBeGreaterThan(0);
    expect(screen.queryAllByText(/5h/)).toHaveLength(0);
  });

  it('renders nothing without data (no auto-read on session entry — first turn seeds)', () => {
    const { rerender } = render(<CodexUsageStatusBar rateLimit={null} />);
    expect(screen.queryByTestId('codex-usage-status-bar')).not.toBeInTheDocument();

    rerender(<CodexUsageStatusBar rateLimit={{ planType: 'plus' }} />);
    expect(screen.queryByTestId('codex-usage-status-bar')).not.toBeInTheDocument();
  });
});
