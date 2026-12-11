/**
 * RU-01.2.1 v2 verify39 #52 — the server tells every viewer of a conversation that the
 * Codex writer-lock card resent its refused message; the screen hands that text to the
 * input box (which takes back the copy it holds). Another conversation's resend is not
 * this screen's.
 */

// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useStreaming } from '../useStreaming';
import { useChatStore } from '../../stores/chatStore';
import { useMessageStore } from '../../stores/messageStore';
import { createMockSocket } from '../../test-utils/mockSocket';
import * as socketModule from '../../services/socket';

vi.mock('../../services/socket', () => ({
  getSocket: vi.fn(),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
  forceReconnect: vi.fn(),
  disconnectSocket: vi.fn(),
}));

describe('useStreaming — codex:writer-lock:resent (RU-01.2.1 v2 verify39 #52)', () => {
  let mockSocket: ReturnType<typeof createMockSocket>;

  beforeEach(() => {
    mockSocket = createMockSocket();
    vi.mocked(socketModule.getSocket).mockReturnValue(mockSocket as unknown as ReturnType<typeof socketModule.getSocket>);
    useChatStore.setState({ isStreaming: false, streamingSessionId: null, refusedInputResent: null });
    useMessageStore.setState({ messages: [], currentProjectSlug: 'test-project', currentSessionId: 'session-1', isLoading: false, error: null });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('a resend in the shown conversation reaches the input box with the text that went', () => {
    renderHook(() => useStreaming());
    mockSocket.trigger('codex:writer-lock:resent', { sessionId: 'session-1', id: 'r1', content: 'look at this' });
    const first = useChatStore.getState().refusedInputResent;
    expect(first).toEqual({ sessionId: 'session-1', id: 'r1', content: 'look at this' });

    // Each delivery is a new signal, even of the same resend (the server hands a kept one
    // again on a join — the input box handles each id once).
    mockSocket.trigger('codex:writer-lock:resent', { sessionId: 'session-1', id: 'r1', content: 'look at this' });
    expect(useChatStore.getState().refusedInputResent).not.toBe(first);
  });

  it('RU-01.2.1 v2 verify40 a refusal of the resend reaches the input box marked back', () => {
    renderHook(() => useStreaming());
    mockSocket.trigger('codex:writer-lock:resent', { sessionId: 'session-1', id: 'r1', content: 'look at this', back: true });
    expect(useChatStore.getState().refusedInputResent).toEqual({ sessionId: 'session-1', id: 'r1', content: 'look at this', back: true });
  });

  it("another conversation's resend leaves this screen's input box alone", () => {
    renderHook(() => useStreaming());
    mockSocket.trigger('codex:writer-lock:resent', { sessionId: 'session-2', id: 'r1', content: 'look at this' });
    expect(useChatStore.getState().refusedInputResent).toBeNull();
  });
});
