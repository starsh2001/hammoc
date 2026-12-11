/**
 * BS-45 — the representative's residence gets the Hami header: no tab bar, no
 * folder name or path, the assistant's name and tagline; back goes to the project
 * list; any sub-page but the conversation list redirects there. An ordinary
 * project keeps its tabs and folder name.
 * Story 63.3: the residence's news bar and its two news pages; another project
 * opening either address goes to its overview.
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
  useProjectStore: () => state,
}));
vi.mock('../../stores/terminalStore', () => ({
  useTerminalStore: (select: (s: { terminalAccess: null }) => unknown) => select({ terminalAccess: null }),
}));
vi.mock('../../components/ConnectionStatusIndicator', () => ({ ConnectionStatusIndicator: () => null }));
vi.mock('../../components/LayoutToggleButton', () => ({ LayoutToggleButton: () => null }));
vi.mock('../../components/BrandLogo', () => ({ BrandLogo: () => null }));
vi.mock('../../components/representative/HamiNewsBar', () => ({
  HamiNewsBar: ({ projectSlug }: { projectSlug: string }) => <div data-testid="hami-news-bar" data-slug={projectSlug} />,
}));

import { ProjectTabLayout } from '../ProjectTabLayout';
import { usePreferencesStore } from '../../stores/preferencesStore';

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
          <Route path="files" element={<div data-testid="files-page" />} />
          <Route path="decisions" element={<div data-testid="decisions-page" />} />
          <Route path="unread" element={<div data-testid="unread-page" />} />
          <Route path="runs" element={<div data-testid="runs-page" />} />
          <Route path="runner" element={<div data-testid="runner-hub-page" />} />
          <Route path="runner/:instanceId" element={<div data-testid="runner-detail-page" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe('ProjectTabLayout — Hami (BS-45)', () => {
  beforeEach(() => {
    state.projects = [residence, ordinary];
    usePreferencesStore.setState({ preferences: {} });
  });

  it('shows the Hami header with no tabs and no folder name or path', () => {
    renderAt('/project/res/sessions');
    expect(screen.getByTestId('hami-header')).toBeInTheDocument();
    expect(screen.getByTestId('hami-header-name')).toHaveTextContent('Hami');
    expect(screen.getByTestId('hami-header-name')).toHaveTextContent('Hammoc 비서');
    expect(screen.getByTestId('hami-line')).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: '프로젝트 탭' })).not.toBeInTheDocument();
    expect(screen.queryByText('representative')).not.toBeInTheDocument();
    expect(screen.queryByText(residence.originalPath)).not.toBeInTheDocument();
    expect(screen.getByTestId('sessions-page')).toBeInTheDocument();
  });

  it.each(['/project/res', '/project/res/board', '/project/res/files'])('redirects %s to the conversation list', (path) => {
    renderAt(path);
    expect(screen.getByTestId('sessions-page')).toBeInTheDocument();
  });

  it('opens a runner instance detail page — a runner launched there has its group card in the list (RU-09.2.1 v2 #14)', () => {
    renderAt('/project/res/runner/inst-1');
    expect(screen.getByTestId('runner-detail-page')).toBeInTheDocument();
    expect(screen.getByTestId('hami-header')).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: '프로젝트 탭' })).not.toBeInTheDocument();
  });

  it('still sends the runner hub to the conversation list', () => {
    renderAt('/project/res/runner');
    expect(screen.getByTestId('sessions-page')).toBeInTheDocument();
  });

  it('back goes to the project list', () => {
    renderAt('/project/res/sessions');
    fireEvent.click(screen.getByRole('button', { name: '프로젝트 리스트로 이동' }));
    expect(screen.getByTestId('project-list')).toBeInTheDocument();
  });

  it('the name opens the rename dialog and shows a renamed name', () => {
    usePreferencesStore.setState({ preferences: { assistantName: '준' } });
    renderAt('/project/res/sessions');
    expect(screen.getByTestId('hami-header-name')).toHaveTextContent('준');
    fireEvent.click(screen.getByTestId('hami-header-name'));
    expect(screen.getByTestId('hami-settings-dialog')).toBeInTheDocument();
  });

  it('an ordinary project keeps its tabs, folder name and sub-pages', () => {
    renderAt('/project/proj/board');
    expect(screen.queryByTestId('hami-header')).not.toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: '프로젝트 탭' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'proj' })).toBeInTheDocument();
    expect(screen.getByTestId('board-page')).toBeInTheDocument();
  });

  it('holds identity and tabs back until the project list arrives', () => {
    state.projects = [];
    renderAt('/project/res/sessions');
    expect(screen.queryByRole('navigation', { name: '프로젝트 탭' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'res' })).not.toBeInTheDocument();
  });

  it('a residence made after this browser read the list is re-read, not shown as a project (RU-09.2.1 v2 #13)', async () => {
    // The list was read before another device opened Hami for the first time.
    state.projects = [ordinary];
    state.fetchProjects.mockClear();
    state.fetchProjects.mockImplementationOnce(async () => { state.projects = [residence, ordinary]; });
    renderAt('/project/res/runs');

    // Held back while the re-read is out — no tab bar, no bounce to the overview.
    expect(screen.queryByRole('navigation', { name: '프로젝트 탭' })).not.toBeInTheDocument();
    expect(await screen.findByTestId('hami-header')).toBeInTheDocument();
    expect(screen.getByTestId('runs-page')).toBeInTheDocument();
    expect(state.fetchProjects).toHaveBeenCalledTimes(1);
  });

  describe('Story 63.3 — news bar and news pages', () => {
    it.each([
      ['/project/res/sessions', 'sessions-page'],
      ['/project/res/decisions', 'decisions-page'],
      ['/project/res/unread', 'unread-page'],
      // 2026-10-21: every project's runs, beside the news pages.
      ['/project/res/runs', 'runs-page'],
    ])('the residence at %s keeps its page under the Hami header and the news bar', (path, page) => {
      renderAt(path);
      expect(screen.getByTestId(page)).toBeInTheDocument();
      expect(screen.getByTestId('hami-header')).toBeInTheDocument();
      expect(screen.getByTestId('hami-news-bar')).toHaveAttribute('data-slug', 'res');
      // Right under the header, above the app-wide banners and the content.
      expect(screen.getByTestId('hami-header').nextElementSibling).toBe(screen.getByTestId('hami-news-bar'));
    });

    it.each(['/project/proj/decisions', '/project/proj/unread', '/project/proj/runs'])('another project at %s goes to its overview, with no news bar', (path) => {
      renderAt(path);
      expect(screen.getByTestId('overview-page')).toBeInTheDocument();
      expect(screen.queryByTestId('hami-news-bar')).not.toBeInTheDocument();
    });

    it('a news page opened by address stays put while the project list is still on its way', async () => {
      state.projects = [];
      state.fetchProjects.mockImplementationOnce(async () => { state.projects = [residence, ordinary]; });
      renderAt('/project/res/unread');
      expect(screen.getByTestId('unread-page')).toBeInTheDocument();
      // The list arrives (the layout re-renders when its fetch settles).
      expect(await screen.findByTestId('hami-news-bar')).toBeInTheDocument();
      expect(screen.getByTestId('unread-page')).toBeInTheDocument();
    });

    it('with the assistant off, the news pages go back to the project list', () => {
      usePreferencesStore.setState({ preferences: { assistantEnabled: false } });
      renderAt('/project/res/decisions');
      expect(screen.getByTestId('project-list')).toBeInTheDocument();
    });
  });
});
