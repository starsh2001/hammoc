/**
 * Story BS-35 — project relocation: move a project's folder together with every record
 * Claude Code, Codex and Hammoc keep about it, through the bundled agent-repo-move.
 *
 * The tool does the moving (journal, backups, rollback, undo). This service is
 * everything Hammoc must add around it:
 *
 *  · plan (AC4–8): the tool's dry run turned into a view — per-tool counts, notes
 *    sorted by the AC4 rules, Hammoc's own blockers, the undo-backup size.
 *  · apply / undo (AC9–18), all BEFORE answering the request:
 *      1. input + self-protection   (async, before any lock)
 *      2. state blockers + window   (ONE synchronous stretch — nothing can slip between)
 *      3. background-task check     (before step 4: shutting an engine down could kill
 *                                    the very work this check exists to protect)
 *      4. quiesce                   (methodology locks, idle engines, watchers, caches)
 *      5. re-plan + async blockers  (apply only — undo follows its journal)
 *    Any refusal undoes 2–4 on every exit path (the 49.4 restore discipline); a start
 *    runs the tool in the background and reports over `project:*` events.
 *  · success cleanup (AC14) / failure resync (AC16): bring the in-memory state keyed
 *    by slug (runners, session map, caches, watchers) in line with where the records
 *    now are on disk.
 *  · journal views (AC19–20) and the boot detection of unfinished moves (AC12/AC20).
 *
 * The window itself (what every entry point consults) lives in projectRelocationGate.
 */
import { randomUUID } from 'node:crypto';
import { type Dirent, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ProjectRelocatedEvent,
  ProjectRelocationFailedEvent,
  ProjectRelocationProgressEvent,
  RelocationEventsResponse,
  RelocationFinishedEvent,
  RelocationBlocker,
  RelocationForgetResponse,
  RelocationKind,
  RelocationNote,
  RelocationPlanResponse,
  RelocationPlanView,
  RelocationProvider,
  RelocationProviderSummary,
  RelocationRecord,
  RelocationRejection,
  RelocationRejectionDetails,
  RelocationNotUndoableReason,
  RelocationSettleProblem,
  RelocationStartResponse,
} from '@hammoc/shared';
import { createLogger } from '../utils/logger.js';
import { claudeEnginePath, encodeClaudeProjectSlug, legacyClaudeProjectSlugs, movedClaudeProjectSlug, movedEnginePaths, pathInsideRoot, projectSlugKey, spelledPath, whereInFolder } from '../utils/claudeProjectSlug.js';
import { isWithin, sameEntry, samePath } from '../utils/pathContainment.js';
import {
  hammocOwnedRoots,
  hammocSelfProtectedRoots,
  productionHomes,
  protectedRootAround,
  protectedRootWithin,
} from '../utils/hammocSelfRoots.js';
import { relocateSessionSelections } from '../utils/sessionSelectionLedger.js';
import {
  closedMoveIds,
  journalFolderPairs,
  journalMovedProjectFolder,
  journalRewrites,
  journalSlugPairs,
  loadAgentRepoMove,
  markForgottenMoveGathered,
  markForgottenMoveSettled,
  markMoveClosed,
  unfinishedMoves,
  type AgentRepoMove,
  type MovePlan,
  type MoveSummary,
  type PlanNote,
  type PlanOp,
  type UnfinishedMove,
} from './agentRepoMoveBundle.js';
import { relocationGate } from './projectRelocationGate.js';
import * as ws from '../handlers/websocket.js';
import { projectService } from './projectService.js';
import { dashboardService } from './dashboardService.js';
import { sessionService, SessionService } from './sessionService.js';
import { ptyService } from './ptyService.js';
import { backupRunService } from './backupRunService.js';
import { backgroundTaskService, listAdoptedOrphanSessions, survivalEnabled } from './backgroundTaskService.js';
import { fileWatcherService } from './fileWatcherService.js';
import { codexRolloutCache } from './codexRolloutCache.js';
import { claudeTranscriptCache } from './claudeTranscriptCache.js';
import { sessionBufferManager } from './sessionBufferManager.js';
import { promptScheduleService } from './promptScheduleService.js';
import { scriptRunnerHub } from './scriptRunnerHubService.js';
import { sharedScriptRunnerRegistry } from './scriptRunner/scriptRunnerRegistry.js';
import { forgetRunnerProjectRoot, reloadRunnerProject } from './scriptRunnerProductWiring.js';
import { runnerLimitResumeObserver } from './runnerLimitResumeObserver.js';
import { relocateRunnerWatches } from '../utils/runnerWatchRegistry.js';
import { representativeNewsService } from './representativeNewsService.js';
import { guardedBaselineService, type SlugRecordKind } from './guardedBaselineService.js';
import { getScriptRunnerRoot } from './scriptRunner/paths.js';
import { joinRunnerRecords, runnerRecordsJoinProblem } from './scriptRunner/projectDirJoin.js';
import { observabilityService } from './observabilityService.js';
import { localBackupDir, resolveMethodologyArchiveRoot } from '../utils/harnessPaths.js';
import { moveEngineProjectEntry } from '../utils/engineConfigFile.js';
import { keepTimesAcrossHousekeeping, readTranscriptTimes } from '../utils/transcriptCloseTimes.js';
import {
  forgetSettledSlugRecords,
  forgottenMoveProblem,
  gatherForgottenMoveRecords,
  projectSide,
  registerForgottenMoveSettler,
  relocateSlugRecordOwner,
  retryForgottenMoveSettle,
  settleForgottenMoves,
} from '../utils/slugRecordAside.js';

const log = createLogger('projectRelocation');

// ── constants ──

const PROVIDER_ORDER: RelocationProvider[] = ['repo', 'claude', 'codex', 'hammoc', 'project', 'git'];

/** Tool error codes that are path problems of the request (AC5) — the rest are plan failures. */
const PATH_CODES = new Set([
  'MISSING_ARGS',
  'UNSUPPORTED_PATH',
  'DEST_INVALID_CHARS',
  'SAME_PATH',
  'NESTED_PATH',
  'SOURCE_NOT_DIR',
  'DEST_EXISTS',
]);

/** Notes Hammoc answers for itself (it IS that server, and reloads after the move — AC14). */
const HIDDEN_NOTE_CODES = new Set(['HAMMOC_SERVER_RUNNING', 'HAMMOC_RESTART_NEEDED']);

/**
 * Warnings that leave records under the old slug, orphaned — blockers, not warnings (AC4).
 * The guarded-baseline one (agent-repo-move 0.3.0) also hands the moved project another
 * project's accepted values (Epic 62 hard constraint 1 — RU-09.1.1 v2 #2). The local-backup
 * one (0.4.0) would hide the project's turned-off local hooks and MCP servers and hand it
 * another project's (RU-10.1.2 v2 verify4 new-A).
 */
const BLOCKING_NOTE_CODES = new Set([
  'HAMMOC_RUNNER_DIR_CONFLICT',
  'HAMMOC_ARCHIVE_DIR_CONFLICT',
  'HAMMOC_GUARDED_DIR_CONFLICT',
  'HAMMOC_LOCAL_DISABLED_CONFLICT',
]);

/**
 * The tool's conflict note for each slug-named record Hammoc sets aside before a move — what
 * an undo, which the tool does not plan, refuses on when one stays (RU-09.1.1 v2 #34 new-A).
 */
const SLUG_RECORD_CONFLICTS: Record<SlugRecordKind, { code: string; root: readonly string[] }> = {
  guarded: { code: 'HAMMOC_GUARDED_DIR_CONFLICT', root: ['guarded'] },
  'methodology-archive': { code: 'HAMMOC_ARCHIVE_DIR_CONFLICT', root: ['methodology-archive'] },
  'local-disabled': { code: 'HAMMOC_LOCAL_DISABLED_CONFLICT', root: ['.claude', 'local-disabled'] },
};
/** What the settle's gathering clears away before its records-only move is planned again. */
const GATHERED_CONFLICT_CODES = new Set(Object.values(SLUG_RECORD_CONFLICTS).map((c) => c.code));

const RECENT_WRITE_CODE = 'RECENT_SESSION_WRITE';
/** The tool's recent-write window (agent-repo-move's `ACTIVE_WINDOW_MS`, not exported). */
const RECENT_WRITE_WINDOW_MS = 2 * 60 * 1000;
/**
 * The session marker older Hammoc wrote in each Claude conversation-history folder and nothing
 * reads: a different one on each side refuses the tool's merge of the two (RU-09.1.1 v2 verify40 #36).
 */
const LEGACY_SESSION_MARKER = '.bmad-current-session';
/** After a sweep left a project under its old record names, the next ask from the project list waits this long (#38 · #41). */
const ADOPT_RETRY_MS = 60 * 1000;

/** Hammoc's own recent writes as a shutdown left them, for the next boot (RU-09.1.1 v2 #42). */
export const OWN_WRITES_FILE = 'own-transcript-writes.json';
/** How long engines closing at shutdown may still write: the process exits within 2s, a closing engine's last line lands just after. */
const SHUTDOWN_CLOSE_MS = 5_000;

/** Finished relocation records kept for the MCP status query. */
const RECORD_RETENTION = 20;

// ── dependency seam ──

export interface RelocationHomes {
  /** OS home — where ~/.claude, ~/.claude.json and the tool's journal live. */
  home: string;
  codexHome: string;
  /** Hammoc's data folder as actually used (HAMMOC_HOME_OVERRIDE honored). */
  hammocHome: string;
  /**
   * The engine's config folder only when CLAUDE_CONFIG_DIR names one (`.claude.json` then sits
   * inside it); absent, the tool's default `<home>/.claude` with `.claude.json` in the home.
   */
  claudeHome?: string;
}

/** Everything the service needs from the rest of the server — replaced wholesale in tests. */
export interface RelocationDeps {
  loadTool(): Promise<AgentRepoMove>;
  homes(): RelocationHomes;
  claudeProjectsDir(): string;
  /** Folders Hammoc itself runs from or keeps data in (AC6) — a moved folder may not hold one. */
  selfProtectedRoots(): string[];
  /** Folders whose inside is Hammoc's own — nothing is moved into or out of one (RU-09.1.1 v2 #15). */
  selfOwnedRoots(): string[];
  /** The registered folder name of a project slug (any spelling), or null. */
  canonicalSlug(projectSlug: string): Promise<string | null>;
  resolveProjectPath(projectSlug: string): Promise<string>;
  /** A folder brought to the engine's name stops giving its path by 8.3 short names (verify22 new-B). */
  registerLongSpelling(projectSlug: string): Promise<void>;
  /** What the engine's config keeps for a project goes from one spelling of its folder to another (verify73 #61). */
  moveEngineEntry(fromRoot: string, toRoot: string): Promise<void>;
  /** Registered projects whose folder moves with `projectPath` (RU-09.1.1 v2 #3, `pathInsideRoot`). */
  nestedProjects(projectPath: string): Promise<Array<{ projectSlug: string; projectPath: string }>>;
  // AC7 state-type blockers (synchronous)
  activity(projectSlug: string): { activeTurns: number; chainItems: number };
  terminals(projectSlug: string): number;
  liveRunnerInstances(projectSlug: string): number;
  backupBusy(): boolean;
  // AC7 background tasks
  residentSessions(projectSlugs: string[]): string[];
  adoptedOrphanSessions(): string[];
  sessionBelongsTo(projectSlug: string, sessionId: string): boolean;
  liveBackgroundTasks(projectSlug: string, sessionId: string): Promise<number>;
  survivalEnabled(): Promise<boolean>;
  /**
   * RU-09.1.1 v2 verify47 #39: whether session `sessionId`'s transcript, last written at
   * `mtimeMs`, was last written by Hammoc — a turn it ran (either engine, any entry).
   * `claudeSlug` names a Claude transcript's folder.
   */
  hammocWroteTranscript(sessionId: string, mtimeMs: number, claudeSlug?: string): boolean;
  /** RU-09.1.1 v2 #52: a transcript's last timestamped record before `beforeMs`; null when unknowable. */
  transcriptActivity(file: string, beforeMs: number): number | null;
  /**
   * RU-09.1.1 v2 #42: at shutdown, the sessions whose turns Hammoc is closing (`closing`), those
   * whose idle engines it closes (`resident` — #52), and the turns that ended since `sinceMs` —
   * each with the time up to which its transcript is the turn's.
   */
  closingWrites(sinceMs: number): { closing: string[]; resident: string[]; ended: Array<{ sessionId: string; until: number }> };
  freeBytes(dir: string): Promise<number | null>;
  // AC11 quiesce
  /** Wait for project writes that passed the HTTP guard before the window (RU-09.1.1 v2 #21). */
  settleRequests(projectSlugs: string[]): Promise<void>;
  holdMethodologyLock(projectSlug: string): Promise<() => void>;
  recycleEngines(projectSlugs: string[]): Promise<{ recycled: string[]; skipped: string[] }>;
  pauseWatchers(projectSlugs: string[]): void;
  resumeWatchers(projectSlugs: string[], userHarness: boolean): Promise<void>;
  forgetPausedWatchers(projectSlugs: string[]): void;
  settleCaches(projectSlugs: string[]): Promise<void>;
  // AC12
  withLedgerLock<T>(fn: () => Promise<T>): Promise<T>;
  // AC14 / AC16
  unloadRunners(projectSlug: string): void;
  reloadRunners(projectSlug: string): Promise<void>;
  relocateSessionMap(fromSlug: string, toSlug: string, placeOf?: (sessionId: string) => string): void;
  /** RU-09.1.1 v2 #23: explicit model / effort picks still parked for the index (sessionSelectionLedger). */
  relocateSelections(fromSlug: string, toSlug: string): void;
  relocatePendingCodex(move: { fromSlug: string; toSlug: string; fromPath: string; toPath: string }, placeOf?: (sessionId: string) => 'from' | 'to'): void;
  invalidateCodexCache(projectSlug: string): Promise<void>;
  /** Story 66.2: also removes the on-disk Claude copies there — resolves once they are gone. */
  invalidateClaudeCache(projectDir: string): Promise<void>;
  /** SR-C v2 #6: the open conversations' in-memory history (parsed under the old slug). */
  dropSessionBuffers(): void;
  relocateRunnerObserver(fromSlug: string, toSlug: string): void;
  /** RU-05.2 v2 #4: runner watches waiting to report into (or on runs of) the moved project. */
  relocateRunnerWatches(move: { fromSlug: string; toSlug: string; fromPath: string; toPath: string }): void;
  /** RU-05.2 v2 #2: Hami news re-reads both slugs (the old one's items go, the new one's come). */
  relocateNews(fromSlug: string, toSlug: string): void;
  /**
   * RU-09.1.1 v2 #33 · verify19 new-A: the moved slug-named records — guarded baseline,
   * methodology archive, turned-off local items — now belong to the new path, and what an
   * earlier project at the new path left is not carried on (verify20 rule 5).
   */
  relocateRecordOwners(move: { fromPath: string; toPath: string; toSlug: string }): Promise<void>;
  /**
   * RU-09.1.1 v2 verify20 new-A: make the slug-named records at each project's slug its own
   * before the tool plans — what another path of the slug left there is set aside, so the
   * tool carries only the moving projects' records and the plan shows what really moves. An owner
   * a link spells becomes the real path here, while the link still leads there: the move may cut
   * it, and after it nothing tells that spelling was this folder (#43).
   */
  settleRecords(projectPaths: string[]): Promise<void>;
  /**
   * RU-09.1.1 v2 verify21 new-A · #34: before the tool plans or moves each pair, set aside
   * what an earlier project left at the destination's slug — afterwards a folder there could
   * be either, and left there it would refuse the move (#2). Unmarked: a failed or not-applied
   * move leaves it for that path; a successful one marks it (`relocateRecordOwners`).
   * Returns the slug-named records still in the way (the moving project carries one and the
   * destination's stays — an owner record that cannot be read): the tool's conflict for each.
   */
  setAsideArrivals(moves: Array<{ fromPath: string; toPath: string }>): Promise<RelocationBlocker[]>;
  /**
   * RU-09.1.1 v2 #34 · verify29: before the undo of an unfinished move (interrupted, rollback or
   * undo left incomplete) is sent again — instead of `setAsideArrivals` — set aside, by its
   * journal's steps, what stands at the origin of a record rename not yet taken back; leave the
   * ones taken back. `originPaths`: the paths the undo brings projects back to. Returns the
   * folders still in the way, as the tool's conflicts.
   */
  setAsideBeforeRetry(journalId: string, originPaths: string[]): Promise<RelocationBlocker[]>;
  /**
   * RU-09.1.1 v2 verify45 new-A: one project's runner records under two slugs — why they cannot
   * be joined (null = they can), and the join of `fromSlug`'s into `intoSlug`'s (answers its
   * undo, or null when there was nothing to join).
   */
  runnerRecordsJoinProblem(fromSlug: string, intoSlug: string): string | null;
  joinRunnerRecords(fromSlug: string, intoSlug: string): (() => void) | null;
  /** RU-09.1.1 v2 verify45 new-A: one project's observability log under `fromSlug` joins `intoSlug`'s. */
  joinObservabilityLog(fromSlug: string, intoSlug: string): Promise<void>;
  rehardenLedger(): Promise<void>;
  // AC13 / AC15 / AC16
  emit(event: 'project:relocation-progress', data: ProjectRelocationProgressEvent): void;
  emit(event: 'project:relocated', data: ProjectRelocatedEvent): void;
  emit(event: 'project:relocation-failed', data: ProjectRelocationFailedEvent): void;
  now(): number;
}

// ── helpers ──

interface ToolError {
  code?: string;
  message?: string;
  path?: string;
  journalId?: string;
  rollbackIncomplete?: boolean;
}

function asToolError(err: unknown): ToolError {
  if (err && typeof err === 'object') return err as ToolError;
  return { message: String(err) };
}

/**
 * A conflict worded as the tool words it: the destination's folder keeps the moving one in place —
 * the folders named with this platform's separator, as the tool's notes are (verify81 new-B).
 */
export function slugRecordConflict(code: string, root: readonly string[], fromSlug: string, toSlug: string): RelocationBlocker {
  return { reason: 'tool-blocked', code, message: `${path.join(...root, toSlug)} already exists; left ${path.join(...root, fromSlug)} in place.` };
}

function isDirectory(p: string): Promise<boolean> {
  return fs.stat(p).then((s) => s.isDirectory(), () => false);
}

