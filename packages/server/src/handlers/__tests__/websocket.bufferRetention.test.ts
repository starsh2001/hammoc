/**
 * Story 66.2 (AC 7, 9) — the seams where a conversation's last screen goes (leave, disconnect,
 * a turn ending with nobody on it) keep its buffer a few minutes instead of dropping it. A screen
 * coming back gets that buffer unread while the transcript is as the read that built it found it
 * (`join-buffer`), and reads again when it moved on (`join-reload`); a deleted conversation's
 * buffer goes at once; a turn taking a kept buffer has its hydration check it first.
 *
 * Harness: real socket server and client sockets, the REAL session buffer manager and transcript
 * cache, real transcript files in the sandboxed Claude config folder (vitest.setup.ts).
 */

import fs from 'fs/promises';
import path from 'path';
import { createServer, type Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import type { Server as SocketIOServer } from 'socket.io';
import { io as ioc, type Socket as ClientSocket } from 'socket.io-client';
import type { StreamHistoryPayload } from '@hammoc/shared';

const h = vi.hoisted(() => ({ info: [] as string[] }));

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

// The turnCost lines say which way a join went; the level check stays the real one.
vi.mock('../../utils/logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/logger.js')>()),
  createLogger: () => ({
    info: (message: string) => { h.info.push(message); },
    warn: () => {}, error: () => {}, debug: () => {}, verbose: () => {},
  }),
}));

import { initializeWebSocket, closeDeletedSessionViews, createHeadlessStream, finalizeStream, hydrateSessionBuffer } from '../websocket.js';
import { sessionBufferManager } from '../../services/sessionBufferManager.js';
import { sessionService } from '../../services/sessionService.js';
import { claudeTranscriptCache } from '../../services/claudeTranscriptCache.js';

const SLUG = 'buffer-retention-proj';
let counter = 0;
const newSessionId = () => `66200000-0000-4000-8000-${(++counter).toString(16).padStart(12, '0')}`;

let tsCounter = 0;
const ts = () => new Date(Date.UTC(2026, 11, 31, 0, 0, tsCounter++)).toISOString();
const userLine = (uuid: string, parent: string | null, text: string) =>
  `${JSON.stringify({ uuid, parentUuid: parent, type: 'user', timestamp: ts(), message: { role: 'user', content: text } })}\n`;
const assistantLine = (uuid: string, parent: string, text: string) =>
  `${JSON.stringify({ uuid, parentUuid: parent, type: 'assistant', timestamp: ts(), message: { role: 'assistant', content: [{ type: 'text', text }] } })}\n`;

const transcriptOf = (id: string) => sessionService.getSessionFilePath(SLUG, id);

/** A recorded conversation: one question, one answer. */
async function recorded(): Promise<string> {
  const id = newSessionId();
  await fs.mkdir(path.dirname(transcriptOf(id)), { recursive: true });
  await fs.writeFile(transcriptOf(id), userLine(`${id}-u1`, null, 'first question') + assistantLine(`${id}-a1`, `${id}-u1`, 'first answer'));
  return id;
}

/** A line written while nobody watched (another tool, a background follow-up). */
const appendOutside = (id: string, text: string) => fs.appendFile(transcriptOf(id), userLine(`${id}-u2`, `${id}-a1`, text));

const joinWays = (id: string) => h.info
  .filter((line) => line.startsWith('turnCost: event=join-') && line.includes(`session=${id} `))
  .map((line) => line.slice('turnCost: event='.length).split(' ')[0]);

const texts = (history: StreamHistoryPayload | undefined) => (history?.messages ?? []).map((m) => m.content);

