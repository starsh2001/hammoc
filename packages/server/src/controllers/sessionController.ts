/**
 * Session Controller
 * Handles session list and history endpoints
 * [Source: Story 3.3 - Task 3, Story 3.5 - Task 3]
 */

import { Request, Response } from 'express';
import { SESSION_ERRORS, SessionListResponse, DeleteSessionsBatchRequest, UpdateSessionNameRequest } from '@hammoc/shared';
import { sessionService } from '../services/sessionService.js';
import { projectService } from '../services/projectService.js';
import { exportSessionToMarkdown } from '../services/sessionExportService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('sessionController');
import { getActiveStreamStartTimes, getJoinedSessionIdsByProject, getActiveStreamMetaByProject, sessionHasPendingQuestion, isSessionStreaming, evictResidentEngine } from '../handlers/websocket.js';

/**
 * Sanitize a session name/id into a safe download filename stem (no path
 * separators or control chars, capped length).
 */
function sanitizeExportFilename(name: string): string {
  const cleaned = name.replace(/[/\\:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, '_').trim();
  return cleaned.slice(0, 80) || 'session';
}

/**
 * Build a Content-Disposition value that carries both an ASCII fallback and a
 * UTF-8 encoded filename (RFC 5987) so non-ASCII session names survive.
 */
function buildAttachmentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export const sessionController = {
  /**
   * GET /api/projects/:projectSlug/sessions
   * List all sessions for a project
   */
  async list(req: Request, res: Response): Promise<void> {
    const { projectSlug } = req.params;

    // Security validation: prevent path traversal
    if (!sessionService.isValidPathParam(projectSlug)) {
      res.status(SESSION_ERRORS.INVALID_PATH.httpStatus).json({
        error: {
          code: SESSION_ERRORS.INVALID_PATH.code,
          message: req.t!('session.error.invalidPath'),
        },
      });
      return;
    }

    try {
      const includeEmpty = req.query.includeEmpty === 'true';
      const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 0;
      const offset = req.query.offset ? Math.max(parseInt(req.query.offset as string, 10), 0) : 0;

      // Story 23.1: Extract and sanitize search parameters
      let query = typeof req.query.query === 'string' ? req.query.query.trim() : undefined;
      if (query && query.length > 200) query = query.slice(0, 200);
      if (query === '') query = undefined;
      const searchContent = req.query.searchContent === 'true';

      // Load session names BEFORE calling service (needed for search)
      const sessionNames = await projectService.readSessionNamesBySlug(projectSlug);

      // Snapshot running streams up front — the service pins their sort/display
      // timestamp to "now" so a mid-turn fetch doesn't rank them by the stale
      // index entry from their previous turn.
      const activeStartTimes = getActiveStreamStartTimes();

      const result = await sessionService.listSessionsBySlug(projectSlug, {
        includeEmpty,
        limit: limit > 0 ? limit : 0,
        offset,
        query,
        searchContent,
        sessionNames,
        activeStreamStartTimes: activeStartTimes,
      });

      // AC 6: Return 404 for non-existent project
      if (result === null) {
        res.status(SESSION_ERRORS.PROJECT_NOT_FOUND.httpStatus).json({
          error: {
            code: SESSION_ERRORS.PROJECT_NOT_FOUND.code,
            message: req.t!('session.error.projectNotFound'),
          },
        });
        return;
      }

      // Note: Empty array is a valid response (project exists but no sessions)
      // Mark sessions that have an active background stream + merge session names
      const activeIds = new Set(activeStartTimes.keys());
      const joinedIds = getJoinedSessionIdsByProject(projectSlug);
      const activeMeta = getActiveStreamMetaByProject(projectSlug);
      const promptById = new Map(activeMeta.map(m => [m.sessionId, m.firstPrompt]));
      const sessions = result.sessions;
      const total = result.total;

      // Merge file-less sessions that have no JSONL on disk yet.
      // Only include on the first page (offset=0) and exclude from total/hasMore
      // so pagination math stays consistent across pages.
      //
      // The candidate set is the UNION of (a) sessions a socket is currently viewing
      // and (b) running background streams for this project. (b) is essential: a
      // background stream outlives the client leaving the session view, so without it
      // a session started and immediately navigated-away-from disappears from the list
      // until its JSONL file appears — a window that is ~instant in SDK mode but several
      // seconds in CLI mode, where claude's interactive TUI must boot before the first
      // line is written. The captured firstPrompt gives that waiting row a real preview.
      const waitingSessions: SessionListResponse['sessions'] = [];
      if (offset === 0) {
        const now = new Date().toISOString();
        const candidateIds = new Set<string>([...joinedIds, ...activeMeta.map(m => m.sessionId)]);
        for (const id of candidateIds) {
          if (!sessionService.sessionFileExists(projectSlug, id)) {
            const rawPrompt = promptById.get(id) ?? '';
            waitingSessions.push({
              sessionId: id,
              firstPrompt: rawPrompt ? sessionService.truncateFirstPrompt(rawPrompt) : '',
              messageCount: 0,
              created: now,
              modified: now,
              isWaiting: true,
              ...(activeIds.has(id) && { isStreaming: true }),
              ...(sessionHasPendingQuestion(id) && { hasPendingQuestion: true }),
              ...(sessionNames[id] && { name: sessionNames[id] }),
            });
          }
        }
      }

      // isWaiting: socket-connected and not streaming (applies to all sessions)
      // isStreaming: active stream running (takes priority over isWaiting visually)
      const response: SessionListResponse = {
        sessions: [
          ...waitingSessions,
          ...sessions.map(s => ({
            ...s,
            ...(activeIds.has(s.sessionId) && { isStreaming: true }),
            ...(joinedIds.has(s.sessionId) && !activeIds.has(s.sessionId) && { isWaiting: true }),
            ...(sessionHasPendingQuestion(s.sessionId) && { hasPendingQuestion: true }),
            ...(sessionNames[s.sessionId] && { name: sessionNames[s.sessionId] }),
          })),
        ],
        total,
        hasMore: limit > 0 ? (offset + sessions.length) < total : false,
      };
      res.json(response);
    } catch {
      res.status(SESSION_ERRORS.SESSION_LIST_ERROR.httpStatus).json({
        error: {
          code: SESSION_ERRORS.SESSION_LIST_ERROR.code,
          message: req.t!('session.error.listError'),
        },
      });
    }
  },

  /**
   * DELETE /api/projects/:projectSlug/sessions/:sessionId
   * Delete a single session
   */
  async delete(req: Request, res: Response): Promise<void> {
    const { projectSlug, sessionId } = req.params;

    if (!sessionService.isValidPathParam(projectSlug) || !sessionService.isValidPathParam(sessionId)) {
      res.status(SESSION_ERRORS.INVALID_PATH.httpStatus).json({
        error: {
          code: SESSION_ERRORS.INVALID_PATH.code,
          message: req.t!('session.error.invalidPath'),
        },
      });
      return;
    }

    if (isSessionStreaming(sessionId)) {
      res.status(SESSION_ERRORS.SESSION_STREAMING.httpStatus).json({
        error: {
          code: SESSION_ERRORS.SESSION_STREAMING.code,
          message: req.t!('session.error.streamingDelete'),
        },
      });
      return;
    }

    try {
      // A resident SDK engine parked on this session holds a live process +
      // control channel — deleting the session must release it now, not leave
      // it lingering until the idle sweep.
      await evictResidentEngine(sessionId);
      await sessionService.deleteSession(projectSlug, sessionId);
      res.json({ success: true });
    } catch {
      res.status(SESSION_ERRORS.SESSION_DELETE_ERROR.httpStatus).json({
        error: {
          code: SESSION_ERRORS.SESSION_DELETE_ERROR.code,
          message: req.t!('session.error.deleteError'),
        },
      });
    }
  },

  /**
   * POST /api/projects/:projectSlug/sessions/delete-batch
   * Delete multiple sessions at once
   */
  async deleteBatch(req: Request, res: Response): Promise<void> {
    const { projectSlug } = req.params;
    const { sessionIds } = req.body as DeleteSessionsBatchRequest;

    if (!sessionService.isValidPathParam(projectSlug)) {
      res.status(SESSION_ERRORS.INVALID_PATH.httpStatus).json({
        error: {
          code: SESSION_ERRORS.INVALID_PATH.code,
          message: req.t!('session.error.invalidPath'),
        },
      });
      return;
    }

    if (!sessionIds || !Array.isArray(sessionIds) || sessionIds.length === 0) {
      res.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: req.t!('session.validation.deleteIdsRequired'),
        },
      });
      return;
    }

    const safeToDel = sessionIds.filter((id) => !isSessionStreaming(id));
    if (safeToDel.length === 0) {
      res.status(SESSION_ERRORS.SESSION_STREAMING.httpStatus).json({
        error: {
          code: SESSION_ERRORS.SESSION_STREAMING.code,
          message: req.t!('session.error.streamingDelete'),
        },
      });
      return;
    }

    try {
      // Release any resident engines parked on the sessions being deleted.
      for (const id of safeToDel) {
        await evictResidentEngine(id);
      }
      const result = await sessionService.deleteSessions(projectSlug, safeToDel);
      res.json(result);
    } catch {
      res.status(SESSION_ERRORS.SESSION_DELETE_ERROR.httpStatus).json({
        error: {
          code: SESSION_ERRORS.SESSION_DELETE_ERROR.code,
          message: req.t!('session.error.deleteError'),
        },
      });
    }
  },

  /**
   * PATCH /api/projects/:projectSlug/sessions/:sessionId/name
   * Update or remove a session's custom name
   */
  async updateName(req: Request, res: Response): Promise<void> {
    const { projectSlug, sessionId } = req.params;

    if (!sessionService.isValidPathParam(projectSlug) || !sessionService.isValidPathParam(sessionId)) {
      res.status(SESSION_ERRORS.INVALID_PATH.httpStatus).json({
        error: {
          code: SESSION_ERRORS.INVALID_PATH.code,
          message: req.t!('session.error.invalidPath'),
        },
      });
      return;
    }

    try {
      const { name } = req.body as UpdateSessionNameRequest;
      const trimmedName = typeof name === 'string' ? name.trim() : null;
      const updatedName = await projectService.updateSessionName(
        projectSlug,
        sessionId,
        trimmedName || null,
      );
      res.json({ sessionId, name: updatedName });
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({
          error: { code: 'PROJECT_NOT_FOUND', message: req.t!('session.error.projectNotFound') },
        });
        return;
      }
      res.status(500).json({
        error: { code: 'SESSION_NAME_UPDATE_ERROR', message: req.t!('session.error.saveNameFailed') },
      });
    }
  },

  /**
   * POST /api/projects/:projectSlug/sessions/cleanup-phantom
   * Delete phantom sessions (JSONL files with only metadata, no conversation messages)
   */
  async cleanupPhantom(req: Request, res: Response): Promise<void> {
    const { projectSlug } = req.params;

    if (!sessionService.isValidPathParam(projectSlug)) {
      res.status(SESSION_ERRORS.INVALID_PATH.httpStatus).json({
        error: {
          code: SESSION_ERRORS.INVALID_PATH.code,
          message: req.t!('session.error.invalidPath'),
        },
      });
      return;
    }

    try {
      const deleted = await sessionService.cleanupPhantomSessions(projectSlug);
      log.info(`Phantom session cleanup: project=${projectSlug}, deleted=${deleted}`);
      res.json({ deleted });
    } catch {
      res.status(500).json({
        error: {
          code: 'CLEANUP_ERROR',
          message: req.t!('session.error.cleanupError', { defaultValue: 'Failed to clean up phantom sessions' }),
        },
      });
    }
  },

  /**
   * GET /api/projects/:projectSlug/sessions/:sessionId/export
   * Export a full session (all branches) as a Markdown download.
   */
  async export(req: Request, res: Response): Promise<void> {
    const { projectSlug, sessionId } = req.params;

    if (!sessionService.isValidPathParam(projectSlug) || !sessionService.isValidPathParam(sessionId)) {
      res.status(SESSION_ERRORS.INVALID_PATH.httpStatus).json({
        error: {
          code: SESSION_ERRORS.INVALID_PATH.code,
          message: req.t!('session.error.invalidPath'),
        },
      });
      return;
    }

    try {
      const sessionNames = await projectService.readSessionNamesBySlug(projectSlug);
      const sessionName = sessionNames[sessionId] ?? null;

      const markdown = await exportSessionToMarkdown(projectSlug, sessionId, { sessionName });

      if (markdown === null) {
        res.status(SESSION_ERRORS.SESSION_NOT_FOUND.httpStatus).json({
          error: {
            code: SESSION_ERRORS.SESSION_NOT_FOUND.code,
            message: req.t!('session.error.notFound', { defaultValue: 'Session not found' }),
          },
        });
        return;
      }

      const filename = `${sanitizeExportFilename(sessionName || sessionId)}.md`;
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', buildAttachmentDisposition(filename));
      res.send(markdown);
    } catch (err) {
      log.error(`Session export failed: project=${projectSlug}, session=${sessionId}`, err);
      res.status(SESSION_ERRORS.SESSION_PARSE_ERROR.httpStatus).json({
        error: {
          code: 'SESSION_EXPORT_ERROR',
          message: req.t!('session.error.exportError', { defaultValue: 'Failed to export session' }),
        },
      });
    }
  },
};
