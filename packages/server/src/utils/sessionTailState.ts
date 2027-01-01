/**
 * Story BS-20 — "is this session still generating?", answered from the RECORDS at
 * the tail of its transcript instead of from how long ago the file was touched.
 *
 * The resident-engine registry used to answer that question with the transcript's
 * mtime inside the idle window, which cannot tell "writing right now" from "finished
 * writing a moment ago" and so was wrong in BOTH directions: a session that ended its
 * turn counted as busy for the whole window (blocking an account switch's recycle),
 * while a detached follow-up parked on a 20-minute tool wrote nothing and looked idle
 * (the 2026-07-13 reclamation of a live generation). The records themselves say which
 * of the two it is.
 *
 * A session is SETTLED — not generating — only when all three hold:
 *   (a) the last turn ENDED — its last assistant record's `stop_reason` is
 *       `end_turn`, or it closed on one of the two records the engine writes for a
 *       turn that ends any other way (a stop marker, a synthetic API-error answer —
 *       see `turnEnded` below) — and no completion notification was delivered to
 *       the engine after that (that notification makes the engine answer it — the gap
 *       before its first assistant record is live);
 *   (b) every `tool_use` has its matching `tool_result`;
 *   (c) no background task launched in the transcript is still awaiting its completion
 *       notification.
 * (a) and (c) are not redundant: between them lies the state where the engine reached
 * `end_turn` and is PARKED waiting for a background task's notification, which will
 * make it resume generating on its own. Reclaiming there means the notification
 * arrives with no engine left to pick it up.
 *
 * The records come from the incremental transcript cache (claudeTranscriptCache) — the
 * WHOLE transcript, re-read only past what it already parsed. A bounded tail window
 * cannot hold the ledger: a background task can run for hours while its conversation
 * writes far more than any window after its launch, and a launch that fell off the
 * window's front edge was never registered at all — the task vanished from the bar and
 * the session read as settled (RU-01.1.2 v2 #3). The poller's tail walk keeps its own
 * lifetime (incremental on top of a live wait); historyParser converts for display;
 * this answers one question over the parsed records. What must not diverge IS
 * shared — `parseTaskNotification` for notification syntax, `BackgroundTaskTracker`
 * for the background ledger, `blockText`/`notificationTextFrom` for record shape, and
 * the poller's own `end_turn` test for "the turn is over". Only the traversal and the
 * final verdict are new.
 */
import { stat } from 'fs/promises';
import type { RawJSONLMessage } from '@hammoc/shared';

import { claudeTranscriptCache } from '../services/claudeTranscriptCache.js';
import { parseTaskNotification } from '../services/historyParser.js';
import { isApiErrorRecord, isStopMarkerText } from '../services/scriptRunner/transcriptJudge.js';
import { blockText, notificationTextFrom } from './backgroundTaskPoller.js';
import {
  BackgroundTaskTracker,
  TASK_STOP_TOOL,
  parseBackgroundLaunchAck,
  parseTaskStopResult,
} from './backgroundTaskTracker.js';

export interface SessionTailState {
  /** True when the tail says the session reached a settled state (all three conditions above). */
  settled: boolean;
  /**
   * Epoch ms of the last write to the transcript — the origin of the silence clock the
   * registry caps an unsettled verdict with. Taken from the file's mtime rather than a
   * record's `timestamp` field: it is the same fact, needs no parsing, is present even
   * when the last line is a partial write, and the `stat` that reads it is the one this
   * function already performs before reading the records.
   */
  lastWriteMs: number;
  /**
   * ISSUE-134: the individual tasks behind condition (c) — every background launch in
   * the transcript whose completion notification never arrived.
   *
   * This is the SAME ledger `settled` already stands on (`tracker.pending === 0` is
   * exactly `backgroundTasks.length === 0`), published as a list instead of collapsed
   * to a count. Deriving it here rather than in a fourth JSONL reader is the whole
   * point: the traversal that decides "unsettled because something is still running"
   * is the only place that already knows WHICH somethings those are.
   */
  backgroundTasks: SurvivingLaunch[];
  /**
   * Background launches whose completion notification said something OTHER than
   * `completed` — `stopped` / `killed` / `failed` — and which launched an OS process
   * (a shell command; agents leave nothing to re-check).
   *
   * These are resolved for `settled` and absent from `backgroundTasks`: the transcript's
   * word is that they are over. The list exists because that word is not always true.
   * An engine that boots with `--resume` and finds a launch it has no completion record
   * for — the previous engine was retired with the command still running — declares it
   * `stopped` without looking at the OS (its in-process handle is gone, so it cannot).
   * The process-survival view re-checks each of these against the process table and
   * keeps listing the ones that are demonstrably still running. Publishing them from
   * the same traversal is, again, the alternative to a fourth JSONL reader.
   */
  declaredDoneLaunches: SurvivingLaunch[];
}

