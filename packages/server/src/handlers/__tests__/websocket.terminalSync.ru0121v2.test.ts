/**
 * RU-01.2.1 v2 #35 (docs/code-review/RU-01.2.1.verdict.v2.md, owner answer ⓐ): a terminal
 * created or closed in one window reaches every other window showing the same project's
 * terminals — the list is re-sent to them, and they get the new terminal's output too.
 * Before, only the creating socket heard of it; another window kept "no active terminals"
 * until a reload, and its "New terminal" made a second shell.
 */

import { createServer, type Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Server as SocketIOServer } from 'socket.io';
import { io as ioc, type Socket as ClientSocket } from 'socket.io-client';

const pty = vi.hoisted(() => {
  const sessions = new Map<string, { terminalId: string; shell: string; projectSlug: string }>();
  const dataSubs = new Map<string, Map<string, (d: string) => void>>();
  const exitSubs = new Map<string, Map<string, (c: number) => void>>();
  const createSizes: unknown[] = [];
  let next = 0;
  return {
    sessions,
    createSizes,
    dataSubs,
    exitSubs,
    reset() { sessions.clear(); dataSubs.clear(); exitSubs.clear(); createSizes.length = 0; next = 0; },
    /** Output of a session, as the shell would produce it. */
    emit(terminalId: string, data: string) {
      for (const cb of dataSubs.get(terminalId)?.values() ?? []) cb(data);
    },
    service: {
      createSession(_path: string, projectSlug: string, size?: unknown) {
        createSizes.push(size);
        const terminalId = `term-${++next}`;
        sessions.set(terminalId, { terminalId, shell: 'bash', projectSlug });
        dataSubs.set(terminalId, new Map());
        exitSubs.set(terminalId, new Map());
        return { terminalId, shell: 'bash' };
      },
      getSession: (tid: string) => sessions.get(tid),
      getSessionsByProject: (slug: string) => [...sessions.values()].filter((s) => s.projectSlug === slug),
      onData: (tid: string, sub: string, cb: (d: string) => void) => { dataSubs.get(tid)?.set(sub, cb); },
      onExit: (tid: string, sub: string, cb: (c: number) => void) => { exitSubs.get(tid)?.set(sub, cb); },
      // Like the real service: the session leaves the list at once; the exit comes later.
      closeSession: (tid: string) => { sessions.delete(tid); },
      replayScreen: (tid: string, _sub: string, send: (s: string) => void) => send(`screen-of-${tid}`),
      cancelCleanup: vi.fn(),
      detachSubscriber: (tid: string, sub: string) => { dataSubs.get(tid)?.delete(sub); exitSubs.get(tid)?.delete(sub); },
      acknowledge: vi.fn(),
      writeInput: vi.fn(),
      resize: vi.fn(),
      destroyAll: vi.fn(),
    },
  };
});

vi.mock('../../services/ptyService.js', () => ({ ptyService: pty.service }));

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

vi.mock('../../utils/networkUtils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/networkUtils.js')>()),
  isLocalIP: () => true,
}));

import { initializeWebSocket } from '../websocket.js';
import { preferencesService } from '../../services/preferencesService.js';
import { projectService } from '../../services/projectService.js';

const settle = (ms = 120) => new Promise<void>((r) => setTimeout(r, ms));

interface Received {
  lists: Array<{ projectSlug: string; terminals: Array<{ terminalId: string }> }>;
  created: Array<{ terminalId: string }>;
  data: Array<{ terminalId: string; data: string; replay?: boolean }>;
}

