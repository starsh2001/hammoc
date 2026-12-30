/**
 * MessageBubble — the server-generated runner watch report folds to one line.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MessageBubble, parseRunnerWatchReport } from '../MessageBubble';
import type { HistoryMessage } from '@hammoc/shared';

vi.mock('../../utils/formatters', () => ({
  formatRelativeTime: vi.fn(() => '5m'),
}));

const PARTIAL = [
  '[Runner watch report — PARTIAL] 1 of 2 watched runner instance(s) settled before the watch TTL expired.',
  'Watch w-1 registered at 2026-12-23T00:00:00.000Z via hammoc_runner_wait.',
  '',
  '- Instance inst-a ("batch")',
  '  state: running',
].join('\n');

function msg(content: string, type: 'user' | 'assistant' = 'user'): HistoryMessage {
  return { id: 'm-1', type, content, timestamp: '2026-12-23T00:00:00Z' };
}

describe('parseRunnerWatchReport', () => {
  it('reads the complete and partial first lines', () => {
    expect(parseRunnerWatchReport('[Runner watch report — COMPLETE] All 3 watched runner instance(s) have settled.'))
      .toEqual({ complete: true, settled: 3, total: 3 });
    expect(parseRunnerWatchReport(PARTIAL)).toEqual({ complete: false, settled: 1, total: 2 });
  });

  it('ignores text that only mentions the report', () => {
    expect(parseRunnerWatchReport('see [Runner watch report — COMPLETE] above')).toBeNull();
    expect(parseRunnerWatchReport('hello')).toBeNull();
  });
});

describe('MessageBubble runner watch report', () => {
  it('folds the report to one line and opens it on click', () => {
    render(<MessageBubble message={msg(PARTIAL)} />);
    const toggle = screen.getByTestId('runner-watch-report').querySelector('button')!;
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/state: running/)).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/state: running/)).toBeInTheDocument();
  });

  it('leaves ordinary user messages and assistant text alone', () => {
    const { rerender } = render(<MessageBubble message={msg('Hello')} />);
    expect(screen.queryByTestId('runner-watch-report')).not.toBeInTheDocument();
    rerender(<MessageBubble message={msg(PARTIAL, 'assistant')} />);
    expect(screen.queryByTestId('runner-watch-report')).not.toBeInTheDocument();
  });
});
