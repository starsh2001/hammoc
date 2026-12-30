/**
 * HamiNotificationsList — its news (Story 63.3's unread list, one list with the waiting
 * cards since 2026-12-23): errors and stops first, a tap goes to the conversation or run
 * and is its read, details show the last answer and are its read, an item read here
 * stays dimmed, refused and failed reads, "mark all read" with the overflow, the empty list.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, within, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { ProjectInfo, RepresentativeNewsItem, RepresentativeNewsList } from '@hammoc/shared';

const { listeners, mockSocket, api } = vi.hoisted(() => {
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
    api: { news: vi.fn(), newsPreview: vi.fn(), newsRead: vi.fn() },
  };
});
vi.mock('../../../services/socket', () => ({ getSocket: () => mockSocket }));
vi.mock('../../../services/api/representative', () => ({ representativeApi: api }));
vi.mock('../../../utils/formatters', () => ({ formatRelativeTime: () => '방금 전' }));

import { HamiNotificationsList, newsKindKey } from '../HamiNotificationsList';
import { useProjectStore } from '../../../stores/projectStore';
import { usePreferencesStore } from '../../../stores/preferencesStore';

const summary = () => act(() => { listeners.get('representative:summary')?.forEach((fn) => fn()); });
const item = (id: string, at: number, over: Partial<RepresentativeNewsItem> = {}): RepresentativeNewsItem => ({
  id, kind: 'conversation', projectSlug: 'p1', at, title: `title ${id}`, sessionId: `s-${id}`, outcome: 'success', ...over,
});
const list = (items: RepresentativeNewsItem[], over: Partial<RepresentativeNewsList> = {}): RepresentativeNewsList => ({
  items, omitted: 0, asOf: 5_000, ...over,
});
const row = (id: string) => screen.getAllByTestId('hami-unread-item').find((el) => el.textContent?.includes(`title ${id}`))!;
/** Opens (or folds) the item's details in place. */
const open = (id: string) => act(async () => { fireEvent.click(within(row(id)).getByTestId('hami-notification-details')); });
/** The tap on the row itself — goes to its conversation or run. */
const tap = (id: string) => act(async () => { fireEvent.click(within(row(id)).getByTestId('hami-notification-open')); });

