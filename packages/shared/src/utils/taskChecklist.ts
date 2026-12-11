/**
 * Task-list checklist replay (pure part — shared since Story 57.3).
 *
 * The task tools each report only their OWN slice of the shared task list: a
 * create returns one new task, an update returns which field changed and no
 * subject at all. Only TaskList carries the whole list, and the agent calls it
 * rarely — so a card that renders just its own result can never show the list
 * as it stands.
 *
 * Instead we replay every task call in conversation order and keep a running
 * list, recording the snapshot AS OF each call. Every task event then renders a
 * complete, current checklist, and scrolling the transcript shows the list
 * filling in and getting checked off.
 *
 * Story 57.3: the server replays the part of the conversation before the client's
 * history window and ships the END STATE of that replay; the client continues the
 * replay from it. The replay is a sequential state machine whose whole state is
 * the row list, so "start state + replay of the rest" yields the same snapshots
 * as a replay of everything. Both sides run this one function.
 */

import type { HistoryMessage } from '../types/history.js';

export type TaskChecklistStatus = 'pending' | 'in_progress' | 'completed';

export interface TaskChecklistRow {
  /** Task id as reported by the tools. Empty for an optimistic pre-result create. */
  id: string;
  subject: string;
  status: TaskChecklistStatus;
}

/** One task-tool call, in conversation order. */
export interface TaskToolCall {
  /** Key the rendering card looks its snapshot up by. */
  key: string;
  toolName: string;
  toolInput?: Record<string, unknown>;
  /** Result text. Undefined while the call is still running. */
  output?: string;
  /** Errored / user-denied calls are replayed as no-ops and get no snapshot. */
  failed?: boolean;
}

/** Tools that participate in the replayed task list. */
export const TASK_CHECKLIST_TOOLS: ReadonlySet<string> = new Set([
  'TaskCreate',
  'TaskUpdate',
  'TaskGet',
  'TaskList',
]);

export function isTaskChecklistTool(toolName: string): boolean {
  return TASK_CHECKLIST_TOOLS.has(toolName);
}

/**
 * Result-text shapes of the task tools. These live in the bundled agent binary
 * and are plain text, not JSON — the formats below were verified empirically
 * against the running CLI. Single source of truth: `toolUtils` parses the same
 * shapes for its single-card fallback.
 */
export const TASK_RESULT_PATTERNS = {
  /** TaskCreate: `Task #7 created successfully: Build the parser` */
  created: /^Task #(\d+) created successfully:\s*([\s\S]*)$/,
  /** TaskGet line 1: `Task #2: Render the rows` */
  detailSubject: /^Task #(\d+):\s*(.*)$/m,
  /** TaskGet line 2: `Status: completed` */
  detailStatus: /^Status:\s*([a-z_]+)/m,
  /** TaskList row: `#1 [in_progress] Wire the parser` */
  listRow: /^#(\d+)\s+\[([a-z_]+)\]\s+(.*)$/,
  /**
   * TaskUpdate success: `Updated task #3 status` (a completion note may follow). A failed
   * update returns its error text instead (`Task not found`, `Failed to delete task`, or a
   * TaskCompleted hook's reason) — with no `is_error` on the block.
   */
  updated: /^Updated task #(\d+)\b/,
} as const;

/**
 * True when an engine's structured tool result reports a failed task-tool call. TaskUpdate
 * reports failure as DATA — `{ success: false, taskId, updatedFields: [], error }` on the
 * transcript line's `toolUseResult` / the live SDK message's `tool_use_result` — and the
 * tool_result block it maps to carries no `is_error`. Whoever derives a tool's success from
 * `is_error` must also consult this, or a failed update reads as a successful one.
 */
export function isFailedTaskToolResult(structured: unknown): boolean {
  if (!structured || typeof structured !== 'object') return false;
  const result = structured as { success?: unknown };
  return result.success === false && 'taskId' in structured;
}

const KNOWN_STATUSES: ReadonlySet<string> = new Set(['pending', 'in_progress', 'completed']);

export function normalizeTaskStatus(raw: string | undefined): TaskChecklistStatus {
  return raw === 'completed' ? 'completed' : raw === 'in_progress' ? 'in_progress' : 'pending';
}

/** Parse the rows of a TaskList result. Lines that are not `#id [status] subject` are ignored. */
export function parseTaskListRows(output: string): TaskChecklistRow[] {
  const rows: TaskChecklistRow[] = [];
  for (const line of output.split('\n')) {
    const m = line.match(TASK_RESULT_PATTERNS.listRow);
    if (m && KNOWN_STATUSES.has(m[2])) {
      rows.push({ id: m[1], subject: m[3].trim(), status: normalizeTaskStatus(m[2]) });
    }
  }
  return rows;
}

function readTaskId(input: Record<string, unknown> | undefined): string {
  const raw = input?.taskId;
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (typeof raw === 'number') return String(raw);
  return '';
}

