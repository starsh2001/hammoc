/**
 * BS-47 — "Hami from anywhere" on a project's screens: the floating button sits in
 * the content column's bottom right (not on the files and terminal tabs, never on
 * the Hami screen) and the content ends with room for it. With the assistant off
 * there is no button and the Hami screen goes back to the project list.
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ProjectInfo } from '@hammoc/shared';

const { state } = vi.hoisted(() => ({
  state: { projects: [] as Partial<ProjectInfo>[], fetchProjects: vi.fn(async () => {}) },
}));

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
  useProjectStore: Object.assign(() => state, { getState: () => state }),
}));
vi.mock('../../stores/terminalStore', () => ({
  useTerminalStore: (select: (s: { terminalAccess: null }) => unknown) => select({ terminalAccess: null }),
}));
vi.mock('../../components/ConnectionStatusIndicator', () => ({ ConnectionStatusIndicator: () => null }));
vi.mock('../../components/LayoutToggleButton', () => ({ LayoutToggleButton: () => null }));
vi.mock('../../components/BrandLogo', () => ({ BrandLogo: () => null }));
vi.mock('../../components/representative/HamiFloatingButton', async () => {
  const { toggleHami } = await vi.importActual<typeof import('../../stores/hamiTabStore')>('../../stores/hamiTabStore');
  return {
    ...(await vi.importActual<typeof import('../../components/representative/HamiFloatingButton')>('../../components/representative/HamiFloatingButton')),
    HamiFloatingButton: ({ surface }: { surface: 'panel' | 'window' }) => (
      <button data-testid="hami-fab" onClick={() => toggleHami(surface, { decisions: 0, unread: 2 })} />
    ),
  };
});

import { ProjectTabLayout } from '../ProjectTabLayout';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { usePanelStore } from '../../stores/panelStore';
import { useHamiTabStore } from '../../stores/hamiTabStore';

const residence = { projectSlug: 'res', originalPath: '/home/me/.hammoc/representative', isRepresentativeResidence: true as const };
const ordinary = { projectSlug: 'proj', originalPath: '/work/proj' };

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/" element={<div data-testid="project-list" />} />
        <Route path="/project/:projectSlug" element={<ProjectTabLayout />}>
          <Route index element={<div data-testid="overview-page" />} />
          <Route path="sessions" element={<div data-testid="sessions-page" />} />
          <Route path="board" element={<div data-testid="board-page" />} />
          <Route path="runner" element={<div data-testid="runner-page" />} />
          <Route path="files" element={<div data-testid="files-page" />} />
          <Route path="terminal" element={<div data-testid="terminal-page" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe('ProjectTabLayout — the floating Hami button (BS-47)', () => {
  beforeEach(() => {
    state.projects = [residence, ordinary];
    usePreferencesStore.setState({ preferences: {}, loaded: true });
  });

  it.each(['/project/proj', '/project/proj/board', '/project/proj/sessions', '/project/proj/runner'])(
    'shows on %s with room left at the end of the content',
    (path) => {
      renderAt(path);
      expect(screen.getByTestId('hami-fab')).toBeInTheDocument();
      expect(screen.getByTestId('hami-fab-spacer')).toBeInTheDocument();
    },
  );

  it.each(['/project/proj/files', '/project/proj/terminal'])('stays off %s', (path) => {
    renderAt(path);
    expect(screen.queryByTestId('hami-fab')).not.toBeInTheDocument();
    expect(screen.queryByTestId('hami-fab-spacer')).not.toBeInTheDocument();
  });

  it('never shows on the Hami screen', () => {
    renderAt('/project/res/sessions');
    expect(screen.getByTestId('sessions-page')).toBeInTheDocument();
    expect(screen.queryByTestId('hami-fab')).not.toBeInTheDocument();
  });

  it('with the assistant off: no button, and the Hami screen goes back to the project list', () => {
    usePreferencesStore.setState({ preferences: { assistantEnabled: false }, loaded: true });
    renderAt('/project/proj');
    expect(screen.queryByTestId('hami-fab')).not.toBeInTheDocument();
    renderAt('/project/res/sessions');
    expect(screen.getByTestId('project-list')).toBeInTheDocument();
  });

  it("Story 63.5: the button opens and closes the Hami window — not the chat page's panel tab", () => {
    usePanelStore.setState({ activePanel: null, hamiWindowOpen: false });
    renderAt('/project/proj/board');
    fireEvent.click(screen.getByTestId('hami-fab'));
    expect(usePanelStore.getState()).toMatchObject({ hamiWindowOpen: true, activePanel: null });
    expect(useHamiTabStore.getState().branch).toBe('notifications');
    fireEvent.click(screen.getByTestId('hami-fab'));
    expect(usePanelStore.getState().hamiWindowOpen).toBe(false);
  });
});
