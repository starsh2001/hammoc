/**
 * RU-03.1 v2 #24 — the buffer replay draws the error card the live handler draws. A turn that
 * ends on an `error` event (a timeout, an engine error, a Codex writer lock) and is joined in its
 * wrap-up window replays with `active: true`; the replay dropped `error`, so the card vanished
 * until the next join.
 */

// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { toast } from 'sonner';
import { useStreaming } from '../useStreaming';
import { useChatStore } from '../../stores/chatStore';
import { useMessageStore } from '../../stores/messageStore';
import { createMockSocket } from '../../test-utils/mockSocket';
import * as socketModule from '../../services/socket';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock('../../services/socket', () => ({
  getSocket: vi.fn(),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
  forceReconnect: vi.fn(),
  disconnectSocket: vi.fn(),
}));

const TIMEOUT = '응답 시간이 초과되었습니다. 다시 시도해 주세요.';

describe('useStreaming — stream:buffer-replay of an `error` event (RU-03.1 v2 #24)', () => {
  let mockSocket: ReturnType<typeof createMockSocket>;
  const cards = () => useChatStore.getState().streamingSegments.filter((s) => s.type === 'result_error');

  beforeEach(() => {
    mockSocket = createMockSocket();
    vi.mocked(socketModule.getSocket).mockReturnValue(mockSocket as unknown as ReturnType<typeof socketModule.getSocket>);
    useChatStore.setState({ isStreaming: false, streamingSessionId: null, streamingMessageId: null, streamingSegments: [], lastResultError: null });
    useMessageStore.setState({ messages: [], currentProjectSlug: 'test-project', currentSessionId: 'session-1', isLoading: false, error: null });
    renderHook(() => useStreaming());
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('a join in the wrap-up window of a turn that ended on `error` keeps its card, past the completion', () => {
    // The server answered `active: true` (finished but still wrapping up) → the screen restores.
    useChatStore.getState().restoreStreaming('session-1');
    mockSocket.trigger('stream:buffer-replay', {
      sessionId: 'session-1',
      events: [
        { event: 'message:chunk', data: { sessionId: 'session-1', messageId: 'm1', content: 'partial answer' } },
        { event: 'error', data: { code: 'TIMEOUT_ERROR', message: TIMEOUT } },
      ],
    });

    expect(useChatStore.getState().lastResultError).toEqual({ subtype: 'error', result: TIMEOUT });
    const segs = useChatStore.getState().streamingSegments;
    expect(segs.map((s) => s.type)).toEqual(['text', 'result_error']);
    expect(toast.error).not.toHaveBeenCalled();

    // The wrap-up ends: the completion leaves the card where the live view left it.
    useChatStore.getState().completeStreaming();
    expect(useChatStore.getState().lastResultError).toEqual({ subtype: 'error', result: TIMEOUT });
  });

  it('carries the Codex writer lock of the card, as the live handler does', () => {
    useChatStore.getState().restoreStreaming('session-1');
    const codexWriterLock = { holder: 'other' } as never;
    mockSocket.trigger('stream:buffer-replay', {
      sessionId: 'session-1',
      events: [{ event: 'error', data: { code: 'CODEX_WRITER_LOCKED', message: 'locked', codexWriterLock } }],
    });
    expect(useChatStore.getState().lastResultError).toEqual({ subtype: 'error', result: 'locked', codexWriterLock });
  });

  it.each([
    ['a refusal the turn is not affected by', { turnUnaffected: true, message: 'chain item refused' }],
    ['a rewind warning', { turnUnaffected: true, code: 'REWIND_WARNING', message: 'rewind warning' }],
    ['an interjection that could not be recorded', { code: 'INTERJECTION_UNRECORDED', message: 'not recorded' }],
  ])('%s is no card on replay either, and no toast', (_label, data) => {
    useChatStore.getState().restoreStreaming('session-1');
    mockSocket.trigger('stream:buffer-replay', {
      sessionId: 'session-1',
      events: [
        { event: 'message:chunk', data: { sessionId: 'session-1', messageId: 'm1', content: 'still running' } },
        { event: 'error', data },
      ],
    });
    expect(useChatStore.getState().lastResultError).toBeNull();
    expect(cards()).toHaveLength(0);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('a replayed `result:error` is drawn as before', () => {
    useChatStore.getState().restoreStreaming('session-1');
    mockSocket.trigger('stream:buffer-replay', {
      sessionId: 'session-1',
      events: [{ event: 'result:error', data: { subtype: 'error_during_execution', result: 'boom' } }],
    });
    expect(useChatStore.getState().lastResultError).toMatchObject({ subtype: 'error_during_execution', result: 'boom' });
    expect(cards()).toHaveLength(1);
  });
});
