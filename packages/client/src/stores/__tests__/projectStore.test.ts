/**
 * Project Store Tests
 * [Source: Story 3.2 - Task 2]
 * [Extended: Story 3.6 - Task 5: Project creation tests]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useProjectStore } from '../projectStore';
import { ApiError } from '../../services/api/client';

// Mock the projects API
vi.mock('../../services/api/projects', () => ({
  projectsApi: {
    list: vi.fn(),
    create: vi.fn(),
    validatePath: vi.fn(),
    setupBmad: vi.fn(),
    setupMethodology: vi.fn(),
    methodologyBundles: vi.fn(),
    transitionMethodology: vi.fn(),
    delete: vi.fn(),
    relocations: vi.fn(),
  },
}));

// Mock the slash-command palette cache hooks (Story 43.5 AC3) — same pattern as
// harnessCommandStore.test (28.5).
vi.mock('../../hooks/useSlashCommands', () => ({
  invalidateSlashCommandsCache: vi.fn(),
  SLASH_COMMANDS_CHANGED_EVENT: 'hammoc:slashCommandsChanged',
}));

// Minimal event-capable socket mock for subscribeSettingsSync — __trigger lets a
// test simulate a server broadcast landing.
vi.mock('../../services/socket', () => {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const socket = {
    on: (event: string, cb: (...args: unknown[]) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(cb);
    },
    off: (event: string, cb: (...args: unknown[]) => void) => {
      listeners.get(event)?.delete(cb);
    },
    __trigger: (event: string, payload: unknown) => {
      listeners.get(event)?.forEach((cb) => cb(payload));
    },
    __listenerCount: (event: string) => listeners.get(event)?.size ?? 0,
  };
  return { getSocket: () => socket };
});

import { toast } from 'sonner';
import { projectsApi } from '../../services/api/projects';
import { getSocket } from '../../services/socket';
import {
  invalidateSlashCommandsCache,
  SLASH_COMMANDS_CHANGED_EVENT,
} from '../../hooks/useSlashCommands';

type MockSocket = ReturnType<typeof getSocket> & {
  __trigger: (event: string, payload: unknown) => void;
  __listenerCount: (event: string) => number;
};

const mockedInvalidate = vi.mocked(invalidateSlashCommandsCache);

describe('useProjectStore', () => {
  beforeEach(() => {
    // Reset store state
    useProjectStore.setState({
      projects: [],
      hasListed: false,
      isLoading: false,
      error: null,
      // Story 3.6 - Project creation state
      isCreating: false,
      createError: null,
      pathValidation: null,
      isValidating: false,
    });
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('initial state', () => {
    it('should have correct initial state', () => {
      const state = useProjectStore.getState();
      expect(state.projects).toEqual([]);
      expect(state.isLoading).toBe(false);
      expect(state.error).toBeNull();
    });
  });

  describe('noteProjectActivity', () => {
    const baseProjects = [
      { originalPath: '/u/top', projectSlug: 'top', sessionCount: 1, lastModified: '2026-01-03T00:00:00Z', isBmadProject: false },
      { originalPath: '/u/mid', projectSlug: 'mid', sessionCount: 2, lastModified: '2026-01-02T00:00:00Z', isBmadProject: false },
      { originalPath: '/u/bot', projectSlug: 'bot', sessionCount: 3, lastModified: '2026-01-01T00:00:00Z', isBmadProject: false },
    ];

    beforeEach(() => {
      useProjectStore.setState({ projects: baseProjects.map(p => ({ ...p })) });
    });

    it('moves a project to the top and refreshes its timestamp when a stream starts', () => {
      const before = Date.now();
      useProjectStore.getState().noteProjectActivity('mid', true);

      const projects = useProjectStore.getState().projects;
      expect(projects.map(p => p.projectSlug)).toEqual(['mid', 'top', 'bot']);
      expect(new Date(projects[0].lastModified).getTime()).toBeGreaterThanOrEqual(before);
    });

    it('refreshes the timestamp in place when a stream ends', () => {
      const before = Date.now();
      useProjectStore.getState().noteProjectActivity('mid', false);

      const projects = useProjectStore.getState().projects;
      expect(projects.map(p => p.projectSlug)).toEqual(['top', 'mid', 'bot']);
      expect(new Date(projects[1].lastModified).getTime()).toBeGreaterThanOrEqual(before);
    });

    it('ignores projects not present in the list', () => {
      useProjectStore.getState().noteProjectActivity('unknown', true);
      expect(useProjectStore.getState().projects).toEqual(baseProjects);
    });
  });

  describe('fetchProjects - in-flight reconciliation', () => {
    const projA = { originalPath: '/u/ra', projectSlug: 'recon-a', sessionCount: 1, lastModified: '2026-01-02T00:00:00Z', isBmadProject: false };
    const projB = { originalPath: '/u/rb', projectSlug: 'recon-b', sessionCount: 1, lastModified: '2026-01-03T00:00:00Z', isBmadProject: false };

    it('re-applies activity that arrived while the fetch was in flight', async () => {
      let resolveList!: (value: { projects: (typeof projA)[] }) => void;
      vi.mocked(projectsApi.list).mockReturnValue(
        new Promise((resolve) => { resolveList = resolve; })
      );

      const fetchPromise = useProjectStore.getState().fetchProjects();
      // A stream starts mid-flight for recon-a (not yet in the empty local list)
      useProjectStore.getState().noteProjectActivity('recon-a', true);
      // Server responds with the pre-activity snapshot: recon-b ranked first
      resolveList({ projects: [projB, projA] });
      await fetchPromise;

      const projects = useProjectStore.getState().projects;
      expect(projects.map((p) => p.projectSlug)).toEqual(['recon-a', 'recon-b']);
      expect(new Date(projects[0].lastModified).getTime()).toBeGreaterThan(
        new Date(projB.lastModified).getTime()
      );
    });

    it('discards a stale response when a newer fetch was issued meanwhile', async () => {
      let resolveFirst!: (value: { projects: (typeof projA)[] }) => void;
      vi.mocked(projectsApi.list)
        .mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }))
        .mockResolvedValueOnce({ projects: [projB] });

      const first = useProjectStore.getState().fetchProjects();
      const second = useProjectStore.getState().fetchProjects();
      await second;
      // The older request resolves last with stale data — must be discarded
      resolveFirst({ projects: [projA] });
      await first;

      expect(useProjectStore.getState().projects.map((p) => p.projectSlug)).toEqual(['recon-b']);
    });

    it('a read overtaken by a newer one settles only once the newer read put the list in', async () => {
      let resolveFirst!: (value: { projects: (typeof projA)[] }) => void;
      let resolveSecond!: (value: { projects: (typeof projA)[] }) => void;
      vi.mocked(projectsApi.list)
        .mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }))
        .mockReturnValueOnce(new Promise((resolve) => { resolveSecond = resolve; }));

      let firstSettled = false;
      const first = useProjectStore.getState().fetchProjects().then(() => { firstSettled = true; });
      const second = useProjectStore.getState().fetchProjects();
      // The older answer arrives first and is dropped — its caller must not be told "done"
      resolveFirst({ projects: [projA] });
      await new Promise((r) => setTimeout(r, 0));
      expect(firstSettled).toBe(false);

      resolveSecond({ projects: [projA, projB] });
      await first;
      expect(useProjectStore.getState().projects.map((p) => p.projectSlug)).toEqual(['recon-a', 'recon-b']);
      await second;
    });

    it('a read overtaken by a newer one that fails settles with that failure in the store', async () => {
      let resolveFirst!: (value: { projects: (typeof projA)[] }) => void;
      let rejectSecond!: (err: unknown) => void;
      vi.mocked(projectsApi.list)
        .mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }))
        .mockReturnValueOnce(new Promise((_, reject) => { rejectSecond = reject; }));

      let firstSettled = false;
      const first = useProjectStore.getState().fetchProjects().then(() => { firstSettled = true; });
      void useProjectStore.getState().fetchProjects();
      resolveFirst({ projects: [projA] });
      await new Promise((r) => setTimeout(r, 0));
      expect(firstSettled).toBe(false);

      rejectSecond(new ApiError(500, 'SERVER_ERROR', 'list failed'));
      await first;

      expect(useProjectStore.getState().projects).toEqual([]);
      expect(useProjectStore.getState().error).toBe('list failed');
    });
  });

  describe('fetchProjects', () => {
    it('should fetch projects successfully', async () => {
      const mockProjects = [
        {
          originalPath: '/Users/user/my-project',
          projectSlug: 'abc123',
          sessionCount: 5,
          lastModified: '2026-02-01T10:00:00Z',
          isBmadProject: true,
        },
        {
          originalPath: '/Users/user/another-project',
          projectSlug: 'def456',
          sessionCount: 2,
          lastModified: '2026-01-31T15:00:00Z',
          isBmadProject: false,
        },
      ];

      vi.mocked(projectsApi.list).mockResolvedValue({ projects: mockProjects });

      await useProjectStore.getState().fetchProjects();

      expect(useProjectStore.getState().projects).toEqual(mockProjects);
      expect(useProjectStore.getState().isLoading).toBe(false);
      expect(useProjectStore.getState().error).toBeNull();
    });

    it('should handle empty projects list', async () => {
      vi.mocked(projectsApi.list).mockResolvedValue({ projects: [] });

      await useProjectStore.getState().fetchProjects();

      expect(useProjectStore.getState().projects).toEqual([]);
      expect(useProjectStore.getState().isLoading).toBe(false);
      expect(useProjectStore.getState().error).toBeNull();
    });

    it('should set isLoading during fetch', async () => {
      let resolvePromise: (value: { projects: [] }) => void;
      vi.mocked(projectsApi.list).mockImplementation(
        () =>
          new Promise((resolve) => {
            resolvePromise = resolve;
          })
      );

      // Start fetch
      const fetchPromise = useProjectStore.getState().fetchProjects();

      // Check loading state
      expect(useProjectStore.getState().isLoading).toBe(true);
      expect(useProjectStore.getState().error).toBeNull();

      // Resolve promise
      resolvePromise!({ projects: [] });
      await fetchPromise;

      // Check state after completion
      expect(useProjectStore.getState().isLoading).toBe(false);
    });

    it('should handle ApiError', async () => {
      vi.mocked(projectsApi.list).mockRejectedValue(
        new ApiError(500, 'PROJECT_SCAN_ERROR', '프로젝트 스캔 중 오류 발생')
      );

      await useProjectStore.getState().fetchProjects();

      expect(useProjectStore.getState().projects).toEqual([]);
      expect(useProjectStore.getState().isLoading).toBe(false);
      expect(useProjectStore.getState().error).toBe('프로젝트 스캔 중 오류 발생');
    });

    it('should handle unexpected errors', async () => {
      vi.mocked(projectsApi.list).mockRejectedValue(new Error('Network error'));

      await useProjectStore.getState().fetchProjects();

      expect(useProjectStore.getState().projects).toEqual([]);
      expect(useProjectStore.getState().isLoading).toBe(false);
      expect(useProjectStore.getState().error).toBe('프로젝트 목록을 불러오는 중 오류가 발생했습니다.');
    });

    it('should clear previous error on new fetch', async () => {
      // Set error state
      useProjectStore.setState({ error: 'Previous error' });

      vi.mocked(projectsApi.list).mockResolvedValue({ projects: [] });

      await useProjectStore.getState().fetchProjects();

      expect(useProjectStore.getState().error).toBeNull();
    });
  });

  describe('clearError', () => {
    it('should clear error', () => {
      useProjectStore.setState({ error: 'Some error' });

      useProjectStore.getState().clearError();

      expect(useProjectStore.getState().error).toBeNull();
    });
  });

  // Story 3.6 - Task 5: Project Creation Tests
  describe('createProject', () => {
    it('should create project successfully', async () => {
      const mockResult = {
        project: {
          originalPath: '/Users/test/new-project',
          projectSlug: 'new-hash',
          sessionCount: 0,
          lastModified: '2026-02-02T10:00:00Z',
          isBmadProject: true,
        },
        isExisting: false,
      };

      vi.mocked(projectsApi.create).mockResolvedValue(mockResult);
      vi.mocked(projectsApi.list).mockResolvedValue({ projects: [mockResult.project] });

      const result = await useProjectStore.getState().createProject('/Users/test/new-project', true);

      expect(result).toEqual(mockResult);
      expect(useProjectStore.getState().isCreating).toBe(false);
      expect(useProjectStore.getState().createError).toBeNull();
      // Should refresh projects
      expect(projectsApi.list).toHaveBeenCalled();
    });

    it('should set isCreating during creation', async () => {
      let resolvePromise: (
        value: import('@hammoc/shared').CreateProjectResponse
      ) => void;
      vi.mocked(projectsApi.create).mockImplementation(
        () =>
          new Promise((resolve) => {
            resolvePromise = resolve;
          })
      );

      const createPromise = useProjectStore.getState().createProject('/test', false);

      expect(useProjectStore.getState().isCreating).toBe(true);

      resolvePromise!({
        project: {
          originalPath: '/test',
          projectSlug: 'test',
          sessionCount: 0,
          lastModified: '2026-01-01',
          isBmadProject: false,
        },
        isExisting: false,
      });
      vi.mocked(projectsApi.list).mockResolvedValue({ projects: [] });
      await createPromise;

      expect(useProjectStore.getState().isCreating).toBe(false);
    });

    it('should handle ApiError', async () => {
      vi.mocked(projectsApi.create).mockRejectedValue(
        new ApiError(400, 'INVALID_PATH', '경로가 유효하지 않습니다.')
      );

      const result = await useProjectStore.getState().createProject('../invalid', false);

      expect(result).toBeNull();
      expect(useProjectStore.getState().createError).toBe('경로가 유효하지 않습니다.');
      expect(useProjectStore.getState().isCreating).toBe(false);
    });

    it('should handle unexpected errors', async () => {
      vi.mocked(projectsApi.create).mockRejectedValue(new Error('Network error'));

      const result = await useProjectStore.getState().createProject('/test', true);

      expect(result).toBeNull();
      expect(useProjectStore.getState().createError).toBe('프로젝트 생성 중 오류가 발생했습니다.');
    });

    // Story 43.4 - createProject overload (positional @deprecated vs opts form)
    it('positional (deprecated) form maps to a setupBmad-boolean request (S-1 regression pin)', async () => {
      const proj = { originalPath: '/p', projectSlug: 's', sessionCount: 0, lastModified: 'x', methodology: 'none' as const, isBmadProject: false };
      vi.mocked(projectsApi.create).mockResolvedValue({ project: proj, isExisting: false });
      vi.mocked(projectsApi.list).mockResolvedValue({ projects: [proj] });

      // Onboarding (FirstProjectStep) calls createProject(trimmed, false) — must
      // still route through the positional path with no methodology install.
      await useProjectStore.getState().createProject('/onboard', false);

      expect(projectsApi.create).toHaveBeenCalledWith(
        { path: '/onboard', setupBmad: false, bmadVersion: undefined },
        expect.anything(),
      );
    });

    it('opts form passes methodology + version through the wire (Story 43.4)', async () => {
      const proj = { originalPath: '/p', projectSlug: 's', sessionCount: 0, lastModified: 'x', methodology: 'bmad' as const, isBmadProject: true };
      vi.mocked(projectsApi.create).mockResolvedValue({ project: proj, isExisting: false });
      vi.mocked(projectsApi.list).mockResolvedValue({ projects: [proj] });

      await useProjectStore
        .getState()
        .createProject('/new', { methodology: 'bmad', methodologyVersion: '4.44.3' });

      expect(projectsApi.create).toHaveBeenCalledWith(
        { path: '/new', methodology: 'bmad', methodologyVersion: '4.44.3' },
        expect.anything(),
      );
    });
  });

  // Story 43.4 - installMethodology
  describe('installMethodology', () => {
    beforeEach(() => {
      useProjectStore.setState({
        projects: [
          {
            originalPath: '/Users/user/my-project',
            projectSlug: 'abc123',
            sessionCount: 2,
            lastModified: '2026-02-01T10:00:00Z',
            methodology: 'none',
            isBmadProject: false,
          },
        ],
      });
    });

    it('optimistically sets methodology + derived isBmadProject on success', async () => {
      vi.mocked(projectsApi.setupMethodology).mockResolvedValue({
        project: {
          originalPath: '/Users/user/my-project',
          projectSlug: 'abc123',
          sessionCount: 2,
          lastModified: '2026-02-01T10:00:00Z',
          methodology: 'bmad',
          isBmadProject: true,
        },
        methodology: 'bmad',
        installedVersion: '4.44.3',
      });

      const result = await useProjectStore.getState().installMethodology('abc123', 'bmad', '4.44.3');

      expect(result).toEqual({ success: true });
      expect(useProjectStore.getState().projects[0].methodology).toBe('bmad');
      expect(useProjectStore.getState().projects[0].isBmadProject).toBe(true);
    });

    it('sets isBmadProject false for a non-bmad methodology', async () => {
      vi.mocked(projectsApi.setupMethodology).mockResolvedValue({
        project: {
          originalPath: '/Users/user/my-project',
          projectSlug: 'abc123',
          sessionCount: 2,
          lastModified: 'x',
          methodology: 'grovespec',
          isBmadProject: false,
        },
        methodology: 'grovespec',
        installedVersion: '1.0.0',
      });

      await useProjectStore.getState().installMethodology('abc123', 'grovespec', '1.0.0');

      expect(useProjectStore.getState().projects[0].methodology).toBe('grovespec');
      expect(useProjectStore.getState().projects[0].isBmadProject).toBe(false);
    });

    it('returns { success: false, error } and does NOT set global error on failure', async () => {
      vi.mocked(projectsApi.setupMethodology).mockRejectedValue(
        new ApiError(409, 'ALREADY_INSTALLED', '이미 설치됨'),
      );

      const result = await useProjectStore.getState().installMethodology('abc123', 'bmad');

      expect(result).toEqual({ success: false, error: '이미 설치됨' });
      expect(useProjectStore.getState().error).toBeNull();
    });

    it('patches from the response DTO (server truth), not the requested methodology', async () => {
      // Server reports a DIFFERENT effective methodology than requested (e.g.
      // detection precedence resolved otherwise) — the card must follow the DTO.
      vi.mocked(projectsApi.setupMethodology).mockResolvedValue({
        project: {
          originalPath: '/Users/user/my-project',
          projectSlug: 'abc123',
          sessionCount: 2,
          lastModified: 'x',
          methodology: 'bmad',
          isBmadProject: true,
        },
        methodology: 'bmad',
        installedVersion: '4.44.3',
      });

      await useProjectStore.getState().installMethodology('abc123', 'grovespec', '1.0.0');

      expect(useProjectStore.getState().projects[0].methodology).toBe('bmad');
      expect(useProjectStore.getState().projects[0].isBmadProject).toBe(true);
    });

    // RU-04.1 #35 — the post-install readability verdict replaces the stale one.
    it('drops a stale unreadable-marker list when the install response no longer carries one', async () => {
      useProjectStore.setState({
        projects: [
          {
            originalPath: '/Users/user/my-project',
            projectSlug: 'abc123',
            sessionCount: 2,
            lastModified: 'x',
            methodology: 'none',
            isBmadProject: false,
            unreadableMethodologyMarkers: ['grovespec'],
          },
        ],
      });
      vi.mocked(projectsApi.setupMethodology).mockResolvedValue({
        project: {
          originalPath: '/Users/user/my-project',
          projectSlug: 'abc123',
          sessionCount: 2,
          lastModified: 'x',
          methodology: 'bmad',
          isBmadProject: true,
        },
        methodology: 'bmad',
        installedVersion: '4.44.3',
      });

      await useProjectStore.getState().installMethodology('abc123', 'bmad', '4.44.3');

      expect(useProjectStore.getState().projects[0].unreadableMethodologyMarkers).toBeUndefined();
    });

    it('invalidates the slash palette cache on success (install adds .claude/commands)', async () => {
      vi.mocked(projectsApi.setupMethodology).mockResolvedValue({
        project: {
          originalPath: '/Users/user/my-project',
          projectSlug: 'abc123',
          sessionCount: 2,
          lastModified: 'x',
          methodology: 'bmad',
          isBmadProject: true,
        },
        methodology: 'bmad',
        installedVersion: '4.44.3',
      });

      const dispatched: unknown[] = [];
      const handler = (e: Event) => dispatched.push((e as CustomEvent).detail);
      window.addEventListener(SLASH_COMMANDS_CHANGED_EVENT, handler);
      try {
        await useProjectStore.getState().installMethodology('abc123', 'bmad', '4.44.3');
        expect(mockedInvalidate).toHaveBeenCalledWith('abc123');
        expect(dispatched).toEqual([{ projectSlug: 'abc123' }]);
      } finally {
        window.removeEventListener(SLASH_COMMANDS_CHANGED_EVENT, handler);
      }
    });
  });

  // Story 43.5 - transitionMethodology
  describe('transitionMethodology', () => {
    beforeEach(() => {
      useProjectStore.setState({
        projects: [
          {
            originalPath: '/Users/user/my-project',
            projectSlug: 'abc123',
            sessionCount: 2,
            lastModified: '2026-02-01T10:00:00Z',
            methodology: 'bmad',
            isBmadProject: true,
          },
        ],
      });
    });

    it('optimistically patches methodology + invalidates the slash palette cache on success (AC3)', async () => {
      vi.mocked(projectsApi.transitionMethodology).mockResolvedValue({
        project: {
          originalPath: '/Users/user/my-project',
          projectSlug: 'abc123',
          sessionCount: 2,
          lastModified: '2026-02-01T10:00:00Z',
          methodology: 'none',
          isBmadProject: false,
        },
        fromMethodology: 'bmad',
        toMethodology: 'none',
        archivedPaths: ['.bmad-core'],
        restoredFromArchive: false,
        installedVersion: null,
      });

      const dispatched: unknown[] = [];
      const handler = (e: Event) => dispatched.push((e as CustomEvent).detail);
      window.addEventListener(SLASH_COMMANDS_CHANGED_EVENT, handler);
      try {
        const result = await useProjectStore
          .getState()
          .transitionMethodology('abc123', 'none', ['.bmad-core']);

        expect(result).toEqual({ success: true });
        // Optimistic patch: methodology + derived isBmadProject move together.
        expect(useProjectStore.getState().projects[0].methodology).toBe('none');
        expect(useProjectStore.getState().projects[0].isBmadProject).toBe(false);
        // Wire: request forwards target + archivePaths + version.
        expect(projectsApi.transitionMethodology).toHaveBeenCalledWith('abc123', {
          targetMethodology: 'none',
          version: undefined,
          archivePaths: ['.bmad-core'],
        });
        // AC3: slash palette cache invalidated + change event dispatched.
        expect(mockedInvalidate).toHaveBeenCalledWith('abc123');
        expect(dispatched).toEqual([{ projectSlug: 'abc123' }]);
      } finally {
        window.removeEventListener(SLASH_COMMANDS_CHANGED_EVENT, handler);
      }
    });

    it('sets isBmadProject true when switching to bmad and forwards the version', async () => {
      vi.mocked(projectsApi.transitionMethodology).mockResolvedValue({
        project: {
          originalPath: '/Users/user/my-project',
          projectSlug: 'abc123',
          sessionCount: 2,
          lastModified: 'x',
          methodology: 'bmad',
          isBmadProject: true,
        },
        fromMethodology: 'grovespec',
        toMethodology: 'bmad',
        archivedPaths: ['.grovespec'],
        restoredFromArchive: false,
        installedVersion: '4.44.3',
      });

      await useProjectStore
        .getState()
        .transitionMethodology('abc123', 'bmad', ['.grovespec'], '4.44.3');

      expect(projectsApi.transitionMethodology).toHaveBeenCalledWith('abc123', {
        targetMethodology: 'bmad',
        version: '4.44.3',
        archivePaths: ['.grovespec'],
      });
      expect(useProjectStore.getState().projects[0].methodology).toBe('bmad');
      expect(useProjectStore.getState().projects[0].isBmadProject).toBe(true);
    });

    // Story 48.3 — the transition is what RESOLVES a coexistence, so the store
    // must accept the response's absence of the field, not skip copying it.
    it('drops a stale multiple-marker list when the response no longer carries one', async () => {
      useProjectStore.setState({
        projects: [
          {
            originalPath: '/Users/user/my-project',
            projectSlug: 'abc123',
            sessionCount: 2,
            lastModified: '2026-02-01T10:00:00Z',
            methodology: 'bmad',
            isBmadProject: true,
            detectedMethodologies: ['bmad', 'grovespec'],
          },
        ],
      });
      vi.mocked(projectsApi.transitionMethodology).mockResolvedValue({
        project: {
          originalPath: '/Users/user/my-project',
          projectSlug: 'abc123',
          sessionCount: 2,
          lastModified: '2026-02-01T10:00:00Z',
          methodology: 'grovespec',
          isBmadProject: false,
          // Field absent: the server re-enumerated after the moves and found one.
        },
        fromMethodology: 'bmad',
        toMethodology: 'none',
        archivedPaths: ['.bmad-core'],
        restoredFromArchive: false,
        installedVersion: null,
      });

      await useProjectStore.getState().transitionMethodology('abc123', 'none', ['.bmad-core']);

      expect(useProjectStore.getState().projects[0].methodology).toBe('grovespec');
      expect(useProjectStore.getState().projects[0].detectedMethodologies).toBeUndefined();
    });

    // RU-04.1 #35 — bmad → none with a second marker the server could not read:
    // the store must keep that verdict, or the card offers an install and the
    // overview shows a plain none project until the next full list read.
    it('carries the unreadable-marker list the transition response reports', async () => {
      vi.mocked(projectsApi.transitionMethodology).mockResolvedValue({
        project: {
          originalPath: '/Users/user/my-project',
          projectSlug: 'abc123',
          sessionCount: 2,
          lastModified: 'x',
          methodology: 'none',
          isBmadProject: false,
          unreadableMethodologyMarkers: ['grovespec'],
        },
        fromMethodology: 'bmad',
        toMethodology: 'none',
        archivedPaths: ['.bmad-core'],
        restoredFromArchive: false,
        installedVersion: null,
      });

      await useProjectStore.getState().transitionMethodology('abc123', 'none', ['.bmad-core']);

      expect(useProjectStore.getState().projects[0].methodology).toBe('none');
      expect(useProjectStore.getState().projects[0].unreadableMethodologyMarkers).toEqual(['grovespec']);
    });

    it('returns { success: false, error } and does NOT invalidate the cache on failure', async () => {
      vi.mocked(projectsApi.transitionMethodology).mockRejectedValue(
        new ApiError(500, 'ARCHIVE_MOVE_FAILED', '격리 실패'),
      );

      const result = await useProjectStore
        .getState()
        .transitionMethodology('abc123', 'none', ['.bmad-core']);

      expect(result).toEqual({ success: false, error: '격리 실패' });
      expect(useProjectStore.getState().error).toBeNull();
      // No optimistic patch, no cache nudge on failure.
      expect(useProjectStore.getState().projects[0].methodology).toBe('bmad');
      expect(mockedInvalidate).not.toHaveBeenCalled();
    });

    it('silently re-syncs the project methodology from a fresh scan after a failure', async () => {
      // A transition can fail AFTER disk changed (archive ran, install failed —
      // the server preserves the archive instead of rolling back). The store
      // must pull disk truth for that one project without touching the global
      // error / loading state.
      vi.mocked(projectsApi.transitionMethodology).mockRejectedValue(
        new ApiError(500, 'METHODOLOGY_SETUP_FAILED', '설치 실패'),
      );
      vi.mocked(projectsApi.list).mockResolvedValue({
        projects: [
          {
            originalPath: '/Users/user/my-project',
            projectSlug: 'abc123',
            sessionCount: 2,
            lastModified: 'x',
            methodology: 'none',
            isBmadProject: false,
          },
        ],
      });

      const result = await useProjectStore
        .getState()
        .transitionMethodology('abc123', 'grovespec', ['.bmad-core']);
      // Let the fire-and-forget re-sync settle.
      await vi.waitFor(() => {
        expect(useProjectStore.getState().projects[0].methodology).toBe('none');
      });

      expect(result.success).toBe(false);
      expect(useProjectStore.getState().projects[0].isBmadProject).toBe(false);
      expect(useProjectStore.getState().error).toBeNull();
      expect(useProjectStore.getState().isLoading).toBe(false);
    });

    it('re-syncs the unreadable-marker list from the fresh scan after a failure (RU-04.1 #35)', async () => {
      vi.mocked(projectsApi.transitionMethodology).mockRejectedValue(
        new ApiError(500, 'METHODOLOGY_SETUP_FAILED', '설치 실패'),
      );
      vi.mocked(projectsApi.list).mockResolvedValue({
        projects: [
          {
            originalPath: '/Users/user/my-project',
            projectSlug: 'abc123',
            sessionCount: 2,
            lastModified: 'x',
            methodology: 'none',
            isBmadProject: false,
            unreadableMethodologyMarkers: ['grovespec'],
          },
        ],
      });

      await useProjectStore.getState().transitionMethodology('abc123', 'grovespec', ['.bmad-core']);

      await vi.waitFor(() => {
        expect(useProjectStore.getState().projects[0].unreadableMethodologyMarkers).toEqual(['grovespec']);
      });
    });

    it('patches from the response, not the requested target (user KEPT the outgoing marker)', async () => {
      // bmad → none requested, but the picker kept everything: the server
      // re-detects bmad post-transition and reports it in the DTO. Patching the
      // requested target here would flip the badge to none and back on refetch.
      vi.mocked(projectsApi.transitionMethodology).mockResolvedValue({
        project: {
          originalPath: '/Users/user/my-project',
          projectSlug: 'abc123',
          sessionCount: 2,
          lastModified: 'x',
          methodology: 'bmad',
          isBmadProject: true,
        },
        fromMethodology: 'bmad',
        toMethodology: 'none',
        archivedPaths: [],
        restoredFromArchive: false,
        installedVersion: null,
      });

      await useProjectStore.getState().transitionMethodology('abc123', 'none', []);

      expect(useProjectStore.getState().projects[0].methodology).toBe('bmad');
      expect(useProjectStore.getState().projects[0].isBmadProject).toBe(true);
    });
  });

  describe('fetchMethodologyBundles', () => {
    it('populates methodologyBundles on success', async () => {
      vi.mocked(projectsApi.methodologyBundles).mockResolvedValue({
        bundles: [{ methodology: 'bmad', versions: ['4.44.3'] }],
      });

      await useProjectStore.getState().fetchMethodologyBundles();

      expect(useProjectStore.getState().methodologyBundles).toEqual([
        { methodology: 'bmad', versions: ['4.44.3'] },
      ]);
      expect(useProjectStore.getState().isFetchingBundles).toBe(false);
    });

    it('keeps the previously loaded list on failure (SWR) while surfacing bundlesError', async () => {
      // The card "Install/Switch methodology" menus and the transition dialog's
      // target list key off methodologyBundles with no error surface of their
      // own — wiping the list on a transient refetch failure silently degraded
      // them project-list-wide. The error still reaches pickers via bundlesError.
      useProjectStore.setState({ methodologyBundles: [{ methodology: 'bmad', versions: ['x'] }] });
      vi.mocked(projectsApi.methodologyBundles).mockRejectedValue(new Error('boom'));

      await useProjectStore.getState().fetchMethodologyBundles();

      expect(useProjectStore.getState().methodologyBundles).toEqual([
        { methodology: 'bmad', versions: ['x'] },
      ]);
      expect(useProjectStore.getState().bundlesError).not.toBeNull();
      expect(useProjectStore.getState().isFetchingBundles).toBe(false);
    });

    it('surfaces a failure via bundlesError and clears it on the next fetch', async () => {
      // A silent empty list reads as "no methodologies exist" — the error state
      // is what lets the picker show a retry instead of quietly offering None.
      vi.mocked(projectsApi.methodologyBundles).mockRejectedValue(
        new ApiError(500, 'INTERNAL', '서버 오류'),
      );
      await useProjectStore.getState().fetchMethodologyBundles();
      expect(useProjectStore.getState().bundlesError).toBe('서버 오류');

      vi.mocked(projectsApi.methodologyBundles).mockResolvedValue({
        bundles: [{ methodology: 'bmad', versions: ['4.44.3'] }],
      });
      await useProjectStore.getState().fetchMethodologyBundles();
      expect(useProjectStore.getState().bundlesError).toBeNull();
      expect(useProjectStore.getState().methodologyBundles).toHaveLength(1);
    });
  });

  describe('subscribeSettingsSync (multi-device methodology sync)', () => {
    const baseProject = {
      originalPath: '/u/a',
      projectSlug: 'a',
      sessionCount: 0,
      lastModified: '2026-01-01T00:00:00Z',
      methodology: 'bmad' as const,
      isBmadProject: true,
    };

    it('patches methodology + derived isBmadProject from a settings-changed broadcast', () => {
      useProjectStore.setState({ projects: [{ ...baseProject }] });
      const unsubscribe = useProjectStore.getState().subscribeSettingsSync();
      const socket = getSocket() as MockSocket;

      socket.__trigger('project:settings-changed', {
        projectSlug: 'a',
        settings: { effectiveMethodology: 'none' },
      });

      expect(useProjectStore.getState().projects[0].methodology).toBe('none');
      expect(useProjectStore.getState().projects[0].isBmadProject).toBe(false);
      // The flip implies .claude/commands/** changed on disk — the slash
      // palette cache must be nudged like the local transition path does.
      expect(mockedInvalidate).toHaveBeenCalledWith('a');
      unsubscribe();
    });

    it('ignores unknown projects and broadcasts that change nothing the list shows', () => {
      useProjectStore.setState({ projects: [{ ...baseProject }] });
      const before = useProjectStore.getState().projects;
      const unsubscribe = useProjectStore.getState().subscribeSettingsSync();
      const socket = getSocket() as MockSocket;

      socket.__trigger('project:settings-changed', {
        projectSlug: 'unknown',
        settings: { effectiveMethodology: 'none' },
      });
      socket.__trigger('project:settings-changed', {
        projectSlug: 'a',
        settings: { effectiveMethodology: 'bmad' }, // already current
      });
      socket.__trigger('project:settings-changed', {
        projectSlug: 'a',
        settings: { modelOverride: 'x' }, // a field the list does not show
      });

      // No state churn: the array reference is untouched for all three.
      expect(useProjectStore.getState().projects).toBe(before);
      expect(mockedInvalidate).not.toHaveBeenCalled();
      unsubscribe();
    });

    it('applies hidden / pinned from another device and re-reads the coexistence warning (RU-09.2.1 v2 #7)', async () => {
      useProjectStore.setState({ projects: [{ ...baseProject }] });
      const unsubscribe = useProjectStore.getState().subscribeSettingsSync();
      const socket = getSocket() as MockSocket;

      socket.__trigger('project:settings-changed', {
        projectSlug: 'a',
        settings: { effectiveMethodology: 'bmad', hidden: true, pinned: true },
      });
      expect(useProjectStore.getState().projects[0]).toMatchObject({ hidden: true, pinned: true });
      // Flags only: the methodology side stays untouched.
      expect(mockedInvalidate).not.toHaveBeenCalled();

      socket.__trigger('project:settings-changed', {
        projectSlug: 'a',
        settings: { effectiveMethodology: 'bmad' },
      });
      expect(useProjectStore.getState().projects[0].hidden).toBeFalsy();
      expect(useProjectStore.getState().projects[0].pinned).toBeFalsy();

      vi.mocked(projectsApi.list).mockResolvedValueOnce({
        projects: [{ ...baseProject, methodology: 'grovespec', isBmadProject: false, detectedMethodologies: ['bmad', 'grovespec'] }],
      } as never);
      socket.__trigger('project:settings-changed', {
        projectSlug: 'a',
        settings: { effectiveMethodology: 'grovespec' },
      });
      await vi.waitFor(() =>
        expect(useProjectStore.getState().projects[0].detectedMethodologies).toEqual(['bmad', 'grovespec']),
      );
      unsubscribe();
    });

    describe('project created / deleted elsewhere (RU-09.1.1 v2 #29)', () => {
      const other = { ...baseProject, originalPath: '/u/b', projectSlug: 'b' };

      it('a deleted card leaves at once and the held list re-reads', async () => {
        useProjectStore.setState({ projects: [{ ...baseProject }, { ...other }], hasListed: true });
        const unsubscribe = useProjectStore.getState().subscribeSettingsSync();
        const socket = getSocket() as MockSocket;
        vi.mocked(projectsApi.list).mockClear();
        vi.mocked(projectsApi.list).mockReturnValueOnce(new Promise(() => {}) as never);

        socket.__trigger('project:list-change', { projectSlug: 'a', change: 'deleted' });

        expect(useProjectStore.getState().projects.map((p) => p.projectSlug)).toEqual(['b']);
        expect(projectsApi.list).toHaveBeenCalledTimes(1);
        unsubscribe();
        expect(socket.__listenerCount('project:list-change')).toBe(0);
      });

      it('RU-09.1.1 v2 #80: a delete re-reads the unfinished moves — the one it closed leaves the banner', async () => {
        const closed = { journalId: 'j80', fromPath: '/u/a', toPath: '/u/a2', fromSlug: 'a', toSlug: 'a2', status: 'undo-incomplete', interrupted: false, undoable: true, startedAt: '', finishedAt: null, backupBytes: 0 };
        useProjectStore.setState({ projects: [{ ...baseProject }, { ...other }], hasListed: true, unfinishedRelocations: [closed as never] });
        const unsubscribe = useProjectStore.getState().subscribeSettingsSync();
        const socket = getSocket() as MockSocket;
        vi.mocked(projectsApi.list).mockReturnValueOnce(new Promise(() => {}) as never);
        vi.mocked(projectsApi.relocations).mockResolvedValueOnce({ relocations: [] } as never);

        socket.__trigger('project:list-change', { projectSlug: 'a', change: 'deleted' });

        await vi.waitFor(() => expect(useProjectStore.getState().unfinishedRelocations).toEqual([]));
        expect(projectsApi.relocations).toHaveBeenCalledWith({ state: 'unfinished' });
        unsubscribe();
      });

      it('RU-09.1.1 v2 verify90 new-E: a created project re-reads the unfinished moves — which of their names are projects changed', async () => {
        const held = { journalId: 'j90', fromPath: '/u/a', toPath: '/u/a2', fromSlug: 'a', toSlug: 'a2', status: 'undo-incomplete', interrupted: false, undoable: true, startedAt: '', finishedAt: null, backupBytes: 0, listedSlugs: ['a'] };
        useProjectStore.setState({ projects: [{ ...baseProject }], hasListed: true, unfinishedRelocations: [held as never] });
        const unsubscribe = useProjectStore.getState().subscribeSettingsSync();
        const socket = getSocket() as MockSocket;
        vi.mocked(projectsApi.list).mockReturnValueOnce(new Promise(() => {}) as never);
        vi.mocked(projectsApi.relocations).mockResolvedValueOnce({ relocations: [{ ...held, listedSlugs: ['a', 'a2'] }] } as never);

        socket.__trigger('project:list-change', { projectSlug: 'a2', change: 'created' });

        await vi.waitFor(() => expect(useProjectStore.getState().unfinishedRelocations[0]?.listedSlugs).toEqual(['a', 'a2']));
        unsubscribe();
      });

      it('a created project reaches the held list', async () => {
        useProjectStore.setState({ projects: [{ ...baseProject }], hasListed: true });
        const unsubscribe = useProjectStore.getState().subscribeSettingsSync();
        const socket = getSocket() as MockSocket;
        vi.mocked(projectsApi.list).mockResolvedValueOnce({ projects: [{ ...other }, { ...baseProject }] } as never);

        socket.__trigger('project:list-change', { projectSlug: 'b', change: 'created' });

        await vi.waitFor(() => expect(useProjectStore.getState().projects.map((p) => p.projectSlug)).toEqual(['b', 'a']));
        unsubscribe();
      });

      it('a tab whose list read came back empty still gets the new project (verify11)', async () => {
        // The empty-list screen holds a list too — it must not be mistaken for "no list yet".
        vi.mocked(projectsApi.list).mockResolvedValueOnce({ projects: [] } as never);
        await useProjectStore.getState().fetchProjects();
        expect(useProjectStore.getState().projects).toEqual([]);
        const unsubscribe = useProjectStore.getState().subscribeSettingsSync();
        const socket = getSocket() as MockSocket;
        vi.mocked(projectsApi.list).mockClear();
        vi.mocked(projectsApi.list).mockResolvedValueOnce({ projects: [{ ...other }] } as never);

        socket.__trigger('project:list-change', { projectSlug: 'b', change: 'created' });

        await vi.waitFor(() => expect(useProjectStore.getState().projects.map((p) => p.projectSlug)).toEqual(['b']));
        expect(projectsApi.list).toHaveBeenCalledTimes(1);
        unsubscribe();
      });

      it('a tab that never read a list reads nothing', () => {
        useProjectStore.setState({ projects: [], hasListed: false });
        const unsubscribe = useProjectStore.getState().subscribeSettingsSync();
        const socket = getSocket() as MockSocket;
        vi.mocked(projectsApi.list).mockClear();

        socket.__trigger('project:list-change', { projectSlug: 'b', change: 'created' });
        socket.__trigger('project:list-change', { projectSlug: 'b', change: 'deleted' });

        expect(projectsApi.list).not.toHaveBeenCalled();
        unsubscribe();
      });

      it('RU-03.2.1 v2 verify51 #49: a tab whose first read failed re-reads on a list change', async () => {
        // The socket stayed up, so no reconnect re-reads it — the change is its way back.
        useProjectStore.setState({ projects: [], hasListed: false, error: 'boom' });
        const unsubscribe = useProjectStore.getState().subscribeSettingsSync();
        const socket = getSocket() as MockSocket;
        vi.mocked(projectsApi.list).mockClear();
        vi.mocked(projectsApi.list).mockResolvedValueOnce({ projects: [{ ...other }] } as never);

        socket.__trigger('project:list-change', { projectSlug: 'b', change: 'created' });

        await vi.waitFor(() => expect(useProjectStore.getState().projects.map((p) => p.projectSlug)).toEqual(['b']));
        expect(useProjectStore.getState().error).toBeNull();
        unsubscribe();
      });
    });

    it('unsubscribe removes the listener', () => {
      useProjectStore.setState({ projects: [{ ...baseProject }] });
      const unsubscribe = useProjectStore.getState().subscribeSettingsSync();
      const socket = getSocket() as MockSocket;
      const countWhileSubscribed = socket.__listenerCount('project:settings-changed');
      unsubscribe();
      expect(socket.__listenerCount('project:settings-changed')).toBe(countWhileSubscribed - 1);

      socket.__trigger('project:settings-changed', {
        projectSlug: 'a',
        settings: { effectiveMethodology: 'none' },
      });
      expect(useProjectStore.getState().projects[0].methodology).toBe('bmad');
    });
  });

  describe('deleteProject', () => {
    it('a refused delete keeps the list on screen and says why in a toast (RU-09.2.1 v2 #10)', async () => {
      const project = { originalPath: '/u/a', projectSlug: 'a', sessionCount: 0, lastModified: '', methodology: 'none' as const, isBmadProject: false };
      useProjectStore.setState({ projects: [project] });
      vi.mocked(projectsApi.delete).mockRejectedValueOnce(new ApiError(409, 'RUNNER_LIVE', 'a script run is live'));
      const toastError = vi.spyOn(toast, 'error');

      expect(await useProjectStore.getState().deleteProject('a')).toBe(false);

      expect(useProjectStore.getState().error).toBeNull();
      expect(useProjectStore.getState().projects).toEqual([project]);
      expect(toastError).toHaveBeenCalledWith('a script run is live');
      toastError.mockRestore();
    });

    it('a file delete that left the folder says so after removing the card (RU-09.1.1 v2 #28)', async () => {
      const project = { originalPath: '/u/a', projectSlug: 'a', sessionCount: 0, lastModified: '', methodology: 'none' as const, isBmadProject: false };
      useProjectStore.setState({ projects: [project] });
      vi.mocked(projectsApi.delete).mockResolvedValueOnce({
        success: true,
        projectFilesLeft: { path: '/u/a', error: 'EBUSY: resource busy or locked' },
      });
      const toastWarning = vi.spyOn(toast, 'warning');

      expect(await useProjectStore.getState().deleteProject('a', true)).toBe(true);

      expect(useProjectStore.getState().projects).toEqual([]);
      expect(toastWarning).toHaveBeenCalledTimes(1);
      expect(toastWarning.mock.calls[0][0]).toContain('/u/a');
      expect(toastWarning.mock.calls[0][1]).toEqual({ description: 'EBUSY: resource busy or locked' });
      toastWarning.mockRestore();
    });

    it('a file delete whose folder could not be resolved says nothing was deleted (RU-09.1.1 v2 #28)', async () => {
      useProjectStore.setState({ projects: [] });
      vi.mocked(projectsApi.delete).mockResolvedValueOnce({
        success: true,
        projectFilesLeft: { error: 'the project folder could not be resolved' },
      });
      const toastWarning = vi.spyOn(toast, 'warning');

      await useProjectStore.getState().deleteProject('a', true);

      expect(toastWarning).toHaveBeenCalledTimes(1);
      expect(toastWarning.mock.calls[0][0]).not.toContain('{{path}}');
      toastWarning.mockRestore();
    });

    it('a full success shows no notice', async () => {
      useProjectStore.setState({ projects: [] });
      vi.mocked(projectsApi.delete).mockResolvedValueOnce({ success: true });
      const toastWarning = vi.spyOn(toast, 'warning');
      await useProjectStore.getState().deleteProject('a', true);
      expect(toastWarning).not.toHaveBeenCalled();
      toastWarning.mockRestore();
    });
  });

  describe('validatePath', () => {
    it('should validate path successfully', async () => {
      const mockResult = {
        valid: true,
        exists: true,
        isProject: false,
      };

      vi.mocked(projectsApi.validatePath).mockResolvedValue(mockResult);

      const result = await useProjectStore.getState().validatePath('/Users/test/project');

      expect(result).toEqual(mockResult);
      expect(useProjectStore.getState().pathValidation).toEqual(mockResult);
      expect(useProjectStore.getState().isValidating).toBe(false);
    });

    it('should set isValidating during validation', async () => {
      let resolvePromise: (
        value: import('@hammoc/shared').ValidatePathResponse
      ) => void;
      vi.mocked(projectsApi.validatePath).mockImplementation(
        () =>
          new Promise((resolve) => {
            resolvePromise = resolve;
          })
      );

      const validatePromise = useProjectStore.getState().validatePath('/test');

      expect(useProjectStore.getState().isValidating).toBe(true);

      resolvePromise!({ valid: true, exists: true, isProject: false });
      await validatePromise;

      expect(useProjectStore.getState().isValidating).toBe(false);
    });

    it('should return error for existing project', async () => {
      const mockResult = {
        valid: true,
        exists: true,
        isProject: true,
        projectSlug: 'existing-hash',
      };

      vi.mocked(projectsApi.validatePath).mockResolvedValue(mockResult);

      const result = await useProjectStore.getState().validatePath('/existing');

      expect(result.isProject).toBe(true);
      expect(result.projectSlug).toBe('existing-hash');
    });

    it('never lets a late answer for an earlier path replace the current one (RU-04.2.2 v2 #1)', async () => {
      type R = import('@hammoc/shared').ValidatePathResponse;
      const pending: Record<string, (r: R) => void> = {};
      vi.mocked(projectsApi.validatePath).mockImplementation(
        (p: string) => new Promise<R>((resolve) => { pending[p] = resolve; }),
      );
      const store = useProjectStore.getState();
      const slowA = store.validatePath('/slow-a');

      // The path was edited: the dialog clears, then validates B.
      store.clearPathValidation();
      const fastB = store.validatePath('/clean-b');
      const bResult: R = { valid: true, exists: true, isProject: false };
      pending['/clean-b'](bResult);
      await fastB;

      pending['/slow-a']({ valid: true, exists: true, isProject: false, detectedMethodology: 'grovespec' });
      await slowA;

      expect(useProjectStore.getState().pathValidation).toEqual(bResult);
    });

    it('drops an in-flight answer once its path was cleared away (RU-04.2.2 v2 #1)', async () => {
      type R = import('@hammoc/shared').ValidatePathResponse;
      let resolveA!: (r: R) => void;
      vi.mocked(projectsApi.validatePath).mockImplementation(
        () => new Promise<R>((resolve) => { resolveA = resolve; }),
      );
      const slowA = useProjectStore.getState().validatePath('/slow-a');
      useProjectStore.getState().clearPathValidation();

      resolveA({ valid: true, exists: true, isProject: false, detectedMethodology: 'grovespec' });
      await slowA;

      expect(useProjectStore.getState().pathValidation).toBeNull();
      expect(useProjectStore.getState().isValidating).toBe(false);
    });

    it('should handle validation errors', async () => {
      vi.mocked(projectsApi.validatePath).mockRejectedValue(new Error('Network error'));

      const result = await useProjectStore.getState().validatePath('/test');

      expect(result.valid).toBe(false);
      expect(result.error).toBe('경로 검증 중 오류가 발생했습니다.');
    });
  });

  // Story 9.3 - setupBmad tests
  describe('setupBmad', () => {
    beforeEach(() => {
      useProjectStore.setState({
        projects: [
          {
            originalPath: '/Users/user/my-project',
            projectSlug: 'abc123',
            sessionCount: 2,
            lastModified: '2026-02-01T10:00:00Z',
            isBmadProject: false,
          },
        ],
      });
    });

    it('should return { success: true } and update isBmadProject on success', async () => {
      vi.mocked(projectsApi.setupBmad).mockResolvedValue({
        project: {
          originalPath: '/Users/user/my-project',
          projectSlug: 'abc123',
          sessionCount: 2,
          lastModified: '2026-02-01T10:00:00Z',
          isBmadProject: true,
        },
      });

      const result = await useProjectStore.getState().setupBmad('abc123', '4.44.3');

      expect(result).toEqual({ success: true });
      expect(useProjectStore.getState().projects[0].isBmadProject).toBe(true);
    });

    it('should return { success: false, error } on failure', async () => {
      vi.mocked(projectsApi.setupBmad).mockRejectedValue(
        new ApiError(500, 'SETUP_FAILED', 'BMad 설정 실패')
      );

      const result = await useProjectStore.getState().setupBmad('abc123');

      expect(result).toEqual({ success: false, error: 'BMad 설정 실패' });
    });

    it('should NOT set global error state on failure', async () => {
      vi.mocked(projectsApi.setupBmad).mockRejectedValue(
        new ApiError(500, 'SETUP_FAILED', 'BMad 설정 실패')
      );

      await useProjectStore.getState().setupBmad('abc123');

      expect(useProjectStore.getState().error).toBeNull();
    });
  });

  describe('clearCreateError', () => {
    it('should clear create error', () => {
      useProjectStore.setState({ createError: 'Some error' });

      useProjectStore.getState().clearCreateError();

      expect(useProjectStore.getState().createError).toBeNull();
    });
  });

  describe('clearPathValidation', () => {
    it('should clear path validation', () => {
      useProjectStore.setState({ pathValidation: { valid: true, exists: true, isProject: false } });

      useProjectStore.getState().clearPathValidation();

      expect(useProjectStore.getState().pathValidation).toBeNull();
    });
  });

  describe('abortCreation', () => {
    it('should do nothing when no creation in progress', () => {
      // When no AbortController is set (no creation in progress)
      useProjectStore.setState({ isCreating: false, createError: null });

      useProjectStore.getState().abortCreation();

      // State should remain unchanged
      expect(useProjectStore.getState().isCreating).toBe(false);
      expect(useProjectStore.getState().createError).toBeNull();
    });

    it('should abort ongoing creation request', async () => {
      // Start a creation that never resolves
      let rejectPromise: (reason?: unknown) => void;
      vi.mocked(projectsApi.create).mockImplementation(
        () =>
          new Promise((_, reject) => {
            rejectPromise = reject;
          })
      );

      // Start creation
      const createPromise = useProjectStore.getState().createProject('/test', false);

      // Verify isCreating is true
      expect(useProjectStore.getState().isCreating).toBe(true);

      // Abort the creation
      useProjectStore.getState().abortCreation();

      // Simulate abort error from the API
      rejectPromise!(new DOMException('Aborted', 'AbortError'));

      await createPromise;

      // After abort, isCreating should be false and error message should be set
      expect(useProjectStore.getState().isCreating).toBe(false);
    });

    it('returns no result when cancelled during the post-create list refresh (RU-04.2.2 v2 #11)', async () => {
      vi.mocked(projectsApi.create).mockResolvedValue({
        project: { projectSlug: 'new-slug', originalPath: '/test' },
        isExisting: false,
      } as never);
      let finishRefresh!: () => void;
      vi.mocked(projectsApi.list).mockImplementation(
        () => new Promise((resolve) => { finishRefresh = () => resolve({ projects: [] } as never); }),
      );

      const createPromise = useProjectStore.getState().createProject('/test', { methodology: 'none' });
      await vi.waitFor(() => expect(projectsApi.list).toHaveBeenCalled());

      useProjectStore.getState().abortCreation();
      finishRefresh();

      expect(await createPromise).toBeNull();
      expect(useProjectStore.getState().isCreating).toBe(false);
    });
  });
});
