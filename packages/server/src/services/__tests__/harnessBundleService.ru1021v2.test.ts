/**
 * RU-10.2.1 v2 verdict regressions for the harness bundle service:
 * #1 manifest identity escaping the project, #2 appendSection outside
 * CLAUDE.md, #3 skill assets outside the old extension allowlist, #4 JSONC
 * settings, #5 re-imported hooks, #9 decompression bombs, #11 skill preview
 * scope, #12 targets changed after the preview, #13 placeholder names across
 * cards, #14 value-path placeholders keeping the non-secret prefix.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import JSZip from 'jszip';
import {
  harnessBundleService,
  BundleTooLargeError,
  StaleBundleTargetError,
} from '../harnessBundleService.js';
import { projectService } from '../projectService.js';
import { harnessPluginService } from '../harnessPluginService.js';
import { UnsafeBundlePathError } from '../../utils/assertSafeBundlePath.js';
import type { BundleItem, BundleManifest } from '@hammoc/shared';

const SECRET = 'sk-AbcDEF1234567890ghijklMNOPqrst';

describe('harnessBundleService — RU-10.2.1 v2', () => {
  let tmpHome: string;
  let tmpProject: string;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1021-home-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1021-proj-'));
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

  function manifestOf(items: BundleItem[], includes: string[]): BundleManifest {
    return {
      bundleVersion: 1,
      hammocVersion: '0.0.0',
      claudeCodeSpecVersion: null,
      createdAt: new Date().toISOString(),
      sourceProjectSlug: 'src',
      includes: includes as BundleManifest['includes'],
      secretsPolicy: 'excluded',
      pluginDependencies: [],
      items,
    };
  }

  async function zipOf(manifest: BundleManifest, files: Record<string, string | Buffer>): Promise<Buffer> {
    const zip = new JSZip();
    zip.file('manifest.json', JSON.stringify(manifest));
    for (const [name, content] of Object.entries(files)) zip.file(name, content);
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  }

  async function write(rel: string, content: string): Promise<void> {
    const abs = path.join(tmpProject, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }

  // #1 ----------------------------------------------------------------------
  it('#1 refuses a manifest identity that would put an agent or command outside the project', async () => {
    const outside = path.join(path.dirname(tmpProject), `${path.basename(tmpProject)}-victim.md`);
    for (const item of [
      { domain: 'agent', identity: `../../../${path.basename(tmpProject)}-victim`, relativePath: 'agents/a.md' },
      { domain: 'command', identity: '/..:..:..:x', relativePath: 'commands/c.md' },
      { domain: 'agent', identity: '.. ', relativePath: 'agents/a.md' },
    ] as const) {
      const buf = await zipOf(manifestOf([{ ...item, sourceShareScope: 'shared' }], ['agents', 'commands']), {
        'agents/a.md': 'pwned',
        'commands/c.md': 'pwned',
      });
      await expect(
        harnessBundleService.import({
          projectSlug: 'p',
          zipBuffer: buf,
          dryRun: false,
          itemActions: { [`${item.domain}:${item.identity}`]: 'overwrite' },
        }),
      ).rejects.toBeInstanceOf(UnsafeBundlePathError);
    }
    await expect(fs.stat(outside)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // #2 ----------------------------------------------------------------------
  it('#2 appendSection on a non-CLAUDE.md item is skipped, not an overwrite', async () => {
    await write('.claude/agents/dev.md', 'LOCAL EDITS');
    const buf = await zipOf(
      manifestOf([{ domain: 'agent', identity: 'dev', relativePath: 'agents/dev.md', sourceShareScope: 'shared' }], ['agents']),
      { 'agents/dev.md': 'BUNDLE' },
    );
    const res = await harnessBundleService.import({
      projectSlug: 'p',
      zipBuffer: buf,
      dryRun: false,
      itemActions: { 'agent:dev': 'appendSection' },
    });
    expect(await fs.readFile(path.join(tmpProject, '.claude/agents/dev.md'), 'utf-8')).toBe('LOCAL EDITS');
    expect(res.appliedSummary?.results[0]).toMatchObject({ status: 'skipped' });
  });

  // #3 ----------------------------------------------------------------------
  it('#3 the secrets policy also covers .env / .toml / extension-less skill files', async () => {
    await write('.claude/skills/foo/SKILL.md', '---\nname: foo\n---\nbody\n');
    await write('.claude/skills/foo/.env', `API_KEY=${SECRET}\n`);
    await write('.claude/skills/foo/config.toml', `key = "${SECRET}"\n`);
    await write('.claude/skills/foo/run', `#!/bin/sh\nexport K=${SECRET}\n`);
    await fs.writeFile(path.join(tmpProject, '.claude/skills/foo/blob.bin'), Buffer.from([0, 1, 2, 3, 0xff]));
    const out = await harnessBundleService.export({ projectSlug: 'p', includes: ['skills'], secretsPolicy: 'excluded' });
    const zip = await JSZip.loadAsync(out.zipBuffer);
    for (const name of ['skills/foo/.env', 'skills/foo/config.toml', 'skills/foo/run']) {
      expect(await zip.files[name].async('string')).not.toContain(SECRET);
    }
    expect(out.secretsRemovedCount).toBe(3);
    expect(Buffer.from(await zip.files['skills/foo/blob.bin'].async('nodebuffer'))).toEqual(Buffer.from([0, 1, 2, 3, 0xff]));
  });

  // #4 ----------------------------------------------------------------------
  it('#4 importing hooks / MCP into commented JSONC settings keeps the rest of the file', async () => {
    await write(
      '.claude/settings.json',
      '{\n  // team permissions\n  "permissions": { "allow": ["Read"] },\n  "env": { "A": "1" },\n}\n',
    );
    await write('.mcp.json', '{\n  // keep me\n  "mcpServers": { "old": { "command": "old-bin" } },\n}\n');
    const manifest = manifestOf(
      [
        { domain: 'hook', identity: 'Stop:0:0', relativePath: 'hooks-fragment.json', sourceShareScope: 'shared' },
        { domain: 'mcp', identity: 'neu', relativePath: '.mcp.json', sourceShareScope: 'shared' },
      ],
      ['hooks', 'mcp'],
    );
    const buf = await zipOf(manifest, {
      'hooks-fragment.json': JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } }),
      '.mcp.json': JSON.stringify({ mcpServers: { neu: { command: 'new-bin' } } }),
    });
    await harnessBundleService.import({
      projectSlug: 'p',
      zipBuffer: buf,
      dryRun: false,
      itemActions: { 'hook:Stop:0:0': 'overwrite', 'mcp:neu': 'overwrite' },
    });
    const settings = await fs.readFile(path.join(tmpProject, '.claude/settings.json'), 'utf-8');
    expect(settings).toContain('// team permissions');
    expect(settings).toContain('"allow"');
    expect(settings).toContain('"A": "1"');
    expect(settings).toContain('echo hi');
    const mcp = await fs.readFile(path.join(tmpProject, '.mcp.json'), 'utf-8');
    expect(mcp).toContain('// keep me');
    expect(mcp).toContain('old-bin');
    expect(mcp).toContain('new-bin');
  });

  it('#4 refuses to rewrite a settings file that is not JSON/JSONC', async () => {
    await write('.mcp.json', '{ "mcpServers": { "old": ');
    const buf = await zipOf(
      manifestOf([{ domain: 'mcp', identity: 'neu', relativePath: '.mcp.json', sourceShareScope: 'shared' }], ['mcp']),
      { '.mcp.json': JSON.stringify({ mcpServers: { neu: { command: 'x' } } }) },
    );
    await expect(
      harnessBundleService.import({ projectSlug: 'p', zipBuffer: buf, dryRun: false, itemActions: { 'mcp:neu': 'overwrite' } }),
    ).rejects.toMatchObject({ code: 'HARNESS_PARSE_ERROR' });
    expect(await fs.readFile(path.join(tmpProject, '.mcp.json'), 'utf-8')).toBe('{ "mcpServers": { "old": ');
  });

  // #5 ----------------------------------------------------------------------
  it('#5 re-importing an exported hook previews as same / skip and does not double-register', async () => {
    await write(
      '.claude/settings.json',
      JSON.stringify({ hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'echo done' }] }] } }, null, 2),
    );
    const out = await harnessBundleService.export({ projectSlug: 'p', includes: ['hooks'], secretsPolicy: 'excluded' });
    const preview = await harnessBundleService.import({ projectSlug: 'p', zipBuffer: out.zipBuffer, dryRun: true });
    expect(preview.preview.items[0]).toMatchObject({ status: 'same', defaultAction: 'skip' });
    const actions = Object.fromEntries(preview.preview.items.map((i) => [`${i.domain}:${i.identity}`, i.defaultAction]));
    await harnessBundleService.import({ projectSlug: 'p', zipBuffer: out.zipBuffer, dryRun: false, itemActions: actions });
    const after = JSON.parse(await fs.readFile(path.join(tmpProject, '.claude/settings.json'), 'utf-8'));
    expect(after.hooks.Stop).toHaveLength(1);
  });

  // #9 ----------------------------------------------------------------------
  it('#9 a small archive that inflates past the ceiling is refused without inflating it all', async () => {
    const zip = new JSZip();
    zip.file('manifest.json', Buffer.alloc(260 * 1024 * 1024, 0x20));
    const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    expect(buf.length).toBeLessThan(5 * 1024 * 1024);
    await expect(
      harnessBundleService.import({ projectSlug: 'p', zipBuffer: buf, dryRun: true }),
    ).rejects.toBeInstanceOf(BundleTooLargeError);
  }, 60_000);

  // #11 ---------------------------------------------------------------------
  it('#11 a skill whose SKILL.md matches but whose script changed previews as overwrite', async () => {
    await write('.claude/skills/foo/SKILL.md', 'SAME');
    await write('.claude/skills/foo/scripts/run.py', 'print("old")');
    const buf = await zipOf(
      manifestOf([{ domain: 'skill', identity: 'foo', relativePath: 'skills/foo/SKILL.md', sourceShareScope: 'shared' }], ['skills']),
      { 'skills/foo/SKILL.md': 'SAME', 'skills/foo/scripts/run.py': 'print("new")' },
    );
    const res = await harnessBundleService.import({ projectSlug: 'p', zipBuffer: buf, dryRun: true });
    expect(res.preview.items[0]).toMatchObject({ status: 'overwrite', defaultAction: 'overwrite' });
  });

  // #12 ---------------------------------------------------------------------
  it('#12 apply refuses when a target changed after the preview', async () => {
    const buf = await zipOf(
      manifestOf([{ domain: 'command', identity: '/x', relativePath: 'commands/x.md', sourceShareScope: 'shared' }], ['commands']),
      { 'commands/x.md': 'BUNDLE' },
    );
    const preview = await harnessBundleService.import({ projectSlug: 'p', zipBuffer: buf, dryRun: true });
    expect(preview.preview.items[0].status).toBe('new');
    await write('.claude/commands/x.md', 'MADE BY SOMEONE ELSE');
    await expect(
      harnessBundleService.import({
        projectSlug: 'p',
        zipBuffer: buf,
        dryRun: false,
        itemActions: { 'command:/x': 'overwrite' },
        expectedTargets: preview.targetFingerprints,
      }),
    ).rejects.toBeInstanceOf(StaleBundleTargetError);
    expect(await fs.readFile(path.join(tmpProject, '.claude/commands/x.md'), 'utf-8')).toBe('MADE BY SOMEONE ELSE');
  });

  it('#12 two overlapping MCP imports both land in .mcp.json', async () => {
    const mk = (name: string) =>
      zipOf(
        manifestOf([{ domain: 'mcp', identity: name, relativePath: '.mcp.json', sourceShareScope: 'shared' }], ['mcp']),
        { '.mcp.json': JSON.stringify({ mcpServers: { [name]: { command: name } } }) },
      );
    const [a, b] = await Promise.all([mk('alpha'), mk('beta')]);
    const [pa, pb] = await Promise.all([
      harnessBundleService.import({ projectSlug: 'p', zipBuffer: a, dryRun: true }),
      harnessBundleService.import({ projectSlug: 'p', zipBuffer: b, dryRun: true }),
    ]);
    const results = await Promise.allSettled([
      harnessBundleService.import({ projectSlug: 'p', zipBuffer: a, dryRun: false, itemActions: { 'mcp:alpha': 'overwrite' }, expectedTargets: pa.targetFingerprints }),
      harnessBundleService.import({ projectSlug: 'p', zipBuffer: b, dryRun: false, itemActions: { 'mcp:beta': 'overwrite' }, expectedTargets: pb.targetFingerprints }),
    ]);
    const servers = JSON.parse(await fs.readFile(path.join(tmpProject, '.mcp.json'), 'utf-8')).mcpServers;
    // Either both landed, or the second was refused as stale — never a silent loss.
    for (const [i, name] of (['alpha', 'beta'] as const).entries()) {
      if (results[i].status === 'fulfilled') expect(servers).toHaveProperty(name);
      else expect((results[i] as PromiseRejectedResult).reason).toBeInstanceOf(StaleBundleTargetError);
    }
  });

  // #13 · #14 ---------------------------------------------------------------
  it('#13 two cards whose names normalize alike get distinct placeholder names', async () => {
    await write(
      '.mcp.json',
      JSON.stringify({
        mcpServers: {
          'github-enterprise': { command: 'gh', env: { API_KEY: 'sk-AAAAbbbbCCCCdddd1111eeee' } },
          github_enterprise: { command: 'gh', env: { API_KEY: 'sk-ZZZZyyyyXXXXwwww9999vvvv' } },
        },
      }),
    );
    const out = await harnessBundleService.export({ projectSlug: 'p', includes: ['mcp'], secretsPolicy: 'placeholder' });
    const zip = await JSZip.loadAsync(out.zipBuffer);
    const servers = JSON.parse(await zip.files['.mcp.json'].async('string')).mcpServers;
    const a = servers['github-enterprise'].env.API_KEY;
    const b = servers.github_enterprise.env.API_KEY;
    expect(a).toMatch(/^\$\{[A-Z0-9_]+\}$/);
    expect(b).toMatch(/^\$\{[A-Z0-9_]+\}$/);
    expect(a).not.toBe(b);
  });

  it('#14 placeholder keeps the non-secret prefix of an MCP value', async () => {
    await write(
      '.mcp.json',
      JSON.stringify({
        mcpServers: {
          gh: {
            command: 'gh',
            args: [`--api-key=${SECRET}`],
            headers: { Authorization: 'Bearer ghp_AbcdefghIJKLMNOP1234' },
          },
        },
      }),
    );
    const out = await harnessBundleService.export({ projectSlug: 'p', includes: ['mcp'], secretsPolicy: 'placeholder' });
    const zip = await JSZip.loadAsync(out.zipBuffer);
    const gh = JSON.parse(await zip.files['.mcp.json'].async('string')).mcpServers.gh;
    expect(gh.headers.Authorization).toBe('Bearer ${BEARER_TOKEN_GH}');
    expect(gh.args[0]).toMatch(/^--api-key=\$\{GH_0\}$/);
  });
});
