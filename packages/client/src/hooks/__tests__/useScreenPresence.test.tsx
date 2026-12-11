/**
 * Story 63.1 (AC1): the screen report — which conversation this screen shows,
 * whether it is in the foreground, whether a person used it in the last five
 * minutes — sent on (re)connect and on every change, never per input.
 */
import { act, render } from '@testing-library/react';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PresenceReport } from '@hammoc/shared';

const { mockSocket, listeners } = vi.hoisted(() => {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const mockSocket = {
    connected: true,
    emit: vi.fn(),
    on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(cb);
    }),
    off: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      listeners.get(event)?.delete(cb);
    }),
  };
  return { mockSocket, listeners };
});

vi.mock('../../services/socket', () => ({
  getSocket: () => mockSocket,
}));

import { ACTIVE_WINDOW_MS, useScreenPresence } from '../useScreenPresence';

const CHAT = '/project/proj-a/session/s-1';

let navigate: ReturnType<typeof useNavigate>;
function Probe({ enabled }: { enabled: boolean }) {
  useScreenPresence(enabled);
  navigate = useNavigate();
  return null;
}

function renderAt(path: string, enabled = true) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Probe enabled={enabled} />
    </MemoryRouter>,
  );
}

function reports(): PresenceReport[] {
  return mockSocket.emit.mock.calls.filter((c) => c[0] === 'presence:report').map((c) => c[1] as PresenceReport);
}
const last = () => reports().at(-1);

let visibility: DocumentVisibilityState = 'visible';
function setVisibility(v: DocumentVisibilityState) {
  visibility = v;
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

function input(type: string, init: Record<string, number> = {}) {
  act(() => {
    const e = new Event(type, { bubbles: true });
    Object.assign(e, init);
    window.dispatchEvent(e);
  });
}

describe('useScreenPresence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    listeners.clear();
    mockSocket.connected = true;
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sends the screen state once on mount — the chat screen conversation, foreground, active', () => {
    renderAt(CHAT);
    expect(reports()).toEqual([{ sessionId: 's-1', projectSlug: 'proj-a', foreground: true, active: true }]);
  });

  it('a page opening hidden is neither foreground nor active', () => {
    visibility = 'hidden';
    renderAt(CHAT);
    expect(last()).toEqual({ sessionId: 's-1', projectSlug: 'proj-a', foreground: false, active: false });
  });

  it('sends nothing while logged out', () => {
    renderAt(CHAT, false);
    expect(reports()).toHaveLength(0);
  });

  it('five minutes without input → inactive; the next input → active; repeated inputs send nothing', () => {
    renderAt(CHAT);
    act(() => { vi.advanceTimersByTime(ACTIVE_WINDOW_MS - 1); });
    expect(reports()).toHaveLength(1);
    act(() => { vi.advanceTimersByTime(1); });
    expect(last()).toMatchObject({ active: false });
    expect(reports()).toHaveLength(2);

    input('keydown');
    expect(last()).toMatchObject({ active: true });
    expect(reports()).toHaveLength(3);
    input('pointerdown');
    input('wheel');
    input('touchstart');
    input('touchmove');
    expect(reports()).toHaveLength(3);
  });

  it('input inside the window pushes the idle point out', () => {
    renderAt(CHAT);
    act(() => { vi.advanceTimersByTime(ACTIVE_WINDOW_MS - 1000); });
    input('keydown');
    act(() => { vi.advanceTimersByTime(ACTIVE_WINDOW_MS - 1); });
    expect(last()).toMatchObject({ active: true });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(last()).toMatchObject({ active: false });
  });

  it('scroll and a same-spot pointermove are not a person; a moved pointer is', () => {
    renderAt(CHAT);
    act(() => { vi.advanceTimersByTime(ACTIVE_WINDOW_MS); });
    expect(last()).toMatchObject({ active: false });

    input('scroll');
    input('pointermove', { clientX: 10, clientY: 10 });
    input('pointermove', { clientX: 10, clientY: 10 });
    expect(last()).toMatchObject({ active: false });

    input('pointermove', { clientX: 11, clientY: 10 });
    expect(last()).toMatchObject({ active: true });
  });

  it('hidden → not foreground; visible again → foreground and active', () => {
    renderAt(CHAT);
    act(() => { vi.advanceTimersByTime(ACTIVE_WINDOW_MS); });
    setVisibility('hidden');
    expect(last()).toEqual({ sessionId: 's-1', projectSlug: 'proj-a', foreground: false, active: false });
    setVisibility('visible');
    expect(last()).toEqual({ sessionId: 's-1', projectSlug: 'proj-a', foreground: true, active: true });
  });

  it('sends again on every (re)connect, even when unchanged', () => {
    renderAt(CHAT);
    expect(reports()).toHaveLength(1);
    act(() => { listeners.get('connect')?.forEach((cb) => cb()); });
    expect(reports()).toHaveLength(2);
    expect(reports()[1]).toEqual(reports()[0]);
  });

  it('holds reports while disconnected and sends the current state on connect', () => {
    mockSocket.connected = false;
    renderAt(CHAT);
    expect(reports()).toHaveLength(0);
    setVisibility('hidden');
    expect(reports()).toHaveLength(0);
    mockSocket.connected = true;
    act(() => { listeners.get('connect')?.forEach((cb) => cb()); });
    expect(reports()).toEqual([{ sessionId: 's-1', projectSlug: 'proj-a', foreground: false, active: true }]);
  });

  it('switching conversations reports the new one; leaving the chat screen reports null', () => {
    renderAt(CHAT);
    act(() => { navigate('/project/proj-a/session/s-2'); });
    expect(last()).toMatchObject({ sessionId: 's-2', projectSlug: 'proj-a' });
    act(() => { navigate('/project/proj-a/board'); });
    expect(last()).toEqual({ sessionId: null, projectSlug: null, foreground: true, active: true });
  });

  it('off the chat screen from the start reports null', () => {
    renderAt('/');
    expect(last()).toEqual({ sessionId: null, projectSlug: null, foreground: true, active: true });
  });

  it('stops listening on unmount', () => {
    const view = renderAt(CHAT);
    view.unmount();
    const before = reports().length;
    setVisibility('hidden');
    input('keydown');
    act(() => { vi.advanceTimersByTime(ACTIVE_WINDOW_MS * 2); });
    expect(reports()).toHaveLength(before);
    expect(listeners.get('connect')?.size ?? 0).toBe(0);
  });
});
