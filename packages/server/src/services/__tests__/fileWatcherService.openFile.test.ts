/**
 * Open-file watcher.
 *
 * The editor's external-change banner needs to hear about one file — the one it
 * has open. Watching the whole project for it meant every project-room join walked
 * the entire tree, holding libuv's filesystem pool for seconds while the project and
 * session lists requested on the same entry queued behind it. These pin the
 * replacement: one file, through the chain of directories from the project root down
 * to it, reported to that file's room. (Real-filesystem behavior of that chain —
 * re-created directories, links — is in fileWatcherService.openFile.fs.test.ts.)
 */

import path from 'path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

type Handler = (changedPath: string, stats?: { mtime?: Date }) => void;

interface FakeWatcher {
  target: string;
  options: { ignored?: (p: string) => boolean };
  handlers: Record<string, Handler>;
  closed: boolean;
  on: (event: string, handler: Handler) => FakeWatcher;
  close: () => Promise<void>;
}

const instances: FakeWatcher[] = [];
const emitted: Array<{ room: string; event: string; payload: unknown; except?: string }> = [];

vi.mock('chokidar', () => ({
  default: {
    watch: (target: string, options: FakeWatcher['options']) => {
      const inst: FakeWatcher = {
        target,
        options,
        handlers: {},
        closed: false,
        on: (event, handler) => {
          inst.handlers[event] = handler;
          return inst;
        },
        close: async () => {
          inst.closed = true;
        },
      };
      instances.push(inst);
      return inst;
    },
  },
}));

vi.mock('../../handlers/websocket.js', () => ({
  getIO: () => ({
    to: (room: string) => ({
      emit: (event: string, payload: unknown) => {
        emitted.push({ room, event, payload });
      },
      except: (except: string) => ({
        emit: (event: string, payload: unknown) => {
          emitted.push({ room, event, payload, except });
        },
      }),
    }),
  }),
}));

const { fileWatcherService, fileWatchRoom } = await import('../fileWatcherService.js');

const SLUG = 'D--repo-proj';
const ROOT = path.resolve('/repo/proj');
const REL = 'src/app.ts';
const ABS = path.resolve(ROOT, REL);
const DIR = path.dirname(ABS);
const ROOM = fileWatchRoom(SLUG, REL);

