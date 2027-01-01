/**
 * Slow-request lines (Story 66.3 — Epic 66 decision 9).
 *
 * Every HTTP request and socket event — but the few that wait on purpose — is timed from its
 * arrival to what its client waits for: the response head, the ack (or, without one, the end
 * of the handler's work). One that took longer than {@link SLOW_REQUEST_THRESHOLD_MS} leaves
 * one WARN line starting `slow-request:` — the route's shape or the event's name (never a
 * query, body, header or argument), how it ended, the stages the watched paths marked on the
 * way (`markRequestStage` — a no-op outside a timed request), and how long the event loop stood
 * still meanwhile, with the health picture when it did (high system CPU and low process CPU is
 * CPU contention — ISSUE-178). Always on: a timing is a few numbers in an AsyncLocalStorage
 * context.
 *
 * The end is what the client waits for, not the handler's whole life: a JSON response sends its
 * head with its body, and a streamed one (MCP's SSE, a download) is timed to its start.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestHandler, Request, Response } from 'express';
import { createLogger } from './logger.js';
import { systemHealthMonitor } from './systemHealthMonitor.js';

const log = createLogger('slowRequest');

/** A request or event slower than this leaves a line. */
export const SLOW_REQUEST_THRESHOLD_MS = 300;

let thresholdMs = SLOW_REQUEST_THRESHOLD_MS;

/** Tests: another threshold (no argument — back to {@link SLOW_REQUEST_THRESHOLD_MS}). */
export function setSlowRequestThresholdForTests(ms: number = SLOW_REQUEST_THRESHOLD_MS): void {
  thresholdMs = ms;
}

interface Stage {
  ms: number;
  count?: number;
}

interface Timing {
  /** `performance.now()` at arrival. */
  started: number;
  stages: Map<string, Stage>;
  ended: boolean;
}

const current = new AsyncLocalStorage<Timing>();

function openTiming(): Timing {
  return { started: performance.now(), stages: new Map(), ended: false };
}

/**
 * Add `ms` (and `count` things) to the stage `name` of the request being timed — summed when
 * marked again. Nothing outside a timed request, or after its end.
 */
export function markRequestStage(name: string, ms: number, count?: number): void {
  const timing = current.getStore();
  if (!timing || timing.ended) return;
  const stage = timing.stages.get(name);
  if (!stage) {
    timing.stages.set(name, count === undefined ? { ms } : { ms, count });
    return;
  }
  stage.ms += ms;
  if (count !== undefined) stage.count = (stage.count ?? 0) + count;
}

/** `fn`, its time marked as the stage `name` (when it ends, failed or not). */
export async function timeRequestStage<T>(name: string, fn: () => Promise<T>, count?: number): Promise<T> {
  if (!current.getStore()) return fn();
  const started = performance.now();
  try {
    return await fn();
  } finally {
    markRequestStage(name, performance.now() - started, count);
  }
}

/** The line, when the request took long enough to say. */
function finish(timing: Timing, what: string, end: string): void {
  if (timing.ended) return;
  timing.ended = true;
  const now = performance.now();
  const total = now - timing.started;
  if (total <= thresholdMs) return;
  const stages = [...timing.stages]
    .map(([name, s]) => `${name}=${Math.round(s.ms)}${s.count === undefined ? '' : `(${s.count})`}`)
    .join(',');
  const stall = systemHealthMonitor.stallsBetween(timing.started, now);
  log.warn(
    `slow-request: ${what} ${end} total=${Math.round(total)}ms` +
      (stages ? ` stages=${stages}` : '') +
      (stall.count > 0 ? ` stall=${Math.round(stall.ms)}ms(${stall.count}) ${systemHealthMonitor.describe()}` : ' stall=0'),
  );
}

// ── HTTP ──

/**
 * The route's shape (`/api/projects/:projectSlug`) — a router's own root route is its mount path
 * (`/api/projects`, the address it is called by, not `/api/projects/`) — or the path without its
 * query when no route answered.
 */
function routeShape(req: Request): string {
  const routePath = (req.route as { path?: unknown } | undefined)?.path;
  if (typeof routePath === 'string') return routePath === '/' && req.baseUrl ? req.baseUrl : `${req.baseUrl}${routePath}`;
  return (req.originalUrl || req.url || '').split('?')[0];
}

/**
 * The first middleware: times every request — body parsing, session and auth included — to
 * the moment its response head is written (`writeHead`, which an implicit head goes through
 * too), or to the connection's close when no head was written.
 */
