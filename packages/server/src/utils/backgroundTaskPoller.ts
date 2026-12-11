/**
 * Post-turn background-task wait loop for the browser chat path
 * (websocket.ts); the queue runner shared it until it retired (Story 55.5).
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
import { LEDGER_HOLD_INACTIVITY_MS, TRACKER_HOLD_GRACE_MS } from '../services/streamHandler.js';
import { BackgroundTaskTracker } from './backgroundTaskTracker.js';
import { createLogger } from './logger.js';

const log = createLogger('backgroundTaskPoller');

export const BG_POLL_INTERVAL_MS = 500;
/**
 * Hard cap for this net. Generous: a verifier agent + follow-up repair +
 * re-verify chain has been observed to take 13+ minutes. The user always has the
 * Stop button.
 *
 * DERIVED, not copied (Story 47.3 AC3 — the same discipline 47.1 applied to
 * {@link BG_FOLLOWUP_GRACE_MS}). The stream-side ledger hold
 * ({@link LEDGER_HOLD_INACTIVITY_MS}) and this poller bound are the two halves of
 * ONE promise: "no sign of background life for this long ends the wait". That
 * promise was written into the ledger constant's doc comment ("Both safety nets
 * now share one bound") but never actually held — two independent literals, and
 * the user-facing `backgroundWatchdogMinutes` preference moved only the ledger
 * one. A user who raised the watchdog to 4 h got 4 h on the stream side and 30
 * min here; one who lowered it to 5 min got 5 and 30.
 *
 * Importing fixes the DEFAULT. The per-session RESOLVED value (the preference,
 * clamped) still has to travel: every call site passes it as `timeoutMs`, which
 * is why that option exists. This constant is the floor both sides fall back to
 * when no preference is in play — never a second source of truth.
 *
 * Note what is shared and what is not: this is a SILENCE budget, not a total
 * lifetime. The ledger hold is a rolling inactivity window that re-arms on every
 * sign of progress, so a healthy 13-minute chain legitimately outlives the number
 * — turning this into a wall-clock cap would kill the very tasks backgrounding
 * exists for (epic AC6).
 */
export const BG_WAIT_TIMEOUT_MS = LEDGER_HOLD_INACTIVITY_MS; // 120 minutes
/**
 * How long to wait for an auto-resume follow-up to BEGIN after the last pending
 * task resolved (Story 47.1 AC4).
 *
 * DERIVED, not copied. This grace and the stream-side tracker hold
 * ({@link TRACKER_HOLD_GRACE_MS}, see its doc comment in streamHandler for the
 * full reasoning) wait for the SAME event: a resolved notification's auto-resume
 * generation reaching its first token, i.e. one API roundtrip (TTFT) on a
 * context that may be large and may retry. Two independent literals for one
 * physical wait is how they drifted — the stream side was raised to 30s while
 * this one stayed at the original 8s, so the poller declared "no follow-up"
 * while a follow-up was still being generated and the orphaned generation became
 * the seed of the next stale-result loop. Importing makes re-divergence
 * impossible by construction.
 *
 * Why 8s was too short, in numbers: the 47.1 probe (§29(e),
 * scripts/probe-47.1-turn-attribution.mjs) measured ttft_ms 1,058–1,852ms for a
 * TRIVIAL haiku prompt in a clean room — that is the floor, and a real follow-up
 * starts with a loaded context. 8s left almost no margin above the best case.
 *
 * Cost of the change (deliberate, not overlooked): when there genuinely is no
 * follow-up, the poller now settles up to 22s later than before. That is
 * acceptable — the hard cap ({@link BG_WAIT_TIMEOUT_MS}), the amber waiting card
 * and the Stop button are all unchanged, so the user is never without an exit.
 * Shortening a bound to make the symptom disappear is explicitly off the table.
 */
