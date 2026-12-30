/**
 * Story 64.2 (AC 10): the human confirmation card above the chat input — open and ended
 * looks, the answer as `decisions:respond`, the edited-code comparison, and the REST read on
 * entry / socket push / re-read on reconnect.
 */

import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HumanConfirmationCard, HumanConfirmationState } from '@hammoc/shared';

const { listeners, mockSocket, api, runnerApi } = vi.hoisted(() => {
  const listeners: Record<string, (data: unknown) => void> = {};
  return {
    listeners,
    mockSocket: {
      connected: true,
      emit: vi.fn(),
      on: vi.fn((event: string, cb: (data: unknown) => void) => {
        listeners[event] = cb;
      }),
      off: vi.fn(),
    },
    api: { list: vi.fn(), source: vi.fn() },
    runnerApi: { getInstanceSource: vi.fn() },
  };
});

vi.mock('../../services/socket', () => ({ getSocket: () => mockSocket }));
vi.mock('../../services/api/confirmations', () => ({ confirmationsApi: api }));
vi.mock('../../services/api/scriptRunner', () => ({ scriptRunnerApi: runnerApi }));
vi.mock('../LazyDiffViewer', () => ({
  LazyDiffViewer: (props: { original: string; modified: string }) => (
    <div data-testid="mock-diff-viewer">{`${props.original}→${props.modified}`}</div>
  ),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
  }),
}));

import { HumanConfirmationCardView, HumanConfirmationCards, confirmationAnsweredInConversation, respondToConfirmation } from '../HumanConfirmationCard';

const SESSION = 'sess-1';

function card(over: Partial<HumanConfirmationCard> = {}): HumanConfirmationCard {
  return {
    id: 'card-1',
    action: 'runner-resume',
    callerSessionId: SESSION,
    callerProjectSlug: 'app',
    createdAt: 1,
    status: 'open',
    content: {
      projectSlug: 'app',
      instanceId: 'run-1',
      runName: 'nightly',
      reasons: [{ kind: 'interjection' }],
      cause: { sessionId: 'sess-x', by: 'person', via: 'direct', sessionTitle: 'Fix it' },
      callerTitle: 'Ask',
      edited: false,
    },
    ...over,
  } as HumanConfirmationCard;
}

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

const renderCards = () =>
  render(
    <MemoryRouter>
      <HumanConfirmationCards sessionId={SESSION} />
    </MemoryRouter>,
  );