export function slowRequestTimer(): RequestHandler {
  return (req, res, next) => {
    const timing = openTiming();
    const what = () => `http ${req.method} ${routeShape(req)}`;
    const writeHead = res.writeHead;
    res.writeHead = function (this: Response, ...args: unknown[]) {
      finish(timing, what(), `status=${typeof args[0] === 'number' ? args[0] : this.statusCode}`);
      return (writeHead as (...a: unknown[]) => Response).apply(this, args);
    } as Response['writeHead'];
    res.once('close', () => finish(timing, what(), 'end=closed'));
    current.run(timing, next);
  };
}

// ── socket events ──

/** Socket.IO's own events — never a client's request. */
const RESERVED_SOCKET_EVENTS: ReadonlySet<string> = new Set([
  'connect',
  'connect_error',
  'disconnect',
  'disconnecting',
  'error',
  'newListener',
  'removeListener',
]);

/**
 * The socket events left untimed: each waits on purpose for something that takes as long as it
 * takes (Story 66.3 Task 0.2 read every handler) — `chat:send` a whole turn, `session:generate-summary`
 * a model's summary, `permission:mode-change` the settle pause of a widening step. Every other
 * handler answers once its own work is done (a turn or terminal it starts runs on afterwards).
 */
export const UNTIMED_SOCKET_EVENTS: ReadonlySet<string> = new Set([
  'chat:send',
  'session:generate-summary',
  'permission:mode-change',
]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Listener = (...args: any[]) => unknown;

/** The part of a socket the timing wraps. */
interface ListenerHost {
  on(event: string, listener: Listener): unknown;
  addListener(event: string, listener: Listener): unknown;
  off(event: string, listener: Listener): unknown;
  removeListener(event: string, listener: Listener): unknown;
}

/**
 * Time every handler registered on `socket` from here on — once per connection, before its
 * handlers are registered, instead of in each one. A handler is timed from the event's arrival
 * to its ack (the client waits for that), or without one to the end of the promise it returns
 * (a synchronous one at once); a throw or a rejection ends it as an error. Its `this`, return
 * value and errors stay its own — a rejection still reaches the process's unhandled-rejection
 * net. `off` finds the wrapped handler; reserved and {@link UNTIMED_SOCKET_EVENTS} events are
 * registered as they are.
 */
export function timeSocketEvents(socket: ListenerHost, untimed: ReadonlySet<string> = UNTIMED_SOCKET_EVENTS): void {
  const on = socket.on.bind(socket);
  const removeListener = socket.removeListener.bind(socket);
  /** Per event, each handler's wrappers, newest last (one handler may be added twice). */
  const wrappers = new Map<string, Map<Listener, Listener[]>>();

  const add = (event: string, handler: Listener): unknown => {
    if (typeof handler !== 'function' || RESERVED_SOCKET_EVENTS.has(event) || untimed.has(event)) return on(event, handler);
    const wrapper: Listener = function (this: unknown, ...args: unknown[]) {
      const timing = openTiming();
      const end = (how: string) => finish(timing, `socket ${event}`, `end=${how}`);
      const ack = args[args.length - 1];
      if (typeof ack === 'function') {
        args[args.length - 1] = function (this: unknown, ...answer: unknown[]) {
          end('ack');
          return (ack as Listener).apply(this, answer);
        };
      }
      let result: unknown;
      try {
        result = current.run(timing, () => handler.apply(this, args));
      } catch (err) {
        end('error');
        throw err;
      }
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        // Rethrown: the rejection stays unhandled, as without the timing.
        void (result as PromiseLike<unknown>).then(
          () => { if (typeof ack !== 'function') end('done'); },
          (err: unknown) => { end('error'); throw err; },
        );
      } else if (typeof ack !== 'function') {
        end('done');
      }
      return result;
    };
    let byHandler = wrappers.get(event);
    if (!byHandler) wrappers.set(event, (byHandler = new Map()));
    byHandler.set(handler, [...(byHandler.get(handler) ?? []), wrapper]);
    return on(event, wrapper);
  };

  const remove = (event: string, handler: Listener): unknown => {
    const byHandler = wrappers.get(event);
    const list = byHandler?.get(handler);
    if (!byHandler || !list || list.length === 0) return removeListener(event, handler);
    const wrapper = list[list.length - 1];
    if (list.length === 1) byHandler.delete(handler);
    else byHandler.set(handler, list.slice(0, -1));
    return removeListener(event, wrapper);
  };

  socket.on = function (event: string, handler: Listener) {
    add(event, handler);
    return this;
  };
  socket.addListener = socket.on;
  socket.removeListener = function (event: string, handler: Listener) {
    remove(event, handler);
    return this;
  };
  socket.off = socket.removeListener;
}
