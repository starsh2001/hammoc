/**
 * Story 50.1: the prompt-schedule ledger and its resident scheduler (Epic 50).
 *
 * ## What this service is, and is not
 *
 * It owns exactly two things: one JSON ledger of reservations persisted at
 * `~/.hammoc/prompt-schedule.json`, and one 60-second unref'd timer that judges each
 * active entry's `nextFireAt`. Firing logic lives ELSEWHERE — a due entry only calls
 * an existing entry point: `pushChainItems` (existing session), `spawnSessionTurn`
 * (new session), or the runner hub's `resume()` (runner instance — Story 55.4;
 * the queue-resume exit retired with the queue system in 55.5). Nothing is
 * duplicated here; the chain cap and spawn mechanics stay where they are and
 * their refusals are recorded as this ledger's failures (AC8).
 *
 * Ledger and timer are ONE service on purpose (SM Decision 1): unlike 49.3, whose
 * ledger piggybacked on the pre-existing `backup.json`, this file is new and every
 * consumer (50.2 MCP tools, 50.3 limit trigger, 50.4 UI) calls the same API — a split
 * would add a file without adding a boundary. Only the recurrence judgment is split
 * out (`utils/promptScheduleRecurrence.ts`), because it is pure and test-dense.
 *
 * ## Ordering is inherited, not built (AC5)
 *
 * A firing into a busy session is ONE synchronous `pushChainItems` call — the item
 * lands BEHIND the running turn and drains at turn end, exactly like any other chain
 * push. The scheduler performs no draining, no turn-starting, no waiting of its own,
 * which is precisely why it cannot break the chain's ordering guarantee.
 */

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn as spawnProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type {
  CodexApprovalPolicy,
  CodexSandboxPolicy,
  EngineProvider,
  PermissionMode,
  PromptScheduleEntry,
  PromptScheduleOrigin,
  PromptScheduleRecurrence,
  PromptScheduleSummary,
  PromptScheduleTarget,
  RunnerAutoResumeCause,
  RunnerHeldMember,
  RunnerInterjectionSource,
} from '@hammoc/shared';
import { ERROR_CODES, resolveSessionPermissionMemory } from '@hammoc/shared';
import {
  pushChainItems,
  checkChainPush,
  generateChainItemId,
  recordQueuedInterjections,
  withdrawInterjections,
  spawnSessionTurn,
  isSessionStreaming,
  getSessionPermissionMode,
  type PushChainItemsResult,
} from '../handlers/websocket.js';
// Story 55.4: runner-resume exit — hub resume + registry state peek (public
// surfaces only; `services/scriptRunner/` itself is untouched by this story).
import { scriptRunnerHub } from './scriptRunnerHubService.js';
import {
  notificationService,
  type LimitAutoResumeNotificationInput,
  type ScheduleFailureCause,
  type ScheduleFailureNotificationInput,
  type ScheduledTurnNotice,
} from './notificationService.js';
import { sharedScriptRunnerRegistry } from './scriptRunner/scriptRunnerRegistry.js';
import { getInstanceDir } from './scriptRunner/paths.js';
import { sessionService } from './sessionService.js';
import { projectService } from './projectService.js';
import { preferencesService } from './preferencesService.js';
import { clampCodexPolicy, clampPermissionMode, codexCapForMode, codexPermissionCap, type ClampRefusalCode, type CodexPolicyCap } from '../utils/mcpToolPolicy.js';
import { runnerInstanceEpisode } from '../utils/runnerEpisode.js';
// Story 53.1 / 59.4: whether a run holds a session target.
import { sharedSessionOwnershipLedger } from './scriptRunner/sessionOwnership.js';
// Story BS-35: the relocation window and the unfinished-move set (dependency-free state).
import { relocationGate } from './projectRelocationGate.js';
import { isRepresentativeResidenceSlug } from '../utils/representativeResidence.js';
import { encodeClaudeProjectSlug } from '../utils/claudeProjectSlug.js';
// Story 53.2: denial labels ride the shared display-name resolution ladder.
import { sessionOwnerLabel } from './runnerOwnerSurface.js';
import { computeNextFireAt, invalidRecurrenceReason } from '../utils/promptScheduleRecurrence.js';
import { realPathOf, samePath } from '../utils/pathContainment.js';
import { projectSlugKey } from '../utils/claudeProjectSlug.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('promptScheduleService');

/** Story 59.4: how much of a scheduled prompt an interjection record keeps —
 * enough for the 40-character display clip to show its ellipsis, no more. */
const PROMPT_HEAD_MAX = 80;

function schedulePromptHead(prompt: string): string {
  return prompt.replace(/\s+/g, ' ').trim().slice(0, PROMPT_HEAD_MAX);
}

const PERMISSION_MODES: readonly string[] = ['default', 'acceptEdits', 'auto', 'bypassPermissions', 'plan', 'dontAsk'];

function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && PERMISSION_MODES.includes(value);
}

/** One folder however it is spelled — case on Windows, separators, links (RU-13.3 v2 #31). */
async function sameFolder(a: string, b: string): Promise<boolean> {
  if (samePath(a, b)) return true;
  const [realA, realB] = await Promise.all([realPathOf(a), realPathOf(b)]);
  return samePath(realA, realB);
}

/** Is a relocation moving this target's project now — its window, or a move left unfinished
 * (Story BS-35 AC12)? What a firing sees of the project then is no verdict on it. */
function relocationTouches(target: PromptScheduleTarget): boolean {
  const folder = 'workingDirectory' in target ? target.workingDirectory : undefined;
  return relocationGate.blocksProject(target.projectSlug, folder) || relocationGate.isUnfinishedSlug(target.projectSlug);
}

/** Did a relocation rewrite this target (slug · folder) — the only fields a move rewrites? */
function retargeted(now: PromptScheduleTarget, booked: PromptScheduleTarget): boolean {
  const folder = (t: PromptScheduleTarget) => ('workingDirectory' in t ? t.workingDirectory : undefined);
  return now.projectSlug !== booked.projectSlug || folder(now) !== folder(booked);
}

/** The fire failure for a refused chain push — the English reason and the notice's cause. */
function chainRefusal(result: Exclude<PushChainItemsResult, { ok: true }>): { reason: string; cause: ScheduleFailureCause } {
  if (result.kind === 'relocating') return { reason: 'project is being relocated', cause: { code: 'relocating' } };
  return result.kind === 'cap'
    ? {
        reason: `chain is at its item cap (${result.currentCount} items) — firing refused by the existing limit`,
        cause: { code: 'chain-cap', count: result.currentCount },
      }
    : { reason: 'prompt exceeds the chain content limit', cause: { code: 'chain-content-limit' } };
}

/**
 * Hammoc home override — the same single name `backupSettingsService` and
 * `utils/snippetPaths.ts` honour, so test isolation (never touch the real home)
 * keeps one source of truth.
 */
const HOME_OVERRIDE_ENV = 'HAMMOC_HOME_OVERRIDE';

/** Tick cadence — the same 60s judgment-only sweep as 49.3's backup scheduler. */
export const CHECK_INTERVAL_MS = 60_000;

/**
 * Active-reservation cap (AC9) — the epic's ONE new limit. 20 is a scale a human can
 * still manage at a glance on the 50.4 list screen, and it seals the ledger's own
 * cumulative consumption (the epic's "recurring reservations accumulate cost" risk)
 * independently of the chain cap (10) and the per-turn spawn budget, which bound
 * different surfaces.
 */
export const MAX_ACTIVE_ENTRIES = 20;

/**
 * Retention for SETTLED entries (completed/cancelled/failed/expired). The
 * ledger is re-read every 60 seconds and fully rewritten on each transition,
 * so an unpruned history (limit auto-resume books a new once-entry per limit
 * death) grows without bound. Settled runner-resume entries keep a longer
 * window: they are the SR-B #6 episode guard's evidence that a decision for a
 * pause episode was already made, and pruning one too early would let a
 * restart re-book a reservation the user cancelled.
 */
export const SETTLED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const SETTLED_RUNNER_RESUME_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Missed-expiry grace window (AC7) — the epic's stated default of 2 hours. Within it,
 * a fire time missed while Hammoc was off still fires once at boot/next tick; past
 * it, the moment is stale enough that firing would surprise more than help, so the
 * entry is skipped with a record. Recurring entries never drain a backlog either
 * way — catch-up is at most one firing (the 49.3 AC3 rule).
 */
export const MISSED_GRACE_MS = 2 * 60 * 60 * 1000;

