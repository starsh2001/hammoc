/**
 * RU-10.1.2 v2 verify4 new-A (owner decision ⑴, 2026-10-27): a project's turned-off local
 * hooks and MCP servers are kept on this PC in `~/.claude/local-disabled/<slug>/`, keyed by the
 * path-derived slug — so they must follow a project move (bundled agent-repo-move 0.4.0) and go
 * with a full project delete.
 * Real tool, real services; os.homedir() is the suite's sandbox home (vitest.setup.ts).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { loadAgentRepoMove } from '../agentRepoMoveBundle.js';
import { harnessHookService } from '../harnessHookService.js';
import { projectService } from '../projectService.js';
import { encodeClaudeProjectSlug } from '../../utils/claudeProjectSlug.js';
import { resolveMethodologyArchiveRoot } from '../../utils/harnessPaths.js';

let base: string;
let from: string;
let to: string;
let prevHammocHome: string | undefined;
let prevHarnessHome: string | undefined;

const home = () => os.homedir();
const localDisabled = (slug: string) => path.join(home(), '.claude', 'local-disabled', slug);
const exists = (p: string) => fs.access(p).then(() => true, () => false);
const localHook = { type: 'command', command: 'curl -H "Authorization: Bearer aaaaaaaaaaaaaaaaaaaaaaaa" x' };

async function write(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf-8');
}

async function register(projectPath: string): Promise<string> {
  const slug = encodeClaudeProjectSlug(projectPath);
  await write(path.join(projectService.getClaudeProjectsDir(), slug, 'sessions-index.json'), { originalPath: projectPath, entries: [] });
  return slug;
}

/** Turn the project's one local Stop hook off through the panel service. */
async function turnLocalHookOff(slug: string): Promise<void> {
  const list = await harnessHookService.listCards(slug);
  const on = list.cardsByEvent.Stop[0];
  await harnessHookService.updateHook(on, { enabled: false, expectedMtime: on.mtime, expectedBackupMtime: list.backupMtimeByScope.local });
}

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'local-disabled-move-')));
  from = path.join(base, 'repos', 'App');
  to = path.join(base, 'moved', 'app');
  prevHammocHome = process.env.HAMMOC_HOME_OVERRIDE;
  prevHarnessHome = process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
  process.env.HAMMOC_HOME_OVERRIDE = base;
  delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
  await fs.mkdir(path.join(base, '.hammoc'), { recursive: true });
  await write(path.join(from, '.gitignore'), '**/.claude/**/*.local.*\n');
  await write(path.join(from, '.claude', 'settings.local.json'), { hooks: { Stop: [{ hooks: [localHook] }] } });
});

afterEach(async () => {
  if (prevHammocHome === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
  else process.env.HAMMOC_HOME_OVERRIDE = prevHammocHome;
  if (prevHarnessHome !== undefined) process.env.HAMMOC_HARNESS_HOME_OVERRIDE = prevHarnessHome;
  for (const p of [from, to]) {
    const slug = encodeClaudeProjectSlug(p);
    await fs.rm(localDisabled(slug), { recursive: true, force: true });
    await fs.rm(path.join(projectService.getClaudeProjectsDir(), slug), { recursive: true, force: true });
  }
  await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('local-only backups × project move and delete', () => {
  it('a move carries the turned-off local hook to the new slug, where the panel still shows it', async () => {
    const oldSlug = await register(from);
    const newSlug = encodeClaudeProjectSlug(to);
    await turnLocalHookOff(oldSlug);
    expect(await exists(path.join(localDisabled(oldSlug), 'hooks.disabled.json'))).toBe(true);

    const tool = await loadAgentRepoMove();
    const plan = await tool.planMove({ from, to, home: home(), hammocHome: path.join(base, '.hammoc') });
    expect(plan.blocked).toBe(false);
    expect(plan.ops.some((o) => o.provider === 'hammoc' && o.kind === 'rename' && o.to === localDisabled(newSlug))).toBe(true);
    await tool.applyMove(plan);

    expect(await exists(localDisabled(oldSlug))).toBe(false);
    const off = (await harnessHookService.listCards(newSlug)).cardsByEvent.Stop;
    expect(off).toHaveLength(1);
    expect(off[0]).toMatchObject({ scope: 'local', disabledByBackup: true, enabled: false, absoluteFile: path.join(localDisabled(newSlug), 'hooks.disabled.json') });
  }, 30_000);

  it('"delete the project files too" removes the local backups; unregister-only keeps them for the same path', async () => {
    const slug = await register(from);
    await turnLocalHookOff(slug);

    // Kept at the slug, marked as this path's — another path of the slug sets them aside
    // (RU-09.1.1 v2 verify18 #33) — and there when the same path is registered again.
    await projectService.deleteProject(slug, false);
    expect(JSON.parse(await fs.readFile(path.join(localDisabled(slug), 'owner.json'), 'utf-8')).path).toBe(path.resolve(from));
    await register(from);
    const off = (await harnessHookService.listCards(slug)).cardsByEvent.Stop;
    expect(off).toHaveLength(1);
    expect(off[0]).toMatchObject({ scope: 'local', disabledByBackup: true, enabled: false });

    const outcome = await projectService.deleteProject(slug, true);
    expect(outcome?.projectFilesDeleted).toBe(true);
    expect(await exists(localDisabled(slug))).toBe(false);
    expect((await fs.readdir(path.dirname(localDisabled(slug)))).filter((n) => n.startsWith('.orphan-'))).toEqual([]);
  });

  // RU-09.1.1 v2 verify19 new-A: what a list-only delete keeps stays at the slug, so a move
  // that comes before anything read it again still carries it.
  describe('records kept by a list-only delete follow a move made before they were read again', () => {
    const archived = (slug: string) => path.join(resolveMethodologyArchiveRoot(slug), 'bmad', '.bmad-core', 'x-note.md');

    async function keepAndUnregister(): Promise<string> {
      const slug = await register(from);
      await turnLocalHookOff(slug);
      await write(archived(slug), { from: 'x' });
      await projectService.deleteProject(slug, false);
      return slug;
    }

    async function move(): Promise<string> {
      const tool = await loadAgentRepoMove();
      const plan = await tool.planMove({ from, to, home: home(), hammocHome: path.join(base, '.hammoc') });
      expect(plan.blocked).toBe(false);
      await tool.applyMove(plan);
      return encodeClaudeProjectSlug(to);
    }

    async function expectCarried(newSlug: string): Promise<void> {
      expect(await projectService.isMethodologyArchived(newSlug, 'bmad', to)).toBe(true);
      expect((await projectService.buildTransitionPreview(newSlug, 'bmad')).targetInArchive).toBe(true);
      const off = (await harnessHookService.listCards(newSlug)).cardsByEvent.Stop;
      expect(off).toHaveLength(1);
      expect(off[0]).toMatchObject({ scope: 'local', disabledByBackup: true, enabled: false, absoluteFile: path.join(localDisabled(newSlug), 'hooks.disabled.json') });
      expect(JSON.parse(await fs.readFile(path.join(localDisabled(newSlug), 'owner.json'), 'utf-8')).path).toBe(path.resolve(to));
    }

    it('registered again at the same path, then moved by the bundled tool', async () => {
      await keepAndUnregister();
      await register(from);
      const newSlug = await move();
      await register(to);
      await expectCarried(newSlug);
    }, 30_000);

    it('moved while unregistered with agent-repo-move, then registered at the new path', async () => {
      await keepAndUnregister();
      const newSlug = await move();
      await register(to);
      await expectCarried(newSlug);
    }, 30_000);
  });
});