function rejection(rejected: RelocationRejection, details?: RelocationRejectionDetails): { started: false; rejected: RelocationRejection; details?: RelocationRejectionDetails } {
  return { started: false, rejected, ...(details ? { details } : {}) };
}

/** Per-tool change counts of a plan (AC4). */
export function summarizeProviders(plan: Pick<MovePlan, 'ops' | 'summaries'>): RelocationProviderSummary[] {
  return PROVIDER_ORDER.flatMap((provider) => {
    const ops = plan.ops.filter((op) => op.provider === provider);
    const summary = provider === 'repo' ? undefined : plan.summaries[provider];
    if (ops.length === 0 && !summary) return [];
    return [{
      provider,
      files: ops.length,
      replacements: ops.reduce((n, op) => n + (typeof op.count === 'number' ? op.count : 0), 0),
      ...(summary ? { summary } : {}),
    }];
  });
}

/**
 * The AC4 note rules: error notes block (except a recent session write — AC8), the two
 * "records left behind" warnings block, the two "Hammoc is running" notes are dropped,
 * everything else is shown at its own level with its original text.
 */
export function sortNotes(notes: PlanNote[]): { notes: RelocationNote[]; blockers: RelocationBlocker[]; recentWrites: boolean } {
  const shown: RelocationNote[] = [];
  const blockers: RelocationBlocker[] = [];
  let recentWrites = false;
  for (const n of notes) {
    if (HIDDEN_NOTE_CODES.has(n.code)) continue;
    const note: RelocationNote = { code: n.code, level: n.level, provider: n.provider, message: n.message, ...(n.path ? { path: n.path } : {}) };
    if (n.code === RECENT_WRITE_CODE) {
      if (n.level === 'error') recentWrites = true;
      shown.push(note);
      continue;
    }
    if (n.level === 'error' || BLOCKING_NOTE_CODES.has(n.code)) {
      blockers.push({ reason: 'tool-blocked', code: n.code, message: n.message });
      continue;
    }
    shown.push(note);
  }
  return { notes: shown, blockers, recentWrites };
}

/**
 * The undo notes that say, file by file, that what changed after the move was kept (#66). One
 * fact for a person, told once with the count — a line per file is a listing, not a notice.
 */
const KEPT_NOTE_CODES: ReadonlySet<string> = new Set(['KEPT_LATER_CHANGES', 'KEPT_RECREATED']);

/** An undo's notes as its result: each "kept" kind once, with how many files it was (#66); the rest as they are. */
export function undoWarnings(notes: Array<{ code: string; message: string; path?: string }>): ProjectRelocatedEvent['warnings'] {
  const warnings: ProjectRelocatedEvent['warnings'] = [];
  const kept = new Map<string, number>();
  for (const n of notes) {
    if (KEPT_NOTE_CODES.has(n.code)) {
      if (!kept.has(n.code)) warnings.push({ code: n.code, message: '' });
      kept.set(n.code, (kept.get(n.code) ?? 0) + 1);
      continue;
    }
    warnings.push({ code: n.code, message: n.message, ...(n.path ? { path: n.path } : {}) });
  }
  for (const w of warnings) {
    const count = kept.get(w.code);
    if (count === undefined) continue;
    w.count = count;
    w.message = w.code === 'KEPT_LATER_CHANGES'
      ? `kept the changes made after the move in ${count} file(s) (their paths taken back)`
      : `kept ${count} file(s) recreated after the move as they are`;
  }
  return warnings;
}

/**
 * RU-09.1.2 v2 verify28 new-A: the tool rewrites every agent record that holds the old path —
 * each Claude transcript (all its records carry a `cwd`), each Codex rollout. That rewrite moves
 * paths, not the conversation, yet the file's mtime is the conversation's last activity to every
 * reader: Hammoc's session list (and its index backfill, #52), Claude Code's `/resume`, `codex
 * resume`. So each such rewrite keeps the file's times — the tool's `preserveTimes`, which it sets
 * itself only on the runner state files. Its journal records the times either way, so an undo
 * puts back the same ones. {@link applyKeepingRecordTimes} then moves each one just past it.
 */
function keepRecordTimes(plan: MovePlan): MovePlan {
  return { ...plan, ops: plan.ops.map((op) => (isAgentRecord(op) ? { ...op, preserveTimes: true } : op)) };
}

const isAgentRecord = (op: PlanOp) =>
  op.kind === 'rewrite' && (op.provider === 'claude' || op.provider === 'codex') && typeof op.file === 'string'
  // ISSUE-198: a Codex thread left idle is kept compressed as `rollout-….jsonl.zst` (agent-repo-move 0.5.12 rewrites it).
  && (op.file.endsWith('.jsonl') || op.file.endsWith('.jsonl.zst'));

/** Past a kept mtime by the least step the volume keeps: 1 ms, else FAT's 2 s. */
const RECORD_TIME_STEPS_MS = [1, 2000];

/**
 * RU-09.1.2 v2 verify29 new-A: the mtime of a rewritten record is also the "changed" signal a
 * size-and-mtime change detector reads — restic's on Windows, which every backup run of
 * `~/.codex/sessions` goes through. A rollout is rewritten in place, and moved between paths of
 * one length its size stays too: kept exactly, its time hid the new content, and every later
 * snapshot held the old path. So after the move each agent record the tool rewrote and kept the
 * time of is set just past that time — still its last activity to the lists, never the same
 * size-and-mtime pair as the content it replaced. A record written since (a later mtime) is left
 * as it is. The move has succeeded by then: a failure here is logged, not the move's.
 */
