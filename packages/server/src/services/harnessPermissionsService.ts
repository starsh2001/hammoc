/**
 * Story 61.10: the permission rules of the Claude Code settings files — the `permissions`
 * object (`defaultMode`, `allow`, `deny`, `ask`, `additionalDirectories`,
 * `disableBypassPermissionsMode`) of the user `~/.claude/settings.json` and the project
 * `.claude/settings.json` / `.claude/settings.local.json`. In the bundled CLI (2.1.286)
 * `defaultMode` is a sub-key of `permissions`, not a top-level key.
 *
 * No screen edits these; the Hammoc MCP harness tools do, through the same pieces the
 * structured-patch route uses (`applyJsoncPatch` — comments and layout kept — then
 * `harnessService.write` with the mtime guard), in the output-style apply order: a missing
 * file starts from `{}` and its `.claude/` folder is created, and a project / local write
 * passes the shared-file secret guard. Only `['permissions', <sub-key>]` paths are written.
 */

import path from 'path';
import fs from 'fs/promises';
import { HARNESS_ERRORS, type HarnessPathRef } from '@hammoc/shared';
import { harnessService, assertReadVersion } from './harnessService.js';
import { resolveHarnessPath } from '../utils/harnessPaths.js';
import { applyJsoncPatch } from '../utils/structuredEditor.js';
import { isNotAFile, parseEngineJson, throwEngineSkipped } from '../utils/engineJson.js';
import { detectSecretsInText } from '../utils/secretHeuristic.js';
import { assertNoSecretOnShared } from '../utils/assertNoSecretOnShared.js';
import {
  PERMISSION_SETTINGS_SCOPES,
  PERMISSION_SUB_KEYS,
  type PermissionSettingsScope,
  type PermissionSubKey,
} from '../utils/harnessRequestSchemas.js';

export { PERMISSION_SETTINGS_SCOPES, PERMISSION_SUB_KEYS, type PermissionSettingsScope, type PermissionSubKey };

export interface PermissionSettingsFile {
  scope: PermissionSettingsScope;
  /** Display path (`~/.claude/settings.json`, `.claude/settings.json`, `.claude/settings.local.json`). */
  path: string;
  exists: boolean;
  mtime: string;
  /** Content version of the file's text ('' when missing / unreadable) — pass back as `expectedVersion` (RU-15.1 v2 #3). */
  version: string;
  /** The file's `permissions` object (absent when the file has none). */
  permissions?: Record<string, unknown>;
  /** The file is not valid JSONC — nothing could be read from it (a write is refused too). */
  unreadable?: boolean;
  /**
   * The file has comments or trailing commas, so the engine skips it whole: none of its
   * rules apply and a write is refused (HARNESS_ENGINE_UNREADABLE) until a person rewrites
   * it from the harness workbench (RU-10.1.2 v2 #18).
   */
  engineSkipped?: boolean;
}

const DISPLAY_PATH: Record<PermissionSettingsScope, string> = {
  user: '~/.claude/settings.json',
  project: '.claude/settings.json',
  local: '.claude/settings.local.json',
};

function settingsRef(scope: PermissionSettingsScope, projectSlug: string | undefined): HarnessPathRef {
  if (scope === 'user') return { scope: 'user', relativePath: 'settings.json' };
  return { scope: 'project', projectSlug, relativePath: scope === 'project' ? 'settings.json' : 'settings.local.json' };
}

/**
 * The file's full text through the edit read — `content: null` for a binary
 * (e.g. UTF-16) file, which is unreadable, never an empty document a write
 * would replace (RU-10.1.2 #17).
 */
async function readRaw(ref: HarnessPathRef): Promise<{ exists: boolean; content: string | null; mtime: string; version: string }> {
  try {
    const res = await harnessService.readForEdit(ref);
    return { exists: true, content: res.content, mtime: res.mtime, version: res.version };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code) return { exists: false, content: '', mtime: '', version: '' };
    if (code === HARNESS_ERRORS.HARNESS_PARSE_ERROR.code) return { exists: true, content: null, mtime: '', version: '' };
    throw err;
  }
}

function permissionsOf(content: string | null): { permissions?: Record<string, unknown>; unreadable?: boolean; engineSkipped?: boolean } {
  if (content === null) return { unreadable: true };
  // Read the engine's way — a file it skips applies none of its rules (RU-10.1.2 v2 #18).
  const doc = parseEngineJson(content);
  if (!doc.ok) return doc.engineSkipped ? { engineSkipped: true } : { unreadable: true };
  const parsed = doc.value;
  if (parsed === undefined) return {};
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { unreadable: true };
  const value = (parsed as Record<string, unknown>).permissions;
  return value && typeof value === 'object' && !Array.isArray(value) ? { permissions: value as Record<string, unknown> } : {};
}