describe('HumanConfirmationCards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSocket.connected = true;
    for (const key of Object.keys(listeners)) delete listeners[key];
  });

  it('reads the cards on entry and answers by the decisions event', async () => {
    api.list.mockResolvedValue({ sessionId: SESSION, cards: [card()] } satisfies HumanConfirmationState);
    renderCards();
    await settle();
    expect(api.list).toHaveBeenCalledWith(SESSION);
    expect(screen.getByTestId('confirmation-card')).toBeTruthy();
    expect(screen.getByText('confirmation.requester.here')).toBeTruthy();
    expect(screen.getByTestId('confirmation-open-run').getAttribute('href')).toBe('/project/app/runner/run-1');
    expect(screen.getByTestId('confirmation-open-cause').getAttribute('href')).toBe('/project/app/session/sess-x');

    fireEvent.click(screen.getByTestId('confirmation-approve'));
    expect(mockSocket.emit).toHaveBeenCalledWith('decisions:respond', {
      sessionId: SESSION,
      requestId: 'card-1',
      approved: true,
      interactionType: 'confirmation',
    }, expect.any(Function));
    expect((screen.getByTestId('confirmation-approve') as HTMLButtonElement).disabled).toBe(true);
  });

  it('a push replaces the cards — an ended card folds to one line; a reconnect reads again', async () => {
    api.list.mockResolvedValue({ sessionId: SESSION, cards: [card()] });
    renderCards();
    await settle();
    act(() => listeners['confirmation:cards']({ sessionId: 'other', cards: [] }));
    expect(screen.getByTestId('confirmation-card')).toBeTruthy();
    act(() => listeners['confirmation:cards']({ sessionId: SESSION, cards: [card({ status: 'approved', outcome: { skippedHeld: ['child'] } })] }));
    const ended = screen.getByTestId('confirmation-card-ended');
    expect(ended.getAttribute('data-status')).toBe('approved');
    expect(ended.textContent).toContain('confirmation.result.approvedSkipped');
    expect(ended.textContent).toContain('child');
    expect(screen.queryByTestId('confirmation-approve')).toBeNull();

    listeners.connect(undefined);
    await settle();
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('nothing to show → nothing drawn; offline answers send nothing', async () => {
    api.list.mockResolvedValue({ sessionId: SESSION, cards: [] });
    const { container } = renderCards();
    await settle();
    expect(container.innerHTML).toBe('');

    act(() => listeners['confirmation:cards']({ sessionId: SESSION, cards: [card()] }));
    mockSocket.connected = false;
    fireEvent.click(screen.getByTestId('confirmation-deny'));
    expect(mockSocket.emit).not.toHaveBeenCalled();
    expect(screen.getByText('confirmation.offline')).toBeTruthy();
  });

  // RU-03.2.2 v2 #2: the reconnect's read finds the card still open — it used to stay "sending".
  it('an answer the dropped connection never acknowledged frees the card again', async () => {
    api.list.mockResolvedValue({ sessionId: SESSION, cards: [card()] });
    renderCards();
    await settle();
    fireEvent.click(screen.getByTestId('confirmation-approve'));
    expect((screen.getByTestId('confirmation-approve') as HTMLButtonElement).disabled).toBe(true);
    act(() => listeners.disconnect(undefined));
    listeners.connect(undefined);
    await settle();
    expect((screen.getByTestId('confirmation-approve') as HTMLButtonElement).disabled).toBe(false);
  });

  it('a card the server says still waits after the answer is answerable again; a taken one stays sending', async () => {
    api.list.mockResolvedValue({ sessionId: SESSION, cards: [card()] });
    renderCards();
    await settle();
    fireEvent.click(screen.getByTestId('confirmation-approve'));
    const ack = mockSocket.emit.mock.calls.at(-1)![2] as (a: { open: boolean }) => void;
    act(() => ack({ open: false }));
    expect((screen.getByTestId('confirmation-approve') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('confirmation-deny'));
    const ack2 = mockSocket.emit.mock.calls.at(-1)![2] as (a: { open: boolean }) => void;
    act(() => ack2({ open: true }));
    expect((screen.getByTestId('confirmation-approve') as HTMLButtonElement).disabled).toBe(false);
  });

  // RU-03.2.2 v2 #3: a read asked before a push answered after it.
  it('a read answered after a newer push does not put the older cards back', async () => {
    let answer!: (state: HumanConfirmationState) => void;
    api.list.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    renderCards();
    act(() => listeners['confirmation:cards']({ sessionId: SESSION, cards: [card({ id: 'card-new' })] }));
    expect(screen.getAllByTestId('confirmation-card')).toHaveLength(1);
    answer({ sessionId: SESSION, cards: [] });
    await settle();
    expect(screen.getAllByTestId('confirmation-card')).toHaveLength(1);

    // A read asked after the last push still lands.
    api.list.mockResolvedValue({ sessionId: SESSION, cards: [] });
    listeners.connect(undefined);
    await settle();
    expect(screen.queryByTestId('confirmation-card')).toBeNull();
  });

  // An ended card's result line is a passing word, not a standing notice above the input.
  it('a card already ended when the conversation opens is not drawn; an open one still is', async () => {
    api.list.mockResolvedValue({
      sessionId: SESSION,
      cards: [card({ id: 'old', status: 'approved' }), card({ id: 'new' })],
    });
    renderCards();
    await settle();
    expect(screen.queryByTestId('confirmation-card-ended')).toBeNull();
    expect(screen.getAllByTestId('confirmation-card')).toHaveLength(1);

    // A reconnect read does not retire a card that ended while the conversation was open.
    act(() => listeners['confirmation:cards']({ sessionId: SESSION, cards: [card({ id: 'old', status: 'approved' }), card({ id: 'new', status: 'denied' })] }));
    expect(screen.getByTestId('confirmation-card-ended').getAttribute('data-status')).toBe('denied');
    api.list.mockResolvedValue({ sessionId: SESSION, cards: [card({ id: 'old', status: 'approved' }), card({ id: 'new', status: 'denied' })] });
    listeners.connect(undefined);
    await settle();
    expect(screen.getAllByTestId('confirmation-card-ended')).toHaveLength(1);
  });

  it('the entry read retires the cards it saw ended even when a newer push wins', async () => {
    let answer!: (state: HumanConfirmationState) => void;
    api.list.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    renderCards();
    act(() => listeners['confirmation:cards']({ sessionId: SESSION, cards: [card({ id: 'old', status: 'approved' })] }));
    answer({ sessionId: SESSION, cards: [card({ id: 'old', status: 'approved' })] });
    await settle();
    expect(screen.queryByTestId('confirmation-card-ended')).toBeNull();
  });

  it('a card that ends while the conversation is open stays until the next turn starts', async () => {
    api.list.mockResolvedValue({ sessionId: SESSION, cards: [card()] });
    const view = (isStreaming: boolean) => (
      <MemoryRouter>
        <HumanConfirmationCards sessionId={SESSION} isStreaming={isStreaming} />
      </MemoryRouter>
    );
    const { rerender, container } = render(view(true));
    await settle();
    // Answered during the turn that raised it — the result shows through that turn's end.
    act(() => listeners['confirmation:cards']({ sessionId: SESSION, cards: [card({ status: 'approved' })] }));
    expect(screen.getByTestId('confirmation-card-ended')).toBeTruthy();
    rerender(view(false));
    expect(screen.getByTestId('confirmation-card-ended')).toBeTruthy();
    // The next turn starts → the line goes; a card raised after that still shows.
    rerender(view(true));
    expect(container.innerHTML).toBe('');
    act(() => listeners['confirmation:cards']({ sessionId: SESSION, cards: [card({ status: 'approved' }), card({ id: 'card-2' })] }));
    expect(screen.getAllByTestId('confirmation-card')).toHaveLength(1);
    expect(screen.queryByTestId('confirmation-card-ended')).toBeNull();
  });
});

describe('HumanConfirmationCardView', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['denied', 'confirmation.result.denied'],
    ['already-handled', 'confirmation.result.alreadyHandled'],
    ['gone', 'confirmation.result.gone'],
    ['replaced', 'confirmation.result.replaced'],
    ['settling', 'confirmation.result.settling'],
  ] as const)('%s reads as one line', (status, text) => {
    render(
      <MemoryRouter>
        <HumanConfirmationCardView card={card({ status })} inConversation />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('confirmation-card-ended').textContent).toContain(text);
  });

  it('failed shows the reason', () => {
    render(
      <MemoryRouter>
        <HumanConfirmationCardView card={card({ status: 'failed', outcome: { reason: 'relocating' } })} inConversation />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('confirmation-card-ended').textContent).toContain('relocating');
  });

  it('an edited request compares the AI code with the run source', async () => {
    api.source.mockResolvedValue({ source: 'fixed();' });
    runnerApi.getInstanceSource.mockResolvedValue({ originalSource: 'a', currentSource: 'broken();', modified: false, scriptName: 'x' });
    const c = card({ content: { ...card().content, edited: true } });
    render(
      <MemoryRouter>
        <HumanConfirmationCardView card={c} inConversation onRespond={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.getByText('confirmation.runnerResume.guideEdited')).toBeTruthy();
    fireEvent.click(screen.getByTestId('confirmation-compare'));
    await settle();
    expect(api.source).toHaveBeenCalledWith(SESSION, 'card-1');
    expect(runnerApi.getInstanceSource).toHaveBeenCalledWith('app', 'run-1');
    expect(screen.getByTestId('mock-diff-viewer').textContent).toBe('broken();→fixed();');
  });

  it('a redrawn card says the state changed; without onRespond it has no buttons', () => {
    render(
      <MemoryRouter>
        <HumanConfirmationCardView card={card({ reasked: true })} inConversation={false} />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('confirmation-reasked')).toBeTruthy();
    expect(screen.getByText(/confirmation\.requester\.titled/)).toBeTruthy();
    expect(screen.queryByTestId('confirmation-approve')).toBeNull();
    expect(screen.getByTestId('confirmation-answer-in-conversation')).toBeTruthy();
  });
});

