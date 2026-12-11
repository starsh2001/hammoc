/**
 * Story 61.10: where a harness skill lives and which file inside its folder a request names —
 * moved out of the skill controller (Story 28.2) so the REST routes and the Hammoc MCP harness
 * tools resolve skills by the same code (hard constraint 4). Behavior unchanged.
 */

import path from 'path';
import fs from 'fs/promises';
import {
  HARNESS_ERRORS,
  type HarnessInstalledPluginEntry,
  type HarnessSkillSourceLocation,
  type HarnessSkillSourceScope,
} from '@hammoc/shared';
import { harnessService } from './harnessService.js';
import { assertProjectPathOnDisk, getUserHarnessRoot, resolveProjectRoot } from '../utils/harnessPaths.js';
import { isBinaryFile, getMimeType, MAX_FILE_SIZE } from '../utils/pathUtils.js';
import { SKILL_RESERVED_NAME_RE } from '../utils/harnessRequestSchemas.js';
import { loadedPluginInstallFor } from '../utils/pluginLoadedInstall.js';

export { SKILL_RESERVED_NAME_RE };

export function validateSkillName(name: string): void {
  if (SKILL_RESERVED_NAME_RE.test(name)) {
    const err = new Error('skill name contains reserved or path-traversal characters') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }
}

function throwInvalid(message: string): never {
  const err = new Error(message);
  (err as NodeJS.ErrnoException).code = 'INVALID_REQUEST';
  throw err;
}

/**
 * The install path of plugin `pluginKey` that project `projectSlug` loads — the install the skill
 * list read its skills from, so a skill opened or copied is the one shown (verify19 신규-B).
 */
async function readPluginInstallPath(pluginKey: string, projectSlug: string | undefined): Promise<string | undefined> {
  try {
    const res = await harnessService.read({
      scope: 'user',
      relativePath: 'plugins/installed_plugins.json',
    });
    const trimmed = (res.content ?? '').trim();
    if (!trimmed) return undefined;
    const parsed = JSON.parse(trimmed) as {
      plugins?: Record<string, unknown>;
    };
    const raw = parsed.plugins?.[pluginKey] as HarnessInstalledPluginEntry[] | HarnessInstalledPluginEntry | undefined;
    return (await loadedPluginInstallFor(raw, projectSlug))?.installPath;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code) {
      return undefined;
    }
    throw err;
  }
}

/** A skill's folder from its scope and name (the name screen applied first). */
export async function resolveSkillSourceLocation(input: {
  scope: HarnessSkillSourceScope;
  name: string;
  projectSlug?: string;
  pluginKey?: string;
}): Promise<HarnessSkillSourceLocation> {
  validateSkillName(input.name);
  if (input.scope === 'project') {
    if (!input.projectSlug) {
      throwInvalid('projectSlug required for scope=project');
    }
    // An unresolved project is a missing harness root (404), not a 500 (RU-10.1.2 v2 #19).
    const projectRoot = await resolveProjectRoot(input.projectSlug!);
    const absoluteRoot = path.join(projectRoot, '.claude', 'skills', input.name);
    // A project skill folder linked out of the project is not read (RU-10.1.1 #10).
    await assertProjectPathOnDisk(absoluteRoot, projectRoot);
    return {
      scope: 'project',
      absoluteRoot,
      projectSlug: input.projectSlug,
    };
  }
  if (input.scope === 'user') {
    return {
      scope: 'user',
      absoluteRoot: path.join(getUserHarnessRoot(), 'skills', input.name),
    };
  }
  // plugin
  if (!input.pluginKey) {
    throwInvalid('pluginKey required for scope=plugin');
  }
  const installPath = await readPluginInstallPath(input.pluginKey!, input.projectSlug);
  if (!installPath) {
    const err = new Error('plugin not installed') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PLUGIN_NOT_FOUND.code;
    throw err;
  }
  return {
    scope: 'plugin',
    absoluteRoot: path.join(installPath, 'skills', input.name),
    pluginKey: input.pluginKey,
  };
}

/**
 * Resolve the bundle resource path inside a skill folder, enforcing that the
 * resolved absolute path stays under the skill root. Returns the ref used to call
 * harnessService.read/write. Plugin skills are read-only (HARNESS_FORBIDDEN).
 */
export function resolveSkillBundleRef(
  source: HarnessSkillSourceLocation,
  resourcePath: string,
): { ref: { scope: 'user' | 'project'; projectSlug?: string; relativePath: string } } {
  if (source.scope === 'plugin') {
    const err = new Error('plugin scope is read-only') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_FORBIDDEN.code;
    throw err;
  }
  // Defensive normalization — Zod already filters `..` segments below but the
  // explicit guard catches anything sneaking in via URL decoding.
  const skillName = path.basename(source.absoluteRoot);
  const normalized = resourcePath.replace(/\\/g, '/');
  if (normalized.includes('..') || normalized.startsWith('/')) {
    const err = new Error('path traversal blocked') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }
  if (source.scope === 'project') {
    return {
      ref: {
        scope: 'project',
        projectSlug: source.projectSlug,
        relativePath: `skills/${skillName}/${normalized}`,
      },
    };
  }
  return {
    ref: { scope: 'user', relativePath: `skills/${skillName}/${normalized}` },
  };
}

export interface PluginSkillBundleFile {
  scope: 'plugin';
  path: string;
  content: string | null;
  isBinary: boolean;
  isTruncated: boolean;
  size: number;
  mtime: string;
  mimeType: string;
}

/** Read one file of a plugin skill's folder (read-only — direct fs, kept under the skill root). */
export async function readPluginSkillBundleFile(
  source: HarnessSkillSourceLocation,
  resourcePath: string,
): Promise<PluginSkillBundleFile> {
  const abs = path.resolve(path.join(source.absoluteRoot, resourcePath));
  const root = path.resolve(source.absoluteRoot);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    const err = new Error('path traversal blocked') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }

  const stat = await fs.stat(abs);
  if (!stat.isFile()) {
    const err = new Error('not a file') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_NOT_A_FILE.code;
    throw err;
  }
  const size = stat.size;
  const mtime = stat.mtime.toISOString();
  const mimeType = getMimeType(abs);
  const base = { scope: 'plugin' as const, path: resourcePath, size, mtime, mimeType };

  if (size > 0) {
    const binary = await isBinaryFile(abs);
    if (binary) return { ...base, content: null, isBinary: true, isTruncated: false };
  }
  if (size > MAX_FILE_SIZE) {
    const handle = await fs.open(abs, 'r');
    try {
      const buffer = Buffer.alloc(MAX_FILE_SIZE);
      await handle.read(buffer, 0, MAX_FILE_SIZE, 0);
      return { ...base, content: buffer.toString('utf-8'), isBinary: false, isTruncated: true };
    } finally {
      await handle.close();
    }
  }
  const content = await fs.readFile(abs, 'utf-8');
  return { ...base, content, isBinary: false, isTruncated: false };
}
