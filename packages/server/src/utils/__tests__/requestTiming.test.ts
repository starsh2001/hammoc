/**
 * Story 66.3 (AC 6): slow-request lines. An HTTP request is timed from its arrival to its
 * response head (or to its close when no head went out), a socket event to its ack (or, without
 * one, to the end of its handler's work); a slower one than the threshold leaves one WARN line
 * with the stages the watched paths marked and how long the event loop stood still meanwhile.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { Server } from 'socket.io';
import { io as ioc, type Socket as ClientSocket } from 'socket.io-client';

// The logger takes console.warn by reference when it loads: its warn channel itself is watched.
const { warnSpy } = vi.hoisted(() => ({ warnSpy: vi.fn() }));
vi.mock('../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger.js')>();
  return {
    ...actual,
    createLogger: (module: string) => ({ ...actual.createLogger(module), warn: (message: string) => warnSpy(message) }),
  };
});

import {
  markRequestStage,
  setSlowRequestThresholdForTests,
  slowRequestTimer,
  timeRequestStage,
  timeSocketEvents,
  UNTIMED_SOCKET_EVENTS,
} from '../requestTiming.js';
import { systemHealthMonitor } from '../systemHealthMonitor.js';

const THRESHOLD_MS = 100;
/** Well past the threshold. */
const SLOW_MS = 200;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Holds the event loop for `ms`. */
function block(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // busy
  }
}

function lines(): string[] {
  return warnSpy.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith('slow-request:'));
}

/** The rejections left unhandled while `fn` runs (the worker's own net set aside meanwhile). */
async function unhandledDuring(fn: () => Promise<void>): Promise<unknown[]> {
  const reasons: unknown[] = [];
  const theirs = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  const mine = (reason: unknown): void => {
    reasons.push(reason);
  };
  process.on('unhandledRejection', mine);
  try {
    await fn();
  } finally {
    process.off('unhandledRejection', mine);
    for (const listener of theirs) process.on('unhandledRejection', listener);
  }
  return reasons;
}

beforeEach(() => {
  warnSpy.mockClear();
  setSlowRequestThresholdForTests(THRESHOLD_MS);
});

afterEach(() => {
  setSlowRequestThresholdForTests();
  systemHealthMonitor.stop();
});

