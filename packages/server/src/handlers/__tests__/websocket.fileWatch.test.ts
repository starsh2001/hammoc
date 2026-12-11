/**
 * Open-file watch wiring.
 *
 * `file:watch` / `file:unwatch` must keep exactly one watcher ref per (socket, file
 * room) whatever order the events, the async path resolution and a disconnect land
 * in — and joining a project room must start no watcher at all (it used to start a
 * whole-project one, whose tree walk stalled the project and session lists).
 */

import path from 'path';
import { createServer, type Server as HttpServer } from 'http';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { Server as SocketIOServer } from 'socket.io';
import { io as ioc, type Socket as ClientSocket } from 'socket.io-client';

const h = vi.hoisted(() => ({
  resolveDelayMs: 0,
  ensure: vi.fn(),
  release: vi.fn(),
}));

vi.mock('../../middleware/session.js', () => ({
  createSessionMiddleware: vi.fn().mockResolvedValue(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req: any, _res: any, next: any) => {
      req.session = { authenticated: true };
      next();
    },
  ),
}));

vi.mock('../../services/dashboardService.js', () => ({
  dashboardService: {
    invalidate: vi.fn(),
    getProjectStatus: vi.fn().mockResolvedValue({
      projectSlug: 'proj',
      activeSessionCount: 0,
      totalSessionCount: 0,
      terminalCount: 0,
    }),
  },
}));

vi.mock('../../services/projectService.js', async () => {
  const p = await import('path');
  return {
    projectService: {
      resolveOriginalPath: vi.fn(async (slug: string) => {
        if (h.resolveDelayMs) await new Promise((r) => setTimeout(r, h.resolveDelayMs));
        if (slug !== 'proj') throw Object.assign(new Error('not found'), { code: 'PROJECT_NOT_FOUND' });
        return p.resolve('/mock/proj');
      }),
    },
  };
});

vi.mock('../../services/fileWatcherService.js', () => ({
  FILE_WATCH_ROOM_PREFIX: 'file:',
  fileWatchRoom: (projectSlug: string, relativePath: string) => `file:${projectSlug}:${relativePath}`,
  fileWatcherService: {
    ensureFileWatcher: h.ensure,
    releaseFileWatcher: h.release,
    ensureHarnessWatcher: vi.fn(),
    releaseHarnessWatcher: vi.fn(),
    noteLocalWrite: vi.fn(),
    shutdown: vi.fn(),
  },
}));

import { initializeWebSocket } from '../websocket.js';
import { projectService } from '../../services/projectService.js';

const TEST_PORT = 3023;
const ROOT = path.resolve('/mock/proj');
const ROOM = 'file:proj:src/a.ts';

const settle = (ms = 120) => new Promise<void>((r) => setTimeout(r, ms));

describe('file:watch / file:unwatch', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let client: ClientSocket;

  const roomMembers = () => ioServer.of('/').adapter.rooms.get(ROOM)?.size ?? 0;

  beforeAll(async () => {
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(TEST_PORT, () => resolve()));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      ioServer.close(() => httpServer.close(() => resolve()));
    });
  });

  beforeEach(async () => {
    h.resolveDelayMs = 0;
    h.ensure.mockClear();
    h.release.mockClear();
    vi.mocked(projectService.resolveOriginalPath).mockClear();
    client = await new Promise<ClientSocket>((resolve, reject) => {
      const sock = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'], forceNew: true });
      sock.once('connect', () => resolve(sock));
      sock.once('connect_error', reject);
    });
  });

  afterEach(async () => {
    if (client.connected) client.disconnect();
    await settle(50);
  });

  it('watches the file once for repeated requests and releases it on unwatch', async () => {
    client.emit('file:watch', { projectSlug: 'proj', path: 'src/a.ts' });
    client.emit('file:watch', { projectSlug: 'proj', path: 'src/a.ts' });
    await settle();

    expect(h.ensure).toHaveBeenCalledTimes(1);
    expect(h.ensure).toHaveBeenCalledWith('proj', 'src/a.ts', path.resolve(ROOT, 'src/a.ts'), ROOT);
    expect(roomMembers()).toBe(1);

    client.emit('file:unwatch', { projectSlug: 'proj', path: 'src/a.ts' });
    await settle();
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.release).toHaveBeenCalledWith(ROOM);
    expect(roomMembers()).toBe(0);
  });

  it('releases the watcher when the socket drops', async () => {
    client.emit('file:watch', { projectSlug: 'proj', path: 'src/a.ts' });
    await settle();
    expect(h.ensure).toHaveBeenCalledTimes(1);

    client.disconnect();
    await settle();
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.release).toHaveBeenCalledWith(ROOM);
  });

  it('does not join when the unwatch overtakes a watch still resolving', async () => {
    h.resolveDelayMs = 60;
    client.emit('file:watch', { projectSlug: 'proj', path: 'src/a.ts' });
    client.emit('file:unwatch', { projectSlug: 'proj', path: 'src/a.ts' });
    await settle(200);

    expect(h.ensure).not.toHaveBeenCalled();
    expect(roomMembers()).toBe(0);
  });

  it('does not join when the socket drops while the watch is resolving', async () => {
    h.resolveDelayMs = 60;
    client.emit('file:watch', { projectSlug: 'proj', path: 'src/a.ts' });
    await settle(10);
    client.disconnect();
    await settle(200);

    expect(h.ensure).not.toHaveBeenCalled();
    expect(roomMembers()).toBe(0);
  });

  it('ignores an unknown project, a path outside the project, and the project root', async () => {
    client.emit('file:watch', { projectSlug: 'nope', path: 'src/a.ts' });
    client.emit('file:watch', { projectSlug: 'proj', path: '../outside.txt' });
    client.emit('file:watch', { projectSlug: 'proj', path: path.resolve(ROOT, 'src/a.ts') });
    client.emit('file:watch', { projectSlug: 'proj', path: '.' });
    await settle();

    expect(h.ensure).not.toHaveBeenCalled();
  });

  it('starts no watcher on a project-room join — it does not even resolve the project', async () => {
    client.emit('project:join', 'proj');
    await settle();

    expect(h.ensure).not.toHaveBeenCalled();
    // The old join hook always resolved the project path before starting its
    // whole-project watcher; a join must not touch the filesystem at all.
    expect(projectService.resolveOriginalPath).not.toHaveBeenCalled();
  });
});
