/**
 * RU-10.1.2 #3·#7: reads and edits of the engine's own config file, `~/.claude.json` —
 * where Claude Code keeps the user-scope MCP servers (`mcpServers`) and each project's
 * local-scope ones (`projects[<key>].mcpServers`), measured with the bundled CLI
 * (`claude mcp list / get / add -s local`).
 *
 * The engine writes the same file (start-up counters, trust answers, per-project state)
 * and shares no lock with us, so an edit here:
 *  - changes only the one key it owns (JSONC modify — every other key and its formatting stay);
 *  - runs one at a time in this process (the per-file write queue);
 *  - checks the caller's guard against the file as it is now, on every attempt — the caller
 *    guards its own section, so the engine rewriting unrelated keys is no conflict;
 *  - replaces the file atomically (a temp file beside it, then rename) with the file's mode
 *    kept — it may hold secrets (MCP server env);
 *  - re-reads just before the rename and redoes the edit on the newer text when the engine
 *    wrote in between (up to {@link PATCH_ATTEMPTS} times), instead of writing that change away;
 *  - refuses to write a result that does not read back as the intended value.
 */

import fs from 'fs/promises';
import { randomBytes } from 'crypto';
import { isDeepStrictEqual } from 'util';
import { HARNESS_ERRORS } from '@hammoc/shared';
import { withFileLock } from '../services/harnessService.js';
import { fileWatcherService } from '../services/fileWatcherService.js';
import { engineProjectKey, getEngineConfigPath } from './harnessPaths.js';
import { applyJsoncPatch, parseJsoncDocument } from './structuredEditor.js';
import { contentVersion } from './contentVersion.js';

/** How many times an edit is redone on text the engine changed underneath it. */
const PATCH_ATTEMPTS = 3;

function throwMapped(code: string, message: string, extras?: Record<string, unknown>): never {
  const err = new Error(message) as NodeJS.ErrnoException & Record<string, unknown>;
  err.code = code;
  if (extras) Object.assign(err, extras);
  throw err;
}

export interface EngineConfigRead {
  /** false = the file does not exist (mtime ''). */
  exists: boolean;
  /** The whole text as read. */
  text: string;
  mtime: string;
  /** The parsed root object (`{}` for an absent or blank file). */
  value: Record<string, unknown>;
}

/** The value at `keys` under `root`, undefined when any step is missing or not an object. */
export function valueAt(root: unknown, keys: string[]): unknown {
  let node: unknown = root;
  for (const key of keys) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

/** Content version of one section of the file — '' when the section is absent. */
export function sectionVersion(section: unknown): string {
  return section === undefined ? '' : contentVersion(JSON.stringify(section));
}

/** Read `~/.claude.json`. A file that is not a JSON object is HARNESS_PARSE_ERROR. */
export async function readEngineConfig(): Promise<EngineConfigRead> {
  const file = getEngineConfigPath();
  let text: string;
  let mtime: string;
  try {
    const handle = await fs.open(file, 'r');
    try {
      const [stat, content] = await Promise.all([handle.stat(), handle.readFile('utf8')]);
      if (!stat.isFile()) throwMapped(HARNESS_ERRORS.HARNESS_NOT_A_FILE.code, '~/.claude.json is not a regular file');
      text = content;
      mtime = stat.mtime.toISOString();
    } finally {
      await handle.close();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false, text: '', mtime: '', value: {} };
    throw err;
  }
  const doc = parseJsoncDocument(text);
  if (!doc.ok || (doc.value !== undefined && (!doc.value || typeof doc.value !== 'object' || Array.isArray(doc.value)))) {
    throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'failed to parse ~/.claude.json');
  }
  return { exists: true, text, mtime, value: (doc.value ?? {}) as Record<string, unknown> };
}

/** Rename that rides out a reader holding the target open on Windows (EPERM / EBUSY). */
async function renameOver(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') || attempt >= 5) throw err;
      await new Promise((resolve) => setTimeout(resolve, 40 * attempt));
    }
  }
}

/**
 * Set (or, with `value` undefined, delete) the value at `keys` of `~/.claude.json`.
 * `guard` runs on the file as read on every attempt and throws (STALE_WRITE) when what
 * the caller read is no longer there. Returns the file as written.
 */
