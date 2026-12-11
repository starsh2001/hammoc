/**
 * RU-08 v2 #9 (owner decision ②) — a Codex question answer the turn ended
 * without delivering (interrupted / failed / stopped before it could be sent
 * on): the tab that answered gets the text back in its input, every viewer
 * gets a turn-end card under its own wording.
 */

// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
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

const ANSWER = 'Which color? → Red';

describe('useStreaming — answer:undelivered (RU-08 v2 #9)', () => {
  let mockSocket: ReturnType<typeof createMockSocket>;

  beforeEach(() => {
    mockSocket = createMockSocket();
    mockSocket.connected = true;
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
      streamingSegments: [],
      streamingStartedAt: new Date(),
      currentSessionProvider: 'codex',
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

  /** This tab answers the Codex question card through the chat card path. */
  const answerCard = (id: string) => {
    useChatStore.getState().addInteractiveSegment({
      id,
      interactionType: 'question',
      toolCall: { id, name: 'AskUserQuestion' },
      choices: [{ label: 'Red', value: 'Red' }, { label: 'Blue', value: 'Blue' }],
    });
    useChatStore.getState().respondToInteractive(id, { approved: true, value: 'Red' });
  };
  const undelivered = (...answers: Array<{ id: string; content: string }>) =>
    mockSocket.trigger('answer:undelivered', { sessionId: 'session-1', answers });

  it('the tab that answered gets the text back in its input and a turn-end card with the answer', () => {
    renderHook(() => useStreaming());
    answerCard('call_Q');

    undelivered({ id: 'call_Q', content: ANSWER });
    expect(useChatStore.getState().inputRestore).toEqual({ text: ANSWER, seq: 1 });

    mockSocket.trigger('stream:complete-messages', {
      sessionId: 'session-1',
      messages: [{ id: 'confirmed-1', type: 'assistant', content: 'partial', timestamp: new Date().toISOString() }],
    });
    const card = useMessageStore.getState().messages.find((m) => m.subtype === 'steer-dropped');
    expect(card?.content).toBe(`${i18n.t('chat:answerUndelivered.card', { count: 1 })} ${i18n.t('chat:steerDropped.restored')}`);
    expect(card?.droppedSteers).toEqual([ANSWER]);
  });

  it('another viewer gets the card only — no input restore', () => {
    renderHook(() => useStreaming());
    undelivered({ id: 'call_Q', content: ANSWER });
    expect(useChatStore.getState().inputRestore).toBeNull();

    mockSocket.trigger('stream:complete-messages', { sessionId: 'session-1', aborted: true, messages: [] });
    const card = useMessageStore.getState().messages.find((m) => m.subtype === 'steer-dropped');
    expect(card?.content).toBe(i18n.t('chat:answerUndelivered.card', { count: 1 }));
    expect(card?.droppedSteers).toEqual([ANSWER]);
  });

  it('a dropped steer and an undelivered answer keep their own cards', () => {
    renderHook(() => useStreaming());
    mockSocket.trigger('steer:dropped', { sessionId: 'session-1', steers: [{ id: 's1', content: 'typed' }] });
    undelivered({ id: 'call_Q', content: ANSWER });
    mockSocket.trigger('stream:complete-messages', { sessionId: 'session-1', messages: [] });

    const cards = useMessageStore.getState().messages.filter((m) => m.subtype === 'steer-dropped');
    expect(cards.map((c) => [c.content, c.droppedSteers])).toEqual([
      [i18n.t('chat:steerDropped.card', { count: 1 }), ['typed']],
      [i18n.t('chat:answerUndelivered.card', { count: 1 }), [ANSWER]],
    ]);
  });

  it('a reconnect replay of the running turn applies it once — no second restore', () => {
    renderHook(() => useStreaming());
    answerCard('call_Q');
    undelivered({ id: 'call_Q', content: ANSWER });
    useChatStore.getState().consumeInputRestore(1);

    useChatStore.getState().restoreStreaming('session-1');
    mockSocket.trigger('stream:buffer-replay', {
      sessionId: 'session-1',
      events: [
        { event: 'answer:undelivered', data: { sessionId: 'session-1', answers: [{ id: 'call_Q', content: ANSWER }] }, ts: 1000 },
      ],
    });

    expect(useChatStore.getState().inputRestore).toBeNull();
    expect(useChatStore.getState().droppedSteers).toEqual([{ id: 'call_Q', content: ANSWER, restored: true, kind: 'answer' }]);
  });

  it('ignores an answer:undelivered for a session not being viewed', () => {
    renderHook(() => useStreaming());
    answerCard('call_Q');
    mockSocket.trigger('answer:undelivered', { sessionId: 'other-session', answers: [{ id: 'call_Q', content: ANSWER }] });

    expect(useChatStore.getState().inputRestore).toBeNull();
    expect(useChatStore.getState().droppedSteers).toEqual([]);
  });
});
