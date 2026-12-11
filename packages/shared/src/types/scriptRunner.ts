// Story 54.3: Script-runner hub surface — the flat JSON shapes the hub REST
// endpoints return (runner-internal types stay server-side; only what the
// client renders crosses the wire).

import type { EngineProvider } from './sdk.js';
import type { DiskSpaceWait } from './diskSpace.js';
import type { RunnerAutoResumeCause } from './promptSchedule.js';

/** An auto-resume reservation booked for a stopped instance (Story 55.4) —
 * after a usage limit or a transient server error (`cause`, RU-15.2 v2 #29;
 * absent on reservations booked before the cause was recorded).
 * `scheduleId` cancels it, `fireAt` is epoch ms. */
export interface RunnerAutoResume {
  scheduleId: string;
  fireAt: number;
  cause?: RunnerAutoResumeCause;
}

/** A turn waiting in line for a server-wide runner turn slot (RU-14.1 v2
 * #13): `cap` is the concurrent-turn cap every slot of which is taken. */
export interface RunnerTurnSlotWait {
  cap: number;
}

/**
 * The permission level a script run works at. A run never waits for a tool
 * approval: Claude turns run in this mode, and Codex turns run with approval
 * policy `never` and the matching sandbox (`auto` → workspace-write,
 * `bypassPermissions` → danger-full-access). It is fixed at launch — taken
 * from the project's permission setting when that already is one of these,
 * otherwise picked by the person launching.
 */
export type RunnerRunLevel = 'auto' | 'bypassPermissions';
export const RUNNER_RUN_LEVELS: readonly RunnerRunLevel[] = ['auto', 'bypassPermissions'];
/** Launch refusal (HTTP 409): the project's permission setting would leave the
 * run waiting for approvals, so the launch must name a run level. */
export const RUNNER_RUN_LEVEL_REQUIRED = 'RUNNER_RUN_LEVEL_REQUIRED';

/** The six public states plus the pre-lifecycle 'created'. */
export type RunnerInstanceState =
  | 'created'
  | 'running'
  | 'paused'
  | 'error-paused'
  | 'awaiting-children'
  | 'completed'
  | 'aborted';

/** One instance row — state is the live runner state when a runner exists. */
export interface RunnerInstanceRow {
  instanceId: string;
  /** null = ad-hoc (unsaved) source. */
  scriptName: string | null;
  displayName: string;
  /** Who launched an unsaved script (e.g. "bmad-auto") — the base of its
   * "label #N" display name, which a launcher matches its own runs by.
   * Absent on saved scripts and on unlabeled ad-hoc runs. */
  label?: string;
  createdAt: string;
  state: RunnerInstanceState;
  stateReason?: string;
  /** The script's latest `api.log()` line — its self-reported progress. In a
   * LIST, present only for instances the server has run, resumed or opened
   * since it started; the detail with its tree carries it always (a detail
   * without the tree — the MCP status tool — is memory-only, like a list). */
  lastLog?: string;
  /** A requested pause still waits for the current turn to end, and this
   * instance's resume calls it off (the pause lands, then the run continues).
   * Absent under a stopped or stopping ancestor — that ancestor's resume
   * lifts the stop. */
  pausePending?: true;
  /** A pending pause was called off: it still lands when the current turn
   * ends and the instance resumes itself right after (ISSUE-161 follow-up). */
  resumeQueued?: true;
  /** The auto-resume reservation (Story 55.4) booked for this instance's
   * CURRENT stop. */
  autoResume?: RunnerAutoResume;
  /** A message a person sent into a conversation this instance was working
   * in holds it (Story 59.2): it stops at that step's end and only a
   * person's resume of THIS instance lifts it — a parent's resume or the
   * usage-limit auto-resume skips it. Non-terminal instances only. */
  interjectionHeld?: true;
  /** What holds it (Story 59.3): the latest interjection recorded since the
   * hold was last switched off. Present only with `interjectionHeld` and
   * when the checkpoint names the conversation — an unreadable checkpoint
   * shows as held with no cause (the generic wording). */
  interjection?: RunnerInterjectionCause;
  /** The instance holds its next turn because these volumes are below the
   * critical disk-space threshold (`diskSpaceCriticalGb`); it goes on by
   * itself once they clear it. Absent when not waiting. */
  waitingForDisk?: DiskSpaceWait[];
  /** The instance's next turn waits in line for a server-wide turn slot —
   * every one of the `cap` concurrent runner turns is taken by other turns;
   * it goes on by itself once one frees (RU-14.1 v2 #13). Absent when not
   * waiting. */
  waitingForTurnSlot?: RunnerTurnSlotWait;
  /** When the current stop began (ISO) — paused / error-paused only, absent
   * on a stop recorded before the time was kept. */
  stoppedAt?: string;
  /** When it ended (ISO) — completed / aborted only, absent when not recorded. */
  endedAt?: string;
  /** An ended ROOT the server will not delete yet — a member of its tree has
   * not ended, or the tree still holds a conversation or a lock (RU-15.2 v2
   * #19). A LIST marks it so the hub leaves it out of its deletes; absent on
   * a deletable root, on children and on a detail. */
  deleteBlocked?: true;
  /** Tree linkage — present on CHILD instances only. */
  parentInstanceId?: string;
  rootInstanceId?: string;
  depth?: number;
  /** A child started from a conversation its run holds — by a person there
   * or by the run's own agent (2026-10-09) — rather than by a script's
   * run() call: that conversation. It belongs to the run like any child. */
  originSessionId?: string;
}

