import { render, screen } from '@testing-library/react';
import { afterAll, describe, it, expect } from 'vitest';
import { SUPPORTED_LANGUAGES } from '@hammoc/shared';
import i18n from '../../../i18n';
import { ProjectStatusIndicators } from '../ProjectStatusIndicators';
import type { DashboardProjectStatus } from '@hammoc/shared';

const makeStatus = (overrides: Partial<DashboardProjectStatus> = {}): DashboardProjectStatus => ({
  projectSlug: 'test-project',
  activeSessionCount: 0,
  totalSessionCount: 0,
  terminalCount: 0,
  ...overrides,
});

describe('ProjectStatusIndicators', () => {
  it('renders nothing when status is undefined', () => {
    const { container } = render(<ProjectStatusIndicators status={undefined} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing when all counts are zero', () => {
    const { container } = render(<ProjectStatusIndicators status={makeStatus()} />);
    expect(container.firstChild).toBeNull();
  });

  it('shows active session count with green dot', () => {
    render(<ProjectStatusIndicators status={makeStatus({ activeSessionCount: 2, totalSessionCount: 5 })} />);
    expect(screen.getByText('활성 2개')).toBeInTheDocument();
    const container = screen.getByText('활성 2개').parentElement!;
    const dot = container.querySelector('.bg-green-500.rounded-full');
    expect(dot).not.toBeNull();
    // Same live lamp as a streaming session card
    expect(container.querySelector('.animate-ping.bg-green-400')).not.toBeNull();
  });

  // Story 66.6: "awaiting selection" is every waiting card (questions, approvals, confirmation
  // cards) — pendingInteractionCount — in the same lamp as a session waiting on a question.
  it('pulses the cyan lamp while cards wait, counting every card (pendingInteractionCount)', () => {
    render(<ProjectStatusIndicators status={makeStatus({ activeSessionCount: 1, totalSessionCount: 3, pendingQuestionCount: 1, pendingInteractionCount: 3 })} />);
    const container = screen.getByText('선택 대기 3개').parentElement!;
    expect(container.querySelector('.bg-cyan-500.rounded-full')).not.toBeNull();
    expect(container.querySelector('.animate-pulse.bg-cyan-400')).not.toBeNull();
    expect(screen.queryByText('선택 대기 1개')).toBeNull();
  });

  it('shows no awaiting-selection item from pendingQuestionCount alone — the card reads the card count only', () => {
    const { container } = render(<ProjectStatusIndicators status={makeStatus({ totalSessionCount: 3, pendingQuestionCount: 2 })} />);
    expect(screen.queryByText(/선택 대기/)).toBeNull();
    expect(container.querySelector('.bg-cyan-500')).toBeNull();
    // And with nothing else to show, no row at all.
    const { container: quiet } = render(<ProjectStatusIndicators status={makeStatus({ pendingQuestionCount: 2 })} />);
    expect(quiet.firstChild).toBeNull();
  });

  it('renders when waiting cards are the only signal', () => {
    render(<ProjectStatusIndicators status={makeStatus({ pendingInteractionCount: 1 })} />);
    expect(screen.getByText('선택 대기 1개')).toBeInTheDocument();
  });

  // Story 66.6: unread conversations that ended in an error or timed out — a red dot and a
  // short label right after the unread item, the full wording in the tooltip.
  it('shows the red error item right after the unread item, with the full wording as its tooltip', () => {
    const { container } = render(<ProjectStatusIndicators status={makeStatus({ totalSessionCount: 4, unreadSessionCount: 3, unreadErrorCount: 2, pendingInteractionCount: 1 })} />);
    const item = screen.getByTestId('project-unread-error-count');
    expect(item).toHaveTextContent('오류 2개');
    expect(item).toHaveAttribute('title', '오류로 끝난 안 읽은 대화 2개');
    expect(item.className).toContain('text-red-600');
    const dot = item.querySelector('.bg-red-500.rounded-full');
    expect(dot).not.toBeNull();
    expect(dot).toHaveAttribute('aria-hidden', 'true');
    const items = Array.from((container.firstChild as HTMLElement).children);
    expect(items.indexOf(item)).toBe(items.indexOf(screen.getByTestId('project-unread-count')) + 1);
  });

  it('hides the error item when unreadErrorCount is absent', () => {
    render(<ProjectStatusIndicators status={makeStatus({ totalSessionCount: 3, unreadSessionCount: 2 })} />);
    expect(screen.queryByTestId('project-unread-error-count')).toBeNull();
  });

  it('renders when the error count is the only signal', () => {
    render(<ProjectStatusIndicators status={makeStatus({ unreadErrorCount: 1 })} />);
    expect(screen.getByTestId('project-unread-error-count')).toHaveTextContent('오류 1개');
  });

  it('shows 0 active without green dot when no active sessions', () => {
    render(<ProjectStatusIndicators status={makeStatus({ activeSessionCount: 0, totalSessionCount: 3 })} />);
    expect(screen.getByText('활성 0개')).toBeInTheDocument();
    const container = screen.getByText('활성 0개').parentElement!;
    const dot = container.querySelector('.bg-green-500.rounded-full');
    expect(dot).toBeNull();
  });

  it('shows terminal count with icon when terminalCount > 0', () => {
    render(<ProjectStatusIndicators status={makeStatus({ totalSessionCount: 3, terminalCount: 2 })} />);
    expect(screen.getByText('2')).toBeInTheDocument();
  });

  it('hides terminal count when terminalCount === 0', () => {
    render(<ProjectStatusIndicators status={makeStatus({ activeSessionCount: 1, totalSessionCount: 3 })} />);
    expect(screen.getByText('활성 1개')).toBeInTheDocument();
    expect(screen.queryByText('0')).toBeNull();
  });

  it('shows unread session count with blue dot when unreadSessionCount > 0', () => {
    render(<ProjectStatusIndicators status={makeStatus({ totalSessionCount: 3, unreadSessionCount: 2 })} />);
    const badge = screen.getByTestId('project-unread-count');
    expect(badge).toHaveTextContent('안읽음 2개');
    expect(badge.querySelector('.bg-blue-500.rounded-full')).not.toBeNull();
  });

  it('hides unread badge when unreadSessionCount is absent', () => {
    render(<ProjectStatusIndicators status={makeStatus({ activeSessionCount: 1, totalSessionCount: 3 })} />);
    expect(screen.queryByTestId('project-unread-count')).toBeNull();
  });

  it('renders even when unread count is the only signal (all else zero/idle)', () => {
    render(<ProjectStatusIndicators status={makeStatus({ unreadSessionCount: 1 })} />);
    expect(screen.getByTestId('project-unread-count')).toBeInTheDocument();
  });

  it('renders correct dynamic aria-label — full case', () => {
    render(
      <ProjectStatusIndicators
        status={makeStatus({
          activeSessionCount: 2,
          totalSessionCount: 5,
          unreadSessionCount: 3,
          unreadErrorCount: 1,
          pendingQuestionCount: 1,
          pendingInteractionCount: 2,
          terminalCount: 1,
        })}
      />
    );
    // In the visible order; the error piece is the full wording, the waiting piece is the card count.
    const container = screen.getByLabelText('프로젝트 상태: 2/5 활성 세션, 안읽음 3개, 오류로 끝난 안 읽은 대화 1개, 선택 대기 2개, 1개 터미널');
    expect(container).toBeInTheDocument();
  });

  it('renders correct dynamic aria-label — minimal case', () => {
    render(
      <ProjectStatusIndicators
        status={makeStatus({ activeSessionCount: 0, totalSessionCount: 3 })}
      />
    );
    const container = screen.getByLabelText('프로젝트 상태: 0/3 활성 세션');
    expect(container).toBeInTheDocument();
  });

  // RU-09.2.1 v2 #18: on a narrow card the row wraps item by item instead of
  // squeezing each item until its count and label split onto two lines.
  it('wraps whole items on a narrow card — no item shrinks or breaks its text (RU-09.2.1 v2 #18)', () => {
    const { container } = render(
      <ProjectStatusIndicators
        status={makeStatus({
          activeSessionCount: 3,
          totalSessionCount: 5,
          unreadSessionCount: 3,
          unreadErrorCount: 2,
          pendingInteractionCount: 1,
          runnerRunningCount: 2,
          terminalCount: 1,
        })}
      />
    );
    const row = container.firstChild as HTMLElement;
    expect(row).toHaveClass('flex-wrap');
    expect(row.children).toHaveLength(6);
    for (const item of Array.from(row.children)) {
      expect(item).toHaveClass('shrink-0', 'whitespace-nowrap');
    }
  });
});

// RU-09.2.1 v2 #21: the active-session item is translated like the rest of the
// row — it used to hard-code "N active" in every language.
describe('ProjectStatusIndicators — active count is translated (RU-09.2.1 v2 #21)', () => {
  afterAll(() => i18n.changeLanguage('ko'));

  it('shows no English word in the Korean row', () => {
    const { container } = render(
      <ProjectStatusIndicators status={makeStatus({ activeSessionCount: 2, totalSessionCount: 5, unreadSessionCount: 2, unreadErrorCount: 1, pendingInteractionCount: 2 })} />
    );
    expect(container.textContent).not.toMatch(/active/i);
    // Story 66.6: the error and waiting items too — no English letter anywhere in the row or its tooltips.
    expect(container.textContent).not.toMatch(/[a-z]/i);
    expect(screen.getByTestId('project-unread-error-count').getAttribute('title')).not.toMatch(/[a-z]/i);
  });

  it.each([...SUPPORTED_LANGUAGES])('renders the %s count text, singular and plural', async (lng) => {
    await i18n.changeLanguage(lng);
    for (const count of [1, 2]) {
      const { unmount } = render(
        <ProjectStatusIndicators status={makeStatus({ activeSessionCount: count, totalSessionCount: 5 })} />
      );
      const text = i18n.t('common:dashboard.activeCount', { count });
      expect(text).toContain(String(count));
      expect(text).not.toBe('dashboard.activeCount');
      expect(screen.getByText(text)).toBeInTheDocument();
      unmount();
    }
  });

  // Story 66.6: the error item and its tooltip in every language, singular and plural.
  it.each([...SUPPORTED_LANGUAGES])('renders the %s error item and tooltip, singular and plural', async (lng) => {
    await i18n.changeLanguage(lng);
    for (const count of [1, 2]) {
      const { unmount } = render(<ProjectStatusIndicators status={makeStatus({ unreadSessionCount: 2, unreadErrorCount: count })} />);
      const text = i18n.t('common:dashboard.unreadErrorCount', { count });
      const label = i18n.t('common:dashboard.unreadErrorCountLabel', { count });
      for (const s of [text, label]) {
        expect(s).toContain(String(count));
        expect(s).not.toMatch(/^dashboard\./);
      }
      const item = screen.getByTestId('project-unread-error-count');
      expect(item).toHaveTextContent(text);
      expect(item).toHaveAttribute('title', label);
      unmount();
    }
    // Languages with a singular form carry it for both keys.
    if (['en', 'es', 'pt'].includes(lng)) {
      for (const key of ['unreadErrorCount_one', 'unreadErrorCountLabel_one']) {
        expect(i18n.exists(`dashboard.${key}`, { lng, ns: 'common', fallbackLng: false }), key).toBe(true);
      }
    }
  });

  it('shows only a loading line while the status is being re-read, never the held counts', () => {
    render(<ProjectStatusIndicators status={makeStatus({ activeSessionCount: 2, totalSessionCount: 5, unreadSessionCount: 3, unreadErrorCount: 1, pendingInteractionCount: 1 })} check="checking" />);
    expect(screen.getByTestId('project-status-loading')).toBeInTheDocument();
    expect(screen.queryByText('활성 2개')).toBeNull();
    expect(screen.queryByTestId('project-unread-count')).toBeNull();
    expect(screen.queryByTestId('project-unread-error-count')).toBeNull();
    expect(screen.queryByText(/선택 대기/)).toBeNull();
  });

  // Story 66.4 (AC 3): a check that failed says so in the same line — never the held counts as current.
  it('a failed check: "status check failed" in the same line, no spinner, never the held counts', () => {
    const { container } = render(<ProjectStatusIndicators status={makeStatus({ activeSessionCount: 2, totalSessionCount: 5, unreadSessionCount: 3, unreadErrorCount: 1 })} check="failed" />);
    const line = screen.getByTestId('project-status-failed');
    expect(i18n.t('common:dashboard.statusFailed')).not.toBe('dashboard.statusFailed');
    expect(line).toHaveTextContent(i18n.t('common:dashboard.statusFailed'));
    expect(line.className).toContain('whitespace-nowrap');
    expect(container.querySelector('.animate-spin')).toBeNull();
    expect(screen.queryByTestId('project-status-loading')).toBeNull();
    expect(screen.queryByText('활성 2개')).toBeNull();
    expect(screen.queryByTestId('project-unread-count')).toBeNull();
    expect(screen.queryByTestId('project-unread-error-count')).toBeNull();
  });

  it('a project the last read did not list (unknown) shows what it holds — nothing', () => {
    const { container } = render(<ProjectStatusIndicators status={undefined} check="unknown" />);
    expect(container).toBeEmptyDOMElement();
  });
});
