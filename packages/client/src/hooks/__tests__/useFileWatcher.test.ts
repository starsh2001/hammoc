// @vitest-environment jsdom
/**
 * The server watches a file only while an editor has it open, so the editor must
 * ask for exactly its open file — moving the watch on switch/close and asking
 * again after a reconnect (a new socket starts with no rooms).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useFileStore } from '../../stores/fileStore';
import { useFileWatcher } from '../useFileWatcher';

type Listener = (data?: unknown) => void;
const listeners = new Map<string, Set<Listener>>();
const mockSocket = {
  on: vi.fn((event: string, cb: Listener) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event)!.add(cb);
  }),
  off: vi.fn((event: string, cb: Listener) => {
    listeners.get(event)?.delete(cb);
  }),
  emit: vi.fn(),
};

vi.mock('../../services/socket', () => ({
  getSocket: () => mockSocket,
}));

function fire(event: string, data?: unknown) {
  listeners.get(event)?.forEach((cb) => cb(data));
}

describe('useFileWatcher', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listeners.clear();
    useFileStore.setState({ openFile: null, mtime: null, externalStatus: 'synced' });
  });

  it('asks for no watch while no file is open', () => {
    renderHook(() => useFileWatcher());
    expect(mockSocket.emit).not.toHaveBeenCalled();
  });

  it('watches the open file and moves the watch on switch and close', () => {
    renderHook(() => useFileWatcher());

    act(() => {
      useFileStore.setState({ openFile: { projectSlug: 'p', path: 'a.ts' } });
    });
    expect(mockSocket.emit).toHaveBeenLastCalledWith('file:watch', { projectSlug: 'p', path: 'a.ts' });

    act(() => {
      useFileStore.setState({ openFile: { projectSlug: 'p', path: 'b.ts' } });
    });
    expect(mockSocket.emit).toHaveBeenCalledWith('file:unwatch', { projectSlug: 'p', path: 'a.ts' });
    expect(mockSocket.emit).toHaveBeenLastCalledWith('file:watch', { projectSlug: 'p', path: 'b.ts' });

    act(() => {
      useFileStore.setState({ openFile: null });
    });
    expect(mockSocket.emit).toHaveBeenLastCalledWith('file:unwatch', { projectSlug: 'p', path: 'b.ts' });
  });

  it('asks again after a reconnect, and stops asking once unmounted', () => {
    useFileStore.setState({ openFile: { projectSlug: 'p', path: 'a.ts' } });
    const { unmount } = renderHook(() => useFileWatcher());
    mockSocket.emit.mockClear();

    fire('connect');
    expect(mockSocket.emit).toHaveBeenCalledWith('file:watch', { projectSlug: 'p', path: 'a.ts' });

    unmount();
    expect(mockSocket.emit).toHaveBeenLastCalledWith('file:unwatch', { projectSlug: 'p', path: 'a.ts' });
    mockSocket.emit.mockClear();
    fire('connect');
    expect(mockSocket.emit).not.toHaveBeenCalled();
  });

  it('flags the open file when its external-change event arrives', () => {
    useFileStore.setState({
      openFile: { projectSlug: 'p', path: 'a.ts' },
      mtime: '2026-10-07T00:00:00.000Z',
    });
    renderHook(() => useFileWatcher());

    fire('file:external-change', {
      projectSlug: 'p',
      path: 'a.ts',
      type: 'modified',
      mtime: '2026-10-07T00:00:01.000Z',
    });
    expect(useFileStore.getState().externalStatus).toBe('externalChange');
  });
});
