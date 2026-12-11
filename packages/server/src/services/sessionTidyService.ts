/**
 * Story 61.5: the session-list actions' cores — the code the REST session controller runs
 * after its checks, shared with the Hammoc MCP session-tidy tools (hard constraint 4: the
 * screen and the tools go through the same code). The controller keeps its path checks,
 * its in-progress refusals and its responses; this module is what happens after them.
 *
 * Websocket / service bindings are dereferenced only inside function bodies (40.3/40.4
 * cyclic-import discipline).
 */

import type { EngineProvider } from '@hammoc/shared';
import { sessionService } from './sessionService.js';
import { projectService } from './projectService.js';
import { exportSessionToMarkdown, exportCodexSessionToMarkdown } from './sessionExportService.js';
import { lastTurnErrorStore } from './lastTurnErrorStore.js';
import { sessionHandoffStore } from './sessionHandoffStore.js';
import { stoppedTurnStore } from './stoppedTurnStore.js';
import { promptScheduleService } from './promptScheduleService.js';
import { humanConfirmationLedger } from './humanConfirmationService.js';
import {
  evictResidentEngine,
  broadcastSessionsRead,
  getIO,
  triggerDashboardStatusChange,
  forgetChainFailures,
  closeDeletedSessionViews,
} from '../handlers/websocket.js';

/**
 * SR-D v2 #14: tell every screen of the project that its session list changed — a pin, a
 * rename or a delete moves, renames or removes rows, so each list re-reads. A delete also
 * changes the project card's unread count (`countsChanged`), refreshed through the same
 * debounced dashboard broadcast the turn-end unread mark uses.
 */
function broadcastSessionListChange(projectSlug: string, countsChanged = false): void {
  try {
    getIO().to(`project:${projectSlug}`).emit('session:list-change', { projectSlug });
  } catch {
    // Socket.io not initialized (boot, tests) — nobody to tell.
  }
  if (countsChanged) {
    try {
      triggerDashboardStatusChange(projectSlug);
    } catch {
      // Same — no socket server to broadcast through.
    }
  }
}

/**
 * RU-09.1.2 v2 #30: what Hammoc keeps under a session's id goes when the session goes —
 * the persisted chain failures (under the socket handler's failure-file lock), the last
 * turn's error card, the engine-fallback moves, and the project's `.hammoc` records (name,
 * pin, dashboard origin, permission memory, unread detail, prompt history and draft) — and
 * the prompt reservations into it (RU-13.3 v2 #31: left active, each cycle failed and told).
 * Called only with the ids actually deleted; best-effort — a record that cannot be
 * removed is logged by its store and never changes the delete's result.
 */
async function forgetDeletedSessions(projectSlug: string, sessionIds: readonly string[]): Promise<void> {
  if (sessionIds.length === 0) return;
  // RU-09.1.2 v2 verify21 신규-A (#47): the screens still on a deleted conversation leave it
  // (told `session:deleted`, out of its room) before the lists are told to re-read — a socket
  // left in the room would bring the conversation back as a record-less waiting row.
  closeDeletedSessionViews(sessionIds);
  await forgetSessionHomeRecords(sessionIds);
  await projectService.forgetSessionRecords(projectSlug, sessionIds).catch(() => {});
  await promptScheduleService.cancelForDeletedTarget({ projectSlug, sessionIds });
}

/**
 * The part of the above kept under the home folder by session id alone — also what a project
 * delete runs for every session of the project (RU-09.1.1 v2 #31): its `.hammoc` records go
 * with the project's files, or stay with them on an unregister-only delete. The confirmation
 * cards those sessions raised, or that act on them, end with them too (RU-05.1 v2 #15 / #17 —
 * server memory, by id alone).
 */
export async function forgetSessionHomeRecords(sessionIds: readonly string[]): Promise<void> {
  if (sessionIds.length > 0) humanConfirmationLedger.forgetDeleted({ sessionIds });
  await Promise.all(sessionIds.flatMap((id) => [
    forgetChainFailures(id),
    lastTurnErrorStore.forget(id),
    sessionHandoffStore.forget(id),
    stoppedTurnStore.forget(id),
  ]));
}

/**
 * Delete sessions the caller already judged deletable (not running): release a resident
 * engine parked on each, delete them, then drop their unread marks (best-effort — the
 * sessions themselves are already gone).
 *
 * `stillDeletable`: the caller's judgment, made again right before each session's engine
 * release and again right before its delete — the awaits between them are where a turn can
 * start there. A session it answers false for is left as it is and listed in `skipped`
 * (RU-05.3 v2 #6).
 */
