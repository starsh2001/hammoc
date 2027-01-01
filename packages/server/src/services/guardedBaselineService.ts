/**
 * Story 62.2 (Epic 62): the baseline that keeps hand edits of a project's Hammoc files from
 * being used before a person accepts them.
 *
 * Three files inside a project can widen what its conversations may do or run code outside
 * the sandbox: the protected fields of `.hammoc/settings.json`, the per-conversation
 * permission memory `.hammoc/session-permissions.json`, and the context-builder manifest
 * `.hammoc/context-builder.json`. A conversation can edit them with its ordinary file tools.
 * The files stay where they are (owner decision, Story 62.1); what changes is that Hammoc
 * keeps the LAST ACCEPTED value of each one outside the project, in
 * `~/.hammoc/guarded/<projectSlug>/`, where the project's conversations cannot reach:
 *
 *   settings.json             accepted protected fields + per-field change waiting for a person
 *   session-permissions.json  accepted mode per conversation + per-conversation waiting change
 *   context-builder.json      accepted manifest (the only one the shared runner reads) + waiting
 *
 * The fingerprint of a value is its canonical JSON (sorted keys), computed when judging —
 * no hash is stored, the accepted value itself is the reference. A file whose value differs
 * from the accepted one was changed outside Hammoc's own saves: the accepted value stays in
 * use and the file's value is kept here as a waiting change until a person accepts or
 * discards it on the screen that shows it (Epic 62 decision 3).
 *
 * No baseline folder at all (an existing project, the first run) → every target's current
 * file is adopted in ONE step (temp folder + rename), silently. A folder with one target's
 * record missing is NOT adopted — that record reads as "nothing accepted", so the file's
 * value waits (a script-less project cannot gain one by a later silent adoption). A record
 * that cannot be read or is broken is not "nothing accepted" either: it is left untouched
 * and the project runs on the narrower values until it is restored (RU-09.1.1 v2 #7).
 *
 * The folder name is a slug, and a slug folds `_` `.` and spaces into `-`, so `…/my_app` and
 * `…/my-app` share one folder. `owner.json` names the path the folder belongs to, judged by
 * the rule the three slug-named records share (`slugRecordAside`): a folder of another path of
 * the same slug (one left by an unregistered project) is set aside and this path adopts its
 * own files — it never runs on another project's accepted values (RU-09.1.1 v2 #33). A folder
 * renamed here from another slug is a moved project's own only when the move tool's journal
 * took its owner here. A folder from before owner records is claimed by the first path that
 * reads it. The same first read settles the project's methodology archive and turned-off
 * local items at the slug, so a later move of the folder carries only its own (verify20 new-A).
 *
 * No residence check anywhere: the representative's residence is an ordinary project and
 * takes the same path (Epic 62 decision 6).
 */

import fs from 'fs/promises';
import path from 'path';
import {
  PROTECTED_PROJECT_SETTINGS_KEYS,
  type ContextBuilderManifest,
  type ProtectedProjectSettingsKey,
} from '@hammoc/shared';
import { getHammocHomeRoot, localBackupDir, removeEmptyLocalBackup, resolveMethodologyArchiveRoot } from '../utils/harnessPaths.js';
import { relocationGate } from './projectRelocationGate.js';
import { claudeEnginePath, encodeClaudeProjectSlug, isValidProjectSlugShape, projectSlugKey } from '../utils/claudeProjectSlug.js';
import { sameEntry, samePath } from '../utils/pathContainment.js';
import {
  SLUG_RECORD_OWNER_FILE,
  judgeSlugRecord,
  markSlugRecordOwner,
  reclaimSlugRecord,
  relocateSlugRecordOwner,
  removeSlugRecords,
  serializeSlugRecord,
  setAsideSlugRecord,
  setAsideBeforeRetry,
  setAsideSlugRecordForArrival,
  settleSlugRecord,
  slugRecordHold,
  slugRecordNames,
  slugRecordOwnedBy,
  supersedeSlugRecords,
  writeSlugRecordOwner,
} from '../utils/slugRecordAside.js';
import { normalizeContextBuilderManifest } from '../utils/contextBuilderManifest.js';
import { markNotReusable } from '../utils/readScope.js';
import type { UnfinishedMove } from './agentRepoMoveBundle.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('guardedBaseline');

/** `~/.hammoc/guarded` — one folder per project slug (backed up, moved by agent-repo-move). */
export const GUARDED_DIR_NAME = 'guarded';

/** The three slug-named records of a path, in the order `recordDirsFor` lists their folders. */
export const SLUG_RECORD_KINDS = ['guarded', 'methodology-archive', 'local-disabled'] as const;
export type SlugRecordKind = (typeof SLUG_RECORD_KINDS)[number];

