/**
 * Harness room subscriptions (Story 62.2 QA PROT-622-3).
 *
 * Several screens of one socket can share a harness room (the Hami dialog and the
 * conversation's permission notice both listen on `harness:project:<slug>`). Rooms are
 * per socket, so the socket must stay in the room — and keep its one watcher ref — until
 * the LAST of those screens unsubscribes.
 */

import { createServer, type Server as HttpServer } from 'http';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { Server as SocketIOServer } from 'socket.io';
import { io as ioc, type Socket as ClientSocket } from 'socket.io-client';

const h = vi.hoisted(() => ({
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

vi.mock('../../services/fileWatcherService.js', () => ({
  FILE_WATCH_ROOM_PREFIX: 'file:',
  fileWatchRoom: (projectSlug: string, relativePath: string) => `file:${projectSlug}:${relativePath}`,
  fileWatcherService: {
    ensureFileWatcher: vi.fn(),
    releaseFileWatcher: vi.fn(),
    ensureHarnessWatcher: h.ensure,
    releaseHarnessWatcher: h.release,
    noteLocalWrite: vi.fn(),
    shutdown: vi.fn(),
  },
}));

import { initializeWebSocket } from '../websocket.js';

const TEST_PORT = 3024;
const ROOM = 'harness:project:proj';

const settle = (ms = 120) => new Promise<void>((r) => setTimeout(r, ms));

describe('harness:subscribe / harness:unsubscribe', () => {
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
    h.ensure.mockClear();
    h.release.mockClear();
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

  it('stays in the room until the last of two screens unsubscribes', async () => {
    client.emit('harness:subscribe', { scope: 'project', projectSlug: 'proj' });
    client.emit('harness:subscribe', { scope: 'project', projectSlug: 'proj' });
    await settle();
    expect(h.ensure).toHaveBeenCalledTimes(1);
    expect(roomMembers()).toBe(1);

    // One screen closes (e.g. the Hami dialog) — the other keeps its live events.
    client.emit('harness:unsubscribe', { scope: 'project', projectSlug: 'proj' });
    await settle();
    expect(roomMembers()).toBe(1);
    expect(h.release).not.toHaveBeenCalled();

    client.emit('harness:unsubscribe', { scope: 'project', projectSlug: 'proj' });
    await settle();
    expect(roomMembers()).toBe(0);
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  // RU-01.2.1 v2 #23: the watcher ref is acquired asynchronously (a project's harness
  // root resolves first). A release that comes before the acquire finished used to run
  // first — the service had nothing to release, and the acquire then left a ref nobody
  // would release. The release now waits for the acquire.
  for (const drop of ['unsubscribe', 'disconnect'] as const) {
    it(`a ${drop} during the watcher acquire releases the ref only after it was taken`, async () => {
      const order: string[] = [];
      let finishAcquire!: () => void;
      h.ensure.mockImplementationOnce(() => new Promise<void>((resolve) => {
        finishAcquire = () => { order.push('acquired'); resolve(); };
      }));
      h.release.mockImplementation(() => { order.push('released'); });
      client.emit('harness:subscribe', { scope: 'project', projectSlug: 'proj' });
      await settle();
      expect(h.ensure).toHaveBeenCalledTimes(1);
      if (drop === 'unsubscribe') client.emit('harness:unsubscribe', { scope: 'project', projectSlug: 'proj' });
      else client.disconnect();
      await settle();
      finishAcquire();
      await settle();
      expect(order).toEqual(['acquired', 'released']);
      h.release.mockReset();
    });
  }

  it('releases the watcher once when the socket drops with two screens subscribed', async () => {
    client.emit('harness:subscribe', { scope: 'project', projectSlug: 'proj' });
    client.emit('harness:subscribe', { scope: 'project', projectSlug: 'proj' });
    await settle();

    client.disconnect();
    await settle();
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.release).toHaveBeenCalledWith({ scope: 'project', projectSlug: 'proj' });
  });
});