export async function deleteSessionsWithCleanup(
  projectSlug: string,
  sessionIds: string[],
  stillDeletable?: (sessionId: string) => boolean,
): Promise<{ deleted: number; failed: number; skipped?: string[] }> {
  const skipped: string[] = [];
  const released: string[] = [];
  // A resident SDK engine parked on a session holds a live process + control channel —
  // deleting the session must release it now, not leave it lingering until the idle sweep.
  for (const id of sessionIds) {
    if (stillDeletable && !stillDeletable(id)) {
      skipped.push(id);
      continue;
    }
    await evictResidentEngine(id);
    released.push(id);
  }
  const result = await sessionService.deleteSessions(projectSlug, released, stillDeletable);
  skipped.push(...(result.skipped ?? []));
  // Drop unread marks so the project card's count doesn't keep a ghost entry forever — only
  // of the sessions actually deleted: one whose delete failed is still there, unread
  // (RU-09.1.2 v2 #18).
  // Awaited so the card count re-read below no longer sees them (SR-D v2 #14).
  await Promise.all(result.deletedIds.map((id) => projectService.setSessionUnread(projectSlug, id, false).catch(() => {})));
  await forgetDeletedSessions(projectSlug, result.deletedIds);
  if (result.deletedIds.length > 0) broadcastSessionListChange(projectSlug, true);
  return stillDeletable ? { deleted: result.deleted, failed: result.failed, skipped } : { deleted: result.deleted, failed: result.failed };
}

/**
 * Delete one session (throws when the delete fails) — the single-delete form of the above.
 * `stillDeletable` is judged again after the engine release (a turn can start there during
 * it); false throws code SESSION_BUSY and deletes nothing (RU-09.1.2 v2 #12).
 */
export async function deleteSessionWithCleanup(
  projectSlug: string,
  sessionId: string,
  stillDeletable?: (sessionId: string) => boolean,
): Promise<void> {
  await evictResidentEngine(sessionId);
  if (stillDeletable && !stillDeletable(sessionId)) {
    throw Object.assign(new Error(`Session ${sessionId} became busy before its delete`), { code: 'SESSION_BUSY' });
  }
  await sessionService.deleteSession(projectSlug, sessionId);
  await projectService.setSessionUnread(projectSlug, sessionId, false).catch(() => {});
  await forgetDeletedSessions(projectSlug, [sessionId]);
  broadcastSessionListChange(projectSlug, true);
}

/**
 * "Clean up empty sessions": delete the phantom sessions (transcripts with no conversation)
 * and then do what any delete does after it — drop their unread marks and Hammoc records
 * and tell the project's screens (RU-09.1.2 v2 #30). Returns how many were deleted.
 */
export async function cleanupPhantomSessionsWithCleanup(projectSlug: string): Promise<number> {
  const deletedIds = await sessionService.cleanupPhantomSessions(projectSlug);
  await Promise.all(deletedIds.map((id) => projectService.setSessionUnread(projectSlug, id, false).catch(() => {})));
  await forgetDeletedSessions(projectSlug, deletedIds);
  if (deletedIds.length > 0) broadcastSessionListChange(projectSlug, true);
  return deletedIds.length;
}

/** Rename a session (null removes the name) and tell the project's screens (SR-D v2 #14). */
export async function renameSession(projectSlug: string, sessionId: string, name: string | null): Promise<string | null> {
  const updated = await projectService.updateSessionName(projectSlug, sessionId, name);
  broadcastSessionListChange(projectSlug);
  return updated;
}

/** Pin or unpin a session and tell the project's screens (SR-D v2 #14). */
export async function pinSession(projectSlug: string, sessionId: string, pinned: boolean): Promise<boolean> {
  const updated = await projectService.updateSessionPin(projectSlug, sessionId, pinned);
  broadcastSessionListChange(projectSlug);
  return updated;
}

/** Clear every unread mark of a project and tell its viewers; returns the sessions cleared. */
export async function markAllSessionsRead(projectSlug: string): Promise<string[]> {
  const cleared = await projectService.clearAllUnreadSessions(projectSlug);
  broadcastSessionsRead(projectSlug, cleared);
  return cleared;
}

export interface SessionMarkdownExport {
  markdown: string;
  /** The person-given name, or null. */
  sessionName: string | null;
  provider: EngineProvider;
}

/**
 * A whole session (every branch) as Markdown — Claude from its JSONL, Codex from the rollout
 * store (the history view's restore parser). null = the session was not found.
 */
export async function exportSessionMarkdown(projectSlug: string, sessionId: string): Promise<SessionMarkdownExport | null> {
  const provider = await sessionService.getSessionProvider(projectSlug, sessionId);
  const sessionNames = await projectService.readSessionNamesBySlug(projectSlug);
  const sessionName = sessionNames[sessionId] ?? null;
  const markdown = provider === 'codex'
    ? await exportCodexSessionToMarkdown(projectSlug, sessionId, { sessionName })
    : await exportSessionToMarkdown(projectSlug, sessionId, { sessionName });
  return markdown === null ? null : { markdown, sessionName, provider };
}

/** A session name as stored: trimmed; empty (or not a string) = no name. */
export function normalizeSessionName(name: unknown): string | null {
  const trimmed = typeof name === 'string' ? name.trim() : null;
  return trimmed || null;
}
