/**
 * SlashCommand types for command autocomplete
 * [Source: Story 5.1 - Task 1]
 */

export interface SlashCommand {
  /**
   * Full command string, ALWAYS with the leading slash, e.g. "/BMad:agents:pm".
   * This is the value the chat input types into the composer when the user picks
   * the entry, and the value favorites are stored under — the engine roster hands
   * us names WITHOUT a slash (Story BS-19), so that side has to add one.
   */
  command: string;
  /** Display name, e.g., "PM (Product Manager)" */
  name: string;
  /** Brief description of what this command does */
  description?: string;
  /** Command category for grouping */
  category: 'agent' | 'task' | 'builtin' | 'skill' | 'command';
  /** Agent icon emoji if available (from agent YAML) */
  icon?: string;
  /** Source scope — project / global / plugin (skills + Story 28.5 commands). */
  scope?: 'project' | 'global' | 'plugin';
  /**
   * Story BS-19: argument hint from the engine roster, e.g. "[on|off]".
   * The engine types this as a REQUIRED string, so commands with no hint arrive
   * as an EMPTY STRING — render on content, never on presence.
   */
  argumentHint?: string;
  /**
   * Story BS-19: alternate names that resolve to this command (e.g. /cost and
   * /stats both resolve to /usage). Mirror image of `argumentHint` — the engine
   * OMITS this field entirely when a command has no aliases, which is most of
   * them, so never assume an array is there.
   */
  aliases?: string[];
  /**
   * Story BS-19: kept in the list but NOT offered in the palette. Hiding is a flag,
   * not a removal: favorites chips are resolved by looking this exact list up by
   * name, so dropping an entry silently deletes the user's chip.
   */
  hiddenFromPalette?: boolean;
}

/**
 * Story BS-19 (AC9) — commands that must be confirmed before they are sent.
 *
 * TWO BRANCHES, different evidence. Do not collapse them into "direct-dispatch
 * commands": a later reader who checks sdk-upstream-issues §25 will find the
 * classification contradicted and drop the odd one out (which is exactly what
 * happened once during story review).
 *
 *   ① Direct dispatch (§25(b) Type B, §25(c)) — the harness runs these ITSELF,
 *      before the extension hook, so there is no approval seam to stop them at
 *      all. Auth-state changes, a browser opening on the SERVER machine, and
 *      cloud billing all happen the moment the message is sent.
 *
 *   ② Skill-form, but tool approval does not stop it (§25(b) Type A + §25(e)) —
 *      `code-review` only. §25(e) measured a multi-agent fan-out STARTING while
 *      every tool was denied, so "it is a skill" does not mean "it is gated".
 *      It is here because its `ultra` level is the same paid cloud run as
 *      `/ultrareview` ($5-$25) and `/ultrareview` is the deprecated alias — a
 *      guard on the alias alone would leave the live path unguarded. Accepted
 *      cost: the free levels (no argument, `low`, `medium`, …) also get a modal,
 *      because matching is by NAME and deliberately ignores arguments (that rule
 *      is what stops `/design consent` from slipping past the `design` guard).
 *      The modal copy for this one command distinguishes the levels so a user
 *      running a free review does not read it as billing.
 *      UNMEASURED: which gate the `ultra` cloud dispatch itself passes through —
 *      §25(e) observed the argument-less LOCAL run.
 */
export const SIDE_EFFECT_CONFIRM_COMMANDS: readonly string[] = [
  // ① auth-state change (account level) — `design` is the PARENT that performs the
  //    same grant/revoke via an argument, so omitting it lets `/design consent`
  //    walk straight past the guard on its two children.
  'design',
  'design-consent',
  'design-revoke',
  // ① billing / usage state
  'extra-usage',
  'usage-credits',
  // ① paid cloud run (deprecated alias of `code-review ultra`)
  'ultrareview',
  // ② paid cloud run at `ultra`; free locally at the other levels
  'code-review',
];

/** The command name a message invokes, without slash or arguments — `null` when
 * the message is not a slash command at all. */
export function parseSlashCommandName(input: string): string | null {
  const trimmed = input.trimStart();
  if (!trimmed.startsWith('/')) return null;
  const name = trimmed.slice(1).split(/\s/, 1)[0];
  return name.length > 0 ? name.toLowerCase() : null;
}

/**
 * The SIDE_EFFECT_CONFIRM_COMMANDS entry this message invokes, or `null`.
 * Matching is by command NAME and ignores arguments on purpose (AC9).
 */
export function matchSideEffectCommand(input: string): string | null {
  const name = parseSlashCommandName(input);
  if (!name) return null;
  return SIDE_EFFECT_CONFIRM_COMMANDS.includes(name) ? name : null;
}

/**
 * Star command definition parsed from agent YAML commands: section
 * [Source: Story 9.8 - Task 1]
 */
export interface StarCommand {
  /** Agent ID this command belongs to (e.g., 'pm', 'dev', 'sm') */
  agentId: string;
  /** Star command name without * prefix (e.g., 'create-story', 'help') */
  command: string;
  /** Command description */
  description: string;
}

/**
 * Snippet item for autocomplete popup
 * [Source: ISSUE-54 - Snippet autocomplete]
 */
export interface SnippetItem {
  /** Snippet file name (without extension) */
  name: string;
  /** First line preview of snippet content */
  preview?: string;
  /** Where this snippet was resolved from */
  source: 'project' | 'global' | 'bundled';
}

/**
 * Extended commands response with star commands
 * [Source: Story 9.8 - Task 1]
 */
export interface CommandsResponse {
  commands: SlashCommand[];
  starCommands: Record<string, StarCommand[]>;
  /** Project-level warnings (e.g., missing .claude/commands/ directory) */
  warnings?: string[];
}
