/**
 * Story 66.4 (AC 8 – 11) — a join's answer never leaves a screen guessing whether a conversation
 * has history. The history goes ahead of the status, or the status says it is pending
 * (`historyPending`) and the history — empty too — or the failure follows. A running turn's prior
 * turns come through the buffer manager's first-read gate, which its hydration shares (one read
 * per conversation at a time), read up to the turn's start; a read a socket waits for sends that
 * socket progress notices while it moves on.
 *
 * Harness: real socket server and client sockets, the REAL session buffer manager and transcript
 * cache, real transcript files in the sandboxed Claude config folder (vitest.setup.ts) — as the
 * 66.2 retention suite. Reads are held at the transcript cache (or, for Codex, at the session
 * service) where a case needs one in flight.
 */

import fs from 'fs/promises';
import path from 'path';
import { createServer, type Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import type { Server as SocketIOServer } from 'socket.io';
import { io as ioc, type Socket as ClientSocket } from 'socket.io-client';
import type { HistoryMessage } from '@hammoc/shared';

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

vi.mock('../../utils/logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/logger.js')>()),
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, verbose: () => {} }),
}));

import {
  initializeWebSocket,
  createHeadlessStream,
  finalizeStream,
  hydrateSessionBuffer,
  claimRunnerTurn,
  HISTORY_PROGRESS_INTERVAL_MS,
} from '../websocket.js';
import { sessionBufferManager } from '../../services/sessionBufferManager.js';
import { sessionService } from '../../services/sessionService.js';
import { claudeTranscriptCache, type TranscriptReadStats } from '../../services/claudeTranscriptCache.js';
import { preferencesService } from '../../services/preferencesService.js';

const SLUG = 'history-pending-proj';
let counter = 0;
const newSessionId = () => `66400000-0000-4000-8000-${(++counter).toString(16).padStart(12, '0')}`;

/** Prior turns are stamped an hour back; a running turn's own lines after its start. */
let tick = 0;
const before = () => new Date(Date.now() - 3_600_000 + tick++ * 1000).toISOString();
const afterStart = () => new Date(Date.now() + 60_000 + tick++ * 1000).toISOString();
const userLine = (uuid: string, parent: string | null, text: string, at = before()) =>
  `${JSON.stringify({ uuid, parentUuid: parent, type: 'user', timestamp: at, message: { role: 'user', content: text } })}\n`;
const assistantLine = (uuid: string, parent: string, text: string, at = before()) =>
  `${JSON.stringify({ uuid, parentUuid: parent, type: 'assistant', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text }] } })}\n`;

const transcriptOf = (id: string) => sessionService.getSessionFilePath(SLUG, id);

async function write(id: string, lines: string): Promise<void> {
  await fs.mkdir(path.dirname(transcriptOf(id)), { recursive: true });
  await fs.appendFile(transcriptOf(id), lines);
}

/** A recorded conversation: one question, one answer. */
async function recorded(): Promise<string> {
  const id = newSessionId();
  await write(id, userLine(`${id}-u1`, null, 'first question') + assistantLine(`${id}-a1`, `${id}-u1`, 'first answer'));
  return id;
}

/** The running turn's first line — written after the turn started. */
const turnWrites = (id: string) => write(id, userLine(`${id}-u2`, `${id}-a1`, 'the running turn', afterStart()));

const JOIN_EVENTS = new Set(['stream:history', 'stream:status', 'stream:buffer-replay', 'stream:complete-messages', 'session:history-progress']);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Got = { ev: string; payload: any };

/** Every join-answer event a socket gets for `id`, in order. */
function track(socket: ClientSocket): (id: string) => Got[] {
  const got: Got[] = [];
  socket.onAny((ev: string, payload: unknown) => { if (JOIN_EVENTS.has(ev)) got.push({ ev, payload }); });
  return (id) => got.filter((g) => g.payload?.sessionId === id);
}
const names = (got: Got[]) => got.map((g) => g.ev);
const first = (got: Got[], ev: string) => got.find((g) => g.ev === ev)?.payload;
const texts = (messages: HistoryMessage[] | undefined) => (messages ?? []).map((m) => m.content);

/** Real timers only (setInterval may be faked) — vi.waitFor would advance faked intervals itself. */
async function until(cond: () => boolean, ms = 4000): Promise<void> {
  for (const end = Date.now() + ms; !cond() && Date.now() < end;) await new Promise((r) => setTimeout(r, 10));
  expect(cond()).toBe(true);
}
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Hold the buffer's transcript reads of `ids` until released (with an error, it fails); the
 * others, and every read once `holding` is off, pass through to the real cache.
 */
