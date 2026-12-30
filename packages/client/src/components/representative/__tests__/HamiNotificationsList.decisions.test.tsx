/**
 * HamiNotificationsList — its waiting cards (Story 63.3's decisions list, one list with
 * the news since 2026-12-23): a row per card that goes to its conversation, the card
 * itself under "details" — answered by name, the plan approval and the cards with edited
 * code or folded values left to their conversation — every conversation's cards
 * included, the overflow and the one empty state.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, within, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { HumanConfirmationCard, PendingDecision, PendingInteractionDecision, ProjectInfo } from '@hammoc/shared';
import { HamiNotificationsList } from '../HamiNotificationsList';
import { useProjectStore } from '../../../stores/projectStore';
import { useChatStore } from '../../../stores/chatStore';
import { usePreferencesStore } from '../../../stores/preferencesStore';
import { useMessageStore } from '../../../stores/messageStore';
// Korean screen text joins a particle to the bracket before it (RU-13.2 v2 verify22 #29).
import { joinParticleAfterBracket } from '../../../utils/koreanParticleJoin';

const handlers = new Map<string, (data?: unknown) => void>();
const mockSocket = {
  emit: vi.fn(),
  on: vi.fn((event: string, fn: (data?: unknown) => void) => { handlers.set(event, fn); }),
  off: vi.fn((event: string) => { handlers.delete(event); }),
  connected: true,
};

vi.mock('../../../services/socket', () => ({
  getSocket: () => mockSocket,
}));

// The news half of the list: nothing unread here.
const { api } = vi.hoisted(() => ({
  api: { news: vi.fn(), newsPreview: vi.fn(), newsRead: vi.fn() },
}));
vi.mock('../../../services/api/representative', () => ({ representativeApi: api }));

/** The acknowledgement callback of the last `decisions:respond`. */
const lastAck = () => {
  const call = mockSocket.emit.mock.calls.filter((c) => c[0] === 'decisions:respond').at(-1)!;
  return call[2] as (ack: { open: boolean }) => void;
};

vi.mock('../../LazyDiffViewer', () => ({
  LazyDiffViewer: () => <div data-testid="mock-diff-viewer" />,
}));

function decision(over: Partial<PendingInteractionDecision> & { requestId: string }): PendingDecision {
  return {
    projectSlug: 'proj-b',
    sessionId: 'sess-b',
    interactionType: 'permission',
    toolName: 'Bash',
    requestedAt: Date.now() - 120_000,
    provider: 'claude',
    request: { id: over.requestId, sessionId: 'sess-b', toolCall: { id: over.requestId, name: 'Bash', input: { command: 'ls' } }, requiresApproval: true },
    ...over,
  };
}

function question(over: Partial<PendingInteractionDecision> & { requestId: string }, input: Record<string, unknown> = {}): PendingDecision {
  return decision({
    interactionType: 'question',
    toolName: 'AskUserQuestion',
    request: {
      id: over.requestId,
      sessionId: 'sess-b',
      toolCall: { id: over.requestId, name: 'AskUserQuestion', input: { questions: [{ question: 'Which?', header: 'Pick', options: [{ label: 'Left' }, { label: 'Right' }] }], ...input } },
      requiresApproval: true,
    },
    ...over,
  });
}

/** Story 64.2: an open human confirmation card as the decisions list carries it. */
function confirmation(requestId: string, edited = false): PendingDecision {
  const card: HumanConfirmationCard = {
    id: requestId,
    action: 'runner-resume',
    callerSessionId: 'sess-b',
    callerProjectSlug: 'proj-b',
    createdAt: Date.now() - 60_000,
    status: 'open',
    content: { projectSlug: 'proj-b', instanceId: 'run-1', runName: 'nightly', reasons: [{ kind: 'interjection' }], callerTitle: 'Ask', edited },
  };
  return {
    projectSlug: 'proj-b',
    sessionId: 'sess-b',
    requestId,
    interactionType: 'confirmation',
    toolName: 'hammoc_runner_resume',
    requestedAt: card.createdAt,
    firstPrompt: 'Ask',
    card,
  };
}

