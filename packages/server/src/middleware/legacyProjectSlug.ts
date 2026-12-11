/**
 * RU-09.1.1 v2 #90: a project addressed by the name its records had before Hammoc named
 * folders like the engine — a 1.9.0 screen still open after the upgrade, a bookmark — is the
 * project that goes by the engine's name now. Mounted at `/api/projects` ahead of the
 * relocation guard and every project router, it writes the current name into the address, so
 * the guard, the routers and the services all see the one name the project goes by.
 */
import type { NextFunction, Request, Response } from 'express';
import { currentProjectSlug } from '../utils/legacySlugAliases.js';

/** The `/api/projects/<word>` routes that name no project. */
const PROJECT_ROUTE_WORDS = new Set(['bmad-versions', 'methodology-bundles', 'validate-path']);

export async function legacyProjectSlugRoute(req: Request, _res: Response, next: NextFunction): Promise<void> {
  // req.url is relative to the mount point: "/<slug>/sessions?…", "/validate-path", …
  const match = /^\/([^/?]+)(.*)$/s.exec(req.url);
  if (!match) return next();
  const [, encoded, rest] = match;
  if (PROJECT_ROUTE_WORDS.has(encoded) && !rest.startsWith('/')) return next();
  let slug: string;
  try {
    slug = decodeURIComponent(encoded);
  } catch {
    return next();
  }
  try {
    const current = await currentProjectSlug(slug);
    if (current !== slug) req.url = `/${encodeURIComponent(current)}${rest}`;
  } catch {
    // Unread, the address stays as it came.
  }
  next();
}
