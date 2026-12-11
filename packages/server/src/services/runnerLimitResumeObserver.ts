/**
 * Story 55.4: the runner-instance limit observation rider — the machinery that
 * turns an OBSERVED error-pause transition into (at most) one 50.3 judgment
 * call, per instance.
 *
 * ## Where it sits, and why
 *
 * The runner itself is untouched (`services/scriptRunner/` — hard constraint 1):
 * this service rides the state-persistence chokepoint notification in
 * websocket.ts (the 53.2/53.3/54.3/55.1 consumers' seat — one added line) and,
 * like `runnerWatchService`, reads the project's instance list from the shared
 * registry to identify transitions itself, because the notification only
 * carries the projectSlug. It never imports the socket layer.
 *
 * ## Classification — positive identification only, fail-closed (AC5)
 *
 * A runner instance can mix engines across sessions (55.3), so there is no
 * single "instance provider"; the failed TURN's engine is identified from the
 * error-pause reason string. The reason shapes are the product adapter's own
 * envelopes (measured, Story 55.4):
 *  - Claude resume path: `…engine turn ended in an API error: <notice>` — the
 *    notice is the stream handler's synthetic API-error text ("You've hit your
 *    session limit · resets 5pm (Asia/Seoul)" family, or the `API error:
 *    <code>` fallback when the frame carried no text).
 *  - Claude spawn path (a session's FIRST prompt — every turn of a
 *    one-prompt-per-session script): `…spawned turn ended in an API error:
 *    <notice>` — the transcript harvest's apiError, the same notice text (its
 *    no-text fallback is the bare literal `API error`, which classifies as
 *    unknown — a code-less failure stays fail-closed).
 *  - Codex path: `…codex turn ended in an API error: <content>` — passed to the
 *    50.3 ladder as provider 'codex' so its AC10 guard records the explicit
 *    `not-eligible-codex` decision (never a ghost reservation).
 * Anything else (script errors, budget kills, CLI-engine throws without the
 * envelope, unrecognized notices such as billing errors) is UNKNOWN → no
 * judgment call at all: no reservation — the error-pause is loud through the
 * existing surfaces (hub list/detail, runner watch reports) and the run's own
 * error-pause notice (RU-13.3 v2 #6 — notification matrix N-12). Guessing wrong would book an unattended resume at a wrong moment,
 * which 50.3 calls the worst outcome.
 *
 * ## Streak reset — measured progress only (50.3 discipline)
 *
 * The transient retry streak is per instanceId and resets ONLY on an observed
 * instance COMPLETION (`noteTurnSuccess('runner', instanceId)`) — a measurable
 * progress fact. A resume acceptance, a running observation or wall-clock time
 * never reset it: a long outage is indistinguishable from a long healthy run
 * by clock alone (the 50.3 rule verbatim). Transition dedupe here is a
 * convenience (one judgment per error-pause EPISODE); the 50.3 duplicate guard
 * (one live reservation per target) remains the final defense.
 */

import type { RunnerInstanceState } from '@hammoc/shared';
import {
  limitAutoResumeService,
  type LimitAutoResumeSignal,
  type LimitAutoResumeDecision,
} from './limitAutoResumeService.js';
import { projectService } from './projectService.js';
import { promptScheduleService } from './promptScheduleService.js';
import {
  notificationService,
  type RunnerErrorPauseNotificationInput,
  type RunnerFinishedNotificationInput,
} from './notificationService.js';
import { sharedScriptRunnerRegistry } from './scriptRunner/scriptRunnerRegistry.js';
import { SCRIPT_RUNNER_ERRORS } from './scriptRunner/errors.js';
import { PROCESS_EXIT_REASON } from './scriptRunner/stateModel.js';
import { isMachineQueryRoot } from './runnerRunsView.js';
import { sharedSessionOwnershipLedger, type SessionOwnershipLedger } from './scriptRunner/sessionOwnership.js';
import { parseResetPhrase } from '../utils/limitResetTime.js';
import { createLogger } from '../utils/logger.js';
import { projectSlugKey } from '../utils/claudeProjectSlug.js';

const log = createLogger('runnerLimitResumeObserver');

/** The Claude product adapter's engine-failure envelopes (productEngine,
 * measured): resume path and spawn path (a session's first prompt) wrap the
 * same notice in different prefixes — both are Claude-positive identification. */
const CLAUDE_API_ERROR_MARKERS = [
  'engine turn ended in an API error: ',
  'spawned turn ended in an API error: ',
] as const;
/** The Codex product adapter's engine-failure envelope (productEngine, measured). */
const CODEX_API_ERROR_MARKER = 'codex turn ended in an API error: ';

