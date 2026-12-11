/**
 * RU-10.2.1 v2 #2 (owner decision 2026-10-27): the import's "rename" action
 * writes the bundle item under a real new name instead of overwriting the
 * local one — agents / skills change file (folder) name and frontmatter
 * `name` together, commands their file name, MCP servers their key; hooks
 * have no name and are skipped; the summary's `renamed` count is real.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import JSZip from 'jszip';
import { harnessBundleService } from '../harnessBundleService.js';
import { projectService } from '../projectService.js';
import { harnessPluginService } from '../harnessPluginService.js';
import type { BundleItem, BundleManifest, ImportItemAction } from '@hammoc/shared';

describe('harnessBundleService — RU-10.2.1 v2 #2 rename', () => {
  let tmpHome: string;
  let tmpProject: string;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1021r-home-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1021r-proj-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
    vi.spyOn(harnessPluginService, 'listCards').mockResolvedValue({
      cards: [],
      enabledPluginsFormat: 'object',
      settingsMtime: '',
    });
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpProject, { recursive: true, force: true });
  });

  async function importWith(
    items: Array<Omit<BundleItem, 'sourceShareScope'>>,
    includes: string[],
    files: Record<string, string>,
    itemActions: Record<string, ImportItemAction>,
  ) {
    const manifest: BundleManifest = {
      bundleVersion: 1,
      hammocVersion: '0.0.0',
      claudeCodeSpecVersion: null,
      createdAt: new Date().toISOString(),
      sourceProjectSlug: 'src',
      includes: includes as BundleManifest['includes'],
      secretsPolicy: 'excluded',
      pluginDependencies: [],
      items: items.map((i) => ({ ...i, sourceShareScope: 'shared' })),
    };
    const zip = new JSZip();
    zip.file('manifest.json', JSON.stringify(manifest));
    for (const [name, content] of Object.entries(files)) zip.file(name, content);
    const zipBuffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const res = await harnessBundleService.import({ projectSlug: 'p', zipBuffer, dryRun: false, itemActions });
    return res.appliedSummary!;
  }

  async function write(rel: string, content: string): Promise<void> {
    const abs = path.join(tmpProject, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }

  const read = (rel: string) => fs.readFile(path.join(tmpProject, rel), 'utf-8');

  it('an agent keeps the local file and lands as <name>-bundle with the same frontmatter name', async () => {
    await write('.claude/agents/dev.md', '---\nname: dev\ndescription: local\n---\nLOCAL EDITS\n');
    const summary = await importWith(
      [{ domain: 'agent', identity: 'dev', relativePath: 'agents/dev.md' }],
      ['agents'],
      { 'agents/dev.md': '---\nname: dev\ndescription: bundled\n---\nBUNDLE BODY\n' },
      { 'agent:dev': 'rename' },
    );
    expect(await read('.claude/agents/dev.md')).toBe('---\nname: dev\ndescription: local\n---\nLOCAL EDITS\n');
    const renamed = await read('.claude/agents/dev-bundle.md');
    expect(renamed).toMatch(/^---\nname: dev-bundle\n/);
    expect(renamed).toContain('description: bundled');
    expect(renamed).toContain('BUNDLE BODY');
    expect(summary).toMatchObject({ applied: 0, renamed: 1 });
    expect(summary.results[0]).toMatchObject({
      action: 'rename',
      status: 'renamed',
      finalPath: '.claude/agents/dev-bundle.md',
    });
  });

  it('a long agent name is cut so the new name stays a valid agent name', async () => {
    const long = `a${'b'.repeat(48)}c`; // 50 chars — the agent name ceiling
    await write(`.claude/agents/${long}.md`, `---\nname: ${long}\n---\nLOCAL\n`);
    const summary = await importWith(
      [{ domain: 'agent', identity: long, relativePath: `agents/${long}.md` }],
      ['agents'],
      { [`agents/${long}.md`]: `---\nname: ${long}\n---\nBUNDLE\n` },
      { [`agent:${long}`]: 'rename' },
    );
    const finalPath = summary.results[0].finalPath!;
    const newName = path.basename(finalPath, '.md');
    expect(newName).toMatch(/^[a-z][a-z0-9-]{1,48}[a-z0-9]$/);
    expect(newName.endsWith('-bundle')).toBe(true);
    expect(await read(finalPath)).toContain(`name: ${newName}`);
  });

  it('a skill lands in <name>-bundle/ with every bundled file and the new name in SKILL.md', async () => {
    await write('.claude/skills/foo/SKILL.md', '---\nname: foo\ndescription: local\n---\nLOCAL\n');
    const summary = await importWith(
      [{ domain: 'skill', identity: 'foo', relativePath: 'skills/foo/SKILL.md' }],
      ['skills'],
      {
        'skills/foo/SKILL.md': '---\nname: foo\ndescription: bundled\n---\nBUNDLE\n',
        'skills/foo/scripts/run.py': 'print("bundle")\n',
      },
      { 'skill:foo': 'rename' },
    );
    expect(await read('.claude/skills/foo/SKILL.md')).toContain('LOCAL');
    await expect(fs.stat(path.join(tmpProject, '.claude/skills/foo/scripts'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await read('.claude/skills/foo-bundle/SKILL.md')).toMatch(/^---\nname: foo-bundle\n/);
    expect(await read('.claude/skills/foo-bundle/scripts/run.py')).toBe('print("bundle")\n');
    expect(summary).toMatchObject({ applied: 0, renamed: 1 });
    expect(summary.results[0]).toMatchObject({ status: 'renamed', finalPath: '.claude/skills/foo-bundle/SKILL.md' });
  });

  it('a command gets a new file name in its own folder', async () => {
    await write('.claude/commands/team/review.md', 'LOCAL\n');
    const summary = await importWith(
      [{ domain: 'command', identity: '/team:review', relativePath: 'commands/team/review.md' }],
      ['commands'],
      { 'commands/team/review.md': 'BUNDLE\n' },
      { 'command:/team:review': 'rename' },
    );
    expect(await read('.claude/commands/team/review.md')).toBe('LOCAL\n');
    expect(await read('.claude/commands/team/review-bundle.md')).toBe('BUNDLE\n');
    expect(summary).toMatchObject({ applied: 0, renamed: 1 });
  });

  it('an MCP server is added under a suffixed key and the local server stays', async () => {
    await write(
      '.mcp.json',
      JSON.stringify({ mcpServers: { db: { command: 'local-db' }, 'db-bundle': { command: 'older-copy' } } }, null, 2),
    );
    const summary = await importWith(
      [{ domain: 'mcp', identity: 'db', relativePath: '.mcp.json' }],
      ['mcp'],
      { '.mcp.json': JSON.stringify({ mcpServers: { db: { command: 'bundle-db' } } }) },
      { 'mcp:db': 'rename' },
    );
    const servers = JSON.parse(await read('.mcp.json')).mcpServers;
    expect(servers.db).toEqual({ command: 'local-db' });
    expect(servers['db-bundle']).toEqual({ command: 'older-copy' });
    expect(servers['db-bundle-2']).toEqual({ command: 'bundle-db' });
    expect(summary).toMatchObject({ applied: 0, renamed: 1 });
  });

  it('a hook "rename" is skipped — a hook has no name — and nothing is registered', async () => {
    const before = JSON.stringify({ hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'echo local' }] }] } });
    await write('.claude/settings.json', before);
    const summary = await importWith(
      [{ domain: 'hook', identity: 'Stop:0:0', relativePath: 'hooks-fragment.json' }],
      ['hooks'],
      { 'hooks-fragment.json': JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo bundle' }] }] } }) },
      { 'hook:Stop:0:0': 'rename' },
    );
    expect(await read('.claude/settings.json')).toBe(before);
    expect(summary).toMatchObject({ applied: 0, skipped: 1, renamed: 0 });
  });

  it('a renamed item does not take a name another item of the same import writes', async () => {
    await write('.claude/agents/dev.md', '---\nname: dev\n---\nLOCAL\n');
    const summary = await importWith(
      [
        { domain: 'agent', identity: 'dev', relativePath: 'agents/dev.md' },
        { domain: 'agent', identity: 'dev-bundle', relativePath: 'agents/dev-bundle.md' },
      ],
      ['agents'],
      {
        'agents/dev.md': '---\nname: dev\n---\nRENAMED COPY\n',
        'agents/dev-bundle.md': '---\nname: dev-bundle\n---\nITS OWN AGENT\n',
      },
      { 'agent:dev': 'rename', 'agent:dev-bundle': 'overwrite' },
    );
    expect(await read('.claude/agents/dev.md')).toContain('LOCAL');
    expect(await read('.claude/agents/dev-bundle.md')).toContain('ITS OWN AGENT');
    expect(await read('.claude/agents/dev-bundle-2.md')).toMatch(/^---\nname: dev-bundle-2\n---\nRENAMED COPY/);
    expect(summary).toMatchObject({ applied: 1, renamed: 1 });
  });
});
