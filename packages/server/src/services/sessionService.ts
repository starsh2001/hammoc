/**
 * Session Service for Session Management
 * Story 1.6: Session Management
 *
 * Handles session persistence, retrieval, and listing
 * from Claude Code's ~/.claude/projects/ directory structure
 */

import path from 'path';
import fs from 'fs/promises';
import { existsSync, createReadStream, readFileSync, writeFileSync, unlinkSync, renameSync, type Stats } from 'fs';
import readline from 'readline';
import { createLogger } from '../utils/logger.js';
import { encodeClaudeProjectSlug, projectSlugKey, whereInFolder } from '../utils/claudeProjectSlug.js';
import { peekSessionSelection, clearSessionSelection } from '../utils/sessionSelectionLedger.js';
import { isEngine1MContextDisabled, isModel1MUnavailable } from '../utils/engine1MContext.js';
import { codexHomeDir } from '../utils/codexHome.js';
import { claudeConfigDir } from '../utils/claudeConfigDir.js';
import { readSessionsIndexJson } from '../utils/sessionsIndexCache.js';
import { timeRequestStage } from '../utils/requestTiming.js';
import type {
  SessionInfo,
  SessionsIndex,
  SessionIndexEntry,
  SessionListItem,
  SessionListParams,
  SessionContentScan,
  HistoryMessage,
  PaginationInfo,
  PaginationOptions,
  EngineProvider,
  ChatUsage,
  CodexSessionSettings,
  CodexApprovalPolicy,
  CodexSandboxPolicy,
} from '@hammoc/shared';
import { parseTextAttachmentNote, isAutoNative1MModel, realModelId, CODEX_APPROVAL_POLICIES, CODEX_SANDBOX_POLICIES } from '@hammoc/shared';
import {
  parseJSONLFile,
  parseJSONLSessionMeta,
  transformToHistoryMessages,
  judgeModelSwitch1M,
  cleanCommandTags,
} from './historyParser.js';
import { claudeTranscriptCache } from './claudeTranscriptCache.js';
import {
  rolloutContainsConversationText,
  resolveCodexForkAncestry,
  readCodexForkBase,
  type CodexRolloutLocator,
} from './codexHistoryParser.js';
import { existingRolloutForm, isCompressedRollout, openRolloutStream, rolloutIdentity } from './codexRolloutFile.js';
import { relocationGate } from './projectRelocationGate.js';
import {
  buildRawMessageTree,
  getActiveRawBranch,
  getDefaultRawBranchSelections,
  repairPostCompactParenting,
  type BranchPointInfo,
} from '../utils/messageTree.js';

const log = createLogger('sessionService');

/**
 * Default cap on how many not-yet-metadata-matched sessions a content search
 * will open per request. The client's "search more" affordance raises the cap
 * in multiples of this value to widen the search into older sessions.
 */
const DEFAULT_CONTENT_SCAN_LIMIT = 100;

/**
 * SessionService - Manages Claude Code session data
 */
/**
 * Which rollout-walk readdir failures still PROVE absence (RU-14 verify
 * 신규-1). ENOENT = the level is gone; ENOTDIR = the entry is not a container
 * (a stray file like macOS `.DS_Store` inside the store) — a rollout cannot
 * live under either, so both keep the walk's null honest. Anything else
 * (EPERM/EACCES/EBUSY/EIO…) leaves absence unproven and the walk throws.
 * Exported for its unit test — the unproven side is not reproducible with
 * real files cross-platform.
 */