export type GuardedTarget = 'settings' | 'session-permissions' | 'context-builder';

const TARGET_FILES: Record<GuardedTarget, string> = {
  settings: 'settings.json',
  'session-permissions': 'session-permissions.json',
  'context-builder': 'context-builder.json',
};

/** `{ version: 1, path }` — the resolved project path a baseline folder belongs to. */
export const OWNER_FILE = SLUG_RECORD_OWNER_FILE;

/** A value found in the project file that differs from the accepted one. */
export interface PendingChange<T> {
  /** `null` = the field / entry / file was removed. */
  value: T | null;
  detectedAt: string;
  /**
   * The file held this value when last judged. Cleared by a Hammoc save that writes the
   * accepted value over it (decision 5 ⑴ — the change keeps waiting); kept set, the file
   * showing the accepted value again means the outside undid its own edit and nothing is
   * left to ask (RU-09.1.1 v2 #89). Absent in records written before = "overwritten".
   */
  inFile?: true;
}

/** A waiting change once a Hammoc save has written the accepted value over it in the file. */
export function overwrittenInFile<T>(change: PendingChange<T>): PendingChange<T> {
  return { value: change.value, detectedAt: change.detectedAt };
}

export interface SettingsRecord {
  version: 1;
  /** Accepted protected fields; an absent key = nothing accepted (the global default). */
  accepted: Partial<Record<ProtectedProjectSettingsKey, unknown>>;
  pending: Partial<Record<ProtectedProjectSettingsKey, PendingChange<unknown>>>;
}

export interface SessionPermissionsRecord {
  version: 1;
  /** Accepted mode per conversation id. */
  accepted: Record<string, string>;
  pending: Record<string, PendingChange<string>>;
}

export interface ManifestRecord {
  version: 1;
  /** Accepted manifest; `null` = none (the default, disabled manifest). */
  accepted: ContextBuilderManifest | null;
  pending: PendingChange<ContextBuilderManifest> | null;
}

interface RecordByTarget {
  settings: SettingsRecord;
  'session-permissions': SessionPermissionsRecord;
  'context-builder': ManifestRecord;
}

/** Sorted-key JSON — the fingerprint two values are compared by. `undefined` reads as null. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value ?? null));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = sortKeys(v);
    }
    return out;
  }
  return value;
}

export function sameValue(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/** Error code of an answer whose shown value is no longer the one waiting (HTTP 409). */
export const EXTERNAL_CHANGE_STALE = 'EXTERNAL_CHANGE_STALE';

/**
 * A person's accept / discard names the waiting value their screen showed. When the file
 * changed again since (a conversation rewrote it between display and click), the answer is
 * refused — accepting it would accept a value nobody saw (Epic 62 hard constraint 2).
 */
export function externalChangeStaleError(): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error('the waiting change differs from the one shown');
  err.code = EXTERNAL_CHANGE_STALE;
  return err;
}

/** The protected fields of a parsed settings file; absent and `null` both mean "not set". */
export function pickProtectedSettings(raw: unknown): Partial<Record<ProtectedProjectSettingsKey, unknown>> {
  const out: Partial<Record<ProtectedProjectSettingsKey, unknown>> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const key of PROTECTED_PROJECT_SETTINGS_KEYS) {
    const v = (raw as Record<string, unknown>)[key];
    if (v !== undefined && v !== null) out[key] = v;
  }
  return out;
}

/** The string-valued entries of a parsed session-permissions file. */
export function pickSessionPermissions(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, mode] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof mode === 'string') out[id] = mode;
  }
  return out;
}

/**
 * The manifest a file holds, normalized; `null` = no file. A file that is not valid JSON
 * has no readable manifest — `undefined`, so no judgment is made on it (the screen reports
 * the parse error; the accepted manifest keeps running).
 */