/** A member a resume left stopped because an interjection holds it (59.2). */
export interface RunnerHeldMember {
  instanceId: string;
  displayName: string;
  /** What holds it (Story 59.3) — absent when unknown. */
  interjection?: RunnerInterjectionCause;
}

/** Who sent an interjecting message (Story 59.3 — ISSUE-166 detail 10). */
export type RunnerInterjectionBy = 'person' | 'agent' | 'schedule';

/** How it arrived: steered into the running turn, or queued behind it. */
export type RunnerInterjectionVia = 'direct' | 'queued';

/** The display source recorded with an interjection (Story 59.3) — an
 * optional field of the interjected-step / answer-invalidated records. */
export interface RunnerInterjectionSource {
  by: RunnerInterjectionBy;
  via: RunnerInterjectionVia;
  /** by 'agent': the conversation whose AI sent it. */
  callerSessionId?: string;
  /** by 'agent': that conversation's project when it is not the run's — its
   * title is read there. Absent = the run's project (a same-project caller, so
   * it follows the run across a move, or a record before RU-15.1 v2 #13). */
  callerProjectSlug?: string;
  /** by 'schedule': the scheduled prompt's head. */
  promptHead?: string;
}

/** The interjection a held instance shows (Story 59.3). `by`/`via` absent =
 * a record written before 59.3 (no cause information). Titles are resolved
 * for display and omitted when unknown. */
export interface RunnerInterjectionCause extends Partial<RunnerInterjectionSource> {
  /** The conversation the message reached. */
  sessionId: string;
  sessionTitle?: string;
  callerTitle?: string;
  /** The messages recorded as interjections since the hold went on, oldest
   * first. A queued message's id is its queue item's (`PromptChainItem.id`):
   * while one of them is still in the conversation's queue the stop waits on
   * it — the screen keeps "pausing" instead of asking for a resume
   * (RU-15.2 v2 #25). Absent when none is known. */
  causeIds?: string[];
}

/** POST …/resume answer: the resumed row, plus the members below it the
 * resume did not restart because an interjection holds them (59.2, AC13). */
export interface RunnerResumeResponse {
  instance: RunnerInstanceRow;
  skippedHeld: RunnerHeldMember[];
}

/** An instance whose on-disk record could not be read at restore (54.1). The
 * '(session-locks)' row stands for an unreadable lock table and has no
 * sessions to release. */
export interface RunnerRestoreFailureRow {
  instanceId: string;
  reason: string;
  sessionIds?: string[];
}

/** Script-execution support of this server (54.4 availability readout). */
export interface RunnerIsolationStatus {
  available: boolean;
  reason?: string;
}

export interface RunnerInstanceListResponse {
  instances: RunnerInstanceRow[];
  restoreFailures: RunnerRestoreFailureRow[];
  isolation: RunnerIsolationStatus;
}

/** An instance stopped by an error, in any project — one row of the
 * hammoc_runner_error_stops tool. */