export function rolloutWalkErrorProvesAbsence(code: string | undefined): boolean {
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Rename refusals that clear once the other handle closes. */
const INDEX_RENAME_TRANSIENT_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
/** How long a refused index rename keeps retrying before the write gives up. */
const INDEX_RENAME_RETRY_MS = 3000;
/** Stale entries one background backfill write carries (2.0.1 — one write per entry rewrote the whole index each time). */
const INDEX_BACKFILL_BATCH = 50;

/**
 * Replace a sessions-index.json atomically: temp file, then rename over it.
 *
 * Windows refuses a rename onto a file any other handle has open — EPERM even
 * when that handle shares delete access (measured 2026-10-07: one in-flight
 * `fs.readFile` of the index is enough). Hammoc's own unlocked readers
 * (session list, provider lookups, project cards, runner rows), the Claude
 * engine and antivirus/indexers all hold the index for milliseconds, so a
 * refused rename is retried with backoff. A write that still cannot land
 * removes its temp file and throws.
 */
async function writeSessionsIndex(indexPath: string, index: SessionsIndex): Promise<void> {
  const tmpPath = `${indexPath}.tmp.${Date.now()}`;
  try {
    await fs.writeFile(tmpPath, JSON.stringify(index, null, 2), 'utf-8');
    const deadline = Date.now() + INDEX_RENAME_RETRY_MS;
    for (let attempt = 1; ; attempt++) {
      try {
        await fs.rename(tmpPath, indexPath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (!code || !INDEX_RENAME_TRANSIENT_CODES.has(code) || Date.now() >= deadline) throw err;
        await new Promise((resolve) => setTimeout(resolve, Math.min(10 * 2 ** attempt, 250)));
      }
    }
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch((rmErr) => {
      log.warn(`Failed to remove index temp file ${tmpPath}: ${rmErr instanceof Error ? rmErr.message : String(rmErr)}`);
    });
    throw err;
  }
}

/** stat, with null for a file that is gone (deleted since the directory was read). */
async function statUnlessGone(filePath: string): Promise<Stats | null> {
  try {
    return await fs.stat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** A metadata line longer than this is not parsed — its setting counts as unknown. */
const MAX_METADATA_LINE_BYTES = 2 * 1024 * 1024;

/** Read metadata from the file end without a total byte cap or giant-line allocation. */
async function* readRolloutRecordsBackwards(
  rolloutPath: string, needles: readonly string[]
): AsyncGenerator<Record<string, unknown>> {
  if (isCompressedRollout(rolloutPath)) {
    yield* readCompressedRolloutRecordsBackwards(rolloutPath, needles);
    return;
  }
  const handle = await fs.open(rolloutPath, 'r');
  try {
    let position = (await handle.stat()).size;
    let partial = Buffer.alloc(0);
    let skipLargeLine = false;
    const decode = (line: Buffer): Record<string, unknown> | undefined => {
      if (!needles.some((needle) => line.includes(needle))) return undefined;
      try { return JSON.parse(line.toString('utf8')); } catch { return undefined; }
    };
    while (position > 0) {
      const buffer = Buffer.alloc(Math.min(position, 64 * 1024));
      position -= buffer.length;
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      const block = buffer.subarray(0, bytesRead);
      let end = block.length;
      for (let newline = block.lastIndexOf(0x0a, end - 1); newline >= 0; newline = end > 0 ? block.lastIndexOf(0x0a, end - 1) : -1) {
        const head = block.subarray(newline + 1, end);
        // A giant metadata record is unknown; do not restore an older setting instead.
        if (skipLargeLine && needles.some((needle) => head.includes(needle))) return;
        const record = !skipLargeLine ? decode(partial.length ? Buffer.concat([head, partial]) : head) : undefined;
        partial = Buffer.alloc(0);
        skipLargeLine = false;
        end = newline;
        if (record) yield record;
      }
      if (!skipLargeLine) {
        if (end + partial.length > MAX_METADATA_LINE_BYTES) {
          partial = Buffer.alloc(0);
          skipLargeLine = true;
        } else partial = Buffer.concat([block.subarray(0, end), partial]);
      }
    }
    if (!skipLargeLine) {
      const record = decode(partial);
      if (record) yield record;
    }
  } finally {
    await handle.close();
  }
}

/**
 * ISSUE-198: the same records, newest first, from a zstd rollout — which reads only forward. The
 * matching records are gathered in order and handed out reversed; a giant matching line ends the
 * backward walk in the plain reader, so it drops everything gathered before it here.
 */
async function* readCompressedRolloutRecordsBackwards(
  rolloutPath: string, needles: readonly string[]
): AsyncGenerator<Record<string, unknown>> {
  // A compressed rollout is not written to, so one read serves every later session join.
  const st = await fs.stat(rolloutPath);
  const key = `${rolloutPath}\0${needles.join('\0')}`;
  let records = compressedRecordMemo.get(key);
  if (!records || records.mtimeMs !== st.mtimeMs || records.size !== st.size) {
    records = { mtimeMs: st.mtimeMs, size: st.size, list: await collectCompressedRolloutRecords(rolloutPath, needles) };
    compressedRecordMemo.delete(key);
    compressedRecordMemo.set(key, records);
    if (compressedRecordMemo.size > 16) compressedRecordMemo.delete(compressedRecordMemo.keys().next().value as string);
  }
  for (let i = records.list.length - 1; i >= 0; i--) yield records.list[i];
}

const compressedRecordMemo = new Map<string, { mtimeMs: number; size: number; list: Record<string, unknown>[] }>();

async function collectCompressedRolloutRecords(rolloutPath: string, needles: readonly string[]): Promise<Record<string, unknown>[]> {
  const stream = openRolloutStream(rolloutPath);
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const records: Record<string, unknown>[] = [];
  try {
    for await (const line of lines) {
      if (!needles.some((needle) => line.includes(needle))) continue;
      if (Buffer.byteLength(line) > MAX_METADATA_LINE_BYTES) {
        records.length = 0;
        continue;
      }
      try { records.push(JSON.parse(line)); } catch { /* not a record */ }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return records;
}

/**
 * Deletes threads through the Codex engine, in the order given; resolves with the ids it deleted
 * and, apart, the ids it refused because a fork still reads its history from them (RU-09.1.2 v2
 * #44). Never throws for one id.
 */
export type CodexThreadDeleter = (
  threadIds: readonly string[],
) => Promise<{ deleted: ReadonlySet<string>; stillReferenced: ReadonlySet<string> }>;

/** How far up a fork-source chain a delete follows (a guard against a cycle in bad records). */
const MAX_FORK_SOURCE_DEPTH = 32;

/**
 * `threads` with every fork ahead of its source (`sourceOf`: fork id → source id) — the engine
 * refuses a source while a fork of it is there (RU-09.1.2 v2 #44). Otherwise the given order.
 */
function forksBeforeSources<T extends { sessionId: string }>(threads: readonly T[], sourceOf: ReadonlyMap<string, string>): T[] {
  const out: T[] = [];
  const placed = new Set<string>();
  const place = (t: T, visiting: Set<string>) => {
    if (placed.has(t.sessionId) || visiting.has(t.sessionId)) return;
    visiting.add(t.sessionId);
    for (const other of threads) {
      if (sourceOf.get(other.sessionId) === t.sessionId) place(other, visiting);
    }
    placed.add(t.sessionId);
    out.push(t);
  };
  for (const t of threads) place(t, new Set());
  return out;
}

export class SessionService {
  /** A test-supplied Claude records root; absent = the engine's own (see `claudeProjectsDir`). */
  private readonly claudeProjectsDirOverride: string | undefined;

  /**
   * Claude conversation records root: `<config dir>/projects`, `<config dir>` = CLAUDE_CONFIG_DIR,
   * else ~/.claude — the folder every Claude engine Hammoc spawns writes to. Resolved per read,
   * like the Codex store below (RU-09.1.2 v2 #55).
   */
  private get claudeProjectsDir(): string {
    return this.claudeProjectsDirOverride ?? path.join(claudeConfigDir(), 'projects');
  }
  /** A test-supplied Codex rollout store root; absent = the engine's own store (see `codexSessionsDir`). */
  private readonly codexSessionsDirOverride: string | undefined;

  /**
   * Codex canonical rollout store root (Epic 41): `<codex home>/sessions/YYYY/MM/DD/rollout-*.jsonl`,
   * `<codex home>` = CODEX_HOME, else ~/.codex — the home every Codex Hammoc spawns writes to.
   * Resolved per read, like `codexHomeDir()` itself (RU-09.1.2 v2 #54 — a fixed ~/.codex
   * found nothing on a server run with CODEX_HOME set).
   */
  private get codexSessionsDir(): string {
    return this.codexSessionsDirOverride ?? path.join(codexHomeDir(), 'sessions');
  }

  // Per-project mutex for sessions-index.json writes to prevent concurrent read-modify-write races
  private static indexWriteLocks = new Map<string, Promise<void>>();

  // Track in-flight index backfill operations to prevent duplicate fire-and-forget calls
  private static pendingBackfills = new Set<string>();

  // In-flight batched backfills per project (keyed by projectSlugKey) — settleIndexWrites waits
  // them out, later batches included (a batch queued inside a relocation window writes nothing).
  private static backfillRuns = new Map<string, Set<Promise<void>>>();

  /**
   * Codex records no index write has landed yet, keyed by `codexParkKey`.
   * A codex session has no JSONL to rebuild its row from — the index entry is
   * its only Hammoc record — so a write that fails for good parks the entry
   * here and the session's next index write (turn end, or a later resume)
   * carries it; the sessionSelectionLedger pattern. This is what separates
   * "never recorded" (absent, parked) from "deleted" (absent, not parked —
   * removal drops the park). Memory-only: a server restart drops a park.
   * Changed only under the project's index lock.
   */
  private static pendingCodexEntries = new Map<string, SessionIndexEntry>();

  /**
   * Asks the Codex engine to delete threads from its own store (RU-09.1.2 v2 #43) — null when
   * this service reads a store other than the engine's (an overridden `codexSessionsDir`): the
   * engine would delete from the wrong store, so only the rollout fallback runs there.
   */
  private readonly codexThreadDeleter: CodexThreadDeleter | null;

  constructor(overrides?: { claudeProjectsDir?: string; codexSessionsDir?: string; codexThreadDeleter?: CodexThreadDeleter | null }) {
    this.claudeProjectsDirOverride = overrides?.claudeProjectsDir;
    this.codexSessionsDirOverride = overrides?.codexSessionsDir;
    // Only a SUPPLIED store turns the engine deleter off — the resolved default is the
    // engine's own store (RU-09.1.2 v2 #54).
    this.codexThreadDeleter = overrides?.codexThreadDeleter !== undefined
      ? overrides.codexThreadDeleter
      : overrides?.codexSessionsDir !== undefined
        ? null
        : async (threadIds) => (await import('./codexCliService.js')).codexCliService.deleteThreads(threadIds);
  }

  /**
   * Story BS-35 (AC14/AC16): re-home the parked codex index records of a relocated
   * project — the park key embeds the project folder, and string fields inside the
   * record still name the old project path. `placeOf` decides per session which
   * slug its record belongs to now (default: the new one).
   */
  static relocatePendingCodexEntries(
    claudeProjectsDir: string,
    move: { fromSlug: string; toSlug: string; fromPath: string; toPath: string },
    placeOf?: (sessionId: string) => 'from' | 'to',
  ): void {
    const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const prefixes = [move.fromSlug, move.toSlug].map((slug) => fold(`${path.join(claudeProjectsDir, slug)}\n`));
    const rewritePath = (value: string, from: string, to: string): string => {
      const inside = path.isAbsolute(value) ? whereInFolder(value, from) : null;
      return inside === null ? value : path.join(to, inside);
    };
    for (const [key, entry] of [...SessionService.pendingCodexEntries]) {
      if (!prefixes.some((prefix) => fold(key).startsWith(prefix))) continue;
      const sessionId = key.slice(key.lastIndexOf('\n') + 1);
      const side = placeOf ? placeOf(sessionId) : 'to';
      const slug = side === 'to' ? move.toSlug : move.fromSlug;
      const [from, to] = side === 'to' ? [move.fromPath, move.toPath] : [move.toPath, move.fromPath];
      const next: Record<string, unknown> = {};
      for (const [field, value] of Object.entries(entry)) {
        next[field] = typeof value === 'string' ? rewritePath(value, from, to) : value;
      }
      SessionService.pendingCodexEntries.delete(key);
      SessionService.pendingCodexEntries.set(SessionService.parkKey(claudeProjectsDir, slug, sessionId), next as unknown as SessionIndexEntry);
    }
  }

  /**
   * Serialize async operations per project slug to prevent concurrent
   * read-modify-write on sessions-index.json.
   */
  private async withIndexLock(projectSlug: string, fn: () => Promise<void>): Promise<void> {
    return SessionService.runUnderIndexLock(projectSlug, fn);
  }

  /**
   * The same per-project index lock, for an index writer outside this service — the project
   * path backfill of projectService (RU-09.1.1 v2 #22), so it neither overwrites a record
   * written under the lock nor escapes settleIndexWrites.
   */
  static async runUnderIndexLock(projectSlug: string, fn: () => Promise<void>): Promise<void> {
    // Keyed by the slug's identity: `D--repo-app` and `d--repo-app` are one folder on Windows,
    // and their writers must queue on one lock (RU-09.1.2 v2 #15).
    const key = projectSlugKey(projectSlug);
    const prev = SessionService.indexWriteLocks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    SessionService.indexWriteLocks.set(key, next);
    try {
      await next;
    } finally {
      // Clean up if this is still the latest queued operation
      if (SessionService.indexWriteLocks.get(key) === next) {
        SessionService.indexWriteLocks.delete(key);
      }
    }
  }

  /**
   * Story BS-35 (AC10/AC11): wait for every index write already queued for these
   * projects — e.g. a list's fire-and-forget backfill started just before a
   * relocation window refused new ones. Each write queues on the lock
   * synchronously when it starts, so the queue's tail covers all of them.
   */
  static async settleIndexWrites(projectSlugs: string[]): Promise<void> {
    const keys = new Set(projectSlugs.map(projectSlugKey));
    const tails = [...SessionService.indexWriteLocks].filter(([key]) => keys.has(key)).map(([, tail]) => tail.catch(() => {}));
    const backfills = [...SessionService.backfillRuns].filter(([key]) => keys.has(key)).flatMap(([, runs]) => [...runs]);
    await Promise.all([...tails, ...backfills]);
  }

  /**
   * Park key — the project dir, not the slug, so per-root instances never share a park; the
   * slug part by its identity, so a turn end under another spelling finds the park
   * (RU-09.1.2 v2 #15).
   */
  private static parkKey(claudeProjectsDir: string, projectSlug: string, sessionId: string): string {
    return `${path.join(claudeProjectsDir, projectSlugKey(projectSlug))}\n${sessionId}`;
  }

  private codexParkKey(projectSlug: string, sessionId: string): string {
    return SessionService.parkKey(this.claudeProjectsDir, projectSlug, sessionId);
  }

  /**
   * Write an index that carries `entry`, a codex record. Landing it settles
   * the session's park; failing parks the entry unless the disk already holds
   * it, so the session's next index write still creates the record.
   */
  private async writeCodexRecord(
    indexPath: string, index: SessionsIndex, parkKey: string, entry: SessionIndexEntry, onDisk: boolean
  ): Promise<void> {
    try {
      await writeSessionsIndex(indexPath, index);
    } catch (err) {
      if (!onDisk) SessionService.pendingCodexEntries.set(parkKey, entry);
      throw err;
    }
    SessionService.pendingCodexEntries.delete(parkKey);
  }

  /**
   * Encode a project path to Claude Code's directory format.
   * Delegates to the shared encoder — see utils/claudeProjectSlug.ts for the
   * exact rules (POSIX absolute paths keep their leading hyphen).
   */
  encodeProjectPath(projectPath: string): string {
    return encodeClaudeProjectSlug(projectPath);
  }

  /**
   * Get the sessions directory for a project
   */
  getSessionsDir(projectPath: string): string {
    const encoded = this.encodeProjectPath(projectPath);
    return path.join(this.claudeProjectsDir, encoded);
  }

  /**
   * Upgrade cleanup for a session a pre-2.0 standalone rewind left behind. The old
   * rewind resumed a throwaway `query({ prompt: '' })`, which ran a real model turn:
   * the JSONL gained an empty user record (`[{type:'text',text:''}]`) plus that
   * turn's reply (assistant / tool records, or an API-error record), and a
   * `<sessionId>.rewind-dirty` marker was left beside it (RU-01.1.2 v2 verify21
   * 신규-A). Today's rewind sends no message and writes no marker — only such
   * upgraded sessions reach the cleanup. Call before SDK resume.
   *
   * Drops every empty user record AND the records that hang under it up to the next
   * real user message (the rewind's own turn — nothing the user sent), then rewires
   * any surviving record whose parent was dropped to the nearest surviving ancestor,
   * so the engine still walks the whole conversation back from the leaf. (Dropping
   * only the empty record orphaned its reply and cut the model off from everything
   * before the rewind.) Returns true if the marker was present.
   */
  cleanRewindDirty(projectPath: string, sessionId: string): boolean {
    const sessionsDir = this.getSessionsDir(projectPath);
    const markerPath = path.join(sessionsDir, `${sessionId}.rewind-dirty`);
    if (!existsSync(markerPath)) return false;

    const jsonlPath = path.join(sessionsDir, `${sessionId}.jsonl`);
    if (existsSync(jsonlPath)) {
      type Block = { type?: string; text?: string };
      type Line = { type?: string; uuid?: string; parentUuid?: string | null; isMeta?: boolean; message?: { role?: string; content?: Block[] | string } };
      const parsed = readFileSync(jsonlPath, 'utf8').split('\n').map((text) => {
        if (!text.trim()) return { text, obj: null as Line | null };
        try { return { text, obj: JSON.parse(text) as Line }; } catch { return { text, obj: null as Line | null }; }
      });
      const isEmptyUser = (o: Line): boolean => {
        const content = o.message?.content;
        return o.type === 'user' && o.message?.role === 'user' && Array.isArray(content) &&
          content.length === 1 && content[0].type === 'text' && content[0].text === '';
      };
      // A message the user actually sent — where the rewind's own turn ends.
      const isRealUserMessage = (o: Line): boolean => {
        if (o.type !== 'user' || o.isMeta || isEmptyUser(o)) return false;
        const content = o.message?.content;
        if (typeof content === 'string') return content.length > 0;
        return Array.isArray(content) && content.length > 0 && !content.some((b) => b.type === 'tool_result');
      };

      // Records are appended after their parents, so one pass in file order finds
      // every descendant of a dropped record.
      const removed = new Set<string>();
      const dropped = new Set<number>();
      const uuidToParent = new Map<string, string | null>();
      parsed.forEach(({ obj }, i) => {
        if (!obj) return;
        if (obj.uuid) uuidToParent.set(obj.uuid, obj.parentUuid ?? null);
        const underDropped = !!obj.parentUuid && removed.has(obj.parentUuid) && !isRealUserMessage(obj);
        if (isEmptyUser(obj) || underDropped) {
          dropped.add(i);
          if (obj.uuid) removed.add(obj.uuid);
        }
      });

      if (dropped.size > 0) {
        const nearestSurvivor = (u: string | null): string | null => {
          const seen = new Set<string>();
          let cur = u;
          while (cur && removed.has(cur) && !seen.has(cur)) { seen.add(cur); cur = uuidToParent.get(cur) ?? null; }
          return cur && removed.has(cur) ? null : cur;
        };
        const out: string[] = [];
        parsed.forEach(({ text, obj }, i) => {
          if (dropped.has(i)) return;
          if (obj?.parentUuid && removed.has(obj.parentUuid)) {
            obj.parentUuid = nearestSurvivor(obj.parentUuid);
            out.push(JSON.stringify(obj));
            return;
          }
          out.push(text); // untouched lines (incl. blank / unparseable) kept verbatim
        });
        const tmpPath = `${jsonlPath}.tmp`;
        writeFileSync(tmpPath, out.join('\n'), 'utf8');
        renameSync(tmpPath, jsonlPath);
        // A rewrite, not an append — the incremental cache must rebuild (Story 57.1). Story
        // 66.2: the on-disk copy is removed ahead of the next read (same per-transcript order).
        void claudeTranscriptCache.invalidate(jsonlPath);
      }
    }

    try { unlinkSync(markerPath); } catch { /* best-effort */ }
    return true;
  }

  /**
   * Pre-resume repair of a broken parent chain: a record whose `parentUuid` names a
   * record that is not in the transcript. The engine resumes by walking parents back
   * from the leaf, so it stops at such a gap and the model loses every turn before
   * it. A 1.9.x standalone rewind followed by a send left exactly that (its cleanup
   * dropped the empty user record but not the reply under it, then removed the
   * marker — nothing tells those sessions apart), and a torn write can do the same.
   * Owner decision (RU-01.1.2 v2 verify22 곁가지 ⓑ → ⓐ): every such record is
   * re-attached to the nearest record before it in file order — same chain side
   * (main / sidechain), a conversation record type, and not one of its own
   * descendants — so the engine sees the whole conversation again, whatever cut it.
   *
   * The FILE is rewritten (atomically; only the re-attached lines are re-serialised,
   * every other byte is copied as is): the engine reads the transcript itself on
   * resume, so there is no send-side channel to hand it a repaired chain. Detection
   * reads through the incremental transcript cache, so a healthy session costs no
   * extra full read. Call before either Claude engine resumes the session.
   *
   * @returns the number of records re-attached (0 = file untouched).
   */
  async relinkOrphanedRecords(projectPath: string, sessionId: string): Promise<number> {
    const jsonlPath = path.join(this.getSessionsDir(projectPath), `${sessionId}.jsonl`);
    if (!existsSync(jsonlPath)) return 0;

    const records = await claudeTranscriptCache.getRecords(jsonlPath, undefined, { reader: 'relink' });
    const present = new Set<string>();
    const parentOf = new Map<string, string | null>();
    for (const r of records) {
      if (!r.uuid) continue;
      present.add(r.uuid);
      parentOf.set(r.uuid, r.parentUuid ?? null);
    }
    const isAncestorOrSelf = (target: string, start: string): boolean => {
      const seen = new Set<string>();
      for (let cur: string | null | undefined = start; cur && !seen.has(cur); cur = parentOf.get(cur)) {
        if (cur === target) return true;
        seen.add(cur);
      }
      return false;
    };

    // Records the engine chains through (metadata lines and progress ticks are not).
    const CHAIN_TYPES = new Set<string>(['user', 'assistant', 'attachment', 'system']);
    const preceding = { main: [] as string[], side: [] as string[] };
    const relink = new Map<string, { from: string; to: string }>();
    for (const r of records) {
      const uuid = r.uuid;
      if (!uuid || uuid.startsWith('__line-')) continue; // synthetic id of a uuid-less line
      const side = (r as { isSidechain?: boolean }).isSidechain ? preceding.side : preceding.main;
      const parent = r.parentUuid;
      if (typeof parent === 'string' && parent.length > 0 && !present.has(parent) && !relink.has(uuid)) {
        for (let i = side.length - 1; i >= 0; i--) {
          if (isAncestorOrSelf(uuid, side[i])) continue; // would close a cycle
          relink.set(uuid, { from: parent, to: side[i] });
          parentOf.set(uuid, side[i]);
          break;
        }
      }
      if (CHAIN_TYPES.has(r.type)) side.push(uuid);
    }
    if (relink.size === 0) return 0;

    // Only lines naming a missing parent can need a change — the rest are copied byte for byte.
    const needles = [...new Set([...relink.values()].map((v) => v.from))].map((u) => Buffer.from(u, 'utf8'));
    let changed = 0;
    const fixLine = (line: Buffer): Buffer => {
      if (!needles.some((n) => line.includes(n))) return line;
      const text = line.toString('utf8');
      const cr = text.endsWith('\r');
      let obj: { uuid?: string; parentUuid?: string | null };
      try { obj = JSON.parse(cr ? text.slice(0, -1) : text); } catch { return line; }
      const fix = obj.uuid ? relink.get(obj.uuid) : undefined;
      if (!fix || obj.parentUuid !== fix.from) return line;
      obj.parentUuid = fix.to;
      changed++;
      return Buffer.from(JSON.stringify(obj) + (cr ? '\r' : ''), 'utf8');
    };

    // Streamed in chunks split at the newline byte: a transcript can pass V8's string limit.
    const tmpPath = `${jsonlPath}.tmp.${Date.now()}`;
    const src = await fs.open(jsonlPath, 'r');
    try {
      const dst = await fs.open(tmpPath, 'w');
      try {
        const chunk = Buffer.allocUnsafe(8 * 1024 * 1024);
        let carry = Buffer.alloc(0);
        for (;;) {
          const { bytesRead } = await src.read(chunk, 0, chunk.length, null);
          if (bytesRead === 0) break;
          const buf = Buffer.concat([carry, chunk.subarray(0, bytesRead)]);
          const parts: Buffer[] = [];
          let start = 0;
          for (let nl = buf.indexOf(0x0a, start); nl !== -1; nl = buf.indexOf(0x0a, start)) {
            parts.push(fixLine(buf.subarray(start, nl)), Buffer.from('\n'));
            start = nl + 1;
          }
          carry = buf.subarray(start);
          if (parts.length > 0) await dst.write(Buffer.concat(parts));
        }
        if (carry.length > 0) await dst.write(fixLine(carry));
      } finally {
        await dst.close();
      }
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => undefined);
      throw err;
    } finally {
      await src.close();
    }

    if (changed === 0) {
      await fs.unlink(tmpPath).catch(() => undefined);
      return 0;
    }
    await fs.rename(tmpPath, jsonlPath);
    // A rewrite, not an append — the incremental cache must rebuild (Story 57.1). Story
    // 66.2: the on-disk copy is removed ahead of the next read (same per-transcript order).
    void claudeTranscriptCache.invalidate(jsonlPath);
    log.info(`relinkOrphanedRecords: re-attached ${changed} record(s) whose parent is missing in ${sessionId}`);
    return changed;
  }

  /**
   * Recovery for RESUME_THINKING_INVALID: strip every thinking / redacted_thinking
   * block from the session JSONL so a resumed request carries no thinking blocks
   * for the API to signature-validate. Thinking blocks are auxiliary and not
   * required when continuing with a new user message, so removing them unblocks
   * resume without losing conversation text or tool results.
   *
   * Assistant lines that are thinking-only become empty, so they are dropped and
   * their children's parentUuid is rewired to the nearest surviving ancestor to
   * keep the message tree connected. The file is replaced atomically and ONLY if
   * the result validates (no thinking left, no empty assistant turn, no dangling
   * parent) — otherwise the original is left untouched.
   *
   * @returns true if the JSONL was modified.
   */
  stripThinkingForResume(projectPath: string, sessionId: string): boolean {
    type Block = { type?: string };
    type Line = { type?: string; uuid?: string; parentUuid?: string | null; message?: { content?: Block[] | string } };

    const jsonlPath = path.join(this.getSessionsDir(projectPath), `${sessionId}.jsonl`);
    if (!existsSync(jsonlPath)) return false;

    const rawLines = readFileSync(jsonlPath, 'utf8').split('\n');
    const parsed = rawLines.map((text) => {
      if (!text.trim()) return { text, obj: null as Line | null };
      try { return { text, obj: JSON.parse(text) as Line }; } catch { return { text, obj: null as Line | null }; }
    });

    const isThinking = (b: Block) => b.type === 'thinking' || b.type === 'redacted_thinking';
    const isThinkingOnly = (o: Line | null): boolean =>
      !!o && o.type === 'assistant' && Array.isArray(o.message?.content) &&
      o.message!.content.length > 0 && (o.message!.content as Block[]).every(isThinking);

    const removed = new Set<string>();
    for (const { obj } of parsed) {
      if (isThinkingOnly(obj) && obj!.uuid) removed.add(obj!.uuid);
    }

    const uuidToParent = new Map<string, string | null>();
    for (const { obj } of parsed) {
      if (obj?.uuid) uuidToParent.set(obj.uuid, obj.parentUuid ?? null);
    }
    const nearestSurvivor = (u: string | null): string | null => {
      const seen = new Set<string>();
      let cur = u;
      while (cur && removed.has(cur) && !seen.has(cur)) { seen.add(cur); cur = uuidToParent.get(cur) ?? null; }
      return cur ?? null;
    };

    let changed = false;
    const out: string[] = [];
    for (const { text, obj } of parsed) {
      if (!obj) { out.push(text); continue; } // blank / unparseable preserved verbatim
      if (obj.uuid && removed.has(obj.uuid)) { changed = true; continue; }
      if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
        const content = obj.message!.content as Block[];
        const before = content.length;
        obj.message!.content = content.filter((b) => !isThinking(b));
        if ((obj.message!.content as Block[]).length !== before) changed = true;
        if ((obj.message!.content as Block[]).length === 0) { changed = true; continue; }
      }
      if (obj.parentUuid && removed.has(obj.parentUuid)) { obj.parentUuid = nearestSurvivor(obj.parentUuid); changed = true; }
      out.push(JSON.stringify(obj));
    }

    if (!changed) return false;

    // Validate before replacing the canonical file.
    const survivors = new Set<string>();
    for (const line of out) {
      if (!line.trim()) continue;
      try { const o = JSON.parse(line) as Line; if (o.uuid) survivors.add(o.uuid); } catch { /* ignore */ }
    }
    for (const line of out) {
      if (!line.trim()) continue;
      let o: Line;
      try { o = JSON.parse(line) as Line; } catch { continue; }
      const c = o.message?.content;
      if (Array.isArray(c)) {
        if (c.some(isThinking)) { log.warn(`stripThinkingForResume: residual thinking block, aborting for ${sessionId}`); return false; }
        if (o.type === 'assistant' && c.length === 0) { log.warn(`stripThinkingForResume: empty assistant content, aborting for ${sessionId}`); return false; }
      }
      if (o.parentUuid && !survivors.has(o.parentUuid)) { log.warn(`stripThinkingForResume: dangling parent, aborting for ${sessionId}`); return false; }
    }

    const tmpPath = `${jsonlPath}.tmp.${Date.now()}`;
    writeFileSync(tmpPath, out.join('\n'), 'utf8');
    renameSync(tmpPath, jsonlPath);
    // A rewrite, not an append (Story 66.2): the shrunken size alone does not always reach the
    // cache, and an on-disk copy outlives the process. The memory entry goes now; the copy is
    // removed ahead of the next read of this transcript (same per-transcript order).
    void claudeTranscriptCache.invalidate(jsonlPath);
    return true;
  }

  /**
   * Get the sessions-index.json path for a project
   */
  getSessionsIndexPath(projectPath: string): string {
    return path.join(this.getSessionsDir(projectPath), 'sessions-index.json');
  }

  /**
   * List all sessions for a project from sessions-index.json
   */
  async listSessions(projectPath: string): Promise<SessionInfo[]> {
    const indexPath = this.getSessionsIndexPath(projectPath);

    try {
      const index = (await readSessionsIndexJson(indexPath)) as SessionsIndex;

      if (!index.entries || !Array.isArray(index.entries)) {
        return [];
      }

      const projectSlug = this.encodeProjectPath(projectPath);

      return index.entries.map((entry: SessionIndexEntry) => ({
        sessionId: entry.sessionId,
        projectSlug,
        firstPrompt: entry.firstPrompt,
        messageCount: entry.messageCount,
        created: new Date(entry.created),
        modified: new Date(entry.modified),
      }));
    } catch {
      // File doesn't exist or is invalid
      return [];
    }
  }

  /**
   * Check if a session exists in the sessions-index.json
   */
  async sessionExists(projectPath: string, sessionId: string): Promise<boolean> {
    const sessions = await this.listSessions(projectPath);
    return sessions.some((s) => s.sessionId === sessionId);
  }

  /**
   * Get a specific session by ID
   */
  async getSession(projectPath: string, sessionId: string): Promise<SessionInfo | null> {
    const sessions = await this.listSessions(projectPath);
    return sessions.find((s) => s.sessionId === sessionId) || null;
  }

  /**
   * Validate session ID format (basic validation)
   * Session IDs from Claude Code are typically alphanumeric with hyphens
   */
  isValidSessionId(sessionId: string): boolean {
    if (!sessionId || typeof sessionId !== 'string') {
      return false;
    }
    // Allow alphanumeric characters, hyphens, and underscores
    return /^[a-zA-Z0-9_-]+$/.test(sessionId);
  }

  // Story 3.3: Session List API methods

  /**
   * Get original project path from projectSlug
   * @param projectSlug The folder name in ~/.claude/projects/
   * @returns Original project path or null if not found
   */
  async getProjectPathBySlug(projectSlug: string): Promise<string | null> {
    const projectDir = path.join(this.claudeProjectsDir, projectSlug);
    const indexPath = path.join(projectDir, 'sessions-index.json');

    try {
      const index = (await readSessionsIndexJson(indexPath)) as { originalPath?: string };
      return index.originalPath || null;
    } catch {
      return null;
    }
  }

  /**
   * Truncate text to specified length with ellipsis
   */
  truncateFirstPrompt(text: string, maxLength: number = 100): string {
    if (!text) return '';
    // BS-16 UX-001: the SDK transcript keeps the engine-only saved-path note, so
    // an attachment-with-no-prompt send would otherwise preview as the bracketed
    // instruction rather than as (empty) what the user typed.
    const cleaned = parseTextAttachmentNote(cleanCommandTags(text)).text;
    if (!cleaned) return '';
    // Use first non-empty line as preview
    const firstLine = cleaned.split('\n').find(line => line.trim())?.trim() || '';
    if (!firstLine) return '';
    if (firstLine.length <= maxLength) return firstLine;
    return firstLine.slice(0, maxLength - 3) + '...';
  }

  /**
   * Safely parse ISO date string for sorting
   * Returns 0 for invalid dates to push them to the end
   */
  private parseDate(dateStr: string): number {
    const timestamp = Date.parse(dateStr);
    return isNaN(timestamp) ? 0 : timestamp;
  }

  /**
   * Check if a session matches the search query by metadata
   * Matches against session name, session ID, and firstPrompt (case-insensitive)
   */
  matchesMetadata(
    sessionId: string,
    firstPrompt: string,
    queryLower: string,
    sessionNames?: Record<string, string>
  ): boolean {
    if (sessionId.toLowerCase().includes(queryLower)) return true;
    if (firstPrompt && firstPrompt.toLowerCase().includes(queryLower)) return true;
    const name = sessionNames?.[sessionId];
    if (name && name.toLowerCase().includes(queryLower)) return true;
    return false;
  }

  /**
   * Search JSONL file content for a query string
   * Returns true on first match (early termination)
   */
  private async searchFileContent(filePath: string, queryLower: string): Promise<boolean> {
    try {
      const rawMessages = await parseJSONLFile(filePath);
      for (const msg of rawMessages) {
        if (msg.type !== 'user' && msg.type !== 'assistant') continue;
        const content = msg.message?.content;
        if (typeof content === 'string') {
          if (content.toLowerCase().includes(queryLower)) return true;
        } else if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === 'text' && 'text' in block && typeof block.text === 'string') {
              if (block.text.toLowerCase().includes(queryLower)) return true;
            }
          }
        }
      }
    } catch {
      // Skip unparseable files
    }
    return false;
  }

  /**
   * Content search for a fileless codex session (BS-37): stream its rollout's
   * conversation text. A missing or unreadable rollout is a non-match, like an
   * unparseable Claude JSONL.
   */
  private async searchCodexRolloutContent(
    projectSlug: string,
    sessionId: string,
    queryLower: string
  ): Promise<boolean> {
    try {
      const rolloutPath = await this.getCodexRolloutPath(projectSlug, sessionId);
      if (!rolloutPath) return false;
      // A fork restores its source's history too, so its search covers it (RU-08 v2 #1).
      const ancestry = await resolveCodexForkAncestry(rolloutPath, this.codexRolloutLocator(projectSlug))
        .catch(() => []); // an unreadable store still searches the fork's own turns
      return await rolloutContainsConversationText(rolloutPath, queryLower, ancestry);
    } catch {
      return false;
    }
  }

  /**
   * Execute async tasks with bounded concurrency
   */
  private async pMapWithLimit<T, R>(
    items: T[],
    fn: (item: T) => Promise<R>,
    concurrency: number
  ): Promise<R[]> {
    const results: R[] = new Array(items.length);
    let nextIndex = 0;

    const worker = async () => {
      while (nextIndex < items.length) {
        const i = nextIndex++;
        results[i] = await fn(items[i]);
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(concurrency, items.length) }, () => worker())
    );
    return results;
  }

  /**
   * The list's one time rule, shared by every list path so a conversation sorts and shows the
   * same last activity wherever it is listed (RU-09.1.2 v2 #52 — the page path sorted by the
   * index, showed the file, and the full path showed the index):
   *  - Claude: the transcript file's mtime. The index is a cache of it, written at a Hammoc
   *    turn end — stale for a conversation continued outside Hammoc (`claude --resume`) or a
   *    turn end that wrote nothing. A resident engine's close writes untimestamped exit
   *    housekeeping; the closer keeps the file's times then (G-3 pr2-1 · RU-02 v2 verify9 #10),
   *    so the mtime stays the conversation's. Every transcript is stat'd, 8 at a time: ~10µs a file
   *    (verify27 measurement — 2,000 conversations ≈ 20ms). An entry the index lacks or holds
   *    at another time is queued for the background backfill, so its message count is right
   *    from the next read on.
   *  - codex: the later of the record's time and its rollout's mtime. `codex resume` outside
   *    Hammoc writes only the rollout; the record's time is Hammoc's clock at the turn end, a
   *    little after the rollout's write. No recorded rollout (or none there) → the record.
   *  - a running conversation: now (the index refreshes only at its turn end).
   * A transcript gone since the directory read gets no entry.
   */
  private async resolveListActivity(
    projectSlug: string,
    projectDir: string,
    claudeIds: readonly string[],
    index: ReadonlyMap<string, SessionIndexEntry>,
    activeStreamStartTimes: ReadonlyMap<string, number> | undefined,
    nowIso: string,
  ): Promise<Map<string, { ms: number; created: string; modified: string }>> {
    const activity = new Map<string, { ms: number; created: string; modified: string }>();
    const nowMs = Date.parse(nowIso);
    const running = (sessionId: string) => activeStreamStartTimes?.has(sessionId) === true;

    const refresh: string[] = [];
    const stats = await this.pMapWithLimit(
      [...claudeIds], (sid) => statUnlessGone(path.join(projectDir, `${sid}.jsonl`)), 8,
    );
    claudeIds.forEach((sid, i) => {
      const stat = stats[i];
      if (!stat) return;
      const created = stat.birthtime.toISOString();
      if (running(sid)) {
        activity.set(sid, { ms: nowMs, created, modified: nowIso });
        return;
      }
      const ms = stat.mtime.getTime(); // ms precision — what the index's ISO string holds
      activity.set(sid, { ms, created, modified: stat.mtime.toISOString() });
      const cached = index.get(sid);
      if (!cached?.modified || Date.parse(cached.modified) !== ms) refresh.push(sid);
    });

    const codex = [...index.values()].filter((e) => e.provider === 'codex');
    const rollouts = await this.pMapWithLimit(
      codex, async (e) => {
        if (!e.codexRolloutPath) return null;
        // ISSUE-198: Codex compresses an idle rollout to `.jsonl.zst` (keeping its mtime).
        const other = isCompressedRollout(e.codexRolloutPath) ? rolloutIdentity(e.codexRolloutPath) : `${e.codexRolloutPath}.zst`;
        return fs.stat(e.codexRolloutPath).catch(() => fs.stat(other).catch(() => null));
      }, 8,
    );
    codex.forEach((e, i) => {
      if (running(e.sessionId)) {
        activity.set(e.sessionId, { ms: nowMs, created: e.created, modified: nowIso });
        return;
      }
      const recorded = Date.parse(e.modified) || 0;
      const rollout = rollouts[i]?.mtime;
      activity.set(e.sessionId, rollout && rollout.getTime() > recorded
        ? { ms: rollout.getTime(), created: e.created, modified: rollout.toISOString() }
        : { ms: recorded, created: e.created, modified: e.modified });
    });

    // Deduplicated fire-and-forget writes, batched (backfillSessionIndex). Story BS-35 (AC10):
    // not while the project is being relocated — the write would land in a folder the tool is
    // renaming (or overwrite the originalPath it fixed).
    const queued = relocationGate.blocksSlug(projectSlug)
      ? []
      : refresh.filter((sid) => !SessionService.pendingBackfills.has(`${projectSlug}:${sid}`));
    if (queued.length > 0) {
      for (const sid of queued) SessionService.pendingBackfills.add(`${projectSlug}:${sid}`);
      this.backfillSessionIndex(projectSlug, queued);
    }
    return activity;
  }

  /**
   * List sessions for API response (by projectSlug)
   * - Sorted by modified descending (AC 3)
   * - firstPrompt truncated to 100 chars (AC 4)
   * - Also scans for .jsonl files not yet in sessions-index.json
   * - Supports search by query and content search (Story 23.1)
   */
  async listSessionsBySlug(
    projectSlug: string,
    params: SessionListParams & {
      sessionNames?: Record<string, string>;
      /**
       * Turn start times (ms) of sessions with a running stream. A streaming session's
       * last activity is "now" — the index cache only refreshes at turn end, so without
       * this override a mid-turn list fetch would sort the session by its previous turn.
       */
      activeStreamStartTimes?: Map<string, number>;
      /**
       * User-pinned sessions (from .hammoc/pinned-sessions.json). Pinned sessions
       * sort above everything else — including streaming sessions (owner decision),
       * and only in the default list: search results keep pure recency ordering.
       * Sorting happens before pagination, so pinned sessions land on page 1.
       */
      pinnedSessionIds?: Set<string>;
      /**
       * BS-34: the session-list group of a session (undefined = none). In the
       * paginated default list a group's members are pulled up to its
       * best-ranked member and a page never ends inside a group — it runs to
       * the group's end (more than `limit` rows), so offsets stay row counts.
       * Search results ignore it (a flat recency list).
       */
      groupOf?: (sessionId: string) => string | undefined;
    } = {}
  ): Promise<{ sessions: SessionListItem[]; total: number; contentScan?: SessionContentScan } | null> {
    const {
      includeEmpty = false,
      limit = 0,
      offset = 0,
      query,
      searchContent,
      contentScanLimit = DEFAULT_CONTENT_SCAN_LIMIT,
      sessionNames,
      activeStreamStartTimes,
      pinnedSessionIds,
      groupOf,
    } = params;
    const nowIso = new Date().toISOString();
    const queryLower = query?.toLowerCase();
    // Sort tiers: pinned > streaming (activity is "now") > most recent activity;
    // ties (concurrent streams share "now") break by most recently started turn.
    // The pin tier is suppressed during search — pinning shapes the default list,
    // not search results.
    const streamRank = (sessionId: string) => (activeStreamStartTimes?.has(sessionId) ? 1 : 0);
    const pinRank = queryLower
      ? () => 0
      : (sessionId: string) => (pinnedSessionIds?.has(sessionId) ? 1 : 0);
    const byActivityDesc = (a: { mtimeMs: number; sessionId: string }, b: { mtimeMs: number; sessionId: string }) =>
      (pinRank(b.sessionId) - pinRank(a.sessionId)) ||
      (streamRank(b.sessionId) - streamRank(a.sessionId)) ||
      (b.mtimeMs - a.mtimeMs) ||
      ((activeStreamStartTimes?.get(b.sessionId) ?? 0) - (activeStreamStartTimes?.get(a.sessionId) ?? 0));
    const projectDir = path.join(this.claudeProjectsDir, projectSlug);
    const indexPath = path.join(projectDir, 'sessions-index.json');

    // Check if project directory exists
    if (!existsSync(projectDir)) {
      return null;
    }

    // Fast path: use index as metadata cache, stat for sort, parse only missing.
    // A file deleted mid-listing is skipped; any other failure reaches the caller — never a
    // successful "no sessions" (RU-09.1.2 v2 #21).
    if (limit > 0) {
      // Load sessions-index.json as metadata cache (non-blocking)
      const indexMap = new Map<string, SessionIndexEntry>();
      try {
        const index = (await readSessionsIndexJson(indexPath)) as SessionsIndex;
        if (index.entries && Array.isArray(index.entries)) {
          for (const entry of index.entries) {
            indexMap.set(entry.sessionId, entry);
          }
        }
      } catch {
        // Index missing or invalid — will fall back to JSONL parsing
      }
      // A cached "empty" verdict is stale for a running session: the entry may have been
      // written before its first prompt landed, and the index refreshes only at turn end.
      // Resolve those from the file instead (RU-09.1.2 v2 #10).
      for (const sid of activeStreamStartTimes?.keys() ?? []) {
        const cached = indexMap.get(sid);
        if (cached && !cached.firstPrompt && cached.provider !== 'codex') indexMap.delete(sid);
      }

      const files = await timeRequestStage('sessions.list', () => fs.readdir(projectDir));
      const jsonlFiles = files.filter(f => f.endsWith('.jsonl'));

      // Sort keys follow the list's one time rule (RU-09.1.2 v2 #52); the rows below reuse them.
      const activity = await timeRequestStage('sessions.activity', () => this.resolveListActivity(
        projectSlug, projectDir, jsonlFiles.map(f => f.replace('.jsonl', '')), indexMap, activeStreamStartTimes, nowIso,
      ), jsonlFiles.length);
      const fileEntries: { file: string; sessionId: string; mtimeMs: number }[] = [];
      for (const file of jsonlFiles) {
        const sessionId = file.replace('.jsonl', '');
        const time = activity.get(sessionId);
        if (time) fileEntries.push({ file, sessionId, mtimeMs: time.ms }); // none: deleted since the directory read
      }

      // Story 41.3: include FILELESS codex entries — a provider:'codex' session
      // has no .jsonl in the Claude projects dir; the index entry itself is the
      // Hammoc record (history lives in the Codex rollout store).
      const filelessIds = new Set<string>();
      for (const entry of indexMap.values()) {
        if (entry.provider === 'codex') {
          filelessIds.add(entry.sessionId);
          fileEntries.push({
            file: `${entry.sessionId}.jsonl`, // virtual name — fileless entries are never stat'd
            sessionId: entry.sessionId,
            mtimeMs: activity.get(entry.sessionId)!.ms,
          });
        }
      }

      // Sort by modified time descending (streaming sessions pinned to "now")
      fileEntries.sort(byActivityDesc);

      // When search is active, resolve cache misses for filtering
      let candidates = fileEntries;
      if (queryLower) {
        const cacheMisses = fileEntries.filter(({ sessionId }) => !indexMap.has(sessionId));
        if (cacheMisses.length > 0) {
          await this.pMapWithLimit(cacheMisses, async ({ file, sessionId }) => {
            const meta = await parseJSONLSessionMeta(path.join(projectDir, file));
            if (meta) {
              indexMap.set(sessionId, {
                sessionId,
                firstPrompt: meta.firstPrompt,
                messageCount: meta.messageCount,
                created: '',
                modified: '',
              });
            }
          }, 8);
        }

        // Pre-filter empty sessions
        if (!includeEmpty) {
          candidates = fileEntries.filter(({ sessionId }) => {
            const cached = indexMap.get(sessionId);
            return cached ? !!cached.firstPrompt : false;
          });
        }

        const metadataMatched = new Set<string>();
        const metadataFiltered = candidates.filter(({ sessionId }) => {
          const cached = indexMap.get(sessionId);
          const firstPrompt = cached?.firstPrompt || '';
          if (this.matchesMetadata(sessionId, firstPrompt, queryLower, sessionNames)) {
            metadataMatched.add(sessionId);
            return true;
          }
          return false;
        });

        let contentScan: SessionContentScan | undefined;
        if (searchContent) {
          // Content search for sessions not already matched by metadata, capped
          // at contentScanLimit (default 100) across both engines. Fileless codex
          // entries search their rollout in the Codex store (BS-37).
          const unmatchedAll = candidates
            .filter(({ sessionId }) => !metadataMatched.has(sessionId));
          const unmatchedCandidates = unmatchedAll.slice(0, contentScanLimit);
          contentScan = { scanned: unmatchedCandidates.length, scannable: unmatchedAll.length };

          const contentMatched = await this.pMapWithLimit(
            unmatchedCandidates,
            async (entry) => {
              const matched = filelessIds.has(entry.sessionId)
                ? await this.searchCodexRolloutContent(projectSlug, entry.sessionId, queryLower)
                : await this.searchFileContent(path.join(projectDir, entry.file), queryLower);
              return matched ? entry : null;
            },
            8
          );

          const contentHits = contentMatched.filter(
            (e): e is (typeof candidates)[number] => e !== null
          );
          candidates = [...metadataFiltered, ...contentHits];
          // Re-sort after merging
          candidates.sort(byActivityDesc);
        } else {
          candidates = metadataFiltered;
        }

        const topFiles = candidates.slice(offset, offset + limit);
        const sessions = topFiles.map(({ sessionId }) => {
          const cached = indexMap.get(sessionId)!;
          const time = activity.get(sessionId)!;
          return {
            sessionId,
            firstPrompt: this.truncateFirstPrompt(cached.firstPrompt),
            messageCount: cached.messageCount,
            created: time.created,
            modified: time.modified,
            ...(cached.provider && { provider: cached.provider }),
          };
        });
        return { sessions, total: candidates.length, ...(contentScan && { contentScan }) };
      }

      // No search: use streaming pagination — resolve only until page is filled
      // BS-34: a group's members sit together at its best-ranked member.
      const groupKeys = new Map<string, string>();
      if (groupOf) {
        const members = new Map<string, typeof fileEntries>();
        for (const entry of fileEntries) {
          const group = groupOf(entry.sessionId);
          if (group === undefined) continue;
          groupKeys.set(entry.sessionId, group);
          const list = members.get(group);
          if (list) list.push(entry);
          else members.set(group, [entry]);
        }
        if (members.size > 0) {
          const clustered: typeof fileEntries = [];
          const placed = new Set<string>();
          for (const entry of fileEntries) {
            const group = groupKeys.get(entry.sessionId);
            if (group === undefined) clustered.push(entry);
            else if (!placed.has(group)) {
              placed.add(group);
              clustered.push(...members.get(group)!);
            }
          }
          candidates = clustered;
        }
      }
      // Pre-filter known-empty sessions from index cache
      if (!includeEmpty) {
        candidates = candidates.filter(({ sessionId }) => {
          const cached = indexMap.get(sessionId);
          // Known empty from cache → exclude
          if (cached && !cached.firstPrompt) return false;
          // Known non-empty from cache, or cache miss (needs resolve) → keep
          return true;
        });
      }

      // Walk candidates in order, resolving cache misses on demand,
      // skipping empties, until we collect enough for the requested page.
      // Stop resolving once page is filled — use remaining candidate count as total estimate.
      const sessions: SessionListItem[] = [];
      let skipped = 0;
      let scannedCount = 0;

      for (const { file, sessionId } of candidates) {
        scannedCount++;
        const cached = indexMap.get(sessionId);
        let firstPrompt: string;
        let messageCount: number;

        if (cached) {
          firstPrompt = cached.firstPrompt;
          messageCount = cached.messageCount;
        } else {
          // Cache miss — resolve lazily
          const meta = await parseJSONLSessionMeta(path.join(projectDir, file));
          if (!meta) continue;
          firstPrompt = meta.firstPrompt;
          messageCount = meta.messageCount;
          // Populate cache for potential future pages
          indexMap.set(sessionId, { sessionId, firstPrompt, messageCount, created: '', modified: '' });
        }

        // A running session is not empty — its first prompt may not be on disk yet (#10).
        if (!includeEmpty && !firstPrompt && !activeStreamStartTimes?.has(sessionId)) continue;

        if (skipped < offset) { skipped++; continue; }
        // BS-34: a full page still takes the rest of the group it ended in.
        const lastGroup = sessions.length > 0 ? groupKeys.get(sessions[sessions.length - 1].sessionId) : undefined;
        if (sessions.length < limit || (lastGroup !== undefined && groupKeys.get(sessionId) === lastGroup)) {
          const time = activity.get(sessionId)!;
          sessions.push({
            sessionId,
            firstPrompt: firstPrompt ? this.truncateFirstPrompt(firstPrompt) : '',
            messageCount,
            created: time.created,
            modified: time.modified,
            ...(cached?.provider && { provider: cached.provider }),
          });
        } else {
          // Page filled — stop scanning. This candidate is not on the page, so it is one of
          // the remaining ones the total counts (RU-09.1.2 v2 #7).
          scannedCount--;
          break;
        }
      }

      // Estimate total: sessions found so far + remaining unscanned candidates
      const remaining = candidates.length - scannedCount;
      const total = offset + sessions.length + (remaining > 0 ? remaining : 0);

      return { sessions, total };
    }

    // Full path: build complete session map from index + file scan.
    // Index seeding carries fileless codex entries too — no file-existence
    // check for them, so provider:'codex' records survive as-is (Story 41.3).
    const sessionMap = new Map<string, SessionListItem>();
    // Keep raw firstPrompt (full text) for search matching
    const rawFirstPromptMap = new Map<string, string>();
    // Track fileless codex entries so content search can skip them gracefully
    const filelessFullPathIds = new Set<string>();

    let indexEntries: SessionIndexEntry[] = [];
    try {
      const index = (await readSessionsIndexJson(indexPath)) as SessionsIndex;
      if (index.entries && Array.isArray(index.entries)) indexEntries = index.entries;
    } catch {
      // Index file doesn't exist or is invalid - continue with file scan
    }

    // null = the directory could not be read: keep what the index has
    let jsonlIds: string[] | null = null;
    try {
      jsonlIds = (await timeRequestStage('sessions.list', () => fs.readdir(projectDir))).filter(f => f.endsWith('.jsonl')).map(f => f.replace('.jsonl', ''));
    } catch {
      // Failed to read directory - return what we have from index
    }
    // The page path's time rule too (RU-09.1.2 v2 #52) — an unreadable directory keeps the
    // index's times for its Claude entries.
    const activity = await timeRequestStage('sessions.activity', () => this.resolveListActivity(
      projectSlug, projectDir, jsonlIds ?? [], new Map(indexEntries.map((e) => [e.sessionId, e])), activeStreamStartTimes, nowIso,
    ), jsonlIds?.length ?? 0);

    // The page path's rules, so a refresh does not change the list (RU-09.1.2 v2 #9, #20):
    // a Claude session is listed by its file — an entry whose file is gone (deleted, or a
    // temporary session cleaned up) is no session — and a cached empty prompt is empty,
    // except for a running session, which is resolved from its file below (#10).
    const knownEmpty = new Set<string>();
    for (const entry of indexEntries) {
      const isCodex = entry.provider === 'codex';
      const time = activity.get(entry.sessionId);
      if (!isCodex && jsonlIds && !time) continue;
      if (!entry.firstPrompt && !includeEmpty) {
        if (isCodex || !activeStreamStartTimes?.has(entry.sessionId)) knownEmpty.add(entry.sessionId);
        continue;
      }
      rawFirstPromptMap.set(entry.sessionId, entry.firstPrompt);
      if (isCodex) filelessFullPathIds.add(entry.sessionId);
      sessionMap.set(entry.sessionId, {
        sessionId: entry.sessionId,
        firstPrompt: this.truncateFirstPrompt(entry.firstPrompt),
        messageCount: entry.messageCount,
        created: time?.created ?? entry.created,
        modified: time?.modified ?? entry.modified,
        ...(entry.provider && { provider: entry.provider }),
      });
    }

    // Scan for .jsonl files not in index (SDK may not have updated index yet)
    for (const sessionId of jsonlIds ?? []) {
      if (sessionMap.has(sessionId) || knownEmpty.has(sessionId)) continue;
      const filePath = path.join(projectDir, `${sessionId}.jsonl`);
      const time = activity.get(sessionId);
      if (!time) continue; // deleted since the directory read

      const meta = await parseJSONLSessionMeta(filePath);
      // An unreadable file is skipped, as the page path does — listing it as an empty
      // session would offer a real conversation to "delete empty sessions" (RU-09.2.1 v2 #4).
      if (!meta) continue;
      // A running session is not empty — its first prompt may not be on disk yet (#10).
      if (meta.firstPrompt || includeEmpty || activeStreamStartTimes?.has(sessionId)) {
        if (meta.firstPrompt) rawFirstPromptMap.set(sessionId, meta.firstPrompt);
        sessionMap.set(sessionId, {
          sessionId,
          firstPrompt: meta.firstPrompt ? this.truncateFirstPrompt(meta.firstPrompt) : '',
          messageCount: meta.messageCount,
          created: time.created,
          modified: time.modified,
        });
      }
    }

    if (sessionMap.size === 0) {
      return { sessions: [], total: 0 };
    }

    // Streaming sessions' last activity is "now" — override the stale on-disk timestamp
    if (activeStreamStartTimes) {
      for (const sid of activeStreamStartTimes.keys()) {
        const active = sessionMap.get(sid);
        if (active) active.modified = nowIso;
      }
    }

    // The page path's tiers: pinned > streaming (RU-09.1.2 v2 #8).
    const byModifiedDesc = (a: SessionListItem, b: SessionListItem) =>
      (pinRank(b.sessionId) - pinRank(a.sessionId)) ||
      (streamRank(b.sessionId) - streamRank(a.sessionId)) ||
      (this.parseDate(b.modified) - this.parseDate(a.modified)) ||
      ((activeStreamStartTimes?.get(b.sessionId) ?? 0) - (activeStreamStartTimes?.get(a.sessionId) ?? 0));

    // Sort by modified descending (AC 3)
    let sorted = [...sessionMap.values()].sort(byModifiedDesc);

    // Apply search filter for full path
    let contentScan: SessionContentScan | undefined;
    if (queryLower) {
      const metadataMatched = new Set<string>();
      const metadataFiltered = sorted.filter((s) => {
        const rawPrompt = rawFirstPromptMap.get(s.sessionId) || '';
        if (this.matchesMetadata(s.sessionId, rawPrompt, queryLower, sessionNames)) {
          metadataMatched.add(s.sessionId);
          return true;
        }
        return false;
      });

      if (searchContent) {
        // Content search for sessions not already matched, capped at
        // contentScanLimit (default 100) across both engines. Fileless codex
        // entries search their rollout in the Codex store (BS-37).
        const unmatchedAll = sorted
          .filter((s) => !metadataMatched.has(s.sessionId));
        const unmatched = unmatchedAll.slice(0, contentScanLimit);
        contentScan = { scanned: unmatched.length, scannable: unmatchedAll.length };

        const contentHits: SessionListItem[] = [];
        for (const s of unmatched) {
          const matched = filelessFullPathIds.has(s.sessionId)
            ? await this.searchCodexRolloutContent(projectSlug, s.sessionId, queryLower)
            : await this.searchFileContent(path.join(projectDir, `${s.sessionId}.jsonl`), queryLower);
          if (matched) contentHits.push(s);
        }

        sorted = [...metadataFiltered, ...contentHits];
        sorted.sort(byModifiedDesc);
      } else {
        sorted = metadataFiltered;
      }
    }

    return { sessions: sorted, total: sorted.length, ...(contentScan && { contentScan }) };
  }

  // Session deletion methods

  /**
   * Remove a session entry from sessions-index.json
   */
  private async removeFromSessionsIndex(projectSlug: string, sessionId: string): Promise<void> {
    await this.removeMultipleFromSessionsIndex(projectSlug, new Set([sessionId]));
  }

  /**
   * Remove multiple session entries from sessions-index.json in one write.
   * Runs under the index lock like every other index write, so it orders
   * against an in-flight codex turn-end write instead of racing it.
   */
  private async removeMultipleFromSessionsIndex(projectSlug: string, sessionIds: Set<string>): Promise<void> {
    await this.withIndexLock(projectSlug, async () => {
      // A parked codex record goes with its session — left behind, it would
      // let the turn end write the deleted session back.
      for (const sessionId of sessionIds) {
        SessionService.pendingCodexEntries.delete(this.codexParkKey(projectSlug, sessionId));
      }
      const indexPath = path.join(this.claudeProjectsDir, projectSlug, 'sessions-index.json');
      let index: SessionsIndex;
      try {
        index = JSON.parse(await fs.readFile(indexPath, 'utf-8'));
        if (!Array.isArray(index.entries)) return;
      } catch {
        // Index file doesn't exist or is invalid - skip
        return;
      }
      const before = index.entries.length;
      index.entries = index.entries.filter(e => !sessionIds.has(e.sessionId));
      if (index.entries.length < before) {
        // A failed write throws: for a codex session the entry is the record, so its delete
        // must not report success (or go on to remove the rollout) (RU-09.1.2 v2 #13).
        await writeSessionsIndex(indexPath, index);
      }
    });
  }

  /**
   * The `<sessionId>/` folder the engine keeps beside a transcript (subagent transcripts,
   * large tool results) goes with the session (RU-09.1.2 v2 #14), and so does the rewind
   * marker `<sessionId>.rewind-dirty` beside it (RU-09.1.2 v2 #30). Best-effort.
   */
  private async removeSessionFolder(projectSlug: string, sessionId: string): Promise<void> {
    if (!this.isValidPathParam(sessionId)) return; // never a path that could name the project folder
    const projectDir = this.getProjectDir(projectSlug);
    await fs.rm(path.join(projectDir, sessionId), { recursive: true, force: true }).catch((err) => {
      log.warn(`Failed to remove the session folder of ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
    });
    await fs.rm(path.join(projectDir, `${sessionId}.rewind-dirty`), { force: true }).catch((err) => {
      log.warn(`Failed to remove the rewind marker of ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /**
   * What the Claude engine keeps under a session's id beside the projects folder — the
   * pre-edit file copies for its file rewind (`file-history/<id>/`) and `session-env/<id>/` —
   * goes with a Claude session, as a Codex delete removes its rollout (RU-09.1.2 v2 #31).
   * A fork does not lean on its parent's copies: its first turn links them into its own
   * folder, and its rewind still restores after the parent's folder is gone (measured on the
   * bundled engine 0.3.310). Best-effort.
   */
  private async removeClaudeEngineFolders(sessionId: string): Promise<void> {
    // claudeEngineFoldersOf names none for an id that could name the root folder.
    for (const folder of this.claudeEngineFoldersOf(sessionId)) {
      await fs.rm(folder, { recursive: true, force: true }).catch((err) => {
        log.warn(`Failed to remove the engine folder ${folder}: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }

  /**
   * Unlink a session's transcript. A missing one is nothing to delete, for either engine
   * (RU-09.1.2 v2 #42); any other failure is the delete's failure — except for a codex
   * session, whose record is its index entry and which has no transcript of its own.
   */
  private async unlinkTranscript(filePath: string, isCodex: boolean): Promise<void> {
    try {
      await fs.unlink(filePath);
    } catch (err) {
      if (isCodex || (err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
  }

  /**
   * A deleted codex session goes from the engine's own store: the engine's `thread/delete`
   * removes the rollout and the thread's state rows (first prompt, title, read receipt,
   * auto-review feedback), and the auto-review threads the engine made for it go the same
   * way (RU-09.1.2 v2 #43 — measured on the pinned engine 0.164.0). A thread the engine did
   * not delete (engine not installed or not starting, a request failing) falls back to
   * unlinking its rollout. Best-effort: never changes the delete's result.
   *
   * Forks (RU-09.1.2 v2 #44): a fork's rollout holds only a cut into its source's, so the
   * source's rollout is the fork's earlier conversation. Hence:
   * - a thread the engine refuses because a fork still references it stays in the engine's
   *   store — it is gone from Hammoc (its index entry is) and goes from the engine with its
   *   last fork (one the Codex app's attached side chat hangs off is refused and kept the same
   *   way, 0.177.4). The fallback unlink never overrides that refusal, and never unlinks a rollout
   *   a session the project still lists forks from;
   * - within one delete, forks go before their sources;
   * - once a fork is gone, its source is deleted again if Hammoc no longer lists it — up the
   *   chain, for a fork of a fork (measured on 0.164.0, a fresh app-server).
   */
  private async deleteCodexThreads(
    projectSlug: string,
    threads: ReadonlyArray<{ sessionId: string; codexRolloutPath?: string }>,
  ): Promise<void> {
    const gone = new Set<string>();
    let round: Array<{ sessionId: string; codexRolloutPath?: string }> = [...threads];
    for (let depth = 0; round.length > 0 && depth < MAX_FORK_SOURCE_DEPTH; depth++) {
      // Read before the rollouts go: the source each thread's history is cut from.
      const sourceOf = new Map<string, string>();
      for (const t of round) {
        const source = await this.codexForkSourceOf(t.sessionId, t.codexRolloutPath);
        if (source) sourceOf.set(t.sessionId, source);
      }
      const ordered = forksBeforeSources(round, sourceOf);
      let deleted: ReadonlySet<string> = new Set();
      let stillReferenced: ReadonlySet<string> = new Set();
      if (this.codexThreadDeleter) {
        try {
          ({ deleted, stillReferenced } = await this.codexThreadDeleter(ordered.map((t) => t.sessionId)));
        } catch (err) {
          log.warn(`Codex engine delete failed, removing the rollouts directly: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      let forkedFrom: ReadonlySet<string> | null | undefined;
      for (const t of ordered) {
        if (deleted.has(t.sessionId)) {
          gone.add(t.sessionId);
          continue;
        }
        if (stillReferenced.has(t.sessionId)) continue; // the engine keeps it for its fork
        if (forkedFrom === undefined) forkedFrom = await this.codexForkSourcesOfListedSessions(projectSlug);
        if (forkedFrom === null || forkedFrom.has(t.sessionId)) {
          log.info(`Codex rollout of ${t.sessionId} kept: a session the project lists may fork from it`);
          continue;
        }
        await this.deleteCodexRollout(t.sessionId, t.codexRolloutPath);
        gone.add(t.sessionId);
      }
      // The sources the forks that just went held, which Hammoc no longer lists, go now (one
      // the engine refused in this round — its fork not yet gone then — included).
      const released = new Set<string>();
      for (const t of ordered) {
        const source = sourceOf.get(t.sessionId);
        if (source && gone.has(t.sessionId) && !gone.has(source)) released.add(source);
      }
      if (released.size === 0) return;
      const listed = await this.listedSessionIds(projectSlug);
      if (listed === null) return; // unreadable index: a source it may still list is left alone
      round = [...released].filter((id) => !listed.has(id)).map((sessionId) => ({ sessionId }));
    }
  }

  /** The thread a codex session's fork history is cut from (its rollout's first line); null if none. */
  private async codexForkSourceOf(sessionId: string, cachedPath?: string): Promise<string | null> {
    const rollout = (cachedPath && existingRolloutForm(cachedPath)) || await this.findCodexRolloutFile(sessionId).catch(() => null);
    if (!rollout) return null;
    return (await readCodexForkBase(rollout).catch(() => null))?.threadId ?? null;
  }

  /**
   * Ids the project's index and parked records still hold; null when the index cannot be read.
   * A project folder that is gone (a project delete) holds none.
   */
  private async listedSessionIds(projectSlug: string): Promise<Set<string> | null> {
    let index: SessionsIndex | null;
    try {
      index = await this.readSessionsIndex(projectSlug, true);
    } catch {
      return null;
    }
    const ids = new Set((index?.entries ?? []).map((e) => e.sessionId));
    const prefix = this.codexParkKey(projectSlug, '');
    for (const key of SessionService.pendingCodexEntries.keys()) {
      if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
    }
    return ids;
  }

  /**
   * The fork sources of the codex sessions the project still lists (index and parked records) —
   * rollouts the engine-less fallback must not unlink. null when the index cannot be read.
   */
  private async codexForkSourcesOfListedSessions(projectSlug: string): Promise<Set<string> | null> {
    let index: SessionsIndex | null;
    try {
      index = await this.readSessionsIndex(projectSlug, true);
    } catch {
      return null;
    }
    const listed = new Map<string, string | undefined>();
    for (const e of index?.entries ?? []) {
      if (e.provider === 'codex') listed.set(e.sessionId, e.codexRolloutPath);
    }
    const prefix = this.codexParkKey(projectSlug, '');
    for (const [key, entry] of SessionService.pendingCodexEntries) {
      if (key.startsWith(prefix) && !listed.has(entry.sessionId)) listed.set(entry.sessionId, entry.codexRolloutPath);
    }
    const sources = new Set<string>();
    for (const [sessionId, rolloutPath] of listed) {
      const source = await this.codexForkSourceOf(sessionId, rolloutPath);
      if (source) sources.add(source);
    }
    return sources;
  }

  /**
   * Delete a single session (.jsonl file + index entry).
   *
   * Codex entries (provider:'codex') are FILELESS in the Claude projects dir:
   * the `.jsonl` unlink tolerates ENOENT, the index-entry removal is the real
   * delete, and the thread goes from the engine's store best-effort (Hammoc delete
   * = gone from Hammoc; an orphaned rollout would resurface the session in
   * Codex's own picker).
   *
   * A Claude session the list shows before its transcript exists (opened, nothing sent)
   * has nothing on disk to unlink — that is not a failure: the rest of the delete runs,
   * so the records Hammoc already keeps under its id go too (RU-09.1.2 v2 #42).
   */
  async deleteSession(projectSlug: string, sessionId: string): Promise<void> {
    // A parked codex record (its index write never landed) is the session's
    // record all the same.
    const entry = (await this.getSessionIndexEntry(projectSlug, sessionId))
      ?? SessionService.pendingCodexEntries.get(this.codexParkKey(projectSlug, sessionId));
    const isCodex = entry?.provider === 'codex';
    const filePath = this.getSessionFilePath(projectSlug, sessionId);
    await this.unlinkTranscript(filePath, isCodex);
    // Story 66.2: the on-disk copy goes with it, ahead of any later read of this id.
    void claudeTranscriptCache.invalidate(filePath);
    await this.removeSessionFolder(projectSlug, sessionId);
    if (!isCodex) await this.removeClaudeEngineFolders(sessionId);
    // Story 27.2: Clean up stored images for the deleted session
    const { imageStorageService } = await import('./imageStorageService.js');
    await imageStorageService.deleteSessionImages(projectSlug, sessionId);
    await this.removeFromSessionsIndex(projectSlug, sessionId);
    if (isCodex) {
      await this.deleteCodexThreads(projectSlug, [{ sessionId, codexRolloutPath: entry?.codexRolloutPath }]);
      const { codexRolloutCache } = await import('./codexRolloutCache.js');
      await codexRolloutCache.invalidate(sessionId, this.getProjectDir(projectSlug));
    }
  }

  /**
   * Delete multiple sessions (batch)
   * Returns count of successfully deleted and failed sessions
   *
   * `stillDeletable`: judged again right before each session's first deleting step — one it
   * answers false for (a turn started there meanwhile) is left untouched and listed in
   * `skipped` (RU-05.3 v2 #6).
   */
  async deleteSessions(
    projectSlug: string,
    sessionIds: string[],
    stillDeletable?: (sessionId: string) => boolean,
  ): Promise<{ deleted: number; failed: number; skipped?: string[]; deletedIds: string[] }> {
    let failed = 0;
    const skipped: string[] = [];
    const deletedIds = new Set<string>();
    // Codex sessions whose fileless record goes with the index write below
    const codexDeleting = new Map<string, SessionIndexEntry>();
    // One index read up front — codex entries are fileless (unlink tolerated)
    const codexEntries = new Map<string, SessionIndexEntry>();
    try {
      const index = await this.readSessionsIndex(projectSlug);
      for (const e of index?.entries ?? []) {
        if (e.provider === 'codex') codexEntries.set(e.sessionId, e);
      }
    } catch {
      // Index unreadable — treat all as claude (file-backed)
    }
    for (const sessionId of sessionIds) {
      const parked = SessionService.pendingCodexEntries.get(this.codexParkKey(projectSlug, sessionId));
      if (parked && !codexEntries.has(sessionId)) codexEntries.set(sessionId, parked);
    }

    for (const sessionId of sessionIds) {
      if (!this.isValidPathParam(sessionId)) {
        failed++;
        continue;
      }
      if (stillDeletable && !stillDeletable(sessionId)) {
        skipped.push(sessionId);
        continue;
      }
      const codexEntry = codexEntries.get(sessionId);
      try {
        const filePath = this.getSessionFilePath(projectSlug, sessionId);
        await this.unlinkTranscript(filePath, !!codexEntry);
        void claudeTranscriptCache.invalidate(filePath);
        if (codexEntry) {
          deletedIds.add(sessionId);
          codexDeleting.set(sessionId, codexEntry);
          continue; // the rest of a codex delete follows its index removal below
        }
        await this.removeSessionFolder(projectSlug, sessionId);
        await this.removeClaudeEngineFolders(sessionId);
        // Story 27.2: Clean up stored images for the deleted session
        const { imageStorageService } = await import('./imageStorageService.js');
        await imageStorageService.deleteSessionImages(projectSlug, sessionId);
        deletedIds.add(sessionId);
      } catch {
        failed++;
      }
    }

    // Remove all deleted sessions from index in one write
    if (deletedIds.size > 0) {
      try {
        await this.removeMultipleFromSessionsIndex(projectSlug, deletedIds);
      } catch (err) {
        // A codex session's entry is its only record: it was not deleted, and its rollout and
        // images stay (RU-09.1.2 v2 #13). A Claude session's file is already gone.
        log.warn(`deleteSessions: index removal failed for ${projectSlug}: ${err instanceof Error ? err.message : String(err)}`);
        for (const sessionId of codexDeleting.keys()) deletedIds.delete(sessionId);
        failed += codexDeleting.size;
        codexDeleting.clear();
      }
    }
    if (codexDeleting.size > 0) {
      const { imageStorageService } = await import('./imageStorageService.js');
      for (const sessionId of codexDeleting.keys()) await imageStorageService.deleteSessionImages(projectSlug, sessionId);
      // One engine process for the whole batch.
      await this.deleteCodexThreads(projectSlug, [...codexDeleting].map(([sessionId, e]) => ({ sessionId, codexRolloutPath: e.codexRolloutPath })));
      const { codexRolloutCache } = await import('./codexRolloutCache.js');
      for (const sessionId of codexDeleting.keys()) await codexRolloutCache.invalidate(sessionId, this.getProjectDir(projectSlug));
    }

    const deleted = deletedIds.size;
    return { deleted, failed, ...(stillDeletable && { skipped }), deletedIds: [...deletedIds] };
  }

  /**
   * RU-09.1.1 v2 #31: the sessions a project delete takes with its record folder — read
   * before the folder goes, since the index, the transcripts and the parked codex records
   * are how they are known. Index entries (codex ones with their rollout path), transcript
   * file names (a project with no or a broken index), and codex records whose index write
   * never landed. Unreadable parts add nothing.
   */
  async listProjectSessions(projectSlug: string): Promise<Array<{ sessionId: string; codexRolloutPath?: string; codex: boolean }>> {
    const found = new Map<string, { sessionId: string; codexRolloutPath?: string; codex: boolean }>();
    for (const e of (await this.readSessionsIndex(projectSlug))?.entries ?? []) {
      if (typeof e?.sessionId !== 'string') continue;
      found.set(e.sessionId, { sessionId: e.sessionId, codex: e.provider === 'codex', ...(e.codexRolloutPath && { codexRolloutPath: e.codexRolloutPath }) });
    }
    try {
      for (const name of await fs.readdir(this.getProjectDir(projectSlug))) {
        if (!name.endsWith('.jsonl')) continue;
        const sessionId = name.slice(0, -'.jsonl'.length);
        if (!found.has(sessionId)) found.set(sessionId, { sessionId, codex: false });
      }
    } catch {
      // No folder to list — the index and parks are all there is.
    }
    const prefix = this.codexParkKey(projectSlug, '');
    for (const [key, entry] of SessionService.pendingCodexEntries) {
      if (!key.startsWith(prefix)) continue;
      const sessionId = key.slice(prefix.length);
      if (!found.get(sessionId)?.codex) {
        found.set(sessionId, { sessionId, codex: true, ...(entry.codexRolloutPath && { codexRolloutPath: entry.codexRolloutPath }) });
      }
    }
    return [...found.values()];
  }

  /**
   * RU-09.1.1 v2 #31: once a project's record folder is gone, what a session delete also
   * removes outside it goes too — each codex session's thread in the engine's store (or Codex's
   * own picker keeps showing it — RU-09.1.2 v2 #43), its rollout cache entry and its parked
   * record, and each Claude session's
   * engine folders (RU-09.1.2 v2 #31). Best-effort, like the
   * session delete: a failure is logged and never changes the project delete's result.
   */
  async forgetDeletedProjectSessions(
    projectSlug: string,
    sessions: ReadonlyArray<{ sessionId: string; codexRolloutPath?: string; codex: boolean }>,
    options: { keepCodexThreads?: boolean } = {},
  ): Promise<void> {
    const { codexRolloutCache } = await import('./codexRolloutCache.js');
    for (const s of sessions) {
      SessionService.pendingCodexEntries.delete(this.codexParkKey(projectSlug, s.sessionId));
      if (!s.codex) await this.removeClaudeEngineFolders(s.sessionId);
    }
    const codex = sessions.filter((s) => s.codex);
    // ISSUE-195: an archived project's threads stay in the engine's store — the archive removes
    // their rollouts itself, and a restore puts them back where the store's rows point.
    if (!options.keepCodexThreads) await this.deleteCodexThreads(projectSlug, codex);
    for (const s of codex) {
      await codexRolloutCache.invalidate(s.sessionId, this.getProjectDir(projectSlug)).catch(() => {});
    }
  }

  /**
   * Update or insert a session entry in sessions-index.json.
   * Called after a stream completes so the index stays fresh and
   * future list queries avoid expensive JSONL re-parsing.
   */
  async updateSessionIndex(projectSlug: string, sessionId: string): Promise<void> {
    await this.withIndexLock(projectSlug, () => this.rebuildIndexEntries(projectSlug, [sessionId]));
  }

  /**
   * The list's background backfill (#52) of the entries it found stale. Entries go in
   * batches of INDEX_BACKFILL_BATCH, one index read and one write per batch — one write per
   * entry rewrote the whole index once per stale conversation (2.0.1: 2,919 stale entries
   * of an 11.7MB index ≈ 34GB written over minutes on the first list read after an upgrade).
   * The first batch queues on the index lock synchronously, as a single write did, so
   * settleIndexWrites covers it; each later batch queues when the one before it ends, so
   * turn-end writes interleave instead of waiting out the whole backlog. A batch queued
   * while the project is being relocated writes nothing (BS-35 AC10) — the next list read
   * finds those entries stale again.
   */
  private backfillSessionIndex(projectSlug: string, sessionIds: readonly string[]): void {
    const runBatch = (start: number): Promise<void> => {
      const batch = sessionIds.slice(start, start + INDEX_BACKFILL_BATCH);
      return this.withIndexLock(projectSlug, async () => {
        if (relocationGate.blocksSlug(projectSlug)) return;
        await this.rebuildIndexEntries(projectSlug, batch);
      })
        .catch(() => {})
        .then(() => {
          for (const sid of batch) SessionService.pendingBackfills.delete(`${projectSlug}:${sid}`);
          if (start + INDEX_BACKFILL_BATCH < sessionIds.length) return runBatch(start + INDEX_BACKFILL_BATCH);
        });
    };
    const key = projectSlugKey(projectSlug);
    const runs = SessionService.backfillRuns.get(key) ?? new Set<Promise<void>>();
    SessionService.backfillRuns.set(key, runs);
    const run = runBatch(0).finally(() => {
      runs.delete(run);
      if (runs.size === 0 && SessionService.backfillRuns.get(key) === runs) SessionService.backfillRuns.delete(key);
    });
    runs.add(run);
  }

  /**
   * Rebuild the index entries of these Claude conversations from their transcripts and
   * write the index once. Runs under the project's index lock (the caller holds it).
   */
  private async rebuildIndexEntries(projectSlug: string, sessionIds: readonly string[]): Promise<void> {
    const projectDir = path.join(this.claudeProjectsDir, projectSlug);
    const indexPath = path.join(projectDir, 'sessions-index.json');

    const rebuilt: Array<{ sessionId: string; meta: NonNullable<Awaited<ReturnType<typeof parseJSONLSessionMeta>>>; stat: Stats }> = [];
    for (const sessionId of sessionIds) {
      const sessionFile = path.join(projectDir, `${sessionId}.jsonl`);
      const meta = await parseJSONLSessionMeta(sessionFile);
      if (!meta) continue;
      const stat = await statUnlessGone(sessionFile); // deleted since the parse: nothing to record
      if (stat) rebuilt.push({ sessionId, meta, stat });
    }
    if (rebuilt.length === 0) return;

    // Read existing index — skip update entirely if file exists but is unparseable
    let index: SessionsIndex;
    try {
      const content = await fs.readFile(indexPath, 'utf-8');
      index = JSON.parse(content);
      if (!index.entries || !Array.isArray(index.entries)) {
        index.entries = [];
      }
    } catch (_err: unknown) {
      // If index file exists but is corrupt, skip to avoid overwriting valid data
      if (existsSync(indexPath)) return;
      index = { version: 1, entries: [] };
    }

    const parked: Array<{ sessionId: string; selection: NonNullable<ReturnType<typeof peekSessionSelection>> }> = [];
    for (const { sessionId, meta, stat } of rebuilt) {
      const entry: SessionIndexEntry = {
        sessionId,
        firstPrompt: meta.firstPrompt,
        messageCount: meta.messageCount,
        created: stat.birthtime.toISOString(),
        modified: stat.mtime.toISOString(),
        ...(meta.cwd ? { projectPath: meta.cwd } : {}),
      };

      // Upsert: replace existing entry or append
      // Preserve projectPath from the existing entry if present.
      // (Story 55.5: the MCP-spawn `origin` axis retired — a residual `origin`
      // field in a persisted index entry is simply not read anymore.)
      const existingIdx = index.entries.findIndex(e => e.sessionId === sessionId);
      // Explicit claude selection: a parked pick (this turn) wins over the
      // preserved prior record — the JSONL re-parse cannot recompute it, so
      // the rebuilt entry must carry it forward. A parked "Default" (null) clears
      // the axis instead — the entry is rebuilt without it (RU-01.2.1 v2 #58); a
      // turn that parked nothing (one the server opened) keeps the prior record.
      const parkedSelection = peekSessionSelection(projectSlug, sessionId);
      const existingEntry = existingIdx >= 0 ? index.entries[existingIdx] : undefined;
      const claudeModel = parkedSelection?.model !== undefined ? parkedSelection.model : existingEntry?.claudeModel;
      const claudeEffort = parkedSelection?.effort !== undefined ? parkedSelection.effort : existingEntry?.claudeEffort;
      if (claudeModel) entry.claudeModel = claudeModel;
      if (claudeEffort) entry.claudeEffort = claudeEffort;
      if (existingEntry) {
        if (existingEntry.projectPath) entry.projectPath = existingEntry.projectPath;
        index.entries[existingIdx] = entry;
      } else {
        index.entries.push(entry);
      }
      if (parkedSelection) parked.push({ sessionId, selection: parkedSelection });
    }

    await writeSessionsIndex(indexPath, index);
    // Only now is the parked selection safely on disk (2026-08-21 EPERM
    // rationale). Identity-guarded clear so a newer park that landed during
    // the awaits above stays parked for the next write (ledger discipline).
    for (const { sessionId, selection } of parked) clearSessionSelection(projectSlug, sessionId, selection);
  }

  // ── Epic 41 (Story 41.3): provider discriminator + codex session records ──
  // SessionService is the ONLY sessions-index.json writer (single-writer
  // invariant, SM decision 4) — the websocket handler calls these methods and
  // never touches the file directly.

  /** Read the sessions index (null when missing/corrupt). */
  /**
   * The project's sessions index, or null when there is none. `strict`: only a MISSING
   * file is "none" — an unreadable or malformed one throws, for a caller that must not
   * read "could not tell" as "no record" (chat:send's resume guard).
   */
  private async readSessionsIndex(projectSlug: string, strict = false): Promise<SessionsIndex | null> {
    const indexPath = path.join(this.claudeProjectsDir, projectSlug, 'sessions-index.json');
    try {
      const index = (await readSessionsIndexJson(indexPath)) as SessionsIndex;
      if (!index.entries || !Array.isArray(index.entries)) {
        if (strict) throw new Error(`Malformed sessions index: ${indexPath}`);
        return null;
      }
      return index;
    } catch (err) {
      if (strict && (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      return null;
    }
  }

  /** Read one session's index entry (null when absent). `strict`: see readSessionsIndex. */
  async getSessionIndexEntry(projectSlug: string, sessionId: string, opts: { strict?: boolean } = {}): Promise<SessionIndexEntry | null> {
    const index = await this.readSessionsIndex(projectSlug, opts.strict);
    return index?.entries.find(e => e.sessionId === sessionId) ?? null;
  }

  /** Story BS-35: ids of the project's codex sessions (their index entries are their only record). */
  async listCodexSessionIds(projectSlug: string): Promise<string[]> {
    const index = await this.readSessionsIndex(projectSlug);
    return (index?.entries ?? []).filter((e) => e.provider === 'codex').map((e) => e.sessionId);
  }

  /** Batch metadata lookup, with one index read and no transcript directory scan. */
  async getSessionIndexEntries(projectSlug: string, sessionIds: readonly string[]): Promise<Map<string, SessionIndexEntry>> {
    const wanted = new Set(sessionIds);
    const entries = new Map<string, SessionIndexEntry>();
    const index = await this.readSessionsIndex(projectSlug);
    for (const entry of index?.entries ?? []) {
      if (wanted.has(entry.sessionId)) entries.set(entry.sessionId, entry);
    }
    return entries;
  }

  /**
   * Provider lookup — the single read point for resume routing (chat:send) and
   * history routing (getSessionMessages). Back-compat rule: absent entry or
   * absent field ⇒ `'claude'` (pre-41.3 records carry no provider).
   */
  async getSessionProvider(projectSlug: string, sessionId: string): Promise<EngineProvider> {
    const entry = await this.getSessionIndexEntry(projectSlug, sessionId);
    return entry?.provider ?? 'claude';
  }

  /**
   * Last known context usage — the ring seed on session re-entry (2026-09-10).
   * Rejoining a session used to leave the ring hidden until the NEXT turn
   * reported usage; this reads the last exact numbers from the transcript.
   *
   * Claude: last assistant line's usage in file order (a branch-tail nuance is
   * acceptable for a seed — the next turn corrects it exactly). A
   * compact_boundary AFTER that line means those numbers are stale; seed zeros
   * with the window kept instead. Codex: last token_count event in the rollout
   * (last_token_usage + model_context_window), with the same trailing-`compacted`
   * rule. Best-effort: any read/parse problem returns null (ring stays hidden).
   *
   * `projectPath` is the project root the session's engine starts in — the root its
   * project / local settings are read from (Claude window with 1M context turned off).
   */
  async getLastContextUsage(projectSlug: string, sessionId: string, projectPath?: string): Promise<ChatUsage | null> {
    try {
      const provider = await this.getSessionProvider(projectSlug, sessionId);
      return provider === 'codex'
        ? await this.getLastCodexContextUsage(projectSlug, sessionId)
        : await this.getLastClaudeContextUsage(projectSlug, sessionId, projectPath);
    } catch {
      return null;
    }
  }

  private async getLastClaudeContextUsage(projectSlug: string, sessionId: string, projectPath?: string): Promise<ChatUsage | null> {
    const filePath = this.getSessionFilePath(projectSlug, sessionId);
    if (!existsSync(filePath)) return null;
    // The answer is the LAST assistant usage, so read the file from the END in
    // growing windows instead of loading it whole — the same ladder the codex
    // twin below has used since 36e4f579. This branch was the one left reading
    // the entire transcript, and a session join pays it on top of the history
    // parse: two full reads of a file that reaches 26MB in this install
    // (ISSUE-139). Scanning backwards means a compact_boundary that matters
    // (one standing AFTER the last usage line) is at the file's end and so
    // always inside the first window.
    const { readRolloutTailLines } = await import('./codexRolloutCache.js');
    for (const windowBytes of [256 * 1024, 2 * 1024 * 1024, 16 * 1024 * 1024]) {
      let lines: string[];
      let coveredStart: boolean;
      try {
        ({ lines, coveredStart } = await readRolloutTailLines(filePath, windowBytes));
      } catch {
        return null;
      }
      const usage = this.scanClaudeUsageLines(lines, projectPath, sessionId);
      if (usage) return usage;
      if (coveredStart) return null; // scanned the whole file — nothing to find
    }
    return null;
  }

  private scanClaudeUsageLines(lines: string[], projectPath?: string, sessionId?: string): ChatUsage | null {
    // With 1M context turned off for the engine every model runs at 200K. Judged at the
    // project root the engine starts in, NOT a line's `cwd`: that follows the agent's
    // `cd` into a subfolder, while the engine fixes its settings root at start
    // (RU-01.1.2 v2 verify10 신규-A ①) — and by what this session's engine answered
    // (RU-01.1.2 v2 verify12 신규-A).
    const engine1MOff = isEngine1MContextDisabled(projectPath, sessionId);
    let compactedAfter = false;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let raw: { type?: string; subtype?: string; message?: { model?: string; usage?: Record<string, number | undefined> } };
      try {
        raw = JSON.parse(line);
      } catch {
        continue;
      }
      if (raw?.type === 'system' && raw.subtype === 'compact_boundary') {
        compactedAfter = true;
        continue;
      }
      const usage = raw?.type === 'assistant' ? raw.message?.usage : undefined;
      if (!usage) continue;
      // Placeholder model markers (`<synthetic>`, written by the engine on its own
      // notices) name no model — seeding the ring with one would put the marker in the
      // model selector on every re-entry to a session that ended on a usage limit.
      const model = realModelId(raw.message?.model);
      const total =
        (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
      // Window from the model id (the JSONL carries no window field). The id is
      // bare, so an explicit [1m] opt-in run is invisible here — the usage-
      // exceeds-window guard promotes those instead of showing a false 100%.
      // A model the session's engine refused at 1M (verify16 신규-A ②) runs at 200K like 1M off.
      const ran1MOff = engine1MOff || isModel1MUnavailable(sessionId, model);
      let contextWindow = !ran1MOff && isAutoNative1MModel(model) ? 1_000_000 : 200_000;
      if (!ran1MOff && total > contextWindow) contextWindow = 1_000_000;
      if (compactedAfter) {
        // Numbers predate a compaction — the true size is unknown until the next turn.
        return { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, totalCostUSD: 0, costUnknown: true, contextWindow, ...(model && { model }) };
      }
      return {
        inputTokens: usage.input_tokens ?? 0,
        outputTokens: usage.output_tokens ?? 0,
        cacheReadInputTokens: usage.cache_read_input_tokens ?? 0,
        cacheCreationInputTokens: usage.cache_creation_input_tokens ?? 0,
        // The transcript records no cost (live total_cost_usd rides the turn result
        // only) — say "unknown", not "$0" (RU-09.1.2 v2 #50).
        totalCostUSD: 0,
        costUnknown: true,
        contextWindow,
        ...(model && { model }),
      };
    }
    return null;
  }

  private async getLastCodexContextUsage(projectSlug: string, sessionId: string): Promise<ChatUsage | null> {
    // Best-effort usage display: an unreadable rollout store degrades to
    // "no usage" here; only the runner's recovery judge needs the locator's
    // strict absence-vs-unreadable distinction (RU-14 14th-pass #7).
    const rolloutPath = await this.getCodexRolloutPath(projectSlug, sessionId).catch(() => null);
    if (!rolloutPath) return null;
    let compactedAfter = false;
    try {
      for await (const record of readRolloutRecordsBackwards(rolloutPath, ['"token_count"', '"compacted"'])) {
        const raw = record as {
          type?: string;
          payload?: { type?: string; info?: { last_token_usage?: Record<string, number | undefined>; model_context_window?: number } };
        };
        if (raw?.type === 'compacted') {
          compactedAfter = true;
          continue;
        }
        if (raw?.type !== 'event_msg' || raw.payload?.type !== 'token_count') continue;
        const info = raw.payload.info;
        const last = info?.last_token_usage;
        const contextWindow = info?.model_context_window ?? 0;
        if (!last || contextWindow <= 0) continue;
        if (compactedAfter) {
          return { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, totalCostUSD: 0, contextWindow };
        }
        const input = last.input_tokens ?? 0;
        const cached = last.cached_input_tokens ?? 0;
        return {
          inputTokens: Math.max(0, input - cached),
          outputTokens: last.output_tokens ?? 0,
          cacheReadInputTokens: cached,
          cacheCreationInputTokens: 0,
          totalCostUSD: 0,
          contextWindow,
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  /**
   * Sessions whose list row comes from the sessions index ALONE, with no `.jsonl`
   * behind it — i.e. codex records (Story 41.3), mirroring the `filelessIds` rule
   * `listSessionsBySlug` uses when it seeds the listing from the index.
   *
   * The session list's placeholder merge asks "does this running session have a
   * row yet?" — a question `sessionFileExists` answers only for Claude sessions.
   * A codex session is fileless BY DESIGN, so file existence alone reports every
   * streaming codex session as record-less and the merge adds a duplicate,
   * provider-less placeholder beside the real row. Callers must consult BOTH.
   *
   * `includeEmpty` mirrors the listing filter: a promptless record is NOT shown
   * by default, so it must not be reported as "already has a row" either — the
   * merge is what keeps such a session visible while it streams.
   */
  async listFilelessSessionIds(projectSlug: string, opts: { includeEmpty?: boolean } = {}): Promise<Set<string>> {
    const index = await this.readSessionsIndex(projectSlug);
    const ids = new Set<string>();
    for (const entry of index?.entries ?? []) {
      if (entry.provider !== 'codex') continue;
      if (!opts.includeEmpty && !entry.firstPrompt) continue;
      ids.add(entry.sessionId);
    }
    return ids;
  }

  /** Restore old records from the latest turn context without parsing tool outputs. */
  async getCodexSessionSettings(projectSlug: string, sessionId: string, knownEntry?: SessionIndexEntry | null): Promise<CodexSessionSettings | undefined> {
    const entry = knownEntry === undefined ? await this.getSessionIndexEntry(projectSlug, sessionId) : knownEntry;
    if (entry?.provider !== 'codex') return undefined;
    // RU-08 v2 #48: a record written before `selected` takes its picks from the
    // explicit-selection fields (what the selector re-seeded from back then).
    const selected = {
      ...(entry.codexModel ? { model: entry.codexModel } : {}),
      ...(entry.codexEffort ? { effort: entry.codexEffort } : {}),
    };
    if (entry.codexSettings) return entry.codexSettings.selected ? entry.codexSettings : { ...entry.codexSettings, selected };
    try {
      const rolloutPath = await this.getCodexRolloutPath(projectSlug, sessionId);
      if (!rolloutPath) return undefined;
      let context: Record<string, unknown> | undefined;
      for await (const record of readRolloutRecordsBackwards(rolloutPath, ['"turn_context"'])) {
        if (record.type === 'turn_context' && record.payload && typeof record.payload === 'object') {
          context = record.payload as Record<string, unknown>;
          break;
        }
      }
      if (!context) return undefined;
      // BS-44: the rollout holds Codex's pair — `on-request` reviewed by the
      // auto-review (run19: `turn_context.approvals_reviewer`) is Hammoc's `auto`;
      // a raw `auto` is no Codex value and stays rejected.
      const reviewer = context.approvals_reviewer;
      const approvalPolicy = (context.approval_policy === 'on-request' && (reviewer === 'auto_review' || reviewer === 'guardian_subagent')
        ? 'auto'
        : context.approval_policy === 'auto' ? undefined : context.approval_policy) as CodexApprovalPolicy;
      const sandboxPolicy = (context.sandbox_policy as { type?: string } | undefined)?.type as CodexSandboxPolicy;
      if (!CODEX_APPROVAL_POLICIES.includes(approvalPolicy) || !CODEX_SANDBOX_POLICIES.includes(sandboxPolicy)) return undefined;
      const model = typeof context.model === 'string' && context.model ? context.model : entry.codexModel;
      const effort = typeof context.effort === 'string' && context.effort ? context.effort : entry.codexEffort;
      return {
        ...(model ? { model } : {}), ...(effort ? { effort } : {}),
        serviceTier: entry.codexServiceTier ?? '', approvalPolicy, sandboxPolicy, selected,
      };
    } catch {
      log.debug(`Codex settings unavailable for session ${sessionId}`);
    }
    return undefined;
  }

  /**
   * Upsert the codex session record at `onSessionInit` (threadId known) so the
   * record exists even if the turn crashes mid-flight. New entry: messageCount
   * 1 (the user prompt). Existing entry (resume turn): touch modified, +1 for
   * the new user message — firstPrompt stays the birth prompt.
   *
   * `model` = the turn's EXPLICIT client selection, a LAST-TURN rule like the
   * tier's: non-empty ⇒ persisted as the entry's `codexModel` (selector re-seed
   * on re-entry); absent (a turn sent at "Default (Codex config)") ⇒ any prior
   * `codexModel` is deleted, so the conversation reopens at Default instead of
   * resurrecting a pick the person cleared (RU-08 v2 #48). A turn that says
   * nothing about the model reaches here with the recorded pick already
   * filled in by its caller (resolveCodexModelEffort — RU-08 v2 verify48
   * 신규-A), so only a real Default clears it.
   *
   * `effort` (BS-13) = the turn's EXPLICIT reasoning level, same rule as
   * `model`: recorded as `codexEffort` only when the client actually picked
   * one — never captures the config resolution — and deleted by a Default turn.
   *
   * `serviceTier` (BS-31) = the tier this turn was SENT with — a LAST-TURN rule,
   * unlike model/effort: present ⇒ recorded as `codexServiceTier`; absent ⇒ any
   * prior `codexServiceTier` is deleted, because the per-turn tier carrier is
   * non-sticky (a tier-less turn really ran at the config tier — keeping the old
   * record would re-seed a quota-costing tier the user cleared). With the
   * engine's echo (`codexSettings`) the tier recorded is the echo's — the tier
   * APPLIED, which the engine clears when the model does not advertise the
   * selection (RU-08 v2 #31) — so the two fields never disagree.
   *
   * A record that cannot reach disk is parked (`pendingCodexEntries`) for the
   * turn end to write, and the call still rejects so the caller logs it.
   */
  async upsertCodexSessionEntry(projectSlug: string, sessionId: string, firstPrompt: string, model?: string, effort?: string, serviceTier?: string, codexSettings?: CodexSessionSettings): Promise<void> {
    await this.withIndexLock(projectSlug, async () => {
      const projectDir = path.join(this.claudeProjectsDir, projectSlug);
      const indexPath = path.join(projectDir, 'sessions-index.json');
      await fs.mkdir(projectDir, { recursive: true });

      const now = new Date().toISOString();
      const parkKey = this.codexParkKey(projectSlug, sessionId);
      const parked = SessionService.pendingCodexEntries.get(parkKey);
      // A prior record — on disk, or parked when its birth write never landed —
      // is touched as a resume; none means a new entry.
      const sentTier = codexSettings ? codexSettings.serviceTier : serviceTier;
      const nextEntry = (prior: SessionIndexEntry | undefined): SessionIndexEntry => {
        const selection = {
          ...(model ? { codexModel: model } : {}),
          ...(effort ? { codexEffort: effort } : {}),
          ...(sentTier ? { codexServiceTier: sentTier } : {}),
          ...(codexSettings ? { codexSettings } : {}),
        };
        if (!prior) {
          return { sessionId, firstPrompt, messageCount: 1, created: now, modified: now, provider: 'codex', ...selection };
        }
        const { codexModel: _priorModel, codexEffort: _priorEffort, codexServiceTier: _priorTier, codexSettings: _priorSettings, ...existing } = prior;
        return { ...existing, provider: 'codex', messageCount: (existing.messageCount || 0) + 1, modified: now, ...selection };
      };

      let index: SessionsIndex;
      try {
        const content = await fs.readFile(indexPath, 'utf-8');
        index = JSON.parse(content);
        if (!index.entries || !Array.isArray(index.entries)) index.entries = [];
      } catch {
        // Corrupt-but-existing index: skip rather than overwrite valid data
        // (same guard as updateSessionIndex) — parked, or the skipped write
        // would lose the record just like a failed one.
        if (existsSync(indexPath)) {
          SessionService.pendingCodexEntries.set(parkKey, nextEntry(parked));
          throw new Error(`sessions index unreadable, codex record ${sessionId} parked: ${indexPath}`);
        }
        index = { version: 1, entries: [] };
      }

      const existingIdx = index.entries.findIndex(e => e.sessionId === sessionId);
      const onDisk = existingIdx >= 0;
      const entry = nextEntry(onDisk ? index.entries[existingIdx] : parked);
      if (onDisk) index.entries[existingIdx] = entry;
      else index.entries.push(entry);
      await this.writeCodexRecord(indexPath, index, parkKey, entry, onDisk);
    });
  }

  /**
   * Codex turn-end record update from server-known data (there is no Claude
   * JSONL to parse): +1 message (the assistant reply), fresh modified, and an
   * optional rollout-path cache write. A record the init upsert could only
   * park is created here.
   */
  async updateCodexSessionTurnEnd(
    projectSlug: string,
    sessionId: string,
    opts?: { codexRolloutPath?: string }
  ): Promise<void> {
    await this.withIndexLock(projectSlug, async () => {
      const indexPath = path.join(this.claudeProjectsDir, projectSlug, 'sessions-index.json');
      let index: SessionsIndex;
      try {
        const content = await fs.readFile(indexPath, 'utf-8');
        index = JSON.parse(content);
        if (!index.entries || !Array.isArray(index.entries)) index.entries = [];
      } catch {
        if (existsSync(indexPath)) return;
        index = { version: 1, entries: [] };
      }

      const now = new Date().toISOString();
      const parkKey = this.codexParkKey(projectSlug, sessionId);
      const existingIdx = index.entries.findIndex(e => e.sessionId === sessionId);
      const onDisk = existingIdx >= 0;
      const existing = onDisk ? index.entries[existingIdx] : SessionService.pendingCodexEntries.get(parkKey);
      if (!existing) {
        // Absent and not parked ⇒ the session was DELETED between turn end and
        // this async update (the init upsert either landed the record or parked
        // it). Recreating it here would resurrect a ghost record the user just
        // deleted — skip.
        log.debug(`updateCodexSessionTurnEnd: entry for ${sessionId} is gone (deleted) — skipping`);
        return;
      }
      const entry: SessionIndexEntry = {
        ...existing,
        provider: 'codex',
        messageCount: (existing.messageCount || 0) + 1,
        modified: now,
        ...(opts?.codexRolloutPath && { codexRolloutPath: opts.codexRolloutPath }),
      };
      if (onDisk) index.entries[existingIdx] = entry;
      else index.entries.push(entry);
      await this.writeCodexRecord(indexPath, index, parkKey, entry, onDisk);
    });
  }

  /**
   * Locate a codex session's rollout file:
   * `<codex home>/sessions/YYYY/MM/DD/rollout-<ISO>-<threadId>.jsonl` (canonical
   * store, 41.1 [observed]; `<codex home>` = CODEX_HOME, else ~/.codex). The index
   * entry's `codexRolloutPath` is a stale-able cache — verified on read, re-globbed on miss, refreshed on hit.
   */
  async getCodexRolloutPath(projectSlug: string, sessionId: string): Promise<string | null> {
    const entry = await this.getSessionIndexEntry(projectSlug, sessionId);
    // ISSUE-198: Codex compresses an idle rollout to `.jsonl.zst` and unpacks it on resume.
    const cached = entry?.codexRolloutPath ? existingRolloutForm(entry.codexRolloutPath) : null;
    const located = cached ?? await this.findCodexRolloutFile(sessionId);
    if (located && located === entry?.codexRolloutPath) return located;
    if (located && entry) {
      // Refresh the cache best-effort (never authoritative)
      await this.updateCodexRolloutPathCache(projectSlug, sessionId, located).catch(() => {});
    }
    return located;
  }

  /** Finds a fork source's rollout (a thread of this project — the index first, then the store walk). */
  codexRolloutLocator(projectSlug: string): CodexRolloutLocator {
    return (threadId) => this.getCodexRolloutPath(projectSlug, threadId);
  }

  /**
   * Walk the fixed YYYY/MM/DD rollout layout, newest first.
   *
   * null means PROVEN absence (RU-14 14th-pass #7): a read failure
   * (EBUSY/EPERM — an indexer or antivirus holding a directory) could be
   * HIDING the file, so folding it into null let the runner's recovery
   * judge read "no rollout" as grounded not-delivered and resend a
   * possibly-completed turn. A walk that found nothing after such a failure
   * throws instead; a walk that FOUND the file returns it regardless (one
   * session has one rollout — a hit is a hit).
   */
  /**
   * ISSUE-195: a codex session's rollout file — the cached path while it is there, else found
   * in the engine's sessions folder; null when there is none.
   */
  async locateCodexRollout(sessionId: string, cachedPath?: string): Promise<string | null> {
    const cached = cachedPath ? existingRolloutForm(cachedPath) : null;
    if (cached) return cached;
    if (!this.isValidPathParam(sessionId)) return null;
    return this.findCodexRolloutFile(sessionId);
  }

  /** ISSUE-195: the Claude engine's per-session folders beside the projects folder (see removeClaudeEngineFolders). */
  claudeEngineFoldersOf(sessionId: string): string[] {
    if (!this.isValidPathParam(sessionId)) return [];
    const claudeDir = path.dirname(this.claudeProjectsDir);
    return ['file-history', 'session-env'].map((folder) => path.join(claudeDir, folder, sessionId));
  }

  private async findCodexRolloutFile(sessionId: string): Promise<string | null> {
    const suffix = `-${sessionId}.jsonl`;
    const compressedSuffix = `${suffix}.zst`; // ISSUE-198: an idle thread's compressed form
    let readFailure: unknown;
    const listDirsDesc = async (dir: string): Promise<string[]> => {
      try {
        return (await fs.readdir(dir)).sort().reverse();
      } catch (err) {
        if (!rolloutWalkErrorProvesAbsence((err as NodeJS.ErrnoException)?.code)) readFailure ??= err;
        return [];
      }
    };
    for (const year of await listDirsDesc(this.codexSessionsDir)) {
      const yearDir = path.join(this.codexSessionsDir, year);
      for (const month of await listDirsDesc(yearDir)) {
        const monthDir = path.join(yearDir, month);
        for (const day of await listDirsDesc(monthDir)) {
          const dayDir = path.join(monthDir, day);
          for (const file of await listDirsDesc(dayDir)) {
            if (file.startsWith('rollout-') && (file.endsWith(suffix) || file.endsWith(compressedSuffix))) {
              return path.join(dayDir, file);
            }
          }
        }
      }
    }
    if (readFailure !== undefined) {
      throw new Error(
        `codex rollout store unreadable while locating session ${sessionId}: ${readFailure instanceof Error ? readFailure.message : String(readFailure)}`,
      );
    }
    return null;
  }

  /** Write the located rollout path onto the index entry (cache refresh). */
  private async updateCodexRolloutPathCache(projectSlug: string, sessionId: string, rolloutPath: string): Promise<void> {
    // Story BS-35 (AC10), as the list backfill: a cache write must not land in a project
    // folder being relocated (RU-09.1.2 v2 #16). Checked in the tick that queues the write, so
    // a write queued before the window opened is one settleIndexWrites waits for.
    if (relocationGate.blocksSlug(projectSlug)) return;
    await this.withIndexLock(projectSlug, async () => {
      const indexPath = path.join(this.claudeProjectsDir, projectSlug, 'sessions-index.json');
      let index: SessionsIndex;
      try {
        const content = await fs.readFile(indexPath, 'utf-8');
        index = JSON.parse(content);
        if (!index.entries || !Array.isArray(index.entries)) return;
      } catch {
        return;
      }
      const idx = index.entries.findIndex(e => e.sessionId === sessionId);
      if (idx < 0) return;
      index.entries[idx] = { ...index.entries[idx], codexRolloutPath: rolloutPath };
      await writeSessionsIndex(indexPath, index);
    });
  }

  /** Best-effort rollout deletion on Hammoc session delete. */
  private async deleteCodexRollout(sessionId: string, cachedPath?: string): Promise<void> {
    try {
      const rolloutPath =
        (cachedPath && existingRolloutForm(cachedPath)) || await this.findCodexRolloutFile(sessionId);
      if (rolloutPath) await fs.unlink(rolloutPath);
    } catch (err) {
      log.warn(`Failed to delete codex rollout for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Story 3.5: Session History Loading methods

  /**
   * Get the JSONL file path for a session
   * Claude Code stores session files directly in the project folder (not in a sessions subfolder)
   * @param projectSlug The project slug
   * @param sessionId The session ID
   * @returns Full path to the JSONL session file
   */
  getSessionFilePath(projectSlug: string, sessionId: string): string {
    return path.join(this.claudeProjectsDir, projectSlug, `${sessionId}.jsonl`);
  }

  /**
   * Get the project directory path for a given project slug
   */
  getProjectDir(projectSlug: string): string {
    return path.join(this.claudeProjectsDir, projectSlug);
  }

  /**
   * Check if a session file exists
   * @param projectSlug The project slug
   * @param sessionId The session ID
   * @returns true if the session file exists
   */
  sessionFileExists(projectSlug: string, sessionId: string): boolean {
    const filePath = this.getSessionFilePath(projectSlug, sessionId);
    return existsSync(filePath);
  }

  /**
   * Validate path parameter to prevent path traversal attacks
   * @param param The path parameter to validate
   * @returns true if the parameter is safe
   */
  isValidPathParam(param: string): boolean {
    // Reject if contains path traversal sequences
    if (param.includes('..') || param.includes('/') || param.includes('\\')) {
      return false;
    }
    // Reject if contains null bytes or other dangerous characters
    if (param.includes('\0') || param.includes('%00')) {
      return false;
    }
    // Only allow alphanumeric, hyphens, and underscores
    return /^[a-zA-Z0-9_-]+$/.test(param);
  }

  /**
   * Get session messages with pagination
   * @param projectSlug The project slug
   * @param sessionId The session ID
   * @param options Pagination options (limit, offset, branchSelections)
   * @param progress Story 66.4: counts the Codex rollout bytes this call reads, as it reads them
   *   (the buffer reload's progress notices). The Claude path is not this one's — the buffer
   *   reload reads Claude transcripts itself.
   * @returns Messages with pagination info, or null if session not found
   */
  async getSessionMessages(
    projectSlug: string,
    sessionId: string,
    options: PaginationOptions = {},
    progress?: { bytesRead: number },
  ): Promise<{
    messages: HistoryMessage[];
    pagination: PaginationInfo;
    lastAgentCommand: string | null;
    branchPoints: Record<string, BranchPointInfo>;
  } | null> {
    const { limit = 50, offset = 0, streamStartedAt, runningStreamStartedAt, branchSelections } = options;

    // Story 41.3 (AC5): provider-routed history. This method is the single
    // choke point behind session:join → sessionBufferManager.reloadFromJSONL →
    // stream:history, so routing here covers the whole refresh path with zero
    // handler changes. Codex transcripts are linear (append-only rollout, no
    // parentUuid tree) — branchPoints stays empty, no messageTree machinery.
    const provider = await this.getSessionProvider(projectSlug, sessionId);
    if (provider === 'codex') {
      // History keeps its established degrade (locator failure = no history
      // this refresh); the strict absence-vs-unreadable distinction the
      // locator now makes is for the runner's recovery judge (RU-14 #7).
      const rolloutPath = await this.getCodexRolloutPath(projectSlug, sessionId).catch(() => null);
      if (!rolloutPath) return null;
      const { codexRolloutCache } = await import('./codexRolloutCache.js');
      const projectDir = this.getProjectDir(projectSlug);
      // Cached + incremental parse (2026-09-13 outage fix): a giant rollout is
      // swept once ever; later opens cost only the appended bytes, and a cold
      // open of a large file answers from a tail window while the full sweep
      // runs in the background. Scroll-up (offset > 0) needs history OLDER
      // than that window, so it alone waits for completeness.
      const { messages: cachedMessages, complete } = await codexRolloutCache.getMessages({
        sessionId,
        rolloutPath,
        projectDir,
        // Image context enables image-ref restore for attachment-bearing turns (BS-14)
        imageContext: { projectSlug, projectDir },
        // A fork's source history restores ahead of its own turns (RU-08 v2 #1)
        locateRollout: this.codexRolloutLocator(projectSlug),
        waitComplete: offset > 0,
        ...(progress ? { progress } : {}),
      });
      let codexMessages = cachedMessages;

      // Same stream-period exclusion semantics as the Claude path (buffer replay
      // owns messages from the active stream period)
      if (streamStartedAt) {
        codexMessages = codexMessages.filter((m) => {
          const ts = new Date(m.timestamp).getTime();
          if (ts < streamStartedAt) return true;
          if (runningStreamStartedAt && m.type === 'user' && ts >= runningStreamStartedAt) return true;
          return false;
        });
      }

      const codexTotal = codexMessages.length;
      const codexStart = Math.max(0, codexTotal - offset - limit);
      const codexEnd = Math.max(0, codexTotal - offset);
      return {
        // Story 57.2: hand out shallow copies, never the cache's live objects. The
        // cache later merges a tool's output onto its call message IN PLACE
        // (toolResult / toolDuration are top-level assignments), which would also
        // rewrite a canonical the server already sent and break the turn-end diff's
        // "a sent canonical never changes" premise. Same field values → same result.
        messages: codexMessages.slice(codexStart, codexEnd).map((m) => ({ ...m })),
        // An incomplete (tail-window) restore always has older history behind it.
        pagination: { total: codexTotal, limit, offset, hasMore: codexStart > 0 || !complete },
        lastAgentCommand: null, // BMad agent commands are a Claude-session concept
        branchPoints: {},
      };
    }

    const filePath = this.getSessionFilePath(projectSlug, sessionId);

    if (!existsSync(filePath)) {
      return null;
    }

    // Story 57.1: same incremental transcript cache as the buffer reload.
    const rawMessages = await claudeTranscriptCache.getRecords(filePath, undefined, { reader: 'history-api' });

    // Build tree and extract active branch (Story 25.4)
    const tree = buildRawMessageTree(rawMessages);
    repairPostCompactParenting(tree);
    const effectiveSelections = branchSelections && Object.keys(branchSelections).length > 0
      ? branchSelections
      : getDefaultRawBranchSelections(tree.roots);
    const { messages: activeBranchRaw, branchPoints } = getActiveRawBranch(tree.roots, effectiveSelections);

    // Transform only active branch messages to HistoryMessages
    let transformed = transformToHistoryMessages(activeBranchRaw, projectSlug, sessionId);
    await judgeModelSwitch1M(transformed, projectSlug, sessionId);

    // branchInfo is attached by SessionBufferManager.reloadFromJSONL()
    // after building the active branch, so all delivery paths get it.

    // If session has an active stream, exclude messages from the stream period.
    // Those messages are delivered via SessionBufferManager (stream:history).
    // This prevents duplicate tool/message cards.
    //
    // If session has an active stream, exclude messages from the stream period
    // to prevent duplicates with SessionBufferManager data.
    if (streamStartedAt) {
      transformed = transformed.filter(
        (m) => {
          const ts = new Date(m.timestamp).getTime();
          if (ts < streamStartedAt) return true;
          if (runningStreamStartedAt && m.type === 'user' && ts >= runningStreamStartedAt) return true;
          return false;
        }
      );
    }

    const total = transformed.length;

    // Chat UI: Load from the END (most recent messages first)
    // offset=0 means "most recent N messages"
    // offset=50 means "skip 50 most recent, get next N older messages"
    const startIndex = Math.max(0, total - offset - limit);
    const endIndex = Math.max(0, total - offset);
    const paginated = transformed.slice(startIndex, endIndex);

    // Scan active branch messages (reverse) for last agent command in user messages.
    // Must match agent command pattern (:agents:), not any slash command —
    // otherwise non-agent commands like /commit would shadow the real agent.
    let lastAgentCommand: string | null = null;
    for (let i = transformed.length - 1; i >= 0; i--) {
      if (transformed[i].type === 'user' && transformed[i].content.includes(':agents:')) {
        lastAgentCommand = transformed[i].content;
        break;
      }
    }

    return {
      messages: paginated,
      pagination: {
        total,
        limit,
        offset,
        hasMore: startIndex > 0, // There are older messages to load
      },
      lastAgentCommand,
      branchPoints,
    };
  }

  /**
   * Get the UUID of the first root message in a session JSONL.
   * Currently unused — root-level edit branching is disabled because the SDK's
   * resumeSessionAt only accepts assistant message UUIDs, and there is no
   * assistant before the first user message.
   */
  async getRootMessageUuid(projectSlug: string, sessionId: string): Promise<string | null> {
    const filePath = this.getSessionFilePath(projectSlug, sessionId);
    if (!existsSync(filePath)) return null;

    const stream = createReadStream(filePath, { encoding: 'utf-8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    try {
      for await (const line of rl) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (!obj.parentUuid && obj.uuid) {
            return obj.uuid;
          }
        } catch {
          // Skip malformed lines
        }
      }
    } finally {
      rl.close();
      stream.destroy();
    }
    return null;
  }

  /**
   * Delete phantom sessions — JSONL files that contain only metadata entries
   * (e.g. file-history-snapshot) without any user/assistant conversation messages.
   * These are created when SDK query() writes its initial checkpoint but fails
   * before processing the user message (due to rate-limit, auth, abort, etc.).
   *
   * @returns The ids of the phantom sessions deleted — the caller (sessionTidyService) drops
   *   their unread marks and Hammoc records the way a session delete does (RU-09.1.2 v2 #30)
   */
  async cleanupPhantomSessions(projectSlug: string): Promise<string[]> {
    const projectDir = path.join(this.claudeProjectsDir, projectSlug);
    if (!existsSync(projectDir)) return [];

    const files = await fs.readdir(projectDir);
    const jsonlFiles = files.filter(f => f.endsWith('.jsonl'));
    const deleted: string[] = [];

    for (const file of jsonlFiles) {
      const filePath = path.join(projectDir, file);
      try {
        const content = await fs.readFile(filePath, 'utf-8');
        const hasConversation = content.includes('"type":"user"') || content.includes('"type":"assistant"');
        if (!hasConversation) {
          await fs.unlink(filePath);
          void claudeTranscriptCache.invalidate(filePath);
          deleted.push(file.replace('.jsonl', ''));
        }
      } catch {
        // Skip files that can't be read or deleted
      }
    }
    // The rest of a delete, as deleteSession does it: the session folder, the rewind marker
    // and the stored images (a phantom's first turn can have sent an image before it failed).
    for (const sessionId of deleted) {
      await this.removeSessionFolder(projectSlug, sessionId);
      await this.removeClaudeEngineFolders(sessionId);
      const { imageStorageService } = await import('./imageStorageService.js');
      await imageStorageService.deleteSessionImages(projectSlug, sessionId);
    }

    // Rebuild index to remove stale entries for deleted files.
    // Story 41.3: codex entries are FILELESS by design — exempt them from the
    // file-existence filter or phantom cleanup would eat valid codex records.
    if (deleted.length > 0) {
      const indexPath = path.join(projectDir, 'sessions-index.json');
      await this.withIndexLock(projectSlug, async () => {
        try {
          const indexContent = await fs.readFile(indexPath, 'utf-8');
          const index: SessionsIndex = JSON.parse(indexContent);
          if (index.entries && Array.isArray(index.entries)) {
            const before = index.entries.length;
            index.entries = index.entries.filter(e =>
              e.provider === 'codex' ||
              existsSync(path.join(projectDir, `${e.sessionId}.jsonl`))
            );
            if (index.entries.length < before) {
              await writeSessionsIndex(indexPath, index);
            }
          }
        } catch {
          // Index may not exist or be corrupt — skip
        }
      });
    }

    return deleted;
  }
}

// Singleton export for controllers (Story 3.3)
export const sessionService = new SessionService();