/** One settings file's permission rules. */
export async function readPermissionSettings(scope: PermissionSettingsScope, projectSlug?: string): Promise<PermissionSettingsFile> {
  // A folder where the file goes applies no rules, as the engine reads it — unreadable,
  // not a failed read of all three files; a patch to it is still refused (RU-10.1.2 v2 verify25 #33).
  const file = await readRaw(settingsRef(scope, projectSlug)).catch((err: unknown) => {
    if (isNotAFile(err)) return { exists: true, content: null, mtime: '', version: '' };
    throw err;
  });
  return { scope, path: DISPLAY_PATH[scope], exists: file.exists, mtime: file.mtime, version: file.version, ...permissionsOf(file.content) };
}

/** The three files in precedence order of reading (user, project, local). */
export async function readAllPermissionSettings(projectSlug: string): Promise<PermissionSettingsFile[]> {
  return Promise.all(PERMISSION_SETTINGS_SCOPES.map((scope) => readPermissionSettings(scope, projectSlug)));
}

/**
 * Write the given `permissions` sub-keys of one file: each given key's value is replaced whole;
 * `null` removes that key. The file's other keys and the other sub-keys stay as they are.
 */
export async function patchPermissionSettings(req: {
  scope: PermissionSettingsScope;
  projectSlug?: string;
  permissions: Partial<Record<PermissionSubKey, unknown>>;
  expectedMtime?: string;
  /** Content version last read — refuses the patch when the text changed, even at the same mtime (RU-15.1 v2 #3). */
  expectedVersion?: string;
}): Promise<{ success: true; scope: PermissionSettingsScope; path: string; mtime: string; version: string; created: boolean; permissions?: Record<string, unknown> }> {
  const ref = settingsRef(req.scope, req.projectSlug);
  const current = await readRaw(ref);
  if (req.expectedMtime !== undefined && req.expectedMtime !== current.mtime) {
    const err = new Error('settings file changed on disk') as NodeJS.ErrnoException & { currentMtime?: string; currentVersion?: string };
    err.code = HARNESS_ERRORS.HARNESS_STALE_WRITE.code;
    err.currentMtime = current.mtime;
    err.currentVersion = current.version;
    throw err;
  }
  assertReadVersion(current, req.expectedVersion);
  const entries = Object.entries(req.permissions).filter(([, v]) => v !== undefined);
  const onlyRemovals = entries.every(([, v]) => v === null);
  if (!current.exists && onlyRemovals) {
    // Nothing to remove — never create a file just to leave it empty.
    return { success: true, scope: req.scope, path: DISPLAY_PATH[req.scope], mtime: '', version: '', created: false };
  }

  if (current.content === null) {
    const err = new Error('settings file is not readable text') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PARSE_ERROR.code;
    throw err;
  }
  // A rule written into a file the engine skips would not apply (RU-10.1.2 v2 #18).
  if (current.exists && permissionsOf(current.content).engineSkipped) throwEngineSkipped(DISPLAY_PATH[req.scope]);
  const source = current.exists && current.content.trim() ? current.content : '{}\n';
  const patched = applyJsoncPatch(
    source,
    entries.map(([key, value]) => ({ path: ['permissions', key], value: value === null ? undefined : value })),
  );

  if (ref.scope === 'project' && ref.projectSlug) {
    // The rules are not secrets, but the rest of a shared file may be.
    const secrets = detectSecretsInText(patched);
    await assertNoSecretOnShared({
      scope: 'project',
      projectSlug: ref.projectSlug,
      relativePath: `.claude/${ref.relativePath}`,
      secretDetected: secrets.matched,
      detectedAt: { lines: secrets.lines },
    });
  }

  if (!current.exists) {
    // `.claude/` itself may not exist yet in a fresh project (harnessService.write never mkdirs).
    const { absolutePath } = await resolveHarnessPath(ref);
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  }

  // A file read as missing is created exclusively — one another writer made
  // since is a STALE_WRITE, not overwritten (RU-10.1.2 #16).
  const written = current.exists
    ? await harnessService.write(ref, { content: patched, expectedMtime: current.mtime, expectedVersion: current.version })
    : await harnessService.write(ref, { content: patched }, { exclusiveCreate: true });
  return {
    success: true,
    scope: req.scope,
    path: DISPLAY_PATH[req.scope],
    mtime: written.mtime,
    version: written.version,
    created: !current.exists,
    ...permissionsOf(patched),
  };
}
