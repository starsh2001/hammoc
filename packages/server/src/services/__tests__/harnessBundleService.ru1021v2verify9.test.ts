/**
 * RU-10.2.1 v2 verify9 new-A (verdict #19): the bundle export ran the
 * line-wise secrets policy over whole files, frontmatter and `.yaml` files
 * included. "Exclude" (the default) swapped every YAML line holding a secret
 * for `<< SECRET REMOVED >>` — the `key:`, indentation, list marker or `#`
 * went with it — and "Replace with reference" wrote a bare `${…}` into flow
 * lists / maps. Either way the receiving side could not read the file (a
 * broken card; a rename import threw HARNESS_PARSE_ERROR). The policy now
 * treats YAML as YAML: only the secret value (or comment) changes, and the
 * result reads as the same document.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import JSZip from 'jszip';
import { parse, parseDocument } from 'yaml';
import { harnessBundleService } from '../harnessBundleService.js';
import { projectService } from '../projectService.js';
import { harnessPluginService } from '../harnessPluginService.js';
import { findFrontmatter } from '../../utils/frontmatterSlice.js';
import { applyPolicyToMarkdown, SECRET_REMOVED_TEXT_PLACEHOLDER } from '../../utils/applySecretsPolicy.js';
import type { SecretsPolicy } from '@hammoc/shared';

const SECRET = 'sk-AbCdEfGhIjKlMnOpQrStUvWx12';
const REMOVED = SECRET_REMOVED_TEXT_PLACEHOLDER;
const REF = /^\$\{[A-Z0-9_]+\}$/;

const AGENT = [
  '---',
  'name: qa',
  `description: Calls API with ${SECRET}`,
  `tools: [Read, ${SECRET}]`,
  `quoted: ["Read", "${SECRET}"]`,
  `mcpServers: {gh: {env: {TOKEN: ${SECRET}}}}`,
  'extra:',
  '  - plain item',
  `  - ${SECRET}`,
  `# api key ${SECRET}`,
  'model: sonnet',
  '---',
  'Body line one',
  `Body line with ${SECRET}`,
  '',
].join('\n');

const COMMAND = ['---', 'description: run it', `allowed-tools: [Bash, ${SECRET}]`, '---', 'Run the thing.', ''].join('\n');
const SKILL = ['---', 'name: alpha', 'description: a', `metadata: {token: ${SECRET}}`, '---', 'Alpha body', ''].join('\n');
const SKILL_CONF = [`servers: {api: {key: ${SECRET}}}`, 'name: conf', ''].join('\n');
const BMAD = ['slashPrefix: BMad', `extras: {apiKey: ${SECRET}}`, `plain: ${SECRET}`, ''].join('\n');

/** The frontmatter of a markdown file, read as YAML — throws on any YAML error. */
function readFrontmatter(text: string): Record<string, unknown> {
  const slice = findFrontmatter(text);
  if (!slice) throw new Error('no frontmatter');
  return readYaml(slice.inner);
}

function readYaml(text: string): Record<string, unknown> {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) throw new Error(`YAML error: ${doc.errors[0].message}`);
  return doc.toJS() as Record<string, unknown>;
}

/** Every line of `before` without the secret is the same line of `after`. */
function expectSecretFreeLinesKept(before: string, after: string): void {
  const a = before.split('\n');
  const b = after.split('\n');
  expect(b).toHaveLength(a.length);
  a.forEach((line, i) => {
    if (!line.includes(SECRET)) expect(b[i]).toBe(line);
  });
}

