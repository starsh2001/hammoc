/**
 * Disk-space status (2026-10-11).
 *
 * GET /disk-space — the volumes below the warning threshold and the effective
 * thresholds (`DiskSpaceStatus`). The app-wide banner reads it on load and on
 * every socket (re)connect; changes arrive as `disk:space-change` pushes.
 * Mounted under /api/system next to the browse routes; auth is automatic
 * (not in PUBLIC_ROUTES).
 */

import { Router } from 'express';
import { diskSpaceMonitor } from '../services/diskSpaceMonitor.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('diskSpaceRoute');
const router = Router();

router.get('/disk-space', async (_req, res) => {
  try {
    res.json(await diskSpaceMonitor.getStatus());
  } catch (err) {
    log.warn(`disk-space status failed: ${err instanceof Error ? err.message : String(err)}`);
    res.status(500).json({ error: 'disk-space status unavailable' });
  }
});

export default router;