// ── Story 64.3 ───────────────────────────────────────────────────────────────────────────

const toolCard = (over: Partial<Record<string, unknown>> = {}) =>
  ({
    id: 'card-t',
    action: 'tool-call',
    callerSessionId: SESSION,
    callerProjectSlug: 'app',
    createdAt: 1,
    status: 'open',
    content: {
      toolName: 'hammoc_project_permission_settings_update',
      toolTitle: "Change a project's permission settings",
      grade: 'R3',
      global: false,
      projectSlugs: ['app'],
      sessions: [],
      effect: { kind: 'permission-mode', current: 'default', next: 'bypassPermissions' },
      callerCeiling: 'auto × workspace-write',
      callerCodex: { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' },
      items: [
        { name: 'permissionMode', value: 'bypassPermissions' },
        { name: 'notes', foldedChars: 900 },
      ],
      screenHint: 'Project settings',
      callerTitle: 'Ask',
    },
    ...over,
  }) as unknown as HumanConfirmationCard;

const levelCard = (over: Partial<Record<string, unknown>> = {}) =>
  ({
    id: 'card-l',
    action: 'run-level',
    callerSessionId: SESSION,
    callerProjectSlug: 'app',
    createdAt: 1,
    status: 'open',
    content: { toolName: 'hammoc_runner_spawn', launch: { kind: 'script', scriptName: 'nightly' }, projectSlug: 'app', callerMode: 'acceptEdits', items: [{ name: 'scriptName', value: 'nightly' }] },
    ...over,
  }) as unknown as HumanConfirmationCard;

describe('Story 64.3 — the new card kinds', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSocket.connected = true;
  });

  it('a resume card lists its reasons and the level the run goes on at', () => {
    const c = card({ content: { ...card().content, cause: undefined, reasons: [{ kind: 'wide-ceiling', own: 'bypassPermissions' }] } } as Partial<HumanConfirmationCard>);
    render(
      <MemoryRouter>
        <HumanConfirmationCardView card={c} inConversation onRespond={vi.fn()} />
      </MemoryRouter>,
    );
    const reasons = screen.getAllByTestId('confirmation-reason').map((n) => n.textContent);
    expect(reasons[0]).toBe('confirmation.runnerResume.reasonWide');
    expect(reasons[1]).toContain('confirmation.runnerResume.levelOne');
    expect(reasons[1]).toContain('permissionModeLabel.bypass');
  });

  it('a tree member and its root, both wider at different levels → both levels; a message hold too → its cause first', () => {
    const c = card({
      content: { ...card().content, reasons: [{ kind: 'interjection' }, { kind: 'wide-ceiling', own: 'auto', root: 'bypassPermissions' }] },
    } as Partial<HumanConfirmationCard>);
    render(
      <MemoryRouter>
        <HumanConfirmationCardView card={c} inConversation />
      </MemoryRouter>,
    );
    const reasons = screen.getAllByTestId('confirmation-reason').map((n) => n.textContent ?? '');
    expect(reasons[0]).toContain('confirmation.runnerResume.cause');
    expect(reasons[2]).toContain('confirmation.runnerResume.levelBoth');
  });

  it('a tool-call card: what, where, now → new, why, the screen place and the request; Allow sends a plain approval', () => {
    render(
      <MemoryRouter>
        <HumanConfirmationCardView card={toolCard()} inConversation onRespond={(approved, level) => respondToConfirmation(toolCard(), approved, level, vi.fn())} />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('confirmation-card').getAttribute('data-action')).toBe('tool-call');
    expect(screen.getByTestId('confirmation-tool').textContent).toContain('hammoc_project_permission_settings_update');
    expect(screen.getByTestId('confirmation-effect').textContent).toContain('confirmation.toolCall.effectPermissionMode');
    expect(screen.getByTestId('confirmation-effect').textContent).toContain('permissionModeLabel.bypass');
    expect(screen.getByTestId('confirmation-why-needs-bypass').textContent).toBe(
      'confirmation.toolCall.why:{"ceiling":"codexControls.approval.auto.label × codexControls.sandbox.workspace-write.label"}',
    );
    expect(screen.getByText(/confirmation\.toolCall\.screen.*Project settings/)).toBeTruthy();
    expect(screen.getByText('bypassPermissions')).toBeTruthy();
    expect(screen.getByText('confirmation.requesterAsk.here')).toBeTruthy();
    fireEvent.click(screen.getByTestId('confirmation-approve'));
    expect(mockSocket.emit).toHaveBeenCalledWith('decisions:respond', { sessionId: SESSION, requestId: 'card-t', approved: true, interactionType: 'confirmation' }, expect.any(Function));
  });

  it('a folded value is read over REST only in its conversation\'s card', async () => {
    api.source.mockResolvedValue({ source: null, values: { notes: 'long text' } });
    const { unmount } = render(
      <MemoryRouter>
        <HumanConfirmationCardView card={toolCard()} inConversation onRespond={vi.fn()} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByTestId('confirmation-show-value'));
    await settle();
    expect(api.source).toHaveBeenCalledWith(SESSION, 'card-t');
    expect(screen.getByTestId('confirmation-value').textContent).toBe('long text');
    unmount();
    render(
      <MemoryRouter>
        <HumanConfirmationCardView card={toolCard()} inConversation={false} />
      </MemoryRouter>,
    );
    expect(screen.queryByTestId('confirmation-show-value')).toBeNull();
    expect(screen.getByTestId('confirmation-answer-in-conversation').textContent).toBe('confirmation.answerInConversationValues');
  });

  it.each([
    ['confirmation-run-auto', 'auto'],
    ['confirmation-run-bypass', 'bypassPermissions'],
  ] as const)('a run-level card: %s sends that level as the response', (testId, level) => {
    render(
      <MemoryRouter>
        <HumanConfirmationCardView card={levelCard()} inConversation onRespond={(approved, picked) => respondToConfirmation(levelCard(), approved, picked, vi.fn())} />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('confirmation-launch').textContent).toContain('confirmation.runLevel.launchScript');
    expect(screen.queryByTestId('confirmation-approve')).toBeNull();
    fireEvent.click(screen.getByTestId(testId));
    expect(mockSocket.emit).toHaveBeenCalledWith('decisions:respond', { sessionId: SESSION, requestId: 'card-l', approved: true, interactionType: 'confirmation', response: level }, expect.any(Function));
  });

  it('an approved launch reads its level and links the run it started; a failed call shows the reason', () => {
    const { unmount } = render(
      <MemoryRouter>
        <HumanConfirmationCardView card={levelCard({ status: 'approved', outcome: { runLevel: 'auto', summary: 'Spawned.', instanceId: 'inst-9', projectSlug: 'app' } })} inConversation />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('confirmation-card-ended').textContent).toContain('confirmation.result.approvedLaunch');
    expect(screen.getByTestId('confirmation-open-started').getAttribute('href')).toBe('/project/app/runner/inst-9');
    unmount();
    render(
      <MemoryRouter>
        <HumanConfirmationCardView card={toolCard({ status: 'failed', outcome: { reason: 'Refused: busy.' } })} inConversation />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('confirmation-card-ended').textContent).toContain('confirmation.result.failedCall');
    expect(screen.getByTestId('confirmation-card-ended').textContent).toContain('Refused: busy.');
  });

  it('confirmationAnsweredInConversation — edited code or a folded value', () => {
    expect(confirmationAnsweredInConversation(card())).toBe(false);
    expect(confirmationAnsweredInConversation(card({ content: { ...card().content, edited: true } } as Partial<HumanConfirmationCard>))).toBe(true);
    expect(confirmationAnsweredInConversation(toolCard())).toBe(true);
    expect(confirmationAnsweredInConversation(levelCard())).toBe(false);
  });
});

