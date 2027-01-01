/**
 * Story 63.5 — the news watcher: baselines (first list, reconnect, while hidden or the
 * keyboard is up) pop nothing; a new item, a newer turn end of the same conversation and
 * grown decisions pop a bubble next to Hami's button (several in one), or a small alert
 * with [Open] on screens without it; the project list and Hami's screens get neither;
 * switched-off kinds drop out; the assistant off watches nothing. Showing reads nothing.
 * A tap (the bubble, or the small alert's [Open]) works like a phone's notification
 * (2026-12-23): one piece of news goes to its conversation and reads it; several open
 * the notifications.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import type { ProjectInfo, RepresentativeNewsItem, RepresentativeNewsList, RepresentativeSummary } from '@hammoc/shared';

const { listeners, mockSocket, api, mockToast } = vi.hoisted(() => {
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
    api: { summary: vi.fn(), news: vi.fn(), newsRead: vi.fn() },
    mockToast: vi.fn(),
  };
});
vi.mock('../../services/socket', () => ({ getSocket: () => mockSocket }));
vi.mock('../../services/api/representative', () => ({ representativeApi: api }));
vi.mock('sonner', () => ({ toast: Object.assign(mockToast, { error: vi.fn(), success: vi.fn() }) }));

import { useHamiAlerts } from '../useHamiAlerts';
import { HamiFloatingButton } from '../../components/representative/HamiFloatingButton';
import { useHamiAlertStore, HAMI_BUBBLE_MS } from '../../stores/hamiAlertStore';
import { useHamiTabStore } from '../../stores/hamiTabStore';
import { usePanelStore } from '../../stores/panelStore';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { useProjectStore } from '../../stores/projectStore';
import { useFileStore } from '../../stores/fileStore';

const item = (id: string, at: number, extra: Partial<RepresentativeNewsItem> = {}): RepresentativeNewsItem =>
  ({ id, kind: 'conversation', projectSlug: 'p1', at, title: `title ${id}`, sessionId: `s-${id}`, outcome: 'success', ...extra });
const list = (items: RepresentativeNewsItem[]): RepresentativeNewsList => ({ items, omitted: 0, asOf: 1000 });
const summary = (over: Partial<RepresentativeSummary> = {}): RepresentativeSummary =>
  ({ decisions: 0, inProgress: 0, unread: 0, decisionsByProject: {}, ...over });
const project = (slug: string, path: string, extra: Partial<ProjectInfo> = {}) => ({ projectSlug: slug, originalPath: path, ...extra }) as ProjectInfo;

let goTo: (path: string) => void = () => {};
let where = '';
function Harness({ enabled, button }: { enabled: boolean; button: boolean }) {
  useHamiAlerts(enabled);
  const navigate = useNavigate();
  goTo = (path) => navigate(path);
  where = useLocation().pathname;
  return button ? <HamiFloatingButton surface="window" /> : null;
}
async function mount({ path = '/project/p1', button = true, enabled = true } = {}) {
  const view = render(<MemoryRouter initialEntries={[path]}><Harness enabled={enabled} button={button} /></MemoryRouter>);
  if (enabled) await waitFor(() => expect(api.news).toHaveBeenCalled());
  await act(async () => {});
  return view;
}
/** A summary broadcast after the server's news changed to `next`. */
async function broadcast(next: RepresentativeNewsItem[], s: RepresentativeSummary = summary({ unread: next.length })) {
  api.news.mockResolvedValue(list(next));
  await act(async () => { listeners.get('representative:summary')?.forEach((fn) => fn(s)); });
  await act(async () => {});
}
const setVisibility = (state: 'visible' | 'hidden') =>
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });

const BASE = [item('a', 1), item('b', 2), item('c', 3)];

