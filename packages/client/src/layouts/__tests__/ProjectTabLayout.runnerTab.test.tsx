/**
 * Story 54.3 Task 8.3 / 8.9 — the runner tab: present in the project tab bar
 * (right after the sessions tab since the queue tab retired in 55.5), active
 * on the hub AND on an instance detail path (longest-prefix match), and
 * navigating to the hub.
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../services/socket', () => ({
  setSocketSessionRefusedHandler: vi.fn(),
  getSocket: () => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn() }),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
}));
vi.mock('../../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ connectionStatus: 'connected', reconnectAttempt: 0, lastError: null, connect: vi.fn() }),
}));
vi.mock('../../stores/projectStore', () => ({
  useProjectStore: () => ({ projects: [{ projectSlug: 'proj', originalPath: '/work/proj' }], fetchProjects: vi.fn() }),
}));
vi.mock('../../stores/terminalStore', () => ({
  useTerminalStore: (select: (s: { terminalAccess: null }) => unknown) => select({ terminalAccess: null }),
}));
vi.mock('../../components/ConnectionStatusIndicator', () => ({ ConnectionStatusIndicator: () => null }));
vi.mock('../../components/LayoutToggleButton', () => ({ LayoutToggleButton: () => null }));
vi.mock('../../components/BrandLogo', () => ({ BrandLogo: () => null }));

import { ProjectTabLayout } from '../ProjectTabLayout';

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/project/:projectSlug" element={<ProjectTabLayout />}>
          <Route path="sessions" element={<div data-testid="sessions-page" />} />
          <Route path="runner" element={<div data-testid="hub-page" />} />
          <Route path="runner/:instanceId" element={<div data-testid="detail-page" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe('ProjectTabLayout — runner tab (Story 54.3)', () => {
  it('sits right after the sessions tab (queue tab retired in 55.5) and navigates to the hub', () => {
    renderAt('/project/proj/sessions');
    const tabs = screen.getAllByRole('button').map((b) => b.textContent);
    const sessionsAt = tabs.indexOf('세션');
    expect(sessionsAt).toBeGreaterThan(-1);
    expect(tabs[sessionsAt + 1]).toBe('스크립트 러너');
    expect(tabs).not.toContain('큐 러너');
    fireEvent.click(screen.getByRole('button', { name: '스크립트 러너' }));
    expect(screen.getByTestId('hub-page')).toBeInTheDocument();
  });

  it('stays the active tab on an instance detail path', () => {
    renderAt('/project/proj/runner/abc');
    expect(screen.getByTestId('detail-page')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '스크립트 러너' })).toHaveAttribute('aria-current', 'page');
  });
});