// ── Story 64.4 ───────────────────────────────────────────────────────────────────────────

const busyCard = (content: Partial<Record<string, unknown>> = {}) =>
  toolCard({
    content: {
      toolName: 'hammoc_project_delete',
      toolTitle: 'Delete a Hammoc project',
      grade: 'R5',
      global: false,
      projectSlugs: ['other'],
      sessions: [],
      effect: { kind: 'worktree' },
      callerCeiling: 'auto',
      items: [{ name: 'projectSlug', value: 'other' }],
      reasons: ['in-progress'],
      busy: {
        sessions: [{ projectSlug: 'other', sessionId: 'sess-b', title: 'Busy chat' }, { projectSlug: 'other', sessionId: 'sess-c' }],
        runs: [{ projectSlug: 'other', instanceId: 'run-9', name: 'Nightly' }],
        moreSessions: 3,
        moreRuns: 0,
      },
      ...content,
    },
  });

describe('Story 64.4 — a card for work in progress', () => {
  const renderView = (c: HumanConfirmationCard) =>
    render(
      <MemoryRouter>
        <HumanConfirmationCardView card={c} inConversation onRespond={vi.fn()} />
      </MemoryRouter>,
    );

  it('the in-progress reason, the conversations and runs as links, how many more; no Bypass sentence', () => {
    renderView(busyCard());
    expect(screen.getByTestId('confirmation-why-in-progress').textContent).toBe('confirmation.toolCall.whyInProgress');
    expect(screen.getByTestId('confirmation-effect').textContent).toBe('confirmation.toolCall.effectWorktree');
    const sessions = screen.getByTestId('confirmation-busy-sessions');
    expect(sessions.querySelectorAll('a')[0].getAttribute('href')).toBe('/project/other/session/sess-b');
    expect(sessions.querySelectorAll('a')[0].textContent).toBe('Busy chat');
    expect(sessions.querySelectorAll('a')[1].textContent).toBe('sess-c');
    expect(sessions.textContent).toContain('confirmation.toolCall.more:{"count":3}');
    const runs = screen.getByTestId('confirmation-busy-runs');
    expect(runs.querySelector('a')?.getAttribute('href')).toBe('/project/other/runner/run-9');
    expect(runs.textContent).not.toContain('confirmation.toolCall.more');
    expect(screen.queryByText(/confirmation\.toolCall\.why:/)).toBeNull();
    expect(screen.queryByTestId('confirmation-runs-block')).toBeNull();
  });

  it('both reasons (a rewind off Bypass) → the in-progress list and the Bypass sentence', () => {
    renderView(busyCard({ reasons: ['in-progress', 'needs-bypass'], effect: { kind: 'rewind' } }));
    expect(screen.getByTestId('confirmation-why-in-progress')).toBeTruthy();
    expect(screen.getByText(/confirmation\.toolCall\.why:.*auto/)).toBeTruthy();
    expect(screen.getByTestId('confirmation-effect').textContent).toBe('confirmation.toolCall.effectRewind');
  });

  it('a project delete with a live run → the stop-first line', () => {
    renderView(busyCard({ runsBlock: true }));
    expect(screen.getByTestId('confirmation-runs-block').textContent).toBe('confirmation.toolCall.runsBlock');
  });

  it('a 64.3 card (no reasons field) reads as needs Bypass, as before', () => {
    renderView(toolCard());
    expect(screen.queryByTestId('confirmation-why-in-progress')).toBeNull();
    expect(screen.getByText(/confirmation\.toolCall\.why:/)).toBeTruthy();
  });
});