export type RunnerErrorPauseClassification =
  | { kind: 'usage-limit' | 'transient'; notice: string }
  | { kind: 'codex' }
  | { kind: 'unknown' };

/**
 * Classify an error-pause reason string. Exported for the unit suite — pure.
 * Positive identification only; anything ambiguous is 'unknown' (fail-closed).
 */
export function classifyRunnerErrorPause(
  reason: string | undefined,
  now: number = Date.now(),
): RunnerErrorPauseClassification {
  if (!reason) return { kind: 'unknown' };
  if (reason.includes(CODEX_API_ERROR_MARKER)) return { kind: 'codex' };
  const marker = CLAUDE_API_ERROR_MARKERS.find((m) => reason.includes(m));
  if (marker === undefined) return { kind: 'unknown' }; // engine unidentifiable — fail-closed
  const notice = reason.slice(reason.indexOf(marker) + marker.length).trim();

  // The stream handler's no-text fallback form, `API error: <code>` — one code token,
  // judged before the framing rules: rate_limit is the usage limit, overloaded the 529
  // family, and every other code (billing_error, authentication_failed, …) does not heal
  // with time (RU-13.3 v2 #5 — the chat path's rule). The CLI framing below ("API Error:",
  // capital E) shares the prefix up to case, and read the whole family as transient.
  const fallbackCode = /^API error: ([a-z_]+)$/.exec(notice)?.[1];
  if (fallbackCode === 'rate_limit') return { kind: 'usage-limit', notice };
  if (fallbackCode === 'overloaded') return { kind: 'transient', notice };
  if (fallbackCode !== undefined) return { kind: 'unknown' };

  // The CLI transient framing (classifyLimitNotice's rule) and the 529 family.
  if (/^\s*API Error:/i.test(notice)) return { kind: 'transient', notice };
  if (/\boverloaded\b|\b529\b/i.test(notice)) return { kind: 'transient', notice };

  // Usage-limit phrasings ("You've hit your session limit · resets 5pm …"
  // family) — a parsable resets-phrase alone is also positive evidence.
  if (/you've hit|usage limit|session limit|weekly limit|rate limit/i.test(notice)) {
    return { kind: 'usage-limit', notice };
  }
  if (parseResetPhrase(notice, now) !== null) return { kind: 'usage-limit', notice };

  return { kind: 'unknown' }; // billing errors etc. — do not heal with time
}

/**
 * RU-13.3 v2 #32: the one conversation a tree root holds itself. The ledger files a tree's
 * sessions under its root; the member that took each one tells the root's own conversation
 * from one a script it started holds. None or several → undefined.
 */
export function soleHeldConversation(ledger: SessionOwnershipLedger, instanceId: string): string | undefined {
  const held = ledger
    .sessionsOwnedBy(instanceId)
    .filter((sessionId) => ledger.ownerOf(sessionId)?.memberInstanceId === instanceId);
  return held.length === 1 ? held[0] : undefined;
}

/** Injection seam (50.3/55.1 discipline): tests fake every dep. */
export interface RunnerLimitResumeObserverDeps {
  listInstances(projectSlug: string): Array<{
    instanceId: string;
    state: RunnerInstanceState;
    stateReason?: string;
    /** The run's name as people see it (the notices name it). */
    displayName?: string;
    /** Present on a tree's child instances only. */
    parentInstanceId?: string;
    /** Story 63.2 one-step conversation run (session start, board card, methodology
     * action, fork) — the run is that one conversation's turns. */
    conversationRun?: true;
    /** Story 58.2 machine query (`hammoc_project_ask`) — present only when true. */
    unattended?: true;
  }>;
  /** RU-13.3 v2 #32: the one conversation this instance itself holds right now (not one a
   * script it started holds for its tree), or undefined when it holds none or several.
   * Read inside the synchronous scan — the run's end releases its conversations right
   * after the state write that triggered it. Optional so older test fakes keep compiling. */
  heldConversation?(instanceId: string): string | undefined;
  resolveProject(projectSlug: string): Promise<{ originalPath: string } | null>;
  trigger(signal: LimitAutoResumeSignal): Promise<LimitAutoResumeDecision>;
  noteSuccess(kind: 'runner', instanceId: string): void;
  /** RU-13.3 v2 #40: these runs ended (finished, stopped) or left the list — end their resume
   * reservations (`cancelled`, nothing told). Never throws. Optional so older test fakes keep compiling. */
  endResumeReservations?(projectSlug: string, instanceIds: string[]): void;
  /** RU-13.3 v2 #6 (notification matrix N-11·N-12): the run-level notices. Optional so
   * older test fakes keep compiling. */
  notify?: {
    runFinished(input: RunnerFinishedNotificationInput): Promise<void>;
    runErrorPaused(input: RunnerErrorPauseNotificationInput): Promise<void>;
  };
  now?: () => number;
}