function holdReads(...ids: string[]) {
  const files = new Set(ids.map((id) => path.resolve(transcriptOf(id))));
  const original = claudeTranscriptCache.getRecords.bind(claudeTranscriptCache);
  const held: Array<{ stats: TranscriptReadStats; release: (fail?: Error) => void }> = [];
  const control = { holding: true };
  const spy = vi.spyOn(claudeTranscriptCache, 'getRecords').mockImplementation(async (file, stats, opts) => {
    if (control.holding && opts?.reader === 'buffer' && files.has(path.resolve(file))) {
      const fail = await new Promise<Error | undefined>((release) => held.push({ stats: stats!, release }));
      if (fail) throw fail;
    }
    return original(file, stats, opts);
  });
  const bufferReads = () => spy.mock.calls.filter(([file, , opts]) => opts?.reader === 'buffer' && files.has(path.resolve(file))).length;
  const stop = () => { control.holding = false; for (const h of held) h.release(); };
  return { held, bufferReads, stop };
}

describe('Story 66.4 — a join says when the history is not there yet, and brings it', () => {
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
    vi.useRealTimers();
    for (const socket of opened.splice(0)) if (socket.connected) socket.disconnect();
    vi.restoreAllMocks();
  });

  describe('a conversation no turn runs on', () => {
    it('no history: the empty history goes ahead of the status — the server says "none"', async () => {
      const id = newSessionId(); // no transcript at all
      const tab = await connect();
      const got = track(tab);
      tab.emit('session:join', id, SLUG);
      await until(() => names(got(id)).includes('stream:status'));
      expect(names(got(id))).toEqual(['stream:history', 'stream:status']);
      expect(first(got(id), 'stream:history').messages).toEqual([]);
      const status = first(got(id), 'stream:status');
      expect(status.active).toBe(false);
      expect(status.historyLoadFailed).toBeUndefined();
      expect(status.historyPending).toBeUndefined();
    });

    it('a recorded conversation: the history ahead of the status, as before', async () => {
      const id = await recorded();
      const tab = await connect();
      const got = track(tab);
      tab.emit('session:join', id, SLUG);
      await until(() => names(got(id)).includes('stream:status'));
      expect(names(got(id))).toEqual(['stream:history', 'stream:status']);
      expect(texts(first(got(id), 'stream:history').messages)).toEqual(['first question', 'first answer']);
    });

    it('Codex: no history — the same empty history ahead of the status', async () => {
      const id = newSessionId();
      const provider = sessionService.getSessionProvider.bind(sessionService);
      vi.spyOn(sessionService, 'getSessionProvider').mockImplementation(async (slug, sid) => (sid === id ? 'codex' : provider(slug, sid)));
      const reads = vi.spyOn(sessionService, 'getSessionMessages').mockResolvedValue({
        messages: [], pagination: { total: 0, limit: 100000, offset: 0, hasMore: false },
      } as never);
      const tab = await connect();
      const got = track(tab);
      tab.emit('session:join', id, SLUG);
      await until(() => names(got(id)).includes('stream:status'));
      expect(names(got(id))).toEqual(['stream:history', 'stream:status']);
      expect(first(got(id), 'stream:history').messages).toEqual([]);
      expect(first(got(id), 'stream:status').historyLoadFailed).toBeUndefined();
      expect(reads).toHaveBeenCalledTimes(1);
    });

    it('a read that places nothing is read again once, then the join says it failed — it never keeps reading', async () => {
      const id = await recorded();
      // A read that resolves without placing its result leaves the buffer standing unread.
      const reload = vi.spyOn(sessionBufferManager, 'reloadFromJSONL').mockResolvedValue([]);
      const tab = await connect();
      const got = track(tab);
      tab.emit('session:join', id, SLUG);
      await until(() => names(got(id)).includes('stream:status'));
      await settle(100);
      expect(reload).toHaveBeenCalledTimes(2);
      expect(names(got(id))).toEqual(['stream:status']);
      expect(first(got(id), 'stream:status').historyLoadFailed).toBe(true);
    });
  });

  describe('① ③ a headless turn on a recorded conversation whose buffer was cold', () => {
    it('a join before the hydration starts reads through the gate — historyPending, then the prior turns; the hydration takes the same read', async () => {
      const id = await recorded();
      const reads = holdReads(id);
      createHeadlessStream(id, new AbortController(), SLUG);
      await turnWrites(id); // the turn wrote before anyone read — not part of the prior history
      const tab = await connect();
      const got = track(tab);
      tab.emit('session:join', id, SLUG);
      await until(() => reads.held.length === 1);
      const hydrating = hydrateSessionBuffer(id, SLUG);
      await until(() => names(got(id)).includes('stream:buffer-replay'));
      expect(names(got(id))).toEqual(['stream:status', 'stream:buffer-replay']);
      expect(first(got(id), 'stream:status')).toMatchObject({ active: true, historyPending: true });

      reads.stop();
      await hydrating;
      await until(() => names(got(id)).includes('stream:history'));
      expect(texts(first(got(id), 'stream:history').messages)).toEqual(['first question', 'first answer']);
      expect(reads.bufferReads()).toBe(1); // one read for the join and the hydration together
      await finalizeStream(id);
    });

    it('a join while the hydration reads waits for it — historyPending, then the history; one read', async () => {
      const id = await recorded();
      const reads = holdReads(id);
      createHeadlessStream(id, new AbortController(), SLUG);
      const hydrating = hydrateSessionBuffer(id, SLUG);
      await until(() => reads.held.length === 1);
      const tab = await connect();
      const got = track(tab);
      tab.emit('session:join', id, SLUG);
      await until(() => names(got(id)).includes('stream:buffer-replay'));
      expect(first(got(id), 'stream:status').historyPending).toBe(true);
      expect(names(got(id))).not.toContain('stream:history');

      reads.stop();
      await hydrating;
      await until(() => names(got(id)).includes('stream:history'));
      expect(texts(first(got(id), 'stream:history').messages)).toEqual(['first question', 'first answer']);
      expect(reads.bufferReads()).toBe(1);
      await finalizeStream(id);
    });

    it('SR-A v2 #13 re-check: a turn claimed while the join read the permission memory — historyPending, then the history', async () => {
      const id = await recorded();
      const heldPrefs: Array<() => void> = [];
      const prefs = vi.spyOn(preferencesService, 'readPreferences').mockImplementation(
        () => new Promise((resolve) => { heldPrefs.push(() => resolve({} as never)); }),
      );
      const tab = await connect();
      const got = track(tab);
      tab.emit('session:join', id, SLUG);
      await until(() => heldPrefs.length > 0);
      const claimed = claimRunnerTurn(id, new AbortController(), SLUG)!;
      prefs.mockResolvedValue({} as never);
      for (const release of heldPrefs) release();
      await until(() => names(got(id)).includes('stream:history'));
      expect(names(got(id))).toEqual(['stream:status', 'stream:buffer-replay', 'stream:history']);
      expect(first(got(id), 'stream:status')).toMatchObject({ active: true, historyPending: true });
      expect(texts(first(got(id), 'stream:history').messages)).toEqual(['first question', 'first answer']);
      expect(claimed.stream.sockets.size).toBe(1);
      await finalizeStream(id);
    });

    it('a conversation whose read finds nothing: historyPending, then the empty history — late, but said', async () => {
      const id = newSessionId();
      await write(id, ''); // a record with no turns
      const reads = holdReads(id);
      createHeadlessStream(id, new AbortController(), SLUG);
      const hydrating = hydrateSessionBuffer(id, SLUG);
      await until(() => reads.held.length === 1);
      const tab = await connect();
      const got = track(tab);
      tab.emit('session:join', id, SLUG);
      await until(() => names(got(id)).includes('stream:buffer-replay'));
      reads.stop();
      await hydrating;
      await until(() => names(got(id)).includes('stream:history'));
      expect(names(got(id))).toEqual(['stream:status', 'stream:buffer-replay', 'stream:history']);
      expect(first(got(id), 'stream:history').messages).toEqual([]);
      expect(first(got(id), 'stream:history').historyLoadFailed).toBeUndefined();
      await turnWrites(id);
      await finalizeStream(id);
    });

    it('a hydration that fails: the waiting screen is told, the buffer is not "none", and the next join reads again', async () => {
      const id = await recorded();
      const reads = holdReads(id);
      createHeadlessStream(id, new AbortController(), SLUG);
      const hydrating = hydrateSessionBuffer(id, SLUG);
      await until(() => reads.held.length === 1);
      const tab = await connect();
      const got = track(tab);
      tab.emit('session:join', id, SLUG);
      await until(() => names(got(id)).includes('stream:buffer-replay'));

      reads.held[0].release(new Error('EIO'));
      await hydrating;
      await until(() => names(got(id)).includes('stream:history'));
      expect(first(got(id), 'stream:history')).toMatchObject({ messages: [], historyLoadFailed: true });
      // The running turn's buffer stays — unread, never an empty conversation.
      expect(sessionBufferManager.get(id)?.unread).toBe(true);

      reads.stop();
      const again = await connect();
      const gotAgain = track(again);
      again.emit('session:join', id, SLUG);
      await until(() => names(gotAgain(id)).includes('stream:history'));
      expect(first(gotAgain(id), 'stream:status').historyPending).toBe(true);
      expect(texts(first(gotAgain(id), 'stream:history').messages)).toEqual(['first question', 'first answer']);
      expect(reads.bufferReads()).toBe(2);
      await finalizeStream(id);
    });
  });

  it('② a turn just ended, its end still reading: historyPending — the turn end brings the history', async () => {
    const id = await recorded();
    const { stream } = createHeadlessStream(id, new AbortController(), SLUG);
    stream.buffer.push({ event: 'message:chunk', data: { sessionId: id, content: 'answer' }, ts: Date.now() });
    stream.status = 'completed'; // its end is flushing the transcript
    const tab = await connect();
    const got = track(tab);
    tab.emit('session:join', id, SLUG);
    await until(() => names(got(id)).includes('stream:buffer-replay'));
    expect(names(got(id))).toEqual(['stream:status', 'stream:buffer-replay']);
    expect(first(got(id), 'stream:status').historyPending).toBe(true);

    await finalizeStream(id);
    await until(() => names(got(id)).includes('stream:complete-messages'));
    expect(texts(first(got(id), 'stream:complete-messages').messages)).toEqual(['first question', 'first answer']);
  });

  describe('④ ⑤ a turn with no hydration', () => {
    for (const provider of ['claude', 'codex'] as const) {
      it(`a new conversation (${provider}) — confirmed none: historyPending, the replay, then the empty history right behind it; nothing is read`, async () => {
        const id = newSessionId();
        const { stream } = createHeadlessStream(id, new AbortController(), SLUG);
        stream.provider = provider;
        sessionBufferManager.confirmNoHistory(id); // what spawnSessionTurn / a send with no record does
        const claudeReads = vi.spyOn(claudeTranscriptCache, 'getRecords');
        const codexReads = vi.spyOn(sessionService, 'getSessionMessages');
        const tab = await connect();
        const got = track(tab);
        tab.emit('session:join', id, SLUG);
        await until(() => names(got(id)).includes('stream:history'));
        await settle(50);
        expect(names(got(id))).toEqual(['stream:status', 'stream:buffer-replay', 'stream:history']);
        expect(first(got(id), 'stream:status')).toMatchObject({ active: true, historyPending: true, provider });
        expect(first(got(id), 'stream:history')).toMatchObject({ messages: [], provider });
        expect(claudeReads).not.toHaveBeenCalled();
        expect(codexReads).not.toHaveBeenCalled();
        stream.status = 'completed';
        sessionBufferManager.destroy(id);
      });
    }

    it('a fork\'s first turn: historyPending, then the copied turns — the running turn\'s line left out', async () => {
      const id = newSessionId();
      const { stream } = createHeadlessStream(id, new AbortController(), SLUG);
      stream.isFork = true;
      // The engine copied the source's turns (stamped when they were said), then the turn began.
      await write(id, userLine(`${id}-c1`, null, 'copied question') + assistantLine(`${id}-c2`, `${id}-c1`, 'copied answer'));
      await write(id, userLine(`${id}-t1`, `${id}-c2`, 'the fork prompt', afterStart()));
      const tab = await connect();
      const got = track(tab);
      tab.emit('session:join', id, SLUG);
      await until(() => names(got(id)).includes('stream:history'));
      expect(names(got(id))).toEqual(['stream:status', 'stream:buffer-replay', 'stream:history']);
      expect(first(got(id), 'stream:status').historyPending).toBe(true);
      expect(texts(first(got(id), 'stream:history').messages)).toEqual(['copied question', 'copied answer']);
      await finalizeStream(id);
    });
  });

  describe('progress notices (AC 10)', () => {
    it('while a join waits for a read: a notice every interval the read moved on — none while it stalls, none after it ends, none to a socket not waiting', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const id = await recorded();
      const elsewhere = await recorded();
      const reads = holdReads(id);
      const other = await connect();
      const gotOther = track(other);
      other.emit('session:join', elsewhere, SLUG);
      await until(() => names(gotOther(elsewhere)).includes('stream:status'));

      const tab = await connect();
      const got = track(tab);
      tab.emit('session:join', id, SLUG);
      await until(() => reads.held.length === 1);
      const stats = reads.held[0].stats;
      const notices = () => got(id).filter((g) => g.ev === 'session:history-progress').map((g) => g.payload);

      stats.bytesRead = 8_000_000;
      vi.advanceTimersByTime(HISTORY_PROGRESS_INTERVAL_MS);
      await until(() => notices().length === 1);
      expect(notices()[0]).toEqual({ sessionId: id, bytesRead: 8_000_000 });

      // Stalled: nothing moved — nothing is said, however long it waits.
      vi.advanceTimersByTime(HISTORY_PROGRESS_INTERVAL_MS * 3);
      await settle(50);
      expect(notices()).toHaveLength(1);

      // The on-disk copy's bytes count too.
      stats.copyBytesRead = 4_000_000;
      vi.advanceTimersByTime(HISTORY_PROGRESS_INTERVAL_MS);
      await until(() => notices().length === 2);
      expect(notices()[1]).toEqual({ sessionId: id, bytesRead: 12_000_000 });

      reads.stop();
      await until(() => names(got(id)).includes('stream:status'));
      vi.advanceTimersByTime(HISTORY_PROGRESS_INTERVAL_MS * 3);
      await settle(50);
      expect(notices()).toHaveLength(2);
      expect(gotOther(elsewhere).some((g) => g.ev === 'session:history-progress')).toBe(false);
      expect(got(id).some((g) => g.ev === 'session:history-progress' && g.payload.sessionId !== id)).toBe(false);
    });

    it('a socket that leaves mid-read hears no more', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const id = await recorded();
      const reads = holdReads(id);
      const tab = await connect();
      const got = track(tab);
      tab.emit('session:join', id, SLUG);
      await until(() => reads.held.length === 1);
      tab.emit('session:leave', id);
      await settle(100);
      reads.held[0].stats.bytesRead = 1_000;
      vi.advanceTimersByTime(HISTORY_PROGRESS_INTERVAL_MS * 2);
      await settle(50);
      expect(got(id).some((g) => g.ev === 'session:history-progress')).toBe(false);
      reads.stop();
    });

    it('Codex: a running turn\'s join hears the rollout read move on, then gets the prior turns only', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const id = newSessionId();
      const provider = sessionService.getSessionProvider.bind(sessionService);
      vi.spyOn(sessionService, 'getSessionProvider').mockImplementation(async (slug, sid) => (sid === id ? 'codex' : provider(slug, sid)));
      const { stream } = createHeadlessStream(id, new AbortController(), SLUG);
      stream.provider = 'codex';
      const prior: HistoryMessage[] = [
        { id: `${id}-u1`, type: 'user', content: 'codex question', timestamp: before() },
        { id: `${id}-a1`, type: 'assistant', content: 'codex answer', timestamp: before() },
      ];
      const running: HistoryMessage = { id: `${id}-u2`, type: 'user', content: 'the running turn', timestamp: afterStart() };
      let progress: { bytesRead: number } | undefined;
      let release!: () => void;
      vi.spyOn(sessionService, 'getSessionMessages').mockImplementation(async (_slug, sid, _opts, p) => {
        if (sid !== id) return null as never;
        progress = p;
        await new Promise<void>((resolve) => { release = resolve; });
        const messages = [...prior, running];
        return { messages, pagination: { total: messages.length, limit: 100000, offset: 0, hasMore: false } } as never;
      });
      const tab = await connect();
      const got = track(tab);
      tab.emit('session:join', id, SLUG);
      await until(() => progress !== undefined && names(got(id)).includes('stream:buffer-replay'));
      expect(first(got(id), 'stream:status')).toMatchObject({ historyPending: true, provider: 'codex' });

      progress!.bytesRead = 16_000_000;
      vi.advanceTimersByTime(HISTORY_PROGRESS_INTERVAL_MS);
      await until(() => got(id).some((g) => g.ev === 'session:history-progress'));
      expect(got(id).find((g) => g.ev === 'session:history-progress')!.payload).toEqual({ sessionId: id, bytesRead: 16_000_000 });

      release();
      await until(() => names(got(id)).includes('stream:history'));
      expect(texts(first(got(id), 'stream:history').messages)).toEqual(['codex question', 'codex answer']);
      stream.status = 'completed';
      sessionBufferManager.destroy(id);
    });
  });
});
