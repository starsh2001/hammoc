/**
 * Script asset service (Story 54.2) — saved HammocScript files as named
 * project assets, kept OUTSIDE services/scriptRunner/ (the runner only ever
 * receives the resolver function the product wiring builds from here).
 *
 *   <projectRoot>/.hammoc-scripts/<name>.hm.js
 *
 *  · storage (SM Decision 1): a directory of its own — NOT under `.hammoc/`,
 *    which projects commonly git-ignore (settings, uploads, history live
 *    there). Hammoc never writes the user's .gitignore; the scripts are
 *    tracked unless the user excludes them.
 *  · names (SM Decision 2): the file stem, `^[A-Za-z0-9][A-Za-z0-9_-]*$` —
 *    no dot, no separator, so a name can never leave the directory. Lookup is
 *    an exact, case-SENSITIVE match over the directory listing (a
 *    case-insensitive filesystem must not open `foo.hm.js` for `run('Foo')`);
 *    creation refuses a name that differs from an existing one only by case.
 *  · the ONE name→file rule is `findScriptFile` — the runner resolver and the
 *    CRUD reads both go through it.
 *  · parameter declaration (SM Decision 4): a leading `/* @hammoc-params {…} *\/`
 *    block comment holding JSON — read statically, never enforced at run time.
 *
 * Errors follow the snippet service idiom: an Error carrying a HARNESS_ERRORS
 * code, so the REST layer (54.3) reuses the existing code→HTTP mapping.
 */
