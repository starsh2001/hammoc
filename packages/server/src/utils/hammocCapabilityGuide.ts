/**
 * Story 61.11 (Epic 61 decision 8): Hami's capability guide — a Markdown file Hammoc writes into
 * the residence and injects through its context builder, so the assistant knows what it can do
 * with the Hammoc tools that are on, which grade each one is, what stays the person's (decision
 * 3) and what to do instead. Generated here from the ledger (TOOL_BUNDLES), the grade roster and
 * a resolved tool selection; only the representative service writes it.
 *
 * Pure: no service imports, no tool descriptions (the manual's §12.21 list is a separate thing —
 * SM decision 5). Rules come first and the tool names last, so a cut that keeps only the front
 * still keeps the rules (SM decision 9 — Claude caps hook output at 10,000 characters and shows
 * only a 2,000-character preview above it). The text is English, like the role instructions — a
 * low-cost model reads it.
 */

import { HAMMOC_TOOL_BUNDLE_IDS, type HammocToolBundleId, type ResolvedHammocTools } from '@hammoc/shared';
import { DEFAULT_HAMMOC_TOOL_TABLES, isHammocToolVisible, type HammocToolTables } from './hammocToolBundles.js';
import { classifyHammocMcpTool } from './mcpToolPolicy.js';

/**
 * Upper bound on the guide (SM decision 9): with the name file and NOTE.md it stays under Claude's
 * 10,000. Room measured for RU-05.1 v2 verify11 A: 10,000 − NOTE.md 2,000 − the name file at its
 * longest (291, a 12-emoji name) − the three "## Reference file:" headers and joins (136) = 7,573;
 * 7,400 keeps a margin.
 */
export const CAPABILITY_GUIDE_MAX_CHARS = 7400;

/** The NOTE.md size the guide asks the assistant to keep (SM decision 9). */
export const NOTE_MAX_CHARS = 2000;

/** The prefix every Hammoc tool name shares — written once in the tools heading, not per name. */
export const TOOL_NAME_PREFIX = 'hammoc_';

/** One line per bundle: what it is for (short — the whole guide has a size budget). */
export const BUNDLE_GISTS: Readonly<Record<HammocToolBundleId, string>> = {
  'status-read': 'what is going on: projects, conversations, usage',
  delegate: 'hand work to a project: start, queue, stop, ask',
  runner: 'runner scripts and runs',
  schedule: 'scheduled prompts and the auto-resume judgment',
  snippet: 'prompt snippets',
  backup: 'backup setup, runs, snapshots',
  'project-create-move': 'register a project folder, move a project',
  board: 'project board issues and story cards',
  'session-tidy': 'tidy conversations: rename, pin, export, queue, delete',
  'methodology-read': 'methodology dashboards and their next steps',
  'conversation-flow': 'steer another conversation: send, branch, fork, rewind',
  'project-admin': 'project settings, methodology, delete',
  'git-read': "any project's Git status, history, branches (no diffs)",
  settings: 'global settings, notifications, accounts, engines, server',
  harness: 'harness workbench: CLAUDE.md, skills, hooks, MCP, plugins',
};

type Column = 'read' | 'change' | 'settings' | 'bypass' | 'confirm';

/** Column order and labels — the full rule behind each label is in the permission paragraph. */
export const GUIDE_COLUMNS: ReadonlyArray<readonly [Column, string]> = [
  ['read', 'read'],
  ['change', 'change'],
  ['settings', 'settings (narrowing ok)'],
  ['bypass', 'Bypass only'],
  ['confirm', 'confirm'],
];

function columnOf(tool: string, tables: HammocToolTables): Column {
  switch (tables.grades.get(tool)) {
    case 'R1':
      return 'read';
    case 'R3':
      return 'settings';
    case 'R4':
      return 'bypass';
    case 'R5':
      return 'confirm';
    case 'existing':
      return classifyHammocMcpTool(tool) === 'read' ? 'read' : 'change';
    default:
      return 'change';
  }
}

const short = (tool: string) => (tool.startsWith(TOOL_NAME_PREFIX) ? tool.slice(TOOL_NAME_PREFIX.length) : tool);

const TURN_ON = 'a person turns its bundle on in the Hami settings window';

/**
 * Render the guide for one resolved selection. `tables` is injectable for tests (the real
 * ledger and roster by default).
 */