describe('useHamiAlerts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listeners.clear();
    setVisibility('visible');
    api.summary.mockResolvedValue(summary({ unread: 3 }));
    api.news.mockResolvedValue(list(BASE));
    api.newsRead.mockResolvedValue({ read: [], refused: [] });
    usePreferencesStore.setState({ preferences: {}, loaded: true });
    useProjectStore.setState({
      projects: [project('p1', 'C:/work/billing-app'), project('res', 'C:/h/.hammoc/representative', { isRepresentativeResidence: true })],
      isLoading: false,
    });
    useFileStore.setState({ openFile: null });
    usePanelStore.setState({ activePanel: null, hamiWindowOpen: false });
    useHamiTabStore.setState({ raised: false });
    useHamiAlertStore.setState({ current: null, buttons: 0 });
  });
  afterEach(() => setVisibility('visible'));

  it('#1 the first list is the baseline — no bubble', async () => {
    await mount();
    expect(screen.queryByTestId('hami-bubble')).not.toBeInTheDocument();
  });

  it('#2 a new item pops "project · title" with its kind, and it goes after a while', async () => {
    await mount();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await broadcast([...BASE, item('d', 4)]);
      expect(screen.getByTestId('hami-bubble')).toHaveTextContent('대화 끝남');
      expect(screen.getByTestId('hami-bubble')).toHaveTextContent('billing-app · title d');
      act(() => { vi.advanceTimersByTime(HAMI_BUBBLE_MS + 10); });
      expect(screen.queryByTestId('hami-bubble')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('#3 several at once are one bubble', async () => {
    await mount();
    await broadcast([...BASE, item('d', 4), item('e', 5, { kind: 'runEnded' }), item('f', 6, { outcome: 'error' })]);
    expect(screen.getAllByTestId('hami-bubble')).toHaveLength(1);
    expect(screen.getByTestId('hami-bubble')).toHaveTextContent('새 알림 3개');
    expect(screen.getByTestId('hami-bubble')).toHaveTextContent('billing-app 외 2개');
  });

  it('#4 / #13 the same conversation at a newer time is news — even when the unread count stays', async () => {
    await mount();
    await broadcast([item('a', 9), item('b', 2), item('c', 3)], summary({ unread: 3 }));
    expect(screen.getByTestId('hami-bubble')).toHaveTextContent('title a');
  });

  it('#5 a project whose decisions grew pops a decision bubble', async () => {
    api.summary.mockResolvedValue(summary({ decisions: 1, decisionsByProject: { p1: 1 } }));
    await mount();
    await broadcast(BASE, summary({ decisions: 3, unread: 3, decisionsByProject: { p1: 3 } }));
    expect(screen.getByTestId('hami-bubble')).toHaveTextContent('선택 대기');
    expect(screen.getByTestId('hami-bubble')).toHaveTextContent('billing-app · 선택 대기 2');
  });

  // RU-03.2.2 v2 #9: the late first summary used to put the decisions baseline back to 0.
  it('#5c a first summary answered after live ones does not take the baseline back — no second alert for the same decisions', async () => {
    let answerSummary!: (s: RepresentativeSummary) => void;
    api.summary.mockReturnValue(new Promise<RepresentativeSummary>((resolve) => { answerSummary = resolve; }));
    await mount();
    await broadcast(BASE, summary({ decisions: 1, unread: 3, decisionsByProject: { p1: 1 } }));
    expect(screen.queryByTestId('hami-bubble')).not.toBeInTheDocument();
    await broadcast(BASE, summary({ decisions: 2, unread: 3, decisionsByProject: { p1: 2 } }));
    expect(screen.getByTestId('hami-bubble')).toHaveTextContent('billing-app · 선택 대기 1');
    act(() => useHamiAlertStore.getState().dismiss());
    await act(async () => { answerSummary(summary({ decisions: 0, unread: 3, decisionsByProject: {} })); });
    await broadcast(BASE, summary({ decisions: 2, unread: 3, decisionsByProject: { p1: 2 } }));
    expect(screen.queryByTestId('hami-bubble')).not.toBeInTheDocument();
  });

  // RU-03.2.2 v2 #16: the card of the conversation on screen is in front of the person —
  // it used to pop a "선택 대기" bubble too (and on a phone it sat on the card's choices).
  describe('#5d the conversation on screen', () => {
    const bySession = (entries: Record<string, number>) =>
      Object.fromEntries(Object.entries(entries).map(([sid, count]) => [sid, { projectSlug: 'p1', count }]));
    const decided = (entries: Record<string, number>) => {
      const total = Object.values(entries).reduce((a, b) => a + b, 0);
      return summary({ decisions: total, unread: 3, decisionsByProject: total ? { p1: total } : {}, decisionsBySession: bySession(entries) });
    };
    beforeEach(() => { api.summary.mockResolvedValue(decided({})); });

    it("its own card pops nothing; another conversation's card in the same project still does", async () => {
      await mount({ path: '/project/p1/session/s1' });
      await broadcast(BASE, decided({ s1: 1 }));
      expect(screen.queryByTestId('hami-bubble')).not.toBeInTheDocument();
      await broadcast(BASE, decided({ s1: 1, s2: 1 }));
      expect(screen.getByTestId('hami-bubble')).toHaveTextContent('billing-app · 선택 대기 1');
    });

    it('the baseline keeps the card it left out — leaving the conversation unanswered pops nothing later', async () => {
      await mount({ path: '/project/p1/session/s1' });
      await broadcast(BASE, decided({ s1: 1 }));
      expect(screen.queryByTestId('hami-bubble')).not.toBeInTheDocument();
      act(() => goTo('/project/p1'));
      await broadcast(BASE, decided({ s1: 1 }));
      expect(screen.queryByTestId('hami-bubble')).not.toBeInTheDocument();
    });

    it('an older server without the split falls back to the project counts', async () => {
      api.summary.mockResolvedValue(summary({ decisions: 0, decisionsByProject: {} }));
      await mount({ path: '/project/p1/session/s1' });
      await broadcast(BASE, summary({ decisions: 1, unread: 3, decisionsByProject: { p1: 1 } }));
      expect(screen.getByTestId('hami-bubble')).toHaveTextContent('billing-app · 선택 대기 1');
    });
  });

  it('#5b grown decisions survive a second summary landing before the first list read answers', async () => {
    api.summary.mockResolvedValue(summary({ decisions: 0, decisionsByProject: {} }));
    await mount();
    let answerFirst!: (l: RepresentativeNewsList) => void;
    api.news.mockReturnValueOnce(new Promise<RepresentativeNewsList>((resolve) => { answerFirst = resolve; }));
    const emit = (s: RepresentativeSummary) => listeners.get('representative:summary')?.forEach((fn) => fn(s));
    await act(async () => { emit(summary({ decisions: 1, unread: 3, decisionsByProject: { p1: 1 } })); });
    api.news.mockResolvedValue(list(BASE));
    await act(async () => { emit(summary({ decisions: 1, unread: 3, decisionsByProject: { p1: 1 } })); });
    await act(async () => { answerFirst(list(BASE)); });
    expect(screen.getByTestId('hami-bubble')).toHaveTextContent('billing-app · 선택 대기 1');
  });

  it('#6 news while the screen is not in front joins the baseline — nothing pops on return', async () => {
    await mount();
    setVisibility('hidden');
    await broadcast([...BASE, item('d', 4)]);
    expect(screen.queryByTestId('hami-bubble')).not.toBeInTheDocument();
    setVisibility('visible');
    await broadcast([...BASE, item('d', 4)]);
    expect(screen.queryByTestId('hami-bubble')).not.toBeInTheDocument();
  });

  it('#6b news while a phone keyboard is up pops nothing', async () => {
    const original = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((q: string) => ({ matches: q === '(pointer: coarse)', media: q, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    try {
      const field = document.createElement('input');
      document.body.appendChild(field);
      await mount();
      act(() => { field.focus(); });
      await broadcast([...BASE, item('d', 4)]);
      expect(useHamiAlertStore.getState().current).toBeNull();
      field.remove();
    } finally {
      window.matchMedia = original;
    }
  });

  it('#7 the first list after a reconnect is a baseline', async () => {
    await mount();
    api.news.mockResolvedValue(list([...BASE, item('d', 4)]));
    await act(async () => { listeners.get('connect')?.forEach((fn) => fn()); });
    await act(async () => {});
    expect(screen.queryByTestId('hami-bubble')).not.toBeInTheDocument();
    await broadcast([...BASE, item('d', 4)]);
    expect(screen.queryByTestId('hami-bubble')).not.toBeInTheDocument();
  });

  // Story 66.1: the floating button holds the same feed (and subscribed to the reconnect
  // first) — the reconnect still reads each once, and both answers are the baseline.
  it('#7b with another piece holding the feed, a reconnect reads once for all and its answers are baselines', async () => {
    await mount();
    const summaryReads = api.summary.mock.calls.length;
    const newsReads = api.news.mock.calls.length;
    api.summary.mockResolvedValue(summary({ decisions: 2, unread: 4, decisionsByProject: { p1: 2 } }));
    api.news.mockResolvedValue(list([...BASE, item('d', 4)]));

    await act(async () => { listeners.get('connect')?.forEach((fn) => fn()); });
    await act(async () => {});

    expect(api.summary.mock.calls.length - summaryReads).toBe(1);
    expect(api.news.mock.calls.length - newsReads).toBe(1);
    expect(screen.queryByTestId('hami-bubble')).not.toBeInTheDocument();
    // What changes after it is news again.
    await broadcast([...BASE, item('d', 4), item('e', 5)], summary({ decisions: 2, unread: 5, decisionsByProject: { p1: 2 } }));
    expect(screen.getByTestId('hami-bubble')).toHaveTextContent('title e');
  });

  it('#8 a kind switched off drops out; all off → nothing', async () => {
    usePreferencesStore.setState({ preferences: { hamiBubbles: { conversationEnded: false } }, loaded: true });
    await mount();
    await broadcast([...BASE, item('d', 4)]);
    expect(screen.queryByTestId('hami-bubble')).not.toBeInTheDocument();
    await broadcast([...BASE, item('d', 4), item('r', 5, { kind: 'hamiReply', projectSlug: 'res' })]);
    expect(screen.getByTestId('hami-bubble')).toHaveTextContent('Hami 답장');
    expect(screen.getByTestId('hami-bubble')).not.toHaveTextContent('새 소식');
  });

  // RU-03.2.2 v2 #21: a run someone stopped used to pop as "오류·멈춤" like an error stop.
  const stopped = (id: string, at: number, state: string, stateReason?: string) =>
    item(id, at, { kind: 'runStopped', outcome: undefined, sessionId: undefined, instanceId: `i-${id}`, state, ...(stateReason ? { stateReason } : {}) });

  it.each([
    ['a pause', stopped('d', 4, 'paused'), '실행 멈춤'],
    ['an interjection', stopped('d', 4, 'paused', 'interjection'), '실행 멈춤'],
    ['a stop from its conversation', stopped('d', 4, 'error-paused', 'SCRIPT_RUNNER_TURN_STOPPED: the turn was stopped'), '실행 멈춤'],
    ['an engine error', stopped('d', 4, 'error-paused', 'SCRIPT_RUNNER_ENGINE_ERROR: boom'), '오류·멈춤'],
    ['an older server\'s error stop without its reason', stopped('d', 4, 'error-paused'), '오류·멈춤'],
  ])('#8b %s pops its own head', async (_label, news, head) => {
    await mount();
    await broadcast([...BASE, news]);
    const bubble = screen.getByTestId('hami-bubble');
    expect(bubble).toHaveTextContent(head);
    expect(bubble).toHaveTextContent('billing-app · title d');
  });

  it('#8c the "error or stop" switch off drops held runs too', async () => {
    usePreferencesStore.setState({ preferences: { hamiBubbles: { errorStopped: false } }, loaded: true });
    await mount();
    await broadcast([
      ...BASE,
      stopped('d', 4, 'paused'),
      stopped('e', 5, 'error-paused', 'SCRIPT_RUNNER_TURN_STOPPED: the turn was stopped'),
      stopped('f', 6, 'error-paused', 'SCRIPT_RUNNER_ENGINE_ERROR: boom'),
    ]);
    expect(screen.queryByTestId('hami-bubble')).not.toBeInTheDocument();
  });

  it("#9 a screen without the button gets a small alert whose [Open] goes to the item's conversation and reads it", async () => {
    await mount({ path: '/project/p1/terminal', button: false });
    await broadcast([...BASE, item('d', 4)]);
    expect(mockToast).toHaveBeenCalledWith('대화 끝남', expect.objectContaining({ id: 'hami-alert', description: 'billing-app · title d' }));
    const { action } = mockToast.mock.calls.at(-1)![1] as { action: { label: string; onClick: () => void } };
    expect(action.label).toBe('열기');
    act(() => action.onClick());
    expect(where).toBe('/project/p1/session/s-d');
    expect(api.newsRead).toHaveBeenCalledWith({ items: [{ id: 'd', at: 4 }] });
    expect(usePanelStore.getState()).toMatchObject({ hamiWindowOpen: false, activePanel: null });
  });

  it('#9a several in one small alert: [Open] opens the notifications in the Hami window', async () => {
    await mount({ path: '/project/p1/terminal', button: false });
    useHamiTabStore.setState({ branch: 'runs' });
    await broadcast([...BASE, item('d', 4), item('e', 5)]);
    const { action } = mockToast.mock.calls.at(-1)![1] as { action: { onClick: () => void } };
    act(() => action.onClick());
    expect(usePanelStore.getState()).toMatchObject({ hamiWindowOpen: true, activePanel: null });
    expect(useHamiTabStore.getState()).toMatchObject({ branch: 'notifications', raised: false });
    expect(where).toBe('/project/p1/terminal');
    expect(api.newsRead).not.toHaveBeenCalled();
  });

  it("#9b on the chat page with the editor open, [Open] on several opens the panel's Hami tab above the editor", async () => {
    useFileStore.setState({ openFile: { projectSlug: 'p1', path: 'a.ts' } });
    await mount({ path: '/project/p1/session/s1', button: false });
    await broadcast([...BASE, item('d', 4), item('e', 5)]);
    const { action } = mockToast.mock.calls.at(-1)![1] as { action: { onClick: () => void } };
    act(() => action.onClick());
    expect(usePanelStore.getState()).toMatchObject({ activePanel: 'hami', hamiWindowOpen: false });
    expect(useHamiTabStore.getState().raised).toBe(true);
  });

  it.each(['/', '/project/res/sessions', '/project/res/session/x'])('#10 %s shows neither bubble nor small alert', async (path) => {
    await mount({ path, button: false });
    await broadcast([...BASE, item('d', 4)]);
    expect(useHamiAlertStore.getState().current).toBeNull();
    expect(mockToast).not.toHaveBeenCalled();
  });

  it("#11 pressing a one-item bubble goes to its conversation and reads it; × closes without a read", async () => {
    await mount();
    await broadcast([...BASE, item('d', 4)]);
    fireEvent.click(screen.getByTestId('hami-bubble-close'));
    expect(screen.queryByTestId('hami-bubble')).not.toBeInTheDocument();
    expect(api.newsRead).not.toHaveBeenCalled();
    await broadcast([...BASE, item('d', 4), item('e', 5, { kind: 'runEnded', outcome: undefined, sessionId: undefined, instanceId: 'i9' })]);
    fireEvent.click(screen.getByTestId('hami-bubble-open'));
    expect(where).toBe('/project/p1/runner/i9');
    expect(api.newsRead).toHaveBeenCalledWith({ items: [{ id: 'e', at: 5 }] });
    expect(screen.queryByTestId('hami-bubble')).not.toBeInTheDocument();
    expect(usePanelStore.getState().hamiWindowOpen).toBe(false);
  });

  it('#11b pressing a bubble of several opens the notifications, reading nothing', async () => {
    await mount();
    await broadcast([...BASE, item('d', 4), item('e', 5)]);
    fireEvent.click(screen.getByTestId('hami-bubble-open'));
    expect(usePanelStore.getState().hamiWindowOpen).toBe(true);
    expect(useHamiTabStore.getState().branch).toBe('notifications');
    expect(where).toBe('/project/p1');
    expect(api.newsRead).not.toHaveBeenCalled();
  });

  it('#12 the assistant off: nothing watched, nothing subscribed', async () => {
    await mount({ enabled: false, button: false });
    expect(api.news).not.toHaveBeenCalled();
    expect(mockSocket.emit).not.toHaveBeenCalledWith('dashboard:subscribe');
    expect(listeners.get('representative:summary')?.size ?? 0).toBe(0);
  });
});