export const BG_FOLLOWUP_GRACE_MS = TRACKER_HOLD_GRACE_MS;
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
  /**
   * Whether a human-input wait (permission / plan approval / question) is parked on this turn
   * right now. Waiting on a person is by-design indefinite and writes nothing to the file, so
   * while it is true the silence budget does not run — the same rule the stream-side hold
   * applies (ISSUE-145). Without it a follow-up that asked for approval while the user was away
   * reached the deadline, and the turn end settled the card as a denial nobody made (SR-A v2 #2).
   */
  humanWaitPending?: () => boolean;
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
  /**
   * RU-01.2.1 v2 #57: a watch with no stream to re-broadcast to yet (a stopped turn's detached
   * follow-up — nothing shows it until it begins). Called once, at the first completion notice
   * the tail shows — the sign the engine is about to resume on its own — and what it returns
   * becomes {@link callbacks} for that notice and every record after it. Returning undefined
   * leaves the records unbroadcast (the watch was released meanwhile). Awaited — the watch may
   * first let the stream of its previous follow-up finish ending (see onFollowUpEnd).
   */
  onFirstNotification?: () => StreamCallbacks | undefined | Promise<StreamCallbacks | undefined>;
  /**
   * RU-01.2.1 v2 verify56 신규-A: a watch shows each detached follow-up on its own. A follow-up
   * (the records after a completion notice) that reaches end_turn while other tasks are still
   * pending is over — nothing generates until the next notice — so the poller calls this (the
   * watch ends that follow-up's stream) and reads on for the next notice, which calls
   * onFirstNotification again. Without it the wait holds until every task is done: a post-turn
   * wait keeps the turn it belongs to open for all of that turn's tasks.
   */
  onFollowUpEnd?: () => void;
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

/**
 * Exported for `sessionTailState.ts` (Story BS-20), which classifies the same
 * records for a different question. Shared rather than copied: which FIELD of a
 * record carries its text is a fact about the SDK's transcript format, and two
 * readings of it drift the moment the format gains a shape.
 */
export function blockText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return (content as RawContentBlock[])
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join(' ');
  }
  return '';
}

/**
 * Extract task-notification text from any record shape that can carry it:
 * queue-operation (enqueue), attachment (queued-command display), user (injected).
 * Exported for the same reason as {@link blockText}.
 *
 * Every text-bearing field is declared `unknown` and routed through {@link blockText}
 * because the transcript does NOT guarantee a string in any of them: an `attachment`
 * record for a queued command carries `prompt` as an ARRAY of content blocks, the same
 * shape `message.content` uses. This function used to declare those fields as strings
 * and hand the value straight to the caller, which made the declared return type a
 * lie — the array flowed on to `parseTaskNotification` and threw on `.trim()`. Since
 * `blockText` is already the one place that knows how a record carries text, widening
 * the input here and reusing it removes the second, wrong answer rather than adding a
 * guard on top of it (found by review of Story BS-20 on 16 real transcripts).
 */
export function notificationTextFrom(raw: {
  type?: string;
  content?: unknown;
  attachment?: { prompt?: unknown };
  message?: { content?: unknown };
}): string {
  if (raw.type === 'queue-operation' || raw.type === 'attachment') {
    return blockText(raw.content ?? raw.attachment?.prompt);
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
    // Pending ids whose launch record has been read so far in this window. A notice
    // that names only its TASK resolves the entry task_started bound to that task —
    // but only when it comes after that entry's own launch: an earlier run of the same
    // (resumed) task left a completion notice of its own further up, and that one
    // must not take the current run down with it.
    const launchedInWindow = new Set<string>();
    for (const line of buf.toString('utf8').split('\n')) {
      if (tracker.pending === 0) break;
      // Cheap pre-filter: skip lines that reference no pending id and carry no notice.
      const named = pendingIds.filter((id) => line.includes(id));
      for (const id of named) launchedInWindow.add(id);
      if (named.length === 0 && !line.includes('task-notification')) continue;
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
      // Story 47.4 (QA 47.4-CONSIST-001): resolution requires a status HERE too.
      // A notification with no `<status>` is a progress report, not a completion,
      // and resolving on one kills a live task — the same reason every other
      // resolution site carries this condition. Unreachable on today's corpus
      // (no record carries an id without a status, and the pre-filter above only
      // admits lines naming a pending id), which is why it is written down
      // rather than left resting on the data staying that way.
      // Unlike the poll loop and the CLI drain, this site hangs no "sighting"
      // side effects off the parse, so the condition belongs in the resolution
      // predicate rather than above it.
      if (!notif?.status) continue;
      if (notif.toolUseId) {
        if (tracker.hasPending(notif.toolUseId)) {
          tracker.trackTaskDone(notif.toolUseId);
          log.info(`${logPrefix} reconcile: notification for ${notif.toolUseId.slice(-8)} already recorded (${raw.type}) — resolved without waiting, remaining=${tracker.pending}`);
        }
        continue;
      }
      const boundId = notif.taskId ? tracker.pendingIdForTask(notif.taskId) : undefined;
      if (boundId && launchedInWindow.has(boundId)) {
        tracker.trackTaskDone(undefined, notif.taskId);
        log.info(`${logPrefix} reconcile: task-id-only notification for ${boundId.slice(-8)} already recorded (${raw.type}) — resolved without waiting, remaining=${tracker.pending}`);
      }
    }
  } catch {
    /* reconcile is best-effort; the poll loop remains the authority */
  }
}

