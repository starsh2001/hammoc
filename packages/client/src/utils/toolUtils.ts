/**
 * Tool utility functions - shared between MessageArea (streaming) and ToolCallCard (history)
 * [Source: Story 7.2 - Task 1, Task 2]
 */

import {
  FileSearch,
  Pencil,
  FilePlus,
  Terminal,
  FolderSearch,
  Search,
  ListChecks,
  GitBranch,
  Wrench,
  Globe,
  ClipboardList,
  SearchCode,
  FileDiff,
  HelpCircle,
  Image,
  Timer,
} from 'lucide-react';

/** Tool name → lucide-react icon component mapping.
 *  The snake_case entries are the Codex-NATIVE tool names (Epic 41, Story 41.4)
 *  fed by the codex adapter — presentation-level only, no pipeline fork. */
const TOOL_ICONS: Record<string, typeof Wrench> = {
  Read: FileSearch,
  Edit: Pencil,
  Write: FilePlus,
  Bash: Terminal,
  Glob: FolderSearch,
  Grep: Search,
  TodoWrite: ListChecks,
  Agent: GitBranch,
  Task: GitBranch,
  TaskOutput: ClipboardList,
  // Task-list management tools (Epic: task checklist cards) — render as checklists
  TaskCreate: ListChecks,
  TaskList: ListChecks,
  TaskGet: ListChecks,
  TaskUpdate: ListChecks,
  ToolSearch: SearchCode,
  WebSearch: Globe,
  WebFetch: Globe,
  command_execution: Terminal,
  file_change: FileDiff,
  request_user_input: HelpCircle,
  request_user_input_async: HelpCircle,
  mcp_tool_call: Wrench,
  dynamic_tool_call: Wrench,
  web_search: Globe,
  image_generation: Image,
  image_view: Image,
  sleep: Timer,
  collab_agent_tool_call: GitBranch,
  sub_agent_activity: GitBranch,
  // Codex ROLLOUT-side function names (history restore parses the rollout,
  // whose function_call names differ from the v2 item types above — [observed])
  shell_command: Terminal,
  apply_patch: FileDiff,
  imagegen: Image,
  web_search_request: Globe,
};

/**
 * Get the appropriate icon component for a tool by name.
 * Falls back to Wrench for unknown tools.
 */
export function getToolIcon(toolName: string): typeof Wrench {
  return TOOL_ICONS[toolName] ?? Wrench;
}

/** Tool display name overrides (shared between streaming and history views).
 *  Codex-native identifiers (Epic 41) get friendly labels — raw snake_case
 *  names never surface in cards or permission headers. */
const TOOL_DISPLAY_NAMES: Record<string, string> = {
  TodoWrite: 'Update Todos',
  TaskCreate: 'Create Task',
  TaskList: 'Task List',
  TaskGet: 'Get Task',
  TaskUpdate: 'Update Task',
  command_execution: 'Command',
  file_change: 'File Change',
  request_user_input: 'User Input Request',
  request_user_input_async: 'User Input Request',
  mcp_tool_call: 'MCP Tool',
  dynamic_tool_call: 'Plugin Tool',
  web_search: 'Web Search',
  image_generation: 'Image Generation',
  image_view: 'View Image',
  sleep: 'Wait',
  collab_agent_tool_call: 'Agent Call',
  sub_agent_activity: 'Sub-agent',
  // Codex rollout function names (history restore path)
  shell_command: 'Command',
  apply_patch: 'File Change',
  imagegen: 'Image Generation',
  web_search_request: 'Web Search',
};

/**
 * Get display name for a tool. Returns override or original name.
 */
export function getToolDisplayName(toolName: string): string {
  return TOOL_DISPLAY_NAMES[toolName] ?? toolName;
}

/**
 * The tool-result errors an engine records when the user denied the call — the
 * deny message Hammoc's permission callback answers with, and the one Claude Code
 * itself records for a deny (CLI engine, Esc on its permission dialog). Matched as
 * those phrases, not a bare "denied": a tool's own failure says "Permission denied"
 * too (EACCES, a shell refused a folder), and that is a failure to show, not a denial.
 */
const USER_DENIED_TOOL_ERRORS = [
  'User denied permission',
  "The user doesn't want to proceed with this tool use",
];

/** Whether a failed tool result's error is the record of the user denying the call. */
export function isUserDeniedToolError(error: string | undefined): boolean {
  if (!error) return false;
  return USER_DENIED_TOOL_ERRORS.some((phrase) => error.includes(phrase));
}

/**
 * Failure reasons the Hammoc server writes in English for an engine's tool card
 * (the same text a reloaded card reads), mapped to their translation in the
 * `chat` namespace. Matched as the whole error text, so a tool's own output that
 * merely contains the sentence is shown as-is. Keep in step with the server's
 * `CODEX_STILL_RUNNING_AT_TURN_END` (RU-08 v2 #42).
 */
