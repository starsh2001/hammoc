/**
 * Story 61.11 (SM decision 5): the manual's §12.21 tool list names exactly the registered Hammoc
 * tools — the roster (HAMMOC_MCP_TOOL_GRADES). The target is the SHIPPED shard
 * (resources/manual/12-*.md), as in manualScriptApiReference.test.ts: it holds in any checkout and
 * catches a manual edited without `npm run build:manual-shards`. A tool added without a manual
 * line, or a retired name left behind, turns this red — regenerate the list with
 * `npx tsx scripts/generate-mcp-tool-list.ts` (packages/server).
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HAMMOC_MCP_TOOL_GRADES } from '../../utils/mcpToolPolicy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SHARD_PATH = path.resolve(__dirname, '..', '..', '..', 'resources', 'manual', '12-harness-workbench.md');

/** §12.21's text: from its heading to the next `### 12.` heading. */
async function section1221(): Promise<string> {
  const doc = (await fs.readFile(SHARD_PATH, 'utf8')).replace(/\r\n/g, '\n');
  const start = doc.indexOf('\n### 12.21 ');
  expect(start, '§12.21 heading not found in the shard').toBeGreaterThan(-1);
  const end = doc.indexOf('\n### 12.', start + 1);
  return doc.slice(start, end === -1 ? undefined : end);
}

/**
 * Tool names in a text: `mcp__hammoc__` prefixes dropped first, then every `hammoc_[a-z0-9_]+`
 * not preceded by a word character (a lone `hammoc_` is not a name).
 */
export function toolNamesIn(text: string): Set<string> {
  const plain = text.replace(/mcp__hammoc__/g, '');
  const names = new Set<string>();
  for (const m of plain.matchAll(/(?<![a-z0-9_])hammoc_[a-z0-9_]+/g)) names.add(m[0]);
  return names;
}

describe('manual §12.21 — the tool list matches the roster (Story 61.11)', () => {
  it('names every registered tool and nothing else', async () => {
    const named = toolNamesIn(await section1221());
    const roster = new Set(HAMMOC_MCP_TOOL_GRADES.keys());
    expect([...roster].filter((t) => !named.has(t)), 'registered but missing from §12.21').toEqual([]);
    expect([...named].filter((t) => !roster.has(t)), 'named in §12.21 but not registered (retired or misspelled)').toEqual([]);
  });

  it('states the total', async () => {
    expect(await section1221()).toContain(`Total: ${HAMMOC_MCP_TOOL_GRADES.size} tools.`);
  });

  it('the name rule: prefix stripped, a lone prefix and word-glued names ignored', () => {
    expect([...toolNamesIn('`mcp__hammoc__hammoc_overview`, the `hammoc_` prefix, xhammoc_nope, hammoc_a_b.')].sort()).toEqual([
      'hammoc_a_b',
      'hammoc_overview',
    ]);
  });
});