export function renderCapabilityGuide(
  selection: Pick<ResolvedHammocTools, 'bundles' | 'allowIrreversible'>,
  tables: HammocToolTables = DEFAULT_HAMMOC_TOOL_TABLES,
): string {
  const visible = (tool: string) => isHammocToolVisible(tool, selection, tables);
  /** A tool's name when it is visible; otherwise not the name but where a person turns it on. */
  const via = (tool: string) =>
    visible(tool) ? `\`${tool}\`` : `[off — the ${tables.bundles[tool]?.bundle ?? 'needed'} bundle]`;

  const out: string[] = [];
  out.push(
    '# What you can do in Hammoc',
    '',
    'Hammoc rewrites this file when your tool bundles change; a tool not listed at the end is off.',
    '',
    // RU-05.1 v2 verify11 A: tool descriptions default to "this project" / the calling session's
    // project — for Hami that is the residence, which the project list leaves out, so say so up
    // front (merged with the person's project reference line to keep the size).
    'You run in your residence, a project the project list leaves out: a tool\'s "this project" or default, and a bare `sessionId`, mean it. ' +
      `For another project's conversation, run or schedule, pass its \`projectSlug\` — from ${via('hammoc_project_list')}, ` +
      'or a message ending `Projects: @name = slug, …` names projects the person picked; use that slug as the project argument.',
    '',
    '## Permission rules',
    '',
    "- Never beyond this conversation's own permission (mode / Codex sandbox): a Plan or read-only one only reads, in any project.",
    '- settings (narrowing ok): widening needs a Bypass conversation.',
    '- Bypass only: code that runs or guards — hooks, MCP servers, plugins, context builder, executable paths.',
    '- confirm: deletes or undoes; pass `confirm` restating the target. Never your own conversation or project.',
    "- A tool's description has its exact threshold (some settings tools are always Bypass only; some confirm tools also need Bypass).",
    "- With a person behind you, refusals for Bypass, running work, another project's chat or a stopped run become cards.",
    '',
    "## The person's part",
    '',
    'No tool does these; say where to do them:',
    '',
    '- Security (Settings): Hammoc sign-in and password, Claude / Codex accounts, API keys, Telegram target, backup password.',
    '- Decisions: answering approval / question / confirmation cards (that conversation), approving Codex hooks or trusting a project (harness workbench), accepting a file changed outside Hammoc (where it shows), restoring a backup (Backup).',
    '- Disconnect (Settings): updating or restarting the server — ends every conversation, this one too.',
    '',
    '## Instead',
    '',
    `- Another project's file contents or Git diff: your own tools (folder from ${via('hammoc_project_asset_list')}) or ${via('hammoc_project_ask')}.`,
    `- Writing another project's files or Git, or splitting its commits: a new conversation there (${via('hammoc_session_start')}); read the result with ${via('hammoc_session_status')} / ${via('hammoc_session_history')}.`,
    `- A tool you need is off: ${TURN_ON}.`,
    '',
    '## The note',
    '',
    `Keep \`NOTE.md\` to ${NOTE_MAX_CHARS.toLocaleString('en-US')} characters or fewer; move finished items to \`NOTE-ARCHIVE.md\`.`,
    '',
    `## Tools (call \`${TOOL_NAME_PREFIX}<name>\`)`,
  );

  const byBundle = new Map<HammocToolBundleId, string[]>();
  for (const [tool, { bundle }] of Object.entries(tables.bundles)) {
    if (!visible(tool)) continue;
    const list = byBundle.get(bundle) ?? [];
    list.push(tool);
    byBundle.set(bundle, list);
  }

  const off: HammocToolBundleId[] = [];
  for (const id of HAMMOC_TOOL_BUNDLE_IDS) {
    if (!selection.bundles.includes(id)) {
      off.push(id);
      continue;
    }
    const tools = byBundle.get(id);
    if (!tools) continue;
    out.push('', `### ${id} — ${BUNDLE_GISTS[id]}`);
    for (const [column, label] of GUIDE_COLUMNS) {
      const names = tools.filter((t) => columnOf(t, tables) === column).map(short);
      if (names.length > 0) out.push(`- ${label}: ${names.join(', ')}`);
    }
  }
  if (byBundle.size === 0) out.push('', 'None — every bundle is off.');

  if (off.length > 0) {
    out.push('', '## Off — a person turns these on in the Hami settings window', '');
    for (const id of off) out.push(`- ${id} — ${BUNDLE_GISTS[id]}`);
  }

  return `${out.join('\n')}\n`;
}
