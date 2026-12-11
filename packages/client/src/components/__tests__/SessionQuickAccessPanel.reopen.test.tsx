/**
 * RU-09.2.1 v2 #12 — the quick access panel against the real session store: a search, a
 * close and a quick reopen show the plain list again, not the last search's results.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';

const { listMock } = vi.hoisted(() => ({ listMock: vi.fn() }));

vi.mock('../../services/api/sessions', () => ({
  sessionsApi: { list: listMock },
}));

import { SessionQuickAccessPanel } from '../SessionQuickAccessPanel';
import { useSessionStore } from '../../stores/sessionStore';

const row = (sessionId: string) => ({
  sessionId,
  firstPrompt: `prompt ${sessionId}`,
  messageCount: 1,
  created: '2026-10-01T00:00:00Z',
  modified: '2026-10-01T00:00:00Z',
});

const plain = { sessions: [row('a'), row('b'), row('c')], hasMore: false, total: 3 };
const found = { sessions: [row('b')], hasMore: false, total: 1 };

describe('SessionQuickAccessPanel reopen (RU-09.2.1 v2 #12)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    listMock.mockReset();
    listMock.mockImplementation(async (_slug: string, opts: { query?: string }) => (opts.query ? found : plain));
    useSessionStore.setState({ sessions: [], currentProjectSlug: null, searchQuery: '', error: null, _lastFetchedAt: 0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows the plain list again when reopened right after a search', async () => {
    const props = { projectSlug: 'p1', onSelectSession: vi.fn() };
    const first = render(<SessionQuickAccessPanel {...props} />);
    await act(async () => {});
    expect(screen.getByText('prompt c')).toBeInTheDocument();

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'b' } });
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(screen.queryByText('prompt c')).not.toBeInTheDocument();

    first.unmount();
    render(<SessionQuickAccessPanel {...props} />);
    await act(async () => {});

    expect(screen.getByText('prompt c')).toBeInTheDocument();
  });
});