/**
 * One background launch still awaiting its completion notification, with everything
 * the transcript knows about it. Liveness is NOT here — it comes from the filesystem
 * and the process table, which is a different question asked by a different layer.
 */
export interface SurvivingLaunch {
  toolUseId: string;
  toolName: string;
  /** Bounded, human-readable summary of what was launched (command text / agent prompt). */
  description: string;
  /**
   * The literal shell text of a Bash/PowerShell launch, kept apart from `description`.
   *
   * These are two different facts that usually disagree: `description` prefers the
   * model's own summary ("Run the full suite"), which is what a human should read, while
   * this is the string that actually reaches the shell — and therefore the only one that
   * can be recognised in a process's argv when the user asks to kill the task. Null for
   * tools that launch no process (Agent, SendMessage).
   */
  command: string | null;
  /** Engine-assigned short id from the launch ack, when the ack carried one. */
  taskId: string | null;
  /** Output file named by the launch ack, when the ack carried one. */
  outputPath: string | null;
  /** Epoch ms of the launching record's `timestamp`, when it parses. */
  launchedAt: number | null;
  /**
   * Epoch ms of the launch acknowledgement's record, when it parses. The launched
   * process came into being between `launchedAt` and this — the window that ties a
   * process in the OS table to THIS launch rather than to any other process that
   * happens to run the same command text (backgroundTaskService).
   */
  ackedAt: number | null;
}

/** Cap on a derived description — a launched command can be a whole heredoc. */
const DESCRIPTION_MAX_CHARS = 200;
/** Cap on the retained shell text. A prefix is enough: process attribution is a
 *  containment test, and a shorter needle can only ever be MORE forgiving. */
const COMMAND_MAX_CHARS = 400;

/**
 * What to call a launch in the UI, from the tool's own input.
 *
 * The fields consulted are the ones the background-capable tools actually carry:
 * Bash/PowerShell put the shell text in `command` and an author-written summary in
 * `description`; Agent puts the task in `prompt` with a short `description`. The
 * human-written summary wins when present because it is what the author meant the
 * call to be called; the raw command is the fallback that is always there.
 */
function describeLaunch(toolName: string, input: unknown): string {
  const obj = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const pick = (key: string): string | null => {
    const v = obj[key];
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  };
  const text = pick('description') ?? pick('command') ?? pick('prompt') ?? pick('message') ?? toolName;
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > DESCRIPTION_MAX_CHARS ? `${flat.slice(0, DESCRIPTION_MAX_CHARS)}…` : flat;
}

/** The shell text of a launch, when the tool has one. */
function commandOf(input: unknown): string | null {
  const obj = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const command = obj.command;
  if (typeof command !== 'string' || !command.trim()) return null;
  return command.slice(0, COMMAND_MAX_CHARS);
}

/**
 * The record fields this traversal reads. Structural, no shared semantics.
 *
 * The text-bearing fields are `unknown` rather than `string` on purpose: a queued-command
 * `attachment` carries its prompt as an ARRAY of content blocks, so declaring a string
 * here would only make the compiler agree with an assumption the transcript does not
 * honour. `notificationTextFrom` is what turns any of these shapes into text.
 */
interface TailRecord {
  type?: string;
  isSidechain?: boolean;
  content?: unknown;
  attachment?: { prompt?: unknown };
  message?: { content?: unknown; stop_reason?: string | null };
  /** ISO 8601 write time the SDK stamps on every record — a launch's "when". */
  timestamp?: unknown;
  /** The engine's structured tool result — for a shell, whether it launched a background task. */
  toolUseResult?: unknown;
}

/** A user record's own text — its string content or its text blocks, joined the way the
 *  runner's judge joins them, so the strict stop-marker match reads the same text there. */
