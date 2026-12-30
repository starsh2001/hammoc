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
    expect(badge).toHaveTextContent(/^2$/);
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

  it('keeps a stopped run on the card — amber chip for a pause, red chip for an error stop', () => {
    render(<ProjectStatusIndicators status={makeStatus({ runnerPausedCount: 1, runnerErrorPausedCount: 2 })} />);
    expect(screen.queryByTestId('project-runner-count')).toBeNull();
    const paused = screen.getByTestId('project-runner-paused-count');
    expect(paused).toHaveTextContent(/^1$/);
    expect(paused).toHaveAttribute('title', '러너 일시정지 1개');
    expect(paused.className).toContain('bg-amber-100');
    const error = screen.getByTestId('project-runner-error-count');
    expect(error).toHaveTextContent(/^2$/);
    expect(error).toHaveAttribute('title', '오류로 멈춘 러너 2개');
    expect(error.className).toContain('bg-red-100');
    expect(screen.getByLabelText('프로젝트 상태: 러너 일시정지 1개, 오류로 멈춘 러너 2개')).toBeInTheDocument();
  });

  it('shows all three chips side by side — running, paused, error — each with its own count', () => {
    render(<ProjectStatusIndicators status={makeStatus({ runnerRunningCount: 3, runnerPausedCount: 1, runnerErrorPausedCount: 2 })} />);
    expect(screen.getByTestId('project-runner-count')).toHaveTextContent(/^3$/);
    expect(screen.getByTestId('project-runner-paused-count')).toHaveTextContent(/^1$/);
    expect(screen.getByTestId('project-runner-error-count')).toHaveTextContent(/^2$/);
  });
});
