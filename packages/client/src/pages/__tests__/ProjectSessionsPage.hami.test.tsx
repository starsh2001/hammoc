/**
 * BS-45 — the Hami conversation list: a large "new conversation" card heads the
 * list (Story 63.3: the summary chips moved to the layout's Hami news bar), the toolbar's own new-session button is
 * gone, and the card opens a new conversation. An ordinary project's list is
 * unchanged.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { ProjectInfo, RepresentativeSummary } from '@hammoc/shared';

const { listMock, summaryState, emitMock } = vi.hoisted(() => ({
  listMock: vi.fn(),
  summaryState: { value: undefined as RepresentativeSummary | undefined },
  emitMock: vi.fn(),
}));

vi.mock('../../services/socket', () => ({
  getSocket: () => ({ connected: true, on: vi.fn(), off: vi.fn(), emit: emitMock }),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
}));
vi.mock('../../services/api/sessions', () => ({
  sessionsApi: { list: listMock },
}));
vi.mock('../../hooks/useRepresentativeSummary', () => ({
  useRepresentativeSummary: () => summaryState.value,
}));
vi.mock('../../utils/uuid', () => ({ generateUUID: () => 'new-uuid' }));

import { ProjectSessionsPage } from '../ProjectSessionsPage';
import { useSessionStore } from '../../stores/sessionStore';
import { useProjectStore } from '../../stores/projectStore';

const residence = { projectSlug: 'res', originalPath: '/home/me/.hammoc/representative', isRepresentativeResidence: true } as ProjectInfo;
const ordinary = { projectSlug: 'p1', originalPath: '/work/p1' } as ProjectInfo;

function renderAt(slug: string) {
  return render(
    <MemoryRouter initialEntries={[`/project/${slug}/sessions`]}>
      <Routes>
        <Route path="/project/:projectSlug/sessions" element={<ProjectSessionsPage />} />
        <Route path="/project/:projectSlug/session/:sessionId" element={<div data-testid="chat-page" />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ProjectSessionsPage — Hami (BS-45)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listMock.mockResolvedValue({ sessions: [], hasMore: false, total: 0 });
    summaryState.value = undefined;
    useProjectStore.setState({ projects: [residence, ordinary] });
    useSessionStore.setState({
      sessions: [],
      currentProjectSlug: null,
      hasMore: false,
      isLoading: false,
      isLoadingMore: false,
      searchQuery: '',
    });
  });

  it('heads the residence list with the new-conversation card — no summary chips — without the toolbar button', () => {
    summaryState.value = { decisions: 2, inProgress: 0, unread: 0 };
    renderAt('res');
    expect(screen.getByTestId('hami-sessions-intro')).toBeInTheDocument();
    expect(screen.queryByTestId('hami-summary-chips')).not.toBeInTheDocument();
    expect(screen.getByTestId('hami-new-conversation')).toHaveTextContent('새 대화 시작');
    expect(screen.queryByRole('button', { name: '새 세션' })).not.toBeInTheDocument();
    // The news bar above joins the dashboard room — the list itself no longer does.
    expect(emitMock).not.toHaveBeenCalledWith('dashboard:subscribe');
  });

  // 2026-10-21: Hami's list is as wide as any session list (the layout's Narrow / Wide).
  it('does not squeeze the residence list into a narrow column', () => {
    const { container } = renderAt('res');
    expect(container.querySelector('.max-w-3xl')).toBeNull();
  });

  it('the card opens a new conversation', () => {
    renderAt('res');
    fireEvent.click(screen.getByTestId('hami-new-conversation'));
    expect(screen.getByTestId('chat-page')).toBeInTheDocument();
  });

  it('leaves an ordinary project list as it was', () => {
    renderAt('p1');
    expect(screen.queryByTestId('hami-sessions-intro')).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /새 세션/ }).length).toBeGreaterThan(0);
  });
});
