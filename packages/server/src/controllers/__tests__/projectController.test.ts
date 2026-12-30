/**
 * Project Controller Tests
 * [Source: Story 3.1 - Task 3]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Request, Response } from 'express';
import type { ProjectInfo, ProjectSettingsApiResponse } from '@hammoc/shared';

// Create hoisted mock for projectService
const { mockScanProjects, mockUpdateProjectSettings, mockDeleteProject, mockLiveRunCount, mockDeleteProjectRecords } = vi.hoisted(() => ({
  mockScanProjects: vi.fn(),
  mockUpdateProjectSettings: vi.fn(),
  mockDeleteProject: vi.fn(),
  mockLiveRunCount: vi.fn(),
  mockDeleteProjectRecords: vi.fn(),
}));

// Mock projectService
vi.mock('../../services/projectService', () => ({
  projectService: {
    scanProjects: mockScanProjects,
    // RU-09.1.1 v2 #90: the list as the screens get it — here the scan as it is.
    withLegacyNames: (projects: unknown[]) => projects,
    updateProjectSettings: mockUpdateProjectSettings,
    deleteProject: mockDeleteProject,
  },
}));

vi.mock('../../services/scriptRunnerHubService', () => ({
  scriptRunnerHub: {
    liveRunCount: mockLiveRunCount,
    deleteProjectRecords: mockDeleteProjectRecords,
  },
}));

const { mockRefreshToolVisibility } = vi.hoisted(() => ({ mockRefreshToolVisibility: vi.fn() }));
vi.mock('../../services/hammocMcpService', () => ({
  hammocMcpService: { refreshToolVisibility: mockRefreshToolVisibility },
}));

const { mockUpgrade } = vi.hoisted(() => ({ mockUpgrade: vi.fn() }));
vi.mock('../../services/grovespecUpgradeService', () => ({
  grovespecUpgradeService: { upgrade: mockUpgrade },
}));

const { mockWeavedocUpgrade } = vi.hoisted(() => ({ mockWeavedocUpgrade: vi.fn() }));
vi.mock('../../services/weavedocUpgradeService', () => ({
  weavedocUpgradeService: { upgrade: mockWeavedocUpgrade },
}));

import { projectController } from '../projectController';

describe('projectController', () => {
  let mockReq: Partial<Request>;
  let mockRes: Partial<Response>;

  beforeEach(() => {
    mockReq = {
      t: vi.fn((key: string) => key),
      language: 'en',
    };
    mockRes = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('list', () => {
    it('should return 200 with projects array on success', async () => {
      const mockProjects: ProjectInfo[] = [
        {
          originalPath: '/Users/test/project1',
          projectSlug: 'project-hash-1',
          sessionCount: 5,
          lastModified: '2026-01-30T10:00:00Z',
          isBmadProject: true,
        },
        {
          originalPath: '/Users/test/project2',
          projectSlug: 'project-hash-2',
          sessionCount: 2,
          lastModified: '2026-01-29T08:00:00Z',
          isBmadProject: false,
        },
      ];
      mockScanProjects.mockResolvedValue(mockProjects);

      await projectController.list(mockReq as Request, mockRes as Response);

      expect(mockRes.json).toHaveBeenCalledWith({ projects: mockProjects });
      expect(mockRes.status).not.toHaveBeenCalled();
    });

    it('should return 200 with empty array when no projects', async () => {
      mockScanProjects.mockResolvedValue([]);

      await projectController.list(mockReq as Request, mockRes as Response);

      expect(mockRes.json).toHaveBeenCalledWith({ projects: [] });
    });

    it('should return 500 with PERMISSION_DENIED error', async () => {
      const error = new Error('Permission denied') as NodeJS.ErrnoException;
      error.code = 'PERMISSION_DENIED';
      mockScanProjects.mockRejectedValue(error);

      await projectController.list(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: 'PERMISSION_DENIED',
          message: 'project.error.permissionDenied',
        },
      });
    });

    it('should return 500 with INVALID_SESSION_INDEX error', async () => {
      const error = new Error('Invalid index') as NodeJS.ErrnoException;
      error.code = 'INVALID_SESSION_INDEX';
      mockScanProjects.mockRejectedValue(error);

      await projectController.list(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: 'INVALID_SESSION_INDEX',
          message: 'project.error.invalidSessionIndex',
        },
      });
    });

    it('should return 500 with generic error for unknown errors', async () => {
      const error = new Error('Unknown error');
      mockScanProjects.mockRejectedValue(error);

      await projectController.list(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: 'PROJECT_SCAN_ERROR',
          message: 'project.error.scanError',
        },
      });
    });
  });

  describe('updateSettings', () => {
    const mockUpdatedResponse: ProjectSettingsApiResponse = {
      hidden: false,
      effectiveModel: 'sonnet',
      effectivePermissionMode: 'default',
      _overrides: [],
    };

    it('TC-S6: returns 400 for invalid permissionModeOverride', async () => {
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { permissionModeOverride: 'invalidMode' },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: 'INVALID_PERMISSION_MODE',
          message: 'project.validation.invalidPermissionMode',
        },
      });
      expect(mockUpdateProjectSettings).not.toHaveBeenCalled();
    });

    it.each([
      [{ permissionMode: 'plan' }, 'project.validation.unknownSettingsKey', { key: 'permissionMode' }],
      [['x'], 'project.validation.invalidSettingsBody', undefined],
      [{ hidden: 'false' }, 'project.validation.invalidProjectFlag', { key: 'hidden' }],
    ])('RU-09.1.1 v2 #32: %j → 400 INVALID_REQUEST, nothing saved', async (body, i18nKey, params) => {
      const t = vi.fn((key: string) => key);
      mockReq = {
        t,
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body,
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({ error: { code: 'INVALID_REQUEST', message: i18nKey } });
      expect(t).toHaveBeenCalledWith(i18nKey, params);
      expect(mockUpdateProjectSettings).not.toHaveBeenCalled();
    });

    it("accepts 'auto' as a permissionModeOverride (2026-10-02 — the built-in default must be selectable per project)", async () => {
      mockUpdateProjectSettings.mockResolvedValue(mockUpdatedResponse);
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { permissionModeOverride: 'auto' },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockRes.status).not.toHaveBeenCalledWith(400);
      expect(mockUpdateProjectSettings).toHaveBeenCalled();
    });

    it("accepts Hami's Bypass pair (BS-47 — the settings dialog saves it for both engines)", async () => {
      mockUpdateProjectSettings.mockResolvedValue(mockUpdatedResponse);
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { permissionModeOverride: 'bypassPermissions', codexApprovalPolicyOverride: 'never', codexSandboxPolicyOverride: 'danger-full-access' },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockRes.status).not.toHaveBeenCalledWith(400);
      expect(mockUpdateProjectSettings).toHaveBeenCalled();
    });

    it('TC-S7: permissionModeOverride null clears override successfully', async () => {
      mockUpdateProjectSettings.mockResolvedValue(mockUpdatedResponse);
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { permissionModeOverride: null },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockUpdateProjectSettings).toHaveBeenCalledWith('test-project', { permissionModeOverride: null });
      expect(mockRes.json).toHaveBeenCalledWith(mockUpdatedResponse);
      expect(mockRes.status).not.toHaveBeenCalled();
    });

    it('returns 400 when projectSlug is missing', async () => {
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        params: {},
        body: { hidden: true },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: 'INVALID_REQUEST',
          message: 'project.validation.slugRequired',
        },
      });
    });

    it('accepts valid permissionModeOverride values', async () => {
      mockUpdateProjectSettings.mockResolvedValue({
        ...mockUpdatedResponse,
        permissionModeOverride: 'plan',
        effectivePermissionMode: 'plan',
        _overrides: ['permissionModeOverride'],
      });
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { permissionModeOverride: 'plan' },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockUpdateProjectSettings).toHaveBeenCalledWith('test-project', { permissionModeOverride: 'plan' });
      expect(mockRes.status).not.toHaveBeenCalled();
    });

    it('returns 400 for a malformed boardCardOrder without reaching the service', async () => {
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { boardCardOrder: { Open: ['ok', 42] } },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: expect.objectContaining({ code: 'INVALID_BOARD_CARD_ORDER' }),
      });
      expect(mockUpdateProjectSettings).not.toHaveBeenCalled();
    });

    it('accepts a valid boardCardOrder map and null (clear)', async () => {
      mockUpdateProjectSettings.mockResolvedValue(mockUpdatedResponse);
      const valid = { Open: ['ISSUE-1', 'story-2.1'], Doing: [] };
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { boardCardOrder: valid },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);
      expect(mockUpdateProjectSettings).toHaveBeenCalledWith('test-project', { boardCardOrder: valid });
      expect(mockRes.status).not.toHaveBeenCalled();

      mockUpdateProjectSettings.mockClear();
      mockReq.body = { boardCardOrder: null };
      await projectController.updateSettings(mockReq as Request, mockRes as Response);
      expect(mockUpdateProjectSettings).toHaveBeenCalledWith('test-project', { boardCardOrder: null });
    });

    // BS-46: Claude effort override + engine fallback switch
    it.each([
      [{ effortOverride: 'turbo' }, 'INVALID_EFFORT', 'project.validation.invalidEffort'],
      [{ engineFallback: 'yes' }, 'INVALID_ENGINE_FALLBACK', 'project.validation.invalidEngineFallback'],
    ])('returns 400 for %j without reaching the service', async (body, code, message) => {
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body,
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({ error: { code, message } });
      expect(mockUpdateProjectSettings).not.toHaveBeenCalled();
    });

    it.each([
      [{ effortOverride: 'max' }],
      [{ effortOverride: null }],
      [{ engineFallback: true }],
      [{ engineFallback: false }],
      [{ engineFallback: null }],
    ])('accepts %j', async (body) => {
      mockUpdateProjectSettings.mockResolvedValue(mockUpdatedResponse);
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body,
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockUpdateProjectSettings).toHaveBeenCalledWith('test-project', body);
      expect(mockRes.status).not.toHaveBeenCalled();
    });

    // Story 44.2: providerOverride PATCH validation (ENGINE_PROVIDERS const-array source)
    it('returns 400 for an invalid providerOverride without reaching the service', async () => {
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { providerOverride: 'gemini' },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: 'INVALID_PROVIDER',
          message: 'project.validation.invalidProvider',
        },
      });
      expect(mockUpdateProjectSettings).not.toHaveBeenCalled();
    });

    it.each([
      ['claude', 'the claude provider'],
      ['codex', 'the codex provider'],
      [null, 'null = clear override (back to global default)'],
    ])('accepts providerOverride %j (%s)', async (value) => {
      mockUpdateProjectSettings.mockResolvedValue(mockUpdatedResponse);
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { providerOverride: value },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockUpdateProjectSettings).toHaveBeenCalledWith('test-project', { providerOverride: value });
      expect(mockRes.status).not.toHaveBeenCalled();
    });

    // ── Story 44.3: codex 4-axis PATCH validation ──
    it.each([
      ['codexApprovalPolicyOverride', 'sometimes', 'INVALID_CODEX_APPROVAL_POLICY', 'project.validation.invalidCodexApprovalPolicy'],
      ['codexSandboxPolicyOverride', 'no-sandbox', 'INVALID_CODEX_SANDBOX_POLICY', 'project.validation.invalidCodexSandboxPolicy'],
    ])('returns 400 for an out-of-vocabulary %s', async (field, value, code, messageKey) => {
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { [field]: value },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: { code, message: messageKey },
      });
      expect(mockUpdateProjectSettings).not.toHaveBeenCalled();
    });

    it.each([
      ['codexApprovalPolicyOverride', 'never'],
      ['codexApprovalPolicyOverride', null],
      ['codexSandboxPolicyOverride', 'read-only'],
      ['codexSandboxPolicyOverride', null],
    ])('accepts %s = %j', async (field, value) => {
      mockUpdateProjectSettings.mockResolvedValue(mockUpdatedResponse);
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { [field]: value },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockUpdateProjectSettings).toHaveBeenCalledWith('test-project', { [field]: value });
      expect(mockRes.status).not.toHaveBeenCalled();
    });

    // '' is REJECTED on the codex model/effort axes — absence is the only "unset"
    // (deliberately different from Claude's modelOverride, where '' = CLI default).
    it.each([
      ['codexModelOverride', ''],
      ['codexEffortOverride', ''],
      ['codexModelOverride', 42],
      ['codexEffortOverride', false],
    ])('returns 400 for %s = %j (empty/non-string)', async (field, value) => {
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { [field]: value },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: 'INVALID_CODEX_MODEL_OR_EFFORT',
          message: 'project.validation.invalidCodexModelOrEffort',
        },
      });
      expect(mockUpdateProjectSettings).not.toHaveBeenCalled();
    });

    it.each([0, 17, 2.5, '5'])('returns 400 for codexMaxAgentThreadsOverride = %j', async (value) => {
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { codexMaxAgentThreadsOverride: value },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: 'INVALID_CODEX_MAX_AGENT_THREADS',
          message: 'project.validation.invalidCodexMaxAgentThreads',
        },
      });
      expect(mockUpdateProjectSettings).not.toHaveBeenCalled();
    });

    // BS-31: the service-tier override shares the open-axis rule, own error code
    it.each([
      ['codexServiceTierOverride', ''],
      ['codexServiceTierOverride', 7],
    ])('returns 400 for %s = %j (empty/non-string, BS-31)', async (field, value) => {
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { [field]: value },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: 'INVALID_CODEX_SERVICE_TIER',
          message: 'project.validation.invalidCodexServiceTier',
        },
      });
      expect(mockUpdateProjectSettings).not.toHaveBeenCalled();
    });

    it.each([
      ['codexModelOverride', 'gpt-5.6-codex'],
      ['codexModelOverride', null],
      ['codexEffortOverride', 'xhigh'],
      ['codexEffortOverride', null],
      ['codexServiceTierOverride', 'priority'],
      ['codexServiceTierOverride', null],
    ])('accepts %s = %j (non-empty string or null-clear)', async (field, value) => {
      mockUpdateProjectSettings.mockResolvedValue(mockUpdatedResponse);
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { [field]: value },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockUpdateProjectSettings).toHaveBeenCalledWith('test-project', { [field]: value });
      expect(mockRes.status).not.toHaveBeenCalled();
    });

    // Claude modelOverride's '' semantics are UNTOUCHED by 44.3 (regression pin)
    it("still accepts Claude modelOverride = '' (CLI default — pre-existing semantics)", async () => {
      mockUpdateProjectSettings.mockResolvedValue(mockUpdatedResponse);
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { modelOverride: '' },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockUpdateProjectSettings).toHaveBeenCalledWith('test-project', { modelOverride: '' });
      expect(mockRes.status).not.toHaveBeenCalled();
    });

    it('returns 400 for an unregistered methodologyOverride without reaching the service (43.1 QA deferral)', async () => {
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { methodologyOverride: 'bogus' },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: 'INVALID_REQUEST',
          message: 'project.validation.invalidMethodology',
        },
      });
      expect(mockUpdateProjectSettings).not.toHaveBeenCalled();
    });

    it.each([
      ['bmad', 'a registered methodology'],
      ['none', 'the forced-none manual assignment'],
      [null, 'null = clear override (back to disk detection)'],
    ])('accepts methodologyOverride %j (%s)', async (value) => {
      mockUpdateProjectSettings.mockResolvedValue(mockUpdatedResponse);
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { methodologyOverride: value },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockUpdateProjectSettings).toHaveBeenCalledWith('test-project', { methodologyOverride: value });
      expect(mockRes.status).not.toHaveBeenCalled();
    });

    it.each([
      ['grovespecLoopMax', 0, 'below the range'],
      ['grovespecLoopMax', 1001, 'above the range'],
      ['bmadLoopMax', 2.5, 'not an integer'],
      ['bmadLoopMax', '50', 'a string, not a number'],
    ])('returns 400 for %s %j (%s) without reaching the service', async (key, value) => {
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { [key]: value },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: 'INVALID_LOOP_MAX',
          message: 'project.validation.invalidLoopMax',
        },
      });
      expect(mockUpdateProjectSettings).not.toHaveBeenCalled();
    });

    it.each([
      ['grovespecLoopMax', 1, 'the lower bound'],
      ['bmadLoopMax', 1000, 'the upper bound'],
      ['bmadLoopMax', null, 'null = back to the default cap'],
    ])('accepts %s %j (%s)', async (key, value) => {
      mockUpdateProjectSettings.mockResolvedValue(mockUpdatedResponse);
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { [key]: value },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockUpdateProjectSettings).toHaveBeenCalledWith('test-project', { [key]: value });
      expect(mockRes.status).not.toHaveBeenCalled();
    });

    // Story BS-29: onboarding-banner dismiss flag — boolean or null (clear) only.
    it.each([['yes'], [1], [{}]])('rejects harnessOnboardingDismissed %j with 400', async (value) => {
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { harnessOnboardingDismissed: value },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: { code: 'INVALID_REQUEST', message: 'project.validation.invalidOnboardingDismissed' },
      });
      expect(mockUpdateProjectSettings).not.toHaveBeenCalled();
    });

    it.each([[true], [false], [null]])('accepts harnessOnboardingDismissed %j', async (value) => {
      mockUpdateProjectSettings.mockResolvedValue(mockUpdatedResponse);
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { harnessOnboardingDismissed: value },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockUpdateProjectSettings).toHaveBeenCalledWith('test-project', { harnessOnboardingDismissed: value });
      expect(mockRes.status).not.toHaveBeenCalled();
    });

    // Story BS-40: Codex hook notice — the pending-set signature it was hidden at; short string or null.
    it.each([[true], [1], [{}], ['x'.repeat(129)]])('rejects codexHookNoticeDismissed %j with 400', async (value) => {
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { codexHookNoticeDismissed: value },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: { code: 'INVALID_REQUEST', message: 'project.validation.invalidCodexHookNoticeDismissed' },
      });
      expect(mockUpdateProjectSettings).not.toHaveBeenCalled();
    });

    it.each([['a'.repeat(64)], [null]])('accepts codexHookNoticeDismissed %j', async (value) => {
      mockUpdateProjectSettings.mockResolvedValue(mockUpdatedResponse);
      mockReq = {
        t: vi.fn((key: string) => key),
        language: 'en',
        header: vi.fn(() => undefined) as unknown as Request['header'],
        params: { projectSlug: 'test-project' },
        body: { codexHookNoticeDismissed: value },
      };

      await projectController.updateSettings(mockReq as Request, mockRes as Response);

      expect(mockUpdateProjectSettings).toHaveBeenCalledWith('test-project', { codexHookNoticeDismissed: value });
      expect(mockRes.status).not.toHaveBeenCalled();
    });

    // Story 61.2: the Hammoc tool-bundle value.
    const toolsReq = (value: unknown) => ({
      t: vi.fn((key: string) => key),
      language: 'en',
      header: vi.fn(() => undefined) as unknown as Request['header'],
      params: { projectSlug: 'test-project' },
      body: { hammocToolsOverride: value },
    });

    it.each([[{ preset: 'everything' }], [{ preset: 'custom', bundles: ['runner'] }], ['all'], [true]])(
      'rejects hammocToolsOverride %j with 400',
      async (value) => {
        mockRefreshToolVisibility.mockClear();
        await projectController.updateSettings(toolsReq(value) as unknown as Request, mockRes as Response);
        expect(mockRes.status).toHaveBeenCalledWith(400);
        expect(mockRes.json).toHaveBeenCalledWith({
          error: { code: 'INVALID_HAMMOC_TOOLS', message: 'project.validation.invalidHammocTools' },
        });
        expect(mockUpdateProjectSettings).not.toHaveBeenCalled();
        expect(mockRefreshToolVisibility).not.toHaveBeenCalled();
      },
    );

    it('stores the clean selection and re-matches open MCP sessions', async () => {
      mockUpdateProjectSettings.mockResolvedValue(mockUpdatedResponse);
      mockRefreshToolVisibility.mockClear();
      await projectController.updateSettings(
        toolsReq({ preset: 'custom', bundles: ['runner'], allowIrreversible: true, junk: 1 }) as unknown as Request,
        mockRes as Response,
      );
      expect(mockUpdateProjectSettings).toHaveBeenCalledWith('test-project', {
        hammocToolsOverride: { preset: 'custom', bundles: ['runner'], allowIrreversible: true },
      });
      expect(mockRefreshToolVisibility).toHaveBeenCalledTimes(1);
    });

    it('null clears the value and re-matches; other fields do not re-match', async () => {
      mockUpdateProjectSettings.mockResolvedValue(mockUpdatedResponse);
      mockRefreshToolVisibility.mockClear();
      await projectController.updateSettings(toolsReq(null) as unknown as Request, mockRes as Response);
      expect(mockUpdateProjectSettings).toHaveBeenCalledWith('test-project', { hammocToolsOverride: null });
      expect(mockRefreshToolVisibility).toHaveBeenCalledTimes(1);
      mockRefreshToolVisibility.mockClear();
      await projectController.updateSettings(
        { ...toolsReq(undefined), body: { pinned: true } } as unknown as Request,
        mockRes as Response,
      );
      expect(mockRefreshToolVisibility).not.toHaveBeenCalled();
    });
  });
  // ISSUE-162: the project's runner records are deleted with it.
  describe('delete', () => {
    const deleteReq = (deleteFiles?: string) =>
      ({ ...mockReq, params: { projectSlug: 'proj-slug' }, query: deleteFiles ? { deleteFiles } : {} }) as unknown as Request;

    it('deletes the project, then its runner records', async () => {
      mockLiveRunCount.mockReturnValue(0);
      mockDeleteProject.mockResolvedValue(true);
      mockDeleteProjectRecords.mockReturnValue(true);

      await projectController.delete(deleteReq('true'), mockRes as Response);

      // RU-09.1.1 v2 #30: the delete is handed the step that closes the project's engines first.
      expect(mockDeleteProject).toHaveBeenCalledWith('proj-slug', true, { beforeRemove: expect.any(Function) });
      expect(mockDeleteProjectRecords).toHaveBeenCalledWith('proj-slug');
      expect(mockDeleteProject.mock.invocationCallOrder[0]).toBeLessThan(mockDeleteProjectRecords.mock.invocationCallOrder[0]);
      expect(mockRes.json).toHaveBeenCalledWith({ success: true });
    });

    it('refuses with 409 while a run of the project is live — nothing is deleted', async () => {
      mockLiveRunCount.mockReturnValue(1);

      await projectController.delete(deleteReq(), mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(409);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: { code: 'PROJECT_RUNNER_ACTIVE', message: 'project.error.runnerActive' },
      });
      expect(mockDeleteProject).not.toHaveBeenCalled();
      expect(mockDeleteProjectRecords).not.toHaveBeenCalled();
    });

    it('keeps the runner records when the project was not found', async () => {
      mockLiveRunCount.mockReturnValue(0);
      mockDeleteProject.mockResolvedValue(false);

      await projectController.delete(deleteReq(), mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(404);
      expect(mockDeleteProjectRecords).not.toHaveBeenCalled();
    });

    it('still reports success when the runner record cleanup fails', async () => {
      mockLiveRunCount.mockReturnValue(0);
      mockDeleteProject.mockResolvedValue(true);
      mockDeleteProjectRecords.mockImplementation(() => {
        throw new Error('EBUSY');
      });

      await projectController.delete(deleteReq(), mockRes as Response);

      expect(mockRes.json).toHaveBeenCalledWith({ success: true });
    });
  });

  // Story BS-52: POST /api/projects/:projectSlug/grovespec-upgrade
  // Story BS-54: POST /api/projects/:projectSlug/weavedoc-upgrade
  describe('upgradeWeavedoc', () => {
    const call = async (body: unknown) => {
      mockReq.params = { projectSlug: 'wd-proj' };
      mockReq.body = body;
      await projectController.upgradeWeavedoc(mockReq as Request, mockRes as Response);
    };
    const errorOf = () => (vi.mocked(mockRes.json!).mock.calls[0][0] as { error: { code: string; message: string } }).error;

    it('answers 200 with the result — a refusal is an answer too', async () => {
      mockWeavedocUpgrade.mockResolvedValueOnce({ upgraded: true, from: '0.12.7', to: '1.0.0', migrated: true, commits: [{ sha: 'a1', subject: 's' }] });
      await call({ version: '1.0.0' });
      expect(mockWeavedocUpgrade).toHaveBeenCalledWith('wd-proj', '1.0.0');
      expect(mockRes.status).not.toHaveBeenCalled();
      expect(mockRes.json).toHaveBeenCalledWith(expect.objectContaining({ upgraded: true, to: '1.0.0', migrated: true }));

      vi.mocked(mockRes.json!).mockClear();
      mockWeavedocUpgrade.mockResolvedValueOnce({ upgraded: false, reason: 'dirty-mine', lines: ['truths/t001.md'] });
      await call(undefined);
      expect(mockWeavedocUpgrade).toHaveBeenLastCalledWith('wd-proj', undefined);
      expect(mockRes.status).not.toHaveBeenCalled();
      expect(mockRes.json).toHaveBeenCalledWith({ upgraded: false, reason: 'dirty-mine', lines: ['truths/t001.md'] });
    });

    it.each([[''], ['  '], [7]])('refuses the version %j with 400 before anything runs', async (version) => {
      await call({ version });
      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(errorOf().code).toBe('NO_METHODOLOGY_VERSION');
      expect(mockWeavedocUpgrade).not.toHaveBeenCalled();
    });

    it.each([
      ['PROJECT_NOT_FOUND', 404, 'PROJECT_NOT_FOUND', 'project.error.notFound'],
      ['NOT_WEAVEDOC', 409, 'NOT_WEAVEDOC', 'project.error.notWeavedoc'],
      ['NO_METHODOLOGY_VERSION', 400, 'NO_METHODOLOGY_VERSION', 'project.error.noMethodologyVersion'],
      [undefined, 500, 'WEAVEDOC_UPGRADE_FAILED', 'project.error.weavedocUpgradeFailed'],
    ])('a thrown %s answers %i', async (thrown, status, code, key) => {
      mockWeavedocUpgrade.mockRejectedValueOnce(Object.assign(new Error('x'), thrown ? { code: thrown } : {}));
      await call({});
      expect(mockRes.status).toHaveBeenCalledWith(status);
      expect(errorOf()).toEqual({ code, message: key });
    });
  });

  describe('upgradeGrovespec', () => {
    const call = async (body: unknown) => {
      mockReq.params = { projectSlug: 'gs-proj' };
      mockReq.body = body;
      await projectController.upgradeGrovespec(mockReq as Request, mockRes as Response);
    };
    const errorOf = () => (vi.mocked(mockRes.json!).mock.calls[0][0] as { error: { code: string; message: string } }).error;

    it('answers 200 with the result — a refusal is an answer too', async () => {
      mockUpgrade.mockResolvedValueOnce({ upgraded: true, from: '0.30.1', to: '1.0.0', commits: [{ sha: 'a1', subject: 's' }] });
      await call({ version: '1.0.0' });
      expect(mockUpgrade).toHaveBeenCalledWith('gs-proj', '1.0.0');
      expect(mockRes.status).not.toHaveBeenCalled();
      expect(mockRes.json).toHaveBeenCalledWith(expect.objectContaining({ upgraded: true, to: '1.0.0' }));

      vi.mocked(mockRes.json!).mockClear();
      mockUpgrade.mockResolvedValueOnce({ upgraded: false, reason: 'busy', lines: ['1 turn(s) running'] });
      await call(undefined);
      expect(mockUpgrade).toHaveBeenLastCalledWith('gs-proj', undefined);
      expect(mockRes.status).not.toHaveBeenCalled();
      expect(mockRes.json).toHaveBeenCalledWith({ upgraded: false, reason: 'busy', lines: ['1 turn(s) running'] });
    });

    it.each([[''], ['  '], [7]])('refuses the version %j with 400 before anything runs', async (version) => {
      await call({ version });
      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(errorOf().code).toBe('NO_METHODOLOGY_VERSION');
      expect(mockUpgrade).not.toHaveBeenCalled();
    });

    it.each([
      ['PROJECT_NOT_FOUND', 404, 'PROJECT_NOT_FOUND', 'project.error.notFound'],
      ['NOT_GROVESPEC', 409, 'NOT_GROVESPEC', 'project.error.notGrovespec'],
      ['NO_METHODOLOGY_VERSION', 400, 'NO_METHODOLOGY_VERSION', 'project.error.noMethodologyVersion'],
      [undefined, 500, 'GROVESPEC_UPGRADE_FAILED', 'project.error.grovespecUpgradeFailed'],
    ])('a thrown %s answers %i', async (thrown, status, code, key) => {
      mockUpgrade.mockRejectedValueOnce(Object.assign(new Error('x'), thrown ? { code: thrown } : {}));
      await call({});
      expect(mockRes.status).toHaveBeenCalledWith(status);
      expect(errorOf()).toEqual({ code, message: key });
    });
  });
});