describe('fileWatcherService open-file watcher', () => {
  beforeEach(() => {
    instances.length = 0;
    emitted.length = 0;
  });

  afterEach(async () => {
    await fileWatcherService.shutdown();
  });

  it('watches only the chain from the project root down to the open file', () => {
    fileWatcherService.ensureFileWatcher(SLUG, REL, ABS, ROOT);

    expect(instances).toHaveLength(1);
    const { target, options } = instances[0];
    expect(path.resolve(target)).toBe(ROOT);
    const ignored = options.ignored!;
    expect(ignored(ROOT)).toBe(false);
    expect(ignored(DIR)).toBe(false);
    expect(ignored(ABS)).toBe(false);
    // chokidar hands the matcher forward-slash paths on every platform
    expect(ignored(ABS.split(path.sep).join('/'))).toBe(false);
    expect(ignored(path.join(DIR, 'sibling.ts'))).toBe(true);
    expect(ignored(path.join(DIR, 'nested'))).toBe(true);
    expect(ignored(path.join(ROOT, 'docs'))).toBe(true);
    // a sibling whose name merely starts like an ancestor's is not on the chain
    expect(ignored(path.join(ROOT, 'src2'))).toBe(true);
  });

  it.runIf(process.platform === 'win32')('matches the chain case-insensitively on Windows', () => {
    fileWatcherService.ensureFileWatcher(SLUG, REL, ABS, ROOT);
    expect(instances[0].options.ignored!(ABS.toUpperCase())).toBe(false);
    expect(instances[0].options.ignored!(DIR.toUpperCase())).toBe(false);
  });

  it('reports changes to the file room, with the path as the editor spelled it', () => {
    fileWatcherService.ensureFileWatcher(SLUG, REL, ABS, ROOT);
    const mtime = new Date('2026-10-07T00:00:00.000Z');

    instances[0].handlers.change(ABS, { mtime });
    instances[0].handlers.unlink(ABS);

    expect(emitted).toEqual([
      {
        room: ROOM,
        event: 'file:external-change',
        payload: { projectSlug: SLUG, path: REL, type: 'modified', mtime: mtime.toISOString() },
      },
      {
        room: ROOM,
        event: 'file:external-change',
        payload: { projectSlug: SLUG, path: REL, type: 'deleted', mtime: undefined },
      },
    ]);
  });

  it('drops events for any other path', () => {
    fileWatcherService.ensureFileWatcher(SLUG, REL, ABS, ROOT);

    instances[0].handlers.change(path.join(DIR, 'sibling.ts'), { mtime: new Date() });

    expect(emitted).toHaveLength(0);
  });

  // SR-C v2 #3: Hammoc wrote it but no browser did (an MCP tool, a server job) — every
  // editor with the file open must hear, not none of them.
  it('tells every editor about a write no browser made', () => {
    fileWatcherService.ensureFileWatcher(SLUG, REL, ABS, ROOT);

    fileWatcherService.noteLocalWrite(ABS);
    instances[0].handlers.change(ABS, { mtime: new Date() });

    expect(emitted).toHaveLength(1);
    expect(emitted[0].except).toBeUndefined();
  });

  it('shares one watcher across editors and closes it as soon as the last lets go', () => {
    fileWatcherService.ensureFileWatcher(SLUG, REL, ABS, ROOT);
    fileWatcherService.ensureFileWatcher(SLUG, REL, ABS, ROOT);
    expect(instances).toHaveLength(1);

    fileWatcherService.releaseFileWatcher(ROOM);
    expect(instances[0].closed).toBe(false);
    fileWatcherService.releaseFileWatcher(ROOM);
    expect(instances[0].closed).toBe(true);

    // Nothing left to release is a no-op; the next open starts a fresh watcher.
    fileWatcherService.releaseFileWatcher(ROOM);
    fileWatcherService.ensureFileWatcher(SLUG, REL, ABS, ROOT);
    expect(instances).toHaveLength(2);
    expect(instances[1].closed).toBe(false);
  });

  // RU-12.1.1 v2 #5: deleted, then re-created (git stash / pop) — the editor must
  // hear that the file is back, or it stays "deleted" and a save overwrites it blind.
  it('reports a re-created file as modified', () => {
    fileWatcherService.ensureFileWatcher(SLUG, REL, ABS, ROOT);
    const mtime = new Date('2026-10-27T00:00:00.000Z');

    instances[0].handlers.unlink(ABS);
    instances[0].handlers.add(ABS, { mtime });

    expect(emitted.map((e) => (e.payload as { type: string }).type)).toEqual(['deleted', 'modified']);
    expect(emitted[1].payload).toMatchObject({ mtime: mtime.toISOString() });
  });

  // RU-12.1.1 v2 #8: the echo marker is per write, not per path.
  it('spares only the browser that saved; others with the file open are told', () => {
    fileWatcherService.ensureFileWatcher(SLUG, REL, ABS, ROOT);

    fileWatcherService.noteLocalWrite(ABS, 'socket-pc');
    instances[0].handlers.change(ABS, { mtime: new Date() });

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ room: ROOM, except: 'socket-pc', event: 'file:external-change' });
  });

  it("lets every watcher of the path swallow its own echo of Hammoc's write", () => {
    // Two editors spelling the same file differently get two rooms, two watchers.
    const otherRel = 'src/./app.ts';
    fileWatcherService.ensureFileWatcher(SLUG, REL, ABS, ROOT);
    fileWatcherService.ensureFileWatcher(SLUG, otherRel, ABS, ROOT);
    expect(instances).toHaveLength(2);

    fileWatcherService.noteLocalWrite(ABS, 'socket-pc');
    instances[0].handlers.change(ABS, { mtime: new Date() });
    instances[1].handlers.change(ABS, { mtime: new Date() });
    expect(emitted.map((e) => e.except)).toEqual(['socket-pc', 'socket-pc']);

    // ...once each: the next change is someone else's.
    instances[1].handlers.change(ABS, { mtime: new Date() });
    expect(emitted).toHaveLength(3);
    expect(emitted[2].room).toBe(fileWatchRoom(SLUG, otherRel));
    expect(emitted[2].except).toBeUndefined();
  });
});
