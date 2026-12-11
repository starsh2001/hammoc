/**
 * Dashboard Store Tests
 * [Source: Story 20.3 - Task 3]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useDashboardStore } from '../dashboardStore';
import { useProjectStore } from '../projectStore';
import type { DashboardProjectStatus, DashboardStatusChangeEvent } from '@hammoc/shared';

// Mock the dashboard API
vi.mock('../../services/api/dashboard', () => ({
  dashboardApi: {
    getStatus: vi.fn(),
  },
}));

// Mock the projects API (loaded via projectStore — updateProjectStatus notifies it)
vi.mock('../../services/api/projects', () => ({
  projectsApi: {
    list: vi.fn(),
  },
}));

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

import { dashboardApi } from '../../services/api/dashboard';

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

describe('useDashboardStore', () => {
  beforeEach(() => {
    useDashboardStore.setState({
      projectStatuses: new Map(),
      isLoading: false,
    });
    useProjectStore.setState({ projects: [] });
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('fetchStatus', () => {
    it('should populate projectStatuses Map from API response', async () => {
      vi.mocked(dashboardApi.getStatus).mockResolvedValue({
        projects: [mockStatus1, mockStatus2],
      });

      await useDashboardStore.getState().fetchStatus();

      const { projectStatuses } = useDashboardStore.getState();
      expect(projectStatuses.size).toBe(2);
      expect(projectStatuses.get('project-a')).toEqual(mockStatus1);
      expect(projectStatuses.get('project-b')).toEqual(mockStatus2);
    });

    it('should set isLoading during fetch and clear on completion', async () => {
      let resolvePromise: (value: { projects: DashboardProjectStatus[] }) => void;
      vi.mocked(dashboardApi.getStatus).mockReturnValue(
        new Promise((resolve) => { resolvePromise = resolve; })
      );

      const fetchPromise = useDashboardStore.getState().fetchStatus();
      expect(useDashboardStore.getState().isLoading).toBe(true);

      resolvePromise!({ projects: [mockStatus1] });
      await fetchPromise;

      expect(useDashboardStore.getState().isLoading).toBe(false);
    });

    it('should handle API errors gracefully', async () => {
      vi.mocked(dashboardApi.getStatus).mockRejectedValue(new Error('Network error'));

      await useDashboardStore.getState().fetchStatus();

      expect(useDashboardStore.getState().isLoading).toBe(false);
      // Should not throw — silent degradation
    });

    it('drops a row the response no longer has — a deleted or moved project (RU-09.2.1 v2 #8)', async () => {
      useDashboardStore.setState({
        projectStatuses: new Map([['project-c', {
          projectSlug: 'project-c',
          activeSessionCount: 1,
          totalSessionCount: 1,
          terminalCount: 0,
        }]]),
      });

      vi.mocked(dashboardApi.getStatus).mockResolvedValue({
        projects: [mockStatus1],
      });

      await useDashboardStore.getState().fetchStatus();

      const { projectStatuses } = useDashboardStore.getState();
      expect([...projectStatuses.keys()]).toEqual(['project-a']);
      expect(useDashboardStore.getState().getTotals().totalSessions).toBe(5);
    });

    it('keeps a live change that arrived while the request was out (RU-09.2.1 v2 #9)', async () => {
      let respond!: (v: { projects: DashboardProjectStatus[] }) => void;
      vi.mocked(dashboardApi.getStatus).mockReturnValue(new Promise((r) => { respond = r; }));

      const pending = useDashboardStore.getState().fetchStatus();
      // The server read A while it had 2 running; it then ended them, and a new project D appeared.
      useDashboardStore.getState().updateProjectStatus({ projectSlug: 'project-a', status: { ...mockStatus1, activeSessionCount: 0 } });
      useDashboardStore.getState().updateProjectStatus({
        projectSlug: 'project-d',
        status: { projectSlug: 'project-d', activeSessionCount: 1, totalSessionCount: 1, terminalCount: 0 },
      });
      respond({ projects: [mockStatus1, mockStatus2] });
      await pending;

      const { projectStatuses } = useDashboardStore.getState();
      expect(projectStatuses.get('project-a')?.activeSessionCount).toBe(0);
      expect(projectStatuses.get('project-b')).toEqual(mockStatus2);
      expect(projectStatuses.has('project-d')).toBe(true);
    });

    it('drops an older response that lands after a newer one', async () => {
      let respondOld!: (v: { projects: DashboardProjectStatus[] }) => void;
      vi.mocked(dashboardApi.getStatus)
        .mockReturnValueOnce(new Promise((r) => { respondOld = r; }))
        .mockResolvedValueOnce({ projects: [{ ...mockStatus1, activeSessionCount: 0 }] });

      const older = useDashboardStore.getState().fetchStatus();
      await useDashboardStore.getState().fetchStatus();
      respondOld({ projects: [mockStatus1] });
      await older;

      expect(useDashboardStore.getState().projectStatuses.get('project-a')?.activeSessionCount).toBe(0);
      expect(useDashboardStore.getState().isLoading).toBe(false);
    });
  });

  describe('updateProjectStatus', () => {
    it('should update existing project entry in Map', () => {
      useDashboardStore.setState({
        projectStatuses: new Map([['project-a', mockStatus1]]),
      });

      const updatedStatus: DashboardProjectStatus = {
        ...mockStatus1,
        activeSessionCount: 5,
      };

      useDashboardStore.getState().updateProjectStatus({
        projectSlug: 'project-a',
        status: updatedStatus,
      });

      expect(useDashboardStore.getState().projectStatuses.get('project-a')).toEqual(updatedStatus);
    });

    it('should add new project entry if projectSlug not in Map', () => {
      useDashboardStore.setState({
        projectStatuses: new Map(),
      });

      const event: DashboardStatusChangeEvent = {
        projectSlug: 'project-new',
        status: mockStatus2,
      };

      useDashboardStore.getState().updateProjectStatus(event);

      expect(useDashboardStore.getState().projectStatuses.get('project-new')).toEqual(mockStatus2);
      expect(useDashboardStore.getState().projectStatuses.size).toBe(1);
    });

    // Conversation-turn boundaries propagate to the project list (card timestamp + order)
    describe('project list activity notification', () => {
      const projectA = { originalPath: '/u/a', projectSlug: 'project-a', sessionCount: 1, lastModified: '2026-01-02T00:00:00Z', isBmadProject: false };
      const projectB = { originalPath: '/u/b', projectSlug: 'project-b', sessionCount: 1, lastModified: '2026-01-01T00:00:00Z', isBmadProject: false };

      beforeEach(() => {
        useProjectStore.setState({ projects: [{ ...projectA }, { ...projectB }] });
      });

      it('moves the project to the top when its stream count rises from 0', () => {
        useDashboardStore.setState({
          projectStatuses: new Map([['project-b', { ...mockStatus2, activeSessionCount: 0 }]]),
        });
        const before = Date.now();

        useDashboardStore.getState().updateProjectStatus({
          projectSlug: 'project-b',
          status: { ...mockStatus2, activeSessionCount: 1 },
        });

        const projects = useProjectStore.getState().projects;
        expect(projects.map(p => p.projectSlug)).toEqual(['project-b', 'project-a']);
        expect(new Date(projects[0].lastModified).getTime()).toBeGreaterThanOrEqual(before);
      });

      it('refreshes the timestamp in place when the stream count drops to 0', () => {
        useDashboardStore.setState({
          projectStatuses: new Map([['project-b', { ...mockStatus2, activeSessionCount: 1 }]]),
        });
        const before = Date.now();

        useDashboardStore.getState().updateProjectStatus({
          projectSlug: 'project-b',
          status: { ...mockStatus2, activeSessionCount: 0 },
        });

        const projects = useProjectStore.getState().projects;
        expect(projects.map(p => p.projectSlug)).toEqual(['project-a', 'project-b']);
        expect(new Date(projects[1].lastModified).getTime()).toBeGreaterThanOrEqual(before);
      });

      it('does not touch the project list when the stream count is unchanged', () => {
        useDashboardStore.setState({
          projectStatuses: new Map([['project-b', { ...mockStatus2, activeSessionCount: 1 }]]),
        });

        useDashboardStore.getState().updateProjectStatus({
          projectSlug: 'project-b',
          status: { ...mockStatus2, activeSessionCount: 1, terminalCount: 9 },
        });

        const projects = useProjectStore.getState().projects;
        expect(projects.map(p => p.projectSlug)).toEqual(['project-a', 'project-b']);
        expect(projects[1].lastModified).toBe('2026-01-01T00:00:00Z');
      });
    });
  });

  describe('getProjectStatus', () => {
    it('should return correct status for known slug', () => {
      useDashboardStore.setState({
        projectStatuses: new Map([['project-a', mockStatus1]]),
      });

      expect(useDashboardStore.getState().getProjectStatus('project-a')).toEqual(mockStatus1);
    });

    it('should return undefined for unknown slug', () => {
      useDashboardStore.setState({
        projectStatuses: new Map([['project-a', mockStatus1]]),
      });

      expect(useDashboardStore.getState().getProjectStatus('unknown')).toBeUndefined();
    });
  });

  describe('getTotals', () => {
    it('should aggregate correctly across all projects', () => {
      useDashboardStore.setState({
        projectStatuses: new Map([
          ['project-a', mockStatus1], // activeSessions: 2, terminals: 1
          ['project-b', mockStatus2], // activeSessions: 0, terminals: 2
        ]),
      });

      const totals = useDashboardStore.getState().getTotals();

      expect(totals.totalSessions).toBe(8);  // 5 + 3
      expect(totals.activeSessions).toBe(2); // 2 + 0
      expect(totals.terminals).toBe(3);       // 1 + 2
    });

    it('should return all zeros when Map is empty', () => {
      const totals = useDashboardStore.getState().getTotals();

      expect(totals.totalSessions).toBe(0);
      expect(totals.activeSessions).toBe(0);
      expect(totals.terminals).toBe(0);
    });
  });

  describe('subscribe / unsubscribe', () => {
    it('should emit dashboard:subscribe via socket', () => {
      useDashboardStore.getState().subscribe();

      expect(mockSocket.emit).toHaveBeenCalledWith('dashboard:subscribe');
      useDashboardStore.getState().unsubscribe();
    });

    it('should emit dashboard:unsubscribe via socket once the last subscriber leaves (BS-47)', () => {
      useDashboardStore.getState().subscribe();
      useDashboardStore.getState().unsubscribe();

      expect(mockSocket.emit).toHaveBeenCalledWith('dashboard:unsubscribe');
    });

    it('an unsubscribe without a subscriber emits nothing', () => {
      mockSocket.emit.mockClear();
      useDashboardStore.getState().unsubscribe();

      expect(mockSocket.emit).not.toHaveBeenCalled();
    });
  });

  // SR-D v2 #23: a relocation changes the project set (old slug gone, new slug in) — the
  // rows follow it at once instead of the old row being summed until a reload.
  describe('project relocation (SR-D v2 #23)', () => {
    const relocatedHandler = () => {
      const call = mockSocket.on.mock.calls.find(([event]) => event === 'project:relocated');
      expect(call).toBeDefined();
      return call![1] as (data: unknown) => void;
    };

    it('drops the old slugs (nested ones too) and re-reads the project set', async () => {
      useDashboardStore.setState({
        projectStatuses: new Map([
          ['project-a', mockStatus1],
          ['project-a-sub', { ...mockStatus2, projectSlug: 'project-a-sub' }],
          ['project-c', { ...mockStatus2, projectSlug: 'project-c' }],
        ]),
      });
      let resolveStatus!: (v: { projects: DashboardProjectStatus[] }) => void;
      vi.mocked(dashboardApi.getStatus).mockReturnValue(new Promise((resolve) => { resolveStatus = resolve; }));
      useDashboardStore.getState().subscribe();

      relocatedHandler()({
        relocationId: 'r1', kind: 'apply', fromSlug: 'project-a', toSlug: 'project-moved',
        fromPath: '/a', toPath: '/moved', journalId: 'j', backupBytes: 0, warnings: [],
        nested: [{ fromSlug: 'project-a-sub', toSlug: 'project-moved-sub', fromPath: '/a/sub', toPath: '/moved/sub' }],
      });

      // The old rows are out of the totals right away.
      expect([...useDashboardStore.getState().projectStatuses.keys()]).toEqual(['project-c']);
      expect(dashboardApi.getStatus).toHaveBeenCalledTimes(1);

      resolveStatus({
        projects: [
          { ...mockStatus1, projectSlug: 'project-moved' },
          { ...mockStatus2, projectSlug: 'project-moved-sub' },
          { ...mockStatus2, projectSlug: 'project-c' },
        ],
      });
      await vi.waitFor(() => expect(useDashboardStore.getState().projectStatuses.has('project-moved')).toBe(true));
      expect(useDashboardStore.getState().getTotals().totalSessions).toBe(5 + 3 + 3);

      useDashboardStore.getState().unsubscribe();
      expect(mockSocket.off).toHaveBeenCalledWith('project:relocated', relocatedHandler());
    });
  });
  describe('project delete (RU-09.2.1 v2 #16)', () => {
    const row = (slug: string, total: number, terminals: number): DashboardProjectStatus => ({
      projectSlug: slug, activeSessionCount: 0, totalSessionCount: total, terminalCount: terminals,
    });

    it('drops the deleted project from the totals at once and re-reads the set', async () => {
      useDashboardStore.setState({ projectStatuses: new Map([['del-a', row('del-a', 5, 1)], ['del-b', row('del-b', 3, 0)]]) });
      vi.mocked(dashboardApi.getStatus).mockResolvedValue({ projects: [row('del-b', 3, 0)] });

      useDashboardStore.getState().removeProject('del-a');

      expect(useDashboardStore.getState().getTotals()).toEqual({ totalSessions: 3, activeSessions: 0, terminals: 0 });
      expect(dashboardApi.getStatus).toHaveBeenCalledTimes(1);
    });

    it('a full status answer requested before the delete does not bring the row back', async () => {
      let answerOld!: (v: { projects: DashboardProjectStatus[] }) => void;
      vi.mocked(dashboardApi.getStatus)
        .mockImplementationOnce(() => new Promise((r) => { answerOld = r; }))
        .mockResolvedValueOnce({ projects: [row('del-d', 3, 0)] });
      const older = useDashboardStore.getState().fetchStatus();

      useDashboardStore.getState().removeProject('del-c');
      await Promise.resolve();
      answerOld({ projects: [row('del-c', 5, 1), row('del-d', 3, 0)] });
      await older;
      await new Promise((r) => setTimeout(r, 0));

      expect(useDashboardStore.getState().projectStatuses.has('del-c')).toBe(false);
      expect(useDashboardStore.getState().getTotals().totalSessions).toBe(3);
    });

    it('a late status change for the deleted slug does not recreate its row', () => {
      vi.mocked(dashboardApi.getStatus).mockResolvedValue({ projects: [] });
      useDashboardStore.setState({ projectStatuses: new Map([['del-e', row('del-e', 5, 1)]]) });
      useDashboardStore.getState().removeProject('del-e');

      useDashboardStore.getState().updateProjectStatus({ projectSlug: 'del-e', status: row('del-e', 5, 1) });

      expect(useDashboardStore.getState().projectStatuses.has('del-e')).toBe(false);
    });

    it('a project re-added under the same slug takes live changes again', () => {
      vi.mocked(dashboardApi.getStatus).mockResolvedValue({ projects: [] });
      useDashboardStore.getState().removeProject('del-f');
      useProjectStore.setState({ projects: [{ projectSlug: 'del-f', originalPath: '/f', sessionCount: 0, lastModified: '2026-11-01T00:00:00.000Z', isBmadProject: false }] as never });

      useDashboardStore.getState().updateProjectStatus({ projectSlug: 'del-f', status: row('del-f', 1, 0) });

      expect(useDashboardStore.getState().projectStatuses.get('del-f')?.totalSessionCount).toBe(1);
    });
  });

  describe('project created / deleted elsewhere (RU-09.1.1 v2 #29)', () => {
    const row = (slug: string, total: number): DashboardProjectStatus => ({
      projectSlug: slug, activeSessionCount: 0, totalSessionCount: total, terminalCount: 0,
    });
    const listChangeHandler = () => {
      const call = mockSocket.on.mock.calls.find(([event]) => event === 'project:list-change');
      expect(call).toBeDefined();
      return call![1] as (data: unknown) => void;
    };

    it('a deleted project leaves the totals at once, and a late status change does not bring it back', () => {
      vi.mocked(dashboardApi.getStatus).mockResolvedValue({ projects: [row('lc-b', 3)] });
      useDashboardStore.setState({ projectStatuses: new Map([['lc-a', row('lc-a', 5)], ['lc-b', row('lc-b', 3)]]) });
      useDashboardStore.getState().subscribe();

      listChangeHandler()({ projectSlug: 'lc-a', change: 'deleted' });
      expect(useDashboardStore.getState().getTotals().totalSessions).toBe(3);
      useDashboardStore.getState().updateProjectStatus({ projectSlug: 'lc-a', status: row('lc-a', 5) });
      expect(useDashboardStore.getState().projectStatuses.has('lc-a')).toBe(false);

      useDashboardStore.getState().unsubscribe();
      expect(mockSocket.off).toHaveBeenCalledWith('project:list-change', listChangeHandler());
    });

    it('a created project is read with the whole set', async () => {
      vi.mocked(dashboardApi.getStatus).mockResolvedValue({ projects: [row('lc-c', 0), row('lc-new', 1)] });
      useDashboardStore.setState({ projectStatuses: new Map([['lc-c', row('lc-c', 0)]]) });
      useDashboardStore.getState().subscribe();

      listChangeHandler()({ projectSlug: 'lc-new', change: 'created' });
      await vi.waitFor(() => expect(useDashboardStore.getState().projectStatuses.has('lc-new')).toBe(true));

      useDashboardStore.getState().unsubscribe();
    });
  });
});