// ── Story 64.5 ───────────────────────────────────────────────────────────────────────────

const scheduleCard = (effect: Partial<Record<string, unknown>> = {}) =>
  toolCard({
    content: {
      toolName: 'hammoc_schedule_create',
      toolTitle: 'Create a prompt reservation',
      global: false,
      projectSlugs: ['other'],
      sessions: [{ sessionId: 'sess-t', title: 'Target chat' }],
      effect: {
        kind: 'schedule',
        nextFireAt: Date.UTC(2027, 0, 15, 8, 0),
        timezone: 'UTC',
        recurrence: { kind: 'daily', hour: 9, minute: 5 },
        mode: 'acceptEdits',
        targetMode: 'bypassPermissions',
        ...effect,
      },
      callerCeiling: 'acceptEdits',
      items: [{ name: 'prompt', value: 'check the build' }],
      screenHint: 'Settings › Schedules',
      reasons: ['other-project-session'],
    },
  });

describe("Story 64.5 — a reservation on another project's conversation", () => {
  const renderView = (c: HumanConfirmationCard) =>
    render(
      <MemoryRouter>
        <HumanConfirmationCardView card={c} inConversation onRespond={vi.fn()} />
      </MemoryRouter>,
    );

  it('no grade, the target conversation as a link, when and with which permission, the reason; no Bypass sentence', () => {
    renderView(scheduleCard());
    expect(screen.getByTestId('confirmation-tool').textContent).toBe('hammoc_schedule_create');
    const target = screen.getByTestId('confirmation-schedule-target').querySelector('a')!;
    expect(target.getAttribute('href')).toBe('/project/other/session/sess-t');
    expect(target.textContent).toBe('Target chat');
    const fires = screen.getByTestId('confirmation-effect').textContent!;
    expect(fires).toMatch(/^confirmation\.toolCall\.scheduleFires:/);
    expect(fires).toContain('"timezone":"UTC"');
    expect(fires).toContain('schedules.recurrence.dailyAt:{\\"time\\":\\"09:05\\"}');
    expect(screen.getByTestId('confirmation-schedule-mode').textContent).toMatch(/^confirmation\.toolCall\.scheduleMode:/);
    expect(screen.getByText(/confirmation\.toolCall\.scheduleTargetMode:/)).toBeTruthy();
    expect(screen.getByTestId('confirmation-why-other-project').textContent).toMatch(/^confirmation\.toolCall\.whyOtherProject/);
    expect(screen.queryByTestId('confirmation-schedule-runner')).toBeNull();
    expect(screen.queryByText(/confirmation\.toolCall\.why:/)).toBeNull();
    expect(screen.queryByTestId('confirmation-why-in-progress')).toBeNull();
  });

  it('a run holding the target → the interjection line', () => {
    renderView(scheduleCard({ runnerHeld: true }));
    expect(screen.getByTestId('confirmation-schedule-runner').textContent).toBe('confirmation.toolCall.scheduleRunnerHeld');
  });

  it('a graded card still names its grade', () => {
    renderView(busyCard());
    expect(screen.getByTestId('confirmation-tool').textContent).toBe('confirmation.toolCall.what:{"tool":"hammoc_project_delete","grade":"R5"}');
  });
});