/** On-disk shape of `~/.hammoc/prompt-schedule.json`. */
interface PromptScheduleFile {
  entries: PromptScheduleEntry[];
}

/** Creation input. The fire time is INSIDE `recurrence` (once = `at`), never a separate parameter. */
export interface PromptScheduleCreateInput {
  prompt: string;
  target: PromptScheduleTarget;
  recurrence: PromptScheduleRecurrence;
  /** Mode the caller wants the fired turn to run in. Omitted = inherit the authority mode. */
  requestedMode?: PermissionMode;
  /**
   * The caller-resolved CURRENT authority (SM Decision 2 ladder: live stream mode when
   * the target session is streaming, else the project's effective mode) that the
   * request is clamped against — creation-time half of AC6's double enforcement.
   */
  authorityMode: PermissionMode;
  /** The creating conversation's Codex policy cap (MCP entrance only) — recorded on the
   * entry, narrowed by `requestedMode` when one was asked for, and applied if a firing
   * runs on Codex. Absent = a person's booking. */
  codexPolicyCap?: CodexPolicyCap;
  origin: PromptScheduleOrigin;
  /** Creator session id, recorded verbatim (50.2 ownership evidence) — not schedule logic. */
  createdBySessionId?: string;
}

/**
 * Discriminated creation outcome — the `capExceededError` contract shape (AC9): the
 * cap failure is LOUD and machine-readable, and 50.2 converts it to the shared MCP
 * error. Server-internal on purpose (the `BackupRunOutcomeRecord` precedent).
 */
export type PromptScheduleCreateResult =
  | { ok: true; entry: PromptScheduleEntry }
  | { ok: false; kind: 'cap'; limit: number; activeCount: number }
  /** `reason` is the clamp's English sentence (logs, MCP results); `code` is its branch,
   *  which the human dialog translates (RU-13.3 v2 verify28 신규-A). */
  | { ok: false; kind: 'clamp-rejected'; reason: string; code: ClampRefusalCode }
  /** A once reservation whose `at` is already past is an immediate-execution request in
   *  disguise (the chain surface already exists for that), and it would tangle
   *  with the AC7 grace judgment — rejected at the door (SM Decision 4). */
  | { ok: false; kind: 'past-fire-time' }
  /** Recurrence fields outside their domain (see `invalidRecurrenceReason`) — rejected
   *  at the door, or an `interval hours ≤ 0` entry would fire every tick (VAL-001). */
  | { ok: false; kind: 'invalid-recurrence'; reason: string }
  /** Story BS-35 (AC10): the target project is being relocated — retry after the move. */
  | { ok: false; kind: 'relocating' };

export type PromptScheduleCancelResult =
  | { ok: true }
  /** `relocating` (Story BS-35): the reservation's project is being relocated. */
  | { ok: false; kind: 'not-found' | 'not-active' | 'relocating' };

/** A firing's outcome. `relocating`: refused by a relocation window — not a failure (AC12).
 * `skippedHeld` (Story 59.1): members a runner resume left stopped because an
 * interjection holds them, under the resumed run `resumedName` — the 59.3
 * notice reads both. `held` (Story 59.3): the target itself was not resumed
 * because an interjection holds it. */
type FireOutcome =
  | { ok: true; skippedHeld?: RunnerHeldMember[]; resumedName?: string }
  /** `reason` is the English diagnostic the ledger's `lastError` and the log keep; `cause` is
   * what a person's notice says (RU-13.3 v2 #38). `gone` (RU-13.3 v2 #31): the target will
   * never be there again — a recurring reservation ends too. */
  | { ok: false; reason: string; cause: ScheduleFailureCause; relocating?: true; gone?: true; quiet?: undefined; held?: undefined }
  /** `quiet` (RU-13.3 v2 #7): nothing is left to do — a runner instance already resumed or
   * past the booked pause — so the failure is recorded but not notified. */
  | { ok: false; reason: string; quiet: true; cause?: undefined; relocating?: undefined; gone?: undefined; held?: undefined }
  /** `held` (Story 59.3): an interjection holds the run — told by the held notice instead. */
  | { ok: false; reason: string; held: true; cause?: undefined; relocating?: undefined; gone?: undefined; quiet?: undefined };

/** A due entry the tick claimed (RU-13.3 v2 #2): as it stood before the claim, and the
 * status / next fire time the claim wrote — the settle only rewrites an entry still there. */
interface Claim {
  entry: PromptScheduleEntry;
  claimed: { status: PromptScheduleEntry['status']; nextFireAt: number };
}

interface FiredClaim {
  claim: Claim;
  outcome: FireOutcome;
}

/**
 * Story 55.4: what the `runner-resume` exit consumes — the registry's state peek
 * (live runner state wins, the hub-list rule) and the hub's resume (which attaches
 * a restart-restored runner first and converts an immediate refusal into a
 * rejected promise via its one-tick race — that rejection is recorded as the
 * firing's failure reason).
 */
export interface PromptScheduleRunnerPeek {
  /** undefined = the instance is no longer listed (retention removed it). */
  instanceState(projectSlug: string, instanceId: string): string | undefined;
  /** An unlisted instance's record is still on disk — it was never restored, not
   * deleted (a delete removes the folder). Optional so older test fakes keep
   * compiling; absent reads as deleted. */
  instanceRecordExists?(projectSlug: string, instanceId: string): boolean;
  /** The hub's resume as the auto-resume (never a person's — Story 59.1). A
   * result carrying `skippedHeld` names the held members it left stopped. */
  resume(projectSlug: string, instanceId: string): Promise<unknown>;
  /** Story 59.1: the target is held by an interjection — only a person
   * resumes it. Optional so older test fakes keep compiling. */
  interjectionHeld?(projectSlug: string, instanceId: string): boolean;
  /** Story 59.3: a held target's name and cause for the "skipped" notice.
   * Optional for older test fakes (the notice then names the instance id). */
  describeHeld?(projectSlug: string, instanceId: string): Promise<RunnerHeldMember | undefined>;
  /** Current pause-episode identity (meta mtime — SR-B #7). Optional so
   * older test fakes keep compiling; absent skips the episode check. */
  instanceEpisode?(projectSlug: string, instanceId: string): number | undefined;
  /** A runner-resume reservation of the project was booked, cancelled or
   * settled — the runner screens show it on the stopped instance. Optional
   * for older test fakes. */
  reservationsChanged?(projectSlug: string): void;
}

/** Injection seam — tests drive `checkOnce()` directly with no real timer, home, chain, spawn or runner. */
export interface PromptScheduleServiceDeps {
  chain?: { push: typeof pushChainItems };
  spawn?: { run: typeof spawnSessionTurn };
  runner?: PromptScheduleRunnerPeek;
  /** Story 59.3 (AC10): the runner-resume firing's "skipped" notices — the
   * usage-limit auto-resume notice channel. */
  notify?: {
    limitAutoResume: (input: LimitAutoResumeNotificationInput) => Promise<void>;
    /** RU-13.3 v2 #7: a booked firing did not run. Optional so older test fakes keep compiling. */
    scheduleFailed?: (input: ScheduleFailureNotificationInput) => Promise<void>;
  };
  /** Story 59.4 (AC3): a firing into a conversation a run holds is recorded
   * as an interjection before it is queued (websocket defaults). */
  interjection?: {
    check: typeof checkChainPush;
    newItemId: () => string;
    record: (sessionId: string, itemIds: readonly string[], source: RunnerInterjectionSource) => Promise<boolean>;
    withdraw: (sessionId: string, itemIds: readonly string[]) => void;
  };
  session?: {
    isStreaming: (sessionId: string) => boolean;
    exists: (projectPath: string, sessionId: string) => Promise<boolean>;
    getLiveMode: (sessionId: string) => PermissionMode | undefined;
    /** The conversation's remembered mode — what a person's next turn there gets when no
     * stream runs (per-session memory on; undefined = none / memory off). Optional so
     * older test fakes keep compiling (SR-B v2 #5). */
    getRememberedMode?: (projectPath: string, sessionId: string) => Promise<PermissionMode | undefined>;
    /** A Codex conversation's own approval × sandbox policy (its last turn's) — undefined
     * for a Claude conversation or when unreadable. Optional for older test fakes. */
    getCodexPolicy?: (projectSlug: string, sessionId: string) => Promise<CodexPolicyCap | undefined>;
    /** The conversation's engine as its index row records it (undefined = no row). Tells a
     * Codex conversation whose own policy is unreadable from a Claude one (RU-13.3 v2 #41).
     * Optional for older test fakes. */
    getProvider?: (projectSlug: string, sessionId: string) => Promise<EngineProvider | undefined>;
  };
  project?: {
    resolve: (projectSlug: string) => Promise<{ originalPath: string } | null>;
    getEffectivePermissionMode: (originalPath: string) => Promise<PermissionMode>;
    getEffectiveProvider: (originalPath: string) => Promise<EngineProvider>;
    getEffectiveCodexDefaults: (originalPath: string) => Promise<{
      model?: string;
      effort?: string;
      serviceTier?: string;
      approvalPolicy: CodexApprovalPolicy;
      sandboxPolicy: CodexSandboxPolicy;
    }>;
  };
  now?: () => number;
}