const ENGINE_FAILURE_REASON_KEYS: Record<string, string> = {
  'Still running when the turn ended, so it was stopped.': 'tool.failureReason.stillRunningAtTurnEnd',
};

/** The `chat` translation key for a failure reason the server wrote, if it is one. */
export function engineFailureReasonKey(error: string | undefined): string | undefined {
  return error ? ENGINE_FAILURE_REASON_KEYS[error.trim()] : undefined;
}

/**
 * Format duration in milliseconds for display on tool cards.
 * - < 60s: "0.3s", "2.5s"
 * - >= 60s: "1m 23s"
 */
export function formatDuration(durationMs: number): string {
  const ms = Math.max(0, durationMs);
  // Round first, then pick the unit — rounding inside a unit could reach its next
  // step (59.96s → "60.0s", 1m 59.6s → "1m 60s"; RU-03.2.3 v2 #13).
  const tenths = Math.round(ms / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const totalSecs = Math.round(ms / 1000);
  return `${Math.floor(totalSecs / 60)}m ${totalSecs % 60}s`;
}

/**
 * Get primary display info for a tool, considering tool-specific priorities.
 * For Glob: pattern is the primary info.
 * For Grep: path is primary (shows filename collapsed), fallback to pattern.
 * For others: file_path > path > pattern > command.
 */
export function getToolDisplayInfo(toolName: string, input?: Record<string, unknown>): string | null {
  if (!input) return null;

  // Codex command_execution: the command line is the primary display
  if (toolName === 'command_execution') {
    if (typeof input.command === 'string') return input.command;
  }

  // Codex file_change: changed path(s) from the changes array ({path, kind, diff})
  if (toolName === 'file_change' && Array.isArray(input.changes)) {
    const paths = (input.changes as Array<{ path?: unknown }>)
      .map((c) => (typeof c?.path === 'string' ? c.path : null))
      .filter((p): p is string => !!p);
    if (paths.length === 1) return paths[0];
    if (paths.length > 1) return `${paths[0]} (+${paths.length - 1})`;
  }

  // Codex apply_patch (rollout restore): the raw patch string — extract file targets
  if (toolName === 'apply_patch' && typeof input.input === 'string') {
    const files = [...(input.input as string).matchAll(/\*\*\* (?:Add|Update|Delete) File: (.+)/g)].map((m) => m[1].trim());
    if (files.length === 1) return files[0];
    if (files.length > 1) return `${files[0]} (+${files.length - 1})`;
  }

  // Codex MCP call: the server + tool being invoked IS the identity of the
  // card — without it every MCP call read as an anonymous "MCP Tool".
  if (toolName === 'mcp_tool_call') {
    const server = typeof input.server === 'string' ? input.server : '';
    const tool = typeof input.tool === 'string' ? input.tool : '';
    if (server && tool) return `${server} · ${tool}`;
    if (tool) return tool;
  }

  // Codex dynamic (plugin) tool: namespace-qualified name when both are known
  if (toolName === 'dynamic_tool_call') {
    const ns = typeof input.namespace === 'string' ? input.namespace : '';
    const tool = typeof input.tool === 'string' ? input.tool : '';
    if (ns && tool) return `${ns}.${tool}`;
    if (tool) return tool;
  }

  // Codex web search: the query
  if (toolName === 'web_search' && typeof input.query === 'string') return input.query;

  // Codex exec (rollout restore — the code-mode harness call, which the live
  // stream never shows as a card of its own): the program it ran
  if (toolName === 'exec' && typeof input.input === 'string') return input.input;

  // Codex image generation (rollout restore — the live item carries no request
  // fields): the prompt is what identifies one generated image from another
  if (toolName === 'imagegen' && typeof input.prompt === 'string') return input.prompt;

  // Codex sub-agent activity: which agent is running
  if (toolName === 'sub_agent_activity' && typeof input.agentPath === 'string') return input.agentPath;

  // Glob/Grep: pattern is the most informative primary display
  if (toolName === 'Glob' || toolName === 'Grep') {
    if (typeof input.pattern === 'string') return input.pattern;
  }

  // Bash: description first, fallback to command
  if (toolName === 'Bash') {
    if (typeof input.description === 'string') return input.description;
    if (typeof input.command === 'string') return input.command;
  }

  // Agent/Task: show short description
  if (toolName === 'Agent' || toolName === 'Task') {
    if (typeof input.description === 'string') return input.description;
  }

  // TaskOutput: show task_id
  if (toolName === 'TaskOutput') {
    if (typeof input.task_id === 'string') return input.task_id;
  }

  // ToolSearch: show query
  if (toolName === 'ToolSearch') {
    if (typeof input.query === 'string') return input.query;
  }

  // WebSearch: show query
  if (toolName === 'WebSearch') {
    if (typeof input.query === 'string') return input.query;
  }

  // WebFetch: show URL
  if (toolName === 'WebFetch') {
    if (typeof input.url === 'string') return input.url;
  }

  const rawInfo = input.file_path || input.path || input.pattern || input.command;
  return typeof rawInfo === 'string' ? rawInfo : null;
}

/**
 * Get extra params for Glob/Grep to show in ToolPathDisplay when expanded.
 * Only returns params not already shown as primary displayInfo.
 */
export function getToolExtraParams(
  toolName: string,
  input?: Record<string, unknown>
): { label: string; value: string }[] | null {
  if (!input) return null;
  const params: { label: string; value: string }[] = [];

  if (toolName === 'Glob' || toolName === 'Grep') {
    if (typeof input.path === 'string') {
      params.push({ label: 'path', value: input.path });
    }
  }

  if (toolName === 'Bash') {
    // Show command as extra param only when description is the primary display
    if (typeof input.description === 'string' && typeof input.command === 'string') {
      params.push({ label: 'IN', value: input.command });
    }
  }

  if (toolName === 'Agent' || toolName === 'Task') {
    if (typeof input.subagent_type === 'string') {
      params.push({ label: 'agent', value: input.subagent_type });
    }
    if (typeof input.model === 'string') {
      params.push({ label: 'model', value: input.model });
    }
    if (typeof input.prompt === 'string') {
      params.push({ label: 'prompt', value: input.prompt });
    }
  }

  return params.length > 0 ? params : null;
}

/** A single row of a tool-card checklist (TodoWrite + the task-list tools). */
export interface ToolChecklistItem {
  /** Task id (task-list tools only; TodoWrite has none) */
  id?: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

const CHECKLIST_STATUSES: ReadonlySet<string> = new Set(['pending', 'in_progress', 'completed']);

function normalizeChecklistStatus(raw: string): ToolChecklistItem['status'] {
  return raw === 'completed' ? 'completed' : raw === 'in_progress' ? 'in_progress' : 'pending';
}

/**
 * Parse a tool call into checklist rows for card rendering, or null when the
 * call has nothing to show as a checklist.
 *
 * Sources differ by tool:
 * - TodoWrite: the `todos` INPUT array — available live while streaming.
 * - TaskList / TaskCreate / TaskGet: the completed tool-result TEXT. The task
 *   tools live in the bundled agent binary and emit fixed human-readable text
 *   (formats verified empirically against the running CLI):
 *     TaskList   → one line per task: `#<id> [<status>] <subject>`
 *     TaskCreate → `Task #<id> created successfully: <subject>`
 *     TaskGet    → `Task #<id>: <subject>\nStatus: <status>\nDescription: ...`
 *   TaskUpdate is intentionally excluded — its result carries no subject, only
 *   an id + field, so it cannot form a meaningful checklist row on its own.
 */
export function parseToolChecklist(
  toolName: string,
  input?: Record<string, unknown>,
  output?: string
): ToolChecklistItem[] | null {
  if (toolName === 'TodoWrite') {
    const todos = Array.isArray(input?.todos)
      ? (input!.todos as Array<{ content?: unknown; status?: unknown }>)
      : null;
    if (!todos) return null;
    const items = todos
      .filter((t) => typeof t?.content === 'string')
      .map((t) => ({
        content: t.content as string,
        status: normalizeChecklistStatus(String(t.status ?? 'pending')),
      }));
    return items.length > 0 ? items : null;
  }

  if (toolName === 'TaskList') {
    if (!output) return null;
    const items: ToolChecklistItem[] = [];
    for (const line of output.split('\n')) {
      const m = line.match(/^#(\d+)\s+\[([a-z_]+)\]\s+(.*)$/);
      if (m && CHECKLIST_STATUSES.has(m[2])) {
        items.push({ id: m[1], content: m[3].trim(), status: normalizeChecklistStatus(m[2]) });
      }
    }
    return items.length > 0 ? items : null;
  }

  if (toolName === 'TaskCreate') {
    if (output) {
      const m = output.match(/^Task #(\d+) created successfully:\s*([\s\S]*)$/);
      if (m) return [{ id: m[1], content: m[2].trim(), status: 'pending' }];
    }
    // Pending (pre-result) fallback: surface the requested subject immediately.
    if (typeof input?.subject === 'string' && input.subject.trim()) {
      return [{ content: input.subject.trim(), status: 'pending' }];
    }
    return null;
  }

  if (toolName === 'TaskGet') {
    if (!output) return null;
    const subj = output.match(/^Task #(\d+):\s*(.*)$/m);
    if (!subj) return null;
    const st = output.match(/^Status:\s*([a-z_]+)/m);
    return [
      {
        id: subj[1],
        content: subj[2].trim(),
        status: normalizeChecklistStatus(st?.[1] ?? 'pending'),
      },
    ];
  }

  return null;
}
