/**
 * Transcript retention — the user-scope `cleanupPeriodDays` key of
 * ~/.claude/settings.json.
 *
 * Claude Code's own setting: when an engine starts, it deletes chat transcripts
 * whose last activity is older than this many days (default 30). Hammoc's
 * session list reads those transcripts, so this is how long session history
 * lives. The value is written the way the output style panel writes
 * `outputStyle` — a JSONC round-trip of that one key, optimistic concurrency on
 * the file's mtime, and never a rewrite of a file that cannot be parsed (the
 * engine itself skips cleanup while a settings file is unreadable).
 *
 * Project and local settings files win for engines started in their project,
 * so the read also reports those values for the panel to point out.
 */

import path from 'path';
import fs from 'fs/promises';
import {
  HARNESS_ERRORS,
  type HarnessEngineSkippedFile,
  type HarnessPathRef,
  type HarnessTranscriptRetentionResponse,
  type HarnessTranscriptRetentionUpdateRequest,
  type HarnessTranscriptRetentionUpdateResponse,
} from '@hammoc/shared';
import { harnessService, assertReadVersion } from './harnessService.js';
import { projectService } from './projectService.js';
import { resolveHarnessPath } from '../utils/harnessPaths.js';
import { applyJsoncPatch } from '../utils/structuredEditor.js';
import { isNotAFile, parseEngineJson, skippedSettingsFile, throwEngineSkipped } from '../utils/engineJson.js';

const KEY = 'cleanupPeriodDays';
const USER_SETTINGS: HarnessPathRef = { scope: 'user', relativePath: 'settings.json' };
const PROJECT_FILES = [
  { target: 'local', relativePath: 'settings.local.json' },
  { target: 'project', relativePath: 'settings.json' },
] as const;

function throwMapped(code: string, message: string, extras?: Record<string, unknown>): never {
  const err = new Error(message) as NodeJS.ErrnoException & Record<string, unknown>;
  err.code = code;
  if (extras) Object.assign(err, extras);
  throw err;
}

/**
 * The file's full text through the edit read — `content: null` for a binary
 * (e.g. UTF-16) file, which is invalid, never an empty document a write would
 * replace (RU-10.1.2 #17).
 */
async function readFile(ref: HarnessPathRef): Promise<{ exists: boolean; content: string | null; mtime: string; version: string }> {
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

/**
 * The read the panel lists: a folder where the file goes says nothing, as the engine reads
 * it — invalid, like an unreadable file — instead of failing the panel; the write path
 * (`readFile`) still refuses it (RU-10.1.2 v2 verify25 #33).
 */
async function readListed(ref: HarnessPathRef): Promise<{ exists: boolean; content: string | null; mtime: string; version: string }> {
  try {
    return await readFile(ref);
  } catch (err) {
    if (isNotAFile(err)) return { exists: true, content: null, mtime: '', version: '' };
    throw err;
  }
}

/**
 * The file's `cleanupPeriodDays`, or `invalid` when the engine cannot parse the file —
 * read the engine's way, so a file with comments or trailing commas, which the engine
 * skips whole, is `invalid` and `engineSkipped` (RU-10.1.2 v2 #18).
 */
function daysIn(content: string | null): { invalid: boolean; engineSkipped?: boolean; days?: number } {
  if (content === null) return { invalid: true };
  const doc = parseEngineJson(content);
  if (!doc.ok) return { invalid: true, ...(doc.engineSkipped ? { engineSkipped: true } : {}) };
  const parsed = doc.value;
  if (parsed === undefined) return { invalid: false };
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { invalid: true };
  const raw = (parsed as Record<string, unknown>)[KEY];
  return { invalid: false, ...(Number.isInteger(raw) && (raw as number) >= 1 ? { days: raw as number } : {}) };
}

class HarnessTranscriptRetentionService {
  async get(projectSlug: string): Promise<HarnessTranscriptRetentionResponse> {
    await this.resolveProjectPath(projectSlug);
    const user = await readListed(USER_SETTINGS);
    const userParsed = daysIn(user.content);
    const engineSkipped: HarnessEngineSkippedFile[] = [];
    if (userParsed.engineSkipped) engineSkipped.push(await skippedSettingsFile(USER_SETTINGS, user));
    const overrides: HarnessTranscriptRetentionResponse['overrides'] = [];
    for (const file of PROJECT_FILES) {
      const ref: HarnessPathRef = { scope: 'project', projectSlug, relativePath: file.relativePath };
      const read = await readListed(ref);
      const { days, engineSkipped: skipped } = daysIn(read.content);
      if (skipped) engineSkipped.push(await skippedSettingsFile(ref, read));
      if (days !== undefined) overrides.push({ target: file.target, days });
    }
    return {
      ...(userParsed.days !== undefined ? { userDays: userParsed.days } : {}),
      mtime: user.mtime,
      version: user.version,
      userFileInvalid: userParsed.invalid,
      overrides,
      engineSkipped,
    };
  }

  /** Set (or remove, when `days` is null) the user-scope value. */
  async update(
    req: HarnessTranscriptRetentionUpdateRequest,
    projectSlug: string,
  ): Promise<HarnessTranscriptRetentionUpdateResponse> {
    await this.resolveProjectPath(projectSlug);
    const current = await readFile(USER_SETTINGS);
    if (req.expectedMtime !== undefined && req.expectedMtime !== current.mtime) {
      throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'settings file changed on disk', {
        currentMtime: current.mtime,
        currentVersion: current.version,
      });
    }
    // The content version also catches a same-mtime external write (RU-15.1 v2 #3).
    assertReadVersion(current, req.expectedVersion);
    if (req.days === null && !current.exists) {
      // Nothing to remove — never create a file just to leave it empty.
      return { success: true, mtime: '', version: '' };
    }
    if (current.content === null) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'settings file is not readable text');
    }
    // A value written into a file the engine skips would not apply (RU-10.1.2 v2 #18).
    if (current.exists && daysIn(current.content).engineSkipped) throwEngineSkipped('~/.claude/settings.json');
    // Refuses a source it cannot parse instead of rewriting the user's file.
    const patched = applyJsoncPatch(current.exists && current.content.trim() ? current.content : '{}\n', [
      { path: [KEY], value: req.days ?? undefined },
    ]);
    if (!current.exists) {
      const { absolutePath } = await resolveHarnessPath(USER_SETTINGS);
      await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    }
    // A file read as missing is created exclusively (RU-10.1.2 #16).
    const written = current.exists
      ? await harnessService.write(USER_SETTINGS, { content: patched, expectedMtime: current.mtime, expectedVersion: current.version })
      : await harnessService.write(USER_SETTINGS, { content: patched }, { exclusiveCreate: true });
    return { success: true, mtime: written.mtime, version: written.version };
  }

  private async resolveProjectPath(projectSlug: string): Promise<string> {
    if (!projectSlug) throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, 'projectSlug is required');
    try {
      return await projectService.resolveOriginalPath(projectSlug);
    } catch (err) {
      throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, `unknown project: ${(err as Error).message}`);
    }
  }
}

export const harnessTranscriptRetentionService = new HarnessTranscriptRetentionService();
export { HarnessTranscriptRetentionService };