describe('RU-01.2.1 v2 #35 — terminal creates and closes reach the other windows', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let port = 0;
  const clients: ClientSocket[] = [];
  const spies: Array<{ mockRestore(): void }> = [];

  async function connect(): Promise<{ socket: ClientSocket; got: Received }> {
    const socket = await new Promise<ClientSocket>((resolve, reject) => {
      const s = ioc(`http://localhost:${port}`, { transports: ['websocket'], forceNew: true });
      s.once('connect', () => resolve(s));
      s.once('connect_error', reject);
    });
    clients.push(socket);
    const got: Received = { lists: [], created: [], data: [] };
    socket.on('terminal:list', (d) => got.lists.push(d));
    socket.on('terminal:created', (d) => got.created.push(d));
    socket.on('terminal:data', (d) => got.data.push(d));
    return { socket, got };
  }

  const lastList = (got: Received) => got.lists[got.lists.length - 1]?.terminals.map((t) => t.terminalId);

  beforeEach(async () => {
    pty.reset();
    spies.push(
      vi.spyOn(preferencesService, 'getTerminalEnabled').mockReturnValue(true),
      vi.spyOn(projectService, 'resolveProjectPath').mockResolvedValue('/mock/project/path'),
    );
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, () => resolve()));
    port = (httpServer.address() as AddressInfo).port;
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) if (c.connected) c.disconnect();
    for (const spy of spies.splice(0)) spy.mockRestore();
    await new Promise<void>((resolve) => ioServer.close(() => httpServer.close(() => resolve())));
  });

  it("a window showing the project gets the other window's new terminal and its output", async () => {
    const a = await connect();
    const b = await connect();
    a.socket.emit('terminal:list', { projectSlug: 'proj' });
    b.socket.emit('terminal:list', { projectSlug: 'proj' });
    await settle();
    expect(lastList(b.got)).toEqual([]);

    a.socket.emit('terminal:create', { projectSlug: 'proj' });
    await settle();
    expect(a.got.created.map((c) => c.terminalId)).toEqual(['term-1']);
    expect(lastList(b.got)).toEqual(['term-1']);
    // B can draw what the shell printed before it was bound, and what follows.
    expect(b.got.data).toEqual([{ terminalId: 'term-1', data: 'screen-of-term-1', replay: true }]);
    pty.emit('term-1', 'prompt$ ');
    await settle();
    expect(b.got.data.at(-1)).toEqual({ terminalId: 'term-1', data: 'prompt$ ' });
    expect(a.got.data.at(-1)).toEqual({ terminalId: 'term-1', data: 'prompt$ ' });
    // The creating window already knows — it gets no extra list.
    expect(a.got.lists).toHaveLength(1);
  });

  it('a close in one window drops the terminal from the other at once', async () => {
    const a = await connect();
    const b = await connect();
    a.socket.emit('terminal:list', { projectSlug: 'proj' });
    b.socket.emit('terminal:list', { projectSlug: 'proj' });
    await settle();
    a.socket.emit('terminal:create', { projectSlug: 'proj' });
    a.socket.emit('terminal:create', { projectSlug: 'proj' });
    await settle();
    expect(lastList(b.got)).toEqual(['term-1', 'term-2']);
    const aLists = a.got.lists.length;

    a.socket.emit('terminal:close', { terminalId: 'term-1' });
    await settle();
    expect(lastList(b.got)).toEqual(['term-2']);
    expect(a.got.lists).toHaveLength(aLists);
  });

  it('only windows showing that project hear of it — another project, or one left, does not', async () => {
    const a = await connect();
    const other = await connect();
    const moved = await connect();
    a.socket.emit('terminal:list', { projectSlug: 'proj' });
    other.socket.emit('terminal:list', { projectSlug: 'elsewhere' });
    moved.socket.emit('terminal:list', { projectSlug: 'proj' });
    await settle();
    moved.socket.emit('terminal:list', { projectSlug: 'elsewhere' });
    await settle();
    const before = { other: other.got.lists.length, moved: moved.got.lists.length };

    a.socket.emit('terminal:create', { projectSlug: 'proj' });
    await settle();
    expect(other.got.lists).toHaveLength(before.other);
    expect(moved.got.lists).toHaveLength(before.moved);
    pty.emit('term-1', 'x');
    await settle();
    expect(other.got.data).toEqual([]);
    expect(moved.got.data).toEqual([]);
  });

  it('a window that disconnected is no longer addressed', async () => {
    const a = await connect();
    const b = await connect();
    a.socket.emit('terminal:list', { projectSlug: 'proj' });
    b.socket.emit('terminal:list', { projectSlug: 'proj' });
    await settle();
    b.socket.disconnect();
    await settle();

    a.socket.emit('terminal:create', { projectSlug: 'proj' });
    await settle();
    expect(a.got.created.map((c) => c.terminalId)).toEqual(['term-1']);
    expect([...(pty.dataSubs.get('term-1')?.keys() ?? [])]).toEqual([a.socket.id]);
  });

  // RU-12.2 v2 verify20 #39: the shell must be born at the size of the screen it is shown in.
  it('a new terminal is created at the size the client sent', async () => {
    const a = await connect();
    a.socket.emit('terminal:create', { projectSlug: 'proj', cols: 37, rows: 19 });
    a.socket.emit('terminal:create', { projectSlug: 'proj' });
    await settle();
    expect(pty.createSizes).toEqual([{ cols: 37, rows: 19 }, { cols: undefined, rows: undefined }]);
  });
});
