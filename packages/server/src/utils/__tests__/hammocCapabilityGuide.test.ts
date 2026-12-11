/**
 * Story 61.11 (AC 2): the capability guide is generated from the ledger, the roster and a
 * resolved selection — its per-bundle tool list is exactly the visible set, the alternatives
 * name a tool only when it is visible, rules come before names, and it fits its size budget.
 */
import { describe, expect, it } from 'vitest';
import { HAMMOC_TOOL_BUNDLE_IDS, resolveHammocToolSelection, type ResolvedHammocTools } from '@hammoc/shared';
import {
  BUNDLE_GISTS,
  CAPABILITY_GUIDE_MAX_CHARS,
  GUIDE_COLUMNS,
  NOTE_MAX_CHARS,
  TOOL_NAME_PREFIX,
  renderCapabilityGuide,
} from '../hammocCapabilityGuide.js';
import { DEFAULT_HAMMOC_TOOL_TABLES, isHammocToolVisible } from '../hammocToolBundles.js';
import { HAMMOC_MCP_TOOL_GRADES } from '../mcpToolPolicy.js';

const resolve = (value: unknown): ResolvedHammocTools => resolveHammocToolSelection(value, undefined);

const ALL = resolve({ preset: 'all' });
const STANDARD = resolve({ preset: 'standard' });
const OFF = resolve({ preset: 'off' });
/** Every bundle on, the "irreversible changes" switch off. */
const ALL_NO_R5 = resolve({ preset: 'custom', bundles: [...HAMMOC_TOOL_BUNDLE_IDS], allowIrreversible: false });
/** The bundles the alternatives paragraph names tools from, off. */
const NO_ALTERNATIVES = resolve({
  preset: 'custom',
  bundles: HAMMOC_TOOL_BUNDLE_IDS.filter((id) => id !== 'delegate' && id !== 'status-read'),
  allowIrreversible: true,
});
const SELECTIONS: Record<string, ResolvedHammocTools> = { ALL, STANDARD, OFF, ALL_NO_R5, NO_ALTERNATIVES };

/** The per-bundle lists: bundle → column label → full tool names (prefix restored). */
function parseTools(guide: string): Map<string, Map<string, string[]>> {
  const start = guide.indexOf('\n## Tools');
  const end = guide.indexOf('\n## Off');
  const section = guide.slice(start, end === -1 ? undefined : end);
  const out = new Map<string, Map<string, string[]>>();
  let bundle: Map<string, string[]> | undefined;
  for (const line of section.split('\n')) {
    const head = /^### ([a-z-]+) — /.exec(line);
    if (head) {
      bundle = new Map();
      out.set(head[1], bundle);
      continue;
    }
    const row = /^- ([^:]+): (.+)$/.exec(line);
    if (row && bundle) bundle.set(row[1], row[2].split(', ').map((n) => `${TOOL_NAME_PREFIX}${n}`));
  }
  return out;
}

const listed = (guide: string) => [...parseTools(guide).values()].flatMap((cols) => [...cols.values()].flat()).sort();
const visibleSet = (sel: ResolvedHammocTools) => Object.keys(DEFAULT_HAMMOC_TOOL_TABLES.bundles).filter((t) => isHammocToolVisible(t, sel)).sort();
const sectionOf = (guide: string, heading: string) => {
  const from = guide.indexOf(`\n## ${heading}`);
  const to = guide.indexOf('\n## ', from + 1);
  return guide.slice(from, to === -1 ? undefined : to);
};

