/**
 * RU-12.1.1 v2 #34: a folder appearing or vanishing where the harness reads a file
 * (`settings.local.json`, `~/.claude/settings.json`, …) changes what the harness reads
 * there — the list API answers "not a file" for the folder — so the harness watcher
 * reports it like a change of that file. A folder anywhere else (`commands/sub`) is not
 * reported: the files inside it already are.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import type { HarnessExternalChangeEvent } from '@hammoc/shared';

const emitted: Array<{ room: string; event: string; payload: HarnessExternalChangeEvent }> = [];

vi.mock('../../handlers/websocket.js', () => ({
  getIO: () => ({
    to: (room: string) => ({
      emit: (event: string, payload: HarnessExternalChangeEvent) => {
        emitted.push({ room, event, payload });
      },
    }),
  }),
}));

vi.mock('../projectService.js', () => ({
  projectService: {
    resolveOriginalPath: vi.fn(),
  },
}));

const { fileWatcherService } = await import('../fileWatcherService.js');
const { projectService } = await import('../projectService.js');

async function waitForEvent(predicate: (e: typeof emitted[number]) => boolean, timeoutMs = 3000): Promise<typeof emitted[number]> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const match = emitted.find(predicate);
    if (match) return match;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out (emitted=${JSON.stringify(emitted)})`);
}

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
const events = (p: string) => emitted.filter((e) => e.payload.path === p).map((e) => e.payload.type);

describe('fileWatcherService — folder in a harness file slot, project scope (RU-12.1.1 v2 #34)', () => {
  const ref = { scope: 'project' as const, projectSlug: 'slug' };
  let tmpProject: string;
  let claudeDir: string;

  beforeEach(async () => {
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-slot-'));
    claudeDir = path.join(tmpProject, '.claude');
    await fs.mkdir(path.join(claudeDir, 'commands'), { recursive: true });
    vi.mocked(projectService.resolveOriginalPath).mockResolvedValue(tmpProject);
    emitted.length = 0;
  });

  afterEach(async () => {
    fileWatcherService.releaseHarnessWatcher(ref);
    await settle(150);
    await fs.rm(tmpProject, { recursive: true, force: true });
  });

  async function startWatching(): Promise<void> {
    await fileWatcherService.ensureHarnessWatcher(ref);
    await settle(300);
    emitted.length = 0;
  }

  it('reports a folder created where settings.local.json was absent, and its removal', async () => {
    await startWatching();
    const slot = path.join(claudeDir, 'settings.local.json');

    await fs.mkdir(slot);
    const created = await waitForEvent((e) => e.payload.path === 'settings.local.json');
    expect(created.payload.type).toBe('modified');
    expect(created.payload.mtime).toBeUndefined();
    await settle(400);
    expect(events('settings.local.json')).toEqual(['modified']);

    emitted.length = 0;
    await fs.rm(slot, { recursive: true });
    await waitForEvent((e) => e.payload.path === 'settings.local.json');
    await settle(400);
    expect(events('settings.local.json')).toEqual(['deleted']);
  }, 15_000);

  it('reports the folder that replaces a deleted settings file after a gap', async () => {
    const slot = path.join(claudeDir, 'settings.local.json');
    await fs.writeFile(slot, '{}');
    await startWatching();

    await fs.rm(slot);
    await waitForEvent((e) => e.payload.path === 'settings.local.json' && e.payload.type === 'deleted');
    await settle(800);
    await fs.mkdir(slot);
    await waitForEvent((e) => e.payload.path === 'settings.local.json' && e.payload.type === 'modified');
    await settle(400);
    expect(events('settings.local.json')).toEqual(['deleted', 'modified']);
  }, 15_000);

  it('reports a folder in a project sibling file slot (.hammoc/settings.json)', async () => {
    await fs.mkdir(path.join(tmpProject, '.hammoc'));
    await startWatching();

    await fs.mkdir(path.join(tmpProject, '.hammoc', 'settings.json'));
    const created = await waitForEvent((e) => e.payload.path === '../.hammoc/settings.json');
    expect(created.payload.type).toBe('modified');
  }, 15_000);

  it('does not report a folder in a folder slot (commands/sub)', async () => {
    await startWatching();

    await fs.mkdir(path.join(claudeDir, 'commands', 'sub'));
    await settle(300);
    // A file written afterwards is reported — proof the watcher was live meanwhile.
    await fs.writeFile(path.join(claudeDir, 'commands', 'go.md'), '# go\n');
    await waitForEvent((e) => e.payload.path === 'commands/go.md');
    await settle(400);
    expect(emitted.map((e) => e.payload.path)).toEqual(['commands/go.md']);
  }, 15_000);
});

describe('fileWatcherService — folder in a harness file slot, user scope (RU-12.1.1 v2 #34)', () => {
  // The engine's layout: `~/.claude/` and `~/.claude.json` side by side in the home folder.
  let tmpBase: string;
  let tmpHome: string;
  let engineConfig: string;

  beforeEach(async () => {
    tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-slot-user-'));
    tmpHome = path.join(tmpBase, '.claude');
    await fs.mkdir(tmpHome);
    engineConfig = path.join(tmpBase, '.claude.json');
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE = engineConfig;
    emitted.length = 0;
  });

  afterEach(async () => {
    fileWatcherService.releaseHarnessWatcher({ scope: 'user' });
    await settle(150);
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE;
    await fs.rm(tmpBase, { recursive: true, force: true });
  });

  async function startWatching(): Promise<void> {
    await fileWatcherService.ensureHarnessWatcher({ scope: 'user' });
    await settle(300);
    emitted.length = 0;
  }

  it('reports a folder created where ~/.claude/settings.json was absent', async () => {
    await startWatching();

    await fs.mkdir(path.join(tmpHome, 'settings.json'));
    const created = await waitForEvent((e) => e.payload.path === 'settings.json');
    expect(created.payload).toMatchObject({ scope: 'user', type: 'modified' });
  }, 15_000);

  // verify28: `~/.claude.json` was watched as a file of its own, and chokidar does not
  // follow such a path turning into a folder and back.
  it('reports a folder replacing ~/.claude.json, its removal, and the file written again', async () => {
    await fs.writeFile(engineConfig, '{}');
    await startWatching();

    await fs.rm(engineConfig);
    await waitForEvent((e) => e.payload.path === '../.claude.json' && e.payload.type === 'deleted');
    await settle(800);

    emitted.length = 0;
    await fs.mkdir(engineConfig);
    const created = await waitForEvent((e) => e.payload.path === '../.claude.json');
    expect(created.payload).toMatchObject({ scope: 'user', type: 'modified' });
    expect(created.payload.mtime).toBeUndefined();
    await settle(400);
    expect(events('../.claude.json')).toEqual(['modified']);

    emitted.length = 0;
    await fs.rm(engineConfig, { recursive: true });
    await waitForEvent((e) => e.payload.path === '../.claude.json');
    await settle(400);
    expect(events('../.claude.json')).toEqual(['deleted']);

    await settle(400);
    emitted.length = 0;
    await fs.writeFile(engineConfig, '{"mcpServers":{}}');
    await waitForEvent((e) => e.payload.path === '../.claude.json');
    await settle(400);
    expect(events('../.claude.json')).toHaveLength(1);
  }, 20_000);

  it('does not report the other entries of the home folder', async () => {
    await startWatching();

    await fs.writeFile(path.join(tmpBase, '.bash_history'), 'ls');
    await fs.mkdir(path.join(tmpBase, 'Documents'));
    await fs.mkdir(path.join(tmpBase, 'settings.json'));
    await settle(300);
    // A harness file written afterwards is reported — proof the watcher was live meanwhile.
    await fs.writeFile(path.join(tmpHome, 'settings.json'), '{}');
    await waitForEvent((e) => e.payload.path === 'settings.json');
    await settle(400);
    expect(emitted.map((e) => e.payload.path)).toEqual(['settings.json']);
  }, 15_000);
});
