/**
 * Post-turn background-task wait loop, shared by the browser chat path
 * (websocket.ts) and the queue runner (queueService.ts).
 *
 * The engine returns from a turn at end_turn while background tasks may still
 * be running. The engine process itself stays alive: when a task completes it
 * injects a `<task-notification>` user message into the session JSONL and
 * AUTO-RESUMES generation (a follow-up response, which can itself launch or
 * re-engage background tasks — e.g. SendMessage re-running an idle agent).
 * None of that reaches the closed stream, so we watch the session JSONL tail:
 *
 * - user `<task-notification>` messages          → resolve a pending task
 * - user tool_result blocks                      → launch acks register a new
 *   pending (SendMessage resume, nested launches); any other result for a
 *   tracked id resolves it
 * - assistant tool_use blocks with
 *   `run_in_background: true`                    → register a new pending
 * - assistant records                            → follow-up generation
 *   progress; `stop_reason: "end_turn"` with no pending tasks ends the wait
 *
 * The wait ends when every pending task is resolved AND the auto-resume
 * follow-up (if any) reached end_turn — or on abort/timeout.
 */

import { closeSync, existsSync, openSync, readSync, statSync } from 'fs';

import type { StreamCallbacks } from '@hammoc/shared';

import { parseTaskNotification } from '../services/historyParser.js';
import { BackgroundTaskTracker } from './backgroundTaskTracker.js';
import { createLogger } from './logger.js';

const log = createLogger('backgroundTaskPoller');

export const BG_POLL_INTERVAL_MS = 500;
/** Hard cap. Generous: a verifier agent + follow-up repair + re-verify chain
 *  has been observed to take 13+ minutes. The user always has the Stop button. */
export const BG_WAIT_TIMEOUT_MS = 1_800_000; // 30 minutes
/** How long to wait for an auto-resume follow-up to BEGIN after the last
 *  pending task resolved. Completed notifications usually trigger generation
 *  within ~2s; stopped/failed ones may produce none at all. */
export const BG_FOLLOWUP_GRACE_MS = 8_000;
/** How far back the startup reconcile scans the existing JSONL for
 *  already-recorded notifications. Covers hours of heavy turns; a pending
 *  task's notification is always within its own turn's bytes. */
export const RECONCILE_SCAN_BYTES = 4 * 1024 * 1024;

export interface BackgroundWaitOptions {
  /** Session JSONL to watch */
  filePath: string;
  tracker: BackgroundTaskTracker;
  abortSignal?: AbortSignal;
  /** Extra liveness gate (e.g. queue runner's isRunning). Return false to stop waiting. */
  keepRunning?: () => boolean;
  /** Log line prefix, e.g. '[BG-WAIT]' or '[queue]' */
  logPrefix?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  followUpGraceMs?: number;
  /**
   * When set, follow-up records read from the JSONL tail are re-broadcast live
   * through these callbacks — block-level pseudo-streaming (a text block or
   * tool call appears the moment its record lands, same envelope as the CLI
   * engine's file drain; the turn-end authoritative reload replaces them).
   * The callbacks' internal tracker bookkeeping is idempotent on top of the
   * poller's own, which stays authoritative regardless.
   */
  callbacks?: StreamCallbacks;
}

interface RawContentBlock {
  type?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  text?: string;
  thinking?: string;
  content?: unknown;
  is_error?: boolean;
}

function blockText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return (content as RawContentBlock[])
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join(' ');
  }
  return '';
}

/** Extract task-notification text from any record shape that can carry it:
 *  queue-operation (enqueue), attachment (queued-command display), user (injected). */
function notificationTextFrom(raw: {
  type?: string;
  content?: string;
  attachment?: { prompt?: string };
  message?: { content?: unknown };
}): string {
  if (raw.type === 'queue-operation' || raw.type === 'attachment') {
    return raw.content ?? raw.attachment?.prompt ?? '';
  }
  if (raw.type === 'user') return blockText(raw.message?.content);
  return '';
}

