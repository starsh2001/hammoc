/**
 * Story 63.5 — Hami's tab content: the branches (notifications · runs — 2026-12-23) with
 * the summary's counts, the Hami pages' own lists (answering a card, reading nothing by being on screen), the
 * input (`@` chips, the reference line, Enter rules, IME), a background send with its
 * confirmation and errors, the unsent text kept across a remount, the hand-off filling
 * this input (no move), and the moves that close a covering frame.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { PendingDecision, ProjectInfo, RepresentativeNewsItem } from '@hammoc/shared';

const { listeners, mockSocket, api, mockOpenHami } = vi.hoisted(() => {
  const listeners = new Map<string, Set<(data?: unknown) => void>>();
  return {
    listeners,
    mockSocket: {
      connected: true,
      emit: vi.fn(),
      on: vi.fn((event: string, fn: (data?: unknown) => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(fn);
      }),
      off: vi.fn((event: string, fn: (data?: unknown) => void) => { listeners.get(event)?.delete(fn); }),
    },
    api: { summary: vi.fn(), news: vi.fn(), newsPreview: vi.fn(), newsRead: vi.fn(), startConversation: vi.fn(), listRuns: vi.fn() },
    mockOpenHami: vi.fn(),
  };
});
vi.mock('../../../services/socket', () => ({ getSocket: () => mockSocket }));
vi.mock('../../../services/api/representative', () => ({ representativeApi: api }));
vi.mock('../../../services/api/scriptRunner', () => ({ scriptRunnerApi: { listRuns: api.listRuns } }));
vi.mock('../../../utils/formatters', () => ({ formatRelativeTime: () => '방금 전' }));
vi.mock('../../../hooks/useOpenHami', () => ({ useOpenHami: () => ({ open: mockOpenHami, opening: false }) }));
vi.mock('../../LazyDiffViewer', () => ({ LazyDiffViewer: () => <div /> }));

import { HamiTabContent } from '../HamiTabContent';
import { useHamiTabStore } from '../../../stores/hamiTabStore';
import { useProjectStore } from '../../../stores/projectStore';
import { usePreferencesStore } from '../../../stores/preferencesStore';
import { ApiError } from '../../../services/api/client';

const emit = (event: string, data?: unknown) => act(() => { listeners.get(event)?.forEach((fn) => fn(data)); });
const project = (slug: string, path: string, extra: Partial<ProjectInfo> = {}) => ({ projectSlug: slug, originalPath: path, ...extra }) as ProjectInfo;
const newsItem = (id: string, extra: Partial<RepresentativeNewsItem> = {}): RepresentativeNewsItem =>
  ({ id, kind: 'conversation', projectSlug: 'p1', at: 7, title: `title ${id}`, sessionId: `s-${id}`, outcome: 'success', ...extra });
const decision = (requestId: string): PendingDecision => ({ requestId,
  projectSlug: 'p1', sessionId: 'sess-b', interactionType: 'permission', toolName: 'Bash', requestedAt: Date.now() - 1000, provider: 'claude',
  request: { id: requestId, sessionId: 'sess-b', toolCall: { id: requestId, name: 'Bash', input: { command: 'ls' } }, requiresApproval: true },
});

const onNavigate = vi.fn();
function renderTab(overlay = false) {
  return render(
    <MemoryRouter initialEntries={['/project/p1/session/here']}>
      <Routes>
        <Route path="/project/p1/session/here" element={<HamiTabContent overlay={overlay} onNavigate={onNavigate} />} />
        <Route path="/project/:slug/session/:id" element={<div data-testid="chat-page" />} />
      </Routes>
    </MemoryRouter>,
  );
}
const input = () => screen.getByTestId('hami-tab-input') as HTMLTextAreaElement;
const type = (value: string) => {
  fireEvent.change(input(), { target: { value, selectionStart: value.length, selectionEnd: value.length } });
  act(() => { input().setSelectionRange(value.length, value.length); fireEvent.select(input()); });
};

describe('HamiTabContent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listeners.clear();
    mockSocket.connected = true;
    api.summary.mockResolvedValue({ decisions: 2, inProgress: 0, unread: 3 });
    api.news.mockResolvedValue({ items: [newsItem('ok')], omitted: 0, asOf: 100 });
    api.newsPreview.mockResolvedValue({ text: 'the last answer', truncated: false });
    api.newsRead.mockResolvedValue({ read: ['ok'], refused: [] });
    usePreferencesStore.setState({ preferences: {}, loaded: true });
    useProjectStore.setState({
      projects: [project('p1', 'C:/work/billing-app'), project('res', 'C:/h/.hammoc/representative', { isRepresentativeResidence: true })],
      isLoading: false,
    });
    useHamiTabStore.setState({ branch: 'notifications', draft: '', draftMentions: [], draftSending: false, focusPending: false, raised: false });
  });

  it('#1 the branches show the summary counts — notifications = decisions + unread; a branch at 0 can still be picked', async () => {
    api.summary.mockResolvedValue({ decisions: 2, inProgress: 0, unread: 3 });
    api.listRuns.mockResolvedValue({ stopped: [], running: [], ended: [], endedOmitted: 0 });
    renderTab();
    await waitFor(() => expect(screen.getByTestId('hami-tab-count-notifications')).toHaveTextContent('5'));
    expect(screen.getByTestId('hami-tab-count-runs')).toHaveTextContent('0');
    expect(screen.queryByTestId('hami-tab-branch-decisions')).not.toBeInTheDocument();
    expect(screen.queryByTestId('hami-tab-branch-unread')).not.toBeInTheDocument();
    expect(screen.getByTestId('hami-tab-branch-notifications')).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByTestId('hami-tab-branch-runs'));
    expect(screen.getByTestId('hami-tab-branch-runs')).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByTestId('hami-tab-branch-notifications'));
    expect(screen.getByTestId('hami-tab-branch-notifications')).toHaveAttribute('aria-selected', 'true');
    expect(useHamiTabStore.getState().branch).toBe('notifications');
  });

  it('says "replying" with moving dots while one of Hami\'s conversations is working, live from the summary', async () => {
    api.summary.mockResolvedValue({ decisions: 0, inProgress: 0, unread: 0, conversationsByProject: {} });
    api.listRuns.mockResolvedValue({ stopped: [], running: [], ended: [], endedOmitted: 0 });
    renderTab();
    await waitFor(() => expect(api.summary).toHaveBeenCalled());
    expect(screen.queryByTestId('hami-tab-working')).not.toBeInTheDocument();
    emit('representative:summary', { decisions: 0, inProgress: 1, unread: 0, conversationsByProject: { res: 1 } });
    expect(screen.getByTestId('hami-tab-working')).toHaveTextContent('Hami 응답 중');
    emit('representative:summary', { decisions: 0, inProgress: 1, unread: 0, conversationsByProject: { p1: 1 } });
    expect(screen.queryByTestId('hami-tab-working')).not.toBeInTheDocument();
  });

  it('the runs branch (2026-10-21) counts the runs and holds the runs list — a row moves and calls onNavigate', async () => {
    api.summary.mockResolvedValue({ decisions: 0, inProgress: 0, unread: 0, runs: { running: 1, paused: 1, errors: 0 } });
    api.listRuns.mockResolvedValue({
      stopped: [{ projectSlug: 'p1', instanceId: 'held', scriptName: null, displayName: 'bmad-auto #2', createdAt: '2026-10-21T00:00:00Z', state: 'paused' }],
      running: [],
      ended: [],
      endedOmitted: 0,
    });
    renderTab();
    await waitFor(() => expect(screen.getByTestId('hami-tab-count-runs')).toHaveTextContent('2'));
    expect(screen.getByTestId('hami-tab-branch-runs')).toHaveTextContent('러너');
    fireEvent.click(screen.getByTestId('hami-tab-branch-runs'));
    expect(useHamiTabStore.getState().branch).toBe('runs');
    const row = await screen.findByTestId('hami-runs-row');
    expect(within(row).getByTestId('hami-runs-project')).toHaveTextContent('billing-app');
    fireEvent.click(row);
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it('#2 the notifications branch holds the waiting cards — collapsed; details answer with decisions:respond', async () => {
    renderTab();
    emit('decisions:list', { items: [decision('r1')], omitted: 0 });
    const row = await screen.findByTestId('decision-item');
    expect(screen.queryByLabelText('승인')).not.toBeInTheDocument();
    fireEvent.click(within(row).getByTestId('hami-notification-details'));
    await userEvent.click(screen.getByLabelText('승인'));
    expect(mockSocket.emit).toHaveBeenCalledWith('decisions:respond', expect.objectContaining({ sessionId: 'sess-b', requestId: 'r1', approved: true }), expect.any(Function));
  });

  it('#2b tapping a notification goes to its conversation, reads news, and calls onNavigate', async () => {
    renderTab();
    const row = await screen.findByTestId('hami-unread-item');
    await act(async () => { fireEvent.click(within(row).getByTestId('hami-notification-open')); });
    expect(api.newsRead).toHaveBeenCalledWith({ items: [{ id: 'ok', at: 7 }] });
    expect(screen.getByTestId('chat-page')).toBeInTheDocument();
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it('#3 the notifications branch on screen through several updates reads nothing', async () => {
    renderTab();
    await screen.findByTestId('hami-unread-item');
    emit('representative:summary', { decisions: 2, inProgress: 0, unread: 3 });
    emit('representative:summary', { decisions: 2, inProgress: 0, unread: 3 });
    await waitFor(() => expect(api.news.mock.calls.length).toBeGreaterThanOrEqual(3));
    expect(api.newsRead).not.toHaveBeenCalled();
  });

  it('#4 `@` → pick → send: the new API gets the text with the reference line; success clears and confirms', async () => {
    api.startConversation.mockResolvedValue({ projectSlug: 'res', sessionId: 'new-1', created: false });
    renderTab();
    type('look at @bil');
    const palette = await screen.findByTestId('project-mention-palette');
    expect(palette).toHaveAttribute('data-placement', 'above');
    fireEvent.click(within(palette).getByText('billing-app'));
    expect(input().value).toBe('look at @billing-app ');
    expect(screen.getByTestId('project-mention-chips')).toHaveTextContent('billing-app');
    await act(async () => { fireEvent.click(screen.getByTestId('hami-tab-send')); });
    expect(api.startConversation).toHaveBeenCalledWith(expect.stringMatching(/^look at @billing-app\s*\n+.*billing-app/s));
    expect(input().value).toBe('');
    expect(screen.queryByTestId('project-mention-chips')).not.toBeInTheDocument();
    expect(screen.getByTestId('hami-tab-sent')).toHaveTextContent('Hami에게 맡겼어요');
    // [View conversation] goes to the new conversation and closes a covering frame
    await act(async () => { fireEvent.click(screen.getByTestId('hami-tab-view-sent')); });
    expect(screen.getByTestId('chat-page')).toBeInTheDocument();
    expect(onNavigate).toHaveBeenCalled();
  });

  it('#4b a send that made the residence re-reads the project list before going there', async () => {
    const fetchProjects = vi.fn().mockResolvedValue(undefined);
    useProjectStore.setState({ fetchProjects });
    api.startConversation.mockResolvedValue({ projectSlug: 'res', sessionId: 'new-1', created: true });
    renderTab();
    type('hello');
    await act(async () => { fireEvent.click(screen.getByTestId('hami-tab-send')); });
    await act(async () => { fireEvent.click(screen.getByTestId('hami-tab-view-sent')); });
    expect(fetchProjects).toHaveBeenCalledTimes(1);
  });

  it.each([
    [new ApiError(403, 'REPRESENTATIVE_DISABLED', 'x'), '비서가 꺼져 있습니다'],
    [new ApiError(409, 'PROJECT_RELOCATING', 'x'), '옮기는 중'],
    [new ApiError(502, 'REPRESENTATIVE_START_FAILED', 'x'), '대화를 시작하지 못했습니다'],
    [new TypeError('network'), '보내지 못했습니다'],
  ])('#5 a failed send (%s) keeps the text and chips and says why', async (err, line) => {
    api.startConversation.mockRejectedValue(err);
    renderTab();
    type('look at @bil');
    fireEvent.click(within(await screen.findByTestId('project-mention-palette')).getByText('billing-app'));
    await act(async () => { fireEvent.click(screen.getByTestId('hami-tab-send')); });
    expect(screen.getByTestId('hami-tab-send-error')).toHaveTextContent(line);
    expect(input().value).toBe('look at @billing-app ');
    expect(screen.getByTestId('project-mention-chips')).toBeInTheDocument();
  });

  it('#6 empty or blank text cannot be sent', () => {
    renderTab();
    expect(screen.getByTestId('hami-tab-send')).toBeDisabled();
    type('   \n ');
    expect(screen.getByTestId('hami-tab-send')).toBeDisabled();
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(api.startConversation).not.toHaveBeenCalled();
  });

  it('#7 computer: Enter sends, Shift+Enter does not, nor Enter while composing', async () => {
    api.startConversation.mockResolvedValue({ projectSlug: 'res', sessionId: 'n', created: false });
    renderTab();
    type('hi');
    fireEvent.keyDown(input(), { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(input(), { key: 'Enter', isComposing: true });
    expect(api.startConversation).not.toHaveBeenCalled();
    await act(async () => { fireEvent.keyDown(input(), { key: 'Enter' }); });
    expect(api.startConversation).toHaveBeenCalledWith('hi');
  });

  it('#7b touch device: Enter is a line break', () => {
    const original = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((q: string) => ({ matches: q === '(pointer: coarse)', media: q, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    try {
      renderTab(true);
      type('hi');
      fireEvent.keyDown(input(), { key: 'Enter' });
      expect(api.startConversation).not.toHaveBeenCalled();
    } finally {
      window.matchMedia = original;
    }
  });

  it('#8 the unsent text and chips survive the content going away and coming back', async () => {
    const first = renderTab();
    type('look at @bil');
    fireEvent.click(within(await screen.findByTestId('project-mention-palette')).getByText('billing-app'));
    first.unmount();
    renderTab();
    expect(input().value).toBe('look at @billing-app ');
    await waitFor(() => expect(screen.getByTestId('project-mention-chips')).toHaveTextContent('billing-app'));
  });

  // RU-03.2.2 v2 #4: the send in flight lived only in the input that went away.
  it('#8b a send still in flight when the content went away holds the input that comes back, and spares a newer draft', async () => {
    let finish!: (value: { projectSlug: string; sessionId: string; created: boolean }) => void;
    api.startConversation.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const first = renderTab();
    type('job A');
    await act(async () => { fireEvent.click(screen.getByTestId('hami-tab-send')); });
    first.unmount();
    renderTab();
    expect(input().value).toBe('job A');
    expect(input()).toBeDisabled();
    expect(screen.getByTestId('hami-tab-send')).toBeDisabled();
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(api.startConversation).toHaveBeenCalledTimes(1);
    // Another frame replaced the shared draft meanwhile: A's success must not wipe it.
    act(() => useHamiTabStore.getState().setDraft('job B'));
    await act(async () => { finish({ projectSlug: 'res', sessionId: 'new-a', created: false }); });
    expect(useHamiTabStore.getState().draft).toBe('job B');
    expect(input().value).toBe('job B');
    expect(input()).not.toBeDisabled();
  });

  it('#9 [Hand to Hami] fills this input (text replaced, chip), focuses it — no move, no read', async () => {
    useHamiTabStore.setState({ draft: 'old text' });
    renderTab();
    await screen.findByTestId('hami-unread-item');
    await act(async () => { fireEvent.click(within(screen.getByTestId('hami-unread-item')).getByTestId('hami-notification-details')); });
    const readsAfterOpen = api.newsRead.mock.calls.length;
    fireEvent.click(await screen.findByTestId('hami-unread-hand-off'));
    expect(input().value).toBe('@billing-app "title ok" 대화(세션 s-ok)에 대해: ');
    await waitFor(() => expect(screen.getByTestId('project-mention-chips')).toHaveTextContent('billing-app'));
    await waitFor(() => expect(document.activeElement).toBe(input()));
    expect(input().selectionStart).toBe(input().value.length);
    expect(onNavigate).not.toHaveBeenCalled();
    expect(api.newsRead.mock.calls.length).toBe(readsAfterOpen);
    expect(api.startConversation).not.toHaveBeenCalled();
  });

  it("#10 [Open conversation] and Hami's screen link call onNavigate", async () => {
    renderTab();
    await act(async () => { fireEvent.click(screen.getByTestId('hami-tab-open-screen')); });
    expect(mockOpenHami).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledTimes(1);
    await screen.findByTestId('hami-unread-item');
    await act(async () => { fireEvent.click(within(screen.getByTestId('hami-unread-item')).getByTestId('hami-notification-details')); });
    fireEvent.click(await screen.findByTestId('hami-unread-open-conversation'));
    expect(onNavigate).toHaveBeenCalledTimes(2);
  });

  it('#11 the input takes text and `@` only — no attachments, voice, `/`, ★ or `%` lists', () => {
    renderTab();
    type('/help %snip *agent');
    expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    expect(screen.queryByTestId('snippet-palette')).not.toBeInTheDocument();
    expect(screen.queryByTestId('star-command-palette')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/첨부|음성/)).not.toBeInTheDocument();
    expect(screen.getByTestId('hami-tab').querySelectorAll('input[type="file"]')).toHaveLength(0);
  });

  it('an open with nothing waiting focuses the input — only where the frame does not cover the screen', async () => {
    useHamiTabStore.setState({ focusPending: true });
    const view = renderTab(true);
    await waitFor(() => expect(useHamiTabStore.getState().focusPending).toBe(false));
    expect(document.activeElement).not.toBe(input());
    view.unmount();
    useHamiTabStore.setState({ focusPending: true });
    renderTab(false);
    await waitFor(() => expect(document.activeElement).toBe(input()));
  });
});
