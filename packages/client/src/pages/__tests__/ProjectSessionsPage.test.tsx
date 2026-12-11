/**
 * ProjectSessionsPage — "load more" while a page translator rewrites the page
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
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

const page = (from: number) =>
  Array.from({ length: 20 }, (_, i) => ({
    sessionId: `s-${from + i}`,
    firstPrompt: `prompt ${from + i}`,
    messageCount: 1,
    created: '2026-10-01T00:00:00Z',
    modified: '2026-10-01T00:00:00Z',
  }));

// What Chrome's page translator does: the text node leaves the DOM and a
// <font> wrapper with the translated text takes its place.
function translateText(root: Element, text: string) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeValue === text) {
      const font = document.createElement('font');
      font.textContent = text;
      (node as Text).replaceWith(font);
      return;
    }
  }
  throw new Error(`text "${text}" not found`);
}

describe('ProjectSessionsPage', () => {
  beforeEach(() => {
    listMock.mockReset();
    useSessionStore.setState({
      sessions: [],
      currentProjectSlug: null,
      hasMore: false,
      isLoading: false,
      isLoadingMore: false,
      searchQuery: '',
    });
  });

  it('loads the next page even after a translator rewrote the loading label', async () => {
    listMock.mockResolvedValueOnce({ sessions: page(0), hasMore: true, total: 40 });
    render(
      <MemoryRouter initialEntries={['/project/p1/sessions']}>
        <Routes>
          <Route path="/project/:projectSlug/sessions" element={<ProjectSessionsPage />} />
        </Routes>
      </MemoryRouter>,
    );
    const button = await screen.findByTestId('load-more-sessions');

    let respond!: (value: unknown) => void;
    listMock.mockReturnValueOnce(new Promise((resolve) => { respond = resolve; }));
    fireEvent.click(button);
    translateText(button, '불러오는 중...');

    await act(async () => {
      respond({ sessions: page(20), hasMore: true, total: 40 });
    });

    expect(screen.getByTestId('load-more-sessions')).toHaveTextContent('더 보기');
    expect(screen.getAllByText(/^prompt \d+$/)).toHaveLength(40);
  });

  // RU-13.2 v2 verify18 (kept by verify27 — owner answer Q52 took the 44px rule back, not
  // this): with "delete empty sessions" shown, a long "New session" translation (es) pushed
  // the toolbar 1px past a 360px phone even before the touch rule. The cluster and the
  // button may shrink below their content and the label truncates, so only the label gives
  // way. jsdom does not lay out — the classes are asserted; Z-layout measures the row.
  it('the "New session" label is what gives way when the toolbar is short of room', async () => {
    listMock.mockResolvedValueOnce({ sessions: page(0), hasMore: false, total: 20 });
    render(
      <MemoryRouter initialEntries={['/project/p1/sessions']}>
        <Routes>
          <Route path="/project/:projectSlug/sessions" element={<ProjectSessionsPage />} />
        </Routes>
      </MemoryRouter>,
    );
    const button = await screen.findByTestId('session-new');
    expect(button).toHaveClass('min-w-0');
    expect(button.parentElement).toHaveClass('min-w-0');
    const label = button.querySelector('span');
    expect(label).toHaveClass('min-w-0', 'truncate');
  });
});
