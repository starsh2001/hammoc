/**
 * RU-09.1.1 v2 #90 (verify104, owner answer Q78 ⓐ): a 1.9.0 screen still open after the upgrade
 * joins a POSIX project's conversation, its room and its open file under the name the project's
 * records had then (no leading `-`). The socket joins under the name the project goes by now —
 * the room the server's events go to — and leaves the same room under the old name.
 */

import path from 'path';
import { createServer, type Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { Server as SocketIOServer } from 'socket.io';
import { io as ioc, type Socket as ClientSocket } from 'socket.io-client';

const h = vi.hoisted(() => ({ ensure: vi.fn(), release: vi.fn() }));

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
    getProjectStatus: vi.fn().mockResolvedValue({ projectSlug: 'proj', activeSessionCount: 0, totalSessionCount: 0, terminalCount: 0 }),
  },
}));

vi.mock('../../services/projectService.js', async () => {
  const p = await import('path');
  return {
    projectService: {
      readChainFailures: vi.fn().mockResolvedValue([]),
      resolveOriginalPath: vi.fn(async (slug: string) => {
        if (slug !== '-root-projects-upg-main') throw Object.assign(new Error('not found'), { code: 'PROJECT_NOT_FOUND' });
        return p.resolve('/root/projects/upg-main');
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
import { resetLegacySlugAliasesForTests, setLegacySlugAliases } from '../../utils/legacySlugAliases.js';
import { projectSlugKey } from '../../utils/claudeProjectSlug.js';

const OLD = 'root-projects-upg-main';
const CURRENT = '-root-projects-upg-main';
const settle = (ms = 120) => new Promise<void>((r) => setTimeout(r, ms));

describe('RU-09.1.1 v2 #90 — socket joins under a project\'s old name', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let client: ClientSocket;
  let port = 0;

  const members = (room: string) => ioServer.of('/').adapter.rooms.get(room)?.size ?? 0;

  beforeAll(async () => {
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, () => resolve()));
    port = (httpServer.address() as AddressInfo).port;
  });

  afterAll(async () => {
    resetLegacySlugAliasesForTests();
    await new Promise<void>((resolve) => {
      ioServer.close(() => httpServer.close(() => resolve()));
    });
  });

  beforeEach(async () => {
    h.ensure.mockClear();
    h.release.mockClear();
    resetLegacySlugAliasesForTests();
    setLegacySlugAliases(new Map([[projectSlugKey(OLD), CURRENT]]));
    client = await new Promise<ClientSocket>((resolve, reject) => {
      const sock = ioc(`http://localhost:${port}`, { transports: ['websocket'], forceNew: true });
      sock.once('connect', () => resolve(sock));
      sock.once('connect_error', reject);
    });
  });

  afterEach(async () => {
    if (client.connected) client.disconnect();
    await settle(50);
  });

  it('project:join / project:leave under the old name use the current name\'s room', async () => {
    client.emit('project:join', OLD);
    await settle();
    expect(members(`project:${CURRENT}`)).toBe(1);
    expect(members(`project:${OLD}`)).toBe(0);

    client.emit('project:leave', OLD);
    await settle();
    expect(members(`project:${CURRENT}`)).toBe(0);
  });

  it('file:watch / file:unwatch under the old name watch the project\'s file and release it', async () => {
    client.emit('file:watch', { projectSlug: OLD, path: 'src/a.ts' });
    await settle();
    const root = path.resolve('/root/projects/upg-main');
    expect(h.ensure).toHaveBeenCalledWith(CURRENT, 'src/a.ts', path.resolve(root, 'src/a.ts'), root);
    expect(members(`file:${CURRENT}:src/a.ts`)).toBe(1);

    client.emit('file:unwatch', { projectSlug: OLD, path: 'src/a.ts' });
    await settle();
    expect(h.release).toHaveBeenCalledWith(`file:${CURRENT}:src/a.ts`);
    expect(members(`file:${CURRENT}:src/a.ts`)).toBe(0);
  });

  it('session:join under the old name joins the conversation in the current name\'s project room', async () => {
    client.emit('session:join', '11111111-1111-4111-8111-111111111111', OLD);
    await settle();
    expect(members(`project:${CURRENT}`)).toBe(1);
    expect(members(`project:${OLD}`)).toBe(0);
  });

  it('a name that is no project\'s old name is used as given', async () => {
    client.emit('project:join', CURRENT);
    client.emit('project:join', 'another-project');
    await settle();
    expect(members(`project:${CURRENT}`)).toBe(1);
    expect(members('project:another-project')).toBe(1);
  });
});
