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

  it('pulses the cyan lamp while a question waits, like the session card', () => {
    render(<ProjectStatusIndicators status={makeStatus({ activeSessionCount: 1, totalSessionCount: 3, pendingQuestionCount: 1 })} />);
    const container = screen.getByText('선택 대기 1개').parentElement!;
    expect(container.querySelector('.bg-cyan-500.rounded-full')).not.toBeNull();
    expect(container.querySelector('.animate-pulse.bg-cyan-400')).not.toBeNull();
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
          terminalCount: 1,
        })}
      />
    );
    const container = screen.getByLabelText('프로젝트 상태: 2/5 활성 세션, 1개 터미널');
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
          pendingQuestionCount: 1,
          runnerRunningCount: 2,
          terminalCount: 1,
        })}
      />
    );
    const row = container.firstChild as HTMLElement;
    expect(row).toHaveClass('flex-wrap');
    expect(row.children).toHaveLength(5);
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
      <ProjectStatusIndicators status={makeStatus({ activeSessionCount: 2, totalSessionCount: 5 })} />
    );
    expect(container.textContent).not.toMatch(/active/i);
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

  it('shows only a loading line while the status is being re-read, never the held counts', () => {
    render(<ProjectStatusIndicators status={makeStatus({ activeSessionCount: 2, totalSessionCount: 5, unreadSessionCount: 3 })} loading />);
    expect(screen.getByTestId('project-status-loading')).toBeInTheDocument();
    expect(screen.queryByText('활성 2개')).toBeNull();
    expect(screen.queryByTestId('project-unread-count')).toBeNull();
  });
});