async function applyKeepingRecordTimes(tool: AgentRepoMove, plan: MovePlan, options?: Parameters<AgentRepoMove['applyMove']>[1]) {
  const result = await tool.applyMove(plan, options);
  const records = new Set(plan.ops.filter(isAgentRecord).map((op) => op.file));
  try {
    for (const r of await journalRewrites(result.journalDir)) {
      if (!records.has(r.target)) continue;
      const now = await fs.stat(r.target).catch(() => null);
      if (now?.mtime.getTime() !== r.mtime.getTime()) continue;
      for (const step of RECORD_TIME_STEPS_MS) {
        await fs.utimes(r.target, now.atime, new Date(r.mtime.getTime() + step));
        if ((await fs.stat(r.target)).mtime.getTime() !== r.mtime.getTime()) break;
      }
    }
  } catch (err) {
    log.warn(`marking the rewritten records of move ${result.journalId} changed failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return result;
}

function toRecord(m: MoveSummary): RelocationRecord {
  return {
    journalId: m.id,
    fromPath: m.from,
    toPath: m.to,
    ...(m.slug ? { fromSlug: m.slug.from, toSlug: m.slug.to } : {}),
    status: m.status,
    interrupted: m.interrupted,
    undoable: m.undoable,
    startedAt: m.startedAt,
    finishedAt: m.finishedAt,
    backupBytes: m.backupBytes,
    backupForgotten: m.backupForgotten,
  };
}

/**
 * Whether a listed move is one a person still has to undo. `journaled`: the ids the journals'
 * own steps show unfinished — a `done` one among them is an undo cut off half-way, which the
 * listing's status does not tell (the tool sets it last — RU-09.1.1 v2 verify30 new-A).
 */
function isUnfinished(m: MoveSummary, journaled: JournalView): boolean {
  // One Hammoc closed as its project was deleted has no one left to finish it (#80).
  if (journaled.closed.has(m.id)) return false;
  // A move whose backup is gone is unfinished only while its journal still holds it: once its
  // records are settled by the steps it can never be undone and is let go (verify32).
  if (m.backupForgotten) return journaled.unfinished.has(m.id);
  return m.interrupted || m.status === 'rollback-incomplete' || m.status === 'undo-incomplete' || (m.status === 'done' && journaled.unfinished.has(m.id));
}

/** What the journals themselves show of the moves: unfinished by their steps, closed by Hammoc (#80). */
interface JournalView {
  unfinished: ReadonlySet<string>;
  closed: ReadonlySet<string>;
}

/** Session ids with an entry in a project folder's sessions-index.json (none when unreadable). */
function indexedSessionIds(projectDir: string): Set<string> {
  try {
    const index = JSON.parse(readFileSync(path.join(projectDir, 'sessions-index.json'), 'utf8')) as { entries?: Array<{ sessionId?: unknown }> };
    return new Set((index.entries ?? []).map((e) => e?.sessionId).filter((id): id is string => typeof id === 'string'));
  } catch {
    return new Set();
  }
}

/** The slug pair a journal's records sit under (0.1.0 journals carry none: derive it). */
function journalSlugs(m: MoveSummary): { fromSlug: string; toSlug: string } {
  return m.slug
    ? { fromSlug: m.slug.from, toSlug: m.slug.to }
    : { fromSlug: encodeClaudeProjectSlug(m.from), toSlug: encodeClaudeProjectSlug(m.to) };
}

// ── run bookkeeping ──

interface RelocationRun {
  relocationId: string;
  kind: RelocationKind;
  projectSlug: string;
  journalId?: string;
  status: 'running' | 'succeeded' | 'failed';
  result?: ProjectRelocatedEvent;
  failure?: ProjectRelocationFailedEvent;
  /** Its place among finished runs, for the reconnect catch-up (SR-D v2 #15). */
  finishedAt?: number;
  done: Promise<void>;
}

/** What a started run needs carried from the pre-checks into the background. */
interface RunContext {
  relocationId: string;
  kind: RelocationKind;
  /** The slug the request named (event `projectSlug`). */
  requestSlug: string;
  fromSlug: string;
  /** Best knowledge of the destination slug (the tool's, once planned). */
  toSlug: string;
  fromPath: string;
  toPath: string;
  /** Registered projects inside the moving folder — they move along (RU-09.1.1 v2 #3). */
  nested: MovePair[];
  releases: Array<() => void>;
  watchSlugs: string[];
  /**
   * The settle of a forgotten move (verify36): the tool's records-only move of a project already
   * where it is — its slug-named records were gathered and owned by its path before.
   */
  recordsOnly?: boolean;
  /** What the quiesce's engine closes write as they go — set once it has closed them. */
  ownWrites?: OwnWrites;
  /** Runner records joined under one name before the tool planned (#69) — taken back when the move does not go through. */
  unjoins?: Array<{ slug: string; into: string; undo: () => void }>;
  /**
   * The names a join emptied that stay emptied (#74): their runners, loaded under that name, are
   * the joined name's now — memory follows the move's own slugs and these alike.
   */
  joinedAway?: string[];
}

/**
 * Writes Hammoc itself makes to the conversation records (RU-09.1.1 v2 verify40 #37): a resident
 * engine a quiesce closes writes its last lines as it goes, and a move or undo rewrites the
 * transcripts it carries. The tool's recent-write check, meant for agents outside Hammoc, cannot
 * tell them from an outside write.
 */
interface OwnWrites {
  since: number;
  /** Open while the quiesce that closed the engines still holds its window. */
  until?: number;
  /** The closed engines' sessions — their transcripts. */
  sessions?: string[];
  /** A run's two project paths — any transcript of the project it carried. */
  paths?: string[];
}

/** `file` (a Claude `<id>.jsonl` or a Codex `rollout-…-<id>.jsonl`) is session `id`'s transcript. */
function isTranscriptOf(file: string, id: string): boolean {
  const name = path.basename(file);
  return name === `${id}.jsonl` || name.endsWith(`-${id}.jsonl`);
}

/** The session a transcript belongs to: a Claude `<id>.jsonl`, a Codex `rollout-<time>-<id>.jsonl`. */
function transcriptSession(provider: PlanNote['provider'], file: string): string | null {
  const name = path.basename(file);
  const m = provider === 'codex' ? /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.jsonl$/.exec(name) : /^(.+)\.jsonl$/.exec(name);
  return m ? m[1] : null;
}

/** A recent write Hammoc judged not its own (#64): the transcript and when it was written — or the tool's own words, for a note it could not judge. */
type OutsideWrite = { provider: PlanNote['provider']; file: string; session: string | null; at: number } | { provider: PlanNote['provider']; message: string };

/**
 * Hammoc's one note of the recent writes outside it (#64), at the tool's level — the move still
 * asks for the confirmation — naming the first of them. No `--force` advice: Hammoc asks instead.
 */
function outsideWriteNote(outside: OutsideWrite[], now: number): PlanNote {
  const first = outside[0];
  const more = outside.length > 1 ? ` (and ${outside.length - 1} more)` : '';
  if (!('file' in first)) return { code: RECENT_WRITE_CODE, level: 'error', provider: first.provider, message: `${first.message}${more}` } as PlanNote;
  const what = first.session ? `Session ${first.session}` : path.basename(first.file);
  const ago = Math.max(0, Math.round((now - first.at) / 1000));
  return { code: RECENT_WRITE_CODE, level: 'error', provider: first.provider, path: first.file, message: `${what} was written ${ago}s ago outside Hammoc${more}.` } as PlanNote;
}

/**
 * A run rewrote its project's transcripts and those of the projects inside it, so a plan meets its
 * writes at, inside or around one of its paths: a project inside the one moved, or the project
 * around one just moved (RU-09.1.1 v2 verify47 #39 · verify48 #39). `planPath` is the plan's path
 * on the transcript's side ({@link planSideOf}) — a path the transcript is not on lends it nothing.
 * A session's window owns the lines written in it — an engine's as it closes, a turn's — and
 * says nothing of the conversation written before it (#52) — `'session'`: that is still to judge.
 */
function ownWriteBy(w: OwnWrites, file: string, mtimeMs: number, planPath: string): 'run' | 'session' | null {
  if (mtimeMs < w.since || (w.until !== undefined && mtimeMs > w.until)) return null;
  if (w.paths?.some((q) => whereInFolder(planPath, q) !== null || whereInFolder(q, planPath) !== null)) return 'run';
  return w.sessions?.some((id) => isTranscriptOf(file, id)) ? 'session' : null;
}

/**
 * The plan's path a recent write in Claude folder `folder` belongs to. The tool checks the folders
 * records leave and, since agent-repo-move 0.5.4, the ones they merge into (RU-09.1.1 v2 #42): a
 * folder only records arrive in is the destination's, everything else — a Codex rollout too — the origin's.
 */
function planSideOf(plan: MovePlan, folder: string | null): string {
  const pairs = plan.mapping?.slugPairs ?? [];
  if (folder === null) return plan.from;
  const key = projectSlugKey(folder);
  return pairs.some((p) => projectSlugKey(p.to) === key) && !pairs.some((p) => projectSlugKey(p.from) === key) ? plan.to : plan.from;
}

function isOwnWritesEntry(v: unknown): v is OwnWrites {
  const w = v as OwnWrites | null;
  return typeof w?.since === 'number' && typeof w.until === 'number'
    && (w.sessions === undefined || (Array.isArray(w.sessions) && w.sessions.every((id) => typeof id === 'string')))
    && (w.paths === undefined || (Array.isArray(w.paths) && w.paths.every((p) => typeof p === 'string')));
}

/** What a move's journal shows changing as the move finishes, is rolled back or is undone (#50). */
function moveState(m: MoveSummary): string {
  return `${m.status}|${m.finishedAt ?? ''}|${m.undoneAt ?? ''}`;
}

/** One project's records before and after the move. */
interface MovePair {
  fromSlug: string;
  toSlug: string;
  fromPath: string;
  toPath: string;
}

/** The moving project's own pair first, then the projects inside it. */
function movePairs(ctx: RunContext): MovePair[] {
  return [{ fromSlug: ctx.fromSlug, toSlug: ctx.toSlug, fromPath: ctx.fromPath, toPath: ctx.toPath }, ...ctx.nested];
}

function nestedSlugs(nested: MovePair[]): string[] {
  return nested.flatMap((n) => [n.fromSlug, n.toSlug]);
}

/** A move's two ends as given, and where the folder really is at each (null: not known — a link's move, an older journal). */
interface MoveEnds {
  from: string;
  to: string;
  engines: { fromEngine: string; toEngine: string } | null;
  /**
   * The spelling each recorded path had, in this direction (agent-repo-move 0.5.7 `pathPairs`,
   * turned for an undo — RU-09.1.1 v2 #48): kept by a move that took the folder's two spellings
   * to one path, where the path after it no longer tells which a project had.
   */
  spelled?: ReadonlyArray<{ from: string; to: string }>;
}

/** The ends of a move the tool planned, or journaled before 0.5.5 when it kept no real paths. */
function toolEnds(m: { from: string; to: string; fromEngine?: string | null; toEngine?: string | null }): MoveEnds {
  return { from: m.from, to: m.to, engines: m.fromEngine && m.toEngine ? { fromEngine: m.fromEngine, toEngine: m.toEngine } : null };
}

/** A move of `from` to `to` before the tool plans it: where the folder really goes worked out ahead, as `movedClaudeProjectSlug` names it. */
function aheadEnds(from: string, to: string): MoveEnds {
  return { from, to, engines: movedEnginePaths(from, to) };
}

/** The same move's ends seen from its destination, as its undo takes it back — by the spellings its journal or plan kept (`pathPairs`, #48). */
function backwards(e: MoveEnds, pathPairs?: ReadonlyArray<{ from: string; to: string }> | null): MoveEnds {
  return {
    from: e.to,
    to: e.from,
    engines: e.engines && { fromEngine: e.engines.toEngine, toEngine: e.engines.fromEngine },
    ...(pathPairs ? { spelled: pathPairs.map(({ from, to }) => ({ from: to, to: from })) } : {}),
  };
}

/**
 * Where a project registered at `p` inside the moving folder lands, spelled as the tool writes
 * its records (agent-repo-move 0.5.6 — RU-09.1.1 v2 #48): reached by the folder as given, under
 * the destination as given; reached only by the real path, under the destination's real path —
 * it does not come to depend on a link it never went through; any other spelling (one the move
 * breaks), under the destination as given. Where the move kept the spelling of each recorded path
 * (agent-repo-move 0.5.7 — #48: its two spellings came to one path), by that spelling, and a path
 * none of them holds — written after the move by an engine there — under the real path.
 */
function landingPath(p: string, e: MoveEnds): string | null {
  const spelledIn = (root: string) => (isWithin(p, root) ? path.relative(path.resolve(root), path.resolve(p)) : null);
  if (e.spelled && e.engines) {
    const kept = spelledPath(p, e.spelled);
    if (kept !== null) return kept;
    const rest = spelledIn(e.from) ?? spelledIn(e.engines.fromEngine);
    if (rest !== null) return path.join(e.engines.toEngine, rest);
  }
  const given = spelledIn(e.from);
  if (given !== null) return path.join(e.to, given);
  const real = e.engines ? spelledIn(e.engines.fromEngine) : null;
  if (real !== null) return path.join(e.engines!.toEngine, real);
  const inside = pathInsideRoot(p, e.from);
  return inside === null ? null : path.join(e.to, inside);
}

/** A nested project's landing place when its parent moves. */
function landedUnder(n: MovePair, e: MoveEnds): MovePair {
  return { ...n, toPath: landingPath(n.fromPath, e)!, toSlug: movedClaudeProjectSlug(n.fromPath, e.from, e.to) };
}

/**
 * The projects inside a moved folder as the tool's slug pairs `took` them: which records moved is
 * the tool's to say, not worked out here — it does not follow every link Hammoc does (RU-09.1.1 v2
 * #43). A pair moved them, under the name it gives (an existing folder's spelling wins); no pair
 * and the same name, the records stayed under it and the project follows (a link's move, a link
 * inside leading out). Otherwise the tool left them: one slug and one path change nothing after the move.
 * Pairs turned back can name one folder twice (two names the move merged): the engine's name wins
 * among them — the project reads its records there (verify55 new-B).
 */
function asToolTook(nested: MovePair[], took: Array<{ from: string; to: string }>): MovePair[] {
  return nested.map((n) => {
    const named = took.filter((p) => projectSlugKey(p.from) === projectSlugKey(n.fromSlug)).map((p) => p.to);
    if (named.length > 0) return { ...n, toSlug: named.find((s) => projectSlugKey(s) === projectSlugKey(n.toSlug)) ?? named[named.length - 1] };
    return projectSlugKey(n.toSlug) === projectSlugKey(n.fromSlug) ? n : { ...n, toSlug: n.fromSlug, toPath: n.fromPath };
  });
}

/** A path as the plan compares paths. */
function planKey(plan: Pick<MovePlan, 'ci'>, p: string): string {
  return plan.ci ? path.resolve(p).toLowerCase() : path.resolve(p);
}

/**
 * The observability logs the tool leaves under another name of a moving path because the log under
 * the engine's name takes the new name in this move (agent-repo-move 0.5.10: its note names the log
 * left, `from`, and the place taken, `path` — the destination of one of this plan's renames). Both
 * are the same project's: joined into the new name once the move is done, as the same-path settle
 * joins them (RU-09.1.1 v2 verify81 new-A ③ · verify45 new-A).
 */
function observabilityJoins(plan: MovePlan): Array<{ note: PlanNote; fromSlug: string; intoSlug: string }> {
  const taken = new Set(plan.ops.filter((op) => op.provider === 'hammoc' && op.kind === 'rename' && typeof op.to === 'string').map((op) => planKey(plan, op.to as string)));
  const slugOf = (file: string) => path.basename(file).replace(/\.jsonl$/i, '');
  return plan.notes.flatMap((note) => (note.code === 'HAMMOC_OBSERVABILITY_CONFLICT' && typeof note.from === 'string' && typeof note.path === 'string' && taken.has(planKey(plan, note.path))
    ? [{ note, fromSlug: slugOf(note.from), intoSlug: slugOf(note.path) }]
    : []));
}

/** The pairs whose records change folder: a link's move leaves them under the name they have (#41). */
function arrivals(pairs: MovePair[]): Array<{ fromPath: string; toPath: string }> {
  return pairs.filter((p) => projectSlugKey(p.fromSlug) !== projectSlugKey(p.toSlug)).map(({ fromPath, toPath }) => ({ fromPath, toPath }));
}

/** The pre-check state that must be unwound on every exit of a refused request. */
interface Prepared {
  ctx: RunContext;
  enteredWindow: boolean;
}

export class ProjectRelocationService {
  private runs = new Map<string, RelocationRun>();
  /** Finishes counted since this process started; `epoch` names the start (SR-D v2 #15). */
  private finishCount = 0;
  private readonly epoch = randomUUID();
  /** The transcripts finished runs rewrote, while the tool still counts them recent (verify40 #37). */
  private ranWrites: OwnWrites[] = [];
  private ownWritesSaved = false;
  /** Each journaled move's state as this process has followed it (#50); null until the journals are read. */
  private movesFollowed: Map<string, string> | null = null;
  private following: Promise<void> | null = null;
  /** {@link engineRenames} as last read; dropped when a move ends here or one made outside is followed. */
  private engineRenamesRead: Promise<Array<{ from: string; to: string }>> | null = null;

  constructor(private readonly deps: RelocationDeps) {}

  /**
   * The finished renames of a path's records to the engine's name (#38 · #41 — a records-only move
   * of a path onto itself that changed its name): old name → the name it took. A screen or a
   * bookmark from before may still hold the old one (RU-09.1.1 v2 #90). Its undo is refused
   * (`ENGINE_NAME_RENAME`) and forgetting its backup keeps the journal, so a finished one stays.
   *
   * The move's `slug` names the project's own folder before and after — the engine's when it was
   * already there, so a move that merged an old folder into it reads the same name twice (RU-09.1.1
   * v2 verify106 #91). The folders it really took away are its journal's folder pairs; each that
   * went into the engine's name is an old name. A journal without them falls back to its slug pairs,
   * an unreadable one to `slug`.
   */
  engineRenames(): Promise<Array<{ from: string; to: string }>> {
    if (this.engineRenamesRead) return this.engineRenamesRead;
    const read: Promise<Array<{ from: string; to: string }>> = (async () => {
      const { home } = this.deps.homes();
      const moves = await (await this.deps.loadTool()).listMoves({ home });
      const renames: Array<{ from: string; to: string }> = [];
      for (const m of moves) {
        if (m.status !== 'done' || !samePath(m.from, m.to) || !m.slug) continue;
        const name = projectSlugKey(m.slug.to);
        const pairs = (await journalFolderPairs(home, m.id)) ?? (await journalSlugPairs(home, m.id)) ?? [m.slug];
        for (const p of pairs) {
          if (projectSlugKey(p.to) === name && projectSlugKey(p.from) !== name) renames.push({ from: p.from, to: m.slug.to });
        }
      }
      return renames;
    })().catch((err) => {
      if (this.engineRenamesRead === read) this.engineRenamesRead = null;
      log.warn(`could not read the renames of records to the engine's names: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    });
    this.engineRenamesRead = read;
    return read;
  }

  // ── Hammoc's own writes to the conversation records (RU-09.1.1 v2 verify40 #36 · #37) ──

  /** The writes Hammoc made that a plan now may meet: finished runs', and this window's engine closes. */
  private ownWrites(ctx?: RunContext): OwnWrites[] {
    const now = this.deps.now();
    this.ranWrites = this.ranWrites.filter((w) => w.until === undefined || now - w.until < RECENT_WRITE_WINDOW_MS);
    return ctx?.ownWrites ? [...this.ranWrites, ctx.ownWrites] : [...this.ranWrites];
  }

  /**
   * Server shutdown (RU-09.1.1 v2 #42, owner answer ⓐ): what Hammoc wrote lately — and is writing
   * as it closes — outlives this process, for the next boot's checks ({@link restoreOwnWrites});
   * the first of them runs right after it, on the records an engine wrote as it closed. The first
   * call of a shutdown counts: a signal's comes before the engines close, and the exit after it
   * finds them gone; an in-app restart exits without one.
   */
  saveOwnWrites(): void {
    if (this.ownWritesSaved) return;
    this.ownWritesSaved = true;
    try {
      const now = this.deps.now();
      const { closing, resident, ended } = this.deps.closingWrites(now - RECENT_WRITE_WINDOW_MS);
      const writes: OwnWrites[] = [
        ...this.ownWrites(),
        ...(closing.length > 0 ? [{ since: 0, until: now + SHUTDOWN_CLOSE_MS, sessions: closing }] : []),
        // An idle engine's: what it writes from here as it closes, not what came before (#52).
        ...(resident.length > 0 ? [{ since: now, until: now + SHUTDOWN_CLOSE_MS, sessions: resident }] : []),
        ...ended.map(({ sessionId, until }) => ({ since: 0, until, sessions: [sessionId] })),
      ];
      const { hammocHome } = this.deps.homes();
      const file = path.join(hammocHome, OWN_WRITES_FILE);
      mkdirSync(hammocHome, { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify(writes));
      renameSync(`${file}.tmp`, file);
    } catch (err) {
      // Then a boot's check holds what they wrote for two minutes, as after a crash.
      log.warn(`could not save Hammoc's recent writes: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Boot: the writes the last shutdown saved. What the check no longer counts recent drops by itself. */
  restoreOwnWrites(): void {
    try {
      const saved = JSON.parse(readFileSync(path.join(this.deps.homes().hammocHome, OWN_WRITES_FILE), 'utf8')) as unknown;
      if (Array.isArray(saved)) this.ranWrites.push(...saved.filter(isOwnWritesEntry));
    } catch {
      // None saved (a first boot, a crash), or not readable: nothing is taken for Hammoc's.
    }
  }

  /** A run's rewrites of its project's transcripts, from its quiesce on — the engine closes' included. */
  private noteRunWrites(ctx: RunContext, startedAt: number): void {
    this.ranWrites.push({ since: ctx.ownWrites?.since ?? startedAt, until: this.deps.now(), paths: [ctx.fromPath, ctx.toPath] });
  }

  /**
   * The recent writes the plan refuses on that are not Hammoc's own, the oldest-judged first in
   * the tool's order. The tool names one transcript per Claude folder (the first recent one it
   * meets), so every recent one in that folder is judged; Codex names each rollout. A note
   * without a path cannot be judged: outside, as the tool said it.
   */
  private async outsideRecentWrites(plan: MovePlan, own: OwnWrites[]): Promise<OutsideWrite[]> {
    const now = this.deps.now();
    const outside: OutsideWrite[] = [];
    const judged = new Set<string>();
    for (const n of plan.notes) {
      if (n.code !== RECENT_WRITE_CODE || n.level !== 'error') continue;
      if (!n.path) {
        outside.push({ provider: n.provider, message: n.message });
        continue;
      }
      const files = n.provider === 'claude'
        ? (await fs.readdir(path.dirname(n.path)).catch(() => [] as string[])).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(path.dirname(n.path!), f))
        : [n.path];
      for (const file of files) {
        // A folder both sides of a merge name, met twice, is one write.
        if (judged.has(path.resolve(file))) continue;
        judged.add(path.resolve(file));
        const st = await fs.stat(file).catch(() => null);
        if (!st?.isFile() || now - st.mtimeMs >= RECENT_WRITE_WINDOW_MS) continue;
        const claudeSlug = n.provider === 'claude' ? path.basename(path.dirname(file)) : undefined;
        const side = planSideOf(plan, claudeSlug ?? null);
        const session = transcriptSession(n.provider, file);
        const at = this.outsideWriteAt(own, file, st.mtimeMs, { side, claudeSlug, session, now });
        if (at !== null) outside.push({ provider: n.provider, file, session, at });
      }
    }
    return outside;
  }

  /**
   * When `file`'s write at `atMs` was made outside Hammoc, or null when it is Hammoc's: a finished
   * run's rewrite, a session window's line — the conversation before that window judged in turn
   * (#52: a terminal resume of a session whose engine a move or a shutdown then closed; the outside
   * write is that earlier one — #64), or a turn Hammoc ran (verify47 #39).
   */
  private outsideWriteAt(own: OwnWrites[], file: string, atMs: number, t: { side: string; claudeSlug?: string; session: string | null; now: number }): number | null {
    const by = own.map((w) => ({ w, by: ownWriteBy(w, file, atMs, t.side) }));
    if (by.some((o) => o.by === 'run')) return null;
    const window = by.filter((o) => o.by === 'session').map((o) => o.w).sort((a, b) => a.since - b.since)[0];
    if (window) {
      if (window.since <= 0) return null;
      const before = this.deps.transcriptActivity(file, window.since);
      if (before === null) return atMs;
      return t.now - before >= RECENT_WRITE_WINDOW_MS ? null : this.outsideWriteAt(own, file, before, t);
    }
    return t.session !== null && this.deps.hammocWroteTranscript(t.session, atMs, t.claudeSlug) ? null : atMs;
  }

  /**
   * The tool's plan, its recent-write check judged without Hammoc's own writes: when every recent
   * write it refuses on is Hammoc's, the plan is made forced — what stays recent is Hammoc's, so
   * the note warning of an agent outside Hammoc goes with it (#44). Otherwise the tool's notes —
   * one per folder and rollout, the ones Hammoc wrote among them — become Hammoc's one note of the
   * writes it judged outside (#64): the one confirmation they ask for, naming what it is about.
   * When CLAUDE_CONFIG_DIR names the engine's config folder, the tool is told it, so it moves the
   * conversations Hammoc reads there and that folder's `.claude.json` (RU-09.1.2 v2 #55;
   * agent-repo-move 0.5.11). Unnamed, the tool is told nothing: a `claudeHome` it is given counts
   * as named, and it would look for `.claude.json` inside `<home>/.claude` instead of the home
   * (verify36 new-A).
   */
  private async planJudged(tool: AgentRepoMove, given: Parameters<AgentRepoMove['planMove']>[0], own: OwnWrites[]): Promise<MovePlan> {
    const { claudeHome } = this.deps.homes();
    const options = claudeHome ? { ...given, claudeHome } : given;
    const plan = keepRecordTimes(await tool.planMove(options));
    if (options.force || !plan.notes.some((n) => n.code === RECENT_WRITE_CODE && n.level === 'error')) return plan;
    const outside = await this.outsideRecentWrites(plan, own);
    if (outside.length > 0) {
      const notes = plan.notes.filter((n) => n.code !== RECENT_WRITE_CODE || n.level !== 'error');
      return { ...plan, notes: [outsideWriteNote(outside, this.deps.now()), ...notes] };
    }
    const forced = keepRecordTimes(await tool.planMove({ ...options, force: true }));
    return { ...forced, notes: forced.notes.filter((n) => n.code !== RECENT_WRITE_CODE) };
  }

  /**
   * Remove the legacy session marker from every Claude conversation-history folder. Nothing reads
   * it, so it goes outside the tool's journal and an undo loses nothing — and no folder is picked
   * out by name: the tool merges folders by the path their index holds, and 1.9.0's on POSIX are
   * named for each spelling of the path with no leading hyphen, so no slug names them (verify70 new-A).
   */
  private async dropSessionMarkers(): Promise<void> {
    const projects = this.deps.claudeProjectsDir();
    for (const entry of await fs.readdir(projects, { withFileTypes: true }).catch(() => [] as Dirent[])) {
      if (!entry.isDirectory()) continue;
      await fs.rm(path.join(projects, entry.name, LEGACY_SESSION_MARKER), { force: true }).catch((err) => {
        log.warn(`could not remove the session marker of ${entry.name}: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }

  // ── AC6 ──

  /**
   * The protected root a move of `fromPath` (to `toPath`) would touch, or null: one the moving
   * folder holds, or an owned one either end lies inside (RU-09.1.1 v2 #15). Judged on real
   * paths — another spelling of a protected folder is the same folder (RU-09.1.1 v2 #14).
   */
  async selfProtection(fromPath: string, toPath?: string): Promise<string | null> {
    const held = await protectedRootWithin(fromPath, this.deps.selfProtectedRoots());
    if (held) return held;
    const owned = this.deps.selfOwnedRoots();
    return (await protectedRootAround(fromPath, owned)) ?? (toPath ? await protectedRootAround(toPath, owned) : null);
  }

  /**
   * The registered projects inside the moving folder, paired with where they land — before a plan,
   * as the move is worked out ahead of it. Found by the path as given and by where the folder really
   * is: once a link on the way to an undo's `from` is gone, that spelling leads nowhere and the
   * folder is at its real path (RU-09.1.1 v2 #53).
   */
  private async nestedPairs(e: MoveEnds): Promise<MovePair[]> {
    const pairs: MovePair[] = [];
    const seen = new Set<string>();
    const roots = e.engines && !samePath(e.engines.fromEngine, e.from) ? [e.from, e.engines.fromEngine] : [e.from];
    for (const root of roots) {
      for (const n of await this.deps.nestedProjects(root)) {
        if (pathInsideRoot(n.projectPath, root) === null || seen.has(projectSlugKey(n.projectSlug))) continue;
        seen.add(projectSlugKey(n.projectSlug));
        pairs.push(landedUnder({ fromSlug: n.projectSlug, toSlug: '', fromPath: n.projectPath, toPath: '' }, e));
      }
    }
    return pairs;
  }

  // ── AC5 ──

  /**
   * AC5, judged before the window so a stale request cannot evict engines first.
   * The tool re-judges all of it on re-plan; the exists / nested checks here only
   * refuse what it would refuse too (a case-only rename resolves to `from` itself).
   */
  private async destinationProblem(to: string, fromPath: string): Promise<string | null> {
    if (typeof to !== 'string' || to.trim() === '') return 'MISSING_ARGS';
    // On Windows `\foo` passes isAbsolute but resolves against the server's drive.
    if (!path.isAbsolute(to) || (process.platform === 'win32' && /^[\\/](?![\\/])/.test(to))) return 'NOT_ABSOLUTE';
    try {
      const st = await fs.stat(path.dirname(path.resolve(to)));
      if (!st.isDirectory()) return 'PARENT_MISSING';
    } catch {
      return 'PARENT_MISSING';
    }
    if (path.resolve(to) === path.resolve(fromPath)) return 'SAME_PATH';
    if (!samePath(to, fromPath) && (isWithin(to, fromPath) || isWithin(fromPath, to))) return 'NESTED_PATH';
    const [dest, src] = await Promise.all([fs.lstat(to).catch(() => null), fs.lstat(fromPath).catch(() => null)]);
    if (dest && !(src && dest.dev === src.dev && dest.ino === src.ino)) return 'DEST_EXISTS';
    return null;
  }

  // ── AC7 ──

  /**
   * State-type blockers — synchronous, judged in the same tick the window is entered. The
   * unfinished moves `exceptJournalIds` are not in the way (an undo of itself).
   */
  stateBlockers(projectSlugs: string[], exceptJournalIds: readonly string[] = []): RelocationBlocker[] {
    const blockers: RelocationBlocker[] = [];
    let turns = 0;
    let chain = 0;
    let terminals = 0;
    let runners = 0;
    const seen = new Set<string>();
    for (const slug of projectSlugs) {
      const key = projectSlugKey(slug);
      if (seen.has(key)) continue;
      seen.add(key);
      const a = this.deps.activity(slug);
      turns += a.activeTurns;
      chain += a.chainItems;
      terminals += this.deps.terminals(slug);
      runners += this.deps.liveRunnerInstances(slug);
    }
    if (turns > 0) blockers.push({ reason: 'active-turns', count: turns });
    if (chain > 0) blockers.push({ reason: 'chain-items', count: chain });
    if (terminals > 0) blockers.push({ reason: 'terminals', count: terminals });
    if (runners > 0) blockers.push({ reason: 'runner-instances', count: runners });
    if (this.deps.backupBusy()) blockers.push({ reason: 'backup-running' });
    if (relocationGate.isActive()) blockers.push({ reason: 'relocation-running' });
    const unfinished = new Set(projectSlugs.flatMap((slug) => relocationGate.unfinishedFor(slug)).filter((id) => !exceptJournalIds.includes(id)));
    for (const journalId of unfinished) blockers.push({ reason: 'unfinished-relocation', journalId });
    return blockers;
  }

  /**
   * Live background work of this project's sessions that Hammoc knows of (AC7): sessions
   * with a resident engine, plus sessions whose torn-down engine left a surviving tree.
   * Judged per session like the session's own task list — anything not `gone` is alive.
   */
  async backgroundTaskCount(projectSlug: string): Promise<number> {
    const candidates = new Set<string>(this.deps.residentSessions([projectSlug]).map((id) => id.toLowerCase()));
    for (const id of this.deps.adoptedOrphanSessions()) {
      if (this.deps.sessionBelongsTo(projectSlug, id)) candidates.add(id.toLowerCase());
    }
    let count = 0;
    for (const sessionId of candidates) {
      try {
        count += await this.deps.liveBackgroundTasks(projectSlug, sessionId);
      } catch (err) {
        log.warn(`background-task check failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return count;
  }

  private async diskBlocker(backupBytes: number): Promise<RelocationBlocker | null> {
    const available = await this.deps.freeBytes(this.deps.homes().home);
    if (available === null || available >= backupBytes) return null;
    return { reason: 'disk-space', requiredBytes: backupBytes, availableBytes: available };
  }

  // ── plan (AC4) ──

  private async planWithTool(tool: AgentRepoMove, fromPath: string, to: string, force: boolean, own: OwnWrites[]): Promise<{ plan?: MovePlan; rejected?: RelocationRejection; details?: RelocationRejectionDetails }> {
    const homes = this.deps.homes();
    try {
      const plan = await this.planJudged(tool, { from: fromPath, to, home: homes.home, codexHome: homes.codexHome, hammocHome: homes.hammocHome, force }, own);
      return { plan };
    } catch (err) {
      const e = asToolError(err);
      const code = e.code ?? 'PLAN_READ_FAILED';
      return { rejected: PATH_CODES.has(code) ? 'invalid-path' : 'plan-failed', details: { code, message: e.message ?? String(err) } };
    }
  }

  private async buildView(plan: MovePlan, fromSlug: string, extraBlockers: RelocationBlocker[]): Promise<RelocationPlanView> {
    const sorted = sortNotes(plan.notes);
    const blockers = [...extraBlockers, ...sorted.blockers];
    const disk = await this.diskBlocker(plan.backupBytes);
    if (disk) blockers.push(disk);
    const residentEngines = this.deps.residentSessions([fromSlug]).length;
    const survival = residentEngines > 0 ? await this.deps.survivalEnabled() : true;
    return {
      fromPath: plan.from,
      toPath: plan.to,
      fromSlug,
      toSlug: plan.slug.to,
      merge: plan.notes.some((n) => n.code === 'CLAUDE_SLUG_MERGE'),
      caseOnly: plan.caseOnly,
      providers: summarizeProviders(plan),
      notes: sorted.notes,
      blockers,
      backupBytes: plan.backupBytes,
      canApply: blockers.length === 0,
      needsConfirmation: blockers.length === 0 && sorted.recentWrites,
      residentEngines,
      residentEnginesEndBackgroundWork: residentEngines > 0 && !survival,
    };
  }

  /**
   * POST /api/projects/:slug/relocate/plan — the plan object is not kept. The slug-named
   * records are settled and set aside as an apply does before the tool plans, so the preview
   * judges what the move would (RU-09.1.1 v2 #34); left unapplied, that is the state a failed
   * move leaves — each folder is taken back by its own path.
   */
  async plan(projectSlug: string, to: string): Promise<RelocationPlanResponse> {
    const fromSlug = await this.deps.canonicalSlug(projectSlug);
    if (!fromSlug) return { rejected: 'not-found' };
    let fromPath: string;
    try {
      fromPath = await this.deps.resolveProjectPath(fromSlug);
    } catch {
      return { rejected: 'not-found' };
    }
    const problem = await this.destinationProblem(to, fromPath);
    if (problem) return { rejected: 'invalid-path', details: { code: problem } };
    const guarded = await this.selfProtection(fromPath, to);
    if (guarded) return { rejected: 'self-protected', details: { path: guarded } };

    const tool = await this.deps.loadTool();
    const arriving = await this.nestedPairs(aheadEnds(fromPath, path.resolve(to)));
    const arrivingSlug = movedClaudeProjectSlug(fromPath, fromPath, path.resolve(to));
    await this.deps.settleRecords([fromPath, ...arriving.map((n) => n.fromPath)]);
    await this.deps.setAsideArrivals(arrivals([{ fromSlug, toSlug: arrivingSlug, fromPath, toPath: path.resolve(to) }, ...arriving]));
    await this.dropSessionMarkers();
    const planned = await this.planWithTool(tool, fromPath, to, false, this.ownWrites());
    if (!planned.plan) return { rejected: planned.rejected, details: planned.details };
    const plan = planned.plan;
    const nested = asToolTook(await this.nestedPairs({ ...toolEnds(plan), from: fromPath }), plan.mapping?.slugPairs ?? []);
    await this.refreshUnfinished();
    const blockers = this.stateBlockers([fromSlug, plan.slug.to, ...nestedSlugs(nested)]);
    let background = 0;
    for (const slug of [fromSlug, ...nested.map((n) => n.fromSlug)]) background += await this.backgroundTaskCount(slug);
    if (background > 0) blockers.push({ reason: 'background-tasks', count: background });
    // The plan made ahead of what the move joins: the runner records it leaves under another name
    // of a moving path are joined under the engine's before the move (#69), the observability log
    // after it — neither is left, so neither is told, nor refuses the move (verify81 new-A).
    const runners = path.join(this.deps.homes().hammocHome, 'script-runner');
    const joinedRunners = new Set(this.runnerJoins([fromPath, ...nested.map((n) => n.fromPath)]).map((j) => planKey(plan, path.join(runners, j.from))));
    const joinedLogs = new Set(observabilityJoins(plan).map((j) => j.note));
    const left = plan.notes.filter((n) => !joinedLogs.has(n) && !(n.code === 'HAMMOC_RUNNER_DIR_CONFLICT' && typeof n.from === 'string' && joinedRunners.has(planKey(plan, n.from))));
    return { plan: await this.buildView({ ...plan, notes: left }, fromSlug, blockers) };
  }

  // ── apply / undo: the pre-response stages (AC9 / AC18) ──

  /** Unwind a refused request's window, watchers and locks — every exit path (AC9). */
  private async unwind(p: Prepared): Promise<void> {
    // Once the window is entered, `file:watch` / `harness:subscribe` only record
    // membership — so resume even when the refusal came before the pause, or
    // those entries would never get a watcher (resume skips already-open ones).
    if (p.enteredWindow) {
      await this.deps.resumeWatchers(p.ctx.watchSlugs, true).catch((err) => {
        log.warn(`watcher resume after a refused relocation failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
    // A refused move has no pairs to reload: a join it could not take back left records under the
    // engine's name that memory lists under the other — both names read from disk again (verify84 #74).
    const leftJoined = this.takeJoinsBack(p.ctx);
    await this.reloadJoinedAway(p.ctx, leftJoined).catch((err) => {
      log.warn(`runner reload after a refused relocation failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    for (const release of p.ctx.releases.splice(0)) release();
    if (p.enteredWindow) relocationGate.exit(p.ctx.relocationId);
  }

  /**
   * The runner records of each moving project (`projectPaths`) kept under one of its older names
   * beside the engine's (#69 — a long path's records from before Hammoc named folders like the
   * engine, while their join waits): the joins that bring them under the engine's name, the one a
   * move renames them from. Records a running runner uses, or that cannot be joined
   * (`runnerRecordsJoinProblem`), are left: the tool keeps them under the old name, a conflict
   * that refuses the move.
   */
  private runnerJoins(projectPaths: string[]): Array<{ from: string; into: string }> {
    const runners = path.join(this.deps.homes().hammocHome, 'script-runner');
    const joins: Array<{ from: string; into: string }> = [];
    for (const projectPath of projectPaths) {
      const into = encodeClaudeProjectSlug(path.resolve(projectPath));
      if (!existsSync(path.join(runners, into))) continue;
      for (const from of legacyClaudeProjectSlugs(projectPath)) {
        if (projectSlugKey(from) === projectSlugKey(into) || !existsSync(path.join(runners, from))) continue;
        if (this.deps.liveRunnerInstances(from) > 0 || this.deps.liveRunnerInstances(into) > 0) continue;
        if (this.deps.runnerRecordsJoinProblem(from, into) !== null) continue;
        joins.push({ from, into });
      }
    }
    return joins;
  }

  /**
   * A move that did not go through (refused, or rolled back whole) leaves the runner records as they
   * were (#69). Returns the names joined into where a take-back failed — records may be left there.
   */
  private takeJoinsBack(ctx: RunContext): string[] {
    const into: string[] = [];
    for (const j of (ctx.unjoins ?? []).splice(0).reverse()) {
      try {
        j.undo();
      } catch (err) {
        // Left joined, they are the project's under the engine's name — where Hammoc reads them.
        (ctx.joinedAway ??= []).push(j.slug);
        into.push(j.into);
        log.warn(`taking back the runner records joined before the move failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return into;
  }

  /** A move that went through, or a rollback that left the records where they went: the joins stay (#69, #74). */
  private keepJoins(ctx: RunContext): void {
    for (const { slug } of (ctx.unjoins ?? []).splice(0)) (ctx.joinedAway ??= []).push(slug);
  }

  /**
   * AC9 steps 3–4 (shared by apply and undo): background work first, then quiesce.
   * Returns a refusal, or null when the project is ready to move.
   */
  private async quiesce(p: Prepared, ownSlugs: string[]): Promise<RelocationStartResponse | null> {
    let background = 0;
    for (const slug of ownSlugs) background += await this.backgroundTaskCount(slug);
    if (background > 0) return rejection('blocked', { blockers: [{ reason: 'background-tasks', count: background }] });

    // Writes that passed the HTTP guard just before the window finish first — before the
    // methodology locks, which one of them may be waiting on (RU-09.1.1 v2 #21).
    await this.deps.settleRequests(p.ctx.watchSlugs);

    const lockSlugs = [...new Map(p.ctx.watchSlugs.map((s) => [s, s])).values()];
    for (const slug of lockSlugs) p.ctx.releases.push(await this.deps.holdMethodologyLock(slug));

    const since = this.deps.now();
    const { recycled, skipped } = await this.deps.recycleEngines(ownSlugs);
    // What they write as they close is Hammoc's, not an outside agent's (RU-09.1.1 v2 verify40 #37).
    p.ctx.ownWrites = { since, sessions: recycled };
    if (skipped.length > 0) return rejection('blocked', { blockers: [{ reason: 'active-turns', count: skipped.length }] });

    this.deps.pauseWatchers(p.ctx.watchSlugs);
    await this.deps.settleCaches(p.ctx.watchSlugs);
    return null;
  }

  /** POST /api/projects/:slug/relocate */
  async apply(projectSlug: string, request: { to: string; confirmRecentWrites?: boolean }): Promise<RelocationStartResponse> {
    // 1. input + self-protection
    const fromSlug = await this.deps.canonicalSlug(projectSlug);
    if (!fromSlug) return rejection('not-found');
    let fromPath: string;
    try {
      fromPath = await this.deps.resolveProjectPath(fromSlug);
    } catch {
      return rejection('not-found');
    }
    const problem = await this.destinationProblem(request.to, fromPath);
    if (problem) return rejection('invalid-path', { code: problem });
    const guarded = await this.selfProtection(fromPath, request.to);
    if (guarded) return rejection('self-protected', { path: guarded });
    const tool = await this.deps.loadTool();
    const to = path.resolve(request.to);
    const provisionalToSlug = movedClaudeProjectSlug(fromPath, fromPath, to);
    const nested = await this.nestedPairs(aheadEnds(fromPath, to));
    // Before the window: inside it the moving paths are not settled (RU-09.1.1 v2 #16).
    await this.deps.settleRecords([fromPath, ...nested.map((n) => n.fromPath)]);
    await this.deps.setAsideArrivals(arrivals([{ fromSlug, toSlug: provisionalToSlug, fromPath, toPath: to }, ...nested]));
    await this.dropSessionMarkers();

    const relocationId = randomUUID();
    const p: Prepared = {
      ctx: {
        relocationId,
        kind: 'apply',
        requestSlug: projectSlug,
        fromSlug,
        toSlug: provisionalToSlug,
        fromPath,
        toPath: to,
        nested,
        releases: [],
        watchSlugs: [fromSlug, provisionalToSlug, ...nestedSlugs(nested)],
      },
      enteredWindow: false,
    };

    // 2. state blockers + window entry — one synchronous stretch, once the unfinished moves are
    // read from the journals (#55).
    await this.refreshUnfinished();
    const blockers = this.stateBlockers([fromSlug, provisionalToSlug, ...nestedSlugs(nested)]);
    if (blockers.length > 0) return rejection('blocked', { blockers });
    if (!relocationGate.enter({ relocationId, slugs: [fromSlug, provisionalToSlug, projectSlug, ...nestedSlugs(nested)], paths: [fromPath, to, ...nested.map((n) => n.fromPath)] })) {
      return rejection('blocked', { blockers: [{ reason: 'relocation-running' }] });
    }
    p.enteredWindow = true;

    let started = false;
    try {
      // 3–4. background work, then quiesce.
      const refused = await this.quiesce(p, [fromSlug, ...nested.map((n) => n.fromSlug)]);
      if (refused) return refused;
      // A moving project's runner records under two of its names join under the engine's (#69):
      // planned apart, the tool would leave the old name's behind (agent-repo-move 0.5.10).
      for (const j of this.runnerJoins([fromPath, ...nested.map((n) => n.fromPath)])) {
        const undo = this.deps.joinRunnerRecords(j.from, j.into);
        if (undo) (p.ctx.unjoins ??= []).push({ slug: j.from, into: j.into, undo });
      }

      // 5. re-plan inside the window, and the blockers only a plan can tell.
      const planned = await this.planWithTool(tool, fromPath, to, request.confirmRecentWrites === true, this.ownWrites(p.ctx));
      if (!planned.plan) return rejection(planned.rejected ?? 'plan-failed', planned.details);
      const plan = planned.plan;
      p.ctx.toPath = plan.to;
      p.ctx.toSlug = plan.slug.to;
      const plannedNested = asToolTook(nested.map((n) => landedUnder(n, { ...toolEnds(plan), from: fromPath })), plan.mapping?.slugPairs ?? []);
      p.ctx.nested = plannedNested;
      const newSlugs = [plan.slug.to, ...plannedNested.map((n) => n.toSlug)];
      relocationGate.extend(relocationId, newSlugs);
      for (const slug of newSlugs) {
        if (p.ctx.watchSlugs.some((s) => projectSlugKey(s) === projectSlugKey(slug))) continue;
        // The tool kept an existing folder's spelling for the new slug: quiesce that one too.
        p.ctx.watchSlugs.push(slug);
        p.ctx.releases.push(await this.deps.holdMethodologyLock(slug));
        this.deps.pauseWatchers([slug]);
      }
      const view = await this.buildView(plan, fromSlug, []);
      if (view.blockers.length > 0) return rejection('blocked', { blockers: view.blockers });
      if (view.needsConfirmation) return rejection('confirmation-required');

      started = true;
      const crossVolume = await this.isCrossVolume(fromPath, plan.to);
      this.startRun(p.ctx, () => this.runApply(p.ctx, tool, plan, crossVolume));
      return { started: true, relocationId };
    } catch (err) {
      log.error(`relocation pre-checks failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      return rejection('plan-failed', { code: 'INTERNAL', message: err instanceof Error ? err.message : String(err) });
    } finally {
      if (!started) await this.unwind(p);
    }
  }

  /**
   * The undo Hammoc refuses of a move the tool would undo (`undoable`) — judged here once, for the
   * undo and for the moves listed with it (RU-09.1.1 v2 #76: a list that told the tool's value
   * showed an undo the server always refused). `recordsOnly`: the undo's own question too.
   */
  private async undoRefusal(
    move: MoveSummary,
    unfinished: boolean,
  ): Promise<{ recordsOnly: boolean; refusal: { reason: RelocationNotUndoableReason; code: string; message: string } | null }> {
    const home = this.deps.homes().home;
    // A records-only move (the settle of a forgotten one, the tool's `--already-moved`) took the
    // records to a folder already there: its undo takes them back to the origin without the
    // folder, splitting them from it again (RU-09.1.1 v2 #35 · verify36 memo 5). A finished one is
    // undone only when the folder is back at the origin; its backup stays — the tool's CLI can
    // still read it. An unfinished one (cut off, its rollback incomplete) is undone as any is: the
    // records go back to where they stood before it (verify37 new-C).
    const recordsOnly = !samePath(move.from, move.to) && (await journalMovedProjectFolder(home, move.id)) === false && !(await isDirectory(move.from));
    if (recordsOnly && !unfinished) {
      return {
        recordsOnly,
        refusal: {
          reason: 'records-only',
          code: 'RECORDS_ONLY',
          message: `Move ${move.id} only brought the records to the folder already at ${move.to}; undoing it would take them back to ${move.from}, where the folder is not.`,
        },
      };
    }
    // The rename of a path's records to the engine's name (the same path — #38 · #41) moved no
    // folder: its undo would only take them back to the old name Hammoc no longer reads. Nothing
    // a person moved is left to undo (the screen's text for a code other than RECORDS_ONLY). A
    // case-only rename is the same path where case is ignored, but it moved the folder: its
    // journal has the step, and its undo sets the name back (#47).
    if (samePath(move.from, move.to) && !unfinished && (await journalMovedProjectFolder(home, move.id)) !== true) {
      return {
        recordsOnly,
        refusal: {
          reason: 'engine-name-rename',
          code: 'ENGINE_NAME_RENAME',
          message: `Move ${move.id} only renamed the records of ${move.to} to the folder name Claude Code uses; undoing it would take them back to a name Hammoc no longer reads.`,
        },
      };
    }
    return { recordsOnly, refusal: null };
  }

  /** A listed move as the screens read it: one whose undo Hammoc refuses is not undoable, and says why (#76). */
  private async listedRecord(m: MoveSummary, journaled: JournalView): Promise<RelocationRecord> {
    const record = toRecord(m);
    if (!m.undoable || isUnfinished(m, journaled)) return record;
    const { refusal } = await this.undoRefusal(m, false);
    return refusal ? { ...record, undoable: false, notUndoableReason: refusal.reason } : record;
  }

  /** POST /api/relocations/:journalId/undo — the same stages, following the journal (AC18). */
  async undo(journalId: string): Promise<RelocationStartResponse> {
    const tool = await this.deps.loadTool();
    const homes = this.deps.homes();
    // 1. journal check + self-protection of both paths
    const move = (await tool.listMoves({ home: homes.home })).find((m) => m.id === journalId);
    if (!move) return rejection('not-found');
    if (!move.undoable) return rejection('not-undoable');
    const unfinished = isUnfinished(move, await this.journaledUnfinished());
    const { recordsOnly, refusal } = await this.undoRefusal(move, unfinished);
    if (refusal) return rejection('not-undoable', { code: refusal.code, message: refusal.message });
    // The forgotten move it settles holds the same slugs, its records gathered where this undo
    // takes them back to: not in the way — and settled again once it is undone (verify37 new-C).
    const settles = recordsOnly
      ? (await unfinishedMoves(homes.home))
          .filter((f) => f.gatheredSide && samePath(f[f.gatheredSide], move.to) && samePath(f[f.gatheredSide === 'from' ? 'to' : 'from'], move.from))
          .map((f) => f.id)
      : [];
    // The undo moves the folder now at the move's destination back to its origin.
    const guarded = (await this.selfProtection(move.to, move.from)) ?? (await this.selfProtection(move.from));
    if (guarded) return rejection('self-protected', { path: guarded });
    const { fromSlug: originalSlug, toSlug: movedSlug } = journalSlugs(move);
    const currentSlug = (await this.deps.canonicalSlug(movedSlug)) ?? movedSlug;
    // An undo takes back what its move took: what the journal does not name stays where it is (a
    // project registered there since). A journal that kept no pairs tells nothing.
    const journaled = await journalSlugPairs(homes.home, move.id);
    // Where the move kept each recorded path's spelling, each goes back by it (#48).
    const around = await this.nestedPairs(backwards(toolEnds(move), move.pathPairs));
    const nested = journaled ? asToolTook(around, journaled.map(({ from, to }) => ({ from: to, to: from }))) : around;
    // The tool plans nothing for an undo: a step it cannot take back it skips and undoes the
    // rest around it, leaving the project half-way (RU-09.1.1 v2 #34 new-A). What would stop the
    // folder's step is refused here, before anything moves — as the tool reckons it, so the two
    // cannot disagree (agent-repo-move 0.5.7 `undoFolderStep`, #53): the folder found where the
    // move put it, or by its real path once a link on the way is gone; found nowhere, the records
    // would go back without it; something at the origin while the folder is still away is another
    // project's (a case-only rename is one folder — on macOS too, #47).
    const folder = await tool.undoFolderStep({ home: homes.home, id: move.id });
    if (folder?.problem) {
      return rejection('blocked', { blockers: [{ reason: 'tool-blocked', code: folder.problem.code, message: folder.problem.message }] });
    }
    // Before the window, as for an apply: the undo brings the project back to its origin. An
    // unfinished move holds its records where the tool left them; only its journal's steps say
    // what at the origin is in the way (verify29).
    if (!unfinished) await this.deps.settleRecords([move.to, ...nested.map((n) => n.fromPath)]);
    const inTheWay = unfinished
      ? await this.deps.setAsideBeforeRetry(move.id, [move.from, ...nested.map((n) => n.toPath)])
      : await this.deps.setAsideArrivals(arrivals([{ fromSlug: movedSlug, toSlug: originalSlug, fromPath: move.to, toPath: move.from }, ...nested]));
    if (inTheWay.length > 0) return rejection('blocked', { blockers: inTheWay });
    // Where the folder ends up — what the result names and the records' owners follow (#65): where
    // the tool takes it back, the real path it had once a link on the way to the origin is gone
    // (#53). With its step taken back already (an unfinished undo sent again), it is back by the
    // same rule: at the origin as given while that leads to it, else at the real path.
    const backAt = folder?.to
      ?? (!recordsOnly && move.fromEngine && !samePath(move.fromEngine, move.from) && !(await isDirectory(move.from)) && (await isDirectory(move.fromEngine))
        ? move.fromEngine
        : move.from);

    const relocationId = randomUUID();
    const p: Prepared = {
      ctx: {
        relocationId,
        kind: 'undo',
        requestSlug: currentSlug,
        // The undo moves records from the move's destination back to its origin.
        fromSlug: currentSlug,
        toSlug: originalSlug,
        fromPath: move.to,
        toPath: backAt,
        nested,
        releases: [],
        watchSlugs: [currentSlug, originalSlug, ...nestedSlugs(nested)],
        // The project folder stays where it is: its records' owners stay with it.
        ...(recordsOnly ? { recordsOnly: true } : {}),
      },
      enteredWindow: false,
    };

    // 2. — the journal being undone is not its own blocker (AC7 exception).
    await this.refreshUnfinished();
    const blockers = this.stateBlockers([currentSlug, originalSlug, ...nestedSlugs(nested)], [journalId, ...settles]);
    if (blockers.length > 0) return rejection('blocked', { blockers });
    if (!relocationGate.enter({ relocationId, slugs: [currentSlug, originalSlug, ...nestedSlugs(nested)], paths: [move.from, move.to, ...nested.map((n) => n.fromPath)] })) {
      return rejection('blocked', { blockers: [{ reason: 'relocation-running' }] });
    }
    p.enteredWindow = true;

    let started = false;
    try {
      const refused = await this.quiesce(p, [currentSlug, originalSlug, ...nested.map((n) => n.fromSlug)]);
      if (refused) return refused;
      started = true;
      const startedAt = this.deps.now();
      this.startRun(p.ctx, async () => {
        await this.runUndo(p.ctx, tool, journalId);
        // What it rewrote is Hammoc's before the settle it held plans again (RU-09.1.1 v2 verify40 #37).
        this.noteRunWrites(p.ctx, startedAt);
        for (const id of settles) retryForgottenMoveSettle(id);
      }, journalId);
      return { started: true, relocationId };
    } catch (err) {
      log.error(`undo pre-checks failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      return rejection('plan-failed', { code: 'INTERNAL', message: err instanceof Error ? err.message : String(err) });
    } finally {
      if (!started) await this.unwind(p);
    }
  }

  private async isCrossVolume(fromPath: string, toPath: string): Promise<boolean> {
    try {
      const [a, b] = await Promise.all([fs.stat(fromPath), fs.stat(path.dirname(toPath))]);
      return a.dev !== b.dev;
    } catch {
      return false;
    }
  }

  // ── the background run ──

  private startRun(ctx: RunContext, body: () => Promise<void>, journalId?: string): void {
    const run: RelocationRun = {
      relocationId: ctx.relocationId,
      kind: ctx.kind,
      projectSlug: ctx.requestSlug,
      ...(journalId ? { journalId } : {}),
      status: 'running',
      done: Promise.resolve(),
    };
    const startedAt = this.deps.now();
    // The transcripts it rewrote, while the tool counts them recent (RU-09.1.1 v2 verify40 #37).
    const judged = async () => {
      try {
        await body();
      } finally {
        this.noteRunWrites(ctx, startedAt);
      }
    };
    run.done = judged().catch((err) => {
      // The run's own handlers report every expected failure; this is a bug net.
      log.error(`relocation ${ctx.relocationId} crashed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    });
    this.runs.set(ctx.relocationId, run);
    while (this.runs.size > RECORD_RETENTION) {
      const oldest = [...this.runs.values()].find((r) => r.status !== 'running');
      if (!oldest) break;
      this.runs.delete(oldest.relocationId);
    }
  }

  /** A step of a run, for the screens: the tool's label stays for older ones, which show it as it is; they word it by provider and kind (#68). */
  private progress(ctx: RunContext, step: number, total: number, label: string, o: { provider?: string; stepKind?: string; longStep?: boolean } = {}): void {
    this.deps.emit('project:relocation-progress', {
      relocationId: ctx.relocationId,
      kind: ctx.kind,
      projectSlug: ctx.requestSlug,
      step,
      total,
      label,
      ...(o.provider ? { provider: o.provider } : {}),
      ...(o.stepKind ? { stepKind: o.stepKind } : {}),
      ...(o.longStep ? { longStep: true } : {}),
    });
  }

  private async runApply(ctx: RunContext, tool: AgentRepoMove, plan: MovePlan, crossVolume: boolean): Promise<void> {
    try {
      const result = await this.deps.withLedgerLock(() =>
        applyKeepingRecordTimes(tool, plan, {
          log: (op, { index, total }) => this.progress(ctx, index + 1, total, op.label, { provider: op.provider, stepKind: op.kind, longStep: crossVolume && op.kind === 'move-dir' }),
        }),
      );
      ctx.toSlug = result.slug.to;
      this.keepJoins(ctx);
      // A moving path's observability log the tool left under another of its names, the engine's
      // having taken the new one: the same project's, joined there (verify81 new-A ③).
      for (const j of observabilityJoins(plan)) {
        await this.deps.joinObservabilityLog(j.fromSlug, j.intoSlug).catch((err) => {
          log.warn(`joining the observability log of ${j.fromSlug} into ${j.intoSlug} failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      await this.finishSuccess(ctx, {
        journalId: result.journalId,
        backupBytes: result.backupBytes,
        warnings: result.warnings.map((w) => ({ code: w.code, message: w.message, ...(w.path ? { path: w.path } : {}) })),
      });
    } catch (err) {
      const e = asToolError(err);
      // Rolled back, the records stand as before the move — joined; held, they stay where the tool left them.
      if (e.rollbackIncomplete === true) this.keepJoins(ctx);
      else this.takeJoinsBack(ctx);
      await this.finishFailure(ctx, {
        code: e.code ?? 'APPLY_FAILED',
        message: e.message ?? String(err),
        ...(e.journalId ? { journalId: e.journalId } : {}),
        rollbackIncomplete: e.rollbackIncomplete === true,
      });
    }
  }

  private async runUndo(ctx: RunContext, tool: AgentRepoMove, journalId: string): Promise<void> {
    const homes = this.deps.homes();
    try {
      const result = await this.deps.withLedgerLock(() =>
        tool.undoMove({ home: homes.home, id: journalId, log: (p) => this.progress(ctx, p.index, p.total, p.message.trim(), { stepKind: p.type }) }),
      );
      if (result.failures.length > 0) {
        await this.finishFailure(ctx, {
          code: result.failures[0].code,
          message: result.failures.map((f) => f.message).join('\n'),
          journalId,
          rollbackIncomplete: true,
        });
        return;
      }
      if (result.slug) ctx.toSlug = result.slug.to;
      const summary = (await tool.listMoves({ home: homes.home })).find((m) => m.id === journalId);
      await this.finishSuccess(ctx, {
        journalId,
        backupBytes: summary?.backupBytes ?? 0,
        warnings: undoWarnings(result.notes),
      });
      relocationGate.clearUnfinished(journalId);
    } catch (err) {
      const e = asToolError(err);
      await this.finishFailure(ctx, {
        code: e.code ?? 'UNDO_STEP_FAILED',
        message: e.message ?? String(err),
        journalId,
        // Only a step failure leaves records half-restored; a precondition error
        // (NOT_UNDOABLE, MOVE_RUNNING, JOURNAL_NOT_FOUND) never touched anything.
        rollbackIncomplete: e.rollbackIncomplete === true,
      });
    }
  }

  /** AC14 → AC15: clean up, open the window, release the locks, then announce. */
  private async finishSuccess(ctx: RunContext, outcome: { journalId: string; backupBytes: number; warnings: ProjectRelocatedEvent['warnings'] }): Promise<void> {
    this.engineRenamesRead = null;
    try {
      await this.cleanupAfterMove(ctx);
    } catch (err) {
      log.error(`post-move cleanup failed (${ctx.fromSlug} → ${ctx.toSlug}): ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    }
    await this.noteMoveFollowed(outcome.journalId);
    relocationGate.exit(ctx.relocationId);
    // The old slug's entries stay dormant until their sockets leave; the new slug's
    // (recorded during the window) and the user-scope harness watcher open now.
    const newSlugs = movePairs(ctx).map((pair) => pair.toSlug);
    const newKeys = new Set(newSlugs.map(projectSlugKey));
    const oldOnly = ctx.watchSlugs.filter((s) => !newKeys.has(projectSlugKey(s)));
    this.deps.forgetPausedWatchers(oldOnly);
    await this.deps.resumeWatchers(newSlugs, true).catch((err) => {
      log.warn(`watcher resume after relocation failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    for (const release of ctx.releases.splice(0)) release();
    // A project the tool left stays on its card: nothing moved for a screen to follow. Read letter
    // by letter: a case-only move of the folder around it is the same path, and its screens follow.
    const movedInside = ctx.nested.filter((n) => n.fromSlug !== n.toSlug || n.fromPath !== n.toPath);
    const event: ProjectRelocatedEvent = {
      relocationId: ctx.relocationId,
      kind: ctx.kind,
      fromSlug: ctx.fromSlug,
      toSlug: ctx.toSlug,
      fromPath: ctx.fromPath,
      toPath: ctx.toPath,
      journalId: outcome.journalId,
      backupBytes: outcome.backupBytes,
      warnings: outcome.warnings,
      // SR-C v2 #7: the projects moved along inside it — their screens follow them too.
      ...(movedInside.length > 0
        ? { nested: movedInside.map(({ fromSlug, toSlug, fromPath, toPath }) => ({ fromSlug, toSlug, fromPath, toPath })) }
        : {}),
    };
    const run = this.runs.get(ctx.relocationId);
    if (run) {
      run.status = 'succeeded';
      run.result = event;
      run.finishedAt = ++this.finishCount;
      run.journalId = outcome.journalId;
    }
    log.info(`relocation ${ctx.kind} done: ${ctx.fromPath} → ${ctx.toPath} (${ctx.fromSlug} → ${ctx.toSlug}), journal ${outcome.journalId}`);
    this.deps.emit('project:relocated', event);
  }

  /** AC16: resync → watchers → window + locks → announce. */
  private async finishFailure(ctx: RunContext, failure: { code: string; message: string; journalId?: string; rollbackIncomplete: boolean }): Promise<void> {
    log.warn(`relocation ${ctx.kind} failed (${failure.code}${failure.rollbackIncomplete ? ', rollback incomplete' : ''}): ${failure.message}`);
    // The tool renamed record folders and took (some) back: nothing settled before holds (verify29).
    forgetSettledSlugRecords();
    try {
      await this.resyncAfterFailure(ctx, failure);
    } catch (err) {
      log.error(`post-failure resync failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    }
    await this.deps.resumeWatchers(ctx.watchSlugs, true).catch((err) => {
      log.warn(`watcher resume after a failed relocation failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    await this.noteMoveFollowed(failure.journalId);
    relocationGate.exit(ctx.relocationId);
    for (const release of ctx.releases.splice(0)) release();
    const event: ProjectRelocationFailedEvent = {
      relocationId: ctx.relocationId,
      kind: ctx.kind,
      projectSlug: ctx.requestSlug,
      code: failure.code,
      message: failure.message,
      ...(failure.journalId ? { journalId: failure.journalId } : {}),
      rollbackIncomplete: failure.rollbackIncomplete,
    };
    const run = this.runs.get(ctx.relocationId);
    if (run) {
      run.status = 'failed';
      run.failure = event;
      run.finishedAt = ++this.finishCount;
    }
    this.deps.emit('project:relocation-failed', event);
  }

  /**
   * AC14: in-memory state keyed by the old slug, moved to the new one — for the moving
   * project and every registered project inside it. A pair is what the tool did with the
   * records ({@link asToolTook}): one it left has one slug and one path, and nothing changes.
   */
  private async cleanupAfterMove(ctx: RunContext): Promise<void> {
    const projects = this.deps.claudeProjectsDir();
    await this.reloadJoinedAway(ctx);
    for (const { fromSlug, toSlug, fromPath, toPath } of movePairs(ctx)) {
      // First the records' owner: reloading the runners reads the project's settings, which read
      // its guarded record — before the owner names the new path, that read finds a record "not
      // known to be" the project's (#75). Not fatal to the rest: an owner left unrewritten is proven
      // by the move journal when read. A settle owned its gathered records already — the path is
      // the project's, not a new one.
      if (!ctx.recordsOnly) {
        await this.deps.relocateRecordOwners({ fromPath, toPath, toSlug }).catch((err) => {
          log.warn(`record owners after relocation (${fromPath} → ${toPath}): ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      // Runners: drop both buckets (the destination may have held its own), reload the new.
      this.deps.unloadRunners(fromSlug);
      if (projectSlugKey(toSlug) !== projectSlugKey(fromSlug)) this.deps.unloadRunners(toSlug);
      await this.deps.reloadRunners(toSlug);
      this.deps.relocateRunnerObserver(fromSlug, toSlug);
      this.deps.relocateRunnerWatches({ fromSlug, toSlug, fromPath, toPath });
      this.deps.relocateNews(fromSlug, toSlug);
      // Session → project map, parked codex index records and parked model / effort picks.
      this.deps.relocateSessionMap(fromSlug, toSlug);
      this.deps.relocatePendingCodex({ fromSlug, toSlug, fromPath, toPath });
      this.deps.relocateSelections(fromSlug, toSlug);
      // Caches: codex history (rollouts grew/shrank with the paths) and Claude transcripts.
      await this.deps.invalidateCodexCache(toSlug);
      // Story 66.2: the on-disk Claude copies of both folders describe the old paths (a tool that
      // keeps a folder's name keeps its history-cache) — gone before the move settles.
      await this.deps.invalidateClaudeCache(path.join(projects, fromSlug));
      await this.deps.invalidateClaudeCache(path.join(projects, toSlug));
    }
    this.deps.dropSessionBuffers();
    // The tool swapped the schedule ledger file: re-apply its owner-only permissions.
    await this.deps.rehardenLedger();
  }

  /**
   * #74: a name a join emptied before the move is none of the move's pairs — its runners, loaded
   * under it at boot, would stay listed there beside the joined name's. Dropped before the pairs
   * reload theirs, and read again (no folder: an empty list, announced). `also`: names no pair
   * covers that a join may have left records under (a refused move — verify84 #74).
   */
  private async reloadJoinedAway(ctx: RunContext, also: string[] = []): Promise<void> {
    const slugs = new Map([...(ctx.joinedAway ?? []), ...also].map((s) => [projectSlugKey(s), s]));
    for (const slug of slugs.values()) {
      this.deps.unloadRunners(slug);
      await this.deps.reloadRunners(slug);
    }
  }

  /**
   * AC16 step 1: bring memory in line with wherever the records actually are — both
   * slugs reloaded from disk. An incomplete rollback joins the unfinished set HERE,
   * before the window opens, so no schedule tick fires into split records.
   */
  private async resyncAfterFailure(ctx: RunContext, failure: { journalId?: string; rollbackIncomplete: boolean }): Promise<void> {
    const projects = this.deps.claudeProjectsDir();
    if (failure.rollbackIncomplete && failure.journalId) {
      // Recorded in the move's own direction (origin → destination) for an apply.
      const [origin, destination] = ctx.kind === 'apply' ? [ctx.fromSlug, ctx.toSlug] : [ctx.toSlug, ctx.fromSlug];
      // The projects inside it it took along are split as well (#55 new-inside).
      relocationGate.markUnfinished(failure.journalId, origin, destination, ctx.nested.map((n) => ({ from: n.fromSlug, to: n.toSlug })));
    }
    await this.reloadJoinedAway(ctx);
    for (const { fromSlug, toSlug, fromPath, toPath } of movePairs(ctx)) {
      const slugs = projectSlugKey(fromSlug) === projectSlugKey(toSlug) ? [fromSlug] : [fromSlug, toSlug];
      for (const slug of slugs) this.deps.unloadRunners(slug);
      for (const slug of slugs) await this.deps.reloadRunners(slug);
      // A Claude session is where its transcript is; a Codex session has none — its index
      // entry is its only record here (RU-09.1.1 v2 #24).
      const indexed = new Map(slugs.map((slug) => [slug, indexedSessionIds(path.join(projects, slug))]));
      const recordIn = (slug: string, sessionId: string) =>
        existsSync(path.join(projects, slug, `${sessionId}.jsonl`)) || (indexed.get(slug)?.has(sessionId) ?? false);
      this.deps.relocateSessionMap(fromSlug, toSlug, (sessionId) => (recordIn(toSlug, sessionId) && !recordIn(fromSlug, sessionId) ? toSlug : fromSlug));
      const fromDirExists = existsSync(path.join(projects, fromSlug));
      this.deps.relocatePendingCodex({ fromSlug, toSlug, fromPath, toPath }, () => (fromDirExists ? 'from' : 'to'));
      for (const slug of slugs) {
        await this.deps.invalidateCodexCache(slug);
        await this.deps.invalidateClaudeCache(path.join(projects, slug));
      }
      // The unread marks are wherever the rollback left them — re-read both slugs.
      this.deps.relocateNews(fromSlug, toSlug);
    }
    this.deps.dropSessionBuffers();
    await this.deps.rehardenLedger();
  }

  // ── status for MCP (AC25) ──

  status(relocationId: string): RelocationRun | undefined {
    return this.runs.get(relocationId);
  }

  /**
   * GET /api/relocations/events (SR-D v2 #15): the finish events after the caller's cursor. The
   * socket events reach only the browsers connected when they go out, and a screen left on a
   * moved project's old address can follow it only from the `project:relocated` it missed. A
   * cursor from another epoch (before a restart) reads every run kept since the start.
   */
  finishedSince(cursor?: { epoch: string; after: number }): RelocationEventsResponse {
    const after = cursor?.epoch === this.epoch ? cursor.after : 0;
    const events: RelocationFinishedEvent[] = [...this.runs.values()]
      .filter((r) => r.finishedAt !== undefined && r.finishedAt > after)
      .sort((a, b) => a.finishedAt! - b.finishedAt!)
      .map((r) => (r.result ? { type: 'relocated', event: r.result } : { type: 'failed', event: r.failure! }));
    return { epoch: this.epoch, latest: this.finishCount, events };
  }

  /** Wait up to `timeoutMs` for a run to finish; resolves to its record either way. */
  async waitFor(relocationId: string, timeoutMs: number): Promise<RelocationRun | undefined> {
    const run = this.runs.get(relocationId);
    if (!run) return undefined;
    if (run.status !== 'running') return run;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      run.done,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    return run;
  }

  // ── journal views (AC19 / AC20) ──

  /** The ids of the moves the journals' steps show unfinished ({@link isUnfinished}). */
  private async journaledUnfinished(): Promise<JournalView> {
    const unfinished = new Set((await this.journaledUnfinishedMoves()).keys());
    return { unfinished, closed: await closedMoveIds(this.deps.homes().home) };
  }

  /** The moves the journals' steps show unfinished, by id — with the slug pairs each took along. */
  private async journaledUnfinishedMoves(): Promise<Map<string, UnfinishedMove>> {
    const { home } = this.deps.homes();
    return new Map((await settleForgottenMoves(home, await unfinishedMoves(home))).map((m) => [m.id, m]));
  }

  /**
   * RU-09.1.1 v2 #50: a move Hammoc did not run — the tool's command line — took the runner
   * records along, while the runners in memory stay as the boot read them. The first time the
   * journals show such a move finished, rolled back or undone, the runners of its slug pairs are
   * read again from disk, as Hammoc's own move does; a pair with a runner still going is left (it
   * is read again at a restart). A move Hammoc runs is followed by its own cleanup and noted as
   * it finishes ({@link noteMoveFollowed}). Never throws.
   */
  followOutsideMoves(): Promise<void> {
    if (!this.following) {
      this.following = this.followMoves()
        .catch((err) => log.warn(`could not follow moves made outside Hammoc: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => {
          this.following = null;
        });
    }
    return this.following;
  }

  private async followMoves(): Promise<void> {
    if (relocationGate.isActive()) return; // Hammoc's own run, which follows itself
    const { home } = this.deps.homes();
    const moves = await (await this.deps.loadTool()).listMoves({ home });
    const followed = this.movesFollowed;
    this.movesFollowed = new Map(moves.map((m) => [m.id, moveState(m)]));
    if (!followed || moves.some((m) => followed.get(m.id) !== moveState(m))) this.engineRenamesRead = null;
    if (!followed) return; // what the boot read is where the runners are
    for (const m of moves) {
      if (m.status === 'in-progress' || followed.get(m.id) === moveState(m)) continue;
      for (const pair of (await journalSlugPairs(home, m.id)) ?? (m.slug ? [m.slug] : [])) {
        const slugs = projectSlugKey(pair.from) === projectSlugKey(pair.to) ? [pair.from] : [pair.from, pair.to];
        if (slugs.some((slug) => this.deps.liveRunnerInstances(slug) > 0)) {
          log.warn(`move ${m.id}, made outside Hammoc, took the runner records of ${pair.from} → ${pair.to} while a runner there is going: its list is read again at a restart`);
          continue;
        }
        for (const slug of slugs) this.deps.unloadRunners(slug);
        for (const slug of slugs) await this.deps.reloadRunners(slug);
      }
    }
  }

  /**
   * RU-09.1.1 v2 #54: a resident engine keeps the transcript path of the folder it started in.
   * A move Hammoc runs closes the project's idle engines first, so the lines they write as they
   * close land before the records move and go along. A move Hammoc did not run (the tool's
   * command line) cannot close them, and an engine that lived through it writes those lines —
   * whatever closes it later — to the old slug, raising there a folder the move had taken away:
   * the move's undo then stops on it (BOTH_PATHS_EXIST) and the lines are missing from the
   * conversation. Run after every resident engine closes: when the journals took this slug's
   * records elsewhere (a finished move from it, an undone move back from it — followed through
   * later moves) and the conversation's transcript is in exactly one of those places, the lines
   * at the old place join it and the old folder goes again if nothing else is in it. Anything
   * else — no transcript at the old place, no move, a move still going — is left as it is.
   */
  async followClosedEngine(projectSlug: string, sessionId: string): Promise<void> {
    const dir = this.deps.claudeProjectsDir();
    const stray = path.join(dir, projectSlug, `${sessionId}.jsonl`);
    if (!existsSync(stray)) return;
    const { home } = this.deps.homes();
    const ways: Array<[string, string]> = [];
    for (const m of await (await this.deps.loadTool()).listMoves({ home })) {
      if (m.status !== 'done' && m.status !== 'rolled-back') continue;
      for (const pair of (await journalSlugPairs(home, m.id)) ?? (m.slug ? [m.slug] : [])) {
        ways.push(m.status === 'done' ? [pair.from, pair.to] : [pair.to, pair.from]);
      }
    }
    const reached = new Map([[projectSlugKey(projectSlug), projectSlug]]);
    for (let grew = true; grew;) {
      grew = false;
      for (const [from, to] of ways) {
        if (reached.has(projectSlugKey(from)) && !reached.has(projectSlugKey(to))) {
          reached.set(projectSlugKey(to), to);
          grew = true;
        }
      }
    }
    reached.delete(projectSlugKey(projectSlug));
    const places = [...reached.values()].map((slug) => path.join(dir, slug, `${sessionId}.jsonl`)).filter((file) => existsSync(file));
    if (places.length !== 1) {
      if (places.length > 1) log.warn(`session ${sessionId}'s resident engine closed into ${projectSlug}, a folder a move took away, and the conversation is in ${places.length} places it went: left as it is`);
      return;
    }
    const [target] = places;
    const lines = await fs.readFile(stray);
    if (lines.length > 0) {
      // What a close writes is its exit housekeeping, not conversation: the joined transcript
      // keeps its last activity unless a timestamped record came along (RU-02 v2 verify9 #10).
      const before = await readTranscriptTimes(target);
      const { size } = await fs.stat(target);
      let separator = '';
      if (size > 0) {
        const last = Buffer.alloc(1);
        const handle = await fs.open(target, 'r');
        try {
          await handle.read(last, 0, 1, size - 1);
        } finally {
          await handle.close();
        }
        if (last[0] !== 0x0a) separator = '\n';
      }
      await fs.appendFile(target, separator ? Buffer.concat([Buffer.from(separator), lines]) : lines);
      if (before) await keepTimesAcrossHousekeeping(target, before);
    }
    await fs.unlink(stray);
    log.info(`session ${sessionId}'s resident engine closed into ${projectSlug}, a folder a move took away: its lines joined ${target}`);
    try {
      await fs.rmdir(path.dirname(stray));
    } catch (err) {
      log.warn(`${path.dirname(stray)}, raised again by a resident engine's close after a move took it, is not empty and stays — an undo of that move stops on it: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** A move Hammoc ran: its cleanup followed it, so the journal's state now is not news (#50). */
  private async noteMoveFollowed(journalId: string | undefined): Promise<void> {
    if (!journalId) return;
    await this.following;
    try {
      const m = (await (await this.deps.loadTool()).listMoves({ home: this.deps.homes().home })).find((x) => x.id === journalId);
      if (m && this.movesFollowed) this.movesFollowed.set(m.id, moveState(m));
    } catch {
      // Then a later read follows it again: its runners are read from disk once more.
    }
  }

  async list(query: { state?: 'unfinished'; projectSlug?: string }): Promise<RelocationRecord[]> {
    await this.followOutsideMoves();
    const tool = await this.deps.loadTool();
    const moves = await tool.listMoves({ home: this.deps.homes().home });
    if (query.state === 'unfinished') {
      const journaled = await this.journaledUnfinished();
      return Promise.all(moves
        .filter((m) => isUnfinished(m, journaled))
        .map(async (m) => {
          // The delete dialog tells by these whether deleting a project closes the move — the same
          // names {@link closeUnfinishedOf} judges by (verify90 new-E).
          const record = { ...toRecord(m), listedSlugs: await this.listedNamesOf(m) };
          return m.backupForgotten ? { ...record, settleProblem: forgottenMoveProblem(m.id) } : record;
        }));
    }
    if (query.projectSlug) {
      const slug = await this.deps.canonicalSlug(query.projectSlug);
      if (!slug) return [];
      let current: string;
      try {
        current = await this.deps.resolveProjectPath(slug);
      } catch {
        return [];
      }
      // Newest first: the last move that ENDED at this project's current folder — by the spelling it
      // was moved to, or by the real folder when that spelling ran through a link since removed and
      // the project is registered at its real path (RU-09.1.1 v2 verify75 new-A).
      const real = claudeEnginePath(current);
      const last = moves.find((m) => m.status === 'done' && (samePath(m.to, current) || (!!m.toEngine && samePath(m.toEngine, real))));
      return last ? [await this.listedRecord(last, await this.journaledUnfinished())] : [];
    }
    const journaled = await this.journaledUnfinished();
    return Promise.all(moves.map((m) => this.listedRecord(m, journaled)));
  }

  /** DELETE /api/relocations/:journalId/backup — finished moves only (AC19). */
  async forgetBackup(journalId: string): Promise<RelocationForgetResponse | { rejected: RelocationRejection; details?: RelocationRejectionDetails }> {
    const undoRunning = () => [...this.runs.values()].some((r) => r.status === 'running' && r.journalId === journalId);
    const busy = { rejected: 'blocked' as const, details: { blockers: [{ reason: 'relocation-running' as const }] } };
    if (undoRunning()) return busy;
    // The tool's undo runs inside this lock and reads the journal once, at its start: a forget
    // beside it deletes the backup the undo is restoring from (RU-09.1.1 v2 verify34 new-B). Inside
    // it, whichever comes second sees the first's outcome — an undo registered while this waited
    // (its run is listed before it takes the lock) refuses this, a later undo reads the forget.
    return this.deps.withLedgerLock(async () => {
      if (undoRunning()) return busy;
      // An undo cut off half-way leaves the move `done`: forgotten, it could never be undone and
      // would hold its paths and slugs for good (RU-09.1.1 v2 verify31 new-A). The tool refuses that
      // since 0.5.1, but only from its own steps — refuse every move held unfinished here as well.
      if ((await this.journaledUnfinished()).unfinished.has(journalId)) {
        return { rejected: 'not-undoable', details: { code: 'NOT_FINISHED', message: `Move ${journalId} is not finished; undo it before deleting its backup.` } };
      }
      const tool = await this.deps.loadTool();
      try {
        return await tool.forgetMove({ home: this.deps.homes().home, id: journalId });
      } catch (err) {
        const e = asToolError(err);
        if (e.code === 'JOURNAL_NOT_FOUND') return { rejected: 'not-found' };
        return { rejected: 'not-undoable', details: { code: e.code, message: e.message } };
      }
    });
  }

  /**
   * RU-09.1.1 v2 #80: the project whose names are `slugs` (the card's and the other end of each
   * unfinished move it is split by — #72) was deleted. Every unfinished move of that project — its
   * own pair names one of them — is closed: nothing is left for a person to finish, so its notice
   * goes, its slugs and paths are no longer held, and its backup no longer stays for an undo that
   * would bring back what the delete removed. Its folder stays where the move left it. A move of
   * another project that only took this one along inside is that project's to finish, and stays;
   * as does one an end of which — of its own pair or of a project it took along inside — is still
   * listed as a project (verify89 new-D), and one an undo is running for. Inside the ledger lock, as the tool's undo and a backup
   * forget are. A journal that cannot be marked is logged and stays unfinished. Never throws.
   */
  async closeUnfinishedOf(slugs: readonly string[]): Promise<void> {
    const keys = new Set(slugs.map(projectSlugKey));
    const { home } = this.deps.homes();
    try {
      await this.deps.withLedgerLock(async () => {
        const moves = await (await this.deps.loadTool()).listMoves({ home });
        const journaled = await this.journaledUnfinished();
        for (const m of moves) {
          if (!isUnfinished(m, journaled)) continue;
          if ([...this.runs.values()].some((r) => r.status === 'running' && r.journalId === m.id)) continue;
          const { fromSlug, toSlug } = journalSlugs(m);
          if (!keys.has(projectSlugKey(fromSlug)) && !keys.has(projectSlugKey(toSlug))) continue;
          // An end still listed as a project has someone to finish the move for — an end of any
          // project the move took along inside too, whose names it holds as well (verify89 new-D).
          if ((await this.listedNamesOf(m)).some((slug) => !keys.has(projectSlugKey(slug)))) continue;
          await markMoveClosed(home, m.id).then(
            () => log.info(`unfinished project relocation ${m.id} (${m.from} → ${m.to}) closed: its project was deleted`),
            (err) => log.warn(`could not close unfinished project relocation ${m.id} of a deleted project: ${err instanceof Error ? err.message : String(err)}`),
          );
        }
      });
    } catch (err) {
      log.warn(`could not close the unfinished project relocations of ${slugs.join(', ')}: ${err instanceof Error ? err.message : String(err)}`);
    }
    await this.refreshUnfinished();
  }

  /**
   * Every name `m` holds — old and new slug of its own project and of the projects it took along
   * inside (its journal's pairs; its own pair alone when the journal cannot be read) — that is
   * still a project: its record folder is there, spelled as the list spells it. A record folder
   * with no card (its path gone, as an undo the old place blocked leaves a project taken along
   * inside) counts: its records still sit under that name for the move's undo to rewrite. The one
   * reading of "still listed" the close and the delete dialog share (verify90 new-E).
   */
  private async listedNamesOf(m: MoveSummary): Promise<string[]> {
    const { fromSlug, toSlug } = journalSlugs(m);
    const pairs = [{ from: fromSlug, to: toSlug }, ...((await journalSlugPairs(this.deps.homes().home, m.id)) ?? [])];
    const listed = new Set<string>();
    for (const slug of new Set(pairs.flatMap((p) => [p.from, p.to]))) {
      const canonical = await this.deps.canonicalSlug(slug);
      if (canonical !== null) listed.add(canonical);
    }
    return [...listed];
  }

  // ── AC12 / AC20: unfinished moves ──

  /**
   * Boot: every unfinished journal joins the deferral set before the schedule starts.
   * A failure here is logged and swallowed — the scheduler must start regardless.
   */
  async detectUnfinishedOnBoot(): Promise<void> {
    try {
      const tool = await this.deps.loadTool();
      const moves = await tool.listMoves({ home: this.deps.homes().home });
      // The runners the boot reads stand where these moves left them (#50).
      this.movesFollowed ??= new Map(moves.map((m) => [m.id, moveState(m)]));
      await this.reconcileUnfinished();
    } catch (err) {
      log.warn(`could not check for unfinished project relocations: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Bring the unfinished set in line with the journals — on every schedule tick and before every
   * move's state check. Never throws: unread, the set stays as it was.
   */
  async refreshUnfinished(): Promise<void> {
    try {
      await this.reconcileUnfinished();
    } catch (err) {
      log.warn(`could not re-read the unfinished project relocations: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * RU-09.1.1 v2 #55: the unfinished set follows the journals both ways, as the banner and the
   * hold do — every move they show unfinished ({@link isUnfinished}) joins it, one the tool's
   * command line left while Hammoc runs too, with the slugs of the projects inside it the move
   * took along (#55 new-inside); one that finished (a CLI undo too) leaves it. A run of Hammoc's
   * own going on, or one that marked or cleared a journal while this read, has the last word: the
   * read is dropped and the next one reads again.
   */
  private async reconcileUnfinished(): Promise<void> {
    if (relocationGate.isActive()) return;
    const version = relocationGate.unfinishedVersion();
    const moves = await (await this.deps.loadTool()).listMoves({ home: this.deps.homes().home });
    const journaled = await this.journaledUnfinishedMoves();
    if (relocationGate.isActive() || relocationGate.unfinishedVersion() !== version) return;
    const journaledIds: JournalView = { unfinished: new Set(journaled.keys()), closed: await closedMoveIds(this.deps.homes().home) };
    const recorded = new Set(relocationGate.unfinishedJournals().map((j) => j.journalId));
    const unfinished = new Set<string>();
    for (const m of moves.filter((x) => isUnfinished(x, journaledIds))) {
      unfinished.add(m.id);
      const { fromSlug, toSlug } = journalSlugs(m);
      relocationGate.markUnfinished(m.id, fromSlug, toSlug, journaled.get(m.id)?.slugPairs);
      if (!recorded.has(m.id)) {
        log.warn(`unfinished project relocation ${m.id} (${m.interrupted ? 'interrupted' : m.status === 'done' ? 'undo cut off' : m.status}): ${m.from} → ${m.to} — undo it from the project list; schedules of ${fromSlug} / ${toSlug} are deferred meanwhile`);
      }
    }
    for (const journalId of recorded) if (!unfinished.has(journalId)) relocationGate.clearUnfinished(journalId);
  }

  // ── forgotten unfinished moves: settled where the project folder is (verify32 · verify36) ──

  /**
   * Settle the forgotten unfinished move `m` — its backup is gone, so it can never be undone
   * (RU-09.1.1 v2 #35, owner answer 29 ⓐ). Its project folder stays where the journal shows it;
   * its slug-named records and conversation-history folders are gathered there by the journal's
   * steps, and the rest of its records — what Claude Code, Codex and Hammoc keep inside them, the
   * runner records, schedules and observability log (verify36 new-A) — follow through the tool's
   * records-only move (`alreadyMoved`), journaled with a backup like any move. Run as a move is:
   * inside its window, quiesced, the records-only move under the schedule ledger's lock, and the
   * same cleanup after it. Nothing moves while a precondition is not met (a folder still at the
   * other side, recent outside writes, a history in the way, work running) — what a plan can tell
   * is judged before the window too, so a settle that cannot go through yet never enters it
   * (verify37 new-D); a failure after the gather keeps it held,
   * its records read at the project's own slug ({@link UnfinishedMove.gatheredSide}). Answers why
   * it is not settled, or null once it is.
   */
  async settleForgottenMove(m: UnfinishedMove): Promise<RelocationSettleProblem | null> {
    const previous = forgottenMoveProblem(m.id);
    const problem = await this.settleForgotten(m);
    if (problem && (problem.reason !== previous.reason || problem.code !== previous.code || problem.path !== previous.path)) {
      // The banner re-reads the unfinished moves on a relocation event: show it why.
      const failure: ProjectRelocationFailedEvent = {
        relocationId: randomUUID(),
        kind: 'apply',
        projectSlug: encodeClaudeProjectSlug(m.to),
        code: problem.code ?? problem.reason,
        message: problem.message ?? problem.reason,
        journalId: m.id,
        rollbackIncomplete: false,
      };
      this.runs.set(failure.relocationId, { relocationId: failure.relocationId, kind: 'apply', projectSlug: failure.projectSlug, journalId: m.id, status: 'failed', failure, finishedAt: ++this.finishCount, done: Promise.resolve() });
      this.deps.emit('project:relocation-failed', failure);
    }
    return problem;
  }

  private async settleForgotten(m: UnfinishedMove): Promise<RelocationSettleProblem | null> {
    if (!m.steps) return { reason: 'unknown' };
    const side = await projectSide(m);
    if (side === null) return { reason: 'unknown' };
    const other = side === 'from' ? 'to' : 'from';
    // The journal's own slug pair (an existing folder's spelling), turned to this direction.
    const ownKey = projectSlugKey(encodeClaudeProjectSlug(m.from));
    const own = m.slugPairs.find((p) => projectSlugKey(p.from) === ownKey) ?? { from: encodeClaudeProjectSlug(m.from), to: encodeClaudeProjectSlug(m.to) };
    const [fromSlug, toSlug] = side === 'to' ? [own.from, own.to] : [own.to, own.from];
    const watchSlugs = [...new Map([fromSlug, toSlug, ...m.slugPairs.flatMap((p) => [p.from, p.to])].map((s) => [projectSlugKey(s), s])).values()];
    const relocationId = randomUUID();
    const p: Prepared = {
      ctx: { relocationId, kind: 'apply', requestSlug: fromSlug, fromSlug, toSlug, fromPath: m[other], toPath: m[side], nested: [], releases: [], watchSlugs, recordsOnly: true },
      enteredWindow: false,
    };
    const busy = (): RelocationSettleProblem | null => {
      const blockers = this.stateBlockers(watchSlugs, [m.id]);
      return blockers.length > 0 ? { reason: 'busy', code: blockers[0].reason } : null;
    };
    await this.refreshUnfinished();
    const notNow = busy();
    if (notNow) return notNow;

    const homes = this.deps.homes();
    const tool = await this.deps.loadTool();
    const planRecordsOnly = async (): Promise<{ plan: MovePlan } | { problem: RelocationSettleProblem }> => {
      try {
        // Judged without what Hammoc wrote itself — the engines this window closed, a run just before (verify40 #37).
        const plan = await this.planJudged(tool, { from: m[other], to: m[side], alreadyMoved: true, home: homes.home, codexHome: homes.codexHome, hammocHome: homes.hammocHome }, this.ownWrites(p.ctx));
        return { plan };
      } catch (err) {
        const e = asToolError(err);
        const code = e.code ?? 'PLAN_READ_FAILED';
        return { problem: code === 'SOURCE_STILL_EXISTS' ? { reason: 'source-exists', path: m[other], code } : { reason: 'plan-failed', code, message: e.message ?? String(err), ...(e.path ? { path: e.path } : {}) } };
      }
    };
    /** A note's refusal, with the file or folder it names (RU-09.1.1 v2 verify40 #36). */
    const noteProblem = (plan: MovePlan, code: string | undefined, message: string | undefined): RelocationSettleProblem => {
      const at = plan.notes.find((n) => n.code === code)?.path;
      return { reason: 'plan-failed', code, message, ...(at ? { path: at } : {}) };
    };
    const refusal = (plan: MovePlan): RelocationSettleProblem | null => {
      const sorted = sortNotes(plan.notes);
      if (sorted.blockers.length > 0) return noteProblem(plan, sorted.blockers[0].code, sorted.blockers[0].message);
      // The tool's text tells a CLI user to pass --force — no such choice here; the settle waits and tries again.
      if (plan.blocked) return noteProblem(plan, RECENT_WRITE_CODE, 'A conversation of this project was written in the last 2 minutes, possibly by an agent outside Hammoc; its records are settled once it has been quiet for 2 minutes.');
      return null;
    };
    // The conversation histories the records-only move finds by what they name: left to it (verify37 new-E).
    const toolTakes = (plan: MovePlan) => (dir: string) =>
      plan.ops.some((op) => op.provider === 'claude' && ((op.kind === 'rename' && op.from !== undefined && isWithin(op.from, dir)) || (op.kind === 'remove' && op.target !== undefined && samePath(op.target, dir))));
    /** What refuses the settle whatever is gathered — read only, so judged outside the window too. */
    const precheck = async (): Promise<{ plan: MovePlan } | { problem: RelocationSettleProblem }> => {
      // Both sides' legacy markers would refuse the merge of the two histories (verify40 #36).
      await this.dropSessionMarkers();
      const planned = await planRecordsOnly();
      if ('problem' in planned) return planned;
      if (planned.plan.blocked) return { problem: refusal(planned.plan)! };
      // A conflict the gathering leaves alone — the runner records' folders — refuses whatever is gathered (verify38 new-D).
      const kept = sortNotes(planned.plan.notes).blockers.find((b) => !GATHERED_CONFLICT_CODES.has(b.code ?? ''));
      if (kept) return { problem: noteProblem(planned.plan, kept.code, kept.message) };
      const inTheWay = await gatherForgottenMoveRecords(m, side, { toolTakes: toolTakes(planned.plan), checkOnly: true });
      return inTheWay ? { problem: inTheWay } : planned;
    };
    // Before the window: a settle that cannot go through yet is tried again and again — it must not
    // block the project's work, recycle its engines and pause its watchers each time (verify37 new-D).
    const ahead = await precheck();
    if ('problem' in ahead) return ahead.problem;
    // State blockers + window entry — one synchronous stretch.
    const notNowEither = busy();
    if (notNowEither) return notNowEither;
    if (!relocationGate.enter({ relocationId, slugs: watchSlugs, paths: [m.from, m.to] })) return { reason: 'busy', code: 'relocation-running' };
    p.enteredWindow = true;

    let gathered = false;
    let finished = false;
    try {
      const refused = await this.quiesce(p, watchSlugs);
      if (refused) return { reason: 'busy', code: refused.details?.blockers?.[0]?.reason };
      // Again inside the window, before anything moves: what changed since.
      const first = await precheck();
      if ('problem' in first) return first.problem;

      const inTheWay = await gatherForgottenMoveRecords(m, side, { toolTakes: toolTakes(first.plan) });
      if (inTheWay) return inTheWay;
      await markForgottenMoveGathered(homes.home, m.id, side);
      gathered = true;

      const planned = await planRecordsOnly();
      if ('problem' in planned) return planned.problem;
      const plan = planned.plan;
      const refused2 = refusal(plan);
      if (refused2) return refused2;
      let outcome: { journalId: string; backupBytes: number; warnings: ProjectRelocatedEvent['warnings'] } = { journalId: m.id, backupBytes: 0, warnings: [] };
      // Nothing left to change: no move is made — an empty one would be the project's "last move".
      if (plan.ops.length > 0) {
        const startedAt = this.deps.now();
        try {
          const result = await this.deps.withLedgerLock(() => applyKeepingRecordTimes(tool, plan)).finally(() => this.noteRunWrites(p.ctx, startedAt));
          p.ctx.toSlug = result.slug.to;
          outcome = {
            journalId: result.journalId,
            backupBytes: result.backupBytes,
            warnings: result.warnings.map((w) => ({ code: w.code, message: w.message, ...(w.path ? { path: w.path } : {}) })),
          };
        } catch (err) {
          const e = asToolError(err);
          const problem = { code: e.code ?? 'APPLY_FAILED', message: e.message ?? String(err) };
          // Its own unfinished move then: held, with its own banner and undo — the way on, which
          // settles this one again (RU-09.1.1 v2 #73: not "rolled back, restart").
          if (e.rollbackIncomplete && e.journalId) {
            relocationGate.markUnfinished(e.journalId, fromSlug, toSlug, plan.mapping?.slugPairs);
            return { reason: 'apply-incomplete', ...problem, journalId: e.journalId };
          }
          return { reason: 'apply-failed', ...problem };
        }
      }
      await markForgottenMoveSettled(homes.home, m.id);
      relocationGate.clearUnfinished(m.id);
      forgetSettledSlugRecords();
      // The projects inside it, where the records-only move left them: seen from there, back along
      // its pairs — a path it wrote as the real one back to the real one, one whose spelling the
      // plan kept back to that spelling (#48).
      const back = backwards({ ...toolEnds(plan), from: p.ctx.fromPath, to: p.ctx.toPath }, plan.mapping?.pathPairs);
      const inside = (await this.deps.nestedProjects(p.ctx.toPath))
        .filter((n) => pathInsideRoot(n.projectPath, p.ctx.toPath) !== null)
        .map((n) => {
          const fromPath = landingPath(n.projectPath, back)!;
          return { fromSlug: n.projectSlug, toSlug: encodeClaudeProjectSlug(fromPath), fromPath: n.projectPath, toPath: fromPath };
        });
      p.ctx.nested = asToolTook(inside, (plan.mapping?.slugPairs ?? []).map(({ from, to }) => ({ from: to, to: from })))
        .map((n) => ({ fromSlug: n.toSlug, toSlug: n.fromSlug, fromPath: n.toPath, toPath: n.fromPath }));
      finished = true;
      this.runs.set(relocationId, { relocationId, kind: 'apply', projectSlug: fromSlug, journalId: outcome.journalId, status: 'running', done: Promise.resolve() });
      await this.finishSuccess(p.ctx, outcome);
      return null;
    } catch (err) {
      log.error(`settling the forgotten move ${m.id} failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      return { reason: 'plan-failed', code: 'INTERNAL', message: err instanceof Error ? err.message : String(err) };
    } finally {
      if (!finished) {
        if (gathered) {
          // Gathered, not settled: memory follows the records to where they now are.
          forgetSettledSlugRecords();
          await this.resyncAfterFailure(p.ctx, { rollbackIncomplete: false }).catch((err) => {
            log.warn(`resync after a failed settle of ${m.id}: ${err instanceof Error ? err.message : String(err)}`);
          });
        }
        await this.unwind(p);
      }
    }
  }

  // ── the engine's naming: records under a name Hammoc wrote before it followed it (RU-09.1.1 v2 #38 · #41) ──

  /** The sweep running now — one at a time; a request meanwhile joins it. */
  private adopting: Promise<void> | null = null;
  /** After a sweep left a project as it was, the project list asks again no sooner than this. */
  private adoptAgainAt = 0;

  /**
   * Every project whose Claude project folder still has a name Hammoc wrote before it named
   * folders like the engine — a long path's written in full (#38), the name of the spelling a link
   * gives the path (#41) — takes the engine's name, with every record Hammoc keeps under it
   * ({@link adoptEngineSlug}). Run at boot before the schedules
   * start, and from the project list while one is left — a turn, a runner or an outside write in
   * the way — at most once a minute then.
   */
  adoptEngineSlugs(options: { fromScan?: boolean } = {}): Promise<void> {
    if (this.adopting) return this.adopting;
    if (options.fromScan && this.deps.now() < this.adoptAgainAt) return Promise.resolve();
    let left = false;
    const sweep = async (): Promise<void> => {
      for (const name of await fs.readdir(this.deps.claudeProjectsDir()).catch(() => [] as string[])) {
        let projectPath: string;
        try {
          projectPath = await this.deps.resolveProjectPath(name);
        } catch {
          continue;
        }
        if (!legacyClaudeProjectSlugs(projectPath).some((n) => projectSlugKey(n) === projectSlugKey(name))) continue;
        if (!(await isDirectory(projectPath))) continue;
        const problem = await this.adoptEngineSlug(projectPath, name);
        if (problem) {
          left = true;
          log.info(`records of ${projectPath} stay under their old name ${name} for now (${problem.reason}${problem.code ? ` ${problem.code}` : ''})`);
        }
      }
    };
    this.adopting = sweep()
      .catch((err) => {
        left = true;
        log.warn(`renaming records to the engine's names failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      })
      .finally(() => {
        this.adoptAgainAt = left ? this.deps.now() + ADOPT_RETRY_MS : 0;
        this.adopting = null;
      });
    return this.adopting;
  }

  /**
   * The tool's records-only move of `projectPath` onto itself (agent-repo-move 0.5.4 —
   * `alreadyMoved` with the same path, the path as registered: the real one alone does not tell
   * which link the records were named after): its Claude project folder under the old name
   * `legacySlug` merges into the engine's folder, and the records Hammoc keeps under that name
   * (runner records, schedules, observability log, methodology archive, guarded baseline,
   * turned-off local items) take the engine's name, journaled with a backup so an undo takes them
   * back. Run as a move is — inside its window, quiesced, under the schedule ledger's lock, the
   * same cleanup after it — and judged before the window too, so one that cannot go through yet
   * never enters it. What Hammoc kept under the engine's name meanwhile is the same project's: its
   * runner records join the old folder before the tool runs, its observability log is joined after
   * (verify45 new-A). Answers why it did not, or null once nothing is left under the old name.
   */
  async adoptEngineSlug(projectPath: string, legacySlug: string): Promise<RelocationSettleProblem | null> {
    const engineSlug = encodeClaudeProjectSlug(projectPath);
    const watchSlugs = [legacySlug, engineSlug];
    const relocationId = randomUUID();
    const p: Prepared = {
      ctx: { relocationId, kind: 'apply', requestSlug: legacySlug, fromSlug: legacySlug, toSlug: engineSlug, fromPath: projectPath, toPath: projectPath, nested: [], releases: [], watchSlugs, recordsOnly: true },
      enteredWindow: false,
    };
    const busy = (): RelocationSettleProblem | null => {
      const blockers = this.stateBlockers(watchSlugs);
      return blockers.length > 0 ? { reason: 'busy', code: blockers[0].reason } : null;
    };
    await this.refreshUnfinished();
    const notNow = busy();
    if (notNow) return notNow;

    const homes = this.deps.homes();
    const tool = await this.deps.loadTool();
    // Runs started meanwhile keep their records under the engine's name: the same project's, which
    // the tool refuses as a destination that exists — they join the old folder first, and its
    // rename carries them all (verify45 new-A).
    const engineRunners = path.join(homes.hammocHome, 'script-runner', engineSlug);
    const runnersToJoin = (n: PlanNote) => n.code === 'HAMMOC_RUNNER_DIR_CONFLICT' && n.path !== undefined && samePath(n.path, engineRunners);
    const planned = async (joining: boolean): Promise<{ plan: MovePlan; joinRunners: boolean } | { problem: RelocationSettleProblem }> => {
      // Both folders' legacy markers would refuse the merge of the two histories (verify40 #36).
      await this.dropSessionMarkers();
      let plan: MovePlan;
      try {
        plan = await this.planJudged(tool, { from: projectPath, to: projectPath, alreadyMoved: true, home: homes.home, codexHome: homes.codexHome, hammocHome: homes.hammocHome }, this.ownWrites(p.ctx));
      } catch (err) {
        const e = asToolError(err);
        return { problem: { reason: 'plan-failed', code: e.code ?? 'PLAN_READ_FAILED', message: e.message ?? String(err), ...(e.path ? { path: e.path } : {}) } };
      }
      const joinRunners = joining && plan.notes.some(runnersToJoin) && this.deps.runnerRecordsJoinProblem(engineSlug, legacySlug) === null;
      const blocker = sortNotes(joinRunners ? plan.notes.filter((n) => !runnersToJoin(n)) : plan.notes).blockers[0];
      if (blocker) {
        const at = plan.notes.find((n) => n.code === blocker.code)?.path;
        return { problem: { reason: 'plan-failed', code: blocker.code, message: blocker.message, ...(at ? { path: at } : {}) } };
      }
      // The folder stays under its 1.9.0 name beside another project's records: left, not done —
      // the list that keeps meeting that name asks again no sooner than the retry (verify22 new-A).
      const kept = plan.notes.find((n) => n.code === 'CLAUDE_MERGE_CONFLICT');
      if (kept) return { problem: { reason: 'plan-failed', code: kept.code, message: kept.message, ...(kept.path ? { path: kept.path } : {}) } };
      // A conversation written in the last minutes, possibly by an agent outside Hammoc: later.
      if (plan.blocked) return { problem: { reason: 'busy', code: RECENT_WRITE_CODE } };
      return { plan, joinRunners };
    };
    // Before the window (inside it the path is not settled — #16): what another path left at the
    // engine's name goes aside, and the path's own slug-named records come to it (#33 · #38).
    await this.deps.settleRecords([projectPath]);
    const ahead = await planned(true);
    if ('problem' in ahead) return ahead.problem;
    if (ahead.plan.ops.length === 0 && !ahead.joinRunners) return null;
    // State blockers + window entry — one synchronous stretch.
    const notNowEither = busy();
    if (notNowEither) return notNowEither;
    if (!relocationGate.enter({ relocationId, slugs: watchSlugs, paths: [projectPath] })) return { reason: 'busy', code: 'relocation-running' };
    p.enteredWindow = true;

    let finished = false;
    /** Takes the runner join back while the old folder stands as it was (not applied, or rolled back). */
    let unjoin: (() => void) | null = null;
    const takeJoinBack = () => {
      try {
        unjoin?.();
      } catch (err) {
        // Left joined, the records are the old folder's — the next sweep's rename carries them.
        log.warn(`taking back the runner records joined under ${legacySlug} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      unjoin = null;
    };
    try {
      const refused = await this.quiesce(p, watchSlugs);
      if (refused) return { reason: 'busy', code: refused.details?.blockers?.[0]?.reason };
      let inside = await planned(true);
      if ('problem' in inside) return inside.problem;
      if (inside.joinRunners) {
        unjoin = this.deps.joinRunnerRecords(engineSlug, legacySlug);
        inside = await planned(false);
        if ('problem' in inside) {
          takeJoinBack();
          return inside.problem;
        }
      }
      const plan = inside.plan;
      if (plan.ops.length === 0) return null;
      p.ctx.toSlug = plan.slug.to;
      this.runs.set(relocationId, { relocationId, kind: 'apply', projectSlug: legacySlug, status: 'running', done: Promise.resolve() });
      const startedAt = this.deps.now();
      let result: Awaited<ReturnType<AgentRepoMove['applyMove']>>;
      try {
        result = await this.deps.withLedgerLock(() => applyKeepingRecordTimes(tool, plan)).finally(() => this.noteRunWrites(p.ctx, startedAt));
      } catch (err) {
        const e = asToolError(err);
        // Rolled back, the old folder holds the joined records again; held, they stay where the tool left them.
        if (e.rollbackIncomplete === true) unjoin = null;
        else takeJoinBack();
        finished = true;
        await this.finishFailure(p.ctx, { code: e.code ?? 'APPLY_FAILED', message: e.message ?? String(err), journalId: e.journalId, rollbackIncomplete: e.rollbackIncomplete === true });
        return { reason: 'apply-failed', code: e.code ?? 'APPLY_FAILED', message: e.message ?? String(err) };
      }
      unjoin = null;
      p.ctx.toSlug = result.slug.to;
      // The tool renamed record folders under this process: nothing settled before still holds.
      forgetSettledSlugRecords();
      // A log written under the engine's name meanwhile kept the tool from renaming the old one
      // (it leaves it, an info note): the same project's, joined (verify45 new-A).
      await this.deps.joinObservabilityLog(legacySlug, result.slug.to).catch((err) => {
        log.warn(`joining the observability log of ${legacySlug} into ${result.slug.to} failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      // Still spelled by an 8.3 name it would go on being run there and written under that name (verify22 new-B).
      await this.deps.registerLongSpelling(result.slug.to).catch((err) => {
        log.warn(`recording the long spelling of ${projectPath} failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      // Merged into a history that names the real path, the project now reads as that path: the
      // records it brought are its, under that spelling of the same folder (#41).
      const readAs = await this.deps.resolveProjectPath(result.slug.to).catch(() => projectPath);
      if (!samePath(readAs, projectPath)) {
        await this.deps.relocateRecordOwners({ fromPath: projectPath, toPath: readAs, toSlug: result.slug.to }).catch((err) => {
          log.warn(`record owners after the rename (${projectPath} → ${readAs}): ${err instanceof Error ? err.message : String(err)}`);
        });
        // So does what the engine's config keeps for the spelling it was registered by — above, an
        // index that reads this path already left nothing to go by (verify73 #61). Unlike there,
        // nothing asks again after a failure: it ends in the warning, the entry left at its old key.
        await this.deps.moveEngineEntry(projectPath, readAs).catch((err) => {
          log.warn(`moving the engine's project entry (${projectPath} → ${readAs}) failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      finished = true;
      await this.finishSuccess(p.ctx, {
        journalId: result.journalId,
        backupBytes: result.backupBytes,
        warnings: result.warnings.map((w) => ({ code: w.code, message: w.message, ...(w.path ? { path: w.path } : {}) })),
      });
      return null;
    } catch (err) {
      takeJoinBack();
      log.error(`renaming the records of ${projectPath} to the engine's name failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      return { reason: 'plan-failed', code: 'INTERNAL', message: err instanceof Error ? err.message : String(err) };
    } finally {
      if (!finished) await this.unwind(p);
    }
  }
}

// ── production wiring ──

let instance: ProjectRelocationService | null = null;

/**
 * The product service, built on first use. The services it wires are imported
 * statically but dereferenced only here, at call time (the registrar cyclic-import
 * discipline — several of them sit in an import cycle with this module).
 */
export async function getProjectRelocationService(): Promise<ProjectRelocationService> {
  if (instance) return instance;

  const resolveRoot = async (slug: string): Promise<string | null> => {
    try {
      return await projectService.resolveOriginalPath(slug);
    } catch {
      return null;
    }
  };

  const deps: RelocationDeps = {
    loadTool: loadAgentRepoMove,
    homes: productionHomes,
    claudeProjectsDir: () => projectService.getClaudeProjectsDir(),
    selfProtectedRoots: hammocSelfProtectedRoots,
    selfOwnedRoots: hammocOwnedRoots,
    canonicalSlug: (slug) => projectService.canonicalProjectSlug(slug),
    resolveProjectPath: (slug) => projectService.resolveOriginalPath(slug),
    registerLongSpelling: (slug) => projectService.registerLongSpelling(slug, moveEngineProjectEntry),
    moveEngineEntry: moveEngineProjectEntry,
    nestedProjects: async (root) =>
      (await projectService.scanProjects())
        .filter((p) => pathInsideRoot(p.originalPath, root) !== null)
        .map((p) => ({ projectSlug: p.projectSlug, projectPath: p.originalPath })),
    activity: (slug) => ws.getProjectRelocationActivity(slug),
    terminals: (slug) => ptyService.getSessionsByProject(slug).length,
    liveRunnerInstances: (slug) =>
      sharedScriptRunnerRegistry.list(slug).filter((d) => d.state === 'running' || d.state === 'awaiting-children').length,
    backupBusy: () => backupRunService.isRunningOrPreparing(),
    residentSessions: (slugs) => ws.listProjectResidentSessions(slugs),
    adoptedOrphanSessions: () => listAdoptedOrphanSessions(),
    sessionBelongsTo: (slug, sessionId) => {
      const mapped = ws.getSessionProjectSlug(sessionId);
      if (mapped !== undefined) return projectSlugKey(mapped) === projectSlugKey(slug);
      return sessionService.sessionFileExists(slug, sessionId);
    },
    liveBackgroundTasks: async (slug, sessionId) =>
      (await backgroundTaskService.listTasks(slug, sessionId)).tasks.filter((t) => t.liveness !== 'gone').length,
    survivalEnabled: () => survivalEnabled(),
    hammocWroteTranscript: (sessionId, mtimeMs, claudeSlug) => ws.isHammocTranscriptWrite(sessionId, mtimeMs, claudeSlug),
    transcriptActivity: (file, beforeMs) => ws.transcriptActivityMs(file, beforeMs),
    closingWrites: (sinceMs) => ws.closingTranscriptWrites(sinceMs),
    freeBytes: async (dir) => {
      try {
        const st = await fs.statfs(dir);
        return Number(st.bavail) * Number(st.bsize);
      } catch {
        return null;
      }
    },
    settleRequests: (slugs) => relocationGate.settleRequests(slugs),
    holdMethodologyLock: (slug) => projectService.holdMethodologyMutationLock(slug),
    recycleEngines: (slugs) => ws.recycleProjectResidentEngines(slugs),
    pauseWatchers: (slugs) => fileWatcherService.pauseProjects(slugs, { userHarness: true }),
    resumeWatchers: (slugs, userHarness) => fileWatcherService.resumeProjects(slugs, { userHarness, resolveRoot }),
    forgetPausedWatchers: (slugs) => fileWatcherService.forgetPausedProjects(slugs),
    settleCaches: async (slugs) => {
      await codexRolloutCache.settlePersists();
      // Story 66.2: and the Claude copies' (the gate already holds new ones off these slugs).
      await claudeTranscriptCache.settlePersists();
      // A sessions-index backfill started before the window may still be writing.
      await SessionService.settleIndexWrites(slugs);
      // Debounced runner trace snapshots would otherwise land in the old folder later.
      scriptRunnerHub.flushTraces();
    },
    withLedgerLock: (fn) => promptScheduleService.runWithLedgerLock(fn),
    unloadRunners: (slug) => {
      scriptRunnerHub.unloadProject(slug);
      forgetRunnerProjectRoot(slug);
      scriptRunnerHub.notifyInstancesChange(slug);
    },
    reloadRunners: (slug) => reloadRunnerProject(slug, sharedScriptRunnerRegistry, (s) => scriptRunnerHub.onProjectRestored(s)),
    relocateSessionMap: (fromSlug, toSlug, placeOf) => ws.relocateSessionProjectMap(fromSlug, toSlug, placeOf),
    relocateSelections: (fromSlug, toSlug) => relocateSessionSelections(fromSlug, toSlug),
    relocatePendingCodex: (move, placeOf) => SessionService.relocatePendingCodexEntries(projectService.getClaudeProjectsDir(), move, placeOf),
    invalidateCodexCache: async (slug) => {
      const projectDir = sessionService.getProjectDir(slug);
      for (const sessionId of await sessionService.listCodexSessionIds(slug)) {
        await codexRolloutCache.invalidate(sessionId, projectDir);
      }
    },
    invalidateClaudeCache: (dir) => claudeTranscriptCache.invalidateDirectory(dir),
    dropSessionBuffers: () => {
      sessionBufferManager.dropIdle();
    },
    relocateRunnerObserver: (fromSlug, toSlug) => runnerLimitResumeObserver.relocateProject(fromSlug, toSlug),
    relocateRunnerWatches: (move) => {
      relocateRunnerWatches(move);
    },
    relocateNews: (fromSlug, toSlug) => representativeNewsService.relocateProject(fromSlug, toSlug),
    relocateRecordOwners: async ({ fromPath, toPath, toSlug }) => {
      // The new path never held a project that kept records: what an earlier project there
      // left is not carried on (verify20 rule 5). At the new slug only the moved records are
      // left — the rest went aside before the move (`setAsideArrivals`), and the tool may have
      // rewritten a moved folder's owner to this path already — so only the folders elsewhere
      // are marked (verify21 new-A). A case-only rename is the same path.
      if (!samePath(fromPath, toPath)) await guardedBaselineService.supersedeRecords(toPath, { atSlug: false });
      const results = await Promise.allSettled([
        guardedBaselineService.relocateOwner(fromPath, toPath),
        ...[resolveMethodologyArchiveRoot(toSlug), localBackupDir(toSlug)].map((dir) => relocateSlugRecordOwner(dir, fromPath, toPath)),
      ]);
      // The tool renamed record folders under this process: nothing settled before still holds.
      forgetSettledSlugRecords();
      const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (failed) throw failed.reason;
    },
    settleRecords: async (projectPaths) => {
      for (const projectPath of projectPaths) {
        await guardedBaselineService.settleRecords(projectPath);
        await guardedBaselineService.ensure(projectPath);
      }
    },
    setAsideBeforeRetry: async (journalId, originPaths) => {
      const move = (await unfinishedMoves(productionHomes().home)).find((m) => m.id === journalId);
      if (!move) return [];
      const inTheWay = (await guardedBaselineService.setAsideBeforeRetry(move, originPaths)).map(({ kind, fromSlug, toSlug }) =>
        slugRecordConflict(SLUG_RECORD_CONFLICTS[kind].code, SLUG_RECORD_CONFLICTS[kind].root, fromSlug, toSlug));
      // Runner records carry no owner and are not set aside: one standing at the origin of a
      // rename not taken back stops that step — refused here, as for any undo. Two names that
      // reach one folder (case ignored on disk) are the project's own (verify58 #47).
      const runners = getScriptRunnerRoot();
      for (const step of move.steps ?? []) {
        if (step.type === 'rename' && !step.undone && step.state === 'done' && samePath(path.dirname(step.from), runners) && existsSync(step.from) && !(await sameEntry(step.from, step.to))) {
          inTheWay.push(slugRecordConflict('HAMMOC_RUNNER_DIR_CONFLICT', ['script-runner'], path.basename(step.to), path.basename(step.from)));
        }
      }
      return inTheWay;
    },
    setAsideArrivals: async (moves) => {
      const inTheWay: RelocationBlocker[] = [];
      for (const { fromPath, toPath } of moves) {
        if (samePath(fromPath, toPath)) continue;
        const [fromSlug, toSlug] = [fromPath, toPath].map((p) => encodeClaudeProjectSlug(path.resolve(p)));
        for (const kind of await guardedBaselineService.setAsideArrivalRecords(fromPath, toPath)) {
          inTheWay.push(slugRecordConflict(SLUG_RECORD_CONFLICTS[kind].code, SLUG_RECORD_CONFLICTS[kind].root, fromSlug, toSlug));
        }
        // Runner records carry no owner and are not set aside: one left at the destination (a
        // run that outlived its project's delete) stays in the way — the move's plan refuses it.
        // Two names that reach one folder (case ignored on disk, not by the comparison) are the
        // project's own, not one left there (verify57 #47).
        const runners = getScriptRunnerRoot();
        const [fromRunners, toRunners] = [fromSlug, toSlug].map((s) => path.join(runners, s));
        if (projectSlugKey(fromSlug) !== projectSlugKey(toSlug) && existsSync(fromRunners) && existsSync(toRunners) && !(await sameEntry(fromRunners, toRunners))) {
          inTheWay.push(slugRecordConflict('HAMMOC_RUNNER_DIR_CONFLICT', ['script-runner'], fromSlug, toSlug));
        }
      }
      return inTheWay;
    },
    runnerRecordsJoinProblem: (fromSlug, intoSlug) => runnerRecordsJoinProblem(fromSlug, intoSlug),
    joinRunnerRecords: (fromSlug, intoSlug) => joinRunnerRecords(fromSlug, intoSlug),
    joinObservabilityLog: (fromSlug, intoSlug) => observabilityService.joinProject(fromSlug, intoSlug),
    rehardenLedger: () => promptScheduleService.rehardenLedger(),
    emit: (event: string, data: unknown) => {
      // RU-09.1.2 verify11 new-A: a move's end changes the dashboard's project set (a failed one
      // may have left part of it moved) — drop its cached status before the screens re-read on this.
      if (event === 'project:relocated' || event === 'project:relocation-failed') dashboardService.invalidate();
      try {
        (ws.getIO() as unknown as { emit(event: string, data: unknown): void }).emit(event, data);
      } catch {
        // Socket.io not initialised (boot, tests) — the REST status still answers.
      }
    },
    now: () => Date.now(),
  };
  instance = new ProjectRelocationService(deps);
  instance.restoreOwnWrites();
  // An engine that lived through a move made outside Hammoc writes its last lines to the old place (#54).
  ws.followResidentEngineCloses((projectSlug, sessionId) => instance!.followClosedEngine(projectSlug, sessionId));
  relocationGate.setUnfinishedRefresher(() => instance!.refreshUnfinished());
  relocationGate.setUnfinishedCloser((slugs) => instance!.closeUnfinishedOf(slugs));
  // A scan that meets a project's records under a name from before Hammoc named folders like the engine asks for them to be renamed (#38 · #41).
  relocationGate.setEngineSlugAdopter(() => void instance!.adoptEngineSlugs({ fromScan: true }));
  // …and finds a project by the name its records had before (#90).
  relocationGate.setEngineRenameReader(() => instance!.engineRenames());
  return instance;
}

/** Server shutdown: keep Hammoc's recent writes for the next boot (#42). Nothing to keep before the service was built. */
export function saveOwnWritesForRestart(): void {
  instance?.saveOwnWrites();
}

// A forgotten unfinished move is settled by the product service, whoever reads it first (verify36).
registerForgottenMoveSettler(async (m) => (await getProjectRelocationService()).settleForgottenMove(m));
