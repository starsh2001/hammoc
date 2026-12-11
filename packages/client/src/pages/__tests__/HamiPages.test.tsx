/**
 * Story 63.3 — the residence's news pages: a title over their list, and back
 * returning to the previous screen inside the app, or to the Hami conversation
 * list when the page was opened by address.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate, useParams } from 'react-router-dom';

vi.mock('../../components/representative/HamiDecisionsList', () => ({
  HamiDecisionsList: () => <div data-testid="decisions-list-mount" />,
}));
const seed = { text: '@web "Fix" 대화(세션 s-1)에 이어서: ', mentions: [{ slug: 'slug-web', name: 'web' }] };
vi.mock('../../components/representative/HamiUnreadList', () => ({
  HamiUnreadList: ({ onHandOff }: { onHandOff?: (s: typeof seed) => void }) => (
    <div data-testid="unread-list-mount">
      <button data-testid="hand-off" onClick={() => onHandOff?.(seed)}>hand off</button>
    </div>
  ),
}));
vi.mock('../../components/representative/HamiRunsList', () => ({
  HamiRunsList: () => <div data-testid="runs-list-mount" />,
}));
vi.mock('../../utils/uuid', () => ({ generateUUID: () => 'new-uuid' }));

import { HamiDecisionsPage, HamiRunsPage, HamiUnreadPage } from '../HamiPages';
import { useChatStore } from '../../stores/chatStore';

function ChatStub() {
  const navigate = useNavigate();
  const { projectSlug, sessionId } = useParams();
  return <button data-testid="chat-page" data-at={`${projectSlug}/${sessionId}`} onClick={() => navigate('/project/res/unread')}>chat</button>;
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/project/:projectSlug/sessions" element={<div data-testid="sessions-page" />} />
        <Route path="/project/:projectSlug/session/:sessionId" element={<ChatStub />} />
        <Route path="/project/:projectSlug/decisions" element={<HamiDecisionsPage />} />
        <Route path="/project/:projectSlug/unread" element={<HamiUnreadPage />} />
        <Route path="/project/:projectSlug/runs" element={<HamiRunsPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('Hami news pages', () => {
  it('frame their list under a title', () => {
    renderAt('/project/res/decisions');
    expect(screen.getByRole('heading', { name: '선택 대기' })).toBeInTheDocument();
    expect(screen.getByTestId('decisions-list-mount')).toBeInTheDocument();
  });

  it('the runs page (2026-10-21) frames the runs list the same way', () => {
    renderAt('/project/res/runs');
    expect(screen.getByRole('heading', { name: '러너' })).toBeInTheDocument();
    expect(screen.getByTestId('runs-list-mount')).toBeInTheDocument();
    // As wide as any project page — the layout's Narrow / Wide, no column of its own.
    expect(screen.getByTestId('hami-runs-page')).not.toHaveClass('max-w-3xl');
    fireEvent.click(screen.getByRole('button', { name: '뒤로 가기' }));
    expect(screen.getByTestId('sessions-page')).toBeInTheDocument();
  });

  it('back from a page opened by address goes to the Hami conversation list', () => {
    renderAt('/project/res/unread');
    expect(screen.getByRole('heading', { name: '안 읽음' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '뒤로 가기' }));
    expect(screen.getByTestId('sessions-page')).toBeInTheDocument();
  });

  it('back from a page reached inside the app returns to the previous screen', () => {
    renderAt('/project/res/session/s1');
    fireEvent.click(screen.getByTestId('chat-page'));
    expect(screen.getByTestId('unread-list-mount')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '뒤로 가기' }));
    expect(screen.getByTestId('chat-page')).toBeInTheDocument();
  });

  it('hands a finished item to a new Hami conversation with its input filled (Story 63.4)', () => {
    useChatStore.setState({ inputRestore: null });
    renderAt('/project/res/unread');
    fireEvent.click(screen.getByTestId('hand-off'));
    expect(useChatStore.getState().inputRestore).toMatchObject({ text: seed.text, mentions: seed.mentions, replace: true });
    expect(screen.getByTestId('chat-page')).toHaveAttribute('data-at', 'res/new-uuid');
  });
});
