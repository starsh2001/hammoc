/**
 * RU-04.2.2 v2 verify16 신규-A (verdict #27) — the project card's session count
 * comes from the live dashboard status (pushed on every session change) and
 * only falls back to the project-list value until that status arrives, so the
 * card never lags the summary "sessions" total after a new chat in another tab.
 */

import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { ProjectCard } from '../ProjectCard';
import type { DashboardProjectStatus, ProjectInfo } from '@hammoc/shared';

const project: ProjectInfo = {
  originalPath: '/Users/user/live-count',
  projectSlug: 'live01',
  sessionCount: 147,
  lastModified: '2026-01-31T12:00:00Z',
  methodology: 'none',
  isBmadProject: false,
};

const status: DashboardProjectStatus = {
  projectSlug: 'live01',
  activeSessionCount: 0,
  totalSessionCount: 148,
  terminalCount: 0,
};

describe('ProjectCard session count source (RU-04.2.2 v2 verify16 #27)', () => {
  it('shows the live status total when it differs from the stale list value', () => {
    render(<ProjectCard project={project} onClick={vi.fn()} dashboardStatus={status} />);
    expect(screen.getByText('148')).toBeInTheDocument();
    expect(screen.queryByText('147')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '프로젝트: live-count, 세션 148개' })).toBeInTheDocument();
  });

  it('falls back to the list value while no status has arrived yet', () => {
    render(<ProjectCard project={project} onClick={vi.fn()} />);
    expect(screen.getByText('147')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '프로젝트: live-count, 세션 147개' })).toBeInTheDocument();
  });
});