/** Story 64.3: an open run-level card — its request carries a long value when `folded`. */
function runLevelDecision(requestId: string, folded = false): PendingDecision {
  const card = {
    id: requestId,
    action: 'run-level',
    callerSessionId: 'sess-b',
    callerProjectSlug: 'proj-b',
    createdAt: Date.now() - 60_000,
    status: 'open',
    content: {
      toolName: 'hammoc_session_start',
      launch: { kind: 'conversation', messageHead: 'Fix the tests' },
      projectSlug: 'proj-b',
      callerMode: 'acceptEdits',
      items: [folded ? { name: 'message', foldedChars: 900 } : { name: 'message', value: 'Fix the tests' }],
      callerTitle: 'Codex chat',
    },
  } as HumanConfirmationCard;
  return { projectSlug: 'proj-b', sessionId: 'sess-b', requestId, interactionType: 'confirmation', toolName: 'hammoc_session_start', requestedAt: card.createdAt, firstPrompt: 'Codex chat', card };
}

const onNavigate = vi.fn();
/** Renders the list with these cards — every row's details open unless `expand` is false. */
function renderList(items: PendingDecision[], omitted = 0, { expand = true } = {}) {
  const view = render(
    <MemoryRouter initialEntries={['/project/res/notifications']}>
      <Routes>
        <Route path="/project/res/notifications" element={<HamiNotificationsList onNavigate={onNavigate} />} />
        <Route path="/project/:slug/session/:id" element={<div data-testid="chat-page" />} />
      </Routes>
    </MemoryRouter>,
  );
  act(() => handlers.get('decisions:list')!({ items, omitted }));
  if (expand) {
    for (const button of screen.queryAllByTestId('hami-notification-details')) fireEvent.click(button);
  }
  return view;
}

