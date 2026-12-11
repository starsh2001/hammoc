/**
 * Story 62.2 (AC 6 "while open"): the project-scope harness watcher surfaces hand edits of
 * the protected files under `.hammoc/` — the project settings and the per-conversation
 * permission memory — as discriminated paths, so an open screen re-reads and asks. Same
 * pattern as the context-builder manifest (`'../.hammoc/context-builder.json'`, Story 31.2).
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

describe('fileWatcherService — protected .hammoc files (Story 62.2)', () => {
  let tmpProject: string;

  beforeEach(async () => {
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'guard-watch-'));
    await fs.mkdir(path.join(tmpProject, '.claude'), { recursive: true });
    await fs.mkdir(path.join(tmpProject, '.hammoc'), { recursive: true });
    vi.mocked(projectService.resolveOriginalPath).mockResolvedValue(tmpProject);
    emitted.length = 0;
  });

  afterEach(async () => {
    fileWatcherService.releaseHarnessWatcher({ scope: 'project', projectSlug: 'slug' });
    await new Promise((r) => setTimeout(r, 150));
    await fs.rm(tmpProject, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it.each([
    ['settings.json', '../.hammoc/settings.json'],
    ['session-permissions.json', '../.hammoc/session-permissions.json'],
  ])('emits path=%s as %s on the project room', async (file, rel) => {
    await fileWatcherService.ensureHarnessWatcher({ scope: 'project', projectSlug: 'slug' });
    await new Promise((r) => setTimeout(r, 300));

    await fs.writeFile(path.join(tmpProject, '.hammoc', file), '{"permissionModeOverride":"bypassPermissions"}');
    const ev = await waitForEvent((e) => e.payload.path === rel);
    expect(ev.event).toBe('harness:external-change');
    expect(ev.room).toBe('harness:project:slug');
  }, 15_000);

  it('other .hammoc files stay unwatched', async () => {
    await fileWatcherService.ensureHarnessWatcher({ scope: 'project', projectSlug: 'slug' });
    await new Promise((r) => setTimeout(r, 300));
    emitted.length = 0;
    await fs.writeFile(path.join(tmpProject, '.hammoc', 'session-names.json'), '{}');
    await new Promise((r) => setTimeout(r, 700));
    expect(emitted.filter((e) => e.payload.path.includes('session-names'))).toEqual([]);
  }, 15_000);
});
