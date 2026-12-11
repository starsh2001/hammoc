/**
 * RU-05.1 v2 #7: the `hammoc` marketplace Hammoc registers must pass the Claude Code CLI's
 * own schema, not just the session loader. The session loader tolerated `source: "local"`
 * and a plugin entry without `source`; the CLI's management commands (`plugin marketplace
 * list|add|update|remove`, `plugin install`) validate the whole known_marketplaces.json and
 * refused EVERY marketplace as "corrupted", and `plugin list` showed hammoc as "failed to load".
 *
 * Runs the bundled engine binary (the same claude.exe the CLI ships) against an isolated
 * CLAUDE_CONFIG_DIR — a unit-level mirror of the schema would miss a CLI update that changes
 * the accepted values. No network, no credentials: these commands only read local files.
 * Skipped where the platform binary is not installed.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { spawnSync } from 'child_process';
import { bundledSkillsSyncService } from '../bundledSkillsSyncService.js';
import { hammocMcpService } from '../hammocMcpService.js';
import { resolveBundledBinaryPath } from '../../utils/bundledBinaryModelSupport.js';

const claudeBin = resolveBundledBinaryPath();

describe.skipIf(!claudeBin)('bundledSkillsSyncService — CLI contract (RU-05.1 v2 #7)', () => {
  let tmpRoot: string;
  let configDir: string;

  /** Run the bundled CLI with every home it could read redirected into tmpRoot. */
  function cli(...args: string[]): { status: number | null; out: string } {
    const res = spawnSync(claudeBin as string, args, {
      env: {
        PATH: process.env.PATH ?? '',
        SystemRoot: process.env.SystemRoot ?? '',
        HOME: tmpRoot,
        USERPROFILE: tmpRoot,
        CLAUDE_CONFIG_DIR: configDir,
        DISABLE_AUTOUPDATER: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        ANTHROPIC_API_KEY: '',
      },
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    });
    return { status: res.status, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
  }

  /** The `hammoc` row of `claude plugin list` (the lines from its name to the next plugin). */
  function hammocRow(out: string): string {
    const start = out.indexOf('hammoc@hammoc');
    expect(start).toBeGreaterThanOrEqual(0);
    return out.slice(start, start + 400);
  }

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'bundled-skills-cli-'));
    configDir = path.join(tmpRoot, '.claude');
    const source = path.join(tmpRoot, 'src');
    await fs.mkdir(path.join(source, 'hello'), { recursive: true });
    await fs.writeFile(path.join(source, 'hello', 'SKILL.md'), '---\nname: hello\ndescription: fixture\n---\nBody.\n', 'utf8');
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = configDir;
    process.env.HAMMOC_HOME_OVERRIDE = tmpRoot;
    process.env.HAMMOC_BUNDLED_SKILLS_DIR = source;
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_HOME_OVERRIDE;
    delete process.env.HAMMOC_BUNDLED_SKILLS_DIR;
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('a fresh registration is accepted by the CLI and hammoc loads', async () => {
    await bundledSkillsSyncService.syncBundledSkills();
    await bundledSkillsSyncService.registerHammocPlugin();
    await hammocMcpService.ensurePluginManifest();

    const market = cli('plugin', 'marketplace', 'list');
    expect(market.out).not.toMatch(/corrupted/i);
    expect(market.status).toBe(0);

    const plugins = cli('plugin', 'list');
    expect(plugins.status).toBe(0);
    const row = hammocRow(plugins.out);
    expect(row).not.toMatch(/failed to load/i);
    expect(row).toMatch(/enabled/i);
  }, 120_000);

  it('a 1.x registration (`local` source, plugin entry without source) is migrated on the next boot', async () => {
    const plugins = path.join(configDir, 'plugins');
    const oldMarket = path.join(plugins, 'marketplaces', 'hammoc');
    await fs.mkdir(path.join(oldMarket, '.claude-plugin'), { recursive: true });
    await fs.writeFile(path.join(oldMarket, '.claude-plugin', 'marketplace.json'), JSON.stringify({
      name: 'hammoc',
      owner: { name: 'Hammoc' },
      plugins: [{ name: 'hammoc', description: 'Hammoc bundled skills + in-process MCP server bundle.', version: '1.9.0' }],
    }, null, 2), 'utf8');
    await fs.writeFile(path.join(plugins, 'known_marketplaces.json'), JSON.stringify({
      hammoc: { source: { source: 'local', path: oldMarket }, installLocation: oldMarket, lastUpdated: '2026-09-10T00:00:00.000Z' },
    }, null, 2), 'utf8');
    // The 1.x shape really is refused by this CLI (guards the fixture, not the fix).
    expect(cli('plugin', 'marketplace', 'list').out).toMatch(/corrupted/i);

    await bundledSkillsSyncService.syncBundledSkills();
    await bundledSkillsSyncService.registerHammocPlugin();
    await hammocMcpService.ensurePluginManifest();

    const market = cli('plugin', 'marketplace', 'list');
    expect(market.out).not.toMatch(/corrupted/i);
    expect(market.status).toBe(0);
    const row = hammocRow(cli('plugin', 'list').out);
    expect(row).not.toMatch(/failed to load/i);
    expect(row).toMatch(/enabled/i);
  }, 120_000);
});