/** How far back the wait's starting offset looks for a line start. */
const LINE_START_SCAN_BYTES = 64 * 1024;

/**
 * The start of the line that contains byte offset `size` — the wait's first read
 * must begin on a line boundary, for the same reason every later read ends on one
 * (see the poll loop): a record being written when the wait begins would otherwise
 * be read from its middle and lost. Falls back to `size` when no line start is in
 * reach (a single record larger than the scan).
 */
function lineStartAtOrBefore(filePath: string, size: number): number {
  const start = Math.max(0, size - LINE_START_SCAN_BYTES);
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, size - start, start);
    const lastNewline = buf.lastIndexOf(0x0a);
    if (lastNewline !== -1) return start + lastNewline + 1;
    return start === 0 ? 0 : size;
  } finally {
    closeSync(fd);
  }
}

/**
 * A completion notice with no tool-use-id: a RESUMED subagent's notice names only
 * its task. The tracker maps it back to the entry task_started bound to that task
 * (the same route the live stream takes — streamHandler); a notice whose task no
 * pending entry is bound to (a boot-orphan summary, Story 47.4 AC4) resolves
 * nothing. No UI emit either way — that stays tool-use-id-gated (forgery surface).
 */
function resolveByTaskId(tracker: BackgroundTaskTracker, taskId: string, what: string): void {
  const boundId = taskId ? tracker.pendingIdForTask(taskId) : undefined;
  if (!boundId) {
    log.info(`${what} has no tool-use-id and names no pending task — nothing resolved (pending=${tracker.pending})`);
    return;
  }
  tracker.trackTaskDone(undefined, taskId);
  log.info(`${what}: task-id ${taskId} resolved toolUseId=${boundId.slice(-8)}, remaining=${tracker.pending}`);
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
    humanWaitPending,
    logPrefix = '[BG-WAIT]',
    timeoutMs = BG_WAIT_TIMEOUT_MS,
    pollIntervalMs = BG_POLL_INTERVAL_MS,
    followUpGraceMs = BG_FOLLOWUP_GRACE_MS,
    onFirstNotification,
    onFollowUpEnd,
  } = opts;
  let callbacks = opts.callbacks;
  /** The first completion notice is the follow-up's anchor (below) and, for a watch with no
   *  stream yet, the moment it gets one (see onFirstNotification). */
  const sightNotification = async (): Promise<void> => {
    if (seenFirstNotification) return;
    seenFirstNotification = true;
    if (onFirstNotification) callbacks ??= await onFirstNotification();
  };

  if (!tracker.isWaiting) return true;

  // A pending task's notification may ALREADY be in the file (enqueued but
  // never injected before the stream closed) — resolve those before waiting
  // for new bytes, otherwise they would wait out the full timeout.
  reconcileExistingNotifications(filePath, tracker, logPrefix);

  const startedAt = Date.now();
  // A SILENCE budget (see BG_WAIT_TIMEOUT_MS), not a lifetime: every byte the
  // session writes re-arms it below, as the stream-side ledger hold re-arms on
  // every sign of progress. A fixed deadline cut off a healthy chain that simply
  // ran longer than the budget, notifications and follow-ups still arriving.
  let deadline = startedAt + timeoutMs;

  // Story 47.3 (AC5): name WHAT is being waited on and WHY it is in the ledger —
  // tool, registration path, age — not just id fragments. Diagnosing one ghost
  // wait used to require hand-reading the session JSONL; the tracker has held the
  // tool names all along (it consults them to reject ack lookalikes) and the
  // registration path was implicit in which function did the registering. Both
  // are now values, so this line and the timeout line below are meant to be
  // ENOUGH for a post-mortem.
  log.info(
    `${logPrefix} waiting for ${tracker.pending} background task(s): file=${filePath}, pending=[${tracker.pendingDescriptions.join(', ')}]`,
  );

  // Read cursor (always a line start) and the largest size seen (the silence clock).
  let lastSize = 0;
  let grownTo = 0;
  try {
    grownTo = existsSync(filePath) ? statSync(filePath).size : 0;
    lastSize = grownTo > 0 ? lineStartAtOrBefore(filePath, grownTo) : 0;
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
      // Growth — not an unfinished line waiting to be re-read — is the sign of life.
      if (currentSize > grownTo) {
        grownTo = currentSize;
        deadline = Date.now() + timeoutMs;
      }
      // A parked human-input wait holds the budget open (see humanWaitPending).
      if (humanWaitPending?.()) deadline = Date.now() + timeoutMs;
      if (currentSize > lastSize) {
        const tailSize = currentSize - lastSize;
        const fd = openSync(filePath, 'r');
        const buf = Buffer.alloc(tailSize);
        readSync(fd, buf, 0, tailSize, lastSize);
        closeSync(fd);
        // Consume only COMPLETE lines. A record still being written ends this read
        // without its newline; advancing past it threw away its head here (a parse
        // failure) and its tail on the next read (no line start) — the whole record,
        // a completion notice or the follow-up's end_turn among them, was lost. The
        // unfinished tail is read again, whole, once its newline lands. (Byte-level:
        // '\n' is a single byte in UTF-8, so the cut never splits a character.)
        const complete = buf.lastIndexOf(0x0a) + 1;
        lastSize += complete;

        const lines = buf.subarray(0, complete).toString('utf8').split('\n').filter((l) => l.trim());
        for (const line of lines) {
          let raw: {
            type?: string;
            uuid?: string;
            isSidechain?: boolean;
            message?: { content?: unknown; stop_reason?: string | null };
            content?: string;
            attachment?: { prompt?: string };
            toolUseResult?: unknown;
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
                  // 'jsonl-tail' distinguishes this from a live request-side flag
                  // in the wait log (AC5) — same registration, different reason.
                  tracker.trackToolUse(block.id, block.input, block.name, 'jsonl-tail');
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
            // A watch's follow-up ended with tasks still pending (see onFollowUpEnd): back to
            // waiting for the next notice — the same anchor rule, so nothing before it is
            // re-broadcast and the next follow-up gets its own stream.
            if (onFollowUpEnd && seenFirstNotification && lastAssistantStop === 'end_turn' && !tracker.isFullyDone) {
              log.info(`${logPrefix} follow-up ended with ${tracker.pending} background task(s) still pending — watching for the next notice`);
              seenFirstNotification = false;
              callbacks = opts.callbacks;
              onFollowUpEnd();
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
              // Story 47.4 (AC1): the verdict "a notification was sighted" is
              // taken HERE — above the id check — because the sighting itself
              // has side effects beyond resolution: it opens the re-broadcast
              // anchor and restarts the follow-up grace clock. A record with no
              // <status> is a Monitor PROGRESS event, not a completion, so
              // admitting it would open the anchor early (re-broadcasting records
              // already delivered live, the 2026-07-12 shape below) and restart
              // the grace on every progress line. Requiring the status at the
              // parse verdict keeps all of that identical for such records —
              // while an unknown status (`killed`) now passes, as it should.
              if (notif?.status) {
                await sightNotification();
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
                } else {
                  resolveByTaskId(tracker, notif.taskId, `${logPrefix} task-notification (${raw.type})`);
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
            // Same "sighting decides here" placement as the branch above — see
            // its comment for why the status belongs at the parse verdict.
            if (notif?.status) {
              await sightNotification();
              // Same grace restart as the queue-operation/attachment branch.
              if (tracker.isFullyDone) fullyDoneAt = Date.now();
              if (notif.toolUseId) {
                if (tracker.hasPending(notif.toolUseId)) {
                  tracker.trackTaskDone(notif.toolUseId);
                  log.info(`${logPrefix} task-notification: toolUseId=${notif.toolUseId.slice(-8)}, remaining=${tracker.pending}`);
                }
                // Emit AFTER the poller's own resolution — the callback's
                // internal trackTaskDone(id) is then an idempotent no-op.
                // (Id-less notifications are still NOT emitted, but the reason is
                // no longer the callback's no-id fallback — Story 47.4 deleted
                // that. What remains is the forgery surface: requiring the
                // tool-use-id keeps a PASTED notification-lookalike from painting
                // a live card, narrowing it to exact live-id collisions.)
                callbacks?.onTaskNotification?.({
                  taskId: notif.taskId,
                  status: notif.status,
                  summary: notif.summary,
                  toolUseId: notif.toolUseId,
                });
              } else {
                resolveByTaskId(tracker, notif.taskId, `${logPrefix} task-notification`);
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
                tracker.trackToolResult(block.tool_use_id, resultText, raw.toolUseResult);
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

  // The last line a ghost wait ever writes — so the forensics have to END here.
  log.warn(`${logPrefix} timed out: pending=${tracker.pending}, followUpActive=${followUpActive}, elapsed=${Date.now() - startedAt}ms, unresolved=[${tracker.pendingDescriptions.join(', ')}]`);
  return false;
}
