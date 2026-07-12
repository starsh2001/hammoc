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
 * Strings verified against the bundled CLI 0.3.191 and real session JSONL.
 */
export const BACKGROUND_LAUNCH_MARKERS: readonly string[] = [
  // Bash / PowerShell run_in_background launch ack
  'Command running in background with ID:',
  // Interactive TUI: user pressed the background keybind mid-command (CLI engine mirror)
  'Command was manually backgrounded by user with ID:',
  // Agent tool async launch — explicit flag, `background: true` frontmatter,
  // or the engine's async-by-default feature gate
  'Async agent launched successfully',
  // Agent tool with isolation: 'remote'
  'Cloud agent launched.',
  // SendMessage re-engaging an idle background agent (produces a NEW
  // task-notification bound to the SendMessage call's tool_use_id)
  'resumed from transcript in the background with your message',
];

/**
 * Tools whose results can legitimately BE a background-launch ack. Every other
 * tool can only QUOTE the marker text — e.g. Read/Grep over this very file, or
 * a test fixture — never produce it as a real launch confirmation. 'Task' is
 * the pre-rename name of the 'Agent' tool (older bundled CLIs).
 */
export const BACKGROUND_CAPABLE_TOOLS: ReadonlySet<string> = new Set([
  'Bash',
  'PowerShell',
  'Agent',
  'Task',
  'SendMessage',
]);

/**
 * A real launch ack carries its marker on the FIRST line of the result
 * (verified against real session JSONL: agent/bash acks start with the marker;
 * the SendMessage resume ack is single-line JSON). A file-read or grep result
 * that merely CONTAINS the marker has it buried mid-content.
 */
export function isBackgroundLaunchAck(content: string): boolean {
  const trimmed = content.trimStart();
  const nl = trimmed.indexOf('\n');
  const firstLine = nl === -1 ? trimmed : trimmed.slice(0, nl);
  return BACKGROUND_LAUNCH_MARKERS.some((m) => firstLine.includes(m));
}

export class BackgroundTaskTracker {
  private pendingIds = new Set<string>();
  /** tool_use_id → tool name, recorded for every call — consulted on the
   *  result side to reject ack lookalikes from tools that cannot background. */
  private toolNames = new Map<string, string>();
  private _mainResponseEnded = false;
  private onChange?: BackgroundTaskChangeCallback;

  constructor(onChange?: BackgroundTaskChangeCallback) {
    this.onChange = onChange;
  }

  /** Request-side registration: the model explicitly asked for background. */
  trackToolUse(toolUseId: string, input: unknown, toolName?: string): void {
    if (toolName) this.toolNames.set(toolUseId, toolName);
    if (
      typeof input === 'object' &&
      input !== null &&
      (input as { run_in_background?: unknown }).run_in_background === true
    ) {
      if (!this.pendingIds.has(toolUseId)) {
        this.pendingIds.add(toolUseId);
        this.notify();
      }
    }
  }

  /**
   * Response-side registration/resolution — the authoritative signal.
   *
   * - Result carries a background-launch ack → the call IS a background task,
   *   regardless of what the request said. Register (idempotent). Only tools
   *   that can actually background are eligible — a Read/Grep result quoting
   *   the marker text (source files, test fixtures, docs) must not register.
   *   Unknown names stay eligible (fail-open): tool_use always precedes
   *   tool_result on every feed, so a miss means a real ack, not a quote.
   * - Result carries anything else for an id we thought was backgrounded →
   *   the call resolved synchronously after all (launch failure, foreground
   *   completion). Unregister so the turn does not wait for a notification
   *   that will never come.
   */
  trackToolResult(toolUseId: string, content: string): void {
    const name = this.toolNames.get(toolUseId);
    const ackEligible = name === undefined || BACKGROUND_CAPABLE_TOOLS.has(name);
    if (ackEligible && isBackgroundLaunchAck(content)) {
      if (!this.pendingIds.has(toolUseId)) {
        this.pendingIds.add(toolUseId);
        this.notify();
      }
    } else if (this.pendingIds.has(toolUseId)) {
      this.pendingIds.delete(toolUseId);
      this.notify();
    }
  }

  /** SDK-engine stream signal: system/task_started announces every background launch. */
  trackTaskStarted(toolUseId?: string): void {
    if (!toolUseId) return;
    if (!this.pendingIds.has(toolUseId)) {
      this.pendingIds.add(toolUseId);
      this.notify();
    }
  }

  trackTaskDone(toolUseId?: string): void {
    if (toolUseId) {
      this.pendingIds.delete(toolUseId);
    } else if (this.pendingIds.size > 0) {
      // Fallback: no id provided — remove one arbitrary entry (legacy compat)
      const first = this.pendingIds.values().next().value;
      if (first) this.pendingIds.delete(first);
    }
    this.notify();
  }

  hasPending(toolUseId: string): boolean {
    return this.pendingIds.has(toolUseId);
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
    return this.pendingIds;
  }

  private notify(): void {
    this.onChange?.({ pending: this.pendingIds.size, waiting: this.isWaiting });
  }
}