describe('HamiNotificationsList — waiting cards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    handlers.clear();
    mockSocket.connected = true;
    api.news.mockResolvedValue({ items: [], omitted: 0, asOf: 0 });
    useChatStore.setState({ currentSessionProvider: 'claude' });
    usePreferencesStore.setState({ preferences: {} });
    useProjectStore.setState({
      projects: [
        { projectSlug: 'proj-b', originalPath: '/work/billing-app' } as ProjectInfo,
        { projectSlug: 'res', originalPath: '/home/me/.hammoc/representative', isRepresentativeResidence: true } as ProjectInfo,
      ],
    });
  });

  it('says so when nothing is waiting and nothing is unread', async () => {
    renderList([]);
    expect(await screen.findByTestId('hami-notifications-empty')).toHaveTextContent('알림이 없어요');
  });

  it('a row per card in server order — folder name, the assistant for the residence, else the slug — and its prompt', () => {
    renderList([
      decision({ requestId: 'r1', firstPrompt: 'fix the invoice export' }),
      decision({ requestId: 'r2', projectSlug: 'unknown-slug', sessionId: 'sess-c' }),
      decision({ requestId: 'r3', firstPrompt: 'second billing card' }),
      decision({ requestId: 'r4', projectSlug: 'res', sessionId: 'sess-r' }),
    ], 0, { expand: false });
    const rows = screen.getAllByTestId('decision-item');
    expect(rows.map((r) => within(r).getByTestId('hami-notification-project').textContent)).toEqual(['billing-app', 'unknown-slug', 'billing-app', 'Hami']);
    expect(within(rows[0]).getByTestId('hami-notification-title')).toHaveTextContent('fix the invoice export');
    expect(within(rows[1]).getByTestId('hami-notification-title')).toHaveTextContent('제목 없는 대화');
    expect(within(rows[0]).getByTestId('hami-notification-kind')).toHaveTextContent('선택 대기');
  });

  it('a row shows no card until its details are opened, and closes them again', () => {
    renderList([question({ requestId: 'q1', precedingMessage: 'Pick one' })], 0, { expand: false });
    const row = screen.getByTestId('decision-item');
    const details = within(row).getByTestId('hami-notification-details');
    expect(details).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('interactive-response-card')).not.toBeInTheDocument();
    expect(screen.queryByTestId('decision-preceding-message')).not.toBeInTheDocument();
    fireEvent.click(details);
    expect(details).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('interactive-response-card')).toBeInTheDocument();
    expect(screen.getByTestId('decision-preceding-message')).toHaveTextContent('Pick one');
    fireEvent.click(details);
    expect(screen.queryByTestId('interactive-response-card')).not.toBeInTheDocument();
  });

  it('tapping a row goes to its conversation and calls onNavigate — no answer sent', async () => {
    renderList([decision({ requestId: 'r1' })], 0, { expand: false });
    await userEvent.click(screen.getByTestId('hami-notification-open'));
    expect(screen.getByTestId('chat-page')).toBeInTheDocument();
    expect(onNavigate).toHaveBeenCalled();
    expect(mockSocket.emit).not.toHaveBeenCalledWith('decisions:respond', expect.anything(), expect.anything());
  });

  it('keeps every conversation\'s cards — no conversation is on screen here', () => {
    renderList([decision({ requestId: 'mine', projectSlug: 'res', sessionId: 'sess-residence' })]);
    expect(screen.getAllByTestId('decision-item')).toHaveLength(1);
  });

  // RU-03.2.3 v2 #16: a question card here is the item's body, as wide as the item's head row
  // and the confirmation cards beside it — not the conversation's 80% bubble width.
  it('draws a question card at the item\'s width, not the conversation bubble width', () => {
    renderList([question({ requestId: 'q1' })]);
    const card = screen.getByTestId('interactive-response-card');
    expect(card.className).not.toContain('max-w-[80%]');
    expect(card.className).toContain('w-full');
  });

  it('shows the runner mark on the row', () => {
    renderList([decision({ requestId: 'r1', runnerOwned: true })], 0, { expand: false });
    expect(within(screen.getByTestId('decision-item')).getByTestId('decision-runner')).toBeInTheDocument();
  });

  it('approving sends decisions:respond for that conversation and the card reads as answered', async () => {
    renderList([decision({ requestId: 'r1' })]);
    await userEvent.click(screen.getByLabelText('승인'));
    expect(mockSocket.emit).toHaveBeenCalledWith('decisions:respond', {
      sessionId: 'sess-b', requestId: 'r1', approved: true, interactionType: 'permission', response: undefined,
    }, expect.any(Function));
    act(() => lastAck()({ open: false }));
    expect(screen.queryByLabelText('승인')).not.toBeInTheDocument();
  });

  // RU-03.2.2 v2 #10: the confirmation card had no place for the hook's error line.
  it('a confirmation card answered while disconnected says so instead of only re-enabling its buttons', async () => {
    renderList([confirmation('c1')]);
    mockSocket.connected = false;
    await userEvent.click(screen.getByTestId('confirmation-approve'));
    expect(mockSocket.emit).not.toHaveBeenCalledWith('decisions:respond', expect.anything(), expect.anything());
    expect(screen.getByTestId('decision-confirmation-error')).toHaveAttribute('role', 'alert');
    expect(screen.getByTestId('decision-confirmation-error').textContent).toBeTruthy();
    expect(screen.getByTestId('confirmation-approve')).not.toBeDisabled();
  });

  // RU-03.2.2 v2 #1 A: re-asked within the list's debounce, the card never leaves the list.
  it('a confirmation card the server re-asks is answerable again here', async () => {
    renderList([confirmation('c1')]);
    await userEvent.click(screen.getByTestId('confirmation-approve'));
    expect(screen.getByTestId('confirmation-approve')).toBeDisabled();
    act(() => lastAck()({ open: true }));
    act(() => handlers.get('decisions:list')!({ items: [confirmation('c1')], omitted: 0 }));
    expect(screen.getByTestId('confirmation-approve')).not.toBeDisabled();
  });

  it('a disconnected socket shows the error state instead of sending', async () => {
    renderList([decision({ requestId: 'r1' })]);
    mockSocket.connected = false;
    await userEvent.click(screen.getByLabelText('승인'));
    expect(mockSocket.emit).not.toHaveBeenCalledWith('decisions:respond', expect.anything(), expect.anything());
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('a Codex blocking question is answerable', async () => {
    renderList([
      question({ requestId: 'q1', provider: 'codex' }),
      decision({ requestId: 'p1', provider: 'codex' }),
    ]);
    await userEvent.click(screen.getByLabelText('Left'));
    expect(mockSocket.emit).toHaveBeenCalledWith('decisions:respond', expect.objectContaining({ requestId: 'q1', interactionType: 'question' }), expect.any(Function));
  });

  // RU-03.2.3 verify12 new-C: the list gathers every project's questions, so a question's
  // relative image resolves in the item's project, not the last opened conversation's.
  it("a question's relative image resolves in the item's project", () => {
    useMessageStore.setState({ currentProjectSlug: 'proj-a' });
    renderList([question({ requestId: 'q1' }, { questions: [{ question: 'Keep ![flow](docs/flow.png)?', header: 'Pick', options: [{ label: 'Left' }, { label: 'Right' }] }] })]);
    expect(screen.getByRole('img', { name: 'flow' })).toHaveAttribute('src', '/api/projects/proj-b/fs/raw?path=docs%2Fflow.png');
    useMessageStore.setState({ currentProjectSlug: null });
  });

  // RU-03.2.3 v2 #15: a reject stops the turn on every engine — the list's cards say so
  // whatever the item's engine, an MCP tool approval included.
  it('every approval says its reject stops the turn, whatever the item engine', () => {
    renderList([
      decision({ requestId: 'p1', provider: 'claude' }),
      decision({
        requestId: 'p2',
        provider: 'codex',
        toolName: 'mcp__hammoc__hammoc_snippet_create',
        request: { id: 'p2', sessionId: 'sess-b', toolCall: { id: 'p2', name: 'mcp__hammoc__hammoc_snippet_create', input: { name: 'probe', body: 'x' } }, requiresApproval: true },
      }),
    ]);
    expect(screen.getAllByLabelText('거부 (턴 중단)')).toHaveLength(2);
    expect(screen.queryByLabelText('거절')).not.toBeInTheDocument();
  });

  // RU-03.2.3 v2 verify10 #15: the run-level pick's reject carries the same hint here too.
  it('a run-level pick says its reject stops the turn, with the shared hint', () => {
    renderList([
      decision({
        requestId: 'r1',
        toolName: 'mcp__hammoc__hammoc_runner_spawn',
        request: { id: 'r1', sessionId: 'sess-b', toolCall: { id: 'r1', name: 'mcp__hammoc__hammoc_runner_spawn', input: { source: 'return 1;' } }, requiresApproval: true, runLevelChoice: true },
      }),
    ]);
    expect(screen.getByTestId('run-level-choice')).toBeInTheDocument();
    expect(screen.getByLabelText('거부 (턴 중단)')).toHaveAttribute('title', '거부하면 턴 전체가 멈춥니다 — 거부 후 계속은 없습니다. 부분 응답은 유지됩니다.');
  });

  it('a plan approval is answered only in its conversation', () => {
    renderList([
      decision({ requestId: 'plan', toolName: 'ExitPlanMode', request: { id: 'plan', sessionId: 'sess-b', toolCall: { id: 'plan', name: 'ExitPlanMode', input: { plan: 'p' } }, requiresApproval: true } }),
    ]);
    expect(screen.getAllByTestId('decision-answer-in-conversation')).toHaveLength(1);
    expect(screen.queryByLabelText('승인')).not.toBeInTheDocument();
  });

  it('a Codex async question is answered right here too', async () => {
    renderList([question({ requestId: 'async', provider: 'codex' }, { codexAsync: true })]);
    expect(screen.queryByTestId('decision-answer-in-conversation')).not.toBeInTheDocument();
    await userEvent.click(screen.getByLabelText('Left'));
    expect(mockSocket.emit).toHaveBeenCalledWith('decisions:respond', expect.objectContaining({ requestId: 'async', interactionType: 'question' }), expect.any(Function));
  });

  it('Story 64.2 — a confirmation card is answered right here, by name', async () => {
    renderList([confirmation('c1')]);
    const item = screen.getByTestId('confirmation-card');
    expect(item).toHaveTextContent("'nightly' 재개 확인");
    expect(item).toHaveTextContent("'Ask' 대화의 AI가 재개를 요청했어요.");
    await userEvent.click(screen.getByTestId('confirmation-approve'));
    expect(mockSocket.emit).toHaveBeenCalledWith('decisions:respond', {
      sessionId: 'sess-b', requestId: 'c1', approved: true, interactionType: 'confirmation', response: undefined,
    }, expect.any(Function));
    expect(screen.getByTestId('confirmation-approve')).toBeDisabled();
  });

  it('Story 64.2 — a confirmation card with edited code is answered only in its conversation', () => {
    renderList([confirmation('c2', true)]);
    expect(screen.queryByTestId('confirmation-approve')).not.toBeInTheDocument();
    expect(screen.queryByTestId('confirmation-compare')).not.toBeInTheDocument();
    expect(screen.getByTestId('confirmation-answer-in-conversation')).toBeInTheDocument();
  });

  it('Story 64.3 — a run-level card is answered right here with Auto or Bypass (the level rides `response`)', async () => {
    renderList([runLevelDecision('l1')]);
    expect(screen.getByTestId('confirmation-card')).toHaveTextContent('실행 수준을 골라 주세요');
    // The caller's mode reads by its screen name, not a missing key.
    expect(screen.getByTestId('confirmation-card')).toHaveTextContent(joinParticleAfterBracket('이 대화의 권한(Edit Automatically)으로는'));
    expect(screen.getByTestId('confirmation-card')).not.toHaveTextContent('permissionModeLabel');
    expect(screen.queryByTestId('confirmation-approve')).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId('confirmation-run-bypass'));
    expect(mockSocket.emit).toHaveBeenCalledWith('decisions:respond', {
      sessionId: 'sess-b', requestId: 'l1', approved: true, interactionType: 'confirmation', response: 'bypassPermissions',
    }, expect.any(Function));
  });

  it('Story 64.4 — an in-progress card lists the running work and is answered right here', async () => {
    const card = {
      id: 'w1',
      action: 'tool-call',
      callerSessionId: 'sess-b',
      callerProjectSlug: 'proj-b',
      createdAt: Date.now() - 60_000,
      status: 'open',
      content: {
        toolName: 'hammoc_session_cleanup_phantom',
        toolTitle: 'Clean up phantom Hammoc sessions',
        grade: 'R5',
        global: false,
        projectSlugs: ['proj-c'],
        sessions: [],
        effect: { kind: 'worktree' },
        callerCeiling: 'auto',
        items: [{ name: 'confirm', value: 'proj-c' }],
        reasons: ['in-progress'],
        busy: { sessions: [{ projectSlug: 'proj-c', sessionId: 'sess-c', title: 'Busy chat' }], runs: [], moreSessions: 0, moreRuns: 0 },
      },
    } as HumanConfirmationCard;
    renderList([{ projectSlug: 'proj-b', sessionId: 'sess-b', requestId: 'w1', interactionType: 'confirmation', toolName: 'hammoc_session_cleanup_phantom', requestedAt: card.createdAt, firstPrompt: 'Ask', card }]);
    expect(screen.getByTestId('confirmation-card')).toHaveTextContent('다른 일이 도는 중이라');
    expect(screen.getByTestId('confirmation-busy-sessions')).toHaveTextContent('응답 중인 대화: Busy chat');
    expect(screen.getByRole('link', { name: 'Busy chat' })).toHaveAttribute('href', '/project/proj-c/session/sess-c');
    await userEvent.click(screen.getByTestId('confirmation-approve'));
    expect(mockSocket.emit).toHaveBeenCalledWith('decisions:respond', {
      sessionId: 'sess-b', requestId: 'w1', approved: true, interactionType: 'confirmation', response: undefined,
    }, expect.any(Function));
  });

  it('Story 64.3 — a card carrying a folded value (here a run-level one) is answered only in its conversation', () => {
    renderList([runLevelDecision('l2', true)]);
    expect(screen.queryByTestId('confirmation-run-auto')).not.toBeInTheDocument();
    expect(screen.queryByTestId('confirmation-show-value')).not.toBeInTheDocument();
    expect(screen.getByTestId('confirmation-answer-in-conversation')).toBeInTheDocument();
  });

  it('counts the overflow', () => {
    renderList([decision({ requestId: 'r1' })], 3);
    expect(screen.getByTestId('decisions-omitted')).toHaveTextContent('그 밖에 3개');
  });

  it('shows the assistant\'s message right above the card, as markdown, before the card', () => {
    renderList([
      question({ requestId: 'q1', precedingMessage: 'Two ways: **A** keeps the API, B is simpler.' }),
      question({ requestId: 'q2' }),
    ]);
    const [withMessage, without] = screen.getAllByTestId('decision-item');
    const message = within(withMessage).getByTestId('decision-preceding-message');
    expect(message).toHaveTextContent('Two ways: A keeps the API, B is simpler.');
    expect(message.querySelector('strong')).toHaveTextContent('A');
    // Above the card, as in the chat
    expect(message.compareDocumentPosition(within(withMessage).getByLabelText('Left')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(withMessage).queryByTestId('decision-preceding-truncated')).not.toBeInTheDocument();
    expect(within(without).queryByTestId('decision-preceding-message')).not.toBeInTheDocument();
  });

  it('a cut message above a card says only the beginning is shown', () => {
    renderList([decision({ requestId: 'r1', precedingMessage: 'Long analysis…', precedingMessageTruncated: true })]);
    expect(screen.getByTestId('decision-preceding-truncated')).toHaveTextContent('앞부분만 보여요. 전체는 대화로 가서 보세요.');
  });
});
