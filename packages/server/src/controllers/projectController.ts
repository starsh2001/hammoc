/**
 * Project Controller
 * Handles project list endpoints
 * [Source: Story 3.1 - Task 3]
 * [Extended: Story 3.6 - Task 3: Project creation endpoints]
 */

import { Request, Response } from 'express';
import { spawn } from 'child_process';
import {
  PROJECT_ERRORS,
  ProjectListResponse,
  CreateProjectRequest,
  ValidatePathRequest,
  BmadVersionsResponse,
  DeleteProjectResponse,
  UpdateProjectSettingsRequest,
  SetupBmadRequest,
  SetupBmadResponse,
  MethodologyBundlesResponse,
  SetupMethodologyRequest,
  SetupMethodologyResponse,
  TransitionMethodologyRequest,
} from '@hammoc/shared';
import type { GrovespecUpgradeRequest, Methodology, WeavedocUpgradeRequest } from '@hammoc/shared';
import { projectService } from '../services/projectService.js';
import { grovespecUpgradeService } from '../services/grovespecUpgradeService.js';
import { weavedocUpgradeService } from '../services/weavedocUpgradeService.js';
import { PATH_REJECTION_I18N_KEY, pathRejectionOf } from '../utils/pathRejection.js';
import { getActiveSessionCountsByProject } from '../handlers/websocket.js';
import {
  applyProjectSettingsPatch,
  broadcastProjectSettings,
  buildInstructionsPreview,
  createProjectAndAnnounce,
  deleteProjectWithRecords,
} from '../services/projectAdminService.js';
import { checkArchivePaths, isInstallableMethodology, isTransitionTarget, validateProjectSettingsPatch } from '../utils/projectSettingsPatch.js';
import { createLogger } from '../utils/logger.js';
import { extractRequestIP, isLoopbackIP } from '../utils/networkUtils.js';

const log = createLogger('projectController');

/** Windows: the environment variable that carries the folder to `start` (RU-09.1.1 v2 #13). */
export const EXPLORER_TARGET_ENV = 'HAMMOC_EXPLORER_TARGET';

/** The screen that made a change (excluded from the multi-device broadcast). */
function originSocketIdOf(req: Request): string | undefined {
  const raw = req.header('x-hammoc-socket-id');
  return raw && raw.trim() ? raw.trim() : undefined;
}

