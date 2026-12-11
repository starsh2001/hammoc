/**
 * RU-13.2 v2 verify2 #16 — the budget banner warns only against a budget the
 * turns actually carry. An out-of-range stored budget (older save, restored
 * backup) is dropped from the turn, so warning against it would be wrong.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ChatUsage } from '@hammoc/shared';
import { BudgetWarningBanner } from '../BudgetWarningBanner';
import { useChatStore } from '../../stores/chatStore';
import { usePreferencesStore } from '../../stores/preferencesStore';

const usage = (totalCostUSD: number) => ({ totalCostUSD } as ChatUsage);

describe('BudgetWarningBanner', () => {
  beforeEach(() => {
    usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: true });
  });

  it('warns near a budget in range', () => {
    usePreferencesStore.setState({ preferences: { maxBudgetUsd: 1 } });
    useChatStore.setState({ contextUsage: usage(0.9) });
    render(<BudgetWarningBanner />);
    expect(screen.getByTestId('budget-warning-banner')).toBeInTheDocument();
  });

  // RU-03.2.1 v2 verify10 #21 — both levels follow the banner width convention
  // the other banners in the same stack use.
  it.each([
    ['warning', 0.85],
    ['critical', 0.96],
  ])('follows the banner width convention at the %s level', (level, cost) => {
    usePreferencesStore.setState({ preferences: { maxBudgetUsd: 1 } });
    useChatStore.setState({ contextUsage: usage(cost) });
    render(<BudgetWarningBanner />);
    const banner = screen.getByTestId('budget-warning-banner');
    expect(banner).toHaveAttribute('data-level', level);
    expect(banner).toHaveClass('content-container', 'banner-full-mobile', 'w-full');
  });

  // RU-03.2.1 v2 #34 — the engine only stops after a response finishes (cost
  // arrives with the result), so the banner must not promise a mid-stream stop.
  it('critical text says the turn stops after the current response, not mid-stream', () => {
    usePreferencesStore.setState({ preferences: { maxBudgetUsd: 0.01 } });
    useChatStore.setState({ contextUsage: usage(0.0909) });
    render(<BudgetWarningBanner />);
    const text = screen.getByTestId('budget-warning-banner').textContent ?? '';
    expect(text).toContain('지금 응답이 끝난 뒤 멈춥니다');
    expect(text).not.toContain('스트림이 자동 중단');
  });

  // RU-09.1.2 v2 #50 — a usage that does not know the cost has nothing to judge.
  it('stays hidden when the cost is unknown (re-entry seed placeholder)', () => {
    usePreferencesStore.setState({ preferences: { maxBudgetUsd: 1 } });
    useChatStore.setState({ contextUsage: { totalCostUSD: 0.9, costUnknown: true } as ChatUsage });
    render(<BudgetWarningBanner />);
    expect(screen.queryByTestId('budget-warning-banner')).toBeNull();
  });

  it('stays hidden for a stored budget outside the range', () => {
    usePreferencesStore.setState({ preferences: { maxBudgetUsd: 999 } });
    useChatStore.setState({ contextUsage: usage(900) });
    render(<BudgetWarningBanner />);
    expect(screen.queryByTestId('budget-warning-banner')).toBeNull();
  });
});