export class RunnerLimitResumeObserver {
  /** Last observed state per `${projectSlug}:${instanceId}` — the transition dedupe. */
  private readonly lastStates = new Map<string, RunnerInstanceState>();

  constructor(private readonly deps: RunnerLimitResumeObserverDeps) {}

  /**
   * The chokepoint consumer (one line in websocket.ts). Synchronous transition
   * scan; the judgment call is fire-and-forget async. Never throws.
   */
  evaluateProject(projectSlug: string): void {
    try {
      const rows = this.deps.listInstances(projectSlug);
      const seen = new Set<string>();
      // RU-13.3 v2 #40: runs this scan saw end or vanish. Only a transition this process saw —
      // an ended run stays in the list and is re-read on every scan (its dedupe entry is
      // dropped), so a first sighting is no news; the firing's own check ends what a restart hid.
      const over: string[] = [];
      for (const row of rows) {
        const key = `${projectSlug}:${row.instanceId}`;
        seen.add(key);
        const prev = this.lastStates.get(key);
        if (row.state === prev) continue;
        this.lastStates.set(key, row.state);
        if (row.state === 'completed') {
          // The ONE streak-reset signal: observed completion (measured progress).
          this.deps.noteSuccess('runner', row.instanceId);
          this.lastStates.delete(key); // terminal — no further transitions
          if (prev !== undefined) over.push(row.instanceId);
          // RU-13.3 v2 #6 (N-11): once per run — a tree's root, the run a person started —
          // and only on a transition this process saw (a first sighting after a restart is
          // an old ending, not news).
          if (prev !== undefined && !row.parentInstanceId && !isMachineQueryRoot(row)) {
            const sessionId = this.conversationOf(row);
            this.notify('runFinished', {
              projectSlug,
              instanceId: row.instanceId,
              runName: row.displayName ?? row.instanceId,
              ...(sessionId ? { sessionId } : {}),
            });
          }
          continue;
        }
        if (row.state === 'aborted') {
          this.lastStates.delete(key); // terminal; the streak entry is moot (no reset — not a success)
          if (prev !== undefined) over.push(row.instanceId);
          continue;
        }
        if (row.state === 'error-paused' && prev !== 'error-paused') {
          // RU-13.3 v2 verify13 #32·#32-a: a machine query's stop is its caller's — the
          // tool ends the run within a poll and hands the caller the error, so there is
          // nothing for a person to lift and nothing for an auto-resume to resume.
          if (isMachineQueryRoot(row)) {
            log.info(`machine query ${row.instanceId} error-paused — left to its caller (no notice, no auto-resume judgment)`);
            continue;
          }
          this.onErrorPaused(projectSlug, row.instanceId, row.stateReason, prev !== undefined ? (row.displayName ?? row.instanceId) : undefined, this.conversationOf(row));
        }
      }
      // Instances gone from the list (deleted) — drop their dedupe entries.
      for (const key of this.lastStates.keys()) {
        if (key.startsWith(`${projectSlug}:`) && !seen.has(key)) {
          this.lastStates.delete(key);
          over.push(key.slice(projectSlug.length + 1));
        }
      }
      if (over.length > 0) this.deps.endResumeReservations?.(projectSlug, over);
    } catch (err) {
      log.warn(`evaluateProject(${projectSlug}) failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Story BS-35 (AC14): a project was relocated — carry its transition dedupe over to the
   * new slug, or the first evaluation under the new slug would read every error-paused
   * instance as a fresh transition and book its auto-resume again.
   */
  relocateProject(fromSlug: string, toSlug: string): void {
    const fromKey = projectSlugKey(fromSlug);
    for (const [key, state] of [...this.lastStates]) {
      const sep = key.lastIndexOf(':');
      if (projectSlugKey(key.slice(0, sep)) !== fromKey) continue;
      this.lastStates.delete(key);
      this.lastStates.set(`${toSlug}:${key.slice(sep + 1)}`, state);
    }
  }

  /**
   * RU-13.3 v2 #32 (matrix N-18, owner answer ⓑ): a tree root's one-step conversation run
   * is that conversation's work — its run notices link the conversation. Any other run (a
   * script, a methodology loop), or a conversation run that never got its conversation,
   * keeps the hub / instance link.
   */
  private conversationOf(row: { instanceId: string; parentInstanceId?: string; conversationRun?: true }): string | undefined {
    if (row.parentInstanceId || row.conversationRun !== true) return undefined;
    return this.deps.heldConversation?.(row.instanceId);
  }

  /**
   * `noticeName`: the run's name when this process saw the transition happen (a first
   * sighting after a restart is not news) — the error-pause notice goes out with it.
   * `sessionId`: the conversation a one-step conversation run holds (#32).
   */
  private onErrorPaused(projectSlug: string, instanceId: string, stateReason: string | undefined, noticeName?: string, sessionId?: string): void {
    const now = this.deps.now ? this.deps.now() : Date.now();
    const classified = classifyRunnerErrorPause(stateReason, now);
    // RU-13.3 v2 #6 (N-12): a stop no auto-resume will lift waits for a person — tell them.
    // An unclassifiable reason (script error, budget, billing …) is never auto-resumed, nor
    // is a Codex turn's API error (50.3 AC10); a Claude limit or transient error gets the
    // auto-resume's own notice instead (N-08). A stop its conversation made (Stop, a refused
    // approval card, hammoc_session_stop) is no error and whoever stopped it knows — no
    // notice, as the chat path sends none (RU-15.2 v2 #14, RU-01.2.1 #42).
    const turnStopped = stateReason?.startsWith(`${SCRIPT_RUNNER_ERRORS.TURN_STOPPED}:`) === true;
    // RU-02 v2 verify12 신규-B: the server's exit cut the run short (a turn its shutdown's engine
    // close ended) — the person restarted or stopped the server; the restart's restore of the
    // same stop sends no notice either.
    const processExit = stateReason === PROCESS_EXIT_REASON;
    if (noticeName !== undefined && !turnStopped && !processExit && (classified.kind === 'unknown' || classified.kind === 'codex')) {
      this.notify('runErrorPaused', {
        projectSlug,
        instanceId,
        runName: noticeName,
        ...(stateReason ? { reason: stateReason } : {}),
        ...(sessionId ? { sessionId } : {}),
      });
    }
    if (classified.kind === 'unknown') {
      // Fail-closed: no reservation — the error-pause is also loud via the hub/watch
      // surfaces (AC5, 50.3 AC4-shaped).
      log.info(`instance ${instanceId} error-paused with an unclassifiable reason — no auto-resume judgment`);
      return;
    }
    void (async () => {
      const info = await this.deps.resolveProject(projectSlug);
      if (!info) {
        log.warn(`instance ${instanceId} error-paused but project ${projectSlug} is unresolved — no judgment`);
        return;
      }
      const signal: LimitAutoResumeSignal =
        classified.kind === 'codex'
          ? {
              // Provider guard territory (50.3 AC10): records not-eligible-codex.
              kind: 'runner',
              provider: 'codex',
              projectSlug,
              workingDirectory: info.originalPath,
              instanceId,
              noticeText: stateReason ?? '',
            }
          : {
              kind: 'runner',
              provider: 'claude',
              projectSlug,
              workingDirectory: info.originalPath,
              instanceId,
              noticeText: classified.notice,
              errorKind: classified.kind,
            };
      const decision = await this.deps.trigger(signal);
      log.info(`auto-resume judgment for instance ${instanceId}: ${decision.outcome}`);
    })().catch((err) => {
      log.warn(`auto-resume judgment failed for instance ${instanceId}: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /** Best-effort, never holds up the scan. */
  private notify(kind: 'runFinished', input: RunnerFinishedNotificationInput): void;
  private notify(kind: 'runErrorPaused', input: RunnerErrorPauseNotificationInput): void;
  private notify(kind: 'runFinished' | 'runErrorPaused', input: RunnerFinishedNotificationInput & RunnerErrorPauseNotificationInput): void {
    const send = this.deps.notify?.[kind];
    if (!send) return;
    void send(input).catch((err) => log.warn(`${kind} notice failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  /** Test seam: clean slate between cases. */
  resetForTests(): void {
    this.lastStates.clear();
  }
}

/** The product observer over the shared registry (live runner state wins). */
export const runnerLimitResumeObserver = new RunnerLimitResumeObserver({
  listInstances: (projectSlug) => sharedScriptRunnerRegistry.list(projectSlug),
  resolveProject: (projectSlug) => projectService.resolveProjectInfo(projectSlug),
  trigger: (signal) => limitAutoResumeService.maybeScheduleAutoResume(signal),
  noteSuccess: (kind, instanceId) => limitAutoResumeService.noteTurnSuccess(kind, instanceId),
  endResumeReservations: (projectSlug, instanceIds) => {
    void promptScheduleService.cancelForDeletedTarget({ projectSlug, instanceIds });
  },
  heldConversation: (instanceId) => soleHeldConversation(sharedSessionOwnershipLedger, instanceId),
  notify: {
    runFinished: (input) => notificationService.notifyRunnerFinished(input),
    runErrorPaused: (input) => notificationService.notifyRunnerErrorPause(input),
  },
});
