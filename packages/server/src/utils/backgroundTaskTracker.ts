export interface BackgroundTaskState {
  pending: number;
  waiting: boolean;
}

export type BackgroundTaskChangeCallback = (state: BackgroundTaskState) => void;

/**
 * Launch acknowledgements the engine writes into a tool_result when the call
 * turned into a background task. The request-side `run_in_background` flag is
 * NOT a reliable signal: the engine may decide on its own to background a
 * subagent (feature-gated async-by-default agents, auto-background after a
 * timeout, SendMessage resuming an idle agent). The tool RESULT is the single
 * source of truth for "this call is now running in the background".
 *
 * Each ack belongs to the tool that writes it and OPENS that tool's result. A
 * shell can print anything — `cat` of a note that pasted an agent ack, `sed` over
 * a transcript line or a test fixture, `grep -o` of an ack line — so "the marker
 * appears on the first line" read such quotes as launches, and over a whole
 * transcript nothing ever ended them (RU-01.1.2 v2 verify4 신규-C). Real session
 * JSONL, 2026-10-27: every agent launch (7,880, `toolUseResult.status` async)
 * and every shell launch (2,639, `toolUseResult.backgroundTaskId`) opens with its
 * own tool's ack — none sits later in the result or names the other tool.
 */
// Bash / PowerShell — the engine's one ack builder, in its four wordings: the
// request-side `run_in_background`; the user's background keybind (interactive
// TUI, CLI engine mirror); moved aside so a message that arrived mid-command can
// reach the model; and the foreground timeout expiring (Story 47.3 AC4 — the SDK
// engine registered this one from `task_started` while the CLI engine, which has
// only the ack text, saw nothing and could end the turn early). The timeout's
// seconds are interpolated. Verified against the bundled engine binary,
// 2026-10-27.
//
// Scope note: the engine has a further auto-background wording, for MCP tools —
//   'MCP tool "X" is still running after ${N}s. It was moved to the background
//    as task ${id} and keeps running; …'
// It stays out deliberately: MCP tool names (`mcp__…`) are not background-capable
// tools below, so the CLI path never treats their results as acks, and widening
// that is outside Story 47.3. The SDK-registers / CLI-does-not asymmetry therefore
// remains for MCP-tool auto-backgrounding (recorded in sdk-upstream-issues.md §30).
const SHELL_LAUNCH_ACK_RE =
  /^(?:Command running in background with ID: |Command was manually backgrounded by user with ID: |Command was moved to the background \(ID: |Command did not complete within its \d+s timeout and was moved to the background \(ID: )/;
// Agent — async launch (explicit flag, `background: true` frontmatter, or the
// engine's async-by-default gate) and the `isolation: 'remote'` cloud launch.
const AGENT_LAUNCH_ACK_RE = /^(?:Async agent launched successfully|Cloud agent launched\.)/;
// SendMessage re-engaging an idle background agent (a NEW task-notification bound to
// the SendMessage call's tool_use_id). Older engines wrote it inside single-line
// JSON — `{"success":true,"message":"Agent … resumed from transcript in the
// background with your message. …"}` — so it is matched on the first line.
const RESUME_LAUNCH_ACK = 'resumed from transcript in the background with your message';

/**
 * The ack text a tool result carries. Behind an engine feature flag (off by
 * default) Bash / PowerShell write their launch ack as a one-line task envelope
 * instead of plain text — verified against the bundled engine binary, 2026-10-27:
 *
 *   {"resultType":"task","taskId":"<id>","status":"working","statusMessage":"Command running in background with ID: <id>. Output is being written to: …"}
 *
 * The ack then sits mid-line, its path's backslashes JSON-escaped, so the verdict
 * and the id/path extraction both read it out of `statusMessage` (RU-01.1.2 v2
 * verify5 신규-D). Any other content is returned as is.
 */
function launchAckText(content: string): string {
  const text = content.trimStart();
  if (!text.startsWith('{')) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  if (typeof parsed !== 'object' || parsed === null) return text;
  const { resultType, status, statusMessage } = parsed as { resultType?: unknown; status?: unknown; statusMessage?: unknown };
  return resultType === 'task' && status === 'working' && typeof statusMessage === 'string'
    ? statusMessage.trimStart()
    : text;
}

/**
 * Whether `content` is a background-launch ack — written by `toolName` when it is
 * known. Only the tools that can background have an ack ('Task' is the pre-rename
 * name of 'Agent', older bundled CLIs); every other tool can only QUOTE one. An
 * unknown name stays eligible for any ack (fail-open): tool_use precedes
 * tool_result on every feed, so a miss means a real ack, not a quote.
 */
export function isBackgroundLaunchAck(content: string, toolName?: string): boolean {
  const text = launchAckText(content);
  const shell = () => SHELL_LAUNCH_ACK_RE.test(text);
  const agent = () => AGENT_LAUNCH_ACK_RE.test(text);
  const resume = () => {
    const nl = text.indexOf('\n');
    return (nl === -1 ? text : text.slice(0, nl)).includes(RESUME_LAUNCH_ACK);
  };
  switch (toolName) {
    case undefined: return shell() || agent() || resume();
    case 'Bash':
    case 'PowerShell': return shell();
    case 'Agent':
    case 'Task': return agent();
    case 'SendMessage': return resume();
    default: return false;
  }
}

/**
 * Whether a transcript record's structured shell result (`toolUseResult`) says the
 * call ran in the foreground. The engine records `backgroundTaskId` there for every
 * backgrounded shell, beside the `stdout` it records for every shell call — so a
 * shell result with `stdout` and no task id printed an ack-shaped line (`grep -o`
 * of an ack) rather than launching. A record without that shape (older engines,
 * other writers) says nothing either way.
 */
export function shellResultRanInForeground(toolUseResult: unknown): boolean {
  if (typeof toolUseResult !== 'object' || toolUseResult === null) return false;
  const { stdout, backgroundTaskId } = toolUseResult as { stdout?: unknown; backgroundTaskId?: unknown };
  return typeof stdout === 'string' && typeof backgroundTaskId !== 'string';
}

/**
 * The two identifiers a Bash/PowerShell launch ack hands back, extracted from the
 * ack text itself rather than reconstructed from a path convention.
 *
 * Reconstructing was the tempting alternative — the file always lands at
 * `<tmp>/claude/<project-slug>/<session-id>/tasks/<task-id>.output` — but the
 * engine resolves `<tmp>` in its OWN environment, which on Windows is the 8.3
 * short form (`…\USERNA~1\…`) while the server's `os.tmpdir()` is the long
 * one. Two spellings of one directory is exactly the kind of drift that makes a
 * file look absent, so the ack (which states the path it actually wrote) is the
 * single source. Callers still VALIDATE the shape before opening it — see
 * `backgroundTaskService.isTaskOutputPath`.
 *
 * An Agent launch ack names its task as `agentId: <id>` — the same id its completion
 * notifications carry in `<task-id>` — and no output file: its `output_file:` line
 * is the subagent's whole JSONL transcript, not task output, so it stays unread.
 * Fields an ack does not carry come back null (SendMessage resume carries neither).
 */
export interface BackgroundLaunchAck {
  taskId: string | null;
  outputPath: string | null;
}

const ACK_TASK_ID_RE = /\b(?:ID|agentId): ([A-Za-z0-9_-]+)/;
const ACK_OUTPUT_PATH_RE = /Output is being written to: (.+?\.output)(?=[.\s]|$)/;

export function parseBackgroundLaunchAck(content: string): BackgroundLaunchAck {
  const text = launchAckText(content);
  return {
    taskId: ACK_TASK_ID_RE.exec(text)?.[1] ?? null,
    outputPath: ACK_OUTPUT_PATH_RE.exec(text)?.[1] ?? null,
  };
}

/** The engine's tool for stopping a background task by its task id. */
export const TASK_STOP_TOOL = 'TaskStop';

const TASK_STOP_SUCCESS_RE = /^Successfully stopped task: ([A-Za-z0-9_-]+)/;

/**
 * The task id a SUCCESSFUL `TaskStop` call stopped, read from its result — or null when
 * the call stopped nothing (`<tool_use_error>Task … is not running`, a missing
 * parameter). The engine writes no completion notification after a stop, so over a
 * whole transcript this result is the only end a stopped launch ever gets
 * (RU-01.1.2 v2 verify3 신규-B). Shape, verified against real session JSONL
 * (shell and agent stops alike), 2026-10-27:
 *
 *   {"message":"Successfully stopped task: <id> (<command>)","task_id":"<id>","task_type":"local_bash",…}
 */
export function parseTaskStopResult(content: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { message, task_id: taskId } = parsed as { message?: unknown; task_id?: unknown };
  if (typeof message !== 'string') return null;
  const stopped = TASK_STOP_SUCCESS_RE.exec(message);
  if (!stopped) return null;
  return typeof taskId === 'string' && taskId ? taskId : stopped[1];
}

/**
 * Which of the four registration paths put an id into the pending set. The
 * paths have always existed as separate functions; Story 47.3 (AC5) keeps the
 * fact as a VALUE so a wait can name its own cause. Before this, diagnosing one
 * ghost wait meant hand-reading the session JSONL — that dig is what this story
 * paid for once and should never have to pay again.
 */
export type BackgroundRegistrationSource =
  /** trackToolUse — the model asked for background up front (`run_in_background: true`). */
  | 'request-flag'
  /** trackToolResult — the engine's launch acknowledgement (the authoritative signal). */
  | 'result-ack'
  /** trackTaskStarted — the SDK stream's `system/task_started`. */
  | 'task-started'
  /** The crash-safety-net poller re-registering from the session JSONL tail. */
  | 'jsonl-tail';

interface PendingRegistration {
  toolName?: string;
  source: BackgroundRegistrationSource;
  at: number;
}

export class BackgroundTaskTracker {
  /** tool_use_id → why/when it was registered. Cardinality and membership are
   *  exactly what the id-only Set held before — `pending`, `isWaiting` and
   *  `isFullyDone` (gate 2's contract, which 38.2/47.1 stand on) are unchanged. */
  private pendingIds = new Map<string, PendingRegistration>();
  /** tool_use_id → tool name, recorded for every call — consulted on the
   *  result side to reject ack lookalikes from tools that cannot background. */
  private toolNames = new Map<string, string>();
  /** task_id → tool_use_id, learned from system/task_started. A RESUMED
   *  subagent (one that stopped with background work of its own, then picked
   *  up again on its own) re-registers under its ORIGINAL tool_use_id, but its
   *  later completion notifications name only the task — the engine omits
   *  `<tool-use-id>` on every post-resume notice (2026-09-24 `1sTFMaJw`,
   *  2026-10-04 `TQqFa4PM`: each a ghost that ended its turn on the 30s grace
   *  expiry). This map is what lets such a notice reach its entry. */
  private taskIds = new Map<string, string>();
  private _mainResponseEnded = false;
  private onChange?: BackgroundTaskChangeCallback;

  constructor(onChange?: BackgroundTaskChangeCallback) {
    this.onChange = onChange;
  }

  private register(toolUseId: string, source: BackgroundRegistrationSource): void {
    if (this.pendingIds.has(toolUseId)) return; // idempotent: keep the first reason
    this.pendingIds.set(toolUseId, { toolName: this.toolNames.get(toolUseId), source, at: Date.now() });
    this.notify();
  }

  /** The one formatter behind both the accessor and {@link abandonPending}. */
  private describe(id: string, reg: PendingRegistration): string {
    return `${reg.toolName ?? 'Tool'}:${id.slice(-8)}(${reg.source},+${Math.round((Date.now() - reg.at) / 1000)}s)`;
  }

  /**
   * Request-side registration: the model explicitly asked for background.
   *
   * @param source distinguishes the poller's JSONL-tail re-registration from a
   *   live request-side flag. Same behaviour either way — only the recorded
   *   reason differs, which is the whole point of AC5.
   */
  trackToolUse(toolUseId: string, input: unknown, toolName?: string, source: BackgroundRegistrationSource = 'request-flag'): void {
    if (toolName) this.toolNames.set(toolUseId, toolName);
    if (
      typeof input === 'object' &&
      input !== null &&
      (input as { run_in_background?: unknown }).run_in_background === true
    ) {
      this.register(toolUseId, source);
    }
  }

  /**
   * Response-side registration/resolution — the authoritative signal.
   *
   * - Result is the calling tool's own background-launch ack → the call IS a
   *   background task, regardless of what the request said. Register
   *   (idempotent). A result that only quotes an ack — a Read/Grep of source,
   *   a shell printing a file or a transcript line — must not register (see
   *   {@link isBackgroundLaunchAck}); a transcript reader also passes the
   *   record's structured `toolUseResult`, which settles a shell result outright.
   * - Result carries anything else for an id we thought was backgrounded →
   *   the call resolved synchronously after all (launch failure, foreground
   *   completion). Unregister so the turn does not wait for a notification
   *   that will never come.
   *
   * @returns whether the result was read as a launch ack.
   */
  trackToolResult(toolUseId: string, content: string, toolUseResult?: unknown): boolean {
    const isAck = isBackgroundLaunchAck(content, this.toolNames.get(toolUseId))
      && !shellResultRanInForeground(toolUseResult);
    if (isAck) {
      this.register(toolUseId, 'result-ack');
    } else if (this.pendingIds.has(toolUseId)) {
      this.pendingIds.delete(toolUseId);
      this.notify();
    }
    return isAck;
  }

  /** SDK-engine stream signal: system/task_started announces every background
   *  launch — and every subagent RESUME, under the same tool_use_id. The task
   *  id is kept alongside so a notice that names only the task can resolve. */
  trackTaskStarted(toolUseId?: string, taskId?: string): void {
    if (!toolUseId) return;
    if (taskId) this.taskIds.set(taskId, toolUseId);
    this.register(toolUseId, 'task-started');
  }

  /**
   * Story 47.4 (AC4): an id-less notification resolves NOTHING.
   *
   * This used to fall back to "remove one arbitrary entry", which produced the
   * exact inverse of the truth in both directions at once — a live task got
   * resolved while the finished one stayed pending as a ghost. Every id-less
   * notification observed in the corpus is either a boot-orphan summary (about
   * a PREVIOUS process's tasks, so it corresponds to no current pending) or a
   * Monitor progress event, so there was never an entry the fallback could have
   * picked correctly. When the task cannot be identified, resolution is left to
   * the pending cap and the poller safety net.
   *
   * `notify()` still fires: the broadcast means "here is the current state",
   * and that meaning is unchanged.
   *
   * A notice WITHOUT a tool_use_id but WITH a task id resolves the entry that
   * task_started bound to that task (a resumed subagent's completion). The
   * task-id route is deliberately closed when the notice does carry a
   * tool_use_id: a SendMessage re-engagement runs the same task under a NEW
   * tool_use_id, and a late notice for the old one must not take the new
   * registration down with it.
   */
  trackTaskDone(toolUseId?: string, taskId?: string): void {
    const id = toolUseId ?? (taskId ? this.taskIds.get(taskId) : undefined);
    if (id) {
      this.pendingIds.delete(id);
    }
    this.notify();
  }

  /**
   * Story 47.3 (AC2): the turn stopped OWNING these tasks — stop waiting for
   * their completion notices in the same breath.
   *
   * A tracker-hold EXPIRY evicts the engine, and with the engine gone nothing
   * can inject a completion notice into this turn — the notices that DO
   * eventually appear are the ones a later boot injects, with a stale result
   * riding 21-28ms behind (Story 47.1 §29(d), defended by streamHandler's
   * `discardIfBeforeAnchor`). That is why this is not merely a wasted second
   * wait: THIS is where the orphan that seeds the next turn's stale-result loop
   * is created, so clearing the ledger here cuts the loop at its source. (Since
   * 2026-09-16 the expiry no longer KILLS the tasks — chatService.close hands
   * survivors to the post-turn view, backgroundTaskService — but that changes
   * nothing here: killed or surviving, no notice can reach THIS turn.)
   *
   * Deliberately NOT reusing `trackTaskDone()`: calling it `pending` times used
   * to mean "remove one arbitrary entry" repeated — the mechanism Story 47.4
   * has since deleted, so an id-less call now clears nothing at all. Either way
   * an explicit method is the honest shape: this clears the ledger BY DECISION,
   * not by mistaking a notification for one.
   *
   * @returns body-free descriptions of what was dropped (same formatter as
   *   {@link pendingDescriptions}), for the caller's AC5 log line.
   */
  abandonPending(): string[] {
    if (this.pendingIds.size === 0) return [];
    const dropped = [...this.pendingIds].map(([id, reg]) => this.describe(id, reg));
    this.pendingIds.clear();
    this.notify();
    return dropped;
  }

  hasPending(toolUseId: string): boolean {
    return this.pendingIds.has(toolUseId);
  }

  /** The still-pending entry task_started bound to this task id, if any — the entry a
   *  notice naming only the task resolves (see {@link trackTaskDone}). */
  pendingIdForTask(taskId: string): string | undefined {
    const id = this.taskIds.get(taskId);
    return id !== undefined && this.pendingIds.has(id) ? id : undefined;
  }

  markMainEnded(): void {
    this._mainResponseEnded = true;
    this.notify();
  }

  get mainResponseEnded(): boolean {
    return this._mainResponseEnded;
  }

  get isWaiting(): boolean {
    return this._mainResponseEnded && this.pendingIds.size > 0;
  }

  get isFullyDone(): boolean {
    return this._mainResponseEnded && this.pendingIds.size === 0;
  }

  get pending(): number {
    return this.pendingIds.size;
  }

  get pendingToolUseIds(): ReadonlySet<string> {
    return new Set(this.pendingIds.keys());
  }

  /**
   * Story 47.3 (AC5): what is being waited on and WHY, as text — tool name,
   * registration path and age per entry. Read-only; the wait decision reads
   * `pending`/`isWaiting` as before and never consults this.
   */
  get pendingDescriptions(): string[] {
    return [...this.pendingIds].map(([id, reg]) => this.describe(id, reg));
  }

  private notify(): void {
    this.onChange?.({ pending: this.pendingIds.size, waiting: this.isWaiting });
  }
}
