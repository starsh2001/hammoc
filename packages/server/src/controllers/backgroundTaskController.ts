/**
 * ISSUE-134 — REST surface for background work that outlived its turn.
 *
 * Three reads/actions over one session: what is still outstanding, what one task is
 * writing right now, and stop that one task. Thin — every judgment lives in
 * `backgroundTaskService`; this layer only validates path params (the same traversal
 * discipline every session route follows) and shapes the response.
 */

import { Request, Response } from 'express';

import { sessionService } from '../services/sessionService.js';
import { backgroundTaskService, isValidToolUseId } from '../services/backgroundTaskService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('backgroundTaskController');

function validParams(req: Request, res: Response, requireToolUseId: boolean): boolean {
  const { projectSlug, sessionId, toolUseId } = req.params;
  if (!sessionService.isValidPathParam(projectSlug) || !sessionService.isValidPathParam(sessionId)) {
    res.status(400).json({ error: { code: 'INVALID_PATH', message: 'Invalid project or session id' } });
    return false;
  }
  if (requireToolUseId && !isValidToolUseId(toolUseId)) {
    res.status(400).json({ error: { code: 'INVALID_TASK_ID', message: 'Invalid task id' } });
    return false;
  }
  return true;
}

export const backgroundTaskController = {
  /** GET /api/projects/:projectSlug/sessions/:sessionId/background-tasks */
  async list(req: Request, res: Response): Promise<void> {
    if (!validParams(req, res, false)) return;
    try {
      res.json(await backgroundTaskService.listTasks(req.params.projectSlug, req.params.sessionId));
    } catch (err) {
      log.warn(`background task list failed: ${err instanceof Error ? err.message : String(err)}`);
      res.status(500).json({ error: { code: 'BACKGROUND_TASK_LIST_ERROR', message: 'Failed to read background tasks' } });
    }
  },

  /** GET /api/projects/:projectSlug/sessions/:sessionId/background-tasks/:toolUseId/output */
  async output(req: Request, res: Response): Promise<void> {
    if (!validParams(req, res, true)) return;
    try {
      res.json(
        await backgroundTaskService.readOutput(
          req.params.projectSlug,
          req.params.sessionId,
          req.params.toolUseId,
        ),
      );
    } catch (err) {
      log.warn(`background task output failed: ${err instanceof Error ? err.message : String(err)}`);
      res.status(500).json({ error: { code: 'BACKGROUND_TASK_OUTPUT_ERROR', message: 'Failed to read task output' } });
    }
  },

  /** POST /api/projects/:projectSlug/sessions/:sessionId/background-tasks/:toolUseId/kill */
  async kill(req: Request, res: Response): Promise<void> {
    if (!validParams(req, res, true)) return;
    try {
      res.json(
        await backgroundTaskService.killTask(
          req.params.projectSlug,
          req.params.sessionId,
          req.params.toolUseId,
        ),
      );
    } catch (err) {
      log.warn(`background task kill failed: ${err instanceof Error ? err.message : String(err)}`);
      res.status(500).json({ error: { code: 'BACKGROUND_TASK_KILL_ERROR', message: 'Failed to stop task' } });
    }
  },
};
