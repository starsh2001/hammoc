/**
 * ContextUsageDisplay Component Tests
 * [Source: Story 5.6 - Task 7]
 *
 * Percentage formula: totalInputTokens / effectiveLimit
 * where effectiveLimit = contextWindow - 20000 (output reserve) - 13000 (safety buffer)
 * For 200K window: effectiveLimit = 167,000
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ContextUsageDisplay } from '../ContextUsageDisplay';
import { useChatStore } from '../../stores/chatStore';
import type { ChatUsage } from '@hammoc/shared';

function createUsage(overrides: Partial<ChatUsage> = {}): ChatUsage {
  return {
    inputTokens: 100000,
    outputTokens: 500,
    cacheReadInputTokens: 50000,
    cacheCreationInputTokens: 3000,
    totalCostUSD: 0.03,
    contextWindow: 200000,
    ...overrides,
  };
}

describe('ContextUsageDisplay', () => {
  it('renders nothing when contextUsage is null', () => {
    const { container } = render(
      <ContextUsageDisplay contextUsage={null} />
    );
    expect(container.innerHTML).toBe('');
  });

  it('renders nothing when contextWindow is 0', () => {
    const { container } = render(
      <ContextUsageDisplay contextUsage={createUsage({ contextWindow: 0 })} />
    );
    expect(container.innerHTML).toBe('');
  });

  // effectiveLimit = 167,000. totalInput = 20000+50000+3000 = 73,000 → 44% (green)
  it('shows green ring stroke when under 50%', () => {
    render(
      <ContextUsageDisplay
        contextUsage={createUsage({ inputTokens: 20000, contextWindow: 200000 })}
      />
    );
    const ring = screen.getByTestId('context-usage-progress');
    expect(ring.getAttribute('stroke')).toBe('#22c55e');
  });

  // totalInput = 50000+50000+3000 = 103,000 → 62% (yellow)
  it('shows yellow ring stroke between 50-80%', () => {
    render(
      <ContextUsageDisplay
        contextUsage={createUsage({ inputTokens: 50000, contextWindow: 200000 })}
      />
    );
    const ring = screen.getByTestId('context-usage-progress');
    expect(ring.getAttribute('stroke')).toBe('#eab308');
  });

  // totalInput = 90000+50000+3000 = 143,000 → 86% (red)
  it('shows red ring stroke above 80%', () => {
    render(
      <ContextUsageDisplay
        contextUsage={createUsage({ inputTokens: 90000, contextWindow: 200000 })}
      />
    );
    const ring = screen.getByTestId('context-usage-progress');
    expect(ring.getAttribute('stroke')).toBe('#ef4444');
  });

  // totalInput = 105000+50000+3000 = 158,000 → 95% (warning)
  it('shows warning in tooltip when above 90%', () => {
    render(
      <ContextUsageDisplay
        contextUsage={createUsage({ inputTokens: 105000, contextWindow: 200000 })}
      />
    );
    const el = screen.getByTestId('context-usage-display');
    const title = el.getAttribute('title');
    expect(title).toContain('⚠');
    expect(title).toContain('컨텍스트가 거의 찼습니다');
  });

  // totalInput = 80000+50000+3000 = 133,000 → 80% (no warning)
  it('does not show warning icon when under 90%', () => {
    render(
      <ContextUsageDisplay
        contextUsage={createUsage({ inputTokens: 80000, contextWindow: 200000 })}
      />
    );
    expect(screen.queryByTestId('context-usage-warning')).toBeNull();
  });

  // totalInput = 100000+50000+3000 = 153,000 → 92%
  it('shows tooltip with detailed info', () => {
    render(
      <ContextUsageDisplay
        contextUsage={createUsage({ inputTokens: 100000, contextWindow: 200000 })}
      />
    );
    const el = screen.getByTestId('context-usage-display');
    const title = el.getAttribute('title');
    expect(title).toContain('컨텍스트:');
    expect(title).toContain('167,000');
    expect(title).toContain('92%');
    expect(title).toContain('전체 윈도우: 200,000');
    expect(title).toContain('출력 토큰:');
    expect(title).toContain('캐시 읽기:');
    expect(title).toContain('비용:');
  });

  // totalInput = 105000+50000+3000 = 158,000 → 95% (critical)
  it('calls onNewSession when clicked and above 90%', () => {
    const onNewSession = vi.fn();
    render(
      <ContextUsageDisplay
        contextUsage={createUsage({ inputTokens: 105000, contextWindow: 200000 })}
        onNewSession={onNewSession}
      />
    );
    fireEvent.click(screen.getByTestId('context-usage-display'));
    expect(onNewSession).toHaveBeenCalledTimes(1);
  });

  // totalInput = 80000+50000+3000 = 133,000 → 80% (not critical)
  it('does not call onNewSession when clicked and under 90%', () => {
    const onNewSession = vi.fn();
    render(
      <ContextUsageDisplay
        contextUsage={createUsage({ inputTokens: 80000, contextWindow: 200000 })}
        onNewSession={onNewSession}
      />
    );
    fireEvent.click(screen.getByTestId('context-usage-display'));
    expect(onNewSession).not.toHaveBeenCalled();
  });

  // totalInput = 47000+50000+3000 = 100,000 → 100000/167000 = 59.9% → 60
  it('displays percent number in SVG center text', () => {
    render(
      <ContextUsageDisplay
        contextUsage={createUsage({ inputTokens: 47000, contextWindow: 200000 })}
      />
    );
    expect(screen.getByText('60')).toBeTruthy();
  });

  it('renders SVG donut ring', () => {
    render(
      <ContextUsageDisplay
        contextUsage={createUsage({ inputTokens: 100000, contextWindow: 200000 })}
      />
    );
    expect(screen.getByTestId('context-usage-ring')).toBeTruthy();
  });

  it('has role="status" attribute', () => {
    render(
      <ContextUsageDisplay
        contextUsage={createUsage({ inputTokens: 100000, contextWindow: 200000 })}
      />
    );
    expect(screen.getByRole('status')).toBeTruthy();
  });

  // Percentage should be capped at 100%
  it('caps percentage at 100% when input exceeds effective limit', () => {
    render(
      <ContextUsageDisplay
        contextUsage={createUsage({ inputTokens: 170000, contextWindow: 200000 })}
      />
    );
    expect(screen.getByText('100')).toBeTruthy();
  });

  describe('codex sessions (own formula — 12K baseline, output counted)', () => {
    afterEach(() => {
      useChatStore.setState({ currentSessionProvider: 'claude' });
    });

    it('computes the percent on the codex basis and explains the baseline in the tooltip', () => {
      useChatStore.setState({ currentSessionProvider: 'codex' });
      // last-call total = (60000+8000+2000) + 1000 output = 71,000
      // used = 71,000 − 12,000 = 59,000; limit = 258,400 − 12,000 = 246,400 → 24%
      render(
        <ContextUsageDisplay
          contextUsage={createUsage({ inputTokens: 60000, cacheReadInputTokens: 8000, cacheCreationInputTokens: 2000, outputTokens: 1000, contextWindow: 258400 })}
        />
      );
      expect(screen.getByText('24')).toBeTruthy();
      const title = screen.getByTestId('context-usage-display').getAttribute('title');
      expect(title).toContain('246,400'); // codex effective limit
      expect(title).toContain('Codex 베이스라인: 12,000');
      expect(title).not.toContain('출력 예약'); // claude reserve line absent
    });
  });

  describe('estimatedSplit (mid-turn: split unknown, total real)', () => {
    it('shows 추정 중 for the split lines instead of misleading 0s', () => {
      render(
        <ContextUsageDisplay
          contextUsage={createUsage({ inputTokens: 120000, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, estimatedSplit: true })}
        />
      );
      const title = screen.getByTestId('context-usage-display').getAttribute('title')!;
      expect(title).toContain('신규: 추정 중');
      expect(title).toContain('캐시 읽기: 추정 중');
      expect(title).toContain('출력 토큰: 추정 중');
      // the total line stays numeric
      expect(title).toContain('컨텍스트: 120,000');
    });

    it('keeps numeric split lines when the split is exact', () => {
      render(<ContextUsageDisplay contextUsage={createUsage()} />);
      const title = screen.getByTestId('context-usage-display').getAttribute('title')!;
      expect(title).not.toContain('추정 중');
      expect(title).toContain('캐시 읽기: 50,000');
    });

    // RU-03.2.1 v2 #48 — the estimate note rides only with an actual estimate.
    it('omits the estimate note when the usage is exact', () => {
      render(<ContextUsageDisplay contextUsage={createUsage()} />);
      const title = screen.getByTestId('context-usage-display').getAttribute('title')!;
      expect(title).not.toContain('추정치');
      // the cost line closes the tooltip — no trailing separator either
      expect(title.split('\n').at(-1)).toBe('비용: $0.0300');
    });

    it('shows the estimate note together with the estimating split lines', () => {
      render(<ContextUsageDisplay contextUsage={createUsage({ estimatedSplit: true })} />);
      const title = screen.getByTestId('context-usage-display').getAttribute('title')!;
      expect(title).toContain('신규: 추정 중');
      expect(title).toContain('※ tool 실행 중에는 추정치');
    });
  });

  // RU-09.1.2 v2 #50 — the re-entry seed does not know the cost: "—", never "$0.0000".
  describe('costUnknown (cost not in the usage source)', () => {
    it('shows — for the cost line', () => {
      render(<ContextUsageDisplay contextUsage={createUsage({ totalCostUSD: 0, costUnknown: true })} />);
      const title = screen.getByTestId('context-usage-display').getAttribute('title')!;
      expect(title).toContain('비용: —');
      expect(title).not.toContain('$');
    });

    it('shows the dollar value when the cost is known', () => {
      render(<ContextUsageDisplay contextUsage={createUsage()} />);
      const title = screen.getByTestId('context-usage-display').getAttribute('title')!;
      expect(title).toContain('비용: $0.0300');
    });
  });
});