describe('renderCapabilityGuide', () => {
  it.each(Object.keys(SELECTIONS))('%s: the per-bundle list is exactly the visible tools, each under its own bundle', (key) => {
    const sel = SELECTIONS[key];
    const guide = renderCapabilityGuide(sel);
    expect(listed(guide)).toEqual(visibleSet(sel));
    for (const [bundle, cols] of parseTools(guide)) {
      for (const name of [...cols.values()].flat()) expect(DEFAULT_HAMMOC_TOOL_TABLES.bundles[name]?.bundle, name).toBe(bundle);
    }
  });

  it('the switch off drops the new R5 tools only; existing tools stay whatever the switch', () => {
    const withR5 = listed(renderCapabilityGuide(ALL));
    const without = listed(renderCapabilityGuide(ALL_NO_R5));
    expect(withR5.filter((t) => !without.includes(t)).every((t) => HAMMOC_MCP_TOOL_GRADES.get(t) === 'R5')).toBe(true);
    expect(without.some((t) => HAMMOC_MCP_TOOL_GRADES.get(t) === 'R5')).toBe(false);
    const existing = [...HAMMOC_MCP_TOOL_GRADES].filter(([, g]) => g === 'existing').map(([n]) => n);
    for (const t of existing) expect(without, t).toContain(t);
  });

  it('standard lists the admin bundles as off; off lists every bundle as off and no tools', () => {
    const standard = renderCapabilityGuide(STANDARD);
    const offPart = sectionOf(standard, 'Off');
    for (const id of ['conversation-flow', 'project-admin', 'git-read', 'settings', 'harness']) expect(offPart).toContain(`- ${id} — `);
    expect(offPart).toContain('Hami settings window');
    const off = renderCapabilityGuide(OFF);
    for (const id of HAMMOC_TOOL_BUNDLE_IDS) expect(sectionOf(off, 'Off')).toContain(`- ${id} — ${BUNDLE_GISTS[id]}`);
    expect(parseTools(off).size).toBe(0);
    expect(off).toContain('None — every bundle is off.');
  });

  it('every bundle id has a gist', () => {
    expect(Object.keys(BUNDLE_GISTS).sort()).toEqual([...HAMMOC_TOOL_BUNDLE_IDS].sort());
    for (const id of HAMMOC_TOOL_BUNDLE_IDS) expect(BUNDLE_GISTS[id].trim(), id).not.toBe('');
  });

  it('five columns by grade — R3 under "settings (narrowing ok)", R4 under "Bypass only", R5 under "confirm"', () => {
    expect(GUIDE_COLUMNS.map(([, label]) => label)).toEqual(['read', 'change', 'settings (narrowing ok)', 'Bypass only', 'confirm']);
    const cols = parseTools(renderCapabilityGuide(ALL));
    const byLabel = (label: string) => [...cols.values()].flatMap((c) => c.get(label) ?? []);
    const grade = (t: string) => HAMMOC_MCP_TOOL_GRADES.get(t);
    expect(byLabel('settings (narrowing ok)').length).toBeGreaterThan(0);
    expect(byLabel('settings (narrowing ok)').every((t) => grade(t) === 'R3')).toBe(true);
    expect(byLabel('Bypass only').every((t) => grade(t) === 'R4')).toBe(true);
    expect(byLabel('confirm').every((t) => grade(t) === 'R5')).toBe(true);
    expect(byLabel('read').every((t) => grade(t) === 'R1' || grade(t) === 'existing')).toBe(true);
    expect(byLabel('read')).toContain('hammoc_overview');
    expect(byLabel('change')).toContain('hammoc_session_start');
  });

  it("the person's part has the three decision-3 categories; the alternatives route files and Git to the agent's tools and a new conversation", () => {
    const guide = renderCapabilityGuide(ALL);
    const person = sectionOf(guide, "The person's part");
    for (const c of ['Security', 'Decisions', 'Disconnect']) expect(person).toContain(`- ${c}`);
    const instead = sectionOf(guide, 'Instead');
    for (const t of ['hammoc_project_asset_list', 'hammoc_project_ask', 'hammoc_session_start', 'hammoc_session_status', 'hammoc_session_history']) {
      expect(instead, t).toContain(`\`${t}\``);
    }
    expect(instead).toMatch(/your own tools/);
  });

  it('Story 64.5: the rules name what raises a confirmation card and not to resend; the person answers it', () => {
    const guide = renderCapabilityGuide(ALL);
    const rules = sectionOf(guide, 'Permission rules');
    // The card's own result says not to resend and where to read the outcome (confirmationPendingResult) — the guide only names when one comes.
    expect(rules).toMatch(/With a person behind you, refusals for Bypass, running work, another project's chat or a stopped run become cards/);
    expect(sectionOf(guide, "The person's part")).toMatch(/- Decisions: answering approval \/ question \/ confirmation cards/);
  });

  it.each(['OFF', 'NO_ALTERNATIVES'])('%s: the alternatives name no hidden tool — they say where a person turns it on', (key) => {
    const instead = sectionOf(renderCapabilityGuide(SELECTIONS[key]), 'Instead');
    for (const t of ['hammoc_project_asset_list', 'hammoc_project_ask', 'hammoc_session_start', 'hammoc_session_status', 'hammoc_session_history']) {
      expect(instead, t).not.toContain(t);
    }
    // Story 64.5: an off tool names its bundle; the section's own line says where a person turns it on (the size budget).
    expect(instead).toContain('[off — the delegate bundle]');
    expect(instead).toContain('[off — the status-read bundle]');
    expect(instead).toContain('a person turns its bundle on in the Hami settings window');
  });

  it('rules first: the permission rules sit in the first 1,500 characters, the tool names after the rules', () => {
    const guide = renderCapabilityGuide(ALL);
    const rules = guide.indexOf('## Permission rules');
    expect(rules).toBeGreaterThanOrEqual(0);
    expect(guide.indexOf('- confirm:')).toBeLessThan(1500);
    const order = ['## Permission rules', "## The person's part", '## Instead', '## The note', '## Tools'].map((h) => guide.indexOf(h));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  /** The text before the first rule heading — the part a cut keeps (SM decision 9). */
  const head = (guide: string) => guide.slice(0, guide.indexOf('\n## Permission rules'));

  // Story 63.4: the same literal as the client's reference line (utils/projectMentions.ts).
  it.each(Object.keys(SELECTIONS))('%s: tells how to read the project reference line the Hami input appends', (key) => {
    const front = head(renderCapabilityGuide(SELECTIONS[key]));
    expect(front).toContain('`Projects: @name = slug, …`');
    expect(front).toMatch(/use that slug as the project argument/);
  });

  // RU-05.1 v2 verify11 A: "this project" in a tool description is the residence for Hami, and the
  // project list leaves the residence out — the guide says so, ahead of the rules and the tools.
  it.each(Object.keys(SELECTIONS))('%s: says this conversation\'s project is the unlisted residence and another project needs projectSlug', (key) => {
    const guide = renderCapabilityGuide(SELECTIONS[key]);
    const front = head(guide);
    expect(front).toMatch(/your residence, a project the project list leaves out/);
    expect(front).toMatch(/"this project" or default, and a bare `sessionId`, mean it/);
    expect(front).toMatch(/another project's conversation, run or schedule, pass its `projectSlug`/);
    // The list tool is named only when visible (like the alternatives).
    const listVisible = isHammocToolVisible('hammoc_project_list', SELECTIONS[key]);
    expect(front.includes('`hammoc_project_list`')).toBe(listVisible);
    if (!listVisible) expect(front).toContain('[off — the status-read bundle]');
  });

  it('carries the note-size line', () => {
    expect(renderCapabilityGuide(ALL)).toContain(`Keep \`NOTE.md\` to ${NOTE_MAX_CHARS.toLocaleString('en-US')} characters or fewer`);
    expect(renderCapabilityGuide(ALL)).toContain('NOTE-ARCHIVE.md');
  });

  it(`fits the size budget (≤ ${CAPABILITY_GUIDE_MAX_CHARS}) for every preset and the alternatives-off pick`, () => {
    const sizes = Object.fromEntries(Object.entries(SELECTIONS).map(([k, sel]) => [k, renderCapabilityGuide(sel).length]));
    expect(Math.max(...Object.values(sizes)), JSON.stringify(sizes)).toBeLessThanOrEqual(CAPABILITY_GUIDE_MAX_CHARS);
  });
});