export interface RunnerErrorStopRow {
  projectSlug: string;
  /** The project's folder name, as the project header shows it. */
  projectName: string;
  instanceId: string;
  displayName: string;
  stateReason?: string;
  /** When this stop began (epoch ms — the pause-episode identity): a later
   * stop of the same instance carries a new value. Absent when the record is
   * unreadable. */
  stoppedAt?: number;
  /** The auto-resume booked for this stop (Story 55.4). */
  autoResume?: RunnerAutoResume;
}

/** One run of the cross-project runs view (`GET /api/runner/runs` — Hami's
 * runs page, 2026-10-21): the instance row plus where it belongs. */
export interface RunnerRunRow extends RunnerInstanceRow {
  projectSlug: string;
  /** The project's folder name, as the project header shows it — the name a
   * screen shows when its project list does not have the project. Absent when
   * the root does not resolve, and from older servers (RU-03.2.2 v2 #29). */
  projectName?: string;
  /** A member's run (its tree root) by name — absent on a root, or when the
   * root is not in memory. */
  rootDisplayName?: string;
  /** Running rows: how many of the tree's stops are listed under `stopped`
   * (the tree may be waiting on them). Absent when none. */
  stoppedMembers?: number;
}

/**
 * Every project's runs in three groups. Trees whose root is a machine query
 * or a one-step conversation run are left out — what they did is
 * conversation news, as in Hami's unread list (Epic 63 decision 5).
 */
export interface RunnerRunsResponse {
  /** The stops a person resumes — paused / error-paused instances with no
   * stopped ancestor (that ancestor's resume covers them); errors first, the
   * newest stop first in each. */
  stopped: RunnerRunRow[];
  /** Run trees with a member executing (created / running) — one row each,
   * the root; the newest start first. */
  running: RunnerRunRow[];
  /** Roots that ended in the last 24 hours, the newest end first, capped. */
  ended: RunnerRunRow[];
  /** Ended roots of that window the cap left out. */
  endedOmitted: number;
}

/**
 * Execution-tree node — the dry-run node shape. A live instance's `child`
 * node carries only the link (`childInstanceId`); a dry run's carries the
 * child's subtree in `nodes` (dry-run children never become instances).
 * `order` is global across the tree; the branch hierarchy is the logical
 * `path` (`main`, `main.p0b1`, …).
 */
export type RunnerTraceNode =
  | {
      kind: 'session';
      order: number;
      path: string;
      seq: number;
      action: 'created' | 'loaded' | 'forked' | 'replayed';
      sessionId: string;
      /** The real conversation a fork was made from; absent on older traces. */
      parentSessionId?: string;
    }
  | { kind: 'session-saved'; order: number; name: string; sessionId: string }
  | {
      kind: 'call';
      order: number;
      path: string;
      seq: number;
      /** Prompt preview (live instances keep a bounded prefix). */
      prompt: string;
      promptTruncated?: boolean;
      status: 'completed' | 'failed';
      /** How the call was obtained (cache = replayed from the checkpoint — also
       * on a failed call whose recorded failure was replayed). */
      outcome?: 'cache' | 'fresh' | 'recovered-resend' | 'recovered-continue' | 'recovered-harvest';
      /** Response preview (live instances keep a bounded prefix). */
      response?: string;
      responseTruncated?: boolean;
      errorCode?: string;
      resends: number;
    }
  | {
      /** One `api.log()` line (bounded — the tree keeps the most recent ones). */
      kind: 'log';
      order: number;
      path: string;
      seq: number;
      message: string;
      messageTruncated?: boolean;
    }
  | {
      kind: 'child';
      order: number;
      path: string;
      seq: number;
      scriptName: string;
      args: unknown;
      childInstanceId: string;
      /** Dry run only — the child's own subtree. */
      nodes?: RunnerTraceNode[];
    };

/** A loop around an execution site: its header line and the iteration it is
 * on (1-based). `total` is known only for a for-of over an array and a
 * counted `for (let i = a; i < / <= b; i++)`. */
export interface RunnerExecLoop {
  line: number;
  count: number;
  total?: number;
}

/** Where a running script is, per live logical path (`main`, and each
 * parallel branch while it runs): the statement whose api call went out last
 * on that path (1-based lines of the source the container runs) and the
 * loops around it, outermost first — enclosing loops of the parent path
 * included. */