const onNavigate = vi.fn();
function renderList() {
  return render(
    <MemoryRouter initialEntries={['/project/res/notifications']}>
      <Routes>
        <Route path="/project/res/notifications" element={<HamiNotificationsList onNavigate={onNavigate} />} />
        <Route path="/project/:slug/session/:id" element={<div data-testid="chat-page" />} />
        <Route path="/project/:slug/runner/:id" element={<div data-testid="runner-page" />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('newsKindKey', () => {
  it('names the kind by kind, outcome and run state', () => {
    expect(newsKindKey(item('a', 1))).toBe('conversation');
    expect(newsKindKey(item('a', 1, { kind: 'hamiReply' }))).toBe('hamiReply');
    expect(newsKindKey(item('a', 1, { outcome: 'error' }))).toBe('error');
    expect(newsKindKey(item('a', 1, { outcome: 'timeout' }))).toBe('timeout');
    expect(newsKindKey(item('a', 1, { outcome: 'aborted' }))).toBe('aborted');
    expect(newsKindKey(item('a', 1, { kind: 'runEnded', outcome: undefined, state: 'completed' }))).toBe('runEnded');
    expect(newsKindKey(item('a', 1, { kind: 'runEnded', outcome: undefined, state: 'aborted' }))).toBe('runAborted');
    expect(newsKindKey(item('a', 1, { kind: 'runStopped', outcome: undefined, state: 'paused' }))).toBe('runStopped');
  });
});

describe('HamiNotificationsList — news', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listeners.clear();
    usePreferencesStore.setState({ preferences: {} });
    useProjectStore.setState({
      projects: [
        { projectSlug: 'p1', originalPath: '/work/billing-app' } as ProjectInfo,
        { projectSlug: 'res', originalPath: '/home/me/.hammoc/representative', isRepresentativeResidence: true } as ProjectInfo,
      ],
    });
    api.newsPreview.mockImplementation(async (id: string) => ({ id, text: `answer ${id}\nsecond line`, truncated: false }));
    api.newsRead.mockImplementation(async (body: { items?: Array<{ id: string }> }) => ({ read: body.items?.map((i) => i.id) ?? [], refused: [] }));
  });

  it('#1 one list, errors and stops first, in server order — no group headings', async () => {
    api.news.mockResolvedValue(list([
      item('err', 9, { outcome: 'error' }),
      item('stop', 8, { kind: 'runStopped', outcome: undefined, sessionId: undefined, instanceId: 'i1' }),
      item('ok', 7),
      item('ended', 6, { kind: 'runEnded', outcome: undefined, sessionId: undefined, instanceId: 'i2', state: 'completed' }),
      item('reply', 5, { kind: 'hamiReply', projectSlug: 'res' }),
    ]));
    renderList();
    const items = await screen.findAllByTestId('hami-unread-item');
    expect(items.map((el) => el.textContent)).toEqual([
      expect.stringContaining('title err'), expect.stringContaining('title stop'),
      expect.stringContaining('title ok'), expect.stringContaining('title ended'), expect.stringContaining('title reply'),
    ]);
    expect(screen.queryByTestId('hami-unread-urgent')).not.toBeInTheDocument();
    expect(screen.queryByTestId('hami-unread-new')).not.toBeInTheDocument();
    // Rows are folded: one line each, no preview asked for.
    expect(screen.queryByTestId('hami-unread-preview')).not.toBeInTheDocument();
    expect(api.newsPreview).not.toHaveBeenCalled();
    expect(within(row('err')).getByTestId('hami-unread-kind')).toHaveTextContent('오류');
    expect(within(row('stop')).getByTestId('hami-unread-kind')).toHaveTextContent('실행 멈춤');
    expect(within(row('ok')).getByTestId('hami-unread-kind')).toHaveTextContent('대화 끝남');
    expect(within(row('ok')).getByTestId('hami-notification-project')).toHaveTextContent('billing-app');
  });

  // RU-03.2.2 v2 #29: a runner item of a project the list leaves out showed its slug.
  it('#1c a runner item of a project the list does not have is named by the item, not by its slug', async () => {
    api.news.mockResolvedValue(list([
      item('moved', 9, { kind: 'runStopped', outcome: undefined, sessionId: undefined, instanceId: 'i1', state: 'paused', projectSlug: '-root-b13-p-Moved-App', projectName: 'App' }),
      item('listed', 8, { kind: 'runEnded', outcome: undefined, sessionId: undefined, instanceId: 'i2', state: 'completed', projectName: 'other-name' }),
      item('bare', 7, { kind: 'runEnded', outcome: undefined, sessionId: undefined, instanceId: 'i3', state: 'completed', projectSlug: '-root-nameless' }),
    ]));
    renderList();
    await screen.findAllByTestId('hami-unread-item');
    expect(within(row('moved')).getByTestId('hami-notification-project')).toHaveTextContent(/^App$/);
    expect(within(row('listed')).getByTestId('hami-notification-project')).toHaveTextContent(/^billing-app$/);
    expect(within(row('bare')).getByTestId('hami-notification-project')).toHaveTextContent(/^-root-nameless$/);
  });

  // RU-03.2.2 v2 #21: every row of the warning group used to look like an error stop.
  it('#1b a run someone stopped takes the paused tone in the warning group; an error stop the error tone', async () => {
    const run = (id: string, at: number, state: string, stateReason?: string) =>
      item(id, at, { kind: 'runStopped', outcome: undefined, sessionId: undefined, instanceId: `i-${id}`, state, ...(stateReason ? { stateReason } : {}) });
    api.news.mockResolvedValue(list([
      run('pause', 9, 'paused'),
      run('turn', 8, 'error-paused', 'SCRIPT_RUNNER_TURN_STOPPED: the turn was stopped'),
      run('engine', 7, 'error-paused', 'SCRIPT_RUNNER_ENGINE_ERROR: boom'),
      run('old', 6, 'error-paused'),
      item('err', 5, { outcome: 'error' }),
    ]));
    renderList();
    expect(await screen.findAllByTestId('hami-unread-item')).toHaveLength(5);
    expect(row('pause')).toHaveAttribute('data-tone', 'paused');
    expect(row('turn')).toHaveAttribute('data-tone', 'paused');
    expect(row('engine')).toHaveAttribute('data-tone', 'error-paused');
    expect(row('old')).toHaveAttribute('data-tone', 'error-paused');
    expect(row('err')).not.toHaveAttribute('data-tone');
    expect(within(row('turn')).getByTestId('hami-unread-kind').className).toContain('amber');
    expect(within(row('engine')).getByTestId('hami-unread-kind').className).toContain('red');
    expect(within(row('turn')).getByTestId('hami-unread-kind')).toHaveTextContent('실행 멈춤');
  });

  it('#2 tapping a conversation item goes there, calls onNavigate and sends its one read — no preview', async () => {
    api.news.mockResolvedValue(list([item('ok', 7)]));
    renderList();
    await screen.findByTestId('hami-unread-item');
    await tap('ok');
    expect(screen.getByTestId('chat-page')).toBeInTheDocument();
    expect(onNavigate).toHaveBeenCalled();
    expect(api.newsRead).toHaveBeenCalledTimes(1);
    expect(api.newsRead).toHaveBeenCalledWith({ items: [{ id: 'ok', at: 7 }] });
    expect(api.newsPreview).not.toHaveBeenCalled();
  });

  it('#1d a waiting card comes before the news, in one list', async () => {
    api.news.mockResolvedValue(list([item('err', 9, { outcome: 'error' })]));
    renderList();
    await screen.findByTestId('hami-unread-item');
    act(() => {
      listeners.get('decisions:list')?.forEach((fn) => fn({
        items: [{
          projectSlug: 'p1', sessionId: 's-d', requestId: 'd1', interactionType: 'permission', toolName: 'Bash',
          requestedAt: 1, provider: 'claude', firstPrompt: 'decide me',
          request: { id: 'd1', sessionId: 's-d', toolCall: { id: 'd1', name: 'Bash', input: { command: 'ls' } }, requiresApproval: true },
        }],
        omitted: 0,
      }));
    });
    const rows = screen.getAllByTestId(/^(decision-item|hami-unread-item)$/);
    expect(rows.map((el) => el.getAttribute('data-testid'))).toEqual(['decision-item', 'hami-unread-item']);
    expect(screen.queryByTestId('hami-notifications-empty')).not.toBeInTheDocument();
  });

  it('#2b tapping a run item goes to its run and sends its read', async () => {
    api.news.mockResolvedValue(list([item('run', 7, { kind: 'runEnded', outcome: undefined, sessionId: undefined, instanceId: 'i1', state: 'completed' })]));
    renderList();
    await screen.findByTestId('hami-unread-item');
    await tap('run');
    expect(screen.getByTestId('runner-page')).toBeInTheDocument();
    expect(onNavigate).toHaveBeenCalled();
    expect(api.newsRead).toHaveBeenCalledTimes(1);
    expect(api.newsRead).toHaveBeenCalledWith({ items: [{ id: 'run', at: 7 }] });
  });

  it('#3 an opened item shows its answer rendered as markdown, the cut mark and a run\'s last log', async () => {
    api.news.mockResolvedValue(list([item('run', 7, { kind: 'runEnded', outcome: undefined, sessionId: undefined, instanceId: 'i1' })]));
    api.newsPreview.mockResolvedValue({ id: 'run', text: '**Done** with the build\n\n- line one\n- line two', lastLog: 'last log line', truncated: true });
    renderList();
    await screen.findByTestId('hami-unread-item');
    await open('run');
    const text = await screen.findByTestId('hami-unread-preview-text');
    expect(within(text).getByText('Done').tagName).toBe('STRONG');
    expect(within(text).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['line one', 'line two']);
    expect(text.textContent).not.toContain('**');
    expect(screen.getByTestId('hami-unread-preview-truncated')).toBeInTheDocument();
    expect(screen.getByTestId('hami-unread-preview-log')).toHaveTextContent('last log line');
  });

  // RU-03.2.2 v2 #19: a stopped run's preview is its stop reason — said in the
  // reader's language like every other surface of that run, not the raw code.
  it('#3b a run stopped from its conversation previews the reader\'s-language line alone', async () => {
    api.news.mockResolvedValue(list([item('stop', 7, { kind: 'runStopped', outcome: undefined, sessionId: undefined, instanceId: 'i1', state: 'paused' })]));
    api.newsPreview.mockResolvedValue({
      id: 'stop',
      text: 'SCRIPT_RUNNER_TURN_STOPPED: the turn on session s1 was stopped from its conversation before it answered',
      truncated: false,
    });
    renderList();
    await screen.findByTestId('hami-unread-item');
    await open('stop');
    const text = await screen.findByTestId('hami-unread-preview-text');
    expect(within(text).getByTestId('runner-stop-reason-summary')).toHaveTextContent('대화에서 러너의 답변이 중단되었습니다.');
    expect(text.textContent).not.toContain('SCRIPT_RUNNER_TURN_STOPPED');
  });

  it('#3c a run stopped by another Hammoc code previews the reader\'s-language line above the server\'s text', async () => {
    const reason = 'SCRIPT_RUNNER_SESSION_STILL_ACTIVE: session s1 still has a turn in flight';
    api.news.mockResolvedValue(list([item('stop', 7, { kind: 'runStopped', outcome: undefined, sessionId: undefined, instanceId: 'i1', state: 'error-paused' })]));
    api.newsPreview.mockResolvedValue({ id: 'stop', text: reason, truncated: true });
    renderList();
    await screen.findByTestId('hami-unread-item');
    await open('stop');
    const text = await screen.findByTestId('hami-unread-preview-text');
    expect(within(text).getByTestId('runner-stop-reason-summary')).toHaveTextContent('대화에 아직 끝나지 않은 다른 턴이 있어 판단을 미뤘어요.');
    expect(within(text).getByTestId('runner-stop-reason-raw')).toHaveTextContent(reason);
    expect(screen.getByTestId('hami-unread-preview-truncated')).toBeInTheDocument();
  });

  // RU-05.2 v2 #22: a stop an interjection holds says who sent the message and
  // where — the runner row's line — with no reason text, above the log line.
  it("#3d a run an interjection stopped previews the runner row's interjection line", async () => {
    api.news.mockResolvedValue(list([item('stop', 7, { kind: 'runStopped', outcome: undefined, sessionId: undefined, instanceId: 'i1', state: 'paused' })]));
    api.newsPreview.mockResolvedValue({
      id: 'stop',
      truncated: false,
      interjectionHeld: true,
      interjection: { sessionId: 's9', by: 'person', via: 'direct', sessionTitle: 'Fix login' },
      lastLog: 'step 3',
    });
    renderList();
    await screen.findByTestId('hami-unread-item');
    await open('stop');
    const note = await screen.findByTestId('hami-unread-preview-interjection');
    expect(note).toHaveTextContent("끼어들기로 멈춤 — 'Fix login' 대화에 보낸 메시지");
    expect(screen.queryByTestId('hami-unread-preview-text')).not.toBeInTheDocument();
    const log = screen.getByTestId('hami-unread-preview-log');
    expect(note.compareDocumentPosition(log) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('#3e a held stop whose cause is unknown says the generic line; a stop with no hold says none', async () => {
    api.news.mockResolvedValue(list([
      item('held', 7, { kind: 'runStopped', outcome: undefined, sessionId: undefined, instanceId: 'i1', state: 'paused' }),
      item('plain', 6, { kind: 'runStopped', outcome: undefined, sessionId: undefined, instanceId: 'i2', state: 'paused' }),
    ]));
    api.newsPreview.mockImplementation(async (id: string) =>
      id === 'held' ? { id, truncated: false, interjectionHeld: true } : { id, truncated: false, lastLog: 'step 1' });
    renderList();
    await screen.findAllByTestId('hami-unread-item');
    await open('held');
    expect(await within(row('held')).findByTestId('hami-unread-preview-interjection')).toHaveTextContent('끼어들기로 멈춤 — 대화에 들어온 메시지');
    await open('plain');
    expect(await within(row('plain')).findByTestId('hami-unread-preview-log')).toHaveTextContent('step 1');
    expect(within(row('plain')).queryByTestId('hami-unread-preview-interjection')).not.toBeInTheDocument();
  });

  it('#4 a conversation item opens its conversation and calls onNavigate', async () => {
    api.news.mockResolvedValue(list([item('ok', 7)]));
    renderList();
    await screen.findByTestId('hami-unread-item');
    await open('ok');
    fireEvent.click(await screen.findByTestId('hami-unread-open-conversation'));
    expect(screen.getByTestId('chat-page')).toBeInTheDocument();
    expect(onNavigate).toHaveBeenCalled();
  });

  it('#5 a run item opens its run', async () => {
    api.news.mockResolvedValue(list([item('run', 7, { kind: 'runStopped', outcome: undefined, sessionId: undefined, instanceId: 'i1' })]));
    renderList();
    await screen.findByTestId('hami-unread-item');
    await open('run');
    expect(screen.queryByTestId('hami-unread-open-conversation')).not.toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('hami-unread-open-run'));
    expect(screen.getByTestId('runner-page')).toBeInTheDocument();
  });

  it('#6 an item read here stays in place, dimmed with its preview, after the server drops it', async () => {
    api.news.mockResolvedValueOnce(list([item('a', 9), item('b', 8)])).mockResolvedValueOnce(list([item('b', 8)]));
    renderList();
    await screen.findAllByTestId('hami-unread-item');
    await open('a');
    await waitFor(() => expect(within(row('a')).getByTestId('hami-unread-read')).toHaveTextContent('읽음'));
    summary();
    await waitFor(() => expect(api.news).toHaveBeenCalledTimes(2));
    expect(screen.getAllByTestId('hami-unread-item').map((el) => el.textContent)).toEqual([
      expect.stringContaining('title a'), expect.stringContaining('title b'),
    ]);
    expect(row('a')).toHaveAttribute('data-read', 'true');
    expect(within(row('a')).getByTestId('hami-unread-preview-text')).toHaveTextContent('answer a');
  });

  it('#7 a refused read comes back folded at its new time; opening it reads the new time', async () => {
    api.news.mockResolvedValueOnce(list([item('a', 7)])).mockResolvedValue(list([item('a', 8)]));
    api.newsRead.mockResolvedValueOnce({ read: [], refused: ['a'] });
    renderList();
    await screen.findByTestId('hami-unread-item');
    await open('a');
    await waitFor(() => expect(api.news).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(within(row('a')).getByTestId('hami-notification-details')).toHaveAttribute('aria-expanded', 'false'));
    expect(row('a')).not.toHaveAttribute('data-read');
    await open('a');
    expect(api.newsRead).toHaveBeenLastCalledWith({ items: [{ id: 'a', at: 8 }] });
  });

  it('#8 tells the overflow and that "mark all read" includes it', async () => {
    api.news.mockResolvedValue(list([item('a', 7)], { omitted: 4 }));
    renderList();
    expect(await screen.findByTestId('hami-unread-omitted')).toHaveTextContent('그 밖에 4개 — 모두 읽음에 함께 들어가요');
  });

  it('#9 an empty list says so, with no "mark all read"', async () => {
    api.news.mockResolvedValue(list([]));
    renderList();
    expect(await screen.findByTestId('hami-notifications-empty')).toHaveTextContent('알림이 없어요');
    expect(screen.queryByTestId('hami-unread-mark-all')).not.toBeInTheDocument();
  });

  it('#10 keeping the list on screen through refreshes reads nothing', async () => {
    api.news.mockResolvedValue(list([item('a', 7), item('b', 6)]));
    renderList();
    await screen.findAllByTestId('hami-unread-item');
    summary();
    summary();
    act(() => { listeners.get('connect')?.forEach((fn) => fn()); });
    await waitFor(() => expect(api.news).toHaveBeenCalledTimes(4));
    expect(api.newsRead).not.toHaveBeenCalled();
    expect(api.newsPreview).not.toHaveBeenCalled();
  });

  it('#11 a Hami reply names the assistant as its project and kind', async () => {
    usePreferencesStore.setState({ preferences: {} });
    api.news.mockResolvedValue(list([item('reply', 7, { kind: 'hamiReply', projectSlug: 'res' })]));
    renderList();
    await screen.findByTestId('hami-unread-item');
    expect(within(row('reply')).getByTestId('hami-unread-kind')).toHaveTextContent('Hami 답장');
    expect(within(row('reply')).getByTestId('hami-notification-project')).toHaveTextContent('Hami');
  });

  it('#12 a failed preview is one line inside its item; others are fine', async () => {
    api.news.mockResolvedValue(list([item('a', 9), item('b', 8)]));
    api.newsPreview.mockImplementation(async (id: string) => {
      if (id === 'a') throw new Error('404');
      return { id, text: `answer ${id}`, truncated: false };
    });
    renderList();
    await screen.findAllByTestId('hami-unread-item');
    await open('a');
    await open('b');
    expect(await within(row('a')).findByTestId('hami-unread-preview-failed')).toBeInTheDocument();
    expect(await within(row('b')).findByTestId('hami-unread-preview-text')).toHaveTextContent('answer b');
    // Nothing of a was seen, so it stays unread; b's read follows its preview.
    await waitFor(() => expect(api.newsRead).toHaveBeenCalledWith({ items: [{ id: 'b', at: 8 }] }));
    expect(api.newsRead).not.toHaveBeenCalledWith({ items: [{ id: 'a', at: 9 }] });
  });

  // 2026-10-21: the server previews only unread items — a read sent beside the
  // preview could land first and take it away ("couldn't load the preview").
  it('sends the read only after the preview has arrived', async () => {
    api.news.mockResolvedValue(list([item('a', 9)]));
    let answer: (v: unknown) => void = () => {};
    api.newsPreview.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    renderList();
    await screen.findByTestId('hami-unread-item');
    await open('a');
    expect(api.newsRead).not.toHaveBeenCalled();
    answer({ id: 'a', text: 'answer a', truncated: false });
    await waitFor(() => expect(api.newsRead).toHaveBeenCalledWith({ items: [{ id: 'a', at: 9 }] }));
  });

  it('#13 an item read here listed again at a newer time shows once, unread and folded', async () => {
    api.news.mockResolvedValueOnce(list([item('a', 7)])).mockResolvedValueOnce(list([item('a', 9)]));
    renderList();
    await screen.findByTestId('hami-unread-item');
    await open('a');
    await waitFor(() => expect(row('a')).toHaveAttribute('data-read', 'true'));
    summary();
    await waitFor(() => expect(row('a')).not.toHaveAttribute('data-read'));
    expect(screen.getAllByTestId('hami-unread-item')).toHaveLength(1);
    expect(within(row('a')).getByTestId('hami-notification-details')).toHaveAttribute('aria-expanded', 'false');
  });

  it('#14 a refused read whose item is gone from the re-read list disappears', async () => {
    api.news.mockResolvedValueOnce(list([item('a', 7), item('b', 6)])).mockResolvedValueOnce(list([item('b', 6)]));
    api.newsRead.mockResolvedValueOnce({ read: [], refused: ['a'] });
    renderList();
    await screen.findAllByTestId('hami-unread-item');
    await open('a');
    await waitFor(() => expect(screen.getAllByTestId('hami-unread-item')).toHaveLength(1));
    expect(screen.queryByText('title a')).not.toBeInTheDocument();
  });

  it('#15 a failed read shows its error and is sent again on the next open', async () => {
    api.news.mockResolvedValue(list([item('a', 7)]));
    api.newsRead.mockRejectedValueOnce(new Error('offline'));
    renderList();
    await screen.findByTestId('hami-unread-item');
    await open('a');
    expect(await within(row('a')).findByTestId('hami-unread-read-failed')).toBeInTheDocument();
    expect(row('a')).not.toHaveAttribute('data-read');
    await open('a'); // fold
    await open('a'); // open again
    expect(api.newsRead).toHaveBeenCalledTimes(2);
    expect(api.newsRead).toHaveBeenLastCalledWith({ items: [{ id: 'a', at: 7 }] });
    await waitFor(() => expect(row('a')).toHaveAttribute('data-read', 'true'));
  });

  it('"mark all read" sends the list\'s asOf', async () => {
    api.news.mockResolvedValue(list([item('a', 7)], { asOf: 4321 }));
    api.newsRead.mockResolvedValue({ read: ['a'], refused: [] });
    renderList();
    await screen.findByTestId('hami-unread-item');
    await act(async () => { fireEvent.click(screen.getByTestId('hami-unread-mark-all')); });
    expect(api.newsRead).toHaveBeenCalledWith({ all: true, upTo: 4321 });
    await waitFor(() => expect(row('a')).toHaveAttribute('data-read', 'true'));
    expect(screen.getByTestId('hami-unread-mark-all')).toBeDisabled();
  });
});

describe('HamiNotificationsList — hand to Hami (Story 63.4)', () => {
  const onHandOff = vi.fn();
  function renderWithHandOff() {
    return render(
      <MemoryRouter initialEntries={['/project/res/notifications']}>
        <Routes>
          <Route path="/project/res/notifications" element={<HamiNotificationsList onNavigate={onNavigate} onHandOff={onHandOff} />} />
        </Routes>
      </MemoryRouter>,
    );
  }
  const handOff = async (id: string) => {
    await open(id);
    fireEvent.click(await within(row(id)).findByTestId('hami-unread-hand-off'));
    return onHandOff.mock.calls.at(-1)![0];
  };

  beforeEach(() => {
    vi.clearAllMocks();
    listeners.clear();
    usePreferencesStore.setState({ preferences: {} });
    useProjectStore.setState({
      projects: [
        { projectSlug: 'p1', originalPath: '/work/billing-app' } as ProjectInfo,
        { projectSlug: 'res', originalPath: '/home/me/.hammoc/representative', isRepresentativeResidence: true } as ProjectInfo,
      ],
    });
    api.newsPreview.mockImplementation(async (id: string) => ({ id, text: `answer ${id}`, truncated: false }));
    api.newsRead.mockImplementation(async (body: { items?: Array<{ id: string }> }) => ({ read: body.items?.map((i) => i.id) ?? [], refused: [] }));
  });

  it('is not offered without a holder that fills an input', async () => {
    api.news.mockResolvedValue(list([item('ok', 7)]));
    renderList();
    await screen.findByTestId('hami-unread-item');
    await open('ok');
    await screen.findByTestId('hami-unread-open-conversation');
    expect(screen.queryByTestId('hami-unread-hand-off')).not.toBeInTheDocument();
  });

  it('a conversation hands over its project chip and a line with its name and session — no further read', async () => {
    api.news.mockResolvedValue(list([item('ok', 7)]));
    renderWithHandOff();
    await screen.findByTestId('hami-unread-item');
    const seed = await handOff('ok');
    expect(api.newsRead).toHaveBeenCalledTimes(1);
    expect(seed).toEqual({
      text: '@billing-app "title ok" 대화(세션 s-ok)에 대해: ',
      mentions: [{ slug: 'p1', name: 'billing-app' }],
    });
    // Story 63.5 (SM 결정 10): handing off is not a move — the sidebar tab's input is right there.
    expect(onNavigate).not.toHaveBeenCalled();
    expect(within(row('ok')).getByTestId('hami-unread-hand-off')).toHaveTextContent('Hami에게 이 대화에 대해 요청하기');
  });

  it("a Hami reply hands over no chip, only the conversation's name and session", async () => {
    api.news.mockResolvedValue(list([item('re', 7, { kind: 'hamiReply', projectSlug: 'res' })]));
    renderWithHandOff();
    await screen.findByTestId('hami-unread-item');
    expect(await handOff('re')).toEqual({ text: '우리 대화 "title re"(세션 s-re)에 대해: ', mentions: [] });
  });

  it("a run hands over its project chip with the run's name and instance id", async () => {
    api.news.mockResolvedValue(list([item('run', 7, { kind: 'runEnded', outcome: undefined, state: 'completed', sessionId: undefined, instanceId: 'i-9' })]));
    renderWithHandOff();
    await screen.findByTestId('hami-unread-item');
    expect(await handOff('run')).toEqual({
      text: '@billing-app "title run" 실행(실행 i-9)에 대해: ',
      mentions: [{ slug: 'p1', name: 'billing-app' }],
    });
    expect(within(row('run')).getByTestId('hami-unread-hand-off')).toHaveTextContent('Hami에게 이 실행에 대해 요청하기');
  });

  it('a project the list does not have gets no chip; an untitled one says so', async () => {
    api.news.mockResolvedValue(list([item('gone', 7, { projectSlug: 'gone-slug', title: undefined })]));
    renderWithHandOff();
    await screen.findByTestId('hami-unread-item');
    await act(async () => { fireEvent.click(within(screen.getByTestId('hami-unread-item')).getByTestId('hami-notification-details')); });
    fireEvent.click(await screen.findByTestId('hami-unread-hand-off'));
    expect(onHandOff.mock.calls.at(-1)![0]).toEqual({ text: '"제목 없는 대화" 대화(세션 s-gone)에 대해: ', mentions: [] });
  });
});
