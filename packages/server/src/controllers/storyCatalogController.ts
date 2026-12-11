/**
 * Story Catalog Controller — extract story numbers from a BMad project's PRD
 * shards and story files.
 *
 * Story 55.5 migration: this is the former queue-template `extractStories`
 * handler (Story 15.5), moved out of the retiring queue namespace because its
 * current consumer is the runner story launcher (Story 55.2). Story 61.13 moved
 * the extraction into storyCatalogService (shared with the methodology tools).
 */

import type { Request, Response } from 'express';
import { projectService } from '../services/projectService.js';
import { buildStoryCatalog } from '../services/storyCatalogService.js';

/**
 * Extract story numbers from PRD content and brownfield story files.
 * GET /:projectSlug/story-catalog
 */
export async function getStoryCatalog(req: Request, res: Response): Promise<void> {
  let projectRoot: string;
  try {
    projectRoot = await projectService.resolveOriginalPath(req.params.projectSlug);
  } catch (err) {
    // An unknown slug is the CLIENT's error, not the server's — mirror the
    // sibling bmadStatusController's 404 split.
    if ((err as NodeJS.ErrnoException).code === 'PROJECT_NOT_FOUND') {
      res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
      return;
    }
    res.status(500).json({ error: { code: 'PROJECT_PATH_FAILED', message: req.t!('storyCatalog.error.projectPathFailed') } });
    return;
  }

  // Failures use the shared `{ error: { code, message } }` body so the client's API layer
  // passes the localized sentence through — a bare string body reached no screen (RU-15.2
  // verify12 new-A). The no-PRD answer stays a 200: the catalog was read and is empty.
  const catalog = await buildStoryCatalog(projectRoot);
  if (catalog.kind === 'not-bmad') {
    res.status(404).json({ error: { code: 'BMAD_CONFIG_NOT_FOUND', message: req.t!('storyCatalog.error.bmadConfigNotFound') } });
    return;
  }
  if (catalog.kind === 'config-unreadable') {
    // The file is there — say it could not be read, not that it is missing. Same status the
    // BMad dashboard gives an unparseable core-config (BMAD_STATUS_ERRORS.CONFIG_PARSE_ERROR).
    res.status(500).json({
      error: {
        code: 'CONFIG_UNREADABLE',
        message: req.t!('storyCatalog.error.configUnreadable', { reason: catalog.reason }),
      },
    });
    return;
  }
  if (catalog.kind === 'no-prd') {
    res.status(200).json({ stories: [], error: req.t!('storyCatalog.error.prdNotFound') });
    return;
  }
  res.status(200).json({ stories: catalog.stories });
}
