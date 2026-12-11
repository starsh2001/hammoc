/**
 * Story 54.3: Script-runner hub routes — mounted at `/api/projects`, own
 * segment `/:projectSlug/runner/...` (no clash with the other project-scoped
 * routers). Auth comes from the global middleware.
 *
 * Route ordering: literal segments (`/dry-run`, `/restore-failures`,
 * `/scripts`) are distinct from `/instances/:instanceId`, so no shadowing.
 */
import { Router } from 'express';
import { scriptRunnerController } from '../controllers/scriptRunnerController.js';
import { freeTextJsonParser } from '../middleware/jsonBody.js';

const router = Router();

// Routes carrying a script source (save, ad-hoc run, dry-run) size their own body with
// freeTextJsonParser (middleware/jsonBody.ts); the rest keep the app's global parser.
router.get('/:projectSlug/runner/instances', scriptRunnerController.listInstances);
router.get('/:projectSlug/runner/last-logs', scriptRunnerController.lastLogs);
router.post('/:projectSlug/runner/instances', freeTextJsonParser, scriptRunnerController.createInstance);
router.get('/:projectSlug/runner/instances/:instanceId', scriptRunnerController.getInstance);
router.get('/:projectSlug/runner/instances/:instanceId/source', scriptRunnerController.getInstanceSource);
router.post('/:projectSlug/runner/instances/:instanceId/pause', scriptRunnerController.pause);
router.post('/:projectSlug/runner/instances/:instanceId/resume', scriptRunnerController.resume);
router.post('/:projectSlug/runner/instances/:instanceId/abort', scriptRunnerController.abort);
router.delete('/:projectSlug/runner/instances/:instanceId', scriptRunnerController.deleteInstance);
router.post('/:projectSlug/runner/instances/:instanceId/release-session', scriptRunnerController.releaseSession);

router.post('/:projectSlug/runner/dry-run', freeTextJsonParser, scriptRunnerController.dryRun);
router.post('/:projectSlug/runner/restore-failures/:instanceId/release', scriptRunnerController.releaseRestoreFailure);

router.get('/:projectSlug/runner/scripts', scriptRunnerController.listScripts);
router.post('/:projectSlug/runner/scripts', freeTextJsonParser, scriptRunnerController.createScript);
router.get('/:projectSlug/runner/scripts/:name', scriptRunnerController.readScript);
router.put('/:projectSlug/runner/scripts/:name', freeTextJsonParser, scriptRunnerController.updateScript);
router.delete('/:projectSlug/runner/scripts/:name', scriptRunnerController.deleteScript);

export default router;