import { constants as fsConstants, readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { HARNESS_ERRORS } from '@hammoc/shared';
import { contentVersion, isStaleWrite, type ExpectedVersion } from '../utils/contentVersion.js';
import {
  sharedScriptRunnerRegistry,
  type InstanceDescriptor,
  type ScriptRunnerRegistry,
} from './scriptRunner/scriptRunnerRegistry.js';

/** Storage directory, relative to the project root (SM Decision 1). */
export const SCRIPTS_DIR = '.hammoc-scripts';
export const SCRIPT_FILE_SUFFIX = '.hm.js';
/** Script name = file stem (SM Decision 2). */
export const SCRIPT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const PARAMS_MARKER = '@hammoc-params';
const PARAM_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const PARAM_TYPES = ['string', 'number', 'boolean', 'json'] as const;
const PARAM_KEYS = new Set(['type', 'description', 'required', 'default']);

export type ScriptParamType = (typeof PARAM_TYPES)[number];

export interface ScriptParamDecl {
  type: ScriptParamType;
  description?: string;
  required?: boolean;
  /** Plain JSON value of the declared type. */
  default?: unknown;
}

export type ScriptParams = Record<string, ScriptParamDecl>;

/** A declaration parse — never throws: one bad header must not break a listing. */
export type ScriptParamsParse = { params: ScriptParams } | { paramsError: string };

/** `version` = the content's version token (utils/contentVersion — RU-15.1 v2 #3). */
export type ScriptAssetEntry = { name: string; size: number; mtime: string; version: string } & ScriptParamsParse;

export type ScriptAssetRead = { name: string; source: string; mtime: string; version: string } & ScriptParamsParse;

/** An unfinished instance built from the deleted asset — notice material, not a veto. */
export type AffectedInstance = Pick<
  InstanceDescriptor,
  'instanceId' | 'displayName' | 'state' | 'parentInstanceId' | 'rootInstanceId'
>;

export function getScriptsDir(projectRoot: string): string {
  return path.join(projectRoot, SCRIPTS_DIR);
}

export function isValidScriptName(name: unknown): name is string {
  return typeof name === 'string' && SCRIPT_NAME_RE.test(name);
}

function throwMapped(code: string, message: string, extras?: Record<string, unknown>): never {
  const err = new Error(message) as NodeJS.ErrnoException & Record<string, unknown>;
  err.code = code;
  if (extras) Object.assign(err, extras);
  throw err;
}

function assertName(name: string): void {
  if (!isValidScriptName(name)) {
    throwMapped(HARNESS_ERRORS.HARNESS_PATH_DENIED.code, `invalid script name: ${JSON.stringify(name)}`);
  }
}

/**
 * The single name→file rule: the absolute path of `<name>.hm.js` when the
 * name passes the rule and the directory lists EXACTLY that entry as a
 * regular file; undefined otherwise (missing directory and I/O errors
 * included). Synchronous — the runner's resolver is.
 */
function findScriptFile(projectRoot: string, name: string): string | undefined {
  if (!isValidScriptName(name)) return undefined;
  const fileName = `${name}${SCRIPT_FILE_SUFFIX}`;
  try {
    const dir = getScriptsDir(projectRoot);
    const entry = readdirSync(dir, { withFileTypes: true }).find((e) => e.name === fileName);
    return entry?.isFile() ? path.join(dir, fileName) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Name → source for the runner (Story 54.2 Task 1.2). NEVER throws: the
 * not-started child's reattach is `resolveScript(name) ?? initialSource`, and
 * a throwing resolver would skip that fallback. undefined surfaces as the
 * runner's UNKNOWN_SCRIPT_NAME.
 */
export function resolveScriptSource(projectRoot: string, name: string): string | undefined {
  const file = findScriptFile(projectRoot, name);
  if (file === undefined) return undefined;
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function checkParamDecl(name: string, decl: unknown): string | undefined {
  if (!PARAM_NAME_RE.test(name)) return `invalid parameter name ${JSON.stringify(name)}`;
  if (typeof decl !== 'object' || decl === null || Array.isArray(decl)) {
    return `parameter ${name}: declaration must be an object`;
  }
  const record = decl as Record<string, unknown>;
  const unknownKey = Object.keys(record).find((key) => !PARAM_KEYS.has(key));
  if (unknownKey !== undefined) return `parameter ${name}: unknown key ${JSON.stringify(unknownKey)}`;
  const type = record.type;
  if (!PARAM_TYPES.includes(type as ScriptParamType)) {
    return `parameter ${name}: type must be one of ${PARAM_TYPES.join(', ')}`;
  }
  if (record.description !== undefined && typeof record.description !== 'string') {
    return `parameter ${name}: description must be a string`;
  }
  if (record.required !== undefined && typeof record.required !== 'boolean') {
    return `parameter ${name}: required must be a boolean`;
  }
  if (record.default !== undefined && type !== 'json' && typeof record.default !== type) {
    return `parameter ${name}: default must be a ${type as string}`;
  }
  return undefined;
}

/**
 * Read the parameter declaration (SM Decision 4): when the source's first
 * token (after whitespace) is a block comment opening with `@hammoc-params`,
 * the rest of that comment is a JSON object of parameter declarations. No
 * such comment = no parameters. Never throws.
 */
export function parseScriptParams(source: string): ScriptParamsParse {
  const text = source.trimStart(); // also drops a BOM (U+FEFF is JS whitespace)
  if (!text.startsWith('/*')) return { params: {} };
  const end = text.indexOf('*/', 2);
  const body = (end === -1 ? text.slice(2) : text.slice(2, end)).trimStart();
  if (!body.startsWith(PARAMS_MARKER)) return { params: {} };
  if (end === -1) return { paramsError: 'unterminated @hammoc-params comment' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(PARAMS_MARKER.length));
  } catch (err) {
    return { paramsError: `@hammoc-params is not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { paramsError: '@hammoc-params must be a JSON object' };
  }
  for (const [name, decl] of Object.entries(parsed)) {
    const problem = checkParamDecl(name, decl);
    if (problem !== undefined) return { paramsError: problem };
  }
  return { params: parsed as ScriptParams };
}

/** Saved scripts of the project; files outside the name rule are ignored. */
export async function listScripts(projectRoot: string): Promise<ScriptAssetEntry[]> {
  const dir = getScriptsDir(projectRoot);
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: ScriptAssetEntry[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(SCRIPT_FILE_SUFFIX)) continue;
    const name = entry.name.slice(0, -SCRIPT_FILE_SUFFIX.length);
    if (!isValidScriptName(name)) continue;
    try {
      const file = path.join(dir, entry.name);
      // One handle per entry (RU-15 #5 follow-up) — size/mtime and the
      // parsed declaration must come from the same file generation.
      const handle = await fs.open(file, 'r');
      try {
        const [stat, bytes] = await Promise.all([handle.stat(), handle.readFile()]);
        const source = bytes.toString('utf8');
        out.push({ name, size: stat.size, mtime: stat.mtime.toISOString(), version: contentVersion(bytes), ...parseScriptParams(source) });
      } finally {
        await handle.close();
      }
    } catch {
      // vanished or unreadable between listing and read — skip
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Per-target write serialization (RU-15 #4): the update path's mtime check
 * and its rename are separate awaits, so two concurrent saves that both read
 * the same mtime would BOTH pass the STALE_WRITE guard and the later rename
 * silently swallowed the earlier one. One server process owns the directory,
 * so an in-process chain per target file closes the window: the second save
 * runs after the first's rename and its stat sees the new mtime. Delete
 * shares the lock — the same check-then-act root (unlink after a concurrent
 * update's existence check would resurrect the file).
 * Keys are lowercased: over-serializing two case-variants is harmless and
 * matches the case-insensitive create rule.
 */
const targetLocks = new Map<string, Promise<unknown>>();

async function withTargetLock<T>(target: string, fn: () => Promise<T>): Promise<T> {
  const key = target.toLowerCase();
  const prev = targetLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  targetLocks.set(key, next);
  try {
    return await next;
  } finally {
    if (targetLocks.get(key) === next) targetLocks.delete(key);
  }
}

/** A file that vanished between the name lookup and the I/O (a concurrent
 * delete) is the same defined not-found, never a raw ENOENT (54.2 QA
 * REL-002, closed in 54.3). */
async function orNotFound<T>(name: string, io: () => Promise<T>): Promise<T> {
  try {
    return await io();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throwMapped(HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code, `script not found: ${name}`);
    }
    throw err;
  }
}

export async function readScript(projectRoot: string, name: string): Promise<ScriptAssetRead> {
  assertName(name);
  const file = findScriptFile(projectRoot, name);
  if (file === undefined) throwMapped(HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code, `script not found: ${name}`);
  // One file handle for both reads (RU-15 #5): two path-based operations can
  // straddle a concurrent atomic replace and pair the OLD source with the NEW
  // mtime — that pair passes the next save's STALE_WRITE guard and swallows
  // the other writer's change. A handle pins one file generation for both.
  const [stat, bytes] = await orNotFound(name, () => readGeneration(file));
  const source = bytes.toString('utf8');
  return { name, source, mtime: stat.mtime.toISOString(), version: contentVersion(bytes), ...parseScriptParams(source) };
}

/** One file generation's stat and bytes, through one handle. */
async function readGeneration(file: string): Promise<[import('node:fs').Stats, Buffer]> {
  const handle = await fs.open(file, 'r');
  try {
    return await Promise.all([handle.stat(), handle.readFile()]);
  } finally {
    await handle.close();
  }
}

export interface SaveScriptOptions extends ExpectedVersion {
  /** create = the name must be free (case-insensitively); update = it must exist.
   * update only — `expectedMtime` / `expectedVersion`: what the caller last
   * read (STALE_WRITE guard; the version also catches a same-mtime write). */
  mode: 'create' | 'update';
}

/**
 * Create or update a script. The write is a temp file in the same directory,
 * then rename (update) or an exclusive hard link (create — placeExclusively),
 * so the resolver sees the old or the new source, never half of one — the
 * placeExclusively copy fallback excepted (not atomic). The temp name does
 * not end in `.hm.js`, so it is never resolved or listed. Returns the new
 * mtime and content version.
 */
export async function saveScript(
  projectRoot: string,
  name: string,
  source: string,
  opts: SaveScriptOptions,
): Promise<{ mtime: string; version: string }> {
  assertName(name);
  const dir = getScriptsDir(projectRoot);
  const fileName = `${name}${SCRIPT_FILE_SUFFIX}`;
  const target = path.join(dir, fileName);
  return withTargetLock(target, async () => {
    if (opts.mode === 'create') {
      let names: string[] = [];
      try {
        names = await fs.readdir(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      const clash = names.find((n) => n.toLowerCase() === fileName.toLowerCase());
      if (clash !== undefined) {
        throwMapped(HARNESS_ERRORS.HARNESS_FILE_EXISTS.code, `script already exists: ${clash.slice(0, -SCRIPT_FILE_SUFFIX.length)}`);
      }
      await fs.mkdir(dir, { recursive: true });
    } else {
      if (findScriptFile(projectRoot, name) === undefined) {
        throwMapped(HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code, `script not found: ${name}`);
      }
      await assertUnchangedSince(target, name, opts);
    }
    const temp = path.join(dir, `.${name}.${randomUUID()}.tmp`);
    let mtime: string;
    try {
      await fs.writeFile(temp, source, 'utf8');
      // The written file's own mtime (RU-15.1 v2 #3): a rename keeps it, while
      // a path stat after the rename could return a later external write's
      // mtime as ours — and the next save would then overwrite that write.
      mtime = (await fs.stat(temp)).mtime.toISOString();
      if (opts.mode === 'create') {
        // A copy has its own mtime — only the hard link shares the temp's.
        if ((await placeExclusively(temp, target, name)) === 'copied') mtime = (await fs.stat(target)).mtime.toISOString();
      } else {
        // Checked again right before the replace (RU-15.1 v2 #3): an external
        // editor's write during the temp write is refused, not overwritten.
        // An editor writing between this check and the rename cannot be
        // excluded — it shares no lock with this process.
        await assertUnchangedSince(target, name, opts);
        await fs.rename(temp, target);
      }
    } finally {
      await fs.rm(temp, { force: true }).catch(() => undefined);
    }
    return { mtime, version: contentVersion(source) };
  });
}

/** STALE_WRITE unless the target is still the file the caller last read —
 * same mtime and, when the caller names it, same content (RU-15.1 v2 #3). */
async function assertUnchangedSince(target: string, name: string, expected: ExpectedVersion): Promise<void> {
  if (expected.expectedMtime === undefined && expected.expectedVersion === undefined) return;
  const [stat, bytes] = await orNotFound(name, () => readGeneration(target));
  const currentMtime = stat.mtime.toISOString();
  if (isStaleWrite({ mtime: currentMtime, content: bytes }, expected)) {
    throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'script changed on disk', { currentMtime, currentVersion: contentVersion(bytes) });
  }
}

/**
 * Create-mode placement (54.2 QA REL-001, closed in 54.3): the name check
 * above and the placement are not one step, so two concurrent creates could
 * both pass the check and the later rename silently replaced the first
 * script. A hard link of the finished temp file refuses an existing target
 * atomically (EEXIST) and still publishes a complete file. Filesystems
 * without hard links fall back to an exclusive copy (refuses an existing
 * target; the content appears as it is copied).
 */
async function placeExclusively(temp: string, target: string, name: string): Promise<'linked' | 'copied'> {
  try {
    await fs.link(temp, target);
    return 'linked';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throwMapped(HARNESS_ERRORS.HARNESS_FILE_EXISTS.code, `script already exists: ${name}`);
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EXDEV' && code !== 'ENOSYS') throw err;
    try {
      await fs.copyFile(temp, target, fsConstants.COPYFILE_EXCL);
    } catch (copyErr) {
      if ((copyErr as NodeJS.ErrnoException).code === 'EEXIST') {
        throwMapped(HARNESS_ERRORS.HARNESS_FILE_EXISTS.code, `script already exists: ${name}`);
      }
      throw copyErr;
    }
    return 'copied';
  }
}

/**
 * Delete a script. Never blocked by instances: the unfinished instances
 * created from this asset come back as notice material (SM Decision 6) — the
 * wording of their fate is the contract's relationship table (54.3 renders).
 */
export async function deleteScript(
  projectRoot: string,
  projectSlug: string,
  name: string,
  registry: ScriptRunnerRegistry = sharedScriptRunnerRegistry,
): Promise<{ affectedInstances: AffectedInstance[] }> {
  assertName(name);
  await withTargetLock(path.join(getScriptsDir(projectRoot), `${name}${SCRIPT_FILE_SUFFIX}`), async () => {
    const file = findScriptFile(projectRoot, name);
    if (file === undefined) throwMapped(HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code, `script not found: ${name}`);
    await orNotFound(name, () => fs.unlink(file));
  });
  const affectedInstances = registry
    .list(projectSlug)
    .filter((d) => d.scriptName === name && d.state !== 'completed' && d.state !== 'aborted')
    .map(({ instanceId, displayName, state, parentInstanceId, rootInstanceId }) => ({
      instanceId,
      displayName,
      state,
      ...(parentInstanceId !== undefined ? { parentInstanceId } : {}),
      ...(rootInstanceId !== undefined ? { rootInstanceId } : {}),
    }));
  return { affectedInstances };
}
