/**
 * SR-C v2 #3: the browser a REST request came from — the `X-Hammoc-Socket-Id` header the
 * client puts on every mutation — kept for the request's own async work, so a file write
 * deep inside a service can tell the file watcher which screen made it. Only that screen
 * is spared the watcher's echo; every other browser, and every write no browser made
 * (an MCP tool of another conversation, a server job), is news to all of them.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';

const origin = new AsyncLocalStorage<string | undefined>();

/** Express middleware: runs the rest of the request with its origin socket id in scope. */
export function requestOriginMiddleware(req: Request, _res: Response, next: NextFunction): void {
  const raw = req.header('x-hammoc-socket-id')?.trim();
  origin.run(raw || undefined, next);
}

/** The socket id of the browser whose request is running now, if any. */
export function currentOriginSocketId(): string | undefined {
  return origin.getStore();
}