export const projectController = {
  /**
   * GET /api/projects
   * List all available projects
   */
  async list(req: Request, res: Response): Promise<void> {
    try {
      // Projects with a running stream sort as "active now" — see scanProjects.
      const activeSlugs = new Set(getActiveSessionCountsByProject().keys());
      // With the old names a screen or bookmark may still address a project by (RU-09.1.1 v2 #90).
      const projects = projectService.withLegacyNames(await projectService.scanProjects(activeSlugs));

      const response: ProjectListResponse = { projects };
      res.json(response);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;

      // Handle specific error codes
      if (nodeError.code === 'PERMISSION_DENIED') {
        res.status(PROJECT_ERRORS.PERMISSION_DENIED.httpStatus).json({
          error: {
            code: PROJECT_ERRORS.PERMISSION_DENIED.code,
            message: req.t!('project.error.permissionDenied'),
          },
        });
        return;
      }

      if (nodeError.code === 'INVALID_SESSION_INDEX') {
        res.status(PROJECT_ERRORS.INVALID_SESSION_INDEX.httpStatus).json({
          error: {
            code: PROJECT_ERRORS.INVALID_SESSION_INDEX.code,
            message: req.t!('project.error.invalidSessionIndex'),
          },
        });
        return;
      }

      // Generic error
      res.status(PROJECT_ERRORS.SCAN_ERROR.httpStatus).json({
        error: {
          code: PROJECT_ERRORS.SCAN_ERROR.code,
          message: req.t!('project.error.scanError'),
        },
      });
    }
  },

  /**
   * POST /api/projects
   * Create a new project
   * [Source: Story 3.6 - Task 3]
   */
  async create(req: Request, res: Response): Promise<void> {
    try {
      const { path, methodology, methodologyVersion, setupBmad, bmadVersion } =
        req.body as CreateProjectRequest;

      if (!path || typeof path !== 'string') {
        res.status(400).json({
          error: {
            code: 'INVALID_REQUEST',
            message: req.t!('project.validation.pathRequired'),
          },
        });
        return;
      }

      // A DEFINED methodology must be 'none' (explicit skip) or a registered
      // value — reject unknown strings up front (mirrors /setup-methodology)
      // instead of letting the service degrade them to a silent no-install.
      // `undefined` stays valid: it selects the legacy setupBmad fallback, which installs
      // BMad only for an explicit `setupBmad: true` (nothing otherwise — Story 65.7 Q50).
      if (methodology !== undefined && !isTransitionTarget(methodology)) {
        res.status(400).json({
          error: {
            code: 'INVALID_REQUEST',
            message: req.t!('project.validation.invalidMethodology'),
          },
        });
        return;
      }

      // Story 43.4 (INSTALL-001): forward `methodology`/`methodologyVersion` through
      // to the service. The service's precedence logic honors an explicit
      // methodology ('none' = skip install) and only falls back to the legacy
      // setupBmad boolean (explicit `true` only) when methodology is undefined. Dropping these two fields
      // here silently collapsed every New Project pick to the legacy bmad install.
      // RU-09.1.1 v2 #29: the shared create also tells other screens about a new project.
      const result = await createProjectAndAnnounce({
        path,
        methodology,
        methodologyVersion,
        setupBmad,
        bmadVersion,
      });

      // Return 201 for new project, 200 for existing
      const status = result.isExisting ? 200 : 201;
      // Localize the partial-failure code here: it rides a SUCCESS response, so
      // it never passes the error-path req.t mapping below — the service stays
      // locale-less and this boundary owns the user-facing string.
      if (result.bmadSetupErrorCode) {
        result.bmadSetupError = req.t!(
          result.bmadSetupErrorCode === 'NO_METHODOLOGY_VERSION'
            ? 'project.error.noMethodologyVersion'
            : result.bmadSetupErrorCode === 'METHODOLOGY_HOME_REFUSED'
              ? 'project.error.methodologyHomeRefused'
              : 'project.error.methodologySetupFailed',
        );
      }
      res.status(status).json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;

      // Story BS-35 (AC10): the path is (inside) a project being relocated right now.
      if (nodeError.code === 'PROJECT_RELOCATING') {
        res.status(409).json({
          error: { code: 'PROJECT_RELOCATING', message: req.t!('project.error.relocating') },
        });
        return;
      }

      // RU-09.1.1 v2 #79: the path refusal answered by its reason (code and sentence), not as
      // one "invalid format" — a file path, a slug collision and a folder that cannot be made
      // each tell the user what to change.
      if (nodeError.code === 'INVALID_PATH') {
        const rejection = pathRejectionOf(nodeError) ?? { code: 'INVALID_PATH_FORMAT' as const };
        res.status(PROJECT_ERRORS.INVALID_PATH_FORMAT.httpStatus).json({
          error: {
            code: rejection.code,
            message: req.t!(PATH_REJECTION_I18N_KEY[rejection.code], rejection.params),
          },
        });
        return;
      }

      // Generic error
      res.status(500).json({
        error: {
          code: 'PROJECT_CREATE_ERROR',
          message: req.t!('project.error.createFailed'),
        },
      });
    }
  },

  /**
   * GET /api/projects/bmad-versions
   * List available BMad method versions
   */
  async bmadVersions(req: Request, res: Response): Promise<void> {
    try {
      const versions = await projectService.getBmadVersions();
      const response: BmadVersionsResponse = { versions };
      res.json(response);
    } catch {
      res.status(500).json({
        error: {
          code: 'BMAD_VERSIONS_ERROR',
          message: req.t!('project.error.bmadVersionsFailed'),
        },
      });
    }
  },

  /**
   * GET /api/projects/methodology-bundles
   * List every installable methodology with its available bundle versions
   * (Story 43.4). Data-driven — only methodologies with a real bundle appear.
   */
  async methodologyBundles(req: Request, res: Response): Promise<void> {
    try {
      const bundles = await projectService.listInstallableMethodologies();
      const response: MethodologyBundlesResponse = { bundles };
      res.json(response);
    } catch {
      res.status(500).json({
        error: {
          code: 'METHODOLOGY_BUNDLES_ERROR',
          message: req.t!('project.error.methodologyBundlesFailed'),
        },
      });
    }
  },

  /**
   * DELETE /api/projects/:projectSlug?deleteFiles=true
   * Delete a project. Optionally also deletes project files on disk.
   */
  async delete(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const deleteFiles = req.query.deleteFiles === 'true';

      if (!projectSlug) {
        res.status(400).json({
          error: {
            code: 'INVALID_REQUEST',
            message: req.t!('project.validation.slugRequired'),
          },
        });
        return;
      }

      // ISSUE-162: the project's runner records are deleted with it, so a live run
      // (its sessions are about to go) refuses the delete instead of being cut off.
      const result = await deleteProjectWithRecords(projectSlug, deleteFiles);
      if (!result.ok && result.reason === 'runner-active') {
        res.status(409).json({
          error: {
            code: 'PROJECT_RUNNER_ACTIVE',
            message: req.t!('project.error.runnerActive'),
          },
        });
        return;
      }
      // RU-09.1.1 v2 #6: the folder holds Hammoc itself or its data — nothing was deleted.
      if (!result.ok && result.reason === 'self-protected') {
        res.status(409).json({
          error: {
            code: 'PROJECT_SELF_PROTECTED',
            message: req.t!('project.error.selfProtectedDelete', { path: result.protectedPath }),
          },
        });
        return;
      }
      if (!result.ok) {
        res.status(404).json({
          error: {
            code: 'PROJECT_NOT_FOUND',
            message: req.t!('project.error.notFound'),
          },
        });
        return;
      }

      // RU-09.1.1 v2 #28: a requested file delete that failed (partly, or with an unresolved
      // folder) rides the success response — the project itself is gone — so the screen can say so.
      const { removed } = result;
      const response: DeleteProjectResponse = {
        success: true,
        ...(removed.deleteFilesRequested &&
          !removed.projectFilesDeleted && {
            projectFilesLeft: {
              ...(removed.projectPath ? { path: removed.projectPath } : {}),
              error: removed.projectFilesError ?? 'not deleted',
            },
          }),
      };
      res.json(response);
    } catch (error) {
      log.error('Error deleting project:', error);
      res.status(500).json({
        error: {
          code: 'PROJECT_DELETE_ERROR',
          message: req.t!('project.error.deleteFailed'),
        },
      });
    }
  },

  /**
   * POST /api/projects/:projectSlug/setup-bmad
   * Setup BMad for an existing non-BMad project
   */
  async setupBmad(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const { bmadVersion, force } = req.body as SetupBmadRequest;

      if (!projectSlug) {
        res.status(400).json({
          error: { code: 'INVALID_REQUEST', message: req.t!('project.validation.slugRequired') },
        });
        return;
      }

      const result = await projectService.setupBmadForProject(projectSlug, bmadVersion, Boolean(force));
      const response: SetupBmadResponse = {
        project: result.project,
        installedVersion: result.installedVersion,
      };
      res.json(response);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;

      if (nodeError.code === 'ALREADY_BMAD') {
        res.status(409).json({
          error: { code: 'ALREADY_BMAD', message: req.t!('project.error.alreadyBmad') },
        });
        return;
      }

      // RU-04.1 v2 verify13 new-A: the project folder is the user's home — nothing was written.
      if (nodeError.code === 'METHODOLOGY_HOME_REFUSED') {
        res.status(409).json({
          error: { code: 'METHODOLOGY_HOME_REFUSED', message: req.t!('project.error.methodologyHomeRefused') },
        });
        return;
      }
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({
          error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') },
        });
        return;
      }

      if (nodeError.code === 'NO_BMAD_VERSION') {
        res.status(500).json({
          error: { code: 'NO_BMAD_VERSION', message: req.t!('project.error.bmadVersionsFailed') },
        });
        return;
      }

      res.status(500).json({
        error: { code: 'BMAD_SETUP_ERROR', message: req.t!('project.error.bmadSetupFailed') },
      });
    }
  },

  /**
   * POST /api/projects/:projectSlug/setup-methodology
   * Install a methodology into an existing project (Story 43.4) — the general
   * path that generalizes setup-bmad. Only handles the general error code
   * ALREADY_INSTALLED; the legacy ALREADY_BMAD lives on the setup-bmad alias.
   */
  async setupMethodology(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const { methodology, version, force } = req.body as SetupMethodologyRequest;

      if (!projectSlug) {
        res.status(400).json({
          error: { code: 'INVALID_REQUEST', message: req.t!('project.validation.slugRequired') },
        });
        return;
      }

      // methodology is required and must be an installable (registered) value —
      // 'none'/unknown → reject.
      if (!isInstallableMethodology(methodology)) {
        res.status(400).json({
          error: { code: 'INVALID_REQUEST', message: req.t!('project.validation.invalidMethodology') },
        });
        return;
      }

      const result = await projectService.installMethodologyForProject(
        projectSlug,
        methodology,
        version,
        Boolean(force)
      );
      const response: SetupMethodologyResponse = {
        project: result.project,
        methodology: result.methodology,
        installedVersion: result.installedVersion,
      };
      // Multi-device sync: an install rewrites the effective methodology (and
      // may clear methodologyOverride) — notify other browsers' settings panels
      // through the same channel as the settings PATCH path. Best-effort: the
      // install itself already succeeded.
      await broadcastProjectSettings(projectSlug, originSocketIdOf(req));
      res.json(response);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;

      if (nodeError.code === 'ALREADY_INSTALLED') {
        res.status(409).json({
          error: { code: 'ALREADY_INSTALLED', message: req.t!('project.error.alreadyInstalled') },
        });
        return;
      }

      // A forced GroveSpec or WeaveDoc install over another installed version — nothing was copied.
      if (nodeError.code === 'METHODOLOGY_VERSION_CONFLICT') {
        const key = req.body?.methodology === 'weavedoc' ? 'project.error.weavedocVersionConflict' : 'project.error.methodologyVersionConflict';
        res.status(409).json({
          error: { code: 'METHODOLOGY_VERSION_CONFLICT', message: req.t!(key) },
        });
        return;
      }

      // RU-04.1 v2 verify13 new-A: the project folder is the user's home — nothing was written.
      if (nodeError.code === 'METHODOLOGY_HOME_REFUSED') {
        res.status(409).json({
          error: { code: 'METHODOLOGY_HOME_REFUSED', message: req.t!('project.error.methodologyHomeRefused') },
        });
        return;
      }
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({
          error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') },
        });
        return;
      }

      if (nodeError.code === 'NO_METHODOLOGY_VERSION') {
        // An EXPLICIT version that failed the bundle-membership guard is a
        // client input problem (typo/tampering) → 400; only the auto-resolution
        // failure ("no bundle at all on the server") stays a 500.
        const requestedVersion = (req.body as SetupMethodologyRequest | undefined)?.version;
        const explicitVersion = typeof requestedVersion === 'string' && requestedVersion.length > 0;
        res.status(explicitVersion ? 400 : 500).json({
          error: { code: 'NO_METHODOLOGY_VERSION', message: req.t!('project.error.noMethodologyVersion') },
        });
        return;
      }

      res.status(500).json({
        error: { code: 'METHODOLOGY_SETUP_FAILED', message: req.t!('project.error.methodologySetupFailed') },
      });
    }
  },

  /**
   * POST /api/projects/:projectSlug/grovespec-upgrade
   * Story BS-52: move the project onto a newer bundled GroveSpec — the runtime and
   * the skills replaced, the records migrated when the format changes, each step
   * its own commit. A refusal is an answer (200, `upgraded: false` + why), with
   * nothing changed; the errors are the project, its methodology or the version.
   */
  async upgradeGrovespec(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const { version } = (req.body ?? {}) as GrovespecUpgradeRequest;

      if (!projectSlug) {
        res.status(400).json({
          error: { code: 'INVALID_REQUEST', message: req.t!('project.validation.slugRequired') },
        });
        return;
      }
      if (version !== undefined && (typeof version !== 'string' || version.trim() === '')) {
        res.status(400).json({
          error: { code: 'NO_METHODOLOGY_VERSION', message: req.t!('project.error.noMethodologyVersion') },
        });
        return;
      }

      const result = await grovespecUpgradeService.upgrade(projectSlug, version);
      log.info(
        result.upgraded
          ? `GroveSpec upgrade: project="${projectSlug}", ${result.from} -> ${result.to}, ${result.commits.length} commit(s)`
          : `GroveSpec upgrade refused: project="${projectSlug}", reason=${result.reason}${result.step ? `, step=${result.step}` : ''}${result.rollback ? `, rollback=${result.rollback}` : ''}`,
      );
      res.json(result);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({
          error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') },
        });
        return;
      }
      if (code === 'NOT_GROVESPEC') {
        res.status(409).json({
          error: { code: 'NOT_GROVESPEC', message: req.t!('project.error.notGrovespec') },
        });
        return;
      }
      if (code === 'NO_METHODOLOGY_VERSION') {
        res.status(400).json({
          error: { code: 'NO_METHODOLOGY_VERSION', message: req.t!('project.error.noMethodologyVersion') },
        });
        return;
      }
      log.error(`GroveSpec upgrade failed: ${error instanceof Error ? error.message : String(error)}`);
      res.status(500).json({
        error: { code: 'GROVESPEC_UPGRADE_FAILED', message: req.t!('project.error.grovespecUpgradeFailed') },
      });
    }
  },

  /**
   * POST /api/projects/:projectSlug/weavedoc-upgrade
   * Story BS-54: move the project onto a newer bundled WeaveDoc — the runtime and
   * the skills replaced in one commit, and a schema-3 mine moved to schema 4 by the
   * bundled runtime's `migrate v4` in another. A refusal is an answer (200,
   * `upgraded: false` + why), with nothing changed; the errors are the project, its
   * methodology or the version.
   */
  async upgradeWeavedoc(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const { version } = (req.body ?? {}) as WeavedocUpgradeRequest;

      if (!projectSlug) {
        res.status(400).json({
          error: { code: 'INVALID_REQUEST', message: req.t!('project.validation.slugRequired') },
        });
        return;
      }
      if (version !== undefined && (typeof version !== 'string' || version.trim() === '')) {
        res.status(400).json({
          error: { code: 'NO_METHODOLOGY_VERSION', message: req.t!('project.error.noMethodologyVersion') },
        });
        return;
      }

      const result = await weavedocUpgradeService.upgrade(projectSlug, version);
      log.info(
        result.upgraded
          ? `WeaveDoc upgrade: project="${projectSlug}", ${result.from} -> ${result.to}${result.migrated ? ' (migrated to schema 4)' : ''}, ${result.commits.length} commit(s)`
          : `WeaveDoc upgrade refused: project="${projectSlug}", reason=${result.reason}${result.rollback ? `, rollback=${result.rollback}` : ''}`,
      );
      res.json(result);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({
          error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') },
        });
        return;
      }
      if (code === 'NOT_WEAVEDOC') {
        res.status(409).json({
          error: { code: 'NOT_WEAVEDOC', message: req.t!('project.error.notWeavedoc') },
        });
        return;
      }
      if (code === 'NO_METHODOLOGY_VERSION') {
        res.status(400).json({
          error: { code: 'NO_METHODOLOGY_VERSION', message: req.t!('project.error.noMethodologyVersion') },
        });
        return;
      }
      log.error(`WeaveDoc upgrade failed: ${error instanceof Error ? error.message : String(error)}`);
      res.status(500).json({
        error: { code: 'WEAVEDOC_UPGRADE_FAILED', message: req.t!('project.error.weavedocUpgradeFailed') },
      });
    }
  },

  /**
   * GET /api/projects/:projectSlug/methodology-transition/preview?target=<m>
   * Build the file-picker preview for a methodology transition (Story 43.5).
   * `target` accepts `'none'` (archive-only) or any registered methodology — the
   * switch-to-None flow needs a preview to render its archive picker (AC1/AC2).
   */
  async transitionPreview(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const target = req.query.target as Methodology | undefined;

      if (!projectSlug) {
        res.status(400).json({
          error: { code: 'INVALID_REQUEST', message: req.t!('project.validation.slugRequired') },
        });
        return;
      }

      // target required; 'none' allowed (archive-only); unregistered non-none rejected.
      if (!isTransitionTarget(target)) {
        res.status(400).json({
          error: {
            code: 'INVALID_TRANSITION_TARGET',
            message: req.t!('project.error.invalidTransitionTarget'),
          },
        });
        return;
      }

      const preview = await projectService.buildTransitionPreview(projectSlug, target);
      res.json(preview);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;

      if (nodeError.code === 'NO_ACTIVE_METHODOLOGY') {
        res.status(400).json({
          error: { code: 'NO_ACTIVE_METHODOLOGY', message: req.t!('project.error.noActiveMethodology') },
        });
        return;
      }
      if (nodeError.code === 'INVALID_TRANSITION_TARGET') {
        res.status(400).json({
          error: { code: 'INVALID_TRANSITION_TARGET', message: req.t!('project.error.invalidTransitionTarget') },
        });
        return;
      }
      // RU-04.1 v2 verify13 new-A: the project folder is the user's home — nothing was written.
      if (nodeError.code === 'METHODOLOGY_HOME_REFUSED') {
        res.status(409).json({
          error: { code: 'METHODOLOGY_HOME_REFUSED', message: req.t!('project.error.methodologyHomeRefused') },
        });
        return;
      }
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({
          error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') },
        });
        return;
      }

      res.status(500).json({
        error: { code: 'METHODOLOGY_TRANSITION_FAILED', message: req.t!('project.error.methodologyTransitionFailed') },
      });
    }
  },

  /**
   * POST /api/projects/:projectSlug/transition-methodology
   * Transition a project's active methodology to another (Story 43.5) — archives
   * the outgoing methodology's files out of the project and restores/installs the
   * target. `targetMethodology='none'` isolates the active methodology only.
   */
  async transitionMethodology(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const { targetMethodology, version, archivePaths } = req.body as TransitionMethodologyRequest;

      if (!projectSlug) {
        res.status(400).json({
          error: { code: 'INVALID_REQUEST', message: req.t!('project.validation.slugRequired') },
        });
        return;
      }

      // targetMethodology required; 'none' allowed (archive-only); unregistered non-none rejected.
      if (!isTransitionTarget(targetMethodology)) {
        res.status(400).json({
          error: {
            code: 'INVALID_TRANSITION_TARGET',
            message: req.t!('project.error.invalidTransitionTarget'),
          },
        });
        return;
      }

      // Validate archivePaths ELEMENTS at the API boundary: non-strings, empty
      // strings, absolute paths, `..` segments and project-root aliases are
      // client errors and must surface as 400 — not silently dropped, and not
      // bubbled up as the archive primitive's 500 ARCHIVE_MOVE_FAILED (its
      // containment guard stays as defense in depth). The CONTAINER gets the
      // same treatment: a string/object where the array belongs is a 400, not a
      // silent []-degrade that would run an "isolate nothing" transition. Only
      // an OMITTED field stays lenient ([]).
      const paths = checkArchivePaths(archivePaths);
      if (!paths) {
        res.status(400).json({
          error: {
            code: 'INVALID_REQUEST',
            message: req.t!('project.validation.invalidArchivePaths'),
          },
        });
        return;
      }
      const result = await projectService.transitionMethodology(
        projectSlug,
        targetMethodology,
        version,
        paths,
      );
      // Multi-device sync: a transition rewrites the effective methodology and
      // clears a stale methodologyOverride — same channel as the settings PATCH
      // path. Best-effort: the transition itself already succeeded.
      await broadcastProjectSettings(projectSlug, originSocketIdOf(req));
      res.json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;

      if (nodeError.code === 'INVALID_TRANSITION_TARGET') {
        res.status(400).json({
          error: { code: 'INVALID_TRANSITION_TARGET', message: req.t!('project.error.invalidTransitionTarget') },
        });
        return;
      }
      if (nodeError.code === 'NO_ACTIVE_METHODOLOGY') {
        res.status(400).json({
          error: { code: 'NO_ACTIVE_METHODOLOGY', message: req.t!('project.error.noActiveMethodology') },
        });
        return;
      }
      // RU-04.1 v2 verify13 new-A: the project folder is the user's home — nothing was written.
      if (nodeError.code === 'METHODOLOGY_HOME_REFUSED') {
        res.status(409).json({
          error: { code: 'METHODOLOGY_HOME_REFUSED', message: req.t!('project.error.methodologyHomeRefused') },
        });
        return;
      }
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({
          error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') },
        });
        return;
      }
      if (nodeError.code === 'NO_METHODOLOGY_VERSION') {
        // Same split as setupMethodology: explicit bad version → 400 (client
        // input), auto-resolution failure (no bundle on server) → 500.
        const requestedVersion = (req.body as TransitionMethodologyRequest | undefined)?.version;
        const explicitVersion = typeof requestedVersion === 'string' && requestedVersion.length > 0;
        res.status(explicitVersion ? 400 : 500).json({
          error: { code: 'NO_METHODOLOGY_VERSION', message: req.t!('project.error.noMethodologyVersion') },
        });
        return;
      }
      if (nodeError.code === 'METHODOLOGY_SETUP_FAILED') {
        // Defensive: the lower-level install primitive throws this if the target
        // bundle is missing on a fresh init.
        res.status(500).json({
          error: { code: 'METHODOLOGY_SETUP_FAILED', message: req.t!('project.error.methodologySetupFailed') },
        });
        return;
      }
      if (nodeError.code === 'ARCHIVE_MOVE_FAILED') {
        res.status(500).json({
          error: { code: 'ARCHIVE_MOVE_FAILED', message: req.t!('project.error.archiveMoveFailed') },
        });
        return;
      }
      if (nodeError.code === 'RELOCATION_UNFINISHED') {
        res.status(409).json({
          error: { code: 'RELOCATION_UNFINISHED', message: req.t!('project.error.relocationUnfinished') },
        });
        return;
      }

      res.status(500).json({
        error: { code: 'METHODOLOGY_TRANSITION_FAILED', message: req.t!('project.error.methodologyTransitionFailed') },
      });
    }
  },

  /**
   * POST /api/projects/validate-path
   * Validate a directory path
   * [Source: Story 3.6 - Task 3]
   */
  async validatePath(req: Request, res: Response): Promise<void> {
    try {
      const { path } = req.body as ValidatePathRequest;

      if (!path || typeof path !== 'string') {
        res.status(400).json({
          error: {
            code: 'INVALID_REQUEST',
            message: req.t!('project.validation.pathParameterRequired'),
          },
        });
        return;
      }

      const result = await projectService.validatePath(path);
      // The service carries the refusal as a reason code; answered here in the request's
      // language, each reason in its own words (RU-09.1.1 v2 #79).
      if (result.errorCode) {
        result.error = req.t!(PATH_REJECTION_I18N_KEY[result.errorCode], result.errorParams);
      }
      res.json(result);
    } catch (_error) {
      res.status(500).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: req.t!('project.error.validatePathFailed'),
        },
      });
    }
  },

  /**
   * GET /api/projects/:projectSlug/settings
   * Get project settings with effective (merged) values
   */
  async getSettings(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      if (!projectSlug) {
        res.status(400).json({
          error: { code: 'INVALID_REQUEST', message: req.t!('project.validation.slugRequired') },
        });
        return;
      }
      const settings = await projectService.getProjectSettingsWithEffective(projectSlug);
      res.json(settings);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({
          error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') },
        });
        return;
      }
      res.status(500).json({
        error: { code: 'SETTINGS_READ_ERROR', message: req.t!('project.error.settingsLoadFailed') },
      });
    }
  },

  /**
   * PATCH /api/projects/:projectSlug/settings
   * Update project settings (.hammoc/settings.json)
   */
  async updateSettings(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const settings = req.body as UpdateProjectSettingsRequest;

      if (!projectSlug) {
        res.status(400).json({
          error: { code: 'INVALID_REQUEST', message: req.t!('project.validation.slugRequired') },
        });
        return;
      }

      const checked = validateProjectSettingsPatch(settings);
      if (!checked.ok) {
        res.status(400).json({
          error: { code: checked.code, message: checked.text ?? req.t!(checked.i18nKey!, checked.params) },
        });
        return;
      }

      // Save → re-match open MCP sessions (tool-bundle field) → multi-device sync. Origin
      // excluded via socket-id header (see broadcastProjectSettingsChange).
      const updated = await applyProjectSettingsPatch(projectSlug, checked.patch, { originSocketId: originSocketIdOf(req) });
      res.json(updated);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;

      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({
          error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') },
        });
        return;
      }

      res.status(500).json({
        error: { code: 'SETTINGS_UPDATE_ERROR', message: req.t!('project.error.settingsSaveFailed') },
      });
    }
  },

  /**
   * GET /api/projects/:projectSlug/system-prompt
   * Return structured sections + resolved preview for the project
   */
  async getSystemPrompt(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      if (!projectSlug) {
        res.status(400).json({
          error: { code: 'INVALID_REQUEST', message: req.t!('project.validation.slugRequired') },
        });
        return;
      }

      const preview = await buildInstructionsPreview(projectSlug, 'claude');
      if (!preview) {
        res.status(404).json({
          error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') },
        });
        return;
      }
      res.json(preview);
    } catch (error) {
      log.error('Error getting system prompt:', error);
      res.status(500).json({
        error: { code: 'SYSTEM_PROMPT_ERROR', message: req.t!('project.error.systemPromptFailed') },
      });
    }
  },

  /**
   * GET /api/projects/:projectSlug/codex-instructions (Story 44.6)
   * Assembled + resolved preview of the Codex developer-instructions payload.
   * Codex counterpart of getSystemPrompt above — deliberately NO engineMode
   * lookup: the assembly is provider-fixed and orthogonal to the Claude
   * sdk/cli transmission axis.
   */
  async getCodexInstructions(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      if (!projectSlug) {
        res.status(400).json({
          error: { code: 'INVALID_REQUEST', message: req.t!('project.validation.slugRequired') },
        });
        return;
      }

      const preview = await buildInstructionsPreview(projectSlug, 'codex');
      if (!preview) {
        res.status(404).json({
          error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') },
        });
        return;
      }
      res.json(preview);
    } catch (error) {
      log.error('Error getting codex instructions:', error);
      res.status(500).json({
        error: { code: 'SYSTEM_PROMPT_ERROR', message: req.t!('project.error.systemPromptFailed') },
      });
    }
  },

  /**
   * POST /api/projects/:projectSlug/open-explorer
   * Open the project root directory in the system's default file explorer.
   * Only allowed from loopback (localhost) connections.
   */
  async openExplorer(req: Request, res: Response): Promise<void> {
    try {
      const clientIP = extractRequestIP(req);
      if (!isLoopbackIP(clientIP)) {
        res.status(403).json({
          error: { code: 'FORBIDDEN', message: req.t!('project.error.openExplorerLocalOnly') },
        });
        return;
      }

      const { projectSlug } = req.params;
      if (!projectSlug) {
        res.status(400).json({
          error: { code: 'INVALID_REQUEST', message: req.t!('project.validation.slugRequired') },
        });
        return;
      }

      const projectPath = await projectService.resolveProjectPath(projectSlug);
      if (!projectPath) {
        res.status(404).json({
          error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') },
        });
        return;
      }

      // Open file explorer with platform-specific command.
      // Use spawn with detached+unref so the child process doesn't block the server.
      // On Windows, use "cmd /c start" instead of "explorer" directly because:
      //   1. explorer.exe always returns exit code 1 even on success
      //   2. Windows foreground lock prevents background processes (Node.js) from
      //      bringing spawned windows to the front — "start" handles focus correctly
      //   3. The path never reaches cmd's command line (RU-09.1.1 v2 #13): cmd splits an
      //      unquoted `&`, `|`, `^`… into commands, so `D:\work\R&D` opened the wrong place
      //      and `x&calc` ran a program. It rides an environment variable expanded inside
      //      quotes — the expansion is not re-parsed for `%`, and a quoted `&` is literal (a
      //      Windows path cannot hold `"`). Verbatim arguments keep Node from re-quoting.
      const platform = process.platform;
      let cmd: string;
      let args: string[];
      let extra: { env?: NodeJS.ProcessEnv; windowsVerbatimArguments?: boolean } = {};
      if (platform === 'win32') {
        cmd = 'cmd';
        args = ['/d', '/s', '/c', `start "" "%${EXPLORER_TARGET_ENV}%"`];
        extra = {
          env: { ...process.env, [EXPLORER_TARGET_ENV]: projectPath.replace(/\//g, '\\') },
          windowsVerbatimArguments: true,
        };
      } else if (platform === 'darwin') {
        cmd = 'open';
        args = [projectPath];
      } else {
        cmd = 'xdg-open';
        args = [projectPath];
      }

      const child = spawn(cmd, args, { detached: true, stdio: 'ignore', ...extra });
      // Without an 'error' listener, an async spawn failure (ENOENT, EACCES,
      // Windows CreateProcess failure, antivirus block) bypasses try/catch and
      // crashes the server with an uncaughtException.
      child.on('error', (err) => {
        log.error('Failed to spawn file explorer', {
          cmd,
          args,
          platform,
          error: err,
        });
      });
      child.unref();
      res.json({ success: true });
    } catch (error) {
      log.error('Error opening explorer:', error);
      res.status(500).json({
        error: { code: 'OPEN_EXPLORER_ERROR', message: req.t!('project.error.openExplorerFailed') },
      });
    }
  },
};
