/**
 * Story 28.0.5 (AC3): harness-scope file watcher tests.
 *
 * Verifies:
 *  - 'add' event surfaces as 'created'
 *  - 'change' event surfaces as 'modified'
 *  - 'unlink' event surfaces as 'deleted'
 *  - self-write suppression via noteLocalWrite()
 *  - SR-C v2 #1: only what the harness reads is watched — not the engine's transcripts
 *  - SR-C v2 #3: a write no browser made reaches every viewer; a browser's spares only it
 *  - SR-C v2 #8: `~/.claude.json` (user/local MCP servers) is reported as `../.claude.json`
 *
 * Timing note: chokidar's awaitWriteFinish.stabilityThreshold (200ms) + event
 * loop slack means the wait must be ~500ms; 1s is the test timeout.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import type { HarnessExternalChangeEvent } from '@hammoc/shared';

// Fake Socket.IO surface captured by the watcher when it calls getIO().to(...).emit(...).
const emitted: Array<{ room: string; event: string; payload: HarnessExternalChangeEvent; except?: string }> = [];

vi.mock('../../handlers/websocket.js', () => ({
  getIO: () => ({
    to: (room: string) => ({
      emit: (event: string, payload: HarnessExternalChangeEvent) => {
        emitted.push({ room, event, payload });
      },
      except: (except: string) => ({
        emit: (event: string, payload: HarnessExternalChangeEvent) => {
          emitted.push({ room, event, payload, except });
        },
      }),
    }),
  }),
}));

// Import after vi.mock so the service picks up the fake getIO.
const { fileWatcherService } = await import('../fileWatcherService.js');
const { requestOriginMiddleware } = await import('../../utils/requestOrigin.js');

async function waitForEvent(
  predicate: (e: typeof emitted[number]) => boolean,
  timeoutMs = 1500,
): Promise<typeof emitted[number]> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const match = emitted.find(predicate);
    if (match) return match;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for event (emitted=${JSON.stringify(emitted)})`);
}

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('fileWatcherService harness watcher (AC3)', () => {
  /** The user's home: `.claude/` and `.claude.json` side by side, as the engine lays them out. */
  let tmpBase: string;
  let tmpHome: string;
  let engineConfig: string;

  beforeEach(async () => {
    tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-watch-'));
    tmpHome = path.join(tmpBase, '.claude');
    await fs.mkdir(tmpHome);
    engineConfig = path.join(tmpBase, '.claude.json');
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE = engineConfig;
    emitted.length = 0;
  });

  afterEach(async () => {
    fileWatcherService.releaseHarnessWatcher({ scope: 'user' });
    // Small delay so chokidar releases file handles on Windows before rmdir.
    await settle(100);
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_ENGINE_CONFIG_OVERRIDE;
    await fs.rm(tmpBase, { recursive: true, force: true });
  });

  it('emits created when a new file appears', async () => {
    await fileWatcherService.ensureHarnessWatcher({ scope: 'user' });
    // Give chokidar a moment to finish its initial scan before we write.
    await settle(300);

    await fs.writeFile(path.join(tmpHome, 'settings.json'), '{}');
    const ev = await waitForEvent((e) => e.payload.type === 'created');
    expect(ev.room).toBe('harness:user');
    expect(ev.payload.scope).toBe('user');
    expect(ev.payload.path).toBe('settings.json');
    expect(ev.payload.mtime).toMatch(/Z$/);
  }, 10_000);

  it('emits modified when an existing file is written', async () => {
    const p = path.join(tmpHome, 'CLAUDE.md');
    await fs.writeFile(p, 'first');
    await fileWatcherService.ensureHarnessWatcher({ scope: 'user' });
    await settle(300);
    emitted.length = 0;

    await fs.writeFile(p, 'second');
    const ev = await waitForEvent((e) => e.payload.type === 'modified');
    expect(ev.payload.path).toBe('CLAUDE.md');
  }, 10_000);

  it('emits deleted when an existing file is removed', async () => {
    await fs.mkdir(path.join(tmpHome, 'commands'));
    const p = path.join(tmpHome, 'commands', 'del.md');
    await fs.writeFile(p, 'bye');
    await fileWatcherService.ensureHarnessWatcher({ scope: 'user' });
    await settle(300);
    emitted.length = 0;

    await fs.unlink(p);
    const ev = await waitForEvent((e) => e.payload.type === 'deleted');
    expect(ev.payload.path).toBe('commands/del.md');
  }, 10_000);

  it("keeps a browser's own write from that browser only", async () => {
    await fileWatcherService.ensureHarnessWatcher({ scope: 'user' });
    await settle(300);
    emitted.length = 0;

    const p = path.join(tmpHome, 'settings.json');
    fileWatcherService.noteLocalWrite(p, 'socket-pc');
    await fs.writeFile(p, 'local');

    const ev = await waitForEvent((e) => e.payload.path === 'settings.json');
    expect(ev.except).toBe('socket-pc');
  }, 10_000);

  // SR-C v2 #3: an MCP tool of another conversation (or a server job) wrote it — every
  // open panel must hear, not none of them.
  it('tells every viewer about a write no browser made', async () => {
    await fileWatcherService.ensureHarnessWatcher({ scope: 'user' });
    await settle(300);
    emitted.length = 0;

    const p = path.join(tmpHome, 'CLAUDE.md');
    fileWatcherService.noteLocalWrite(p);
    await fs.writeFile(p, '# from another conversation\n');

    const ev = await waitForEvent((e) => e.payload.path === 'CLAUDE.md');
    expect(ev.except).toBeUndefined();
  }, 10_000);

  it("takes the saving browser from the running REST request's X-Hammoc-Socket-Id", async () => {
    await fileWatcherService.ensureHarnessWatcher({ scope: 'user' });
    await settle(300);
    emitted.length = 0;

    const p = path.join(tmpHome, 'settings.json');
    const req = { header: (name: string) => (name === 'x-hammoc-socket-id' ? 'socket-phone' : undefined) };
    await new Promise<void>((resolve) => {
      requestOriginMiddleware(req as never, {} as never, () => {
        // A service deep in the request: no socket id passed along.
        void Promise.resolve().then(() => {
          fileWatcherService.noteLocalWrite(p);
          resolve();
        });
      });
    });
    await fs.writeFile(p, '{"x":1}');

    const ev = await waitForEvent((e) => e.payload.path === 'settings.json');
    expect(ev.except).toBe('socket-phone');
  }, 10_000);

  // SR-C v2 #1: the engine's transcripts, file history and the like are no harness file.
  it("does not walk or report the engine's own data beside the harness files", async () => {
    await fs.mkdir(path.join(tmpHome, 'projects', 'D--repo-x'), { recursive: true });
    await fs.mkdir(path.join(tmpHome, 'file-history'), { recursive: true });
    await fileWatcherService.ensureHarnessWatcher({ scope: 'user' });
    await settle(300);
    emitted.length = 0;

    await fs.writeFile(path.join(tmpHome, 'projects', 'D--repo-x', 'session.jsonl'), '{}\n');
    await fs.writeFile(path.join(tmpHome, 'file-history', 'snap'), 'x');
    await fs.writeFile(path.join(tmpHome, 'history.jsonl'), '{}\n');
    await fs.mkdir(path.join(tmpHome, 'skills', 'demo'), { recursive: true });
    await fs.writeFile(path.join(tmpHome, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\n---\n');

    await waitForEvent((e) => e.payload.path === 'skills/demo/SKILL.md');
    await settle(500);
    expect(emitted.map((e) => e.payload.path)).toEqual(['skills/demo/SKILL.md']);
  }, 10_000);

  // SR-C v2 #8: the user- and local-scope MCP servers live in `~/.claude.json`.
  it('reports the engine config file beside ~/.claude as ../.claude.json', async () => {
    await fs.writeFile(engineConfig, '{}');
    await fileWatcherService.ensureHarnessWatcher({ scope: 'user' });
    await settle(300);
    emitted.length = 0;

    await fs.writeFile(engineConfig, '{"mcpServers":{"a":{"command":"x"}}}');
    const ev = await waitForEvent((e) => e.payload.path === '../.claude.json');
    expect(ev.payload.type).toBe('modified');
    expect(ev.room).toBe('harness:user');
  }, 10_000);
});
