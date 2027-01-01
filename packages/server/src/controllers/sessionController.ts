/**
 * Session Controller
 * Handles session list and history endpoints
 * [Source: Story 3.3 - Task 3, Story 3.5 - Task 3]
 */

import { Request, Response } from 'express';
import {
  SESSION_ERRORS,
  SessionListResponse,
  DeleteSessionsBatchRequest,
  DeleteSessionsBatchResponse,
  UpdateSessionNameRequest,
  UpdateSessionPinRequest,
  type RecordSessionOriginRequest,
  type SessionOriginEntry,
  type SessionOriginListResponse,
  type SessionMcpReloadResponse,
  type SessionEngineRestartResponse,
} from '@hammoc/shared';
import { sessionService } from '../services/sessionService.js';
import { backgroundTaskService } from '../services/backgroundTaskService.js';
import { projectService } from '../services/projectService.js';
import {
  cleanupPhantomSessionsWithCleanup,
  deleteSessionWithCleanup,
  deleteSessionsWithCleanup,
  exportSessionMarkdown,
  markAllSessionsRead,
  normalizeSessionName,
  pinSession,
  renameSession,
} from '../services/sessionTidyService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('sessionController');
import { getActiveStreamStartTimes, getJoinedSessionIdsByProject, getActiveStreamMetaByProject, sessionHasPendingQuestion, isSessionStreaming, isSessionAwaitingAnswer, stopConversationsAndAwaitTurnEnd, kickSessionViewers, kickAllSessionViewers, reloadSessionMcpServers, restartSessionEngine } from '../handlers/websocket.js';
// Story 53.2: runner-owner snapshot decoration — the session-list refetch IS
// the reconnect recovery path (same ladder as the WS ownership broadcast).
import { getSessionRunnerOwner } from '../services/runnerOwnerSurface.js';
// BS-34: runner group membership (live hold, else the recorded trace).
import { scriptRunnerHub } from '../services/scriptRunnerHubService.js';

/** A dashboard action id is a short single line (`bmad:start-dev:5.8`). */
const SESSION_ORIGIN_MAX_LENGTH = 200;

/**
 * Sanitize a session name/id into a safe download filename stem (no path
 * separators or control chars, capped length).
 */
