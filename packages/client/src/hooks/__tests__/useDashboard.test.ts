/**
 * useDashboard Hook Tests
 * [Source: Story 20.3 - Task 5]
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useDashboard } from '../useDashboard';
import { useDashboardStore } from '../../stores/dashboardStore';
import { dashboardApi } from '../../services/api/dashboard';
import type { DashboardProjectStatus, DashboardStatusChangeEvent } from '@hammoc/shared';

// Mock socket
const mockSocket = {
  emit: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
  connected: true,
};

vi.mock('../../services/socket', () => ({
  getSocket: () => mockSocket,
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
  forceReconnect: vi.fn(),
  disconnectSocket: vi.fn(),
}));

// Mock dashboard API
vi.mock('../../services/api/dashboard', () => ({
  dashboardApi: {
    getStatus: vi.fn().mockResolvedValue({ projects: [] }),
  },
}));

const mockStatus1: DashboardProjectStatus = {
  projectSlug: 'project-a',
  activeSessionCount: 2,
  totalSessionCount: 5,
  terminalCount: 1,
};

const mockStatus2: DashboardProjectStatus = {
  projectSlug: 'project-b',
  activeSessionCount: 0,
  totalSessionCount: 3,
  terminalCount: 2,
};

describe('useDashboard', () => {
  beforeEach(() => {
    useDashboardStore.setState({
      projectStatuses: new Map(),
      confirmedSlugs: new Set(),
      isLoading: false,
      readState: 'due',
    });
    vi.clearAllMocks();
    mockSocket.connected = true;
  });

  it('should call subscribe() and fetchStatus() on mount when socket is connected', async () => {
    const subscribeSpy = vi.spyOn(useDashboardStore.getState(), 'subscribe');
    const fetchStatusSpy = vi.spyOn(useDashboardStore.getState(), 'fetchStatus');

    renderHook(() => useDashboard());
    await act(async () => {});

    expect(subscribeSpy).toHaveBeenCalled();
    expect(fetchStatusSpy).toHaveBeenCalled();
  });

  it('should not call subscribe/fetchStatus directly on mount when socket is not connected', async () => {
    mockSocket.connected = false;

    // We spy on emit to check subscribe was NOT called directly
    renderHook(() => useDashboard());
    await act(async () => {});

    // subscribe emits 'dashboard:subscribe' — should not be called directly
    // Only the connect handler and status-change listener should be registered
    expect(mockSocket.on).toHaveBeenCalledWith('connect', expect.any(Function));
    expect(mockSocket.on).toHaveBeenCalledWith('dashboard:status-change', expect.any(Function));
    // dashboard:subscribe should NOT have been emitted (socket not connected)
    expect(mockSocket.emit).not.toHaveBeenCalledWith('dashboard:subscribe');
  });

  it('should register dashboard:status-change socket listener on mount', async () => {
    renderHook(() => useDashboard());
    await act(async () => {});

    expect(mockSocket.on).toHaveBeenCalledWith('dashboard:status-change', expect.any(Function));
  });

  it('should register connect listener for reconnection handling', async () => {
    renderHook(() => useDashboard());
    await act(async () => {});

    expect(mockSocket.on).toHaveBeenCalledWith('connect', expect.any(Function));
  });

  it('should call unsubscribe() on unmount', async () => {
    const { unmount } = renderHook(() => useDashboard());
    await act(async () => {});

    unmount();

    expect(mockSocket.emit).toHaveBeenCalledWith('dashboard:unsubscribe');
  });

  it('should remove dashboard:status-change listener on unmount', async () => {
    const { unmount } = renderHook(() => useDashboard());
    await act(async () => {});

    unmount();

    expect(mockSocket.off).toHaveBeenCalledWith('dashboard:status-change', expect.any(Function));
  });

  it('should remove connect listener on unmount', async () => {
    const { unmount } = renderHook(() => useDashboard());
    await act(async () => {});

    unmount();

    expect(mockSocket.off).toHaveBeenCalledWith('connect', expect.any(Function));
  });

  it('should re-subscribe and re-fetch when connect event fires (reconnection)', async () => {
    renderHook(() => useDashboard());
    await act(async () => {});

    // Clear previous calls from mount
    mockSocket.emit.mockClear();

    // Find the connect handler registered via socket.on
    const connectCall = mockSocket.on.mock.calls.find(([event]) => event === 'connect');
    expect(connectCall).toBeDefined();

    const connectHandler = connectCall![1];

    // Simulate reconnection
    await act(async () => {
      connectHandler();
    });

    // Should have re-subscribed
    expect(mockSocket.emit).toHaveBeenCalledWith('dashboard:subscribe');
  });

  it('should call updateProjectStatus synchronously when dashboard:status-change fires (AC2)', async () => {
    const updateSpy = vi.spyOn(useDashboardStore.getState(), 'updateProjectStatus');

    renderHook(() => useDashboard());
    await act(async () => {});

    // Find the status-change handler
    const statusChangeCall = mockSocket.on.mock.calls.find(
      ([event]) => event === 'dashboard:status-change'
    );
    expect(statusChangeCall).toBeDefined();

    const statusChangeHandler = statusChangeCall![1];

    const event: DashboardStatusChangeEvent = {
      projectSlug: 'project-a',
      status: mockStatus1,
    };

    // Fire event — should be synchronous (no debounce)
    act(() => {
      statusChangeHandler(event);
    });

    expect(updateSpy).toHaveBeenCalledWith(event);
  });

  it('should return correct projectStatuses, totals, isLoading, getProjectStatus from store', async () => {
    useDashboardStore.setState({
      projectStatuses: new Map([
        ['project-a', mockStatus1],
        ['project-b', mockStatus2],
      ]),
      isLoading: false,
    });
    // The mount fetch answers with the same projects — the response is the project set.
    vi.mocked(dashboardApi.getStatus).mockResolvedValueOnce({ projects: [mockStatus1, mockStatus2] });

    const { result } = renderHook(() => useDashboard());
    // Wait for mount effect to complete (fetchStatus resolves and sets isLoading: false)
    await act(async () => {});

    expect(result.current.projectStatuses.size).toBe(2);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.totals).toEqual({
      totalSessions: 8,
      activeSessions: 2,
      runnersRunning: 0,
      terminals: 3,
    });
    expect(result.current.getProjectStatus('project-a')).toEqual(mockStatus1);
    expect(result.current.getProjectStatus('unknown')).toBeUndefined();
  });
});

describe('BS-47: the dashboard room is shared', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSocket.connected = true;
  });

  it('joins once for several subscribers and leaves only after the last one', () => {
    const { subscribe, unsubscribe } = useDashboardStore.getState();
    subscribe();
    subscribe();
    expect(mockSocket.emit.mock.calls.filter(([e]) => e === 'dashboard:subscribe')).toHaveLength(1);
    unsubscribe();
    expect(mockSocket.emit).not.toHaveBeenCalledWith('dashboard:unsubscribe');
    unsubscribe();
    expect(mockSocket.emit).toHaveBeenCalledWith('dashboard:unsubscribe');
  });

  it('re-joins on reconnect while anyone is subscribed', () => {
    const { subscribe, unsubscribe } = useDashboardStore.getState();
    subscribe();
    const onConnect = mockSocket.on.mock.calls.find(([e]) => e === 'connect')![1] as () => void;
    mockSocket.emit.mockClear();
    onConnect();
    expect(mockSocket.emit).toHaveBeenCalledWith('dashboard:subscribe');
    unsubscribe();
    expect(mockSocket.off).toHaveBeenCalledWith('connect', onConnect);
  });

  it('shows a row kept from an earlier visit as loading until a response or its own live change confirms it', async () => {
    // A row held from before this mount — live changes were not applied while unmounted.
    useDashboardStore.setState({
      projectStatuses: new Map([['project-a', mockStatus1], ['project-b', mockStatus2]]),
      confirmedSlugs: new Set(['project-a', 'project-b']),
    });
    let resolve!: (v: { projects: DashboardProjectStatus[] }) => void;
    vi.mocked(dashboardApi.getStatus).mockReturnValueOnce(new Promise((r) => { resolve = r; }));

    const { result } = renderHook(() => useDashboard());
    expect(result.current.projectStatusCheck('project-a')).toBe('checking');
    expect(result.current.projectStatusCheck('project-b')).toBe('checking');
    expect(result.current.projectStatusCheck('project-new')).toBe('checking');

    // A live change during the read confirms its own row only.
    const onStatusChange = mockSocket.on.mock.calls.find((c) => c[0] === 'dashboard:status-change')![1];
    act(() => onStatusChange({ projectSlug: 'project-b', status: { ...mockStatus2, activeSessionCount: 1 } }));
    expect(result.current.projectStatusCheck('project-a')).toBe('checking');
    expect(result.current.projectStatusCheck('project-b')).toBe('confirmed');

    await act(async () => resolve({ projects: [{ ...mockStatus1, activeSessionCount: 0 }, mockStatus2] }));
    expect(result.current.projectStatusCheck('project-a')).toBe('confirmed');
    // A project the answer did not list: nothing to confirm, nothing being checked.
    expect(result.current.projectStatusCheck('project-new')).toBe('unknown');
    expect(result.current.getProjectStatus('project-a')?.activeSessionCount).toBe(0);
  });

  it('treats rows as unconfirmed again after a disconnect', async () => {
    renderHook(() => useDashboard());
    await act(async () => {});
    act(() => useDashboardStore.setState({ confirmedSlugs: new Set(['project-a']) }));

    const onDisconnect = mockSocket.on.mock.calls.find((c) => c[0] === 'disconnect')![1];
    act(() => onDisconnect('transport close'));
    expect(useDashboardStore.getState().confirmedSlugs.size).toBe(0);
  });

  // Story 66.4 (AC 3, SM decision 3): a card not confirmed says whether its check is under way
  // or failed — never its held numbers as current.
  describe('a card not confirmed (Story 66.4)', () => {
    const held = () => useDashboardStore.setState({
      projectStatuses: new Map([['project-a', mockStatus1]]),
      confirmedSlugs: new Set(['project-a']),
    });

    it('a read that fails: "failed", and it stays so (no read comes by itself)', async () => {
      held();
      vi.mocked(dashboardApi.getStatus).mockRejectedValueOnce(new TypeError('Failed to fetch'));
      const { result } = renderHook(() => useDashboard());
      await act(async () => {});
      expect(result.current.projectStatusCheck('project-a')).toBe('failed');
      expect(result.current.getProjectStatus('project-a')).toEqual(mockStatus1); // held, not shown as current
    });

    it("an answer that is the service worker's stored copy confirms nothing: failed", async () => {
      held();
      vi.mocked(dashboardApi.getStatus).mockImplementationOnce(async (read) => {
        read?.onSource?.({ origin: 'copy', asOf: Date.now() - 60_000 });
        return { projects: [mockStatus1] };
      });
      const { result } = renderHook(() => useDashboard());
      await act(async () => {});
      expect(result.current.projectStatusCheck('project-a')).toBe('failed');
    });

    it('a live change still confirms its own card after a failed read', async () => {
      held();
      vi.mocked(dashboardApi.getStatus).mockRejectedValueOnce(new TypeError('Failed to fetch'));
      const { result } = renderHook(() => useDashboard());
      await act(async () => {});
      const onStatusChange = mockSocket.on.mock.calls.find((c) => c[0] === 'dashboard:status-change')![1];
      act(() => onStatusChange({ projectSlug: 'project-a', status: { ...mockStatus1, activeSessionCount: 1 } }));
      expect(result.current.projectStatusCheck('project-a')).toBe('confirmed');
    });

    it('disconnected: "checking" — the reconnect reads again; a failure while disconnected is still that', async () => {
      const { result } = renderHook(() => useDashboard());
      await act(async () => {});
      act(() => useDashboardStore.setState({ confirmedSlugs: new Set(['project-a']) }));
      expect(result.current.projectStatusCheck('project-a')).toBe('confirmed');

      const onDisconnect = mockSocket.on.mock.calls.find((c) => c[0] === 'disconnect')![1];
      mockSocket.connected = false;
      act(() => onDisconnect('transport close'));
      expect(result.current.projectStatusCheck('project-a')).toBe('checking');

      vi.mocked(dashboardApi.getStatus).mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await act(async () => { await useDashboardStore.getState().fetchStatus(); });
      expect(result.current.projectStatusCheck('project-a')).toBe('checking');
    });

    it('opened while disconnected: "checking" until the connection reads', async () => {
      mockSocket.connected = false;
      held();
      const { result } = renderHook(() => useDashboard());
      await act(async () => {});
      expect(dashboardApi.getStatus).not.toHaveBeenCalled();
      expect(result.current.projectStatusCheck('project-a')).toBe('checking');
    });
  });
});
