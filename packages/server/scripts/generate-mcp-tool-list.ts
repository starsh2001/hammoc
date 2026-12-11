/**
 * Story 61.11 (SM decision 5): print the manual §12.21 tool list — every registered Hammoc MCP
 * tool by bundle (card order), with its grade and the first sentence of its own description.
 * Bundles and grades come from the ledger (TOOL_BUNDLES) and the roster; descriptions from the
 * tools the MCP server really registers (the same registrars every session gets). Paste the
 * output into docs/MANUAL.md §12.21; the manual test (utils/__tests__/manualToolList.test.ts)
 * fails when the manual's names and the roster drift apart.
 *
 * Usage (from packages/server): npx tsx scripts/generate-mcp-tool-list.ts
 */
import { HAMMOC_TOOL_BUNDLES } from '@hammoc/shared';
import { hammocMcpService } from '../src/services/hammocMcpService.js';
import { TOOL_BUNDLES } from '../src/utils/mcpCoverage.js';
import { HAMMOC_MCP_TOOL_GRADES, classifyHammocMcpTool } from '../src/utils/mcpToolPolicy.js';
import { BUNDLE_GISTS } from '../src/utils/hammocCapabilityGuide.js';

type Registered = { description?: string };

const registered = new Map<string, Registered>();
(hammocMcpService as unknown as { buildServer(tools: Map<string, Registered>): unknown }).buildServer(registered);

const GRADE_LABEL = { R1: 'read', R2: 'change', R3: 'permission settings', R4: 'Bypass only', R5: 'confirm' } as const;

function gradeLabel(tool: string): string {
  const grade = HAMMOC_MCP_TOOL_GRADES.get(tool);
  if (grade === undefined) throw new Error(`${tool} is not in the roster`);
  if (grade === 'existing') return classifyHammocMcpTool(tool) === 'read' ? 'read' : 'change';
  return GRADE_LABEL[grade];
}

/** A one-line summary longer than this is cut at its lead clause (a manual line, not the whole description). */
const LINE_MAX = 200;

/** The description's first sentence — up to the first ". " (or the whole text) — cut to its lead clause when long. */
function firstSentence(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const end = flat.search(/\.\s/);
  let line = end === -1 ? flat.replace(/\.$/, '') : flat.slice(0, end);
  if (line.length <= LINE_MAX) return line;
  const clause = [': ', ' — ', '; ', ' ('].map((sep) => line.indexOf(sep)).filter((i) => i >= 40).sort((a, b) => a - b)[0];
  if (clause !== undefined && clause <= LINE_MAX) return line.slice(0, clause);
  line = line.slice(0, line.lastIndexOf(' ', LINE_MAX));
  return `${line}…`;
}

const missing = Object.keys(TOOL_BUNDLES).filter((t) => !registered.has(t));
const unlisted = [...registered.keys()].filter((t) => !(t in TOOL_BUNDLES));
if (missing.length > 0 || unlisted.length > 0) {
  throw new Error(`registered tools and the ledger differ — not registered: ${missing.join(', ')}; not in the ledger: ${unlisted.join(', ')}`);
}

const lines: string[] = [];
for (const { id, group } of HAMMOC_TOOL_BUNDLES) {
  const tools = Object.entries(TOOL_BUNDLES).filter(([, v]) => v.bundle === id).map(([t]) => t);
  lines.push('', `**${id}** (${group === 'daily' ? 'daily work' : 'administration'}, ${tools.length}) — ${BUNDLE_GISTS[id]}.`, '');
  for (const tool of tools) {
    lines.push(`- \`${tool}\` *(${gradeLabel(tool)})* — ${firstSentence(registered.get(tool)?.description ?? '')}.`);
  }
}
process.stdout.write(`${lines.join('\n').trimStart()}\n\nTotal: ${Object.keys(TOOL_BUNDLES).length} tools.\n`);
process.exit(0);
