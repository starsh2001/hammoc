import { Router } from 'express';
import {
  getCliStatus,
  getCodexStatus,
  installCodex,
  getCodexModels,
  getCodexUsage,
  getCodexResetCredits,
  consumeCodexResetCredit,
} from '../controllers/cliController.js';
import { codexImageCleanupController } from '../controllers/codexImageCleanupController.js';

const router = Router();

/**
 * GET /api/cli-status
 * Returns CLI installation and authentication status
 */
router.get('/cli-status', getCliStatus);

/**
 * GET /api/codex-status
 * Returns Codex CLI installation and authentication status (Epic 41)
 */
router.get('/codex-status', getCodexStatus);

/**
 * POST /api/codex/install
 * Start (or join) the managed Codex install and answer at once with the status —
 * the large download (MANAGED_CODEX_DOWNLOAD_MB) is followed by polling GET /api/codex-status (Story BS-41)
 */
router.post('/codex/install', installCodex);

/**
 * GET /api/codex-models
 * Returns the Codex model catalog via live model/list (TTL-cached; Story 41.4)
 */
router.get('/codex-models', getCodexModels);

/**
 * GET /api/codex-usage
 * Live Codex usage/rate-limit read — always live, never cached (Story 44.5)
 */
router.get('/codex-usage', getCodexUsage);

/**
 * GET /api/codex-reset-credits
 * Live reset-credit stock read (ChatGPT backend, direct HTTP — the usage read's
 * app-server payload carries no credit block)
 */
router.get('/codex-reset-credits', getCodexResetCredits);

/**
 * POST /api/codex-reset-credits/consume
 * Spend one reset credit. POST because it mutates a spendable balance and must
 * never be reachable by navigation/prefetch.
 */
router.post('/codex-reset-credits/consume', consumeCodexResetCredit);

/**
 * ISSUE-196: Codex image cleanup — preview (read only), the round's state, start (background,
 * 202 with the first frame; 409 when blocked) and cancel.
 */
router.get('/codex/image-cleanup/preview', codexImageCleanupController.preview);
router.get('/codex/image-cleanup', codexImageCleanupController.state);
router.post('/codex/image-cleanup', codexImageCleanupController.start);
router.post('/codex/image-cleanup/cancel', codexImageCleanupController.cancel);

export default router;