describe('harnessBundleService — RU-10.2.1 v2 verify9 secrets policy on YAML', () => {
  let tmpHome: string;
  let tmpSource: string;
  let tmpTarget: string;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1021v9-home-'));
    tmpSource = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1021v9-src-'));
    tmpTarget = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1021v9-dst-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    vi.spyOn(projectService, 'resolveOriginalPath').mockImplementation(async (slug: string) =>
      slug === 'target' ? tmpTarget : tmpSource,
    );
    vi.spyOn(harnessPluginService, 'listCards').mockResolvedValue({
      cards: [],
      enabledPluginsFormat: 'object',
      settingsMtime: '',
    });
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    for (const dir of [tmpHome, tmpSource, tmpTarget]) await fs.rm(dir, { recursive: true, force: true });
  });

  async function write(root: string, rel: string, content: string): Promise<void> {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }

  async function seedSource(): Promise<void> {
    await write(tmpSource, '.claude/agents/qa.md', AGENT);
    await write(tmpSource, '.claude/commands/run.md', COMMAND);
    await write(tmpSource, '.claude/skills/alpha/SKILL.md', SKILL);
    await write(tmpSource, '.claude/skills/alpha/conf.yaml', SKILL_CONF);
    await write(tmpSource, '.bmad-core/core-config.yaml', BMAD);
  }

  async function exportFiles(secretsPolicy: SecretsPolicy) {
    const exp = await harnessBundleService.export({
      projectSlug: 'source',
      includes: ['agents', 'commands', 'skills', 'bmad'],
      secretsPolicy,
    });
    const zip = await JSZip.loadAsync(exp.zipBuffer);
    const read = async (name: string) => {
      const file = zip.file(name);
      if (!file) throw new Error(`missing ${name}`);
      return file.async('string');
    };
    return {
      exp,
      agent: await read('agents/qa.md'),
      command: await read('commands/run.md'),
      skill: await read('skills/alpha/SKILL.md'),
      skillConf: await read('skills/alpha/conf.yaml'),
      bmad: await read('bmad-core-config.yaml'),
    };
  }

  it('"excluded" swaps only the secret values and comments — every YAML file still reads', async () => {
    await seedSource();
    const out = await exportFiles('excluded');

    for (const text of [out.agent, out.command, out.skill, out.skillConf, out.bmad]) {
      expect(text).not.toContain(SECRET);
    }
    expect(readFrontmatter(out.agent)).toEqual({
      name: 'qa',
      description: REMOVED,
      tools: ['Read', REMOVED],
      quoted: ['Read', REMOVED],
      mcpServers: { gh: { env: { TOKEN: REMOVED } } },
      extra: ['plain item', REMOVED],
      model: 'sonnet',
    });
    expect(out.agent).toContain(`# ${REMOVED}\n`);
    expect(out.agent).toContain(`\nBody line one\n${REMOVED}\n`);
    expect(readFrontmatter(out.command)).toEqual({ description: 'run it', 'allowed-tools': ['Bash', REMOVED] });
    expect(readFrontmatter(out.skill)).toEqual({ name: 'alpha', description: 'a', metadata: { token: REMOVED } });
    expect(readYaml(out.skillConf)).toEqual({ servers: { api: { key: REMOVED } }, name: 'conf' });
    expect(readYaml(out.bmad)).toEqual({ slashPrefix: 'BMad', extras: { apiKey: REMOVED }, plain: REMOVED });

    expectSecretFreeLinesKept(AGENT, out.agent);
    expectSecretFreeLinesKept(COMMAND, out.command);
    expectSecretFreeLinesKept(SKILL, out.skill);
    expectSecretFreeLinesKept(BMAD, out.bmad);
    // Five frontmatter values + one comment + one body line, one each in the
    // command / SKILL.md / conf.yaml, two in core-config.yaml.
    expect(out.exp.secretsRemovedCount).toBe(12);
  });

  it('"placeholder" quotes flow values that take a reference — every YAML file still reads', async () => {
    await seedSource();
    const out = await exportFiles('placeholder');

    for (const text of [out.agent, out.command, out.skill, out.skillConf, out.bmad]) {
      expect(text).not.toContain(SECRET);
    }
    const agent = readFrontmatter(out.agent) as {
      description: string;
      tools: string[];
      quoted: string[];
      mcpServers: { gh: { env: { TOKEN: string } } };
      extra: string[];
    };
    expect(Object.keys(agent)).toEqual(['name', 'description', 'tools', 'quoted', 'mcpServers', 'extra', 'model']);
    expect(agent.description).toMatch(/^Calls API with \$\{[A-Z0-9_]+\}$/);
    expect(agent.tools[0]).toBe('Read');
    expect(agent.tools[1]).toMatch(REF);
    expect(agent.quoted[1]).toMatch(REF);
    expect(agent.mcpServers.gh.env.TOKEN).toMatch(REF);
    expect(agent.extra).toEqual(['plain item', expect.stringMatching(REF)]);
    expect((readFrontmatter(out.command) as { 'allowed-tools': string[] })['allowed-tools'][1]).toMatch(REF);
    expect((readFrontmatter(out.skill) as { metadata: { token: string } }).metadata.token).toMatch(REF);
    expect((readYaml(out.skillConf) as { servers: { api: { key: string } } }).servers.api.key).toMatch(REF);
    const bmad = readYaml(out.bmad) as { extras: { apiKey: string }; plain: string };
    expect(bmad.extras.apiKey).toMatch(REF);
    expect(bmad.plain).toMatch(REF);

    expectSecretFreeLinesKept(AGENT, out.agent);
    expectSecretFreeLinesKept(BMAD, out.bmad);
  });

  it('an "excluded" bundle imports with "rename" — the new name lands in the frontmatter', async () => {
    await seedSource();
    await write(tmpTarget, '.claude/agents/qa.md', '---\nname: qa\ndescription: mine\n---\nmine\n');
    const exp = await harnessBundleService.export({
      projectSlug: 'source',
      includes: ['agents'],
      secretsPolicy: 'excluded',
    });

    const result = await harnessBundleService.import({
      projectSlug: 'target',
      zipBuffer: exp.zipBuffer,
      dryRun: false,
      itemActions: { 'agent:qa': 'rename' },
    });
    expect(result.appliedSummary?.results).toEqual([
      expect.objectContaining({ identity: 'qa', status: 'renamed' }),
    ]);

    const files = (await fs.readdir(path.join(tmpTarget, '.claude', 'agents'))).sort();
    expect(files).toHaveLength(2);
    const renamed = files.find((f) => f !== 'qa.md')!;
    const text = await fs.readFile(path.join(tmpTarget, '.claude', 'agents', renamed), 'utf-8');
    const fm = readFrontmatter(text);
    expect(fm.name).toBe(renamed.replace(/\.md$/, ''));
    expect(fm.tools).toEqual(['Read', REMOVED]);
    expect(text).not.toContain(SECRET);
    // The receiving side's own agent is untouched.
    expect(parse(findFrontmatter(await fs.readFile(path.join(tmpTarget, '.claude', 'agents', 'qa.md'), 'utf-8'))!.inner))
      .toEqual({ name: 'qa', description: 'mine' });
  });

  it('a frontmatter that never read as YAML falls back to the line rule — no secret is left behind', () => {
    const broken = ['---', 'name: [qa', `token: ${SECRET}`, '---', 'body', ''].join('\n');
    for (const policy of ['excluded', 'placeholder'] as const) {
      const r = applyPolicyToMarkdown({ policy, domain: 'agent', cardName: 'qa', text: broken });
      expect(r.text).not.toContain(SECRET);
      expect(r.removedCount + r.replacedCount).toBe(1);
    }
  });

  it('CRLF frontmatter keeps its line endings', () => {
    const crlf = AGENT.replace(/\n/g, '\r\n');
    const r = applyPolicyToMarkdown({ policy: 'excluded', domain: 'agent', cardName: 'qa', text: crlf });
    expect(r.text).not.toContain(SECRET);
    expect(r.text.replace(/\r\n/g, '')).not.toContain('\n');
    expect(readFrontmatter(r.text).extra).toEqual(['plain item', REMOVED]);
  });
});