/**
 * Resolve pending ids whose completion notification is ALREADY in the file.
 *
 * A notification can be enqueued (queue-operation record) yet never injected
 * into the conversation before the engine closes the stream — observed
 * 2026-07-05 (TicaDice 36c5b1ea: 9 parallel agents, one notification enqueued
 * at 09:09Z but never injected → the turn ended with a ghost pending). The
 * tail poll only reads bytes written AFTER its snapshot, so without this pass
 * a ghost pending waits the full timeout for bytes that already exist.
 */
function reconcileExistingNotifications(
  filePath: string,
  tracker: BackgroundTaskTracker,
  logPrefix: string,
): void {
  try {
    if (!existsSync(filePath) || tracker.pending === 0) return;
    const size = statSync(filePath).size;
    const start = Math.max(0, size - RECONCILE_SCAN_BYTES);
    const fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, size - start, start);
    closeSync(fd);

    const pendingIds = [...tracker.pendingToolUseIds];
    for (const line of buf.toString('utf8').split('\n')) {
      if (tracker.pending === 0) break;
      // Cheap pre-filter: skip lines that reference no pending id.
      if (!pendingIds.some((id) => line.includes(id))) continue;
      let raw: Parameters<typeof notificationTextFrom>[0] & { isSidechain?: boolean };
      try {
        raw = JSON.parse(line);
      } catch {
        continue; // partial first line of the bounded read, or mid-write junk
      }
      if (raw.isSidechain === true) continue;
      const text = notificationTextFrom(raw);
      if (!text) continue;
      const notif = parseTaskNotification(text);
      if (notif?.toolUseId && tracker.hasPending(notif.toolUseId)) {
        tracker.trackTaskDone(notif.toolUseId);
        log.info(`${logPrefix} reconcile: notification for ${notif.toolUseId.slice(-8)} already recorded (${raw.type}) — resolved without waiting, remaining=${tracker.pending}`);
      }
    }
  } catch {
    /* reconcile is best-effort; the poll loop remains the authority */
  }
}

/**
 * Wait until all tracked background tasks complete and any auto-resume
 * follow-up generation finishes.
 *
 * @returns true when the session reached a settled state; false on
 *          abort/stop/timeout (caller proceeds with turn finalization anyway —
 *          the JSONL reload picks up whatever was written).
 */
