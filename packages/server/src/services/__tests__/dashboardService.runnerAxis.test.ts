/**
 * Story 53.2, Task 3.2 — project-card runner axis (runnerRunningCount).
 *
 * Sibling of dashboardService.test.ts. Every runner INSTANCE is counted under
 * its own state (running / paused / error-paused); an awaiting-children parent
 * is not counted (its children are). A zero field is ABSENT (hard constraint 2
 * — today's shape).
 * The registry is mocked at the module seam (the memory list is the only
 * surface consumed — no restore scan, no disk).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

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
    readUnreadSessions: () => Promise.resolve([]),
  },
}));

vi.mock('../../handlers/websocket.js', () => ({
  getActiveSessionCountsByProject: () => new Map(),
  getPendingQuestionCountsByProject: () => new Map(),
  getPendingInteractionCountsByProject: () => new Map(),
}));

const mockRegistryList = vi.fn();
vi.mock('../scriptRunner/scriptRunnerRegistry.js', () => ({
  sharedScriptRunnerRegistry: {
    list: (...args: unknown[]) => mockRegistryList(...args),
  },
}));

vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { dashboardService } from '../dashboardService.js';

interface FakeDescriptor {
  instanceId: string;
  state: string;
  rootInstanceId?: string;
}

const desc = (instanceId: string, state: string, rootInstanceId?: string): FakeDescriptor => ({
  instanceId,
  state,
  ...(rootInstanceId !== undefined ? { rootInstanceId } : {}),
});

describe('dashboardService — runner axis (Story 53.2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveProjectInfo.mockResolvedValue({ projectSlug: 'proj', originalPath: '/path', sessionCount: 0 });
    mockGetSessionsByProject.mockReturnValue([]);
    mockRegistryList.mockReturnValue([]);
    // @ts-expect-error accessing private field for test reset
    dashboardService.statusCache = null;
  });

  it('counts a standalone running root as 1', async () => {
    mockRegistryList.mockReturnValue([desc('root-a', 'running')]);
    const result = await dashboardService.getProjectStatus('proj');
    expect(result.runnerRunningCount).toBe(1);
  });

  it('counts every running INSTANCE, children included — an awaiting-children parent is not counted', async () => {
    mockRegistryList.mockReturnValue([
      desc('root-a', 'awaiting-children'),
      desc('child-a1', 'running', 'root-a'),
      desc('child-a2', 'running', 'root-a'),
      desc('root-b', 'running'),
    ]);
    const result = await dashboardService.getProjectStatus('proj');
    expect(result.runnerRunningCount).toBe(3);
  });

  it('counts each instance under its own state — running, paused and error-paused members of one tree all show', async () => {
    mockRegistryList.mockReturnValue([
      desc('root-a', 'paused'),
      desc('child-a1', 'running', 'root-a'),
      desc('child-a2', 'error-paused', 'root-a'),
      desc('root-b', 'paused'),
      desc('root-c', 'error-paused'),
      desc('root-d', 'completed'),
      desc('root-e', 'aborted'),
    ]);
    const result = await dashboardService.getProjectStatus('proj');
    expect(result.runnerRunningCount).toBe(1);
    expect(result.runnerPausedCount).toBe(2);
    expect(result.runnerErrorPausedCount).toBe(2);
  });

  it('omits a zero field (0 is never emitted)', async () => {
    mockRegistryList.mockReturnValue([desc('root-a', 'paused'), desc('root-b', 'completed')]);
    const result = await dashboardService.getProjectStatus('proj');
    expect('runnerRunningCount' in result).toBe(false);
    expect(result.runnerPausedCount).toBe(1);
    expect('runnerErrorPausedCount' in result).toBe(false);
  });

  it('omits the field with zero instances — getStatus keeps today’s exact shape (hard constraint 2)', async () => {
    mockScanProjects.mockResolvedValue([{ projectSlug: 'proj', sessionCount: 2 }]);
    const result = await dashboardService.getStatus();
    expect(result.projects[0]).toEqual({
      projectSlug: 'proj',
      activeSessionCount: 0,
      totalSessionCount: 2,
      terminalCount: 0,
    });
  });

  it('feeds the runner axis into getStatus aggregation per project', async () => {
    mockScanProjects.mockResolvedValue([
      { projectSlug: 'proj-a', sessionCount: 1 },
      { projectSlug: 'proj-b', sessionCount: 1 },
    ]);
    mockRegistryList.mockImplementation((slug: unknown) =>
      slug === 'proj-a' ? [desc('root-a', 'running')] : [],
    );
    const result = await dashboardService.getStatus();
    const a = result.projects.find((p) => p.projectSlug === 'proj-a')!;
    const b = result.projects.find((p) => p.projectSlug === 'proj-b')!;
    expect(a.runnerRunningCount).toBe(1);
    expect('runnerRunningCount' in b).toBe(false);
  });
});
