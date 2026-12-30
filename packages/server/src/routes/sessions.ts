/**
 * Sessions Routes
 * Project session list and history endpoints
 * [Source: Story 3.3 - Task 4, Story 3.5 - Task 3]
 */

import { Router, Request, Response } from 'express';
import { sessionController } from '../controllers/sessionController.js';
import { backgroundTaskController } from '../controllers/backgroundTaskController.js';
import { projectService } from '../services/projectService.js';
import { freeTextJsonParser } from '../middleware/jsonBody.js';

const router = Router();

// GET /api/projects/:projectSlug/sessions - List sessions for a project
router.get('/:projectSlug/sessions', sessionController.list);

// POST /api/projects/:projectSlug/sessions/delete-batch - Batch delete sessions
router.post('/:projectSlug/sessions/delete-batch', sessionController.deleteBatch);

// POST /api/projects/:projectSlug/sessions/read-all - Clear every unread mark
router.post('/:projectSlug/sessions/read-all', sessionController.markAllRead);

// POST /api/projects/:projectSlug/sessions/kick-all-viewers - Kick viewers from every session
router.post('/:projectSlug/sessions/kick-all-viewers', sessionController.kickAllViewers);

// POST /api/projects/:projectSlug/sessions/:sessionId/kick-viewers - Kick viewers from one session
router.post('/:projectSlug/sessions/:sessionId/kick-viewers', sessionController.kickViewers);

// POST /api/projects/:projectSlug/sessions/:sessionId/engine/mcp-reload - Attach newly configured MCP servers to the running engine (ISSUE-192)
router.post('/:projectSlug/sessions/:sessionId/engine/mcp-reload', sessionController.reloadMcp);

// POST /api/projects/:projectSlug/sessions/:sessionId/engine/restart - Restart the conversation's engine (ISSUE-192)
router.post('/:projectSlug/sessions/:sessionId/engine/restart', sessionController.restartEngine);

// POST /api/projects/:projectSlug/sessions/cleanup-phantom - Delete phantom sessions
router.post('/:projectSlug/sessions/cleanup-phantom', sessionController.cleanupPhantom);

// DELETE /api/projects/:projectSlug/sessions/:sessionId - Delete a session
router.delete('/:projectSlug/sessions/:sessionId', sessionController.delete);

// GET /api/projects/:projectSlug/sessions/:sessionId/export - Export full session (all branches) as Markdown
router.get('/:projectSlug/sessions/:sessionId/export', sessionController.export);

// PATCH /api/projects/:projectSlug/sessions/:sessionId/name - Update session name
router.patch('/:projectSlug/sessions/:sessionId/name', sessionController.updateName);

// PATCH /api/projects/:projectSlug/sessions/:sessionId/pin - Pin/unpin session
router.patch('/:projectSlug/sessions/:sessionId/pin', sessionController.updatePin);

// PUT /api/projects/:projectSlug/sessions/:sessionId/origin - Record the dashboard action that started it
router.put('/:projectSlug/sessions/:sessionId/origin', sessionController.recordOrigin);

// DELETE /api/projects/:projectSlug/sessions/:sessionId/origin - Stop tracking it on the dashboard
router.delete('/:projectSlug/sessions/:sessionId/origin', sessionController.forgetOrigin);

// GET /api/projects/:projectSlug/session-origins - Dashboard-started conversations and their live state
router.get('/:projectSlug/session-origins', sessionController.listOrigins);

// ISSUE-134: background work that outlived its turn
// GET  …/background-tasks                          - outstanding tasks + liveness
// GET  …/background-tasks/:toolUseId/output        - tail of one task's output file
// POST …/background-tasks/:toolUseId/kill          - stop one task's process tree
router.get('/:projectSlug/sessions/:sessionId/background-tasks', backgroundTaskController.list);
router.get('/:projectSlug/sessions/:sessionId/background-tasks/:toolUseId/output', backgroundTaskController.output);
router.post('/:projectSlug/sessions/:sessionId/background-tasks/:toolUseId/kill', backgroundTaskController.kill);

// GET /api/projects/:projectSlug/sessions/:sessionId/prompt-history
router.get('/:projectSlug/sessions/:sessionId/prompt-history', async (req: Request, res: Response) => {
  try {
    const data = await projectService.readPromptHistoryBySlug(req.params.projectSlug, req.params.sessionId);
    res.json(data);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'PROJECT_NOT_FOUND' || code === 'INVALID_SESSION_ID') {
      res.status(code === 'PROJECT_NOT_FOUND' ? 404 : 400).json({ error: { code, message: code === 'PROJECT_NOT_FOUND' ? 'Project not found' : 'Invalid session ID' } });
      return;
    }
    res.status(500).json({ error: { code: 'PROMPT_HISTORY_READ_ERROR', message: 'Failed to read prompt history' } });
  }
});

// PUT /api/projects/:projectSlug/sessions/:sessionId/prompt-history
router.put('/:projectSlug/sessions/:sessionId/prompt-history', freeTextJsonParser, async (req: Request, res: Response) => {
  try {
    await projectService.writePromptHistoryBySlug(req.params.projectSlug, req.params.sessionId, req.body);
    res.json({ ok: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'INVALID_SESSION_ID') {
      res.status(400).json({ error: { code, message: 'Invalid session ID' } });
      return;
    }
    if (code === 'PROJECT_NOT_FOUND') {
      res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: 'Project not found' } });
      return;
    }
    res.status(500).json({ error: { code: 'PROMPT_HISTORY_WRITE_ERROR', message: 'Failed to write prompt history' } });
  }
});

export default router;