export async function waitForBackgroundTasksAndFollowUp(
  opts: BackgroundWaitOptions,
): Promise<boolean> {
  const {
    filePath,
    tracker,
    abortSignal,
    keepRunning,
    logPrefix = '[BG-WAIT]',
    timeoutMs = BG_WAIT_TIMEOUT_MS,
    pollIntervalMs = BG_POLL_INTERVAL_MS,
    followUpGraceMs = BG_FOLLOWUP_GRACE_MS,
    callbacks,
  } = opts;

  if (!tracker.isWaiting) return true;

  // A pending task's notification may ALREADY be in the file (enqueued but
  // never injected before the stream closed) — resolve those before waiting
  // for new bytes, otherwise they would wait out the full timeout.
  reconcileExistingNotifications(filePath, tracker, logPrefix);

  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;

  log.info(
    `${logPrefix} waiting for ${tracker.pending} background task(s): file=${filePath}, ids=[${[...tracker.pendingToolUseIds].map((id) => id.slice(-8)).join(',')}]`,
  );

  let lastSize = 0;
  try {
    lastSize = existsSync(filePath) ? statSync(filePath).size : 0;
  } catch {
    /* file may not exist yet */
  }

  // Follow-up state: set when the last pending task resolves; cleared when a
  // new pending registers (e.g. the follow-up re-engaged an agent).
  let fullyDoneAt: number | null = tracker.isFullyDone ? Date.now() : null;
  let followUpActive = false;
  // stop_reason of the most recent assistant record seen in the tail.
  let lastAssistantStop: string | null = null;
  // Guard against re-broadcasting pre-end_turn records that were already
  // delivered by the live delta stream. The JSONL write of the first turn's
  // assistant record can race with polling start (SDK writes to JSONL slightly
  // after closing the stream), so we must not emit assistant/tool blocks until
  // we've confirmed we're past at least one task-notification (= in follow-up
  // territory). Records before the first notification were already streamed live.
  let seenFirstNotification = false;

  while (Date.now() < deadline) {
    if (abortSignal?.aborted || (keepRunning && !keepRunning())) {
      log.info(`${logPrefix} background wait interrupted: pending=${tracker.pending}`);
      return false;
    }

    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));

    try {
      // Only read when the file grew — skip expensive I/O when nothing changed.
      const currentSize = existsSync(filePath) ? statSync(filePath).size : 0;
      if (currentSize > lastSize) {
        const tailSize = currentSize - lastSize;
        const fd = openSync(filePath, 'r');
        const buf = Buffer.alloc(tailSize);
        readSync(fd, buf, 0, tailSize, lastSize);
        closeSync(fd);
        lastSize = currentSize;

        const lines = buf.toString('utf8').split('\n').filter((l) => l.trim());
        for (const line of lines) {
          let raw: {
            type?: string;
            uuid?: string;
            isSidechain?: boolean;
            message?: { content?: unknown; stop_reason?: string | null };
            content?: string;
            attachment?: { prompt?: string };
          };
          try {
            raw = JSON.parse(line);
          } catch {
            continue;
          }
          // Subagent sidechain records must not drive main-turn state.
          if (raw.isSidechain === true) continue;

          if (raw.type === 'assistant') {
            const content = raw.message?.content;
            if (Array.isArray(content)) {
              let textIdx = 0;
              for (const block of content as RawContentBlock[]) {
                if (block.type === 'tool_use' && block.id) {
                  tracker.trackToolUse(block.id, block.input, block.name);
                  // Only re-broadcast after the first task-notification — records
                  // before that were already delivered by the live delta stream.
                  if (seenFirstNotification) {
                    callbacks?.onToolUse?.({
                      id: block.id,
                      name: block.name ?? 'Tool',
                      input: (block.input as Record<string, unknown>) ?? {},
                      status: 'pending',
                    });
                  }
                } else if (block.type === 'text' && block.text?.trim()) {
                  const idx = textIdx++;
                  if (seenFirstNotification) {
                    callbacks?.onTextChunk?.({
                      sessionId: '',
                      messageId: `${raw.uuid ?? 'bg'}-t${idx}`,
                      content: block.text,
                      done: false,
                    });
                  }
                } else if (block.type === 'thinking' && block.thinking?.trim()) {
                  if (seenFirstNotification) {
                    callbacks?.onThinking?.(block.thinking);
                  }
                }
              }
            }
            lastAssistantStop = raw.message?.stop_reason ?? null;
            // Live check (not fullyDoneAt): the resolving notification and the
            // first follow-up record often land in the same read batch.
            // `seenFirstNotification` anchors the detection AFTER a notification
            // line: the SDK's transcript batcher can flush the PREVIOUS
            // generation's records (with their end_turn) into the tail read, and
            // without the anchor those late flushes masquerade as the follow-up
            // (observed 2026-07-12: the net declared "follow-up complete" in
            // 506ms while the real follow-up's first record was 95s away).
            // Accepted tradeoff: a reconcile-resolved pending whose REAL
            // follow-up lands in the tail without any notification line settles
            // at the grace instead of waiting for its end_turn — that shape
            // requires a live engine post-turn, which the dual-gate + expiry-
            // eviction main path no longer leaves behind.
            if (tracker.isFullyDone && !followUpActive && seenFirstNotification) {
              followUpActive = true;
              log.info(`${logPrefix} auto-resume follow-up generation detected`);
            }
            continue;
          }

          // Task-notification resolution: SDK writes the notification in
          // multiple record types — `type: "user"` (streamed input),
          // `type: "queue-operation"`, and `type: "attachment"` (Hammoc's
          // chain/queue injection). Check ALL of them for notification text.
          if (raw.type === 'queue-operation' || raw.type === 'attachment') {
            const notifText = notificationTextFrom(raw);
            if (notifText) {
              const notif = parseTaskNotification(notifText);
              if (notif) {
                seenFirstNotification = true;
                // A notification sighting restarts the no-follow-up grace: the
                // follow-up it may trigger measures from HERE, not from an
                // earlier reconcile-time resolution.
                if (tracker.isFullyDone) fullyDoneAt = Date.now();
                if (notif.toolUseId) {
                  if (tracker.hasPending(notif.toolUseId)) {
                    tracker.trackTaskDone(notif.toolUseId);
                    log.info(`${logPrefix} task-notification (${raw.type}): toolUseId=${notif.toolUseId.slice(-8)}, remaining=${tracker.pending}`);
                  }
                  callbacks?.onTaskNotification?.({
                    taskId: notif.taskId,
                    status: notif.status,
                    summary: notif.summary,
                    toolUseId: notif.toolUseId,
                  });
                } else if (tracker.pending > 0) {
                  tracker.trackTaskDone();
                  log.info(`${logPrefix} task-notification (${raw.type}) without id, remaining=${tracker.pending}`);
                }
              }
            }
            continue;
          }

          if (raw.type !== 'user') continue;

          // Task-notification user messages resolve their pending task.
          const text = blockText(raw.message?.content);
          if (text) {
            const notif = parseTaskNotification(text);
            if (notif) {
              seenFirstNotification = true;
              // Same grace restart as the queue-operation/attachment branch.
              if (tracker.isFullyDone) fullyDoneAt = Date.now();
              if (notif.toolUseId) {
                if (tracker.hasPending(notif.toolUseId)) {
                  tracker.trackTaskDone(notif.toolUseId);
                  log.info(`${logPrefix} task-notification: toolUseId=${notif.toolUseId.slice(-8)}, remaining=${tracker.pending}`);
                }
                // Emit AFTER the poller's own resolution — the callback's
                // internal trackTaskDone(id) is then an idempotent no-op.
                // (No-id legacy notifications are NOT emitted: the callback's
                // no-id fallback would arbitrarily remove a second entry.)
                callbacks?.onTaskNotification?.({
                  taskId: notif.taskId,
                  status: notif.status,
                  summary: notif.summary,
                  toolUseId: notif.toolUseId,
                });
              } else if (tracker.pending > 0) {
                tracker.trackTaskDone(); // legacy: notification without tool-use-id
                log.info(`${logPrefix} task-notification without id, remaining=${tracker.pending}`);
              }
            }
          }

          // tool_result blocks: launch acks register (SendMessage resume,
          // nested launches); non-ack results for tracked ids resolve them.
          const content = raw.message?.content;
          if (Array.isArray(content)) {
            for (const block of content as RawContentBlock[]) {
              if (block.type === 'tool_result' && block.tool_use_id) {
                const before = tracker.pending;
                const resultText = blockText(block.content);
                tracker.trackToolResult(block.tool_use_id, resultText);
                if (tracker.pending !== before) {
                  log.info(`${logPrefix} tool_result ${tracker.pending > before ? 'registered' : 'resolved'}: toolUseId=${block.tool_use_id.slice(-8)}, pending=${tracker.pending}`);
                }
                const isError = block.is_error ?? false;
                if (seenFirstNotification) {
                  callbacks?.onToolResult?.(block.tool_use_id, {
                    success: !isError,
                    output: isError ? undefined : resultText,
                    error: isError ? resultText : undefined,
                  });
                }
              }
            }
          }
        }
      }
    } catch {
      // JSONL may be mid-write; retry on next tick
    }

    // Maintain follow-up bookkeeping AFTER processing the batch.
    if (tracker.isFullyDone) {
      if (fullyDoneAt === null) fullyDoneAt = Date.now();
    } else {
      fullyDoneAt = null;
      followUpActive = false;
    }

    if (tracker.isFullyDone && fullyDoneAt !== null) {
      if (followUpActive) {
        if (lastAssistantStop === 'end_turn') {
          log.info(`${logPrefix} background tasks + follow-up complete, elapsed=${Date.now() - startedAt}ms`);
          return true;
        }
      } else if (Date.now() - fullyDoneAt >= followUpGraceMs) {
        log.info(`${logPrefix} background tasks done, no follow-up generation, elapsed=${Date.now() - startedAt}ms`);
        return true;
      }
    }
  }

  log.warn(`${logPrefix} timed out: pending=${tracker.pending}, followUpActive=${followUpActive}, elapsed=${Date.now() - startedAt}ms`);
  return false;
}
