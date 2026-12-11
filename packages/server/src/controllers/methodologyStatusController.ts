import { Request, Response } from 'express';
import { BMAD_STATUS_ERRORS, type GrovespecReviewEvidence, type WeavedocRuntimeRefused } from '@hammoc/shared';
import { projectService } from '../services/projectService.js';
import { grovespecReviewEvidenceService } from '../services/grovespecReviewEvidenceService.js';
import { weavedocStatusService } from '../services/weavedocStatusService.js';
import { readWeavedocMaterialFragments, searchWeavedoc } from '../services/weavedocRuntimeReader.js';
import { resolveMethodology } from '../services/methodologyRegistry.js';
import { buildMethodologyStatus } from '../services/methodologyStatusProvider.js';
// side-effect: registers the bmad methodology-status provider. In production the
// legacy /bmad-status route chain already imports this module, but Story 43.3
// retires that route/hook — this bare import keeps the provider registered so the
// dispatch seam does not silently die once the unified endpoint is the only path.
import '../services/bmadStatusService.js';
// side-effect: registers the grovespec methodology-status provider (Story 42.1)
import '../services/grovespecStatusService.js';
// side-effect: registers the weavedoc methodology-status provider (Story 45.1)
import '../services/weavedocStatusService.js';

export const methodologyStatusController = {
  /**
   * GET /api/projects/:projectSlug/methodology-status
   *
   * Resolves the project's active methodology server-side (Story 43.1) and
   * returns the discriminated `{ methodology, status }` envelope. `'none'` and
   * unregistered methodologies are NOT errors — they return 200 with
   * `status: null`. Provider failures map to HTTP errors mirroring the legacy
   * bmad-status controller.
   */
  async getMethodologyStatus(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      if (!projectSlug) {
        res
          .status(400)
          .json({ error: { code: 'INVALID_REQUEST', message: req.t!('project.validation.slugRequired') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const settings = await projectService.readProjectSettings(projectRoot);
      const methodology = await resolveMethodology(projectRoot, settings);
      const envelope = await buildMethodologyStatus(projectRoot, methodology);
      res.json(envelope);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res
          .status(404)
          .json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === BMAD_STATUS_ERRORS.NOT_BMAD_PROJECT.code) {
        res.status(BMAD_STATUS_ERRORS.NOT_BMAD_PROJECT.httpStatus).json({
          error: {
            code: BMAD_STATUS_ERRORS.NOT_BMAD_PROJECT.code,
            message: req.t!('bmadStatus.error.notBmadProject'),
          },
        });
        return;
      }
      if (nodeError.code === BMAD_STATUS_ERRORS.CONFIG_PARSE_ERROR.code) {
        res.status(BMAD_STATUS_ERRORS.CONFIG_PARSE_ERROR.httpStatus).json({
          error: {
            code: BMAD_STATUS_ERRORS.CONFIG_PARSE_ERROR.code,
            message: req.t!('bmadStatus.error.configParseError'),
          },
        });
        return;
      }
      res.status(BMAD_STATUS_ERRORS.SCAN_ERROR.httpStatus).json({
        error: {
          code: BMAD_STATUS_ERRORS.SCAN_ERROR.code,
          message: req.t!('bmadStatus.error.scanError'),
        },
      });
    }
  },

  /**
   * GET /api/projects/:projectSlug/grovespec/review-evidence/:nodeId (Story BS-43)
   *
   * Only an unknown project is an HTTP error (404). Every expected failure —
   * a bad node id, a non-GroveSpec project, a missing record, an unresolvable
   * commit, git missing — is 200 with a `reason`, so the client renders the
   * reason inside the evidence block instead of failing the detail view.
   */
  async getGrovespecReviewEvidence(req: Request, res: Response): Promise<void> {
    const { projectSlug, nodeId } = req.params;
    let projectRoot: string;
    try {
      projectRoot = await projectService.resolveOriginalPath(projectSlug);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'PROJECT_NOT_FOUND') {
        res
          .status(404)
          .json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: String((error as Error)?.message ?? error) } });
      return;
    }
    try {
      const settings = await projectService.readProjectSettings(projectRoot);
      const methodology = await resolveMethodology(projectRoot, settings);
      if (methodology !== 'grovespec') {
        const answer: GrovespecReviewEvidence = {
          nodeId, reason: 'not-grovespec', previousCycleSeal: false, head: null, test: null,
        };
        res.json(answer);
        return;
      }
      res.json(await grovespecReviewEvidenceService.getEvidence(projectRoot, nodeId));
    } catch (error) {
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: String((error as Error)?.message ?? error) } });
    }
  },

  /**
   * GET /api/projects/:projectSlug/weavedoc/search?q= (WeaveDoc 0.11.0)
   *
   * One search over cards and the materials' own lines — the bundled runtime's
   * protocol-1 packet, lexical only. On demand, never polled. As with review
   * evidence, only an unknown project is an HTTP error; every expected refusal
   * is 200 with a `reason` the card renders.
   */
  async searchWeavedoc(req: Request, res: Response): Promise<void> {
    await answerWeavedocRuntime(req, res, (projectRoot) =>
      searchWeavedoc(projectRoot, typeof req.query.q === 'string' ? req.query.q : ''),
    );
  },

  /**
   * GET /api/projects/:projectSlug/weavedoc/materials/:materialId/fragments
   *
   * One material's fragments as the runtime cuts them now, each with its
   * current effect — the drill-down's "search fragments" step. Fragments are
   * computed, never stored, so this is the only place they exist.
   */
  async getWeavedocMaterialFragments(req: Request, res: Response): Promise<void> {
    await answerWeavedocRuntime(req, res, (projectRoot) =>
      readWeavedocMaterialFragments(projectRoot, req.params.materialId ?? ''),
    );
  },
};

/** The shared door for on-demand WeaveDoc runtime reads: project, methodology, mine access, then the read. */
async function answerWeavedocRuntime(
  req: Request,
  res: Response,
  read: (projectRoot: string) => Promise<unknown>,
): Promise<void> {
  let projectRoot: string;
  try {
    projectRoot = await projectService.resolveOriginalPath(req.params.projectSlug);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'PROJECT_NOT_FOUND') {
      res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
      return;
    }
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: String((error as Error)?.message ?? error) } });
    return;
  }
  try {
    const settings = await projectService.readProjectSettings(projectRoot);
    if ((await resolveMethodology(projectRoot, settings)) !== 'weavedoc') {
      const refused: WeavedocRuntimeRefused = { ok: false, reason: 'not-weavedoc' };
      res.json(refused);
      return;
    }
    const access = await weavedocStatusService.runtimeAccess(projectRoot);
    if (!access.ok) {
      const refused: WeavedocRuntimeRefused = { ok: false, reason: access.reason };
      res.json(refused);
      return;
    }
    res.json(await read(projectRoot));
  } catch (error) {
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: String((error as Error)?.message ?? error) } });
  }
}