describe('slow-request lines — HTTP (Story 66.3, AC 6)', () => {
  function app(): express.Express {
    const app = express();
    app.use(slowRequestTimer());
    app.use((_req, _res, next) => {
      markRequestStage('auth', 3);
      setTimeout(next, 0); // an asynchronous step on the way: the stages stay with the request
    });
    const api = express.Router();
    api.get('/things/:thingId', async (_req, res) => {
      await timeRequestStage('things.read', () => sleep(SLOW_MS), 7);
      markRequestStage('things.count', 1, 2);
      markRequestStage('things.count', 1, 3);
      res.json({ ok: true });
    });
    api.get('/fast', (_req, res) => {
      res.json({ ok: true });
    });
    api.get('/stream', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: 1\n\n');
      setTimeout(() => res.end(), SLOW_MS);
    });
    api.get('/hang', () => {
      // never answers
    });
    app.use('/api', api);
    const listing = express.Router();
    listing.get('/', async (_req, res) => {
      await sleep(SLOW_MS);
      res.json({ ok: true });
    });
    app.use('/api/listing', listing);
    return app;
  }

  it('a slow JSON route: one line — method, the route\'s shape (no value, no query), status, the stages marked on the way', async () => {
    await request(app()).get('/api/things/secret-id-42?token=hush').expect(200);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatch(
      /^slow-request: http GET \/api\/things\/:thingId status=200 total=\d+ms stages=auth=3,things\.read=\d+\(7\),things\.count=2\(5\) stall=0$/,
    );
    expect(lines()[0]).not.toMatch(/secret|token|hush/);
  });

  it('a router\'s own root route reads as its mount path — the address it is called by, with or without the closing slash', async () => {
    await request(app()).get('/api/listing').expect(200);
    await request(app()).get('/api/listing/').expect(200);
    expect(lines()).toHaveLength(2);
    for (const line of lines()) {
      expect(line).toMatch(/^slow-request: http GET \/api\/listing status=200 total=\d+ms stages=auth=3 stall=0$/);
    }
  });

  it('a fast route leaves no line', async () => {
    await request(app()).get('/api/fast').expect(200);
    expect(lines()).toEqual([]);
  });

  it('a stream is timed to its head: no line however long it flows', async () => {
    const res = await request(app()).get('/api/stream').expect(200);
    expect(res.text).toContain('data: 1');
    expect(lines()).toEqual([]);
  });

  it('a request cut off before any head: timed to its close', async () => {
    const server = app().listen(0, '127.0.0.1');
    try {
      await new Promise((resolve) => server.once('listening', resolve));
      const { port } = server.address() as AddressInfo;
      const req = http.get({ host: '127.0.0.1', port, path: '/api/hang?token=hush' });
      req.on('error', () => {});
      await sleep(SLOW_MS);
      req.destroy();
      await vi.waitFor(() => expect(lines()).toHaveLength(1));
      expect(lines()[0]).toMatch(/^slow-request: http GET \/api\/hang end=closed total=\d+ms stages=auth=3 stall=0$/);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('outside a timed request a stage is nothing, and a timed step just runs', async () => {
    expect(() => markRequestStage('nowhere', 5)).not.toThrow();
    expect(await timeRequestStage('nowhere', async () => 'ran')).toBe('ran');
    expect(lines()).toEqual([]);
  });
});

describe('slow-request lines — socket events on a real Socket.IO server (Story 66.3, AC 6)', () => {
  let io: Server;
  let client: ClientSocket;
  let offCalls = 0;

  beforeAll(async () => {
    const httpServer = http.createServer();
    io = new Server(httpServer);
    io.on('connection', (socket) => {
      timeSocketEvents(socket);
      socket.on('slow:ack', async (_payload: unknown, ack: (answer: unknown) => void) => {
        await sleep(SLOW_MS);
        ack({ ok: true });
      });
      socket.on('slow:done', async () => {
        await sleep(SLOW_MS);
        markRequestStage('work', 5);
      });
      socket.on('fast', (ack: (answer: unknown) => void) => ack('pong'));
      const removed = (): void => {
        offCalls++;
      };
      socket.on('removed', removed);
      socket.off('removed', removed);
      for (const event of UNTIMED_SOCKET_EVENTS) {
        socket.on(event, async (...args: unknown[]) => {
          await sleep(SLOW_MS);
          const ack = args[args.length - 1];
          if (typeof ack === 'function') ack('late');
        });
      }
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const { port } = httpServer.address() as AddressInfo;
    client = ioc(`http://127.0.0.1:${port}`, { transports: ['websocket'], forceNew: true });
    await new Promise<void>((resolve, reject) => {
      client.once('connect', () => resolve());
      client.once('connect_error', reject);
    });
  });

  afterAll(async () => {
    client?.close();
    await new Promise((resolve) => (io ? io.close(resolve) : resolve(undefined)));
  });

  it('a slow handler with an ack: timed to the ack, end=ack, nothing of the payload', async () => {
    expect(await client.emitWithAck('slow:ack', { secret: 'hush' })).toEqual({ ok: true });
    await vi.waitFor(() => expect(lines()).toHaveLength(1));
    expect(lines()[0]).toMatch(/^slow-request: socket slow:ack end=ack total=\d+ms stall=0$/);
    expect(lines()[0]).not.toMatch(/secret|hush/);
  });

  it('a slow asynchronous handler without an ack: timed to the end of its work, end=done, with its stages', async () => {
    client.emit('slow:done');
    await vi.waitFor(() => expect(lines()).toHaveLength(1));
    expect(lines()[0]).toMatch(/^slow-request: socket slow:done end=done total=\d+ms stages=work=5 stall=0$/);
  });

  it('a fast handler leaves no line; a handler taken off with `off` is not called', async () => {
    client.emit('removed');
    expect(await client.emitWithAck('fast')).toBe('pong');
    expect(offCalls).toBe(0);
    expect(lines()).toEqual([]);
  });

  it('the events that wait on purpose leave no line', async () => {
    for (const event of UNTIMED_SOCKET_EVENTS) expect(await client.emitWithAck(event, {})).toBe('late');
    expect(lines()).toEqual([]);
  });
});

describe('slow-request lines — handlers that fail, reserved events (Story 66.3, AC 6)', () => {
  it('a slow handler that throws: end=error, and the error reaches the emitter as without the timing', () => {
    const host = new EventEmitter();
    timeSocketEvents(host);
    const boom = new Error('boom');
    host.on('fails', () => {
      block(SLOW_MS);
      throw boom;
    });
    expect(() => host.emit('fails', { secret: 'hush' })).toThrow(boom);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatch(/^slow-request: socket fails end=error total=\d+ms stall=0$/);
  });

  it('a slow handler that rejects: end=error, and the rejection still reaches the process\'s net', async () => {
    const host = new EventEmitter();
    timeSocketEvents(host);
    const late = new Error('late');
    host.on('rejects', async () => {
      await sleep(SLOW_MS);
      throw late;
    });
    const reasons = await unhandledDuring(async () => {
      host.emit('rejects');
      await vi.waitFor(() => expect(lines()).toHaveLength(1));
      await sleep(20);
    });
    expect(lines()[0]).toMatch(/^slow-request: socket rejects end=error total=\d+ms stall=0$/);
    expect(reasons).toEqual([late]);
  });

  it('Socket.IO\'s own events are not timed', () => {
    const host = new EventEmitter();
    timeSocketEvents(host);
    host.on('disconnect', () => block(SLOW_MS));
    host.emit('disconnect');
    expect(lines()).toEqual([]);
  });
});

describe('slow-request lines — the event loop standing still (Story 66.3, AC 6)', () => {
  it('a handler holding the loop past the stall tick: stall>0 and the health picture', () => {
    systemHealthMonitor.start();
    const host = new EventEmitter();
    timeSocketEvents(host);
    host.on('holds', () => block(SLOW_MS + 150));
    host.emit('holds');
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatch(/^slow-request: socket holds end=done total=\d+ms stall=\d+ms\(1\) health\[.*\]$/);
    expect(Number(/stall=(\d+)ms/.exec(lines()[0])![1])).toBeGreaterThan(0);
  });

  it('a slow handler that leaves the loop free: stall=0 and no health picture', async () => {
    systemHealthMonitor.start();
    const host = new EventEmitter();
    timeSocketEvents(host);
    host.on('waits', async () => {
      await sleep(SLOW_MS);
    });
    host.emit('waits');
    await vi.waitFor(() => expect(lines()).toHaveLength(1));
    expect(lines()[0]).toMatch(/^slow-request: socket waits end=done total=\d+ms stall=0$/);
  });
});