export function manifestFromText(text: string | null): ContextBuilderManifest | null | undefined {
  if (text === null) return null;
  try {
    return normalizeContextBuilderManifest(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/** Compare manifests with "none" read as the default (disabled, empty) manifest. */
export function sameManifest(a: ContextBuilderManifest | null, b: ContextBuilderManifest | null): boolean {
  return sameValue(normalizeContextBuilderManifest(a), normalizeContextBuilderManifest(b));
}

async function readTextOrNull(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function parseOrUndefined(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  try {
    await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf-8');
    await fs.rename(tmp, filePath);
  } catch (err) {
    await fs.unlink(tmp).catch(() => { /* never written */ });
    throw err;
  }
}

function emptyRecord<T extends GuardedTarget>(target: T): RecordByTarget[T] {
  if (target === 'settings') return { version: 1, accepted: {}, pending: {} } as RecordByTarget[T];
  if (target === 'session-permissions') return { version: 1, accepted: {}, pending: {} } as RecordByTarget[T];
  return { version: 1, accepted: null, pending: null } as RecordByTarget[T];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * A stored record, or `undefined` when it is broken — not JSON, not the shape Hammoc writes
 * (version 1; `accepted` / `pending` of the target's kind). A broken record is not "nothing
 * accepted": read as that, its fields would fall to the global defaults and the next judgment
 * would write an empty record over it, losing the accepted values for good (RU-09.1.1 v2 #7).
 * Single entries of an unknown key or kind are still skipped one by one.
 */
function parseRecord<T extends GuardedTarget>(target: T, raw: unknown): RecordByTarget[T] | undefined {
  if (!isPlainObject(raw) || raw.version !== 1) return undefined;
  const r = raw;
  if (target === 'context-builder') {
    if (r.accepted != null && !isPlainObject(r.accepted)) return undefined;
    if (r.pending != null && !isPlainObject(r.pending)) return undefined;
    const accepted = r.accepted ? normalizeContextBuilderManifest(r.accepted) : null;
    const p = r.pending as Record<string, unknown> | null | undefined;
    const pending = p && typeof p === 'object' && typeof p.detectedAt === 'string'
      ? {
          value: p.value && typeof p.value === 'object' ? normalizeContextBuilderManifest(p.value) : null,
          detectedAt: p.detectedAt,
          ...(p.inFile === true ? { inFile: true as const } : {}),
        }
      : null;
    return { version: 1, accepted, pending } as RecordByTarget[T];
  }
  if (!isPlainObject(r.accepted)) return undefined;
  if (r.pending !== undefined && !isPlainObject(r.pending)) return undefined;
  if (target === 'session-permissions' && Object.values(r.accepted).some((mode) => typeof mode !== 'string')) return undefined;
  const accepted = target === 'settings' ? pickProtectedSettings(r.accepted) : pickSessionPermissions(r.accepted);
  const pending: Record<string, PendingChange<unknown>> = {};
  if (r.pending) {
    for (const [key, entry] of Object.entries(r.pending)) {
      if (target === 'settings' && !(PROTECTED_PROJECT_SETTINGS_KEYS as readonly string[]).includes(key)) continue;
      const e = entry as Record<string, unknown> | null;
      if (!e || typeof e !== 'object' || typeof e.detectedAt !== 'string') continue;
      if (target === 'session-permissions' && e.value !== null && typeof e.value !== 'string') continue;
      pending[key] = { value: e.value ?? null, detectedAt: e.detectedAt, ...(e.inFile === true ? { inFile: true as const } : {}) };
    }
  }
  return { version: 1, accepted, pending } as RecordByTarget[T];
}

class GuardedBaselineService {
  /** `~/.hammoc/guarded` (honors `HAMMOC_HOME_OVERRIDE`). */
  root(): string {
    return path.join(getHammocHomeRoot(), GUARDED_DIR_NAME);
  }

  /**
   * `~/.hammoc/guarded/<slug>` for a project folder. The slug is the project's Claude slug
   * of the resolved path — the same value the shared runner computes from its argument.
   */
  dirFor(projectPath: string): string {
    const slug = encodeClaudeProjectSlug(path.resolve(projectPath));
    if (!isValidProjectSlugShape(slug)) {
      throw new Error(`invalid project path for the guarded baseline: ${projectPath}`);
    }
    return path.join(this.root(), slug);
  }

  async exists(projectPath: string): Promise<boolean> {
    return isDirectory(this.dirFor(projectPath));
  }

  /**
   * Whether one of the path's three slug-named records names this path's folder as its owner
   * (`slugRecordNames`) — Hammoc's proof that the folder at the slug is this path's when the path
   * the folder records is gone (RU-09.1.1 v2 verify75 new-A).
   */
  async namesOwner(projectPath: string): Promise<boolean> {
    if (!isValidProjectSlugShape(encodeClaudeProjectSlug(path.resolve(projectPath)))) return false;
    for (const dir of this.recordDirsFor(projectPath)) {
      if (await slugRecordNames(dir, projectPath)) return true;
    }
    return false;
  }

  /**
   * Adopt every target's current file as accepted when the project has no baseline yet —
   * one rename, so an interruption leaves either nothing (adopted next time) or the whole
   * folder. Returns false when the baseline could not be made (the caller then treats the
   * file as it was before this protection existed — the same value adoption would accept).
   *
   * A folder that belongs to another path of the same slug is set aside first (kept for a
   * backup or a person, never used here) and this path adopts its own files (RU-09.1.1 v2 #33)
   * — unless this path's own folder was set aside earlier: that one comes back instead, so the
   * same path keeps its protection whoever used the slug meanwhile (verify18 new-A).
   * An owner record that cannot be read answers true: `read()` then answers "unreadable", so
   * the read runs on the narrower values instead of either project's files or records.
   *
   * Every read of a project passes here first, so this is also where the project's other two
   * slug-named records — its methodology archive and turned-off local items — become its own
   * (`settleRecords`): what another path left at the slug is set aside before anything (a
   * relocation, agent-repo-move) can carry it along with this project (verify20 new-A).
   *
   * A path or slug an unfinished move holds is settled by nothing and adopts nothing: `read()`
   * answers from the folder the move's journal shows, or "unreadable" (verify29).
   */
  async ensure(projectPath: string): Promise<boolean> {
    const dir = this.dirFor(projectPath);
    await this.settleRecords(projectPath, { memo: true });
    const quick = await judgeSlugRecord(dir, projectPath);
    if (quick.hold || quick.holder === 'unknown' || (quick.holder === 'mine' && !quick.claim)) return true;
    return serializeSlugRecord(dir, () => this.settle(projectPath, dir));
  }

  /**
   * Settle the methodology archive and the turned-off local items at the slug for this path
   * (`settleSlugRecord`) — only for a folder that is there and not being moved (#16), like the
   * baseline. A failure is left for the next read. `memo` skips what this process settled
   * already (the read path); a relocation's plan settles again.
   */
  async settleRecords(projectPath: string, options: { memo?: boolean } = {}): Promise<void> {
    if (!(await isDirectory(projectPath)) || relocationGate.blocksPath(projectPath)) return;
    const slug = encodeClaudeProjectSlug(path.resolve(projectPath));
    if (!isValidProjectSlugShape(slug)) return;
    for (const dir of [resolveMethodologyArchiveRoot(slug), localBackupDir(slug)]) {
      await settleSlugRecord(dir, projectPath, options).catch((err) => {
        log.warn(`could not settle ${dir} for ${projectPath}: ${err instanceof Error ? err.message : String(err)}`);
        // Left for the next read — which a project-list entry made now must not skip (Story 66.3).
        markNotReusable();
      });
    }
  }

  /**
   * A folder Hammoc just made for a new project, or one a relocation just brought a project
   * to, never held a project that kept files there: nothing this path owns from an earlier
   * project — baseline, methodology archive, turned-off local items — is carried on. They are
   * marked not to be taken back and kept (`supersedeSlugRecords`), as "delete the project files
   * too" would have removed them (verify20 rule 5). A failure is logged; the path's own
   * records then stay as they were.
   *
   * After a relocation (`atSlug: false`) the folders at the slug are the moved ones — what an
   * earlier project left there went aside before the move (`setAsideArrivalRecords`) — so only
   * the ones elsewhere are marked (verify21 new-A).
   */
  async supersedeRecords(projectPath: string, options: { atSlug?: boolean } = {}): Promise<void> {
    const slug = encodeClaudeProjectSlug(path.resolve(projectPath));
    if (!isValidProjectSlugShape(slug)) return;
    for (const dir of this.recordDirsFor(projectPath)) {
      await supersedeSlugRecords(dir, projectPath, options).catch((err) => {
        log.warn(`could not set aside the records ${projectPath} left in ${path.dirname(dir)}: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }

  /**
   * Before a relocation moves `fromPath` to `toPath`: the tool carries a record of each kind
   * the moving project has to the new slug, so once it ran a folder there cannot tell whether
   * it came along or an earlier project left it (the turned-off local items' owner record is
   * rewritten by the tool). Decided now, then: every folder at the new slug is what an earlier
   * project left and goes aside unmarked (verify21 new-A) — kept, so no move is refused for it
   * nor carries it on (RU-09.1.1 v2 #34). The caller has made sure `toPath` is no other
   * project's folder (a move's destination does not exist; an undo's origin is free). A move
   * within one slug brings nothing to another folder. A slug an unfinished move holds is left
   * alone — the undo of that move sets aside by its journal instead (`setAsideBeforeRetry`).
   *
   * Returns the record kinds still in the way — the moving project carries one, and the
   * destination's could not be set aside (an owner record that cannot be read, a failure): a
   * move's plan reports those as conflicts (#2); an undo, which plans nothing, refuses on them
   * (#34 new-A).
   */
  async setAsideArrivalRecords(fromPath: string, toPath: string): Promise<SlugRecordKind[]> {
    const fromSlug = encodeClaudeProjectSlug(path.resolve(fromPath));
    const toSlug = encodeClaudeProjectSlug(path.resolve(toPath));
    if (!isValidProjectSlugShape(fromSlug) || !isValidProjectSlugShape(toSlug)) return [];
    if (projectSlugKey(fromSlug) === projectSlugKey(toSlug)) return [];
    const from = this.recordDirsFor(fromPath);
    const to = this.recordDirsFor(toPath);
    const inTheWay: SlugRecordKind[] = [];
    for (let i = 0; i < to.length; i++) {
      // Two slugs the comparison tells apart can name one folder on a file system that ignores
      // case (macOS by default): there it is the moving project's own, not an earlier one's (verify57 new-A).
      if (await sameEntry(from[i], to[i])) continue;
      await setAsideSlugRecordForArrival(to[i], toPath).catch((err) => {
        log.warn(`could not set aside what an earlier project left in ${to[i]}: ${err instanceof Error ? err.message : String(err)}`);
      });
      // A turned-off local folder with no item left carries nothing: it goes, so neither this
      // count nor the tool's plan takes it for one to carry (RU-09.1.1 v2 #82).
      if (SLUG_RECORD_KINDS[i] === 'local-disabled') {
        await removeEmptyLocalBackup(from[i], fromPath).catch((err) => {
          log.warn(`could not remove the empty turned-off local folder ${from[i]}: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      if ((await isDirectory(from[i])) && (await isDirectory(to[i]))) inTheWay.push(SLUG_RECORD_KINDS[i]);
    }
    return inTheWay;
  }

  /**
   * Before the undo of the unfinished move `move` is sent again (RU-09.1.1 v2 #34 · verify29):
   * the one tidying a hold allows, by the journal's steps. A record rename the journal has not
   * taken back left the project's folder at the moved slug, so a folder at its origin is not the
   * move's — it would stop the step — and goes aside unmarked (named for the origin path among
   * `originPaths` when it names no one), as an arrival would. A rename taken back already left the
   * project's own there, and stays — as does a folder the two names of a rename both reach (a
   * case-only rename where the disk ignores case). Returns, per kind, the slugs of a folder that cannot be set
   * aside (an owner record that cannot be read): the undo refuses on those.
   */
  async setAsideBeforeRetry(move: UnfinishedMove, originPaths: readonly string[]): Promise<Array<{ kind: SlugRecordKind; fromSlug: string; toSlug: string }>> {
    const roots = [this.root(), path.dirname(resolveMethodologyArchiveRoot('x')), path.dirname(localBackupDir('x'))];
    const inTheWay: Array<{ kind: SlugRecordKind; fromSlug: string; toSlug: string }> = [];
    for (const step of move.steps ?? []) {
      const i = roots.findIndex((root) => samePath(path.dirname(step.from), root));
      if (step.type !== 'rename' || i < 0 || step.undone || step.state !== 'done') continue;
      // A rename whose two names reach one folder (case ignored on disk, not by the comparison)
      // left the project's own at the origin name, not another's in the way (verify58 new-A).
      if (await sameEntry(step.from, step.to)) continue;
      const named = originPaths.find((p) => projectSlugKey(encodeClaudeProjectSlug(path.resolve(p))) === projectSlugKey(path.basename(step.from)));
      const cleared = await setAsideBeforeRetry(step.from, named).catch((err) => {
        log.warn(`could not set aside what is in the way of undoing ${step.to} → ${step.from}: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      });
      if (!cleared) inTheWay.push({ kind: SLUG_RECORD_KINDS[i], fromSlug: path.basename(step.to), toSlug: path.basename(step.from) });
    }
    return inTheWay;
  }

  /** The three slug-named records of a path — baseline, methodology archive, turned-off local items (`SLUG_RECORD_KINDS`). */
  private recordDirsFor(projectPath: string): string[] {
    const slug = encodeClaudeProjectSlug(path.resolve(projectPath));
    return [this.dirFor(projectPath), resolveMethodologyArchiveRoot(slug), localBackupDir(slug)];
  }

  /** `ensure()` past its quick answer — decided again inside the folder's turn. */
  private async settle(projectPath: string, dir: string): Promise<boolean> {
    try {
      const { holder, claim, hold } = await judgeSlugRecord(dir, projectPath);
      if (hold) return true;
      if (holder === 'unknown') {
        log.warn(`the owner record of the guarded baseline ${dir} is broken — kept as it is`);
        return true;
      }
      // A folder that is not there, or is being relocated, claims nothing, sets nothing aside
      // and adopts nothing — nor is anything of another project's used (below). A baseline made
      // under the old path of a folder being moved would be left behind for whatever project is
      // registered at this path next (RU-09.1.1 v2 #16).
      const present = (await isDirectory(projectPath)) && !relocationGate.blocksPath(projectPath);
      if (holder === 'mine') {
        // No owner named yet (a folder from before owner records), or a move proved it came here.
        if (claim && present) {
          await writeSlugRecordOwner(dir, projectPath).catch((err) => {
            log.warn(`could not record the owner of the guarded baseline of ${projectPath}: ${err instanceof Error ? err.message : String(err)}`);
            markNotReusable();
          });
        }
        return true;
      }
      if (!present) return false;
      if (holder === 'other') {
        const aside = await setAsideSlugRecord(dir);
        log.warn(`[GUARD] the guarded baseline ${dir} is not ${projectPath}'s — set aside as ${aside}; ${projectPath} goes on with its own`);
      }
      // This path's own folder, set aside while another path of the slug held the name (or
      // carried to another slug by that path's move), comes back: a fresh adoption would accept
      // whatever the files gained meanwhile (verify18 new-A · verify20 new-A).
      if (await reclaimSlugRecord(dir, projectPath)) {
        log.info(`[GUARD] the guarded baseline of ${projectPath} kept elsewhere is back at ${dir}`);
        return true;
      }
      await this.adopt(projectPath, dir);
      return true;
    } catch (err) {
      log.warn(`could not create the guarded baseline for ${projectPath}: ${err instanceof Error ? err.message : String(err)}`);
      markNotReusable();
      return false;
    }
  }

  /**
   * A relocation moved `fromPath`'s baseline folder to `toPath`'s slug: the folder now belongs
   * to `toPath`. Rewritten right after the move, so no other path of the new slug can take it
   * for its own before the moved project is next read.
   */
  async relocateOwner(fromPath: string, toPath: string): Promise<void> {
    await relocateSlugRecordOwner(this.dirFor(toPath), fromPath, toPath);
  }

  private async adopt(projectPath: string, dir: string): Promise<void> {
    const hammocDir = path.join(projectPath, '.hammoc');
    // Only a missing file is "nothing to accept". A file that is there but cannot be read
    // right now (EBUSY, EPERM) fails the adoption — ensure() answers false, the file is used as
    // it is for this read, and the next read adopts it — instead of a baseline that accepted
    // nothing for good (RU-09.1.1 v2 #8).
    const [settingsText, permissionsText, manifestText] = await Promise.all([
      readTextOrNull(path.join(hammocDir, 'settings.json')),
      readTextOrNull(path.join(hammocDir, 'session-permissions.json')),
      readTextOrNull(path.join(hammocDir, 'context-builder.json')),
    ]);
    const manifest = manifestFromText(manifestText);
    const records: RecordByTarget = {
      settings: { version: 1, accepted: pickProtectedSettings(parseOrUndefined(settingsText)), pending: {} },
      'session-permissions': { version: 1, accepted: pickSessionPermissions(parseOrUndefined(permissionsText)), pending: {} },
      'context-builder': { version: 1, accepted: manifest ?? null, pending: null },
    };

    await fs.mkdir(this.root(), { recursive: true });
    const tmp = await fs.mkdtemp(path.join(this.root(), '.adopt-'));
    try {
      for (const target of Object.keys(TARGET_FILES) as GuardedTarget[]) {
        await fs.writeFile(path.join(tmp, TARGET_FILES[target]), `${JSON.stringify(records[target], null, 2)}\n`, 'utf-8');
      }
      await fs.writeFile(path.join(tmp, OWNER_FILE), `${JSON.stringify({ version: 1, path: claudeEnginePath(path.resolve(projectPath)) }, null, 2)}\n`, 'utf-8');
      await fs.rename(tmp, dir);
      log.info(`adopted the current files of ${projectPath} as its guarded baseline`);
    } catch (err) {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => { /* best effort */ });
      // Another adopter (another process) got there first — its folder stands.
      if (await isDirectory(dir)) return;
      throw err;
    }
  }

  /**
   * Read one target's record. A missing record inside an existing baseline reads as "nothing
   * accepted" — never as a fresh adoption. `null` = the record could not be read (permission,
   * I/O) or is broken (not JSON, not a record's shape): the accepted values are unknown, so
   * the caller runs that read on the narrower side and never writes the record back — a
   * passing error would erase it, and a broken record stays as it is for a backup restore or
   * a repair (RU-09.1.1 v2 #7). A folder that is another project's, or whose owner record
   * cannot be read, reads as `null` too — its values are not this project's (RU-09.1.1 v2 #33).
   * While an unfinished move holds the path or slug, the moving project reads the folder its
   * journal shows, whoever its owner record names — anyone else reads `null` (verify29).
   */
  async read<T extends GuardedTarget>(projectPath: string, target: T): Promise<RecordByTarget[T] | null> {
    const dir = await this.recordDirOf(projectPath);
    if (dir === null) return null;
    const file = path.join(dir, TARGET_FILES[target]);
    let text: string | null;
    try {
      text = await readTextOrNull(file);
    } catch (err) {
      log.warn(`could not read the guarded ${target} record of ${projectPath}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    if (text === null) return emptyRecord(target);
    const record = parseRecord(target, parseOrUndefined(text));
    if (!record) {
      log.warn(`the guarded ${target} record of ${projectPath} is broken — kept as it is, and this project runs on the narrower values until it is restored: ${file}`);
      return null;
    }
    return record;
  }

  /**
   * Whether `read()` answers null for this path because an unfinished move holds its record and
   * the journal shows none to use — not because a record cannot be read or is broken (RU-09.1.1 v2
   * #71). The way back differs: undoing or settling the move, not restoring a backup.
   */
  async heldByMove(projectPath: string): Promise<boolean> {
    const hold = await slugRecordHold(this.dirFor(projectPath), projectPath);
    return hold !== null && !(hold.at !== null && (await isDirectory(hold.at)));
  }

  /** "Nothing accepted" for a target — what a file is judged against to list its values. */
  empty<T extends GuardedTarget>(target: T): RecordByTarget[T] {
    return emptyRecord(target);
  }

  /**
   * The folder `read()` and a held `write()` use, or null when no record of this path is known:
   * the one at the slug by its owner record alone (the `ensure()` before every read wrote an
   * owner a move proved), or — an unfinished move holding it — the one its journal shows.
   */
  private async recordDirOf(projectPath: string): Promise<string | null> {
    const dir = this.dirFor(projectPath);
    const hold = await slugRecordHold(dir, projectPath);
    if (hold) {
      if (hold.at !== null && (await isDirectory(hold.at))) return this.unused(projectPath, null, hold.at);
      return this.unused(projectPath, `held:${hold.journalId}`, null, () =>
        log.warn(`the guarded baseline of ${projectPath} is held by the unfinished move ${hold.journalId} — not used until it is undone from the project list`));
    }
    const holder = await slugRecordOwnedBy(dir, projectPath);
    if (holder === 'other' || holder === 'unknown') {
      return this.unused(projectPath, `owner:${holder}:${dir}`, null, () =>
        log.warn(`the guarded baseline ${dir} is not known to be ${projectPath}'s — its records are not used`));
    }
    return this.unused(projectPath, null, dir);
  }

  /** Per path, the state its baseline was last left unused for — said once while it lasts (RU-09.1.1 v2 #67). */
  private readonly unusedSaid = new Map<string, string>();

  /**
   * `answer` for `projectPath`'s baseline, with the warning of a state that leaves it unused
   * (`state` — null: it is used) given the first time that state is met: every read and write of
   * the path judges it again, and a state lasts until the move is undone or the owner changes.
   */
  private unused(projectPath: string, state: string | null, answer: string | null, warn?: () => void): string | null {
    const key = path.resolve(projectPath);
    if (state === null) this.unusedSaid.delete(key);
    else if (this.unusedSaid.get(key) !== state) {
      this.unusedSaid.set(key, state);
      warn?.();
    }
    return answer;
  }

  async write<T extends GuardedTarget>(projectPath: string, target: T, record: RecordByTarget[T]): Promise<void> {
    const dir = this.dirFor(projectPath);
    if (await slugRecordHold(dir, projectPath)) {
      // Every write follows a read that found the record — held, where the journal shows it.
      const at = await this.recordDirOf(projectPath);
      if (at === null) throw new Error(`the guarded baseline of ${projectPath} is held by an unfinished move`);
      await writeJsonAtomic(path.join(at, TARGET_FILES[target]), record);
      return;
    }
    await fs.mkdir(dir, { recursive: true });
    // Every write follows a read that found the folder this path's (or unclaimed): a folder
    // made or still unclaimed here becomes this path's, never one a same-slug path takes later.
    await markSlugRecordOwner(dir, projectPath);
    await writeJsonAtomic(path.join(dir, TARGET_FILES[target]), record);
  }

  /**
   * Full project deletion ("delete the project files too") removes its baseline as well —
   * only its own: another project's folder of the same slug, or one whose owner cannot be
   * read, stays (RU-09.1.1 v2 #33). Its folders kept elsewhere — set aside, or carried to
   * another slug — go too, or a folder made at the same path later would take one back
   * (verify18 new-A).
   */
  async remove(projectPath: string): Promise<void> {
    await removeSlugRecords(this.dirFor(projectPath), projectPath);
  }
}

export const guardedBaselineService = new GuardedBaselineService();

// ── judgments (pure) ──

export interface SettingsJudgment {
  /** The protected fields to use — the accepted ones. */
  effective: Partial<Record<ProtectedProjectSettingsKey, unknown>>;
  record: SettingsRecord;
  /** The record's waiting changes were added, changed or dropped and it must be written. */
  changed: boolean;
}

/**
 * Compare the file's protected fields with the accepted ones. A differing field keeps its
 * accepted value and the file's value becomes (or refreshes) its waiting change, marked as
 * held by the file. A field that matches keeps a waiting change a Hammoc save wrote the
 * accepted value back over (decision 5 ⑴); one the file still held when last judged was
 * undone outside and goes (RU-09.1.1 v2 #89).
 */
export function judgeSettings(
  diskProtected: Partial<Record<ProtectedProjectSettingsKey, unknown>>,
  record: SettingsRecord,
  now: string,
): SettingsJudgment {
  const pending = { ...record.pending };
  let changed = false;
  for (const key of PROTECTED_PROJECT_SETTINGS_KEYS) {
    const disk = diskProtected[key];
    const existing = pending[key];
    if (sameValue(disk, record.accepted[key])) {
      if (existing?.inFile) {
        delete pending[key];
        changed = true;
      }
      continue;
    }
    if (existing && sameValue(existing.value, disk ?? null)) {
      if (!existing.inFile) {
        pending[key] = { ...existing, inFile: true };
        changed = true;
      }
      continue;
    }
    pending[key] = { value: disk ?? null, detectedAt: now, inFile: true };
    changed = true;
  }
  return { effective: { ...record.accepted }, record: { ...record, pending }, changed };
}

export interface SessionPermissionsJudgment {
  effective: Record<string, string>;
  record: SessionPermissionsRecord;
  changed: boolean;
}

/** Same rule per conversation: one conversation's hand edit never touches another's entry. */
export function judgeSessionPermissions(
  disk: Record<string, string>,
  record: SessionPermissionsRecord,
  now: string,
): SessionPermissionsJudgment {
  const pending = { ...record.pending };
  let changed = false;
  // Waiting ids too: an entry added outside and removed outside again matches no accepted one.
  const ids = new Set([...Object.keys(disk), ...Object.keys(record.accepted), ...Object.keys(record.pending)]);
  for (const id of ids) {
    const d = disk[id];
    const existing = pending[id];
    if (d === record.accepted[id]) {
      if (existing?.inFile) {
        delete pending[id];
        changed = true;
      }
      continue;
    }
    if (existing && existing.value === (d ?? null)) {
      if (!existing.inFile) {
        pending[id] = { ...existing, inFile: true };
        changed = true;
      }
      continue;
    }
    pending[id] = { value: d ?? null, detectedAt: now, inFile: true };
    changed = true;
  }
  return { effective: { ...record.accepted }, record: { ...record, pending }, changed };
}

export interface ManifestJudgment {
  effective: ContextBuilderManifest | null;
  record: ManifestRecord;
  changed: boolean;
}

/** `disk` undefined = the file is not readable JSON — no judgment, nothing recorded. */
export function judgeManifest(
  disk: ContextBuilderManifest | null | undefined,
  record: ManifestRecord,
  now: string,
): ManifestJudgment {
  if (disk === undefined) return { effective: record.accepted, record, changed: false };
  // The settings rule (judgeSettings) for the file as one unit.
  if (sameManifest(disk, record.accepted)) {
    if (record.pending?.inFile) return { effective: record.accepted, record: { ...record, pending: null }, changed: true };
    return { effective: record.accepted, record, changed: false };
  }
  if (record.pending && sameManifest(record.pending.value, disk)
    && (record.pending.value === null) === (disk === null)) {
    if (record.pending.inFile) return { effective: record.accepted, record, changed: false };
    return { effective: record.accepted, record: { ...record, pending: { ...record.pending, inFile: true } }, changed: true };
  }
  return { effective: record.accepted, record: { ...record, pending: { value: disk, detectedAt: now, inFile: true } }, changed: true };
}
