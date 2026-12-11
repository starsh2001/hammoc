/**
 * Story 60.4 — useDecisions: subscribe on mount, resubscribe on reconnect,
 * unsubscribe on unmount, the list as state, and the answer flow.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { DecisionListEvent, PendingDecision } from '@hammoc/shared';
import { useDecisions } from '../useDecisions';

const handlers = new Map<string, (data?: unknown) => void>();
const mockSocket = {
  emit: vi.fn(),
  on: vi.fn((event: string, fn: (data?: unknown) => void) => { handlers.set(event, fn); }),
  off: vi.fn((event: string) => { handlers.delete(event); }),
  connected: true,
};

vi.mock('../../services/socket', () => ({
  getSocket: () => mockSocket,
}));

const toastInfo = vi.fn();
vi.mock('sonner', () => ({ toast: { info: (...args: unknown[]) => toastInfo(...args) } }));

/** The acknowledgement callback of the last `decisions:respond`. */
const lastAck = () => {
  const call = mockSocket.emit.mock.calls.filter((c) => c[0] === 'decisions:respond').at(-1)!;
  return call[2] as (ack: { open: boolean; taken?: boolean }) => void;
};

const item: PendingDecision = {
  projectSlug: 'proj-b',
  sessionId: 'sess-b',
  requestId: 'req-1',
  interactionType: 'permission',
  toolName: 'Bash',
  requestedAt: 1,
  provider: 'claude',
  request: { id: 'req-1', sessionId: 'sess-b', toolCall: { id: 'req-1', name: 'Bash', input: {} }, requiresApproval: true },
};

describe('useDecisions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    handlers.clear();
    mockSocket.connected = true;
  });

  it('subscribes on mount, resubscribes on reconnect, unsubscribes on unmount', () => {
    const { unmount } = renderHook(() => useDecisions());
    expect(mockSocket.emit).toHaveBeenCalledWith('decisions:subscribe');
    mockSocket.emit.mockClear();
    act(() => handlers.get('connect')!());
    expect(mockSocket.emit).toHaveBeenCalledWith('decisions:subscribe');
    unmount();
    expect(mockSocket.emit).toHaveBeenCalledWith('decisions:unsubscribe');
    expect(handlers.has('decisions:list')).toBe(false);
  });

  it('waits for the connection before the first subscribe', () => {
    mockSocket.connected = false;
    renderHook(() => useDecisions());
    expect(mockSocket.emit).not.toHaveBeenCalledWith('decisions:subscribe');
  });

  it('keeps the received list', () => {
    const { result } = renderHook(() => useDecisions());
    const list: DecisionListEvent = { items: [item], omitted: 4 };
    act(() => handlers.get('decisions:list')!(list));
    expect(result.current.items).toEqual([item]);
    expect(result.current.omitted).toBe(4);
  });

  it('an answer names the conversation and the request, then reads as responded; a refreshed list drops its state', () => {
    const { result } = renderHook(() => useDecisions());
    act(() => handlers.get('decisions:list')!({ items: [item], omitted: 0 }));
    act(() => result.current.respond(item, true));
    expect(mockSocket.emit).toHaveBeenCalledWith('decisions:respond', {
      sessionId: 'sess-b',
      requestId: 'req-1',
      approved: true,
      interactionType: 'permission',
      response: undefined,
    }, expect.any(Function));
    expect(result.current.answers['req-1'].status).toBe('sending');
    act(() => lastAck()({ open: false }));
    expect(result.current.answers['req-1'].status).toBe('responded');
    act(() => handlers.get('decisions:list')!({ items: [], omitted: 0 }));
    expect(result.current.answers).toEqual({});
  });

  // RU-03.2.2 v2 #1 A: the debounced list never drops a card re-asked within it.
  it('a card the server says still waits (re-asked) is answerable again though it never left the list', () => {
    const { result } = renderHook(() => useDecisions());
    act(() => handlers.get('decisions:list')!({ items: [item], omitted: 0 }));
    act(() => result.current.respond(item, true));
    act(() => lastAck()({ open: true }));
    expect(result.current.answers['req-1']).toBeUndefined();
    act(() => handlers.get('decisions:list')!({ items: [item], omitted: 0 }));
    expect(result.current.answers['req-1']).toBeUndefined();
  });

  // RU-03.2.2 v2 verify7 신규-A: the card closed by another screen (or its turn) before this
  // answer came — the answer was dropped, so it never reads as answered with my choice.
  it('a closed card that did not take the answer is not left answered; the person is told it was already answered', () => {
    const { result } = renderHook(() => useDecisions());
    act(() => handlers.get('decisions:list')!({ items: [item], omitted: 0 }));
    act(() => result.current.respond(item, false));
    act(() => lastAck()({ open: false, taken: false }));
    expect(result.current.answers['req-1']).toBeUndefined();
    expect(toastInfo).toHaveBeenCalledTimes(1);
    expect(toastInfo).toHaveBeenCalledWith(expect.any(String), { id: 'permission-already-resolved:req-1' });
    // A taken answer (and an older server's ack without the field) still reads as answered, silently.
    toastInfo.mockClear();
    act(() => result.current.respond(item, true));
    act(() => lastAck()({ open: false, taken: true }));
    expect(result.current.answers['req-1']).toMatchObject({ status: 'responded', approved: true });
    expect(toastInfo).not.toHaveBeenCalled();
  });

  // RU-03.2.2 v2 #1 B: a packet lost on a dead connection is never acknowledged.
  it('an answer the dropped connection never acknowledged is answerable again; an acknowledged one stays answered', () => {
    const other: PendingDecision = { ...item, requestId: 'req-2', request: { ...item.request, id: 'req-2' } };
    const { result } = renderHook(() => useDecisions());
    act(() => handlers.get('decisions:list')!({ items: [item, other], omitted: 0 }));
    act(() => result.current.respond(other, true));
    act(() => lastAck()({ open: false }));
    act(() => result.current.respond(item, true));
    act(() => handlers.get('disconnect')!());
    expect(result.current.answers['req-1']).toBeUndefined();
    expect(result.current.answers['req-2'].status).toBe('responded');
    act(() => handlers.get('decisions:list')!({ items: [item, other], omitted: 0 }));
    expect(result.current.answers['req-1']).toBeUndefined();
  });

  it('a disconnected socket leaves the card in the error state without sending', () => {
    const { result } = renderHook(() => useDecisions());
    mockSocket.connected = false;
    act(() => result.current.respond(item, true));
    expect(mockSocket.emit).not.toHaveBeenCalledWith('decisions:respond', expect.anything(), expect.anything());
    expect(result.current.answers['req-1'].status).toBe('error');
    expect(result.current.answers['req-1'].errorMessage).toBeTruthy();
  });
});
