/**
 * RU-10.1.2 v2 #18: "rewrite in the engine's format" — the one write behind the
 * notice each harness panel shows for a file the engine skips (the project
 * `.mcp.json` or a settings file with comments or trailing commas). The file's
 * comments and trailing commas are taken out and nothing else changes
 * ({@link toEngineJson}); a person confirms it first, and `expectedVersion` is
 * the content they confirmed (a file changed since is a STALE_WRITE).
 *
 * Only takes text out, so it cannot land a secret — the shared-file secret gate
 * does not apply.
 */

import {
  HARNESS_ERRORS,
  type HarnessEngineJsonNormalizeRequest,
  type HarnessEngineJsonNormalizeResponse,
  type HarnessPathRef,
} from '@hammoc/shared';
import { harnessService, assertReadVersion } from './harnessService.js';
import { normalizeProjectMcpFile } from './harnessMcpService.js';
import { parseEngineJson, toEngineJson } from '../utils/engineJson.js';

function throwMapped(code: string, message: string): never {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  throw err;
}

function settingsRefOf(req: HarnessEngineJsonNormalizeRequest): HarnessPathRef {
  if (req.target === 'user-settings') return { scope: 'user', relativePath: 'settings.json' };
  if (!req.projectSlug) throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, `projectSlug required for ${req.target}`);
  return {
    scope: 'project',
    projectSlug: req.projectSlug,
    relativePath: req.target === 'local-settings' ? 'settings.local.json' : 'settings.json',
  };
}

export async function normalizeEngineJsonFile(req: HarnessEngineJsonNormalizeRequest): Promise<HarnessEngineJsonNormalizeResponse> {
  if (req.target === 'project-mcp') {
    if (!req.projectSlug) throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, 'projectSlug required for project-mcp');
    return normalizeProjectMcpFile(req.projectSlug, req.expectedVersion);
  }
  const ref = settingsRefOf(req);
  let current: { content: string; mtime: string; version: string };
  try {
    current = await harnessService.readForEdit(ref);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code) {
      return { success: true, changed: false, mtime: '', version: '' };
    }
    throw err;
  }
  assertReadVersion(current, req.expectedVersion);
  if (parseEngineJson(current.content).ok) {
    return { success: true, changed: false, mtime: current.mtime, version: current.version };
  }
  const written = await harnessService.write(ref, {
    content: toEngineJson(current.content),
    expectedMtime: current.mtime,
    expectedVersion: current.version,
  });
  return { success: true, changed: true, mtime: written.mtime, version: written.version };
}
