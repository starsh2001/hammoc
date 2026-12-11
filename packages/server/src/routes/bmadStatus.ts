import { Router } from 'express';
import { bmadStatusController } from '../controllers/bmadStatusController.js';
import { getStoryCatalog } from '../controllers/storyCatalogController.js';

const router = Router();

// BMad Dashboard Status (Story 12.1)
router.get('/:projectSlug/bmad-status', bmadStatusController.getBmadStatus);

// Story catalog (Story 55.5 — migrated from the retired queue namespace;
// consumed by the runner story launcher, Story 55.2)
router.get('/:projectSlug/story-catalog', getStoryCatalog);

export default router;