function sanitizeExportFilename(name: string): string {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what a download filename must not carry
  const cleaned = name.replace(/[/\\:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, '_').trim();
  // Cut by code point: a cut through a surrogate pair leaves half an emoji, which
  // encodeURIComponent refuses (RU-09.1.2 v2 #25).
  return Array.from(cleaned).slice(0, 80).join('') || 'session';
}

type DeleteRefusal =
  | typeof SESSION_ERRORS.SESSION_RUNNER_HELD
  | typeof SESSION_ERRORS.SESSION_AWAITING_ANSWER
  | typeof SESSION_ERRORS.SESSION_STREAMING
  | typeof SESSION_ERRORS.SESSION_STOP_TIMEOUT;

const DELETE_REFUSAL_MESSAGE: Record<DeleteRefusal['code'], string> = {
  SESSION_RUNNER_HELD: 'session.error.runnerHeldDelete',
  SESSION_AWAITING_ANSWER: 'session.error.awaitingAnswerDelete',
  SESSION_STREAMING: 'session.error.streamingDelete',
  SESSION_STOP_TIMEOUT: 'session.error.stopTimeoutDelete',
};

/**
 * Why a session cannot be deleted now — the order is the rule (RU-09.1.2 v2 #46):
 * 1. a script run holds it — deleting it fails the run's next step (Story 61.5 SM 결정 3; the
 *    MCP delete's rule, RU-09.1.2 v2 #17), a run's turn parked on a card included;
 * 2. its turn waits for a person's answer — what forbids deleting a running turn's records
 *    is gone once the turn is stopped and has ended, so a person who confirmed stopping it
 *    (`stopAwaiting`) gets it stopped and deleted (owner answer Q45 ⓐ); without that, the
 *    refusal says so;
 * 3. its turn is generating.
 */
function deleteRefusal(sessionId: string, stopAwaiting = false): DeleteRefusal | undefined {
  if (getSessionRunnerOwner(sessionId)) return SESSION_ERRORS.SESSION_RUNNER_HELD;
  if (isSessionAwaitingAnswer(sessionId)) return stopAwaiting ? undefined : SESSION_ERRORS.SESSION_AWAITING_ANSWER;
  if (isSessionStreaming(sessionId)) return SESSION_ERRORS.SESSION_STREAMING;
  return undefined;
}

function sendDeleteRefusal(req: Request, res: Response, refusal: DeleteRefusal): void {
  res.status(refusal.httpStatus).json({
    error: {
      code: refusal.code,
      message: req.t!(DELETE_REFUSAL_MESSAGE[refusal.code]),
    },
  });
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

      // Content-search scan window: how many older sessions to open. The client's
      // "search more" affordance raises this in steps of 100. Floor at 100; a
      // malformed value falls back to the service default.
      const contentScanLimitRaw = req.query.contentScanLimit
        ? parseInt(req.query.contentScanLimit as string, 10)
        : undefined;
      const contentScanLimit =
        contentScanLimitRaw != null && !Number.isNaN(contentScanLimitRaw)
          ? Math.max(100, contentScanLimitRaw)
          : undefined;

      // Load session names BEFORE calling service (needed for search)
      const sessionNames = await projectService.readSessionNamesBySlug(projectSlug);

      // Pinned sessions sort above everything else (including streaming) — the
      // service needs the set BEFORE pagination so pinned sessions land on page 1.
      const pinnedIds = new Set(await projectService.readPinnedSessionsBySlug(projectSlug));

      // Unread marks (blue dot): turns that ended while nobody was viewing.
      const unreadIds = new Set(await projectService.readUnreadSessionsBySlug(projectSlug));

      // Snapshot running streams up front — the service pins their sort/display
      // timestamp to "now" so a mid-turn fetch doesn't rank them by the stale
      // index entry from their previous turn.
      const activeStartTimes = getActiveStreamStartTimes();

      // BS-34: resolved once per session per request — the service pages by
      // group and the response carries the same answer.
      const groupCache = new Map<string, ReturnType<typeof scriptRunnerHub.sessionGroupOf>>();
      const groupOfSession = (sessionId: string) => {
        if (!groupCache.has(sessionId)) groupCache.set(sessionId, scriptRunnerHub.sessionGroupOf(projectSlug, sessionId));
        return groupCache.get(sessionId);
      };
      const sessionGroups = (sessionId: string) => {
        const group = groupOfSession(sessionId);
        return group ? { groups: [group] } : {};
      };

      const result = await sessionService.listSessionsBySlug(projectSlug, {
        includeEmpty,
        limit: limit > 0 ? limit : 0,
        offset,
        query,
        searchContent,
        contentScanLimit,
        sessionNames,
        activeStreamStartTimes: activeStartTimes,
        pinnedSessionIds: pinnedIds,
        groupOf: (sessionId) => groupOfSession(sessionId)?.id,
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
      const providerById = new Map(activeMeta.map(m => [m.sessionId, m.provider]));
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
        // A codex session (Story 41.3) is FILELESS in the Claude projects dir — its
        // sessions-index entry IS the record, and `sessions` above already carries a
        // row for it. Without this second source every streaming codex session looks
        // record-less and gains a duplicate placeholder row (provider-less, so it
        // renders as a second Claude session showing the in-flight prompt).
        const filelessIds = candidateIds.size > 0
          ? await sessionService.listFilelessSessionIds(projectSlug, { includeEmpty })
          : new Set<string>();
        // A search keeps only the waiting rows it matches — the service's metadata rule (name,
        // first prompt, id) on the captured prompt (RU-09.1.2 v2 #11).
        const queryLower = query?.toLowerCase();
        for (const id of candidateIds) {
          if (!sessionService.sessionFileExists(projectSlug, id) && !filelessIds.has(id)) {
            const rawPrompt = promptById.get(id) ?? '';
            if (queryLower && !sessionService.matchesMetadata(id, rawPrompt, queryLower, sessionNames)) continue;
            const waitingRunnerOwner = getSessionRunnerOwner(id);
            waitingSessions.push({
              sessionId: id,
              firstPrompt: rawPrompt ? sessionService.truncateFirstPrompt(rawPrompt) : '',
              messageCount: 0,
              created: now,
              modified: now,
              isWaiting: true,
              // RU-09.1.2 v2 verify21 신규-B (#48): a record-less row knows its engine only from its
              // running turn; opened-but-unsent, it is undecided — not the old-record Claude default.
              ...(providerById.has(id) ? { provider: providerById.get(id) } : { providerUnknown: true }),
              ...(activeIds.has(id) && { isStreaming: true }),
              ...(sessionHasPendingQuestion(id) && { hasPendingQuestion: true }),
              ...(isSessionAwaitingAnswer(id) && { isAwaitingAnswer: true }),
              ...(sessionNames[id] && { name: sessionNames[id] }),
              ...(pinnedIds.has(id) && { pinned: true }),
              ...(waitingRunnerOwner && { runnerOwner: waitingRunnerOwner }),
              ...sessionGroups(id),
            });
          }
        }
      }

      // ISSUE-134: outstanding background-task counts for the list badge. Sourced from
      // the process table (live engines only) and non-blocking — a cold scan yields no
      // badges this request and populates the next one.
      const backgroundCounts = await backgroundTaskService.countsForSessions(
        projectSlug,
        sessions.map(s => s.sessionId),
      );

      // isWaiting: socket-connected and not streaming (applies to all sessions)
      // isStreaming: active stream running (takes priority over isWaiting visually)
      const response: SessionListResponse = {
        sessions: [
          ...waitingSessions,
          ...sessions.map(s => {
            const runnerOwner = getSessionRunnerOwner(s.sessionId);
            return {
              ...s,
              ...(activeIds.has(s.sessionId) && { isStreaming: true }),
              ...(joinedIds.has(s.sessionId) && !activeIds.has(s.sessionId) && { isWaiting: true }),
              ...(sessionHasPendingQuestion(s.sessionId) && { hasPendingQuestion: true }),
              ...(isSessionAwaitingAnswer(s.sessionId) && { isAwaitingAnswer: true }),
              ...(sessionNames[s.sessionId] && { name: sessionNames[s.sessionId] }),
              ...(pinnedIds.has(s.sessionId) && { pinned: true }),
              ...(unreadIds.has(s.sessionId) && { unread: true }),
              ...(backgroundCounts.has(s.sessionId) && { backgroundTaskCount: backgroundCounts.get(s.sessionId) }),
              ...(runnerOwner && { runnerOwner }),
              ...sessionGroups(s.sessionId),
            };
          }),
        ],
        total,
        hasMore: limit > 0 ? (offset + sessions.length) < total : false,
        ...(result.contentScan && { contentScan: result.contentScan }),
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

    // RU-09.1.2 v2 #46: the person confirmed "stop and delete" for a conversation waiting
    // for an answer. Judged here, on the server, at this moment — not on the list's view of it.
    const stopAwaiting = req.query.stopAwaiting === '1' || req.query.stopAwaiting === 'true';
    const refusal = deleteRefusal(sessionId, stopAwaiting);
    if (refusal) {
      sendDeleteRefusal(req, res, refusal);
      return;
    }

    try {
      // The stop starts in the judgment's synchronous step: an answer from another screen in
      // between would have made it generating, refused above. The delete goes on only after
      // the stopped turn ended and its turn-end writes landed.
      if (stopAwaiting && isSessionAwaitingAnswer(sessionId)) {
        const { unfinished } = await stopConversationsAndAwaitTurnEnd([sessionId]);
        if (unfinished.length > 0) {
          log.warn(`Session delete for ${projectSlug}/${sessionId}: the stopped turn did not end in time — not deleted`);
          sendDeleteRefusal(req, res, SESSION_ERRORS.SESSION_STOP_TIMEOUT);
          return;
        }
      }
      // Release a parked resident engine, judge again (a turn can start during the release —
      // RU-09.1.2 v2 #12), delete, drop the unread mark.
      await deleteSessionWithCleanup(projectSlug, sessionId, (id) => deleteRefusal(id) === undefined);
      res.json({ success: true });
    } catch (err) {
      const lateRefusal = (err as NodeJS.ErrnoException).code === 'SESSION_BUSY' ? deleteRefusal(sessionId) : undefined;
      if (lateRefusal) {
        sendDeleteRefusal(req, res, lateRefusal);
        return;
      }
      // The cause stays in the server log, not only as a 500 (RU-09.1.2 v2 #42).
      log.warn(`Session delete failed for ${projectSlug}/${sessionId} (${(err as NodeJS.ErrnoException)?.code ?? 'no code'}):`, err instanceof Error ? err.message : String(err));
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
    const { sessionIds, stopAwaiting: stopAwaitingRaw } = req.body as DeleteSessionsBatchRequest;
    const stopAwaiting = stopAwaitingRaw === true;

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

    const safeToDel = sessionIds.filter((id) => deleteRefusal(id, stopAwaiting) === undefined);
    if (safeToDel.length === 0) {
      sendDeleteRefusal(req, res, deleteRefusal(sessionIds[0], stopAwaiting) ?? SESSION_ERRORS.SESSION_STREAMING);
      return;
    }

    try {
      // RU-09.1.2 v2 #46: with the person's confirmation, the ones waiting for an answer are
      // stopped (in the judgment's synchronous step) and their turns waited out first; one
      // whose turn outlasts the wait is left as it is (skipped).
      const toStop = stopAwaiting ? safeToDel.filter((id) => isSessionAwaitingAnswer(id)) : [];
      const unfinished = toStop.length > 0 ? (await stopConversationsAndAwaitTurnEnd(toStop)).unfinished : [];
      const deletable = safeToDel.filter((id) => !unfinished.includes(id));
      // Release parked resident engines, delete, drop the unread marks — each one judged again
      // at its release and at its delete (RU-09.1.2 v2 #12).
      const result = await deleteSessionsWithCleanup(projectSlug, deletable, (id) => deleteRefusal(id) === undefined);
      const response: DeleteSessionsBatchResponse = {
        deleted: result.deleted,
        failed: result.failed,
        skipped: [...sessionIds.filter((id) => !deletable.includes(id)), ...(result.skipped ?? [])],
      };
      res.json(response);
    } catch (err) {
      log.warn(`Session batch delete failed for ${projectSlug} (${(err as NodeJS.ErrnoException)?.code ?? 'no code'}):`, err instanceof Error ? err.message : String(err));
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
      const updatedName = await renameSession(
        projectSlug,
        sessionId,
        normalizeSessionName(name),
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
   * PATCH /api/projects/:projectSlug/sessions/:sessionId/pin
   * Pin or unpin a session (pinned sessions sort above everything, streaming included)
   */
  async updatePin(req: Request, res: Response): Promise<void> {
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
      const { pinned } = req.body as UpdateSessionPinRequest;
      const updated = await pinSession(projectSlug, sessionId, pinned === true);
      res.json({ sessionId, pinned: updated });
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({
          error: { code: 'PROJECT_NOT_FOUND', message: req.t!('session.error.projectNotFound') },
        });
        return;
      }
      res.status(500).json({
        error: { code: 'SESSION_PIN_UPDATE_ERROR', message: req.t!('session.error.savePinFailed') },
      });
    }
  },

  /**
   * PUT /api/projects/:projectSlug/sessions/:sessionId/origin
   * Record the dashboard action a button started this conversation for.
   */
  async recordOrigin(req: Request, res: Response): Promise<void> {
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
    const { origin, round } = (req.body ?? {}) as Partial<RecordSessionOriginRequest>;
    const validText = (value: unknown): value is string =>
      typeof value === 'string' && value.trim() !== '' && value.length <= SESSION_ORIGIN_MAX_LENGTH && !/\p{Cc}/u.test(value);
    if (!validText(origin) || (round !== undefined && !validText(round))) {
      res.status(400).json({
        error: { code: 'INVALID_SESSION_ORIGIN', message: req.t!('session.error.invalidOrigin') },
      });
      return;
    }

    try {
      await projectService.recordSessionOrigin(projectSlug, sessionId, origin, round);
      res.json({ sessionId, origin });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({
          error: { code: 'PROJECT_NOT_FOUND', message: req.t!('session.error.projectNotFound') },
        });
        return;
      }
      res.status(500).json({
        error: { code: 'SESSION_ORIGIN_SAVE_ERROR', message: req.t!('session.error.saveOriginFailed') },
      });
    }
  },

  /**
   * DELETE /api/projects/:projectSlug/sessions/:sessionId/origin
   * Stop tracking the conversation for the dashboard — its button starts new work again.
   */
  async forgetOrigin(req: Request, res: Response): Promise<void> {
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
      await projectService.forgetSessionOrigin(projectSlug, sessionId);
      res.json({ sessionId });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({
          error: { code: 'PROJECT_NOT_FOUND', message: req.t!('session.error.projectNotFound') },
        });
        return;
      }
      res.status(500).json({
        error: { code: 'SESSION_ORIGIN_SAVE_ERROR', message: req.t!('session.error.saveOriginFailed') },
      });
    }
  },

  /**
   * GET /api/projects/:projectSlug/session-origins
   * The conversations dashboard buttons started that still exist, newest first,
   * with their live state.
   */
  async listOrigins(req: Request, res: Response): Promise<void> {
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
      const records = Object.entries(await projectService.readSessionOriginsBySlug(projectSlug));
      // A Codex conversation has no Claude session file — its index entry is the record.
      const fileless = records.length > 0 ? await sessionService.listFilelessSessionIds(projectSlug, { includeEmpty: true }) : new Set<string>();
      const sessions: SessionOriginEntry[] = [];
      for (const [sessionId, record] of records) {
        const streaming = isSessionStreaming(sessionId);
        // A deleted conversation is gone from the dashboard too.
        if (!streaming && !fileless.has(sessionId) && !sessionService.sessionFileExists(projectSlug, sessionId)) continue;
        sessions.push({
          sessionId,
          origin: record.origin,
          ...(record.round !== undefined && { round: record.round }),
          startedAt: record.startedAt,
          ...(streaming && { isStreaming: true }),
          ...(sessionHasPendingQuestion(sessionId) && { hasPendingQuestion: true }),
        });
      }
      sessions.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
      const response: SessionOriginListResponse = { sessions };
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
   * POST /api/projects/:projectSlug/sessions/read-all
   * Clear every unread mark for the project in one write.
   */
  async markAllRead(req: Request, res: Response): Promise<void> {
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
      const cleared = await markAllSessionsRead(projectSlug);
      res.json({ cleared: cleared.length });
    } catch {
      res.status(500).json({
        error: { code: 'SESSION_READ_ALL_ERROR', message: req.t!('session.error.markAllReadFailed') },
      });
    }
  },

  /**
   * POST /api/projects/:projectSlug/sessions/:sessionId/kick-viewers
   * Force every connected device out of one session's room. The requester's own
   * socket (X-Hammoc-Socket-Id) is spared so an in-session entry point can't
   * kick itself.
   */
  async kickViewers(req: Request, res: Response): Promise<void> {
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

    const kicked = kickSessionViewers(sessionId, req.get('X-Hammoc-Socket-Id') || undefined);
    res.json({ kicked });
  },

  /**
   * POST /api/projects/:projectSlug/sessions/:sessionId/engine/mcp-reload
   * ISSUE-192: attach the MCP servers configured since the conversation's engine started, without
   * restarting it.
   */
  async reloadMcp(req: Request, res: Response): Promise<void> {
    const { projectSlug, sessionId } = req.params;
    if (!sessionService.isValidPathParam(projectSlug) || !sessionService.isValidPathParam(sessionId)) {
      res.status(SESSION_ERRORS.INVALID_PATH.httpStatus).json({
        error: { code: SESSION_ERRORS.INVALID_PATH.code, message: req.t!('session.error.invalidPath') },
      });
      return;
    }
    try {
      const result: SessionMcpReloadResponse = await reloadSessionMcpServers(sessionId);
      res.json(result);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log.warn(`MCP reload failed for ${sessionId}: ${reason}`);
      res.status(500).json({
        error: { code: 'SESSION_MCP_RELOAD_ERROR', message: req.t!('session.error.mcpReloadFailed', { reason }) },
      });
    }
  },

  /**
   * POST /api/projects/:projectSlug/sessions/:sessionId/engine/restart
   * ISSUE-192: close the conversation's engine (now, or once its turn ends) so the next message
   * continues on a new one that reads the current plugins, hooks, `CLAUDE.md` and MCP settings.
   */
  async restartEngine(req: Request, res: Response): Promise<void> {
    const { projectSlug, sessionId } = req.params;
    if (!sessionService.isValidPathParam(projectSlug) || !sessionService.isValidPathParam(sessionId)) {
      res.status(SESSION_ERRORS.INVALID_PATH.httpStatus).json({
        error: { code: SESSION_ERRORS.INVALID_PATH.code, message: req.t!('session.error.invalidPath') },
      });
      return;
    }
    try {
      const result: SessionEngineRestartResponse = await restartSessionEngine(sessionId);
      res.json(result);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log.warn(`engine restart failed for ${sessionId}: ${reason}`);
      res.status(500).json({
        error: { code: 'SESSION_ENGINE_RESTART_ERROR', message: req.t!('session.error.engineRestartFailed', { reason }) },
      });
    }
  },

  /**
   * POST /api/projects/:projectSlug/sessions/kick-all-viewers
   * Force every connected device out of every session room in the project.
   */
  async kickAllViewers(req: Request, res: Response): Promise<void> {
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

    const kicked = kickAllSessionViewers(projectSlug, req.get('X-Hammoc-Socket-Id') || undefined);
    res.json({ kicked });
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
      const deleted = await cleanupPhantomSessionsWithCleanup(projectSlug);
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
      // Provider-routed export: claude parses the session JSONL, codex parses
      // the rollout store (same restore parser as the history view).
      const exported = await exportSessionMarkdown(projectSlug, sessionId);

      if (exported === null) {
        res.status(SESSION_ERRORS.SESSION_NOT_FOUND.httpStatus).json({
          error: {
            code: SESSION_ERRORS.SESSION_NOT_FOUND.code,
            message: req.t!('session.error.notFound', { defaultValue: 'Session not found' }),
          },
        });
        return;
      }

      const { markdown, sessionName } = exported;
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