export interface RunnerExecSite {
  path: string;
  line: number;
  endLine: number;
  loops: RunnerExecLoop[];
}

/** A conversation used by this run or one of its descendant tasks. */
export interface RunnerSessionSummary {
  sessionId: string;
  /** User-assigned name, otherwise the first prompt. Empty when not known yet. */
  title: string;
  /** Task that acquired it (the live ledger takes precedence over the trace). */
  ownerInstanceId?: string;
  ownerDisplayName?: string;
  parentSessionId?: string;
  isStreaming: boolean;
  /** Waiting for a human approval or confirmation, not a background-task wait. */
  isWaiting: boolean;
  hasPendingQuestion: boolean;
  /** The running turn is the runner's own, not a person's (ISSUE-161 — people
   * talk in a held conversation freely; only this tells the two apart). */
  runnerTurn: boolean;
  /** Currently held by this run's tree; historical conversations can be unowned. */
  owned: boolean;
  provider?: EngineProvider;
}

export interface RunnerInstanceDetail {
  instance: RunnerInstanceRow;
  /** The current run's execution sites — present while a runner in this
   * process has seen the script call the api (memory only, reset when a
   * container starts running the script again). */
  executionSites?: RunnerExecSite[];
  /** Present once the instance completed. */
  finalValue?: unknown;
  hasFinalValue: boolean;
  invocationArgs?: unknown;
  /** Sessions the tree holds (ledger entries under the tree root). */
  ownedSessionIds: string[];
  children: RunnerInstanceRow[];
  /** All descendant tasks, linked by their actual parentInstanceId. */
  descendants?: RunnerInstanceRow[];
  /** Root to direct parent, excluding this instance. */
  ancestors?: RunnerInstanceRow[];
  sessions?: RunnerSessionSummary[];
  /** The conversation the run last took up — its own or one a task it
   * started took up later; kept after the run stops or ends. Absent before
   * it took one up, and without the trace. */
  lastSessionId?: string;
  trace: RunnerTraceNode[];
  /** false = nothing is recorded for the instance (no container has run for
   * it yet, it ran before trees were kept on disk, or its snapshot is
   * unreadable) — the next resume's replay rebuilds the tree. */
  traceAvailable: boolean;
}

/** Story 54.5: an instance's source pair — "original" is the source at
 * creation (meta initialSource), "current" the one the last start/resume
 * recorded (the checkpoint's last 'source' record; the original when none). */
export interface RunnerInstanceSource {
  originalSource: string;
  currentSource: string;
  modified: boolean;
  scriptName: string | null;
}

export type RunnerRunOutcome =
  | { status: 'completed'; value: unknown }
  | { status: 'paused' }
  | { status: 'error-paused'; reason: string }
  | { status: 'aborted' };

export interface RunnerDryRunResult {
  outcome: RunnerRunOutcome;
  trace: RunnerTraceNode[];
}

export type RunnerScriptParamType = 'string' | 'number' | 'boolean' | 'json';

export interface RunnerScriptParamDecl {
  type: RunnerScriptParamType;
  description?: string;
  required?: boolean;
  default?: unknown;
}

/** A declaration parse — `paramsError` = the header is malformed (runs anyway). */
export type RunnerScriptParamsParse =
  | { params: Record<string, RunnerScriptParamDecl> }
  | { paramsError: string };

/** `version` = the content's version token (size + hash, RU-15.1 v2 #3): sent
 * back as `expectedVersion`, it refuses a save over a write that kept the mtime. */
export type RunnerScriptEntry = { name: string; size: number; mtime: string; version: string } & RunnerScriptParamsParse;

export type RunnerScriptRead = { name: string; source: string; mtime: string; version: string } & RunnerScriptParamsParse;

/** What a create / update answers — the saved file's mtime and content version. */
export interface RunnerScriptSaved {
  mtime: string;
  version: string;
}

/** Create / dry-run input — exactly one of scriptName / source. */
export type RunnerLaunchRequest =
  | { scriptName: string; source?: never; args?: unknown }
  | { source: string; scriptName?: never; args?: unknown };

/** An unfinished instance built from a deleted script — notice, not a veto. */
export interface RunnerAffectedInstance {
  instanceId: string;
  displayName: string;
  state: RunnerInstanceState;
  parentInstanceId?: string;
  rootInstanceId?: string;
}
