/**
 * Dashboard Controller
 * Handles dashboard status requests.
 * [Source: Story 20.1 - Task 3]
 */

import { Request, Response } from 'express';
import { dashboardService } from '../services/dashboardService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('dashboardController');

export const dashboardController = {
  async getStatus(req: Request, res: Response): Promise<void> {
    try {
      const status = await dashboardService.getStatus();
      // RU-09.1.2 v2 #39: a 1.9.0 screen left open across the upgrade (a tab, an installed PWA)
      // still draws this row and throws on a missing `queueStatus`; 'idle' is the value its badge
      // draws nothing for. Added at the two exits to a screen (here and the socket broadcast), not
      // in the service — the MCP status tool returns the service's rows as they are. Remove once
      // 1.9.0 screens are gone — not in 2.1.0: an install can jump from 1.9.0 straight to it.
      res.json({ ...status, projects: status.projects.map((p) => ({ ...p, queueStatus: 'idle' })) });
    } catch (error) {
      log.error('Failed to get dashboard status:', error);
      res.status(500).json({
        error: { code: 'DASHBOARD_ERROR', message: req.t!('dashboard.error.statusFailed') },
      });
    }
  },
};
