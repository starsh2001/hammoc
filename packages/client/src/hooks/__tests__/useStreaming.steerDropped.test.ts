/**
 * Story BS-32 — steers a stop dropped unexecuted: live bubble marking, the
 * turn-end card, and the sending tab's one-time input restore. Story 59.2 —
 * the same restore for a runner resume leg's drop and for a message a held
 * conversation refused because its interjection could not be recorded.
 */

// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useStreaming } from '../useStreaming';
import { useChatStore } from '../../stores/chatStore';
import { useMessageStore } from '../../stores/messageStore';
import { createMockSocket } from '../../test-utils/mockSocket';
import * as socketModule from '../../services/socket';
import i18n from '../../i18n';

vi.mock('../../services/socket', () => ({
  getSocket: vi.fn(),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
  forceReconnect: vi.fn(),
  disconnectSocket: vi.fn(),
}));

const MINE = '0b5c9d3e-7f41-4a8e-9c2d-1e6f3a4b5c6d';
const THEIRS = '7d2a1c4b-3e5f-4a6b-8c9d-0e1f2a3b4c5d';

describe('useStreaming — steer:dropped (Story BS-32)', () => {
  let mockSocket: ReturnType<typeof createMockSocket>;

  beforeEach(() => {
    mockSocket = createMockSocket();
    vi.mocked(socketModule.getSocket).mockReturnValue(mockSocket as unknown as ReturnType<typeof socketModule.getSocket>);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      queueMicrotask(() => cb(0));
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    useChatStore.setState({
      isStreaming: true,
      streamingSessionId: 'session-1',
      streamingMessageId: 'msg-1',
      streamingSegments: [{ type: 'text', content: 'working…' }],
      streamingStartedAt: new Date(),
      currentSessionProvider: 'claude',
      compactionPhase: null,
      isSessionLocked: false,
      ownSteerIds: [],
      droppedSteers: [],
      inputRestore: null,
    });
    useMessageStore.setState({
      messages: [],
      currentProjectSlug: 'test-project',
      currentSessionId: 'session-1',
      isLoading: false,
      error: null,
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const steered = (content: string, steerId: string) =>
    mockSocket.trigger('user:steered', { sessionId: 'session-1', content, steerId, timestamp: new Date().toISOString() });
  const dropped = (...steers: Array<{ id: string; content: string }>) =>
    mockSocket.trigger('steer:dropped', { sessionId: 'session-1', steers });
  const userSegments = () => useChatStore.getState().streamingSegments.filter((s) => s.type === 'user');

  it('dims the bubble at once, restores this tab\'s own text, and adds the card after the stop card', async () => {
    renderHook(() => useStreaming());
    useChatStore.getState().registerOwnSteer(MINE);
    steered('stop me', MINE);
    await act(async () => {});

    dropped({ id: MINE, content: 'stop me' });
    expect(userSegments()).toEqual([expect.objectContaining({ steerId: MINE, dropped: true })]);
    expect(useChatStore.getState().inputRestore).toEqual({ text: 'stop me', seq: 1 });

    mockSocket.trigger('stream:detached', { sessionId: 'session-1', reason: 'user-abort' });
    mockSocket.trigger('stream:complete-messages', {
      sessionId: 'session-1',
      aborted: true,
      messages: [{ id: 'confirmed-1', type: 'assistant', content: 'partial', timestamp: new Date().toISOString() }],
    });

    const messages = useMessageStore.getState().messages;
    expect(messages.map((m) => m.subtype ?? m.type)).toEqual(['assistant', 'abort', 'steer-dropped']);
    const card = messages[2];
    expect(card.droppedSteers).toEqual(['stop me']);
    expect(card.content).toBe(`${i18n.t('chat:steerDropped.card', { count: 1 })} ${i18n.t('chat:steerDropped.restored')}`);
    // Turn-scoped state is gone with the turn.
    expect(useChatStore.getState().droppedSteers).toEqual([]);
    expect(useChatStore.getState().ownSteerIds).toEqual([]);
  });

  it('another viewer gets the card only — no input restore, no "returned" note', () => {
    renderHook(() => useStreaming());
    steered('theirs', THEIRS);
    dropped({ id: THEIRS, content: 'theirs' });

    expect(useChatStore.getState().inputRestore).toBeNull();
    mockSocket.trigger('stream:complete-messages', { sessionId: 'session-1', aborted: true, messages: [] });
    const card = useMessageStore.getState().messages.find((m) => m.subtype === 'steer-dropped');
    expect(card?.content).toBe(i18n.t('chat:steerDropped.card', { count: 1 }));
    expect(card?.droppedSteers).toEqual(['theirs']);
  });

  it('a non-stop exit puts the card at the turn end without a stop card', () => {
    renderHook(() => useStreaming());
    dropped({ id: THEIRS, content: 'after an error' });
    mockSocket.trigger('stream:complete-messages', {
      sessionId: 'session-1',
      messages: [{ id: 'confirmed-1', type: 'assistant', content: 'answer', timestamp: new Date().toISOString() }],
    });

    expect(useMessageStore.getState().messages.map((m) => m.subtype ?? m.type)).toEqual(['assistant', 'steer-dropped']);
  });

  it('several of this tab\'s steers come back in the order sent, separated by a blank line', () => {
    renderHook(() => useStreaming());
    useChatStore.getState().registerOwnSteer(MINE);
    useChatStore.getState().registerOwnSteer(THEIRS);
    dropped({ id: MINE, content: 'first' }, { id: THEIRS, content: 'second' });

    expect(useChatStore.getState().inputRestore?.text).toBe('first\n\nsecond');
  });

  it('a reconnect replay of the same steer:dropped restores nothing twice', () => {
    renderHook(() => useStreaming());
    useChatStore.getState().registerOwnSteer(MINE);
    dropped({ id: MINE, content: 'stop me' });
    expect(useChatStore.getState().inputRestore?.seq).toBe(1);
    useChatStore.getState().consumeInputRestore(1);

    useChatStore.getState().restoreStreaming('session-1');
    mockSocket.trigger('stream:buffer-replay', {
      sessionId: 'session-1',
      events: [
        { event: 'user:steered', data: { sessionId: 'session-1', content: 'stop me', steerId: MINE }, ts: 1000 },
        { event: 'steer:dropped', data: { sessionId: 'session-1', steers: [{ id: MINE, content: 'stop me' }] }, ts: 2000 },
      ],
    });

    expect(useChatStore.getState().inputRestore).toBeNull();
    expect(userSegments()).toEqual([expect.objectContaining({ steerId: MINE, dropped: true })]);
    expect(useChatStore.getState().droppedSteers).toHaveLength(1);
  });

  it("Story 59.2 — a script runner's resume leg sends the same payload: this tab's steer comes back to its input", () => {
    renderHook(() => useStreaming());
    useChatStore.getState().registerOwnSteer(MINE);
    steered('too late for the runner', MINE);
    // The resume leg emits it through the runner turn's stream, exactly the chat-turn shape.
    dropped({ id: MINE, content: 'too late for the runner' });
    expect(useChatStore.getState().inputRestore).toEqual({ text: 'too late for the runner', seq: 1 });
    expect(userSegments()).toEqual([expect.objectContaining({ steerId: MINE, dropped: true })]);
  });

  it('Story 59.2 — a refused send (interjection unrecorded) restores its text and ends the pending turn', () => {
    renderHook(() => useStreaming());
    mockSocket.trigger('error', { code: 'INTERJECTION_UNRECORDED', message: 'not recorded', restoreContent: 'my message', restoreSource: 'send' });
    expect(useChatStore.getState().inputRestore).toEqual({ text: 'my message', seq: 1, refused: 'my message' });
    expect(useChatStore.getState().isStreaming).toBe(false);
  });

  it('Story 59.2 — a refused chain item restores its text and leaves the running turn alone', () => {
    renderHook(() => useStreaming());
    mockSocket.trigger('error', { code: 'INTERJECTION_UNRECORDED', message: 'not recorded', restoreContent: 'queued text', restoreSource: 'chain' });
    expect(useChatStore.getState().inputRestore).toEqual({ text: 'queued text', seq: 1, refused: 'queued text' });
    expect(useChatStore.getState().isStreaming).toBe(true);
    expect(useChatStore.getState().streamingSegments).toEqual([{ type: 'text', content: 'working…' }]);
  });

  it('RU-01.2.1 v2 verify2 #34 — a send refused before its turn restores its text and still ends the pending turn', () => {
    renderHook(() => useStreaming());
    mockSocket.trigger('error', { code: 'CHAT_ERROR', message: 'Snippet parse error: loop', restoreContent: '%cyca now', restoreSource: 'send' });
    expect(useChatStore.getState().inputRestore).toEqual({ text: '%cyca now', seq: 1, refused: '%cyca now' });
    expect(useChatStore.getState().isStreaming).toBe(false);
  });

  it('RU-01.2.1 v2 verify2 #34 — a refused queue add restores its text and leaves the running turn alone', () => {
    renderHook(() => useStreaming());
    mockSocket.trigger('error', { turnUnaffected: true, code: 'CHAIN_MAX_EXCEEDED', message: 'full', restoreContent: 'next step', restoreSource: 'chain' });
    expect(useChatStore.getState().inputRestore).toEqual({ text: 'next step', seq: 1, refused: 'next step' });
    expect(useChatStore.getState().isStreaming).toBe(true);
  });

  it('RU-03.3 v2 #31 — a refused send of attachments alone (no text) still hands them back', () => {
    renderHook(() => useStreaming());
    mockSocket.trigger('error', { code: 'PROJECT_RELOCATING', message: 'moving', restoreContent: '', restoreSource: 'send' });
    expect(useChatStore.getState().inputRestore).toEqual({ text: '', seq: 1, refused: '' });
    expect(useChatStore.getState().isStreaming).toBe(false);
  });

  it('RU-03.3 v2 #31 — a refused queue add of attachments alone still hands them back', () => {
    renderHook(() => useStreaming());
    mockSocket.trigger('error', { turnUnaffected: true, code: 'CHAIN_MAX_EXCEEDED', message: 'full', restoreContent: '', restoreSource: 'chain' });
    expect(useChatStore.getState().inputRestore).toEqual({ text: '', seq: 1, refused: '' });
    expect(useChatStore.getState().isStreaming).toBe(true);
  });

  it('RU-01.2.1 v2 verify2 #34 — an error without text to restore leaves the input box alone', () => {
    renderHook(() => useStreaming());
    mockSocket.trigger('error', { code: 'CHAT_ERROR', message: 'Claude is not connected.' });
    expect(useChatStore.getState().inputRestore).toBeNull();
  });

  // RU-01.1.1 verify18 신규-B: a turn that drops one steer and leaves a taken one
  // unanswered sends steer:dropped, then its "taken but not answered" card as the turn's
  // own error result, then the turn-end messages. The card must not end the turn early —
  // the "not executed" card is built at the turn end from the list steer:dropped filled.
  it('the unanswered-steer card (a result:error) keeps the turn-end "not executed" card — viewer and sending tab', () => {
    const unanswered = { subtype: 'error', result: 'taken but not answered', sessionId: 'session-1' };
    const turnEnd = () => mockSocket.trigger('stream:complete-messages', {
      sessionId: 'session-1',
      messages: [{ id: 'confirmed-1', type: 'assistant', content: 'earlier reply', timestamp: new Date().toISOString() }],
    });
    renderHook(() => useStreaming());

    // Another viewer: nothing comes back to its input — the card is where the text shows.
    dropped({ id: THEIRS, content: 'queued one' });
    mockSocket.trigger('result:error', unanswered);
    turnEnd();
    let messages = useMessageStore.getState().messages;
    expect(messages.map((m) => m.subtype ?? m.type)).toEqual(['assistant', 'steer-dropped']);
    expect(messages[1].droppedSteers).toEqual(['queued one']);
    expect(useChatStore.getState().lastResultError).toMatchObject({ subtype: 'error', result: 'taken but not answered' });

    // The sending tab: the text comes back to the input AND the card says so.
    useChatStore.setState({ isStreaming: true, streamingSessionId: 'session-1', streamingMessageId: 'msg-2', lastResultError: null });
    useChatStore.getState().registerOwnSteer(MINE);
    dropped({ id: MINE, content: 'mine queued' });
    mockSocket.trigger('result:error', unanswered);
    turnEnd();
    messages = useMessageStore.getState().messages;
    expect(useChatStore.getState().inputRestore).toEqual({ text: 'mine queued', seq: 1 });
    expect(messages.map((m) => m.subtype ?? m.type)).toEqual(['assistant', 'steer-dropped']);
    expect(messages[1].content).toBe(`${i18n.t('chat:steerDropped.card', { count: 1 })} ${i18n.t('chat:steerDropped.restored')}`);
    expect(useChatStore.getState().lastResultError).toMatchObject({ result: 'taken but not answered' });
  });

  it('ignores a steer:dropped for a session not being viewed', () => {
    renderHook(() => useStreaming());
    useChatStore.getState().registerOwnSteer(MINE);
    mockSocket.trigger('steer:dropped', { sessionId: 'other-session', steers: [{ id: MINE, content: 'x' }] });

    expect(useChatStore.getState().inputRestore).toBeNull();
    expect(useChatStore.getState().droppedSteers).toEqual([]);
  });
});
