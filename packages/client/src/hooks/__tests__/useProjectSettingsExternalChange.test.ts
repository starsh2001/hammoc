/**
 * Story 62.2: the protected project settings "changed outside Hammoc" feed — a socket
 * reconnect re-joins the harness watch the server dropped and re-reads (RU-09.2.1 v2 #2).
 */

import { renderHook, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockGetSettings, socketHandlers, socketEmit, socketState } = vi.hoisted(() => ({
  mockGetSettings: vi.fn(),
  socketHandlers: new Map<string, (payload: unknown) => void>(),
  socketEmit: vi.fn(),
  socketState: { connected: true },
}));

vi.mock('../../services/api/projects', () => ({
  projectsApi: { getSettings: mockGetSettings, resolveSettingsExternalChange: vi.fn() },
}));
vi.mock('../../services/socket', () => ({
  getSocket: () => ({
    get connected() { return socketState.connected; },
    emit: socketEmit,
    on: (event: string, handler: (payload: unknown) => void) => socketHandlers.set(event, handler),
    off: (event: string) => socketHandlers.delete(event),
  }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import type { ProtectedProjectSettingsKey } from '@hammoc/shared';
import { useProjectSettingsExternalChange } from '../useProjectSettingsExternalChange';

const KEYS: ProtectedProjectSettingsKey[] = ['permissionModeOverride'];

beforeEach(() => {
  vi.clearAllMocks();
  socketHandlers.clear();
  socketState.connected = true;
});

describe('useProjectSettingsExternalChange', () => {
  it('re-joins the harness feed and re-reads the settings after the socket reconnects', async () => {
    const next = { externalChanges: { permissionModeOverride: { value: 'bypassPermissions' } } };
    mockGetSettings.mockResolvedValue(next);
    const onSettings = vi.fn();
    renderHook(() => useProjectSettingsExternalChange('p', null, onSettings, KEYS));
    expect(socketEmit).toHaveBeenCalledWith('harness:subscribe', { scope: 'project', projectSlug: 'p' });
    socketEmit.mockClear();

    await act(async () => { socketHandlers.get('connect')?.(undefined); });

    expect(socketEmit).toHaveBeenCalledWith('harness:subscribe', { scope: 'project', projectSlug: 'p' });
    await waitFor(() => expect(onSettings).toHaveBeenCalledWith(next, 'refresh'));
  });

  it('opened while disconnected, it joins once and leaves once (RU-09.2.1 v2 verify 신규-A)', async () => {
    mockGetSettings.mockResolvedValue({});
    socketState.connected = false;
    const { unmount } = renderHook(() => useProjectSettingsExternalChange('p', null, vi.fn(), KEYS));
    // Every emit reaches the server — one made while disconnected is buffered and flushed on connect.
    socketState.connected = true;
    await act(async () => { socketHandlers.get('connect')?.(undefined); });
    unmount();

    const sent = (event: string) => socketEmit.mock.calls.filter(([name]) => name === event).length;
    expect(sent('harness:subscribe')).toBe(1);
    expect(sent('harness:unsubscribe')).toBe(1);
  });

  it('stops listening for reconnects once unmounted', () => {
    const { unmount } = renderHook(() => useProjectSettingsExternalChange('p', null, vi.fn(), KEYS));
    unmount();
    expect(socketHandlers.has('connect')).toBe(false);
  });
});
