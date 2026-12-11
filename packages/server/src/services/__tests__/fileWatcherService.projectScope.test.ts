/**
 * SR-C v2 #2·#9: the project-scope harness watcher watches what the harness reads —
 * `.claude/` harness entries and the sibling files beside it — and nothing else:
 *  - #2: the engine's worktree checkouts under `.claude/worktrees/` are not walked or reported;
 *  - #9: a sibling file whose folder (`.bmad-core/`, `.hammoc/`) appears after the watcher
 *    started is reported, whichever of the two folders comes first.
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

describe('fileWatcherService — project harness watch scope (SR-C v2 #2·#9)', () => {
  let tmpProject: string;

  beforeEach(async () => {
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-scope-'));
    await fs.mkdir(path.join(tmpProject, '.claude'), { recursive: true });
    vi.mocked(projectService.resolveOriginalPath).mockResolvedValue(tmpProject);
    emitted.length = 0;
  });

  afterEach(async () => {
    fileWatcherService.releaseHarnessWatcher({ scope: 'project', projectSlug: 'slug' });
    await settle(150);
    await fs.rm(tmpProject, { recursive: true, force: true });
  });

  it("does not report the engine's worktree checkouts under .claude/worktrees", async () => {
    await fs.mkdir(path.join(tmpProject, '.claude', 'worktrees', 'wt', 'src'), { recursive: true });
    await fs.mkdir(path.join(tmpProject, '.claude', 'commands'), { recursive: true });
    await fileWatcherService.ensureHarnessWatcher({ scope: 'project', projectSlug: 'slug' });
    await settle(300);
    emitted.length = 0;

    await fs.writeFile(path.join(tmpProject, '.claude', 'worktrees', 'wt', 'src', 'a.ts'), 'x');
    await fs.writeFile(path.join(tmpProject, '.claude', 'worktrees', 'wt', 'settings.json'), '{}');
    await fs.writeFile(path.join(tmpProject, '.claude', 'commands', 'go.md'), '# go\n');

    await waitForEvent((e) => e.payload.path === 'commands/go.md');
    await settle(500);
    expect(emitted.map((e) => e.payload.path)).toEqual(['commands/go.md']);
  }, 15_000);

  it.each([
    ['.bmad-core', '.hammoc'],
    ['.hammoc', '.bmad-core'],
  ])('reports sibling files of both folders created later (%s first)', async (first, second) => {
    await fileWatcherService.ensureHarnessWatcher({ scope: 'project', projectSlug: 'slug' });
    await settle(300);

    const fileOf = (dir: string) => (dir === '.bmad-core' ? 'core-config.yaml' : 'settings.json');
    for (const dir of [first, second]) {
      await fs.mkdir(path.join(tmpProject, dir));
      await fs.writeFile(path.join(tmpProject, dir, fileOf(dir)), 'a: 1\n');
      await settle(400);
    }

    await waitForEvent((e) => e.payload.path === `../${first}/${fileOf(first)}`);
    await waitForEvent((e) => e.payload.path === `../${second}/${fileOf(second)}`);
  }, 15_000);
});