describe('Story 66.2 — a session buffer outlives its last screen for a while', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let port = 0;
  const opened: ClientSocket[] = [];

  async function connect(): Promise<ClientSocket> {
    const socket = await new Promise<ClientSocket>((resolve, reject) => {
      const s = ioc(`http://localhost:${port}`, { transports: ['websocket'], forceNew: true });
      s.once('connect', () => resolve(s));
      s.once('connect_error', reject);
    });
    opened.push(socket);
    return socket;
  }

  /** Join and wait for the status that ends the join; the history it sent, if any. */
  async function join(socket: ClientSocket, id: string): Promise<StreamHistoryPayload | undefined> {
    let history: StreamHistoryPayload | undefined;
    const onHistory = (payload: StreamHistoryPayload) => { if (payload.sessionId === id) history = payload; };
    socket.on('stream:history', onHistory);
    const status = new Promise<void>((resolve) => {
      const onStatus = (payload: { sessionId?: string }) => {
        if (payload.sessionId !== id) return;
        socket.off('stream:status', onStatus);
        resolve();
      };
      socket.on('stream:status', onStatus);
    });
    socket.emit('session:join', id, SLUG);
    await status;
    socket.off('stream:history', onHistory);
    return history;
  }

  beforeAll(async () => {
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, () => resolve()));
    port = (httpServer.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      ioServer.close(() => httpServer.close(() => resolve()));
    });
  });

  afterEach(async () => {
    for (const socket of opened.splice(0)) if (socket.connected) socket.disconnect();
    vi.restoreAllMocks();
  });

  describe('leave — the last screen going keeps the buffer', () => {
    it('a screen coming back to an unchanged transcript gets it unread (join-buffer)', async () => {
      const id = await recorded();
      const tab = await connect();
      expect(texts(await join(tab, id))).toEqual(['first question', 'first answer']);
      const buffer = sessionBufferManager.get(id);
      tab.emit('session:leave', id);
      await vi.waitFor(() => expect(sessionBufferManager.isRetained(id)).toBe(true));
      expect(sessionBufferManager.get(id)).toBe(buffer);

      const reads = vi.spyOn(claudeTranscriptCache, 'getRecords');
      expect(texts(await join(tab, id))).toEqual(['first question', 'first answer']);
      expect(reads).not.toHaveBeenCalled();
      expect(joinWays(id)).toEqual(['join-reload', 'join-buffer']);
      expect(sessionBufferManager.get(id)).toBe(buffer);
      expect(sessionBufferManager.isRetained(id)).toBe(false); // viewed again — off the clock
    });

    it('a transcript appended to meanwhile is read again, and the new line is on the screen (AC 9)', async () => {
      const id = await recorded();
      const tab = await connect();
      await join(tab, id);
      tab.emit('session:leave', id);
      await vi.waitFor(() => expect(sessionBufferManager.isRetained(id)).toBe(true));
      await appendOutside(id, 'written while nobody watched');

      expect(texts(await join(tab, id))).toEqual(['first question', 'first answer', 'written while nobody watched']);
      expect(joinWays(id)).toEqual(['join-reload', 'join-reload']);
    });

    it('another screen still on it: nothing goes on the clock', async () => {
      const id = await recorded();
      const [a, b] = [await connect(), await connect()];
      await join(a, id);
      await join(b, id);
      a.emit('session:leave', id);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(sessionBufferManager.isRetained(id)).toBe(false);
      expect(sessionBufferManager.get(id)?.messages).toHaveLength(2);
    });
  });

  it('disconnect — the last screen dropping its connection keeps the buffer the same way', async () => {
    const id = await recorded();
    const tab = await connect();
    await join(tab, id);
    tab.disconnect();
    await vi.waitFor(() => expect(sessionBufferManager.isRetained(id)).toBe(true));

    const again = await connect();
    expect(texts(await join(again, id))).toEqual(['first question', 'first answer']);
    expect(joinWays(id)).toEqual(['join-reload', 'join-buffer']);
  });

  it('turn end — a turn nobody watched keeps the buffer its end read', async () => {
    const id = await recorded();
    createHeadlessStream(id, new AbortController(), SLUG);
    await finalizeStream(id);
    expect(sessionBufferManager.isRetained(id)).toBe(true);

    const tab = await connect();
    const reads = vi.spyOn(claudeTranscriptCache, 'getRecords');
    expect(texts(await join(tab, id))).toEqual(['first question', 'first answer']);
    expect(reads).not.toHaveBeenCalled();
    expect(joinWays(id)).toEqual(['join-buffer']);
  });

  it('a deleted conversation: its buffer goes at once, kept or viewed', async () => {
    const kept = await recorded();
    const viewed = await recorded();
    const tab = await connect();
    await join(tab, kept);
    tab.emit('session:leave', kept);
    await vi.waitFor(() => expect(sessionBufferManager.isRetained(kept)).toBe(true));
    const other = await connect();
    await join(other, viewed);

    closeDeletedSessionViews([kept, viewed]);
    expect(sessionBufferManager.get(kept)).toBeUndefined();
    expect(sessionBufferManager.isRetained(kept)).toBe(false);
    expect(sessionBufferManager.get(viewed)).toBeUndefined();
  });

  describe('a turn starting on a kept buffer — its hydration checks it first', () => {
    it('unchanged: the buffer stands, nothing is read', async () => {
      const id = await recorded();
      const tab = await connect();
      await join(tab, id);
      tab.emit('session:leave', id);
      await vi.waitFor(() => expect(sessionBufferManager.isRetained(id)).toBe(true));
      const buffer = sessionBufferManager.get(id);

      createHeadlessStream(id, new AbortController(), SLUG);
      const reads = vi.spyOn(claudeTranscriptCache, 'getRecords');
      await hydrateSessionBuffer(id, SLUG);
      expect(reads).not.toHaveBeenCalled();
      expect(sessionBufferManager.get(id)).toBe(buffer);
      expect(buffer?.unverified).toBeUndefined();
      await finalizeStream(id);
    });

    it('moved on: the transcript is read again before the turn builds on it', async () => {
      const id = await recorded();
      const tab = await connect();
      await join(tab, id);
      tab.emit('session:leave', id);
      await vi.waitFor(() => expect(sessionBufferManager.isRetained(id)).toBe(true));
      await appendOutside(id, 'a background follow-up');

      createHeadlessStream(id, new AbortController(), SLUG);
      await hydrateSessionBuffer(id, SLUG);
      expect(sessionBufferManager.get(id)?.messages.map((m) => m.content)).toContain('a background follow-up');
      expect(sessionBufferManager.get(id)?.unverified).toBeUndefined();
      await finalizeStream(id);
    });
  });
});
