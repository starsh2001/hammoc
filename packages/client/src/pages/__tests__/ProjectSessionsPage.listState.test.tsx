/**
 * Story 66.4 (AC 1, 4) — the session list says where the list shown stands, in its toolbar: a
 * failed re-read keeps the rows (the error block is for an empty list only), a slow re-read dims
 * the rows after a moment, and a stored copy is marked offline. A search keeps its own display.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const { listMock } = vi.hoisted(() => ({ listMock: vi.fn() }));

vi.mock('../../services/socket', () => ({
  getSocket: () => ({ on: vi.fn(), off: vi.fn() }),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
}));

vi.mock('../../services/api/sessions', () => ({
  sessionsApi: { list: listMock },
}));

import { ProjectSessionsPage } from '../ProjectSessionsPage';
import { useSessionStore } from '../../stores/sessionStore';
import { ApiError } from '../../services/api/client';

const NOW = new Date('2026-12-31T09:00:00Z').getTime();
const rows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    sessionId: `s-${i}`,
    firstPrompt: `prompt ${i}`,
    messageCount: 1,
    created: '2026-12-30T00:00:00Z',
    modified: '2026-12-30T00:00:00Z',
  }));

const renderPage = () =>
  render(
    <MemoryRouter initialEntries={['/project/p1/sessions']}>
      <Routes>
        <Route path="/project/:projectSlug/sessions" element={<ProjectSessionsPage />} />
      </Routes>
    </MemoryRouter>,
  );

/** Settle the mount's read (its promise and the renders it triggers). */
const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

describe('ProjectSessionsPage — list states (Story 66.4)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(NOW);
    listMock.mockReset();
    useSessionStore.setState({
      sessions: [], currentProjectSlug: null, hasMore: false, isLoading: false, isLoadingMore: false,
      isRefreshing: false, error: null, errorType: 'none', searchQuery: '', listSource: null, _lastFetchedAt: 0,
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a failed re-read with rows: the rows stay, the toolbar says when the list was last confirmed — no error block', async () => {
    useSessionStore.setState({ sessions: rows(3), currentProjectSlug: 'p1', listSource: { origin: 'server', asOf: NOW - 60_000 } });
    listMock.mockRejectedValue(new ApiError(503, 'X', 'down'));
    renderPage();
    await settle();
    expect(screen.getAllByText(/^prompt \d+$/)).toHaveLength(3);
    expect(screen.queryByTestId('session-list-error')).toBeNull();
    expect(screen.getByTestId('list-state')).toHaveAttribute('data-list-state', 'failed');
  });

  it('a failed read with no rows: the error block, as before', async () => {
    listMock.mockRejectedValue(new ApiError(503, 'X', 'down'));
    renderPage();
    await settle();
    expect(screen.getByTestId('session-list-error')).toBeInTheDocument();
    expect(screen.queryByTestId('list-state')).toBeNull();
  });

  it('a slow re-read dims the rows after a moment, and the toolbar says how old they are', async () => {
    useSessionStore.setState({ sessions: rows(2), currentProjectSlug: 'p1', listSource: { origin: 'server', asOf: NOW - 20_000 } });
    listMock.mockReturnValue(new Promise(() => {}));
    renderPage();
    await settle();
    expect(screen.getByTestId('session-list-rows').className).not.toContain('opacity-60');
    expect(screen.getByTestId('list-state')).toHaveAttribute('data-list-state', 'spin');
    act(() => { vi.advanceTimersByTime(300); });
    expect(screen.getByTestId('session-list-rows').className).toContain('opacity-60');
    expect(screen.getByTestId('list-state').textContent).not.toBe('');
  });

  it('nothing drawn and the read slow: the stored copy is drawn, marked offline, and not dimmed', async () => {
    let answer!: (v: unknown) => void;
    listMock.mockImplementation((_slug: string, options?: { read?: { onCopy?: (d: unknown, s: unknown) => void } }) => {
      setTimeout(() => options?.read?.onCopy?.({ sessions: rows(2), total: 2, hasMore: false }, { origin: 'copy', asOf: NOW - 120_000 }), 4000);
      return new Promise((resolve) => { answer = resolve; });
    });
    renderPage();
    await settle();
    act(() => { vi.advanceTimersByTime(4000); });
    expect(screen.getAllByText(/^prompt \d+$/)).toHaveLength(2);
    expect(screen.getByTestId('list-state')).toHaveAttribute('data-list-state', 'spin');
    expect(screen.getByTestId('list-state').textContent).not.toBe('');
    expect(screen.getByTestId('session-list-rows').className).not.toContain('opacity-60');
    await act(async () => { answer({ sessions: rows(3), total: 3, hasMore: false }); });
    expect(screen.getAllByText(/^prompt \d+$/)).toHaveLength(3);
    expect(screen.queryByTestId('list-state')).toBeNull();
  });

  it('a search keeps its own display: no list state in the toolbar', async () => {
    listMock.mockResolvedValue({ sessions: rows(1), total: 1, hasMore: false });
    renderPage();
    await settle();
    act(() => { useSessionStore.setState({ searchQuery: 'find', isRefreshing: true, error: 'x', listSource: { origin: 'server', asOf: NOW - 60_000 } }); });
    expect(screen.queryByTestId('list-state')).toBeNull();
  });
});
