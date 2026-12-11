/**
 * RU-09.2.1 v2 verify18 #27 — the project tab bar's narrow-screen ⋮ menu
 * (role="menu") closes on Escape through the shared overlay stack.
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

describe('ProjectTabLayout — overflow menu Escape (RU-09.2.1 v2 verify18 #27)', () => {
  it('closes the open ⋮ menu on Escape', () => {
    render(
      <MemoryRouter initialEntries={['/project/proj/sessions']}>
        <Routes>
          <Route path="/project/:projectSlug" element={<ProjectTabLayout />}>
            <Route path="sessions" element={<div />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const toggle = screen.getByRole('button', { name: '메뉴' });
    fireEvent.click(toggle);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });
});
