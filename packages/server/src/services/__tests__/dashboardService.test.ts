/**
 * DashboardService Tests
 * Story 20.1: Server Dashboard Status Aggregation API
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock dependencies before imports
const mockGetSessionsByProject = vi.fn();
vi.mock('../ptyService.js', () => ({
  ptyService: {
    getSessionsByProject: (...args: unknown[]) => mockGetSessionsByProject(...args),
  },
}));

const mockScanProjects = vi.fn();
const mockResolveProjectInfo = vi.fn();
vi.mock('../projectService.js', () => ({
  projectService: {
    scanProjects: (...args: unknown[]) => mockScanProjects(...args),
    resolveProjectInfo: (...args: unknown[]) => mockResolveProjectInfo(...args),
    // Default "no unread marks" — the field is emitted only for counts > 0, so the
    // pre-existing status-shape assertions stay valid; tests can override per-case.
    readUnreadSessions: (...args: unknown[]) => mockReadUnreadSessions(...args) ?? Promise.resolve([]),
  },
}));
const mockReadUnreadSessions = vi.fn();

const mockGetActiveSessionCountsByProject = vi.fn();
const mockGetPendingQuestionCountsByProject = vi.fn();
vi.mock('../../handlers/websocket.js', () => ({
  getActiveSessionCountsByProject: () => mockGetActiveSessionCountsByProject(),
  // Default to "no pending questions" — the field is emitted only for counts > 0, so the
  // pre-existing status-shape assertions stay valid; tests can override per-case.
  getPendingQuestionCountsByProject: () => mockGetPendingQuestionCountsByProject() ?? new Map(),
}));

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => mockLog,
}));

import { dashboardService } from '../dashboardService.js';

describe('DashboardService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetActiveSessionCountsByProject.mockReturnValue(new Map());
    // Clear internal cache between tests
    // @ts-expect-error accessing private field for test reset
    dashboardService.statusCache = null;
  });

  describe('getStatus()', () => {
    it('returns correct aggregated data for multiple projects', async () => {
      mockScanProjects.mockResolvedValue([
        { projectSlug: 'project-a', sessionCount: 5 },
        { projectSlug: 'project-b', sessionCount: 3 },
      ]);

      const activeCounts = new Map([
        ['project-a', 1],
        ['project-b', 1],
      ]);
      mockGetActiveSessionCountsByProject.mockReturnValue(activeCounts);

      // project-a has 2 terminals, project-b has 0
      mockGetSessionsByProject.mockImplementation((slug: string) => {
        if (slug === 'project-a') return [{ terminalId: 't1' }, { terminalId: 't2' }];
        return [];
      });

      const result = await dashboardService.getStatus();

      expect(result.projects).toHaveLength(2);

      const projectA = result.projects.find((p) => p.projectSlug === 'project-a');
      expect(projectA).toEqual({
        projectSlug: 'project-a',
        activeSessionCount: 1,
        totalSessionCount: 5,
        terminalCount: 2,
      });

      const projectB = result.projects.find((p) => p.projectSlug === 'project-b');
      expect(projectB).toEqual({
        projectSlug: 'project-b',
        activeSessionCount: 1,
        totalSessionCount: 3,
        terminalCount: 0,
      });
    });

    it('leaves the representative residence out of the aggregate (Story 60.1)', async () => {
      mockScanProjects.mockResolvedValue([
        { projectSlug: 'project-a', sessionCount: 2 },
        { projectSlug: 'residence', sessionCount: 4, isRepresentativeResidence: true },
      ]);
      mockGetSessionsByProject.mockReturnValue([]);

      const result = await dashboardService.getStatus();

      expect(result.projects.map((p) => p.projectSlug)).toEqual(['project-a']);
    });

    it('returns zero counts when no active sessions/terminals', async () => {
      mockScanProjects.mockResolvedValue([
        { projectSlug: 'project-a', sessionCount: 2 },
      ]);
      mockGetActiveSessionCountsByProject.mockReturnValue(new Map());
      mockGetSessionsByProject.mockReturnValue([]);

      const result = await dashboardService.getStatus();

      expect(result.projects[0]).toEqual({
        projectSlug: 'project-a',
        activeSessionCount: 0,
        totalSessionCount: 2,
        terminalCount: 0,
      });
    });

    it('performance: aggregation completes within 100ms for 10+ projects', async () => {
      const projects = Array.from({ length: 15 }, (_, i) => ({
        projectSlug: `project-${i}`,
        sessionCount: i,
      }));
      mockScanProjects.mockResolvedValue(projects);
      mockGetSessionsByProject.mockReturnValue([]);

      const start = performance.now();
      await dashboardService.getStatus();
      const elapsed = performance.now() - start;

      expect(elapsed).toBeLessThan(100);
    });

    it('attributes active sessions across slug-casing differences on win32', async () => {
      // Regression: a project registered with a lowercase drive-letter slug
      // (d--repo-app) whose live stream was keyed from an uppercase-cased
      // working directory — the count maps are folded, the lookup must be too.
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        mockScanProjects.mockResolvedValue([{ projectSlug: 'D--repo-App', sessionCount: 1 }]);
        mockGetActiveSessionCountsByProject.mockReturnValue(new Map([['d--repo-app', 2]]));
        mockGetPendingQuestionCountsByProject.mockReturnValue(new Map([['d--repo-app', 1]]));
        mockGetSessionsByProject.mockReturnValue([]);

        const result = await dashboardService.getStatus();
        expect(result.projects[0].activeSessionCount).toBe(2);
        expect(result.projects[0].pendingQuestionCount).toBe(1);
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      }
    });

    it('uses cache for repeated calls within TTL', async () => {
      mockScanProjects.mockResolvedValue([{ projectSlug: 'p1', sessionCount: 1 }]);
      mockGetSessionsByProject.mockReturnValue([]);

      await dashboardService.getStatus();
      await dashboardService.getStatus();

      expect(mockScanProjects).toHaveBeenCalledTimes(1);
    });

    it('reads unread marks by the path the scan already found', async () => {
      mockScanProjects.mockResolvedValue([
        { projectSlug: 'project-a', originalPath: '/work/a', sessionCount: 2 },
      ]);
      mockGetSessionsByProject.mockReturnValue([]);
      mockReadUnreadSessions.mockResolvedValue(['s1', 's2']);

      const result = await dashboardService.getStatus();

      expect(mockReadUnreadSessions).toHaveBeenCalledWith('/work/a');
      expect(result.projects[0].unreadSessionCount).toBe(2);
    });
  });

  describe('getProjectStatus()', () => {
    it('returns correct single project status from one index read', async () => {
      mockResolveProjectInfo.mockResolvedValue({ projectSlug: 'my-project', originalPath: '/path/to/project', sessionCount: 10 });
      const activeCounts = new Map([['my-project', 1]]);
      mockGetActiveSessionCountsByProject.mockReturnValue(activeCounts);
      mockGetSessionsByProject.mockReturnValue([{ terminalId: 't1' }]);
      mockReadUnreadSessions.mockResolvedValue(['s1']);

      const result = await dashboardService.getProjectStatus('my-project');

      expect(result).toEqual({
        projectSlug: 'my-project',
        activeSessionCount: 1,
        totalSessionCount: 10,
        terminalCount: 1,
        unreadSessionCount: 1,
      });
      expect(mockResolveProjectInfo).toHaveBeenCalledTimes(1);
      expect(mockReadUnreadSessions).toHaveBeenCalledWith('/path/to/project');
    });

    it('rejects an unknown projectSlug with PROJECT_NOT_FOUND', async () => {
      mockResolveProjectInfo.mockResolvedValue(null);

      await expect(dashboardService.getProjectStatus('invalid-slug')).rejects.toMatchObject({
        code: 'PROJECT_NOT_FOUND',
      });
    });

    // RU-01.2.1 v2 #41 (RU-09.1.2 file): the only caller treats a removed project as
    // a normal outcome and owns the logging, so the lookup itself must not warn.
    it('does not log when the project is not found — the caller owns that outcome', async () => {
      mockResolveProjectInfo.mockResolvedValue(null);

      await expect(dashboardService.getProjectStatus('removed-slug')).rejects.toMatchObject({
        code: 'PROJECT_NOT_FOUND',
      });
      expect(mockLog.warn).not.toHaveBeenCalled();
      expect(mockLog.error).not.toHaveBeenCalled();
    });

    it('returns zero active count when no active sessions for project', async () => {
      mockResolveProjectInfo.mockResolvedValue({ projectSlug: 'proj', originalPath: '/path', sessionCount: 5 });
      mockGetActiveSessionCountsByProject.mockReturnValue(new Map());
      mockGetSessionsByProject.mockReturnValue([]);

      const result = await dashboardService.getProjectStatus('proj');
      expect(result.activeSessionCount).toBe(0);
    });

    it('defaults totalSessionCount to 0 when project has no sessions', async () => {
      mockResolveProjectInfo.mockResolvedValue({ projectSlug: 'empty-project', originalPath: '/path', sessionCount: 0 });
      mockGetActiveSessionCountsByProject.mockReturnValue(new Map());
      mockGetSessionsByProject.mockReturnValue([]);

      const result = await dashboardService.getProjectStatus('empty-project');
      expect(result.totalSessionCount).toBe(0);
    });
  });
});