/** BS-47: does this project fix its conversations' run settings (the representative's residence)? */
function pinsRunSettings(projectPath: string): boolean {
  return isRepresentativeResidenceSlug(encodeClaudeProjectSlug(projectPath));
}

class PromptScheduleService {
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Serializes every ledger read-modify-write (create/cancel/tick) — same pattern as the chain failure lock. */
  private ledgerLock: Promise<unknown> = Promise.resolve();
  /** Once-per-process log guard for the 55.5 residual queue-resume cleanup (readLedger). */
  private warnedQueueResumeCleanup = false;

  private readonly deps: PromptScheduleServiceDeps;

  constructor(deps: PromptScheduleServiceDeps = {}) {
    this.deps = deps;
  }

  // ── lifecycle (the 49.3 skeleton, verbatim) ──

  /**
   * Begin the resident sweep. Idempotent — the duplicate-start guard keeps a `--watch`
   * restart from stacking two timers. The immediate first check is AC7's boot
   * catch-up: a fire time missed while Hammoc was off (and still inside the grace
   * window) fires once, now.
   */
  start(): void {
    if (this.timer) return;
    void this.checkOnce();
    this.timer = setInterval(() => void this.checkOnce(), CHECK_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ── ledger API (the shared counter for 50.2 / 50.3 / 50.4) ──

  /**
   * Add a reservation. Recurrence domain guard (VAL-001) → creation-time clamp (AC6
   * first half) → past-once rejection → active cap (AC9), in that order; every refusal
   * is a discriminated result, never a
   * silent no-op. A corrupt ledger file THROWS here (loud, caller-visible) — creation
   * must never paper over corruption by writing a fresh ledger on top of it.
   */
  create(input: PromptScheduleCreateInput): Promise<PromptScheduleCreateResult> {
    return this.withLedgerLock(async () => {
      // Story BS-35 (AC10): judged HERE so every entrance (REST, MCP, limit auto-resume)
      // is covered. Inside the lock: a relocation holds the lock while the tool rewrites
      // this ledger, so a create queued behind it is judged after the move, still inside
      // the window (cleanup comes later) — and refused.
      const target = input.target;
      if (relocationGate.blocksProject(target.projectSlug, 'workingDirectory' in target ? target.workingDirectory : undefined)) {
        return { ok: false, kind: 'relocating' };
      }
      const domainViolation = invalidRecurrenceReason(input.recurrence);
      if (domainViolation) {
        return { ok: false, kind: 'invalid-recurrence', reason: domainViolation };
      }

      const clamp = clampPermissionMode(input.authorityMode, input.requestedMode);
      if (!clamp.ok) return { ok: false, kind: 'clamp-rejected', reason: clamp.reason, code: clamp.code };

      const now = this.now();
      if (input.recurrence.kind === 'once' && input.recurrence.at <= now) {
        return { ok: false, kind: 'past-fire-time' };
      }

      const file = await this.readLedger();
      const activeCount = file.entries.filter((e) => e.status === 'active').length;
      if (activeCount >= MAX_ACTIVE_ENTRIES) {
        return { ok: false, kind: 'cap', limit: MAX_ACTIVE_ENTRIES, activeCount };
      }

      const nextFireAt =
        input.recurrence.kind === 'once'
          ? input.recurrence.at
          : // Non-once rules always have a next occurrence — the `!` is structural.
            computeNextFireAt(input.recurrence, now)!;

      const entry: PromptScheduleEntry = {
        id: randomUUID(),
        prompt: input.prompt,
        target: input.target,
        recurrence: input.recurrence,
        nextFireAt,
        permissionMode: clamp.mode,
        // The Codex bound of a firing that runs on Codex: the booking conversation's cap
        // (MCP), narrowed by an asked-for mode — and a person's asked-for mode alone (RU-13.3
        // v2 #1): Codex reads no Claude permission mode, so without it a person's "Plan"
        // ran on the project's Codex defaults, full access included.
        ...(input.codexPolicyCap
          ? {
              codexPolicyCap: input.requestedMode
                ? clampCodexPolicy(input.codexPolicyCap, codexCapForMode(clamp.mode))
                : input.codexPolicyCap,
            }
          : input.requestedMode
            ? { codexPolicyCap: codexCapForMode(clamp.mode) }
            : {}),
        origin: input.origin,
        status: 'active',
        createdAt: now,
        // Evidence of interpretation (AC2): which local timezone the rule's hours meant.
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        ...(input.createdBySessionId ? { createdBySessionId: input.createdBySessionId } : {}),
      };
      file.entries.push(entry);
      await this.writeLedger(file);
      this.announceRunnerResumes([entry]);
      log.info(`reservation created: id=${entry.id}, target=${entry.target.kind}, origin=${entry.origin}, nextFireAt=${new Date(nextFireAt).toISOString()}`);
      return { ok: true, entry };
    });
  }

  /** The one-round-trip summary for the 50.4 screen and the 50.2 list tool. */
  async list(): Promise<PromptScheduleSummary> {
    const file = await this.readLedger();
    return {
      entries: file.entries
        .filter((e) => e.status === 'active')
        .sort((a, b) => a.nextFireAt - b.nextFireAt),
      maxActiveEntries: MAX_ACTIVE_ENTRIES,
    };
  }

  /** Active runner-resume reservations of one project (Story 55.4) — the
   * runner screens show each on the instance it would resume. */
  async activeRunnerResumes(
    projectSlug: string,
  ): Promise<Array<{ id: string; instanceId: string; fireAt: number; episode?: number; cause?: RunnerAutoResumeCause }>> {
    const file = await this.readLedger();
    return file.entries.flatMap((e) =>
      e.status === 'active' && e.target.kind === 'runner-resume' && e.target.projectSlug === projectSlug
        ? [{
            id: e.id,
            instanceId: e.target.instanceId,
            fireAt: e.nextFireAt,
            ...(e.target.episode !== undefined ? { episode: e.target.episode } : {}),
            ...(e.target.cause !== undefined ? { cause: e.target.cause } : {}),
          }]
        : [],
    );
  }

  /**
   * Episode-scoped auto-resume lookup across ALL statuses (SR-B #6): the
   * active-only list cannot see a reservation the user CANCELLED, so the
   * duplicate guard consults this — a settled (cancelled/fired/expired/
   * failed) reservation for the SAME pause episode means the decision for
   * that episode was already made and must not be re-booked.
   */
  async findRunnerAutoResumeRecord(
    instanceId: string,
    episode: number,
  ): Promise<{ id: string; status: string } | undefined> {
    const file = await this.readLedger();
    const hit = file.entries.find(
      (e) =>
        e.origin === 'limit-auto-resume' &&
        e.target.kind === 'runner-resume' &&
        e.target.instanceId === instanceId &&
        e.target.episode === episode &&
        e.status !== 'active',
    );
    return hit ? { id: hit.id, status: hit.status } : undefined;
  }

  /** active → cancelled. Ownership policy is NOT here — that is 50.2's tool-layer concern. */
  cancel(id: string): Promise<PromptScheduleCancelResult> {
    return this.withLedgerLock(async () => {
      const file = await this.readLedger();
      const entry = file.entries.find((e) => e.id === id);
      if (!entry) return { ok: false, kind: 'not-found' };
      if (entry.status !== 'active') return { ok: false, kind: 'not-active' };
      // Story BS-35 (AC10): the entry names the moving project's slug — writing it now
      // would race the tool's rewrite of this very record.
      if (relocationGate.blocksSlug(entry.target.projectSlug)) return { ok: false, kind: 'relocating' };
      entry.status = 'cancelled';
      await this.writeLedger(file);
      this.announceRunnerResumes([entry]);
      return { ok: true };
    });
  }

  /**
   * RU-13.3 v2 #31: a person deleted what these reservations target — a project (every
   * reservation under its slug, runner resumes included) or, with `sessionIds`, conversations
   * of it (the reservations into them). They end `cancelled`, like a person's own cancel, and
   * nothing is told: the person removed the target, so nothing is left to run (SR-B v2 #20's
   * rule). Called after the delete succeeded; never throws — a ledger that cannot be updated
   * is logged and the firing's own check ends those reservations instead. A project being
   * relocated is left to that check too (`cancel`'s rule). Returns how many ended.
   * RU-13.3 v2 #40: with `instanceIds`, runner runs that ended (finished, stopped) or left
   * the list — their resume reservations. A resume is a decision about one stop of that run
   * (SR-B #7); once the run is over there is nothing left for it to resume.
   */
  cancelForDeletedTarget(target: {
    projectSlug: string;
    sessionIds?: readonly string[];
    instanceIds?: readonly string[];
  }): Promise<number> {
    const key = projectSlugKey(target.projectSlug);
    const sessionIds = target.sessionIds ? new Set(target.sessionIds) : undefined;
    const instanceIds = target.instanceIds ? new Set(target.instanceIds) : undefined;
    if (sessionIds?.size === 0 || instanceIds?.size === 0) return Promise.resolve(0);
    const what = sessionIds ? 'conversation' : instanceIds ? 'runner run' : 'project';
    return this.withLedgerLock(async () => {
      const file = await this.readLedger();
      const ended = file.entries.filter(
        (e) =>
          e.status === 'active' &&
          projectSlugKey(e.target.projectSlug) === key &&
          (!sessionIds || (e.target.kind === 'session' && sessionIds.has(e.target.sessionId))) &&
          (!instanceIds || (e.target.kind === 'runner-resume' && instanceIds.has(e.target.instanceId))) &&
          !relocationGate.blocksSlug(e.target.projectSlug),
      );
      if (ended.length === 0) return 0;
      for (const e of ended) {
        e.status = 'cancelled';
        e.lastError = instanceIds
          ? 'cancelled — its runner run ended or was deleted'
          : sessionIds
            ? 'cancelled — its conversation was deleted'
            : 'cancelled — its project was deleted';
      }
      await this.writeLedger(file);
      this.announceRunnerResumes(ended);
      log.info(`reservation(s) of a ${instanceIds ? 'finished or deleted' : 'deleted'} ${what} cancelled: ${ended.map((e) => e.id).join(', ')}`);
      return ended.length;
    }).catch((err) => {
      log.warn(`could not cancel the reservations of a deleted target in ${target.projectSlug}: ${err instanceof Error ? err.message : String(err)}`);
      return 0;
    });
  }

  /**
   * Pull every active entry `match` selects forward to now and run the sweep at once —
   * for a caller whose reason to wait went away before the booked time (limit
   * auto-resume after an account switch). The firing itself is the ordinary one: same
   * exits, same fire-time clamp, same failure records. Returns the pulled entries as
   * stored before the sweep fired them.
   */
  async fireNow(match: (entry: PromptScheduleEntry) => boolean): Promise<PromptScheduleEntry[]> {
    const pulled = await this.withLedgerLock(async () => {
      const file = await this.readLedger();
      const now = this.now();
      const hits = file.entries.filter((e) => e.status === 'active' && e.nextFireAt > now && match(e));
      if (hits.length === 0) return [];
      for (const e of hits) e.nextFireAt = now;
      await this.writeLedger(file);
      return hits.map((e) => ({ ...e }));
    });
    if (pulled.length > 0) await this.checkOnce();
    return pulled;
  }

  // ── the tick ──

  /**
   * One dueness sweep. The timer calls this; tests call it directly (no fake timers).
   *
   * An unreadable/corrupt ledger only logs — the scheduler must NEVER write over it
   * (writing an empty ledger onto corruption would silently evaporate every
   * reservation; the 49.3 tick rule). With zero due entries the tick's entire cost is
   * one local file read (AC3).
   *
   * Claim, fire, settle (RU-13.3 v2 #2). A due entry's transition (completed / its next
   * cycle) is written BEFORE it fires, and a firing the ledger could not record is not
   * made: the old order — fire every due entry, then write all transitions once — fired
   * the same entries again on every tick while that write kept failing (a full disk: a new
   * conversation a minute), and once more after a crash between a firing and the write.
   * The claim and the settle are read-modify-writes under the ledger lock (a `create()`
   * between a read and its write would be lost); the firings run outside it, so a slow
   * exit (a Codex start waits up to 30 s for its thread id — #16) holds no create or
   * cancel. A claimed entry is no longer due, so an overlapping tick cannot fire it again.
   */
  async checkOnce(): Promise<void> {
    const claims = await this.withLedgerLock(() => this.claimDue());
    if (claims.length === 0) return;
    const fired: FiredClaim[] = [];
    for (const claim of claims) {
      // Per-entry isolation (AC 4.6): one firing's exception must not kill the
      // sibling entries in this tick, nor the timer itself.
      let outcome: FireOutcome;
      try {
        outcome = await this.fireEntry(claim.entry);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error(`firing threw for entry ${claim.entry.id}: ${message}`);
        outcome = { ok: false, reason: `unexpected error during firing: ${message}`, cause: { code: 'unexpected', detail: message } };
      }
      // RU-13.3 v2 verify9 신규-a: a relocation that opened while this fired (an earlier slow
      // firing in the same tick) may have moved the records it read — the project then looks
      // unregistered, its folder another's, its conversation gone. That is the move, not the
      // target: deferred like the window's other refusals, never recorded as a failure (AC12).
      if (!outcome.ok && !outcome.relocating && relocationTouches(claim.entry.target)) {
        log.info(`reservation firing refused while its project was being relocated: id=${claim.entry.id} — ${outcome.reason}`);
        outcome = { ok: false, reason: 'project is being relocated', cause: { code: 'relocating' }, relocating: true };
      }
      fired.push({ claim, outcome });
    }
    await this.withLedgerLock(() => this.settleFired(fired));
  }

  /**
   * The claim half of the tick, under the ledger lock: grace judgment (AC7) and the
   * relocation deferrals, then each fireable entry's transition, written once. Returns the
   * claimed entries as they stood before the claim — the firing reads those — or nothing
   * when the write failed (nothing fires; the next tick judges the same entries again).
   */
  private async claimDue(): Promise<Claim[]> {
    // Story BS-35 (AC12): read the unfinished moves from the journals on every tick — one the
    // tool's command line left while Hammoc runs defers its projects' entries, one finished
    // elsewhere (a CLI undo) stops deferring them (RU-09.1.1 v2 #55).
    await relocationGate.refreshUnfinished().catch((err) => {
      log.warn(`unfinished-relocation refresh failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    let file: PromptScheduleFile;
    try {
      file = await this.readLedger();
    } catch (err) {
      log.warn(`schedule tick could not read ledger: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }

    const now = this.now();
    const due = file.entries.filter((e) => e.status === 'active' && e.nextFireAt <= now);
    const pruned = this.pruneSettled(file, now);
    if (due.length === 0 && pruned === 0) return [];
    if (pruned > 0) {
      log.info(`pruned ${pruned} settled reservation(s) past retention from the ledger`);
    }

    const claims: Claim[] = [];
    const missed: PromptScheduleEntry[] = [];
    for (const entry of due) {
      // Story BS-35 (AC12): the target project is moving — skip this tick with NO state
      // change (no failure, no advance). First, ahead of every other judgment: a runner
      // instance read under the new slug before the cleanup reloads it would otherwise
      // fail a once reservation for good as "instance gone". The first tick after the
      // window fires it (the grace rule below still applies then).
      if (relocationGate.blocksSlug(entry.target.projectSlug)) {
        log.info(`reservation deferred — project is being relocated: id=${entry.id}`);
        continue;
      }
      if (now - entry.nextFireAt > MISSED_GRACE_MS) {
        // Too stale to fire. once → expired; recurring → advance ONLY (no backlog burst:
        // computeNextFireAt(rule, now) is strictly future, so missed cycles collapse).
        entry.lastError = `fire time missed beyond the ${MISSED_GRACE_MS / 3_600_000}h grace window — skipped`;
        if (entry.recurrence.kind === 'once') {
          entry.status = 'expired';
          log.info(`reservation expired unfired: id=${entry.id}`);
        } else {
          this.advance(entry, now);
          log.info(`recurring reservation skipped a stale cycle: id=${entry.id}`);
        }
        missed.push(entry);
        continue;
      }
      // Story BS-35 (AC12): a move that could not finish may have left this project's
      // records split between two slugs; firing into them would fail a once reservation
      // for good (and failed entries leave the list silently). Deferred like the window,
      // but AFTER the grace rule, so a move that is never finished cannot hold an entry
      // forever — past the grace window it expires as usual.
      if (relocationGate.isUnfinishedSlug(entry.target.projectSlug)) {
        log.info(`reservation deferred — project has an unfinished relocation: id=${entry.id}`);
        continue;
      }
      // The claim: the transition of a firing the entry point accepts (AC 4.5) — settled
      // to a failure (or undone, for a relocation deferral) once the firing says otherwise.
      const before: PromptScheduleEntry = { ...entry };
      entry.lastFiredAt = now;
      delete entry.lastError;
      if (entry.recurrence.kind === 'once') {
        entry.status = 'completed';
      } else {
        this.advance(entry, now);
      }
      claims.push({ entry: before, claimed: { status: entry.status, nextFireAt: entry.nextFireAt } });
    }

    try {
      await this.writeLedger(file);
    } catch (err) {
      log.error(
        `schedule tick could not persist its transitions — firing none of ${claims.length} due reservation(s) this tick: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
    this.announceRunnerResumes(due);
    // Story 50.1 AC7 meets the notification matrix N-15 (RU-13.3 v2 #7): a booked prompt
    // that will not run for this time is told, once — after the write, so a tick that
    // could not record the skip does not tell it twice.
    for (const entry of missed) this.notifyNotRun(entry, { code: 'missed-grace', hours: MISSED_GRACE_MS / 3_600_000 });
    return claims;
  }

  /**
   * The settle half of the tick, under the ledger lock: a firing that did not happen turns
   * its claim into a failure record (AC8) — or, deferred by a relocation, back into the
   * due entry it was — re-read by id, since the ledger may have changed while it fired.
   */
  private async settleFired(fired: FiredClaim[]): Promise<void> {
    let file: PromptScheduleFile | undefined;
    try {
      file = await this.readLedger();
    } catch (err) {
      log.error(`schedule tick could not read the ledger to record firing outcomes: ${err instanceof Error ? err.message : String(err)}`);
    }
    const changed: PromptScheduleEntry[] = [];
    for (const { claim, outcome } of fired) {
      const booked = claim.entry;
      const entry = file?.entries.find((e) => e.id === booked.id);
      const stillClaimed =
        entry !== undefined && entry.status === claim.claimed.status && entry.nextFireAt === claim.claimed.nextFireAt;
      if (outcome.ok) {
        // Success = the entry point ACCEPTED the work (chain push ok / spawn returned /
        // resume invoked) — not the turn's completion. Turn-result tracking is the
        // epic's out-of-scope "summary report" territory.
        log.info(`reservation fired: id=${booked.id}, target=${booked.target.kind}`);
        if (outcome.skippedHeld) {
          log.info(
            `reservation resume left interjection-held members stopped: id=${booked.id} — ${outcome.skippedHeld
              .map((m) => `${m.displayName} (${m.instanceId})`)
              .join(', ')}`,
          );
          this.notifyHeld({
            status: 'held-members',
            runName: outcome.resumedName ?? (booked.target.kind === 'runner-resume' ? booked.target.instanceId : booked.id),
            members: outcome.skippedHeld.map((m) => ({
              name: m.displayName,
              ...(m.interjection ? { cause: m.interjection } : {}),
            })),
          });
        }
        continue;
      }
      // RU-13.3 v2 verify9 신규-a: a relocation that finished while this fired rewrote the
      // entry's slug or folder (its window already closed) — the firing judged the old place.
      const moved = entry !== undefined && retargeted(entry.target, booked.target);
      if (outcome.relocating || moved) {
        // The window opened between the claim and the firing, or a move finished while it
        // fired: the same deferral as the claim's, so the claim is undone — the entry is due
        // again for the next tick, which judges it where it now is.
        log.info(`reservation deferred — project relocation started while firing: id=${booked.id}`);
        if (entry && stillClaimed) {
          entry.status = booked.status;
          entry.nextFireAt = booked.nextFireAt;
          if (booked.lastFiredAt === undefined) delete entry.lastFiredAt;
          else entry.lastFiredAt = booked.lastFiredAt;
          if (booked.lastError !== undefined) entry.lastError = booked.lastError;
          changed.push(entry);
        }
        continue;
      }
      // A quiet refusal is the safety net for a run already resumed or ended — nothing went
      // wrong, so no warning (RU-13.3 v2 #40).
      if (outcome.quiet) log.info(`reservation firing refused: id=${booked.id} — ${outcome.reason}`);
      else log.warn(`reservation firing refused: id=${booked.id} — ${outcome.reason}`);
      // Failure recording (AC8): never swallowed. once → failed with the reason; recurring
      // → the reason recorded and the NEXT cycle (already claimed) awaited, so a 60-second
      // retry loop is structurally impossible. A target that is gone for good ends a
      // recurring reservation too, told this once (RU-13.3 v2 #31) — every later cycle
      // would fail the same way.
      if (entry && stillClaimed) {
        if (booked.lastFiredAt === undefined) delete entry.lastFiredAt;
        else entry.lastFiredAt = booked.lastFiredAt;
        entry.lastError = outcome.reason;
        if (entry.recurrence.kind === 'once' || outcome.gone) entry.status = 'failed';
        changed.push(entry);
      }
      if (outcome.held && booked.target.kind === 'runner-resume') {
        const { projectSlug, instanceId } = booked.target;
        // The notice names the run and its cause; never holds up the tick.
        void (this.runner().describeHeld?.(projectSlug, instanceId) ?? Promise.resolve(undefined))
          .catch(() => undefined)
          .then((held) =>
            this.notifyHeld({
              status: 'held',
              runName: held?.displayName ?? instanceId,
              ...(held?.interjection ? { cause: held.interjection } : {}),
            }),
          );
      } else if (outcome.cause) {
        this.notifyNotRun(booked, outcome.cause);
      }
    }
    if (file && changed.length > 0) {
      try {
        await this.writeLedger(file);
        this.announceRunnerResumes(changed);
      } catch (err) {
        log.error(`schedule tick could not record firing outcomes: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** Drop settled entries past their retention window. Mutates `file`; returns the removed count. */
  private pruneSettled(file: PromptScheduleFile, now: number): number {
    const before = file.entries.length;
    file.entries = file.entries.filter((e) => {
      if (e.status === 'active') return true;
      const lastActivity = Math.max(e.createdAt ?? 0, e.lastFiredAt ?? 0, e.nextFireAt ?? 0);
      const retention =
        e.target.kind === 'runner-resume' ? SETTLED_RUNNER_RESUME_RETENTION_MS : SETTLED_RETENTION_MS;
      return now - lastActivity <= retention;
    });
    return before - file.entries.length;
  }

  /** Story 59.3 (AC10): a runner-resume firing an interjection held back —
   * best-effort, on the usage-limit auto-resume notice's switch. */
  private notifyHeld(input: LimitAutoResumeNotificationInput): void {
    void this.notify()
      .limitAutoResume(input)
      .catch((err) => log.warn(`auto-resume skipped notice failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  /** RU-13.3 v2 #7 (N-15): a booked firing did not run — best-effort, never holds up the tick. */
  private notifyNotRun(entry: PromptScheduleEntry, cause: ScheduleFailureCause): void {
    const notify = this.notify().scheduleFailed;
    if (!notify) return;
    void notify({ target: entry.target, promptHead: schedulePromptHead(entry.prompt), cause }).catch((err) =>
      log.warn(`schedule failure notice failed: ${err instanceof Error ? err.message : String(err)}`),
    );
  }

  private advance(entry: PromptScheduleEntry, now: number): void {
    // Non-once rules always yield a next occurrence (see computeNextFireAt).
    entry.nextFireAt = computeNextFireAt(entry.recurrence, now)!;
  }

  // ── firing: existing exits only (AC4) ──

  /**
   * An existing conversation's authority now — the fire-time ladder: its live stream mode,
   * else its remembered mode (per-session memory on), else its project's effective mode.
   * RU-13.3 v2 #33: the representative's residence pins its run settings (BS-47) — a
   * person's next turn in a Hami conversation carries the residence's permission NOW, never
   * what that conversation remembers from an earlier send — so its ladder skips the memory.
   * Public so every creation path judges a reservation by the same value its firing will
   * (RU-05.2 v2 #16 — the MCP schedule tool; verify3 신규-1 — the REST create).
   * RU-13.3 v2 #41: a resting Codex conversation's next turn runs its own approval × sandbox
   * pair (the residence's Codex defaults for a Hami one, the project's when the pair is
   * unreadable) — read onto the mode scale by the function a live Codex stream uses
   * (`codexPermissionCap`), never through the Claude-only memory and project mode.
   */
  async sessionAuthorityNow(projectPath: string, sessionId: string, projectSlug: string): Promise<PermissionMode> {
    const live = this.session().getLiveMode(sessionId);
    if (live !== undefined) return live;
    const pinned = pinsRunSettings(projectPath);
    const pair = await this.session().getCodexPolicy?.(projectSlug, sessionId);
    if (pair || (await this.session().getProvider?.(projectSlug, sessionId)) === 'codex') {
      const policy = pair && !pinned ? pair : await this.project().getEffectiveCodexDefaults(projectPath);
      return codexPermissionCap(policy.approvalPolicy, policy.sandboxPolicy);
    }
    return (
      (pinned ? undefined : await this.session().getRememberedMode?.(projectPath, sessionId)) ??
      (await this.project().getEffectivePermissionMode(projectPath))
    );
  }

  /**
   * A new conversation's authority now — what the spawn a `new-session` firing makes would
   * run with: the project's engine decides the scale (RU-13.3 v2 #41 — a Codex project's
   * new conversation runs its Codex defaults, not the Claude mode). Public for the REST create.
   */
  async newSessionAuthorityNow(projectPath: string): Promise<PermissionMode> {
    return (await this.newSessionRun(projectPath)).authority;
  }

  /** The engine, Codex defaults and authority a new conversation here runs with — read once
   * per firing (the spawn takes the same engine and defaults the clamp judged). */
  private async newSessionRun(projectPath: string): Promise<{
    provider: EngineProvider;
    codexDefaults?: Awaited<ReturnType<NonNullable<PromptScheduleServiceDeps['project']>['getEffectiveCodexDefaults']>>;
    authority: PermissionMode;
  }> {
    const provider = await this.project().getEffectiveProvider(projectPath);
    if (provider === 'codex') {
      const codexDefaults = await this.project().getEffectiveCodexDefaults(projectPath);
      return { provider, codexDefaults, authority: codexPermissionCap(codexDefaults.approvalPolicy, codexDefaults.sandboxPolicy) };
    }
    return { provider, authority: await this.project().getEffectivePermissionMode(projectPath) };
  }

  /**
   * All async validation (project/session existence, fire-time clamp) completes BEFORE
   * the exit call — the caller duty `pushChainItems`' header demands. The scheduler
   * adds NOTHING after the call: no drain, no turn start, no wait (AC5 — ordering is
   * the chain primitive's own property, inherited untouched).
   */
  private async fireEntry(entry: PromptScheduleEntry): Promise<FireOutcome> {
    const info = await this.project().resolve(entry.target.projectSlug);
    if (!info) {
      return {
        ok: false,
        reason: `project "${entry.target.projectSlug}" is no longer registered`,
        cause: { code: 'project-unregistered' },
        gone: true,
      };
    }
    // RU-13.3 v2 #31: the slug finds whichever project holds it now — after the booked one
    // was deleted, another path folding to the same slug (`…/my_app` · `…/my-app`) may. A
    // reservation runs only in the project it was booked for (its folder came from that
    // registration), never in its old folder under the new holder's engine and settings.
    if ('workingDirectory' in entry.target && !(await sameFolder(info.originalPath, entry.target.workingDirectory))) {
      return {
        ok: false,
        reason: `project "${entry.target.projectSlug}" now names another folder — the project this was booked for is no longer registered`,
        cause: { code: 'project-retargeted' },
        gone: true,
      };
    }

    // Fire-time clamp (AC6 second half), against the CURRENT authority resolved by the
    // SM Decision 2 ladder: the live stream mode when the target session is actively
    // streaming, else the project's effective mode — i.e. the mode the user's own next
    // turn would actually get. A stored mode broader than today's authority means the
    // session was narrowed after booking: refuse, record, never widen.
    // SR-B v2 #5: a conversation with no stream answers with its remembered mode — what the
    // person's next turn there gets. Reading only the project's mode let a firing run Bypass
    // in a conversation the person had narrowed to Plan while it rested.
    const newRun = entry.target.kind === 'new-session' ? await this.newSessionRun(info.originalPath) : undefined;
    const authority =
      entry.target.kind === 'session'
        ? await this.sessionAuthorityNow(info.originalPath, entry.target.sessionId, entry.target.projectSlug)
        : (newRun?.authority ?? (await this.project().getEffectivePermissionMode(info.originalPath)));
    const clamp = clampPermissionMode(authority, entry.permissionMode);
    if (!clamp.ok) {
      return { ok: false, reason: `fire-time permission clamp refused: ${clamp.reason}`, cause: { code: 'clamp-refused' } };
    }

    // The turn's notices name the firing (RU-13.3 v2 #24 — N-14). Not for the usage-limit
    // auto-resume: that continues a person's own turn, whose booking was already told (N-08).
    const scheduleNotice: ScheduledTurnNotice | undefined =
      entry.origin === 'limit-auto-resume'
        ? undefined
        : { promptHead: schedulePromptHead(entry.prompt), fireAt: entry.nextFireAt };

    const target = entry.target;
    switch (target.kind) {
      case 'session': {
        // Two-source existence check (the 40.4 rule): a running stream covers the
        // sessions-index lag of a brand-new session.
        const exists =
          this.session().isStreaming(target.sessionId) ||
          (await this.session().exists(info.originalPath, target.sessionId));
        if (!exists) {
          return {
            ok: false,
            reason: `target session ${target.sessionId} no longer exists`,
            cause: { code: 'session-gone' },
            gone: true,
          };
        }
        // SR-B v2 #5 (Codex axis): the drain gives an item with no Codex policy of its own the
        // project's defaults — a Codex conversation runs its firing no wider than its own
        // approval × sandbox, the same "the person's next turn" rule as the mode above. A Hami
        // conversation's next turn takes the residence's defaults, not its recorded pair
        // (RU-13.3 v2 #33) — left to the drain, which gives the item those defaults.
        const conversationCodex = pinsRunSettings(info.originalPath)
          ? undefined
          : await this.session().getCodexPolicy?.(target.projectSlug, target.sessionId);
        const codexPolicyCap = conversationCodex
          ? (entry.codexPolicyCap ? clampCodexPolicy(entry.codexPolicyCap, conversationCodex) : conversationCodex)
          : entry.codexPolicyCap;
        // Story 59.4 (detail 11 / detail 4): a firing into a conversation a run
        // holds is no longer refused. A person's usage-limit auto-resume
        // continues work already asked for — queued as a continuation that
        // takes its turn after the step, never an interjection. Any other
        // firing (a user's or a tool's schedule) is recorded as one first —
        // after the checks that could refuse the push (no false stop) — and
        // always carries its source (AC7), re-recorded at drain if a run takes
        // the conversation after the push.
        const continuation = entry.origin === 'limit-auto-resume';
        const interjectionSource: RunnerInterjectionSource | undefined = continuation
          ? undefined
          : { by: 'schedule', via: 'queued', promptHead: schedulePromptHead(entry.prompt) };
        let itemIds: string[] | undefined;
        if (interjectionSource && sharedSessionOwnershipLedger.isOwned(target.sessionId)) {
          const precheck = this.interjection().check(target.sessionId, [entry.prompt]);
          if (!precheck.ok) return { ok: false, ...chainRefusal(precheck) };
          itemIds = [this.interjection().newItemId()];
          if (!(await this.interjection().record(target.sessionId, itemIds, interjectionSource))) {
            const run = sessionOwnerLabel(target.sessionId);
            return {
              ok: false,
              reason: `target session is held by script instance "${run}" and the interjection into its step could not be recorded — firing not delivered`,
              cause: { code: 'held-interjection-unrecorded', run },
            };
          }
        }
        // Story BS-35: re-checked synchronously with the push — the awaits above may
        // have let a relocation window open.
        if (relocationGate.blocksProject(target.projectSlug, target.workingDirectory)) {
          if (itemIds) this.interjection().withdraw(target.sessionId, itemIds);
          return { ok: false, reason: 'project is being relocated', cause: { code: 'relocating' }, relocating: true };
        }
        // Synchronous, no `lang` (a scheduled firing has no user-locale context — the
        // primitive's 'en' default), no `bypassCap` (hard constraint 5 — 46.2-only).
        const result = this.chain().push(target.sessionId, [entry.prompt], {
          workingDirectory: target.workingDirectory,
          permissionMode: clamp.mode,
          ...(codexPolicyCap ? { codexPolicyCap } : {}),
          // The person turned auto-resume on to go on without them after the reset: the
          // continuation runs through a chain its failure stopped (RU-01.2.1 v2 #53).
          ...(continuation ? { personOrigin: true, resumesHalt: true } : {}),
          ...(interjectionSource ? { interjectionSource } : {}),
          ...(itemIds ? { itemIds } : {}),
          // Story 64.2: nobody sent it from a screen — a tool call in its turn raises no card.
          scheduled: true,
          ...(scheduleNotice ? { scheduleNotice } : {}),
        });
        if (!result.ok) {
          if (itemIds) this.interjection().withdraw(target.sessionId, itemIds);
          return { ok: false, ...chainRefusal(result) };
        }
        return { ok: true };
      }
      case 'new-session': {
        // Provider/model defaults reuse the existing spawn path's effective-value
        // resolution (44.2/44.3 chains) — no new resolution rule here. No per-turn
        // spawn budget check: that budget is a mid-turn self-defense a turn-less
        // scheduler structurally cannot consume (SM Decision 7).
        // RU-13.3 v2 #41: the engine and defaults the fire-time clamp judged (one reading).
        const { provider, codexDefaults } = newRun ?? (await this.newSessionRun(info.originalPath));
        const result = await this.spawn().run({
          prompt: entry.prompt,
          workingDirectory: target.workingDirectory,
          projectSlug: target.projectSlug,
          permissionMode: clamp.mode,
          provider,
          ...(codexDefaults ? { codexDefaults } : {}),
          ...(codexDefaults && entry.codexPolicyCap ? { codexPolicyCap: entry.codexPolicyCap } : {}),
          scheduled: true,
          ...(scheduleNotice ? { scheduleNotice } : {}),
        });
        if (!result.ok) {
          if (result.kind === 'relocating') {
            return { ok: false, reason: 'project is being relocated', cause: { code: 'relocating' }, relocating: true };
          }
          if (result.kind === 'id-timeout') {
            // A Codex start that has not reported its thread id within the wait is still
            // starting, not failed — its turn runs on detached (RU-13.3 v2 #16). The firing
            // is accepted like any started spawn: a "failed" record would invite a person to
            // book the same work again while it is running.
            log.info(`reservation's new conversation is still starting (no session id yet): id=${entry.id}`);
            return { ok: true };
          }
          return {
            ok: false,
            reason: `session spawn failed: ${result.message}`,
            cause: { code: 'session-spawn-failed', detail: result.message },
          };
        }
        return { ok: true };
      }
      case 'runner-resume': {
        // Story 55.4: the (since-retired) queue-resume idiom with the target
        // re-identified as ONE runner instance. Existence + resumable-state pre-check first (resume of
        // a non-paused instance would be a state refusal anyway, but a vanished
        // instance must read as a defined failure, never an accepted no-op).
        const state = this.runner().instanceState(target.projectSlug, target.instanceId);
        if (state === undefined) {
          // A person deleted it: the resume has nothing left to do — told no more than an
          // aborted run is (RU-13.3 v2 #7's rule; SR-B v2 #20). A record left on disk means
          // a restore failure, which a person must hear about.
          if (this.runner().instanceRecordExists?.(target.projectSlug, target.instanceId)) {
            return {
              ok: false,
              reason: `runner instance ${target.instanceId} was never restored (its record is still on disk) — not resumed`,
              // The notice's link opens the run; a person is never told its internal id.
              cause: { code: 'runner-not-restored' },
            };
          }
          return {
            ok: false,
            reason: `runner instance ${target.instanceId} was deleted — nothing to resume`,
            quiet: true,
          };
        }
        if (state !== 'paused' && state !== 'error-paused') {
          return {
            ok: false,
            reason: `runner instance ${target.instanceId} is not resumable (state ${state}) — already resumed or ended`,
            quiet: true,
          };
        }
        // SR-B #7: a reservation is a decision about ONE pause episode. The
        // state check alone let it resume an instance that was MANUALLY
        // resumed and then paused again for a different reason (a steering
        // pause, an unclassifiable script error the fail-closed policy
        // deliberately does NOT auto-resume) — the episode identity closes
        // that: fire only while the booked pause is still the current one.
        if (target.episode !== undefined) {
          const current = this.runner().instanceEpisode?.(target.projectSlug, target.instanceId);
          if (current !== undefined && current !== target.episode) {
            return {
              ok: false,
              reason: `runner instance ${target.instanceId} left the pause episode this reservation was booked for (resumed and/or paused again since) — not resuming unattended`,
              quiet: true,
            };
          }
        }
        // Story 59.1 (AC7): checked last, after state and episode — a run a
        // message stopped waits for a person, whatever its stop reason was.
        if (this.runner().interjectionHeld?.(target.projectSlug, target.instanceId)) {
          return {
            ok: false,
            reason: `runner instance ${target.instanceId} was stopped by a message sent into its conversation — it waits for a person to resume it, not resuming unattended`,
            held: true,
          };
        }
        // The hub's resume attaches a restored runner first and races the runner
        // promise against one macrotask: an immediate refusal (state/isolation)
        // REJECTS here and becomes the firing's failure reason; anything slower is
        // acceptance — success = the resume being ACCEPTED, not the run finishing.
        let resumed: unknown;
        try {
          resumed = await this.runner().resume(target.projectSlug, target.instanceId);
        } catch (err) {
          // The hub's HubError carries the shared code (HUB_ERRORS.PROJECT_RELOCATING).
          if ((err as { code?: unknown } | null)?.code === ERROR_CODES.PROJECT_RELOCATING) {
            return { ok: false, reason: 'project is being relocated', cause: { code: 'relocating' }, relocating: true };
          }
          const detail = err instanceof Error ? err.message : String(err);
          return { ok: false, reason: `runner resume refused: ${detail}`, cause: { code: 'runner-resume-refused', detail } };
        }
        const result = resumed as { skippedHeld?: RunnerHeldMember[]; row?: { displayName?: string } } | undefined;
        const skippedHeld = result?.skippedHeld;
        if (!skippedHeld || skippedHeld.length === 0) return { ok: true };
        const resumedName = result?.row?.displayName;
        return { ok: true, skippedHeld, ...(resumedName !== undefined ? { resumedName } : {}) };
      }
    }
  }

  // ── persistence ──

  private getHomeRoot(): string {
    const override = process.env[HOME_OVERRIDE_ENV];
    if (override && override.length > 0) return override;
    return os.homedir();
  }

  private getDataDir(): string {
    return path.join(this.getHomeRoot(), '.hammoc');
  }

  private getLedgerPath(): string {
    return path.join(this.getDataDir(), 'prompt-schedule.json');
  }

  /** Absent file → empty ledger (first run). Present but unparseable → THROW — never masked as empty. */
  private async readLedger(): Promise<PromptScheduleFile> {
    let content: string;
    try {
      content = await fs.readFile(this.getLedgerPath(), 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [] };
      throw err;
    }
    const parsed = JSON.parse(content) as PromptScheduleFile;
    if (!Array.isArray(parsed?.entries)) {
      throw new Error(`prompt-schedule.json is malformed (no entries array)`);
    }
    // Story 55.5: the queue-resume target retired with the queue system. Residual
    // persisted entries are DROPPED at read time (defined disposal — never a silent
    // crash or a dangling fire attempt); the next ledger write persists the cleanup.
    const entries = parsed.entries.filter(
      (e) => (e.target as { kind?: string } | undefined)?.kind !== 'queue-resume',
    );
    if (entries.length !== parsed.entries.length && !this.warnedQueueResumeCleanup) {
      this.warnedQueueResumeCleanup = true;
      log.warn(`dropped ${parsed.entries.length - entries.length} retired queue-resume reservation(s) from the ledger (Story 55.5)`);
    }
    return { ...parsed, entries };
  }

  /**
   * Atomic temp+rename write (the `accountStorageService.writeCliIdentity` precedent),
   * then owner-only permissions (the backup.json hardening precedent). Atomicity is
   * non-negotiable HERE even though backup.json deliberately skips it: this file is
   * re-read every 60 seconds as the judgment's primary input, so a torn write would
   * freeze every reservation until a human notices.
   */
  private async writeLedger(file: PromptScheduleFile): Promise<void> {
    const ledgerPath = this.getLedgerPath();
    await fs.mkdir(this.getDataDir(), { recursive: true });
    const tmp = `${ledgerPath}.tmp-${process.pid}`;
    // Owner-only from creation (RU-13.3 v2 #14): written with the umask's 0644 and narrowed
    // after the rename, the prompts were readable to other local accounts in between — and
    // for good when the process died before the chmod. (Windows ignores the mode; the file
    // inherits the profile folder's ACL until icacls narrows it.)
    await fs.writeFile(tmp, JSON.stringify(file, null, 2), { encoding: 'utf-8', mode: 0o600 });
    try {
      await fs.rename(tmp, ledgerPath);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    await this.hardenFilePermissions(ledgerPath);
  }

  /**
   * Owner-only file permissions — mirrors `backupSettingsService.hardenFilePermissions`
   * (kept private there; this ledger carries prompt bodies, which deserve the same
   * narrowing). Best-effort, never blocks the write.
   */
  private async hardenFilePermissions(filePath: string): Promise<void> {
    if (process.platform === 'win32') {
      await this.hardenWindowsAcl(filePath);
      return;
    }
    try {
      await fs.chmod(filePath, 0o600);
    } catch (err) {
      log.warn(`chmod 0600 failed for ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** `icacls <file> /inheritance:r /grant:r "<USER>:F"` — best-effort, non-fatal (the 49.1 pattern). */
  private hardenWindowsAcl(filePath: string): Promise<void> {
    return new Promise<void>((resolve) => {
      const user = process.env.USERNAME || process.env.USER;
      if (!user) {
        log.warn('icacls hardening skipped: no USERNAME/USER in environment');
        resolve();
        return;
      }
      try {
        // Absolute path on purpose: a bare `icacls` spawn fails with ENOENT when the
        // server's PATH lacks System32, silently skipping the hardening (49.1 observed).
        const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
        const icaclsPath = path.join(systemRoot, 'System32', 'icacls.exe');
        const child = spawnProcess(icaclsPath, [filePath, '/inheritance:r', '/grant:r', `${user}:F`], {
          windowsHide: true,
        });
        child.on('error', (err) => {
          log.warn(`icacls hardening failed for ${filePath}: ${err.message}`);
          resolve();
        });
        child.on('exit', (code) => {
          if (code !== 0) log.warn(`icacls exited with code ${code} for ${filePath}`);
          resolve();
        });
      } catch (err) {
        log.warn(`icacls spawn failed: ${err instanceof Error ? err.message : String(err)}`);
        resolve();
      }
    });
  }

  /**
   * Story BS-35 (AC12): run `fn` holding the ledger lock — the relocation holds it while
   * the tool rewrites `prompt-schedule.json`, so no tick, create or cancel interleaves
   * with that rewrite.
   */
  runWithLedgerLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.withLedgerLock(fn);
  }

  /**
   * Story BS-35 (AC14): re-apply the owner-only permissions after the relocation tool
   * replaced the ledger file (a swapped-in file does not keep Hammoc's Windows ACL).
   */
  async rehardenLedger(): Promise<void> {
    try {
      await fs.access(this.getLedgerPath());
    } catch {
      return;
    }
    await this.hardenFilePermissions(this.getLedgerPath());
  }

  private withLedgerLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.ledgerLock.then(fn, fn);
    this.ledgerLock = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  // ── seams (production defaults dereference lazily — the queue-tools cyclic-import discipline) ──

  /** Tell the runner screens a project's runner-resume reservations moved. */
  private announceRunnerResumes(entries: PromptScheduleEntry[]): void {
    const projects = new Set(
      entries.flatMap((e) => (e.target.kind === 'runner-resume' ? [e.target.projectSlug] : [])),
    );
    for (const projectSlug of projects) this.runner().reservationsChanged?.(projectSlug);
  }

  private chain(): NonNullable<PromptScheduleServiceDeps['chain']> {
    return this.deps.chain ?? { push: (sessionId, prompts, opts) => pushChainItems(sessionId, prompts, opts) };
  }

  private spawn(): NonNullable<PromptScheduleServiceDeps['spawn']> {
    return this.deps.spawn ?? { run: (opts) => spawnSessionTurn(opts) };
  }

  private runner(): PromptScheduleRunnerPeek {
    return (
      this.deps.runner ?? {
        instanceState: (projectSlug, instanceId) =>
          sharedScriptRunnerRegistry.list(projectSlug).find((d) => d.instanceId === instanceId)?.state,
        instanceRecordExists: (projectSlug, instanceId) => existsSync(getInstanceDir(projectSlug, instanceId)),
        resume: (projectSlug, instanceId) => scriptRunnerHub.resumeDetailed(projectSlug, instanceId, { origin: 'auto-resume' }),
        interjectionHeld: (projectSlug, instanceId) => scriptRunnerHub.interjectionHeld(projectSlug, instanceId),
        describeHeld: (projectSlug, instanceId) => scriptRunnerHub.describeHeld(projectSlug, instanceId),
        instanceEpisode: (projectSlug, instanceId) => runnerInstanceEpisode(projectSlug, instanceId),
        reservationsChanged: (projectSlug) => scriptRunnerHub.notifyInstancesChange(projectSlug),
      }
    );
  }

  private interjection(): NonNullable<PromptScheduleServiceDeps['interjection']> {
    return (
      this.deps.interjection ?? {
        check: (sessionId, prompts, bypassCap) => checkChainPush(sessionId, prompts, bypassCap),
        newItemId: () => generateChainItemId(),
        record: async (sessionId, itemIds, source) => (await recordQueuedInterjections(sessionId, itemIds, source)).ok,
        withdraw: (sessionId, itemIds) => withdrawInterjections(sessionId, itemIds),
      }
    );
  }

  private notify(): NonNullable<PromptScheduleServiceDeps['notify']> {
    return this.deps.notify ?? {
      limitAutoResume: (input) => notificationService.notifyLimitAutoResume(input),
      scheduleFailed: (input) => notificationService.notifyScheduleFailed(input),
    };
  }

  private session(): NonNullable<PromptScheduleServiceDeps['session']> {
    return (
      this.deps.session ?? {
        isStreaming: (sessionId) => isSessionStreaming(sessionId),
        // The index row (a Codex conversation has only that) or the Claude transcript: a "no"
        // ends the reservation for good (RU-13.3 v2 #31), and the index alone can lag a
        // Claude conversation the CLI wrote.
        exists: async (projectPath, sessionId) =>
          (await sessionService.sessionExists(projectPath, sessionId)) ||
          sessionService.sessionFileExists(sessionService.encodeProjectPath(projectPath), sessionId),
        getLiveMode: (sessionId) => getSessionPermissionMode(sessionId),
        getRememberedMode: async (projectPath, sessionId) => {
          if (!resolveSessionPermissionMemory(await preferencesService.readPreferences())) return undefined;
          const remembered = (await projectService.readSessionPermissions(projectPath))[sessionId];
          return isPermissionMode(remembered) ? remembered : undefined;
        },
        getCodexPolicy: async (projectSlug, sessionId) => {
          const settings = await sessionService.getCodexSessionSettings(projectSlug, sessionId);
          return settings ? { approvalPolicy: settings.approvalPolicy, sandboxPolicy: settings.sandboxPolicy } : undefined;
        },
        getProvider: async (projectSlug, sessionId) =>
          (await sessionService.getSessionIndexEntry(projectSlug, sessionId))?.provider,
      }
    );
  }

  private project(): NonNullable<PromptScheduleServiceDeps['project']> {
    return (
      this.deps.project ?? {
        resolve: (projectSlug) => projectService.resolveProjectInfo(projectSlug),
        getEffectivePermissionMode: (originalPath) => projectService.getEffectivePermissionMode(originalPath),
        getEffectiveProvider: (originalPath) => projectService.getEffectiveProvider(originalPath),
        getEffectiveCodexDefaults: (originalPath) => projectService.getEffectiveCodexDefaults(originalPath),
      }
    );
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** Test seam: clean slate between cases. */
  resetForTests(): void {
    this.stop();
    this.ledgerLock = Promise.resolve();
  }
}

export const promptScheduleService = new PromptScheduleService();
export { PromptScheduleService };