export async function patchEngineConfig(
  keys: string[],
  value: unknown,
  guard?: (current: EngineConfigRead) => void,
): Promise<EngineConfigRead> {
  const file = getEngineConfigPath();
  return withFileLock(file, async () => {
    for (let attempt = 1; ; attempt++) {
      const current = await readEngineConfig();
      guard?.(current);
      const source = current.text.trim().length > 0 ? current.text : '{}\n';
      const patched = applyJsoncPatch(source, [{ path: keys, value }]);
      const check = parseJsoncDocument(patched);
      // Compared as JSON: a field set to undefined is not written, and must not fail the check.
      const intended = value === undefined ? undefined : JSON.parse(JSON.stringify(value));
      if (!check.ok || !isDeepStrictEqual(valueAt(check.value, keys), intended)) {
        throwMapped(HARNESS_ERRORS.HARNESS_WRITE_ERROR.code, 'refused to write ~/.claude.json: the edit did not read back');
      }

      if (!current.exists) {
        try {
          await fs.writeFile(file, patched, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EEXIST' && attempt < PATCH_ATTEMPTS) continue;
          if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
            throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, '~/.claude.json appeared on disk', { currentMtime: '' });
          }
          throw err;
        }
        fileWatcherService.noteLocalWrite(file);
        return readEngineConfig();
      }

      const mode = (await fs.stat(file)).mode & 0o777;
      const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        await fs.writeFile(tmp, patched, { encoding: 'utf-8', mode });
        const latest = await fs.readFile(file, 'utf-8').catch(() => null);
        if (latest !== current.text) {
          // The engine wrote in between — redo the edit on its text, never write it away.
          await fs.rm(tmp, { force: true });
          if (attempt < PATCH_ATTEMPTS) continue;
          throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, '~/.claude.json keeps changing on disk', {
            currentMtime: current.mtime,
          });
        }
        await renameOver(tmp, file);
        fileWatcherService.noteLocalWrite(file);
      } catch (err) {
        await fs.rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
      return readEngineConfig();
    }
  });
}

/** Two entries of one project under `projects`: `target`'s values stand, its lists take `source`'s too (the bundled agent-repo-move's `mergeProjectEntry`). */
function joinProjectEntries(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const out = { ...source, ...target };
  for (const key of ['allowedTools', 'enabledMcpjsonServers', 'disabledMcpjsonServers', 'mcpContextUris']) {
    if (Array.isArray(source[key]) || Array.isArray(target[key])) {
      out[key] = [...new Set([...((target[key] as unknown[]) ?? []), ...((source[key] as unknown[]) ?? [])])];
    }
  }
  if (source.mcpServers || target.mcpServers) {
    out.mcpServers = { ...(source.mcpServers as object | undefined), ...(target.mcpServers as object | undefined) };
  }
  return out;
}

/**
 * Takes what `~/.claude.json` keeps for the project at `fromRoot` (its local MCP servers, allowed
 * tools, trust answer) to `toRoot`, another spelling of that folder the engine will work under from
 * now on (RU-09.1.1 v2 verify72 new-C). The destination is written first: stopped in between,
 * nothing is lost and the next run joins the two again.
 */
export async function moveEngineProjectEntry(fromRoot: string, toRoot: string): Promise<void> {
  const from = ['projects', engineProjectKey(fromRoot)];
  const to = ['projects', engineProjectKey(toRoot)];
  if (from[1] === to[1]) return;
  const { value } = await readEngineConfig();
  const source = valueAt(value, from) as Record<string, unknown> | undefined;
  const target = valueAt(value, to) as Record<string, unknown> | undefined;
  if (source === undefined) return;
  await patchEngineConfig(to, target === undefined ? source : joinProjectEntries(target, source), (current) => {
    if (!isDeepStrictEqual(valueAt(current.value, from), source) || !isDeepStrictEqual(valueAt(current.value, to), target)) {
      throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'a project entry of ~/.claude.json changed on disk', { currentMtime: current.mtime });
    }
  });
  await patchEngineConfig(from, undefined);
}
