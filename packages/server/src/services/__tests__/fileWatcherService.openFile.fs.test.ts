/**
 * The open-file watcher against a real filesystem — the chain semantics the unit
 * test can only assert as a matcher: a containing directory deleted and re-created
 * while the file stays open is picked up again, and a symlinked directory on the
 * way is not followed out of the project.
 *
 * The re-created-directory case is an inotify (Linux/macOS) gap: watching only the
 * file's own directory loses it there once that directory or an ancestor is
 * removed — measured in a node:22 Linux container — while chokidar on Windows
 * re-discovers it either way. The ancestors on the chain are what bring it back.
 */

import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const emitted: Array<{ room: string; type: string }> = [];

vi.mock('../../handlers/websocket.js', () => ({
  getIO: () => ({
    to: (room: string) => ({
      emit: (_event: string, payload: { type: string }) => {
        emitted.push({ room, type: payload.type });
      },
      // The saving browser is spared; this suite only listens as another viewer would.
      except: () => ({ emit: () => {} }),
    }),
  }),
}));

const { fileWatcherService } = await import('../fileWatcherService.js');

const SLUG = 'fs-proj';
const settle = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const types = () => emitted.map((e) => e.type);

describe('open-file watcher on a real filesystem', () => {
  let base: string;
  let root: string;

  beforeEach(async () => {
    emitted.length = 0;
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'hm-openfile-'));
    root = path.join(base, 'proj');
    await fs.mkdir(path.join(root, 'src', 'generated'), { recursive: true });
  });

  afterEach(async () => {
    await fileWatcherService.shutdown();
    await fs.rm(base, { recursive: true, force: true });
  });

  it('keeps watching after the containing directory is deleted and re-created', async () => {
    const abs = path.join(root, 'src', 'generated', 'a.ts');
    await fs.writeFile(abs, 'v0');
    fileWatcherService.ensureFileWatcher(SLUG, 'src/generated/a.ts', abs, root);
    await settle(500);

    await fs.rm(path.join(root, 'src', 'generated'), { recursive: true, force: true });
    await vi.waitFor(() => expect(types()).toContain('deleted'), { timeout: 5000 });
    await settle(300);

    await fs.mkdir(path.join(root, 'src', 'generated'));
    await fs.writeFile(abs, 'v1');
    await settle(800);
    emitted.length = 0;

    await fs.writeFile(abs, 'v2');
    await vi.waitFor(() => expect(types()).toContain('modified'), { timeout: 5000 });
  });

  // RU-12.1.1 v2 #10: a save now replaces the file through a temp file and a
  // rename — the watcher must still see one change, and Hammoc's own.
  it("treats Hammoc's replace-by-rename save as its own write, and a later outside write as a change", async () => {
    const { fileSystemService } = await import('../fileSystemService.js');
    const abs = path.join(root, 'src', 'a.ts');
    await fs.writeFile(abs, 'v0');
    fileWatcherService.ensureFileWatcher(SLUG, 'src/a.ts', abs, root);
    await settle(500);

    await fileSystemService.writeFile(root, 'src/a.ts', 'v1', {}, 'socket-pc');
    await settle(1200);
    expect(emitted).toEqual([]);
    expect(await fs.readdir(path.join(root, 'src'))).toEqual(['a.ts', 'generated']);

    await settle(500);
    await fs.writeFile(abs, 'v2');
    await vi.waitFor(() => expect(types()).toEqual(['modified']), { timeout: 5000 });
  });

  it('does not follow a symlinked directory out of the project', async () => {
    const outside = path.join(base, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'o.txt'), 'o0');
    await fs.symlink(outside, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    fileWatcherService.ensureFileWatcher(SLUG, 'link/o.txt', path.join(root, 'link', 'o.txt'), root);
    await settle(500);

    await fs.writeFile(path.join(outside, 'o.txt'), 'o1');
    await settle(1200);
    expect(emitted).toEqual([]);
  });
});
