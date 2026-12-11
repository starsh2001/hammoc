/**
 * Projects Routes Unit Tests
 * [Source: Story 3.1 - Task 4]
 * [Extended: Story 3.6 - Task 3: Project creation tests]
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import type { ProjectInfo, ValidatePathResponse } from '@hammoc/shared';

// Create hoisted mocks for projectService
const {
  mockScanProjects,
  mockCreateProject,
  mockValidatePath,
  mockSetupBmadForProject,
  mockGetBmadVersions,
  mockListInstallableMethodologies,
  mockInstallMethodologyForProject,
  mockBuildTransitionPreview,
  mockTransitionMethodology,
  mockResolveProjectPath,
  mockCheckBmadProject,
  mockGetEffectiveEngineMode,
  mockReadPreferences,
} = vi.hoisted(() => ({
  mockScanProjects: vi.fn(),
  mockCreateProject: vi.fn(),
  mockValidatePath: vi.fn(),
  mockSetupBmadForProject: vi.fn(),
  mockGetBmadVersions: vi.fn(),
  mockListInstallableMethodologies: vi.fn(),
  mockInstallMethodologyForProject: vi.fn(),
  mockBuildTransitionPreview: vi.fn(),
  mockTransitionMethodology: vi.fn(),
  mockResolveProjectPath: vi.fn(),
  mockCheckBmadProject: vi.fn(),
  mockGetEffectiveEngineMode: vi.fn(),
  mockReadPreferences: vi.fn(),
}));

// Mock projectService
vi.mock('../../services/projectService', () => ({
  projectService: {
    scanProjects: mockScanProjects,
    createProject: mockCreateProject,
    validatePath: mockValidatePath,
    setupBmadForProject: mockSetupBmadForProject,
    getBmadVersions: mockGetBmadVersions,
    listInstallableMethodologies: mockListInstallableMethodologies,
    installMethodologyForProject: mockInstallMethodologyForProject,
    buildTransitionPreview: mockBuildTransitionPreview,
    transitionMethodology: mockTransitionMethodology,
    resolveProjectPath: mockResolveProjectPath,
    checkBmadProject: mockCheckBmadProject,
    getEffectiveEngineMode: mockGetEffectiveEngineMode,
    // RU-09.1.1 v2 #90/#92: the list as the screens get it — here the scan as it is.
    withLegacyNames: (projects: unknown[]) => projects,
  },
}));

// Story 44.6 codex-instructions endpoint peers — deterministic stand-ins so the
// route test asserts wiring, not template content (workspaceContext has its own
// unit tests; resolveTemplateVariables shells out to git in the real module).
vi.mock('../../services/preferencesService', () => ({
  preferencesService: { readPreferences: mockReadPreferences },
}));
vi.mock('../../services/workspaceContext', () => ({
  SECTION_COMMON: 'common-section',
  SECTION_SDK: 'sdk-section',
  SECTION_CLI: 'cli-section',
  SECTION_BMAD: 'bmad-section',
  SECTION_CODEX_IDENTITY: 'codex-identity-section',
  TEMPLATE_VARIABLES: [{ name: 'homeDir', description: 'home' }],
  buildSystemPrompt: vi.fn(() => 'assembled-claude'),
  buildCodexInstructions: vi.fn(
    (isBmad: boolean, userArea?: string) => `ASSEMBLED(bmad=${isBmad},user=${userArea ?? ''})`
  ),
  resolveTemplateVariables: vi.fn(
    (tpl: string, cwd: string, displayName?: string) => `RESOLVED:${cwd}:${displayName ?? ''}:${tpl}`
  ),
}));

import projectsRoutes from '../projects';
import i18next from '../../i18n.js';
import { invalidPathError } from '../../utils/pathRejection.js';

describe('Projects Routes', () => {
  let app: express.Express;

  beforeEach(() => {
    vi.clearAllMocks();
    app = express();
    app.use(express.json());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use((req: any, _res: any, next: any) => { req.t = (key: string) => key; req.language = 'en'; next(); });
    app.use('/api/projects', projectsRoutes);
  });

  describe('GET /api/projects', () => {
    it('should return 200 with projects array', async () => {
      const mockProjects: ProjectInfo[] = [
        {
          originalPath: '/Users/test/project1',
          projectSlug: 'project-hash-1',
          sessionCount: 5,
          lastModified: '2026-01-30T10:00:00Z',
          isBmadProject: true,
        },
      ];
      mockScanProjects.mockResolvedValue(mockProjects);

      const response = await request(app).get('/api/projects').expect(200);

      expect(response.body).toEqual({ projects: mockProjects });
    });

    it('should return 200 with empty array when no projects', async () => {
      mockScanProjects.mockResolvedValue([]);

      const response = await request(app).get('/api/projects').expect(200);

      expect(response.body).toEqual({ projects: [] });
    });

    it('should return 500 on permission error', async () => {
      const error = new Error('Permission denied') as NodeJS.ErrnoException;
      error.code = 'PERMISSION_DENIED';
      mockScanProjects.mockRejectedValue(error);

      const response = await request(app).get('/api/projects').expect(500);

      expect(response.body).toEqual({
        error: {
          code: 'PERMISSION_DENIED',
          message: 'project.error.permissionDenied',
        },
      });
    });

    it('should return 500 on scan error', async () => {
      mockScanProjects.mockRejectedValue(new Error('Unknown error'));

      const response = await request(app).get('/api/projects').expect(500);

      expect(response.body).toEqual({
        error: {
          code: 'PROJECT_SCAN_ERROR',
          message: 'project.error.scanError',
        },
      });
    });
  });

  // Story 3.6 - Task 3: Project Creation Tests
  describe('POST /api/projects', () => {
    it('should return 201 with new project info', async () => {
      const mockProject: ProjectInfo = {
        originalPath: '/Users/test/new-project',
        projectSlug: 'new-hash',
        sessionCount: 0,
        lastModified: '2026-02-02T10:00:00Z',
        isBmadProject: true,
      };
      mockCreateProject.mockResolvedValue({
        project: mockProject,
        isExisting: false,
      });

      const response = await request(app)
        .post('/api/projects')
        .send({ path: '/Users/test/new-project', setupBmad: true })
        .expect(201);

      expect(response.body.project).toEqual(mockProject);
      expect(response.body.isExisting).toBe(false);
    });

    it('should return 200 for existing project', async () => {
      const mockProject: ProjectInfo = {
        originalPath: '/Users/test/existing-project',
        projectSlug: 'existing-hash',
        sessionCount: 5,
        lastModified: '2026-01-30T10:00:00Z',
        isBmadProject: true,
      };
      mockCreateProject.mockResolvedValue({
        project: mockProject,
        isExisting: true,
      });

      const response = await request(app)
        .post('/api/projects')
        .send({ path: '/Users/test/existing-project', setupBmad: false })
        .expect(200);

      expect(response.body.isExisting).toBe(true);
    });

    it('should return 400 for missing path', async () => {
      const response = await request(app).post('/api/projects').send({}).expect(400);

      expect(response.body.error.code).toBe('INVALID_REQUEST');
    });

    it('rejects an unregistered methodology up front (400) without reaching the service', async () => {
      const response = await request(app)
        .post('/api/projects')
        .send({ path: '/Users/test/new-project', methodology: 'bogus' })
        .expect(400);

      expect(response.body.error.code).toBe('INVALID_REQUEST');
      expect(mockCreateProject).not.toHaveBeenCalled();
    });

    it("accepts methodology 'none' (explicit skip) and forwards it to the service", async () => {
      mockCreateProject.mockResolvedValue({
        project: {
          originalPath: '/Users/test/new-project',
          projectSlug: 'new-hash',
          sessionCount: 0,
          lastModified: '2026-02-02T10:00:00Z',
          methodology: 'none',
          isBmadProject: false,
        },
        isExisting: false,
      });

      await request(app)
        .post('/api/projects')
        .send({ path: '/Users/test/new-project', methodology: 'none' })
        .expect(201);

      expect(mockCreateProject).toHaveBeenCalledWith(
        expect.objectContaining({ methodology: 'none' }),
      );
    });

    it('should return 400 for invalid path', async () => {
      const error = new Error('경로 형식이 올바르지 않습니다.') as NodeJS.ErrnoException;
      error.code = 'INVALID_PATH';
      mockCreateProject.mockRejectedValue(error);

      const response = await request(app)
        .post('/api/projects')
        .send({ path: '../invalid/path' })
        .expect(400);

      expect(response.body.error.code).toBe('INVALID_PATH_FORMAT');
    });

    // Story 9.2 - Task 5: BMad setup graceful handling tests
    it('should return 201 with a LOCALIZED bmadSetupError when the install fails', async () => {
      const mockProject: ProjectInfo = {
        originalPath: '/Users/test/new-project',
        projectSlug: 'new-hash',
        sessionCount: 0,
        lastModified: '2026-02-10T10:00:00Z',
        isBmadProject: false,
      };
      // The service emits a stable CODE (never a user-facing string) and the
      // controller translates it via req.t — the identity-t here surfaces the
      // exact i18n key the boundary resolves.
      mockCreateProject.mockResolvedValue({
        project: mockProject,
        isExisting: false,
        bmadSetupErrorCode: 'NO_METHODOLOGY_VERSION',
      });

      const response = await request(app)
        .post('/api/projects')
        .send({ path: '/Users/test/new-project', setupBmad: true, bmadVersion: '4.44.3' })
        .expect(201);

      expect(response.body.project).toEqual(mockProject);
      expect(response.body.isExisting).toBe(false);
      expect(response.body.bmadSetupError).toBe('project.error.noMethodologyVersion');
    });

    it('translates a generic install-failure code to the setup-failed message', async () => {
      const mockProject: ProjectInfo = {
        originalPath: '/Users/test/new-project',
        projectSlug: 'new-hash',
        sessionCount: 0,
        lastModified: '2026-02-10T10:00:00Z',
        isBmadProject: false,
      };
      mockCreateProject.mockResolvedValue({
        project: mockProject,
        isExisting: false,
        bmadSetupErrorCode: 'METHODOLOGY_SETUP_FAILED',
      });

      const response = await request(app)
        .post('/api/projects')
        .send({ path: '/Users/test/new-project', methodology: 'bmad' })
        .expect(201);

      expect(response.body.bmadSetupError).toBe('project.error.methodologySetupFailed');
    });

    it('should return 201 without bmadSetupError when BMad setup succeeds', async () => {
      const mockProject: ProjectInfo = {
        originalPath: '/Users/test/new-project',
        projectSlug: 'new-hash',
        sessionCount: 0,
        lastModified: '2026-02-10T10:00:00Z',
        isBmadProject: true,
      };
      mockCreateProject.mockResolvedValue({
        project: mockProject,
        isExisting: false,
      });

      const response = await request(app)
        .post('/api/projects')
        .send({ path: '/Users/test/new-project', setupBmad: true })
        .expect(201);

      expect(response.body.project).toEqual(mockProject);
      expect(response.body.isExisting).toBe(false);
      expect(response.body.bmadSetupError).toBeUndefined();
    });

    it('should return 201 without bmadSetupError when setupBmad is false', async () => {
      const mockProject: ProjectInfo = {
        originalPath: '/Users/test/new-project',
        projectSlug: 'new-hash',
        sessionCount: 0,
        lastModified: '2026-02-10T10:00:00Z',
        isBmadProject: false,
      };
      mockCreateProject.mockResolvedValue({
        project: mockProject,
        isExisting: false,
      });

      const response = await request(app)
        .post('/api/projects')
        .send({ path: '/Users/test/new-project', setupBmad: false })
        .expect(201);

      expect(response.body.project).toEqual(mockProject);
      expect(response.body.isExisting).toBe(false);
      expect(response.body.bmadSetupError).toBeUndefined();
    });

    // Story 43.4 (TEST-001): the New Project methodology selection must survive the
    // controller→service seam. INSTALL-001 shipped because no route test crossed this
    // boundary — the create route only ever sent the legacy setupBmad/bmadVersion path.
    // These two fail if the controller drops methodology/methodologyVersion again.
    it('should forward methodology "none" through to the service (installs nothing)', async () => {
      const mockProject: ProjectInfo = {
        originalPath: '/Users/test/plain-project',
        projectSlug: 'plain-hash',
        sessionCount: 0,
        lastModified: '2026-07-19T10:00:00Z',
        isBmadProject: false,
      };
      mockCreateProject.mockResolvedValue({ project: mockProject, isExisting: false });

      await request(app)
        .post('/api/projects')
        .send({ path: '/Users/test/plain-project', methodology: 'none' })
        .expect(201);

      expect(mockCreateProject).toHaveBeenCalledWith(
        expect.objectContaining({ path: '/Users/test/plain-project', methodology: 'none' }),
      );
    });

    it('should forward methodology "bmad" and methodologyVersion through to the service', async () => {
      const mockProject: ProjectInfo = {
        originalPath: '/Users/test/bmad-project',
        projectSlug: 'bmad-hash',
        sessionCount: 0,
        lastModified: '2026-07-19T10:00:00Z',
        isBmadProject: true,
      };
      mockCreateProject.mockResolvedValue({ project: mockProject, isExisting: false });

      await request(app)
        .post('/api/projects')
        .send({ path: '/Users/test/bmad-project', methodology: 'bmad', methodologyVersion: '4.44.3' })
        .expect(201);

      expect(mockCreateProject).toHaveBeenCalledWith(
        expect.objectContaining({ methodology: 'bmad', methodologyVersion: '4.44.3' }),
      );
    });
  });

  describe('POST /api/projects/validate-path', () => {
    it('should return validation result for valid path', async () => {
      const mockValidation: ValidatePathResponse = {
        valid: true,
        exists: true,
        isProject: false,
      };
      mockValidatePath.mockResolvedValue(mockValidation);

      const response = await request(app)
        .post('/api/projects/validate-path')
        .send({ path: '/Users/test/project' })
        .expect(200);

      expect(response.body).toEqual(mockValidation);
    });

    it('should return validation result for existing project', async () => {
      const mockValidation: ValidatePathResponse = {
        valid: true,
        exists: true,
        isProject: true,
        projectSlug: 'existing-hash',
      };
      mockValidatePath.mockResolvedValue(mockValidation);

      const response = await request(app)
        .post('/api/projects/validate-path')
        .send({ path: '/Users/test/existing-project' })
        .expect(200);

      expect(response.body.isProject).toBe(true);
      expect(response.body.projectSlug).toBe('existing-hash');
    });

    it('should return validation error for invalid path', async () => {
      const mockValidation: ValidatePathResponse = {
        valid: false,
        exists: false,
        isProject: false,
        error: 'INVALID_PATH_FORMAT',
        errorCode: 'INVALID_PATH_FORMAT',
      };
      mockValidatePath.mockResolvedValue(mockValidation);

      const response = await request(app)
        .post('/api/projects/validate-path')
        .send({ path: '/non/existent/path' })
        .expect(200);

      expect(response.body.valid).toBe(false);
      expect(response.body.error).toBe('project.validation.invalidPathFormat');
    });

    it('should return 400 for missing path', async () => {
      const response = await request(app).post('/api/projects/validate-path').send({}).expect(400);

      expect(response.body.error.code).toBe('INVALID_REQUEST');
    });

    // Story 48.2 — the handler only rewrites `error`; everything else the
    // service returns must reach the wire untouched.
    it('should pass the detected methodology through to the response', async () => {
      const mockValidation: ValidatePathResponse = {
        valid: true,
        exists: true,
        isProject: false,
        detectedMethodology: 'grovespec',
      };
      mockValidatePath.mockResolvedValue(mockValidation);

      const response = await request(app)
        .post('/api/projects/validate-path')
        .send({ path: '/Users/test/grove-project' })
        .expect(200);

      expect(response.body).toEqual(mockValidation);
    });
  });

  // Story 9.1 - Task 4: setup-bmad endpoint tests
  describe('POST /api/projects/:projectSlug/setup-bmad', () => {
    const mockProject: ProjectInfo = {
      originalPath: '/Users/test/my-project',
      projectSlug: 'my-project-hash',
      sessionCount: 3,
      lastModified: '2026-02-10T10:00:00Z',
      isBmadProject: true,
    };

    it('should return 200 with project and installedVersion for non-BMad project', async () => {
      mockSetupBmadForProject.mockResolvedValue({
        project: mockProject,
        installedVersion: '4.44.3',
      });

      const response = await request(app)
        .post('/api/projects/my-project-hash/setup-bmad')
        .send({})
        .expect(200);

      expect(response.body.project).toEqual(mockProject);
      expect(response.body.project.isBmadProject).toBe(true);
      expect(response.body.installedVersion).toBe('4.44.3');
      expect(mockSetupBmadForProject).toHaveBeenCalledWith('my-project-hash', undefined, false);
    });

    it('should return 409 ALREADY_BMAD for already BMad project without force', async () => {
      const error = new Error('이미 BMad가 설정된 프로젝트입니다.') as NodeJS.ErrnoException;
      error.code = 'ALREADY_BMAD';
      mockSetupBmadForProject.mockRejectedValue(error);

      const response = await request(app)
        .post('/api/projects/my-project-hash/setup-bmad')
        .send({})
        .expect(409);

      expect(response.body.error.code).toBe('ALREADY_BMAD');
    });

    it('should return 200 for already BMad project with force: true', async () => {
      mockSetupBmadForProject.mockResolvedValue({
        project: mockProject,
        installedVersion: '4.44.3',
      });

      const response = await request(app)
        .post('/api/projects/my-project-hash/setup-bmad')
        .send({ force: true })
        .expect(200);

      expect(response.body.project).toEqual(mockProject);
      expect(response.body.installedVersion).toBe('4.44.3');
      expect(mockSetupBmadForProject).toHaveBeenCalledWith('my-project-hash', undefined, true);
    });

    it('should return 404 for non-existent projectSlug', async () => {
      const error = new Error('프로젝트를 찾을 수 없습니다.') as NodeJS.ErrnoException;
      error.code = 'PROJECT_NOT_FOUND';
      mockSetupBmadForProject.mockRejectedValue(error);

      const response = await request(app)
        .post('/api/projects/nonexistent-slug/setup-bmad')
        .send({})
        .expect(404);

      expect(response.body.error.code).toBe('PROJECT_NOT_FOUND');
    });

    it('should pass bmadVersion to service when specified', async () => {
      mockSetupBmadForProject.mockResolvedValue({
        project: mockProject,
        installedVersion: '4.44.3',
      });

      await request(app)
        .post('/api/projects/my-project-hash/setup-bmad')
        .send({ bmadVersion: '4.44.3' })
        .expect(200);

      expect(mockSetupBmadForProject).toHaveBeenCalledWith('my-project-hash', '4.44.3', false);
    });

    it('should use latest version when bmadVersion is not specified', async () => {
      mockSetupBmadForProject.mockResolvedValue({
        project: mockProject,
        installedVersion: '4.44.3',
      });

      await request(app)
        .post('/api/projects/my-project-hash/setup-bmad')
        .send({})
        .expect(200);

      expect(mockSetupBmadForProject).toHaveBeenCalledWith('my-project-hash', undefined, false);
    });

    it('should return 500 when no BMad version available', async () => {
      const error = new Error('사용 가능한 BMad 버전이 없습니다.') as NodeJS.ErrnoException;
      error.code = 'NO_BMAD_VERSION';
      mockSetupBmadForProject.mockRejectedValue(error);

      const response = await request(app)
        .post('/api/projects/my-project-hash/setup-bmad')
        .send({})
        .expect(500);

      expect(response.body.error.code).toBe('NO_BMAD_VERSION');
    });
  });

  // Story 9.1 - Task 4: bmad-versions endpoint tests
  describe('GET /api/projects/bmad-versions', () => {
    it('should return versions array', async () => {
      mockGetBmadVersions.mockResolvedValue(['4.44.3', '4.43.0', '4.42.1']);

      const response = await request(app)
        .get('/api/projects/bmad-versions')
        .expect(200);

      expect(response.body.versions).toEqual(['4.44.3', '4.43.0', '4.42.1']);
    });

    it('should return versions sorted descending (latest first)', async () => {
      mockGetBmadVersions.mockResolvedValue(['4.44.3', '4.43.0']);

      const response = await request(app)
        .get('/api/projects/bmad-versions')
        .expect(200);

      const versions = response.body.versions;
      expect(versions[0]).toBe('4.44.3');
      expect(versions[1]).toBe('4.43.0');
    });
  });

  // Story 43.4 - methodology-bundles + setup-methodology endpoints
  describe('GET /api/projects/methodology-bundles', () => {
    it('returns the installable methodology bundles', async () => {
      mockListInstallableMethodologies.mockResolvedValue([
        { methodology: 'bmad', versions: ['4.44.3', '4.43.0'] },
      ]);

      const response = await request(app)
        .get('/api/projects/methodology-bundles')
        .expect(200);

      expect(response.body.bundles).toEqual([
        { methodology: 'bmad', versions: ['4.44.3', '4.43.0'] },
      ]);
    });

    it('returns 500 METHODOLOGY_BUNDLES_ERROR on failure', async () => {
      mockListInstallableMethodologies.mockRejectedValue(new Error('boom'));

      const response = await request(app)
        .get('/api/projects/methodology-bundles')
        .expect(500);

      expect(response.body.error.code).toBe('METHODOLOGY_BUNDLES_ERROR');
    });
  });

  describe('POST /api/projects/:projectSlug/setup-methodology', () => {
    const mockProject: ProjectInfo = {
      originalPath: '/Users/test/my-project',
      projectSlug: 'my-project-hash',
      sessionCount: 3,
      lastModified: '2026-02-10T10:00:00Z',
      methodology: 'bmad',
      isBmadProject: true,
    };

    it('returns 200 with project, methodology, and installedVersion', async () => {
      mockInstallMethodologyForProject.mockResolvedValue({
        project: mockProject,
        methodology: 'bmad',
        installedVersion: '4.44.3',
      });

      const response = await request(app)
        .post('/api/projects/my-project-hash/setup-methodology')
        .send({ methodology: 'bmad' })
        .expect(200);

      expect(response.body.project).toEqual(mockProject);
      expect(response.body.methodology).toBe('bmad');
      expect(response.body.installedVersion).toBe('4.44.3');
      expect(mockInstallMethodologyForProject).toHaveBeenCalledWith(
        'my-project-hash',
        'bmad',
        undefined,
        false,
      );
    });

    it('passes version and force through to the service', async () => {
      mockInstallMethodologyForProject.mockResolvedValue({
        project: mockProject,
        methodology: 'bmad',
        installedVersion: '4.43.0',
      });

      await request(app)
        .post('/api/projects/my-project-hash/setup-methodology')
        .send({ methodology: 'bmad', version: '4.43.0', force: true })
        .expect(200);

      expect(mockInstallMethodologyForProject).toHaveBeenCalledWith(
        'my-project-hash',
        'bmad',
        '4.43.0',
        true,
      );
    });

    it('returns 400 when methodology is missing', async () => {
      const response = await request(app)
        .post('/api/projects/my-project-hash/setup-methodology')
        .send({})
        .expect(400);

      expect(response.body.error.code).toBe('INVALID_REQUEST');
      expect(mockInstallMethodologyForProject).not.toHaveBeenCalled();
    });

    it('returns 400 for a non-installable methodology value (none)', async () => {
      const response = await request(app)
        .post('/api/projects/my-project-hash/setup-methodology')
        .send({ methodology: 'none' })
        .expect(400);

      expect(response.body.error.code).toBe('INVALID_REQUEST');
      expect(mockInstallMethodologyForProject).not.toHaveBeenCalled();
    });

    it('returns 409 ALREADY_INSTALLED when a methodology is already present', async () => {
      const err = new Error('already') as NodeJS.ErrnoException;
      err.code = 'ALREADY_INSTALLED';
      mockInstallMethodologyForProject.mockRejectedValue(err);

      const response = await request(app)
        .post('/api/projects/my-project-hash/setup-methodology')
        .send({ methodology: 'grovespec' })
        .expect(409);

      expect(response.body.error.code).toBe('ALREADY_INSTALLED');
    });

    it('returns 404 PROJECT_NOT_FOUND for an unknown slug', async () => {
      const err = new Error('nf') as NodeJS.ErrnoException;
      err.code = 'PROJECT_NOT_FOUND';
      mockInstallMethodologyForProject.mockRejectedValue(err);

      const response = await request(app)
        .post('/api/projects/nope/setup-methodology')
        .send({ methodology: 'bmad' })
        .expect(404);

      expect(response.body.error.code).toBe('PROJECT_NOT_FOUND');
    });

    it('returns 500 NO_METHODOLOGY_VERSION when no version resolves', async () => {
      const err = new Error('nv') as NodeJS.ErrnoException;
      err.code = 'NO_METHODOLOGY_VERSION';
      mockInstallMethodologyForProject.mockRejectedValue(err);

      const response = await request(app)
        .post('/api/projects/my-project-hash/setup-methodology')
        .send({ methodology: 'bmad' })
        .expect(500);

      expect(response.body.error.code).toBe('NO_METHODOLOGY_VERSION');
    });

    it('returns 400 NO_METHODOLOGY_VERSION when an EXPLICIT version is not a real bundle', async () => {
      // Client named a version that failed the membership guard — an input
      // problem, not a server fault; only auto-resolution failures stay 500.
      const err = new Error('nv') as NodeJS.ErrnoException;
      err.code = 'NO_METHODOLOGY_VERSION';
      mockInstallMethodologyForProject.mockRejectedValue(err);

      const response = await request(app)
        .post('/api/projects/my-project-hash/setup-methodology')
        .send({ methodology: 'bmad', version: '9.9.9' })
        .expect(400);

      expect(response.body.error.code).toBe('NO_METHODOLOGY_VERSION');
    });

    it('returns 500 METHODOLOGY_SETUP_FAILED on an unexpected error', async () => {
      mockInstallMethodologyForProject.mockRejectedValue(new Error('boom'));

      const response = await request(app)
        .post('/api/projects/my-project-hash/setup-methodology')
        .send({ methodology: 'bmad' })
        .expect(500);

      expect(response.body.error.code).toBe('METHODOLOGY_SETUP_FAILED');
    });
  });

  // Story 43.5 - methodology transition preview + transition endpoints
  describe('GET /api/projects/:projectSlug/methodology-transition/preview', () => {
    it('returns 200 with the transition preview for a valid target', async () => {
      const preview = {
        activeMethodology: 'bmad',
        targetMethodology: 'none',
        entries: [
          { relativePath: '.bmad-core', isDirectory: true, methodologyOwned: true, defaultAction: 'archive' },
          { relativePath: 'docs', isDirectory: true, methodologyOwned: false, defaultAction: 'keep' },
        ],
        targetInArchive: false,
      };
      mockBuildTransitionPreview.mockResolvedValue(preview);

      const response = await request(app)
        .get('/api/projects/my-project-hash/methodology-transition/preview?target=none')
        .expect(200);

      expect(response.body).toEqual(preview);
      expect(mockBuildTransitionPreview).toHaveBeenCalledWith('my-project-hash', 'none');
    });

    it('accepts target=none (archive-only) — the switch-to-None picker needs a preview', async () => {
      mockBuildTransitionPreview.mockResolvedValue({
        activeMethodology: 'bmad',
        targetMethodology: 'none',
        entries: [],
        targetInArchive: false,
      });
      await request(app)
        .get('/api/projects/my-project-hash/methodology-transition/preview?target=none')
        .expect(200);
    });

    it('returns 400 INVALID_TRANSITION_TARGET when target is missing', async () => {
      const response = await request(app)
        .get('/api/projects/my-project-hash/methodology-transition/preview')
        .expect(400);

      expect(response.body.error.code).toBe('INVALID_TRANSITION_TARGET');
      expect(mockBuildTransitionPreview).not.toHaveBeenCalled();
    });

    it('returns 400 INVALID_TRANSITION_TARGET for an unregistered target', async () => {
      const response = await request(app)
        .get('/api/projects/my-project-hash/methodology-transition/preview?target=bogus')
        .expect(400);

      expect(response.body.error.code).toBe('INVALID_TRANSITION_TARGET');
      expect(mockBuildTransitionPreview).not.toHaveBeenCalled();
    });

    it('returns 400 NO_ACTIVE_METHODOLOGY when the project has no methodology', async () => {
      const err = new Error('no active') as NodeJS.ErrnoException;
      err.code = 'NO_ACTIVE_METHODOLOGY';
      mockBuildTransitionPreview.mockRejectedValue(err);

      const response = await request(app)
        .get('/api/projects/my-project-hash/methodology-transition/preview?target=grovespec')
        .expect(400);

      expect(response.body.error.code).toBe('NO_ACTIVE_METHODOLOGY');
    });
  });

  describe('POST /api/projects/:projectSlug/transition-methodology', () => {
    const mockResult = {
      project: {
        originalPath: '/Users/test/my-project',
        projectSlug: 'my-project-hash',
        sessionCount: 3,
        lastModified: '2026-02-10T10:00:00Z',
        methodology: 'none',
        isBmadProject: false,
      },
      fromMethodology: 'bmad',
      toMethodology: 'none',
      archivedPaths: ['.bmad-core'],
      restoredFromArchive: false,
      installedVersion: null,
    };

    it('returns 200 with the transition result and forwards the body', async () => {
      mockTransitionMethodology.mockResolvedValue(mockResult);

      const response = await request(app)
        .post('/api/projects/my-project-hash/transition-methodology')
        .send({ targetMethodology: 'none', archivePaths: ['.bmad-core'] })
        .expect(200);

      expect(response.body).toEqual(mockResult);
      expect(mockTransitionMethodology).toHaveBeenCalledWith(
        'my-project-hash',
        'none',
        undefined,
        ['.bmad-core'],
      );
    });

    it('returns 400 when targetMethodology is missing', async () => {
      const response = await request(app)
        .post('/api/projects/my-project-hash/transition-methodology')
        .send({ archivePaths: [] })
        .expect(400);

      expect(response.body.error.code).toBe('INVALID_TRANSITION_TARGET');
      expect(mockTransitionMethodology).not.toHaveBeenCalled();
    });

    it('returns 400 for an unregistered non-none target', async () => {
      const response = await request(app)
        .post('/api/projects/my-project-hash/transition-methodology')
        .send({ targetMethodology: 'bogus', archivePaths: [] })
        .expect(400);

      expect(response.body.error.code).toBe('INVALID_TRANSITION_TARGET');
      expect(mockTransitionMethodology).not.toHaveBeenCalled();
    });

    it.each([
      [[123], 'a non-string element'],
      [[''], 'an empty string'],
      [['.'], 'the project root alias'],
      [['../escape'], 'a .. traversal segment'],
      [['/abs/path'], 'a POSIX-absolute path'],
      [['C:\\evil'], 'a Windows-absolute path'],
    ])(
      'returns 400 INVALID_REQUEST for archivePaths containing %j (%s) without reaching the service',
      async (paths) => {
        const response = await request(app)
          .post('/api/projects/my-project-hash/transition-methodology')
          .send({ targetMethodology: 'none', archivePaths: paths })
          .expect(400);

        expect(response.body.error.code).toBe('INVALID_REQUEST');
        expect(mockTransitionMethodology).not.toHaveBeenCalled();
      },
    );

    it('returns 404 PROJECT_NOT_FOUND for an unknown slug', async () => {
      const err = new Error('nf') as NodeJS.ErrnoException;
      err.code = 'PROJECT_NOT_FOUND';
      mockTransitionMethodology.mockRejectedValue(err);

      const response = await request(app)
        .post('/api/projects/nope/transition-methodology')
        .send({ targetMethodology: 'none', archivePaths: [] })
        .expect(404);

      expect(response.body.error.code).toBe('PROJECT_NOT_FOUND');
    });

    it('returns 500 ARCHIVE_MOVE_FAILED when an archive move fails', async () => {
      const err = new Error('move') as NodeJS.ErrnoException;
      err.code = 'ARCHIVE_MOVE_FAILED';
      mockTransitionMethodology.mockRejectedValue(err);

      const response = await request(app)
        .post('/api/projects/my-project-hash/transition-methodology')
        .send({ targetMethodology: 'none', archivePaths: ['.bmad-core'] })
        .expect(500);

      expect(response.body.error.code).toBe('ARCHIVE_MOVE_FAILED');
    });

    it('returns 409 RELOCATION_UNFINISHED while an unfinished move holds the project (RU-09.1.1 v2 verify32)', async () => {
      const err = new Error('held') as NodeJS.ErrnoException;
      err.code = 'RELOCATION_UNFINISHED';
      mockTransitionMethodology.mockRejectedValue(err);

      const response = await request(app)
        .post('/api/projects/my-project-hash/transition-methodology')
        .send({ targetMethodology: 'none', archivePaths: [] })
        .expect(409);

      expect(response.body.error.code).toBe('RELOCATION_UNFINISHED');
    });

    it('maps NO_METHODOLOGY_VERSION to 400 with an explicit version, 500 without', async () => {
      const err = new Error('nv') as NodeJS.ErrnoException;
      err.code = 'NO_METHODOLOGY_VERSION';
      mockTransitionMethodology.mockRejectedValue(err);

      const explicit = await request(app)
        .post('/api/projects/my-project-hash/transition-methodology')
        .send({ targetMethodology: 'grovespec', version: '9.9.9', archivePaths: [] })
        .expect(400);
      expect(explicit.body.error.code).toBe('NO_METHODOLOGY_VERSION');

      const auto = await request(app)
        .post('/api/projects/my-project-hash/transition-methodology')
        .send({ targetMethodology: 'grovespec', archivePaths: [] })
        .expect(500);
      expect(auto.body.error.code).toBe('NO_METHODOLOGY_VERSION');
    });
  });

  describe('GET /api/projects/:projectSlug/codex-instructions (Story 44.6)', () => {
    it('returns 404 for an unknown project', async () => {
      mockResolveProjectPath.mockResolvedValue(null);

      const response = await request(app)
        .get('/api/projects/no-such-project/codex-instructions')
        .expect(404);

      expect(response.body.error.code).toBe('PROJECT_NOT_FOUND');
    });

    it('returns assembled + resolved preview from the codex assembler — engineMode never consulted', async () => {
      mockResolveProjectPath.mockResolvedValue('/proj/dir');
      mockCheckBmadProject.mockResolvedValue(true);
      mockReadPreferences.mockResolvedValue({
        customSystemPrompt: 'claude text',
        codexCustomInstructions: 'codex rules',
        displayName: 'Dev',
      });

      const response = await request(app)
        .get('/api/projects/my-project-hash/codex-instructions')
        .expect(200);

      // codexCustomInstructions is the user area — Claude's customSystemPrompt never leaks in
      expect(response.body.assembled).toBe('ASSEMBLED(bmad=true,user=codex rules)');
      expect(response.body.resolved).toBe('RESOLVED:/proj/dir:Dev:ASSEMBLED(bmad=true,user=codex rules)');
      expect(response.body.isBmadProject).toBe(true);
      // provider-fixed assembly: NO engineType field, engineMode axis untouched
      expect(response.body.engineType).toBeUndefined();
      expect(mockGetEffectiveEngineMode).not.toHaveBeenCalled();
      expect(Array.isArray(response.body.variables)).toBe(true);
    });
  });

  // RU-04.1 v2 verify13 new-A: the server refuses a methodology at the user's home.
  describe('home folder refusal (METHODOLOGY_HOME_REFUSED)', () => {
    const homeRefused = () => Object.assign(new Error('home'), { code: 'METHODOLOGY_HOME_REFUSED' });

    it('create translates the partial code into its own reason, not the setup-failed message', async () => {
      mockCreateProject.mockResolvedValue({
        project: { originalPath: '/home/me', projectSlug: '-home-me', sessionCount: 0, lastModified: '2026-11-17T00:00:00Z', isBmadProject: false },
        isExisting: false,
        bmadSetupErrorCode: 'METHODOLOGY_HOME_REFUSED',
      });
      const response = await request(app).post('/api/projects').send({ path: '/home/me' }).expect(201);
      expect(response.body.bmadSetupErrorCode).toBe('METHODOLOGY_HOME_REFUSED');
      expect(response.body.bmadSetupError).toBe('project.error.methodologyHomeRefused');
    });

    it('setup-methodology, setup-bmad, the transition preview and the transition answer 409 with the reason', async () => {
      mockInstallMethodologyForProject.mockRejectedValue(homeRefused());
      mockSetupBmadForProject.mockRejectedValue(homeRefused());
      mockBuildTransitionPreview.mockRejectedValue(homeRefused());
      mockTransitionMethodology.mockRejectedValue(homeRefused());
      const answers = [
        await request(app).post('/api/projects/-home-me/setup-methodology').send({ methodology: 'bmad', force: true }),
        await request(app).post('/api/projects/-home-me/setup-bmad').send({}),
        await request(app).get('/api/projects/-home-me/methodology-transition/preview?target=grovespec'),
        await request(app).post('/api/projects/-home-me/transition-methodology').send({ targetMethodology: 'grovespec', archivePaths: [] }),
      ];
      for (const response of answers) {
        expect(response.status).toBe(409);
        expect(response.body.error).toEqual({ code: 'METHODOLOGY_HOME_REFUSED', message: 'project.error.methodologyHomeRefused' });
      }
    });
  });
});

describe('RU-09.1.1 v2 #79 — a refused path is answered by its reason, in the request language', () => {
  let app: express.Express;

  beforeEach(() => {
    vi.clearAllMocks();
    app = express();
    app.use(express.json());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use((req: any, _res: any, next: any) => { req.t = i18next.getFixedT('ko'); req.language = 'ko'; next(); });
    app.use('/api/projects', projectsRoutes);
  });

  const COLLISION = '이 경로는 기존 프로젝트(/a/b)와 같은 내부 디렉토리(-a-b)로 인코딩되어 충돌합니다. 다른 경로를 선택하세요.';

  it.each([
    ['PATH_IS_FILE', undefined, '경로가 파일이며 디렉토리가 아닙니다.'],
    ['PATH_SLUG_COLLISION', { path: '/a/b', slug: '-a-b' }, COLLISION],
    ['INVALID_PATH_FORMAT', undefined, '유효하지 않은 경로 형식입니다.'],
  ] as const)('validate-path: %s', async (code, params, text) => {
    mockValidatePath.mockResolvedValue({ valid: false, exists: true, isProject: false, error: code, errorCode: code, ...(params && { errorParams: params }) });
    const response = await request(app).post('/api/projects/validate-path').send({ path: '/a/b' }).expect(200);
    expect(response.body).toMatchObject({ valid: false, errorCode: code, error: text });
  });

  it.each([
    ['PATH_IS_FILE', undefined, '경로가 파일이며 디렉토리가 아닙니다.'],
    ['PATH_SLUG_COLLISION', { path: '/a/b', slug: '-a-b' }, COLLISION],
    ['PATH_NOT_CREATABLE', { code: 'ENOTDIR' }, '이 경로에 프로젝트 폴더를 만들 수 없습니다 (ENOTDIR).'],
    ['INVALID_PATH_FORMAT', undefined, '유효하지 않은 경로 형식입니다.'],
  ] as const)('create: %s', async (code, params, text) => {
    mockCreateProject.mockRejectedValue(invalidPathError(code, params));
    const response = await request(app).post('/api/projects').send({ path: '/a/b', methodology: 'none' }).expect(400);
    expect(response.body.error).toEqual({ code, message: text });
  });
});