function userText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as TailBlock[]).map((b) => (b?.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('');
}

interface TailBlock {
  type?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  text?: unknown;
}

/**
 * Read a session transcript's records and judge whether it settled.
 *
 * Asynchronous and incremental: the records come from the transcript cache, which
 * reads only the bytes appended since its last read of this file and yields the event
 * loop between chunks — the callers ask about many sessions in a row (session list,
 * switch guard, idle sweep, LRU) while other sessions stream (ISSUE-139, RU-02 v2 #5).
 *
 * Never throws. Every failure resolves to `null` or to skipping the record that caused
 * it, and that is enforced by the traversal's own guards rather than by which record
 * shapes happen to exist today — the switch guard reaches this from an Express handler
 * that forwards no rejection, so an escaping error costs a request its response instead
 * of producing a wrong verdict.
 *
 * @returns the verdict, or `null` when it cannot be reached at all — the file is
 *   absent, unreadable, or holds no intact record. Callers treat `null` as NOT
 *   generating; see the registry's `isGeneratingToDisk` for why that direction is the
 *   safe one.
 */
export async function readSessionTailState(filePath: string): Promise<SessionTailState | null> {
  try {
    const { size, mtimeMs } = await stat(filePath);
    if (size <= 0) return null; // empty transcript — nothing to judge
    // Story 66.2 (AC 6): a probe — the verdict needs every record, but checking a conversation
    // (resident-engine reclaiming, the live count, background tasks) must not push the
    // conversations being worked in out of the cache.
    return judgeTail(await claudeTranscriptCache.getRecords(filePath, undefined, { purpose: 'probe', reader: 'tail' }), mtimeMs);
  } catch {
    return null;
  }
}

/** The verdict over a transcript's records (see the module doc for the three conditions). */
function judgeTail(records: readonly unknown[], lastWriteMs: number): SessionTailState | null {
  const tracker = new BackgroundTaskTracker();
  /**
   * Tool calls of the turn IN PROGRESS whose result has not come back. Kept SEPARATE
   * from the tracker: the tracker only ledgers calls that went to the background, so an
   * ordinary long-running tool — the 20-minute build of the 2026-07-13 incident — is
   * visible here and nowhere else.
   *
   * Emptied at every `end_turn` the traversal below meets. A turn cannot REACH
   * `end_turn` with one of its own calls unanswered, because the model closes a turn
   * only after every result has been fed back to it — so a call still open when a turn
   * closes belongs to a turn that was ABANDONED: an AskUserQuestion the user never
   * answered, a tool interrupted with Escape, a rewound branch. Carrying those forward
   * kept a session that is in ACTIVE use unsettled indefinitely (its silence clock
   * never runs out, so the cap never retires the verdict), which is precisely the false
   * busy AC11 exists to remove.
   *
   * Missing halves err toward "busy", never toward "settled": a result whose call the
   * transcript does not hold deletes an id that was never added, which is harmless, while
   * a call whose result is not there reads as outstanding until the next `end_turn`
   * retires it — the conservative direction, and bounded by the registry's silence cap.
   * Note this cannot be argued from "a result always follows its call toward the end of
   * the file": real transcripts do carry a `tool_result` LINE ahead of its `tool_use`.
   */
  const outstandingToolUses = new Set<string>();
  /**
   * ISSUE-134: everything the transcript said about each launch, keyed by tool-use id.
   *
   * Populated for EVERY tool call in the transcript, not only the ones that end up pending:
   * a call's detail (name, input, time) arrives on the `tool_use` record, while the
   * verdict that it went to the background arrives later on its `tool_result`. Filtering
   * at collection time would need the answer before it exists, so collection is
   * unconditional and the tracker does the filtering at the end. One entry per tool call
   * — small beside the parsed records it is derived from.
   */
  const launchDetail = new Map<string, SurvivingLaunch>();
  /** Tool-use ids a notification resolved with a non-`completed` status (see `declaredDoneLaunches`). */
  const declaredDoneIds = new Set<string>();
  /** Tool-use ids of `TaskStop` calls — only their results can stop a launch, so a
   *  result that merely quotes the stop wording (Read, Grep) stops nothing. */
  const stopCallIds = new Set<string>();
  /**
   * The last main-chain turn is over. Three records end one: an assistant record whose
   * `stop_reason` is `end_turn`; the engine's synthetic API-error answer (usage limit,
   * overload, billing — `stop_reason: "stop_sequence"`, the record the turn's error
   * result is written over); and the user-text stop marker a stopped turn leaves instead
   * of any `end_turn` (RU-01.1.2 v2 #12·verify7 신규-A — a stopped or rate-limited
   * session read as generating for the whole silence cap). The last two are the rules
   * the runner's transcript judge already reads them by, shared so the two verdicts on
   * "this turn is over" cannot drift apart.
   */
  let turnEnded = false;
  /** A completion notification was fed to the engine after the last assistant record. */
  let notificationAwaitsReply = false;
  let sawRecord = false;

  for (const record of records) {
    // One try around the WHOLE record. "Answers null, never throws" is the contract
    // all four call sites are built on, and it has
    // to hold as a property of this loop instead of as an audit of the record shapes
    // that exist today — a queued-command attachment carrying its prompt as a block
    // array was enough to break it, and the switch guard counts through an Express
    // handler that forwards no rejection, so the request simply never answers. A record
    // this traversal cannot read is skipped, exactly like mid-write junk.
    try {
      const raw = record as TailRecord;
      // Counted before the sidechain skip: a transcript holding only subagent records is
      // still informative — it means the parent turn is waiting on that subagent.
      sawRecord = true;
      // Subagent sidechain records must not drive main-turn state (poller's rule).
      if (raw.isSidechain === true) continue;

      if (raw.type === 'assistant') {
        turnEnded = raw.message?.stop_reason === 'end_turn' || isApiErrorRecord(raw as RawJSONLMessage);
        notificationAwaitsReply = false;
        // A turn boundary retires its own tool ledger — but NOT the background one: an
        // engine parked at `end_turn` awaiting a completion notification is exactly the
        // state condition (c) exists for, and it resumes generating on its own. Ordered
        // ahead of this record's own calls so the contradictory shape (`end_turn`
        // carrying unanswered calls) errs busy rather than settled.
        if (turnEnded) outstandingToolUses.clear();
        const content = raw.message?.content;
        if (Array.isArray(content)) {
          for (const block of content as TailBlock[]) {
            if (block.type === 'tool_use' && block.id) {
              outstandingToolUses.add(block.id);
              tracker.trackToolUse(block.id, block.input, block.name, 'jsonl-tail');
              if (block.name === TASK_STOP_TOOL) stopCallIds.add(block.id);
              const at = typeof raw.timestamp === 'string' ? Date.parse(raw.timestamp) : NaN;
              launchDetail.set(block.id, {
                toolUseId: block.id,
                toolName: block.name ?? 'Tool',
                description: describeLaunch(block.name ?? 'Tool', block.input),
                command: commandOf(block.input),
                taskId: null,
                outputPath: null,
                launchedAt: Number.isFinite(at) ? at : null,
                ackedAt: null,
              });
            }
          }
        }
        continue;
      }

      // A completion notification resolves its background task. It rides three record
      // shapes (user / queue-operation / attachment), and a notification with no
      // `<status>` is a PROGRESS report — it resolves nothing, same as everywhere else.
      const notifText = notificationTextFrom(raw);
      if (notifText) {
        const notif = parseTaskNotification(notifText);
        if (notif?.status && notif.toolUseId) {
          tracker.trackTaskDone(notif.toolUseId);
          if (notif.status !== 'completed') declaredDoneIds.add(notif.toolUseId);
        } else if (notif?.status) {
          // A notice that names only tasks — the "didn't finish before the previous
          // session ended" summary a resumed engine writes for launches the previous
          // engine left behind (one notice can name several shells). Each task id the
          // launch ack bound resolves its launch; one bound to nothing (another
          // process's task, the summary's `__orphan_summary__` marker) resolves
          // nothing, as Story 47.4 requires. Over the whole transcript this is the
          // only end such a launch ever gets (RU-01.1.2 v2 verify2 신규-A).
          for (const taskId of notif.taskIds) {
            const boundId = tracker.pendingIdForTask(taskId);
            if (!boundId) continue;
            tracker.trackTaskDone(undefined, taskId);
            if (notif.status !== 'completed') declaredDoneIds.add(boundId);
          }
        }
        // Delivered to the engine (a user / attachment record — a queue-operation
        // enqueue alone may never be) → the engine now owes a reply. Until its first
        // assistant record lands, the `end_turn` before the notification is stale.
        if (notif && (raw.type === 'user' || raw.type === 'attachment')) notificationAwaitsReply = true;
      }

      if (raw.type !== 'user') continue;
      const content = raw.message?.content;
      if (Array.isArray(content)) {
        for (const block of content as TailBlock[]) {
          if (block.type === 'tool_result' && block.tool_use_id) {
            outstandingToolUses.delete(block.tool_use_id);
            // A launch acknowledgement REGISTERS the id as a background task instead of
            // resolving it; anything else resolves one we thought was backgrounded.
            const resultText = blockText(block.content);
            const isAck = tracker.trackToolResult(block.tool_use_id, resultText, raw.toolUseResult);
            // The ack is the ONLY record that names the task's output file (ISSUE-134).
            // Guarded by the tracker's own ack verdict, so a result that merely quotes
            // an ack cannot paint a path onto an unrelated call.
            const ack = isAck ? parseBackgroundLaunchAck(resultText) : null;
            const detail = launchDetail.get(block.tool_use_id);
            if (detail && ack) {
              detail.taskId = ack.taskId;
              detail.outputPath = ack.outputPath;
              const ackAt = typeof raw.timestamp === 'string' ? Date.parse(raw.timestamp) : NaN;
              detail.ackedAt = Number.isFinite(ackAt) ? ackAt : null;
            }
            // The ack's task id is what a notice naming only the task resolves by —
            // bound only for a launch the tracker accepted, so a quoted marker binds nothing.
            if (ack?.taskId && tracker.hasPending(block.tool_use_id)) {
              tracker.trackTaskStarted(block.tool_use_id, ack.taskId);
            }
            // A successful stop ends the launch its task id is bound to, and the engine
            // writes no notification after it — the same "declared over" a `stopped`
            // notice is, so a shell goes to the process re-check (RU-01.1.2 v2 verify3 신규-B).
            const stoppedTaskId = stopCallIds.has(block.tool_use_id) ? parseTaskStopResult(resultText) : null;
            const stoppedId = stoppedTaskId ? tracker.pendingIdForTask(stoppedTaskId) : undefined;
            if (stoppedTaskId && stoppedId) {
              tracker.trackTaskDone(undefined, stoppedTaskId);
              declaredDoneIds.add(stoppedId);
            }
          }
        }
      }
      // A stopped turn's last word. Same boundary as `end_turn`: the calls it abandoned
      // and a notification it will no longer answer are retired, the background ledger
      // is not (a task launched before the stop still reports, and the engine answers).
      if (isStopMarkerText(userText(content))) {
        turnEnded = true;
        outstandingToolUses.clear();
        notificationAwaitsReply = false;
      }
    } catch {
      continue; // a record shape this traversal cannot read (mid-write junk never parsed)
    }
  }

  if (!sawRecord) return null;

  // `end_turn` is the poller's own end-of-turn test, reused rather than restated. The
  // allow-list points at the ONE terminal `stop_reason` on purpose: listing "values that
  // mean over" instead would read a continuation signal the SDK adds later as an ending
  // and kill a live generation. The two other turn ends (`turnEnded`) are whole records
  // the engine writes only for a turn that is over, not `stop_reason` values. The cost
  // of this direction — an unrecognized terminal value reading as unsettled — is bounded
  // by the registry's silence cap, so it cannot become permanent.
  const settled = turnEnded
    && !notificationAwaitsReply
    && outstandingToolUses.size === 0
    && tracker.pending === 0;

  // The pending ledger, published as the list it has always been internally. An id the
  // tracker holds but the transcript never showed a `tool_use` for (the request-side flag
  // registered it without a describing record) still deserves a row — it IS running — so it degrades to a name-less
  // placeholder rather than vanishing.
  const backgroundTasks: SurvivingLaunch[] = [...tracker.pendingToolUseIds].map(
    (id) =>
      launchDetail.get(id) ?? {
        toolUseId: id,
        toolName: 'Tool',
        description: '',
        command: null,
        taskId: null,
        outputPath: null,
        launchedAt: null,
        ackedAt: null,
      },
  );

  // Launches the transcript declared over without a `completed` — only those with a
  // command, since only a command can be looked for in a process's argv. An id still
  // pending (a later re-launch under the same id cannot happen; ids are unique) or
  // one whose launch record the transcript does not hold has nothing to re-check and is
  // skipped.
  const declaredDoneLaunches: SurvivingLaunch[] = [];
  for (const id of declaredDoneIds) {
    const detail = launchDetail.get(id);
    if (detail?.command && !tracker.pendingToolUseIds.has(id)) declaredDoneLaunches.push(detail);
  }

  return { settled, lastWriteMs, backgroundTasks, declaredDoneLaunches };
}