// ── ISSUE-170 ────────────────────────────────────────────────────────────────────────────

describe('ISSUE-170 — a Codex conversation without full access changing something of no project', () => {
  const narrowCard = (content: Partial<Record<string, unknown>>) =>
    toolCard({
      content: {
        toolName: 'hammoc_snippet_update',
        toolTitle: 'Update a snippet',
        grade: 'R2',
        global: true,
        projectSlugs: [],
        sessions: [],
        effect: { kind: 'change' },
        callerCeiling: 'auto × workspace-write',
        callerCodex: { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' },
        items: [{ name: 'name', value: 'review' }],
        reasons: ['narrow-sandbox'],
        ...content,
      },
    });
  const renderView = (c: HumanConfirmationCard) =>
    render(
      <MemoryRouter>
        <HumanConfirmationCardView card={c} inConversation onRespond={vi.fn()} />
      </MemoryRouter>,
    );

  it('names the grade, the place of no project, an ordinary change and the sandbox reason; no Bypass sentence', () => {
    renderView(narrowCard({}));
    expect(screen.getByTestId('confirmation-tool').textContent).toBe('confirmation.toolCall.what:{"tool":"hammoc_snippet_update","grade":"R2"}');
    expect(screen.getByText('confirmation.toolCall.whereGlobal')).toBeTruthy();
    expect(screen.getByTestId('confirmation-effect').textContent).toBe('confirmation.toolCall.effectChange');
    expect(screen.getByTestId('confirmation-why-narrow-sandbox').textContent).toBe(
      'confirmation.toolCall.whyNarrowSandbox:{"ceiling":"codexControls.approval.auto.label × codexControls.sandbox.workspace-write.label"}',
    );
    expect(screen.queryByText(/confirmation\.toolCall\.why:/)).toBeNull();
  });

  it('a plain deletion reads as a deletion; with Bypass wanted too, both reasons show', () => {
    renderView(narrowCard({ grade: 'R5', effect: { kind: 'delete' } }));
    expect(screen.getByTestId('confirmation-effect').textContent).toBe('confirmation.toolCall.effectDelete');
    cleanup();
    renderView(narrowCard({ grade: 'R4', effect: { kind: 'code-surface' }, reasons: ['narrow-sandbox', 'needs-bypass'] }));
    expect(screen.getByTestId('confirmation-why-narrow-sandbox')).toBeTruthy();
    expect(screen.getByText(/confirmation\.toolCall\.why:/)).toBeTruthy();
  });
});

// ── RU-03.2.2 v2 #24 (verify19 신규-C) ───────────────────────────────────────────────────

describe('HumanConfirmationCardView — the Bypass reason line names the mode by its screen name', () => {
  const renderView = (c: HumanConfirmationCard) =>
    render(
      <MemoryRouter>
        <HumanConfirmationCardView card={c} inConversation onRespond={vi.fn()} />
      </MemoryRouter>,
    );
  const bypassCard = (callerCeiling: string) => {
    const { callerCodex: _codex, ...base } = toolCard().content as unknown as Record<string, unknown>;
    return toolCard({ content: { ...base, callerCeiling, reasons: ['needs-bypass'] } });
  };

  it.each([
    ['default', 'global.permissionModeLabel.default'],
    ['acceptEdits', 'global.permissionModeLabel.acceptEdits'],
    ['auto', 'global.permissionModeLabel.auto'],
  ])('a Claude conversation at %s reads as the settings screen name', (mode, label) => {
    renderView(bypassCard(mode));
    expect(screen.getByTestId('confirmation-why-needs-bypass').textContent).toBe(`confirmation.toolCall.why:{"ceiling":"${label}"}`);
  });

  it("an older server's Codex card (text only, no approval × sandbox pair) keeps its text", () => {
    renderView(bypassCard('on-request × read-only'));
    expect(screen.getByTestId('confirmation-why-needs-bypass').textContent).toBe('confirmation.toolCall.why:{"ceiling":"on-request × read-only"}');
  });
});

// ── RU-05.1 v2 #18 (verify23 신규-A) ─────────────────────────────────────────────────────

describe('HumanConfirmationCardView — a Codex caller reads by the input row chip names', () => {
  const renderView = (c: HumanConfirmationCard) =>
    render(
      <MemoryRouter>
        <HumanConfirmationCardView card={c} inConversation onRespond={vi.fn()} />
      </MemoryRouter>,
    );
  const ASK_WRITE = 'codexControls.approval.untrusted.label × codexControls.sandbox.workspace-write.label';
  const codexCard = (content: Record<string, unknown>) =>
    toolCard({
      content: {
        ...(toolCard().content as unknown as Record<string, unknown>),
        callerCeiling: 'untrusted × workspace-write',
        callerCodex: { approvalPolicy: 'untrusted', sandboxPolicy: 'workspace-write' },
        ...content,
      },
    });

  it('the narrow-sandbox and needs-bypass lines name Ask × Write, not untrusted', () => {
    renderView(codexCard({ grade: 'R4', global: true, projectSlugs: [], effect: { kind: 'code-surface' }, reasons: ['narrow-sandbox', 'needs-bypass'] }));
    const narrow = screen.getByTestId('confirmation-why-narrow-sandbox').textContent ?? '';
    const bypass = screen.getByTestId('confirmation-why-needs-bypass').textContent ?? '';
    expect(narrow).toBe(`confirmation.toolCall.whyNarrowSandbox:{"ceiling":"${ASK_WRITE}"}`);
    expect(bypass).toBe(`confirmation.toolCall.why:{"ceiling":"${ASK_WRITE}"}`);
    expect(narrow).not.toContain('untrusted ×');
    expect(bypass).not.toContain('untrusted ×');
  });

  it('the Codex policy effect line names both sides by the chip names', () => {
    renderView(
      codexCard({
        effect: {
          kind: 'codex-policy',
          current: { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' },
          next: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' },
        },
        reasons: ['needs-bypass'],
      }),
    );
    expect(screen.getByTestId('confirmation-effect').textContent).toBe(
      'confirmation.toolCall.effectCodexPolicy:{"current":"codexControls.approval.auto.label × codexControls.sandbox.workspace-write.label","next":"codexControls.approval.never.label × codexControls.sandbox.danger-full-access.label"}',
    );
  });

  it("an older server's card without the pair falls back to its text", () => {
    const { callerCodex: _codex, ...base } = codexCard({ reasons: ['narrow-sandbox'] }).content as unknown as Record<string, unknown>;
    renderView(toolCard({ content: base }));
    expect(screen.getByTestId('confirmation-why-narrow-sandbox').textContent).toBe('confirmation.toolCall.whyNarrowSandbox:{"ceiling":"untrusted × workspace-write"}');
  });

  it('a value this client does not know stays as is', () => {
    renderView(codexCard({ callerCodex: { approvalPolicy: 'on-failure', sandboxPolicy: 'workspace-write' }, reasons: ['needs-bypass'] }));
    expect(screen.getByTestId('confirmation-why-needs-bypass').textContent).toBe('confirmation.toolCall.why:{"ceiling":"on-failure × codexControls.sandbox.workspace-write.label"}');
  });

  it('a Claude caller (no pair) still reads by the mode screen name', () => {
    const { callerCodex: _codex, ...base } = toolCard().content as unknown as Record<string, unknown>;
    renderView(toolCard({ content: { ...base, callerCeiling: 'default', reasons: ['needs-bypass'] } }));
    expect(screen.getByTestId('confirmation-why-needs-bypass').textContent).toBe('confirmation.toolCall.why:{"ceiling":"global.permissionModeLabel.default"}');
  });
});
