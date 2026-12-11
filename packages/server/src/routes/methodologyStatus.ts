import { Router } from 'express';
import { methodologyStatusController } from '../controllers/methodologyStatusController.js';

const router = Router();

// Unified methodology status (Epic 43, Story 43.2)
router.get('/:projectSlug/methodology-status', methodologyStatusController.getMethodologyStatus);
// On-demand GroveSpec review evidence (Story BS-43) — never polled
router.get('/:projectSlug/grovespec/review-evidence/:nodeId', methodologyStatusController.getGrovespecReviewEvidence);
// On-demand WeaveDoc runtime reads (WeaveDoc 0.11.0) — search packet and a material's fragments, never polled
router.get('/:projectSlug/weavedoc/search', methodologyStatusController.searchWeavedoc);
router.get(
  '/:projectSlug/weavedoc/materials/:materialId/fragments',
  methodologyStatusController.getWeavedocMaterialFragments,
);

export default router;
