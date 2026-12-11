/**
 * RU-09.1.2 v2 verify34 new-A — the user-scope harness watcher sees the local-only backups at
 * `<home>/.claude/local-disabled` when CLAUDE_CONFIG_DIR moves the user harness root elsewhere,
 * reports them under the name the client matches (`local-disabled/<slug>/<file>`), and still
 * reports each config-folder change once.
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
      except: () => ({
        emit: (event: string, payload: HarnessExternalChangeEvent) => {
          emitted.push({ room: 'except', event, payload });
        },
      }),
    }),
  }),
}));

const { fileWatcherService } = await import('../fileWatcherService.js');

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitForEvent(predicate: (e: typeof emitted[number]) => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (emitted.some(predicate)) return;
    await settle(50);
  }
  throw new Error(`timed out waiting for event (emitted=${JSON.stringify(emitted)})`);
}

const ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'HAMMOC_HARNESS_HOME_OVERRIDE', 'HAMMOC_ENGINE_CONFIG_OVERRIDE'] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

describe('user harness watcher — local-only backups apart from CLAUDE_CONFIG_DIR (verify34 new-A)', () => {
  let tmpBase: string;
  let homeDir: string;

  beforeEach(async () => {
    tmpBase = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'harness-watch-backup-')));
    homeDir = path.join(tmpBase, 'home');
    await fs.mkdir(path.join(homeDir, '.claude'), { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(homeDir);
    for (const k of ENV_KEYS) delete process.env[k];
    emitted.length = 0;
  });

  afterEach(async () => {
    fileWatcherService.releaseHarnessWatcher({ scope: 'user' });
    await settle(100);
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    vi.restoreAllMocks();
    await fs.rm(tmpBase, { recursive: true, force: true });
  });

  it('reports a backup written at <home>/.claude/local-disabled, not one under the config folder', async () => {
    const configDir = path.join(tmpBase, 'claude-alt');
    await fs.mkdir(configDir);
    process.env.CLAUDE_CONFIG_DIR = configDir;
    await fileWatcherService.ensureHarnessWatcher({ scope: 'user' });
    await settle(300);

    await fs.mkdir(path.join(configDir, 'local-disabled', 'other'), { recursive: true });
    await fs.writeFile(path.join(configDir, 'local-disabled', 'other', 'hooks.disabled.json'), '{}');
    await fs.mkdir(path.join(homeDir, '.claude', 'local-disabled', 'slug'), { recursive: true });
    await fs.writeFile(path.join(homeDir, '.claude', 'local-disabled', 'slug', 'hooks.disabled.json'), '{}');

    await waitForEvent((e) => e.payload.path === 'local-disabled/slug/hooks.disabled.json');
    await settle(400);
    expect(emitted.some((e) => e.payload.path === 'local-disabled/other/hooks.disabled.json')).toBe(false);
  });

  it('a config folder inside the home is watched once — each change reported once', async () => {
    const configDir = path.join(homeDir, '.claude-alt');
    await fs.mkdir(configDir);
    process.env.CLAUDE_CONFIG_DIR = configDir;
    await fileWatcherService.ensureHarnessWatcher({ scope: 'user' });
    await settle(300);

    await fs.writeFile(path.join(configDir, 'settings.json'), '{}');
    await fs.mkdir(path.join(homeDir, '.claude', 'local-disabled', 'slug'), { recursive: true });
    await fs.writeFile(path.join(homeDir, '.claude', 'local-disabled', 'slug', 'mcp.disabled.json'), '{}');

    await waitForEvent((e) => e.payload.path === 'settings.json');
    await waitForEvent((e) => e.payload.path === 'local-disabled/slug/mcp.disabled.json');
    await settle(400);
    expect(emitted.filter((e) => e.payload.path === 'settings.json')).toHaveLength(1);
    expect(emitted.filter((e) => e.payload.path === 'local-disabled/slug/mcp.disabled.json')).toHaveLength(1);
  });
});