function readSubject(input: Record<string, unknown> | undefined): string | undefined {
  const raw = input?.subject;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/**
 * Replay task calls in order. Returns, per call key, the full list as of that
 * call (a call gets no entry when it changed nothing we can display — its card
 * then falls back to ordinary rendering rather than showing a misleading list),
 * plus the replay's end state.
 *
 * `initial` is a previous replay's end state (Story 57.3 — the history before the
 * client's window). The state is kept in insertion order, not display order, so
 * restoring it reproduces the replay exactly.
 */
export function replayTaskChecklist(
  calls: readonly TaskToolCall[],
  initial: readonly TaskChecklistRow[] = [],
): { snapshots: Map<string, TaskChecklistRow[]>; state: TaskChecklistRow[] } {
  /** Identified tasks, keyed by task id. */
  const byId = new Map<string, TaskChecklistRow>();
  /** Creates still in flight — the id only arrives with the result. */
  const inFlight: TaskChecklistRow[] = [];
  for (const row of initial) {
    if (row.id) byId.set(row.id, { ...row });
    else inFlight.push({ ...row });
  }
  const snapshots = new Map<string, TaskChecklistRow[]>();

  const snapshot = (): TaskChecklistRow[] => [
    ...[...byId.values()].sort((a, b) => Number(a.id) - Number(b.id)),
    ...inFlight,
  ].map((row) => ({ ...row }));

  for (const call of calls) {
    // A failed/denied call did not change the list.
    if (call.failed) continue;

    switch (call.toolName) {
      case 'TaskCreate': {
        const m = call.output?.match(TASK_RESULT_PATTERNS.created);
        if (m) {
          byId.set(m[1], { id: m[1], subject: m[2].trim(), status: 'pending' });
          break;
        }
        // Still running: show the requested subject right away, id unknown.
        const subject = readSubject(call.toolInput);
        if (!subject) continue;
        inFlight.push({ id: '', subject, status: 'pending' });
        break;
      }

      case 'TaskUpdate': {
        // The update RESULT carries no subject, only which field changed, so the
        // input is the authoritative description of the change.
        const id = readTaskId(call.toolInput);
        if (!id) continue;
        // A settled update that did not report success changed nothing — the engine
        // returns a failed update as plain text with no error flag. Still running (no
        // output yet): show the requested change right away.
        if (call.output !== undefined && !TASK_RESULT_PATTERNS.updated.test(call.output)) continue;
        const rawStatus = typeof call.toolInput?.status === 'string' ? call.toolInput.status : undefined;
        if (rawStatus === 'deleted') {
          if (!byId.delete(id)) continue;
          break;
        }
        const existing = byId.get(id);
        byId.set(id, {
          id,
          // An update to a task we never saw created (earlier session, compacted
          // away) has no subject anywhere — label it by id rather than drop it.
          subject: readSubject(call.toolInput) ?? existing?.subject ?? `#${id}`,
          status: rawStatus ? normalizeTaskStatus(rawStatus) : existing?.status ?? 'pending',
        });
        break;
      }

      case 'TaskGet': {
        const subj = call.output?.match(TASK_RESULT_PATTERNS.detailSubject);
        if (!subj) continue;
        const st = call.output?.match(TASK_RESULT_PATTERNS.detailStatus);
        byId.set(subj[1], {
          id: subj[1],
          subject: subj[2].trim(),
          status: normalizeTaskStatus(st?.[1]),
        });
        break;
      }

      case 'TaskList': {
        // Authoritative resync — but only when the result actually parsed. An
        // unrecognized shape must never wipe the list we accumulated.
        if (!call.output) break; // still running: show what we have so far
        const rows = parseTaskListRows(call.output);
        if (rows.length === 0) continue;
        byId.clear();
        inFlight.length = 0;
        for (const row of rows) byId.set(row.id, row);
        break;
      }

      default:
        continue;
    }

    const rows = snapshot();
    if (rows.length > 0) snapshots.set(call.key, rows);
  }

  return {
    snapshots,
    state: [...byId.values(), ...inFlight].map((row) => ({ ...row })),
  };
}

/** Per-call snapshots of a replay (see {@link replayTaskChecklist}). */
export function buildTaskChecklistSnapshots(
  calls: readonly TaskToolCall[],
  initial?: readonly TaskChecklistRow[],
): Map<string, TaskChecklistRow[]> {
  return replayTaskChecklist(calls, initial).snapshots;
}

/** Snapshot key for a tool card restored from session history. */
export function historyTaskKey(messageId: string): string {
  return `h:${messageId}`;
}

/** Task calls carried by settled history messages, in order. */
export function collectHistoryTaskToolCalls(messages: readonly HistoryMessage[]): TaskToolCall[] {
  const calls: TaskToolCall[] = [];
  for (const message of messages) {
    if (message.type !== 'tool_use') continue;
    const toolName = message.toolName ?? '';
    if (!isTaskChecklistTool(toolName)) continue;
    calls.push({
      key: historyTaskKey(message.id),
      toolName,
      toolInput: message.toolInput,
      output: message.toolResult?.output,
      failed: message.toolResult?.success === false,
    });
  }
  return calls;
}
