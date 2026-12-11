/**
 * Script-runner routes that span every project — mounted at `/api/runner`
 * (the per-project hub lives under `/api/projects/:projectSlug/runner`, see
 * scriptRunner.ts). Auth comes from the global middleware.
 */
import { Router } from 'express';
import { scriptRunnerController } from '../controllers/scriptRunnerController.js';

const router = Router();

// Hami's runs page (2026-10-21): stopped, running and recently ended runs, all projects.
router.get('/runs', scriptRunnerController.listRuns);

export default router;
