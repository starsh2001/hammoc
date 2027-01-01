/**
 * Story 66.1 — the screen-resume handlers.
 *
 * - `connection:probe` answers at once (the client's round-trip check); a probe without a
 *   callback is ignored.
 * - `connection:resume-report` writes one INFO line per resume, `resume: outcome=… trigger=…
 *   device=… hidden=… verify=… connect=… resync=… attempts=… watchdog=… transport=…`
 *   (`-` for a step that did not happen; the device kind from the handshake User-Agent). A
 *   malformed report is dropped with one warn line.
 *
 * Real initializeWebSocket over a real socket.io client; the logger is captured.
 */

import { createServer, type Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { Server as SocketIOServer } from 'socket.io';
import { io as ioc, type Socket as ClientSocket } from 'socket.io-client';
import type { ResumeReport } from '@hammoc/shared';

const log = vi.hoisted(() => ({
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn(),
}));

vi.mock('../../utils/logger.js', () => ({
  createLogger: vi.fn(() => log),
  getEffectiveLogLevel: vi.fn(() => 'info'),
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

import { initializeWebSocket } from '../websocket.js';

const PHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';
const PC_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';

const settle = (ms = 120) => new Promise<void>((r) => setTimeout(r, ms));

const report = (over: Partial<ResumeReport> = {}): ResumeReport => ({
  outcome: 'verify-timeout',
  trigger: 'visibilitychange',
  hiddenMs: 120_000,
  verifyMs: null,
  connectMs: 2_500,
  resyncMs: 2_800,
  attempts: 1,
  watchdog: false,
  transport: 'websocket',
  ...over,
});

const resumeLines = (fn: typeof log.info) =>
  fn.mock.calls.map(([line]) => line).filter((line): line is string => typeof line === 'string' && line.startsWith('resume:'));

describe('Story 66.1 — screen-resume handlers', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let port: number;
  let client: ClientSocket;

  const connect = (userAgent: string) =>
    new Promise<ClientSocket>((resolve, reject) => {
      const sock = ioc(`http://localhost:${port}`, {
        transports: ['websocket'],
        forceNew: true,
        extraHeaders: { 'user-agent': userAgent },
      });
      sock.once('connect', () => resolve(sock));
      sock.once('connect_error', reject);
    });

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

  beforeEach(async () => {
    log.info.mockClear();
    log.warn.mockClear();
    client = await connect(PC_UA);
  });

  afterEach(async () => {
    if (client.connected) client.disconnect();
    await settle(50);
  });

  it('answers the round-trip check at once', async () => {
    await expect(client.timeout(2_000).emitWithAck('connection:probe')).resolves.toBeUndefined();
  });

  it('a probe without a callback is ignored — the connection stays', async () => {
    client.emit('connection:probe' as never);
    await settle();
    expect(client.connected).toBe(true);
    await expect(client.timeout(2_000).emitWithAck('connection:probe')).resolves.toBeUndefined();
  });

  it('writes one INFO line per report, every field in order — a PC', async () => {
    client.emit('connection:resume-report', report());
    await settle();

    expect(resumeLines(log.info)).toEqual([
      'resume: outcome=verify-timeout trigger=visibilitychange device=pc hidden=120000 verify=- connect=2500 resync=2800 attempts=1 watchdog=no transport=websocket',
    ]);
    expect(resumeLines(log.warn)).toEqual([]);
  });

  it('a phone, a verified resume with no hide time and no transport — dashes for what did not happen', async () => {
    const phone = await connect(PHONE_UA);
    try {
      phone.emit('connection:resume-report', report({
        outcome: 'verified', trigger: 'pageshow', hiddenMs: null, verifyMs: 84, connectMs: null, resyncMs: null,
        attempts: 0, watchdog: true, transport: null,
      }));
      await settle();
    } finally {
      phone.disconnect();
    }

    expect(resumeLines(log.info)).toEqual([
      'resume: outcome=verified trigger=pageshow device=mobile hidden=- verify=84 connect=- resync=- attempts=0 watchdog=yes transport=-',
    ]);
  });

  it('a phone hidden for days still reports (no upper bound on the durations)', async () => {
    client.emit('connection:resume-report', report({ outcome: 'already-down', hiddenMs: 3 * 24 * 60 * 60 * 1000, attempts: 40 }));
    await settle();
    expect(resumeLines(log.info)).toHaveLength(1);
    expect(resumeLines(log.info)[0]).toContain('hidden=259200000');
  });

  it.each([
    ['not an object', 'verified'],
    ['an unknown outcome', report({ outcome: 'fine' as never })],
    ['an unknown trigger', report({ trigger: 'focus' as never })],
    ['a negative duration', report({ connectMs: -1 })],
    ['a fractional count', report({ attempts: 1.5 })],
    ['a missing field', (() => { const { watchdog: _drop, ...rest } = report(); return rest; })()],
    ['an unknown transport', report({ transport: 'webtransport' as never })],
  ])('drops a malformed report (%s) with one warn line', async (_label, payload) => {
    client.emit('connection:resume-report', payload as never);
    await settle();

    expect(resumeLines(log.info)).toEqual([]);
    expect(resumeLines(log.warn)).toEqual(['resume: malformed report dropped']);
  });
});
