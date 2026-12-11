/**
 * Story 53.2, Task 4.2 — the project-card runner axis ("실행 중 N").
 * Sibling of ProjectStatusIndicators.test.tsx: badge render/absence, the
 * runner count as a standalone render signal (allZeroAndIdle), and the aria
 * label axis (ko locale, same as the sibling suite).
 */
import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { ProjectStatusIndicators } from '../ProjectStatusIndicators';
import type { DashboardProjectStatus } from '@hammoc/shared';

const makeStatus = (overrides: Partial<DashboardProjectStatus> = {}): DashboardProjectStatus => ({
  projectSlug: 'test-project',
  activeSessionCount: 0,
  totalSessionCount: 0,
  queueStatus: 'idle',
  terminalCount: 0,
  ...overrides,
});

describe('ProjectStatusIndicators — runner axis (Story 53.2)', () => {
  it('shows the runner badge with count when runnerRunningCount > 0', () => {
    render(<ProjectStatusIndicators status={makeStatus({ totalSessionCount: 3, runnerRunningCount: 2 })} />);
    const badge = screen.getByTestId('project-runner-count');
    expect(badge).toHaveTextContent('러너 2');
    expect(badge).toHaveAttribute('title', '러너 실행 중 2개');
    expect(badge.className).toContain('bg-blue-100');
  });

  it('hides the runner badge when runnerRunningCount is absent (zero instances = today’s card)', () => {
    render(<ProjectStatusIndicators status={makeStatus({ activeSessionCount: 1, totalSessionCount: 3 })} />);
    expect(screen.queryByTestId('project-runner-count')).toBeNull();
  });

  it('renders even when the runner count is the ONLY signal (all else zero/idle)', () => {
    render(<ProjectStatusIndicators status={makeStatus({ runnerRunningCount: 1 })} />);
    expect(screen.getByTestId('project-runner-count')).toBeInTheDocument();
  });

  it('includes the runner axis in the aria label', () => {
    render(
      <ProjectStatusIndicators
        status={makeStatus({ activeSessionCount: 1, totalSessionCount: 2, runnerRunningCount: 1 })}
      />
    );
    const container = screen.getByLabelText('프로젝트 상태: 1/2 활성 세션, 러너 실행 중 1개');
    expect(container).toBeInTheDocument();
  });
});
