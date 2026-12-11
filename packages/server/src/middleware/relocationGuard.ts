/**
 * Story BS-35 (AC10): HTTP side of the relocation window.
 *
 * While a project is being relocated, requests that would write into it — or run a
 * process with its folder as the working directory — are refused with 409
 * PROJECT_RELOCATING. The ones that pass are tracked until their response ends, so a
 * move that starts meanwhile waits for them before touching the folder (RU-09.1.1 v2 #21).
 */
import type { NextFunction, Request, Response } from 'express';
import { ERROR_CODES } from '@hammoc/shared';
import { relocationGate } from '../services/projectRelocationGate.js';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function refuse(req: Request, res: Response): void {
  res.status(409).json({
    error: {
      code: ERROR_CODES.PROJECT_RELOCATING,
      message: req.t ? req.t('project.error.relocating') : 'The project is being relocated.',
    },
  });
}

/** Count the request as in flight for `slug` until its response ends (or the client leaves). */
function trackUntilDone(slug: string, res: Response): void {
  const release = relocationGate.trackRequest(slug);
  res.once('finish', release);
  res.once('close', release);
}

/**
 * Mounted at `/api/projects/:projectSlug` ahead of every project router: refuses all
 * write methods for a moving project, and its git routes whatever the method (even a
 * read spawns git in the project folder). The relocation endpoints themselves pass.
 */
export function relocationProjectRouteGuard(req: Request, res: Response, next: NextFunction): void {
  // req.path is relative to the mount point: "/relocate", "/git/status", …
  const sub = req.path;
  if (sub === '/relocate' || sub === '/relocate/plan') return next();
  if (READ_METHODS.has(req.method) && sub !== '/git' && !sub.startsWith('/git/')) return next();
  const slug = req.params.projectSlug;
  if (!slug) return next();
  if (relocationGate.blocksSlug(slug)) {
    refuse(req, res);
    return;
  }
  trackUntilDone(slug, res);
  next();
}

/** Project slugs a route outside `/api/projects` names — path, query or body. */
function namedProjects(req: Request): string[] {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const candidates = [req.params.projectSlug, req.query.projectSlug, body.projectSlug, body.targetProjectSlug];
  return [...new Set(candidates.filter((slug): slug is string => typeof slug === 'string' && slug.length > 0))];
}

function guardNamedProjects(req: Request, res: Response, next: NextFunction): void {
  const slugs = namedProjects(req);
  if (slugs.some((slug) => relocationGate.blocksSlug(slug))) {
    refuse(req, res);
    return;
  }
  for (const slug of slugs) trackUntilDone(slug, res);
  next();
}

/**
 * Route-level guard for project-scoped writes outside `/api/projects` (harness,
 * snippets). Placed AFTER the body parser so a project named in the body is seen too.
 */
export function relocationWriteGuard(req: Request, res: Response, next: NextFunction): void {
  if (READ_METHODS.has(req.method)) return next();
  guardNamedProjects(req, res, next);
}

/**
 * Route-level guard for a read that runs a process in the project folder (git and the
 * like) — refused for a moving project whatever the method, like the project router's git
 * routes (RU-09.1.1 v2 #20).
 */
export function relocationProcessGuard(req: Request, res: Response, next: NextFunction): void {
  guardNamedProjects(req, res, next);
}
