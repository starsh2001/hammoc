/**
 * Projects Routes
 * Project list endpoints
 * [Source: Story 3.1 - Task 4]
 * [Extended: Story 3.6 - Task 3: Project creation routes]
 */

import { Router } from 'express';
import { projectController } from '../controllers/projectController.js';
import { guardedExternalChangeController } from '../controllers/guardedExternalChangeController.js';
import { projectRelocationController } from '../controllers/projectRelocationController.js';
import { projectArchiveController } from '../controllers/projectArchiveController.js';

const router = Router();

// GET /api/projects - List all projects
router.get('/', projectController.list);

// POST /api/projects - Create new project
router.post('/', projectController.create);

// GET /api/projects/bmad-versions - List available BMad method versions
router.get('/bmad-versions', projectController.bmadVersions);

// GET /api/projects/methodology-bundles - List installable methodologies + versions (Story 43.4)
// Registered before /:projectSlug routes so the literal path is not shadowed by the slug param.
router.get('/methodology-bundles', projectController.methodologyBundles);

// POST /api/projects/:projectSlug/setup-bmad - Setup BMad for existing project
router.post('/:projectSlug/setup-bmad', projectController.setupBmad);

// POST /api/projects/:projectSlug/setup-methodology - Install a methodology into existing project (Story 43.4)
router.post('/:projectSlug/setup-methodology', projectController.setupMethodology);

// POST /api/projects/:projectSlug/grovespec-upgrade - Move the project onto a newer bundled GroveSpec (Story BS-52)
router.post('/:projectSlug/grovespec-upgrade', projectController.upgradeGrovespec);

// POST /api/projects/:projectSlug/weavedoc-upgrade - Move the project onto a newer bundled WeaveDoc, a schema-3 mine onto schema 4 (Story BS-54)
router.post('/:projectSlug/weavedoc-upgrade', projectController.upgradeWeavedoc);

// GET /api/projects/:projectSlug/methodology-transition/preview?target=<m> - Transition file-picker preview (Story 43.5)
router.get('/:projectSlug/methodology-transition/preview', projectController.transitionPreview);

// POST /api/projects/:projectSlug/transition-methodology - Switch active methodology + archive outgoing files (Story 43.5)
router.post('/:projectSlug/transition-methodology', projectController.transitionMethodology);

// Story BS-35: POST /api/projects/:projectSlug/relocate/plan - Preview a move (no side effects)
router.post('/:projectSlug/relocate/plan', projectRelocationController.plan);

// Story BS-35: POST /api/projects/:projectSlug/relocate - Move the project (answers before the move runs)
router.post('/:projectSlug/relocate', projectRelocationController.apply);

// ISSUE-195: GET /api/projects/:projectSlug/archive/preview - What archiving would take (no side effects)
router.get('/:projectSlug/archive/preview', projectArchiveController.preview);

// ISSUE-195: POST /api/projects/:projectSlug/archive - Pack the project into one file, then remove the originals
router.post('/:projectSlug/archive', projectArchiveController.archive);

// DELETE /api/projects/:projectSlug - Delete a project
router.delete('/:projectSlug', projectController.delete);

// GET /api/projects/:projectSlug/settings - Get project settings with effective values
router.get('/:projectSlug/settings', projectController.getSettings);

// PATCH /api/projects/:projectSlug/settings - Update project settings
router.patch('/:projectSlug/settings', projectController.updateSettings);

// Story 62.2: a person's accept / discard of protected values changed outside Hammoc
router.post('/:projectSlug/settings/external-change', guardedExternalChangeController.resolveSettings);
router.get('/:projectSlug/sessions/:sessionId/permission-external-change', guardedExternalChangeController.readSessionPermission);
router.post('/:projectSlug/sessions/:sessionId/permission-external-change', guardedExternalChangeController.resolveSessionPermission);

// GET /api/projects/:projectSlug/system-prompt - Get default system prompt
router.get('/:projectSlug/system-prompt', projectController.getSystemPrompt);

// GET /api/projects/:projectSlug/codex-instructions - Codex instructions preview (Story 44.6)
router.get('/:projectSlug/codex-instructions', projectController.getCodexInstructions);

// POST /api/projects/:projectSlug/open-explorer - Open project in system file explorer (localhost only)
router.post('/:projectSlug/open-explorer', projectController.openExplorer);

// POST /api/projects/validate-path - Validate directory path
router.post('/validate-path', projectController.validatePath);

export default router;
