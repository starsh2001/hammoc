/**
 * Script-runner hub service (Story 54.3) — the ONE place the hub REST surface
 * operates the runner (SM Decision 2), kept OUTSIDE services/scriptRunner/:
 * this module imports the registry, the asset service and the product
 * wiring; the runner only ever receives the engine and trace sinks it hands
 * over.
 *
 *  · product engine (SM Decision 5): one ProductScriptEngine per project,
 *    built after the project root is secured through ensureRunnerProjectRoot
 *    (54.2's mandatory path — the saved-script resolver reads that root);
 *  · execution tree (SM Decision 3): the registry's trace sink provider feeds
 *    the RunnerTraceStore by instance id;
 *  · list broadcast (SM Decision 4): `runner:instances-change` rides the
 *    state-persistence chokepoint (websocket.ts) plus the three list changes
 *    that do not pass it — creation, deletion, restore-failure lock
 *    release — fired here through an injected emitter;
 *  · progress push: every change an instance's trace sink sees (a tree node,
 *    a log line, a new execution position) fires `runner:instance-progress`
 *    for that instance, at most once per RUNNER_PROGRESS_THROTTLE_MS — the
 *    open views refetch on it instead of polling;
 *  · retention (owner decision 2026-10-02, replacing ⑵'s 50-tree cap): ended
 *    trees stay until the user deletes them — no automatic cleanup. Deleting
 *    the project deletes them too (ISSUE-162).
 */
import type {
  PermissionMode,
  RunnerDryRunResult,
  RunnerErrorStopRow,
  RunnerInstanceDetail,
  RunnerInstanceListResponse,
  RunnerInstanceSource,
  RunnerInstanceRow,
  RunnerScriptEntry,
  RunnerScriptRead,
  RunnerScriptSaved,
  RunnerTraceNode,
  RunnerAffectedInstance,
  RunnerAutoResumeCause,
  RunnerHeldMember,
  RunnerInterjectionCause,
  RunnerInterjectionSource,
  RunnerRunLevel,
  RunnerRunRow,
  RunnerRunsResponse,
  RunnerSessionSummary,
  SessionGroupMembership,
} from '@hammoc/shared';
import { RUNNER_RUN_LEVEL_REQUIRED, projectFolderName } from '@hammoc/shared';
import { classifyRuns, countRuns, isMachineQueryRoot, runTopFinder } from './runnerRunsView.js';
import { createLogger } from '../utils/logger.js';
import type { ExpectedVersion } from '../utils/contentVersion.js';
import { RunnerTraceStore, TRACE_PROMPT_PREVIEW_CHARS, TRACE_RESPONSE_PREVIEW_CHARS } from './runnerTraceStore.js';
import {
  deleteScript,
  listScripts,
  readScript,
  saveScript,
  type ScriptParams,
} from './scriptAssetService.js';
import { ensureRunnerProjectRoot, forgetRunnerProjectRoot, listRestoreFailures, type RestoreFailureView } from './scriptRunnerProductWiring.js';
import { CheckpointStore, type InstanceMeta } from './scriptRunner/checkpointStore.js';
import { dryRunScript, type DryRunTraceNode } from './scriptRunner/dryRun.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from './scriptRunner/errors.js';
import {
  interjectionStateOf,
  runnerFirstPromptOn,
  type HeldInterjection,
  type InterjectionOutcome,
  type ScriptRunner,
} from './scriptRunner/hostRunner.js';
import { getScriptIsolationStatus } from './scriptRunner/isolationAvailability.js';
import { getInstanceDir } from './scriptRunner/paths.js';
import { ProductScriptEngine } from './scriptRunner/productEngine.js';
import { isTerminal } from './scriptRunner/stateModel.js';
import {
  sharedScriptRunnerRegistry,
  type InstanceDescriptor,
  type ScriptRunnerRegistry,
} from './scriptRunner/scriptRunnerRegistry.js';
import { sharedSessionOwnershipLedger, type SessionOwnershipLedger } from './scriptRunner/sessionOwnership.js';
import type { ScriptEngine, TraceSink } from './scriptRunner/types.js';
import { projectService } from './projectService.js';
import { sessionService } from './sessionService.js';
import { projectSlugKey } from '../utils/claudeProjectSlug.js';
import { runnerInstanceEpisode } from '../utils/runnerEpisode.js';
import { whereMovesMayHaveTakenSlug } from '../utils/slugRecordAside.js';
import { relocationGate } from './projectRelocationGate.js';
import { notificationService, type NotifyVerdict, type RunnerInterjectionPauseNotificationInput } from './notificationService.js';

const log = createLogger('scriptRunnerHub');

/** Progress push rate per instance: the first change is sent at once, the
 * rest of a burst (a loop of fast calls or log lines) collapses into one
 * trailing send per window. A script waiting on a model turn sends nothing. */
export const RUNNER_PROGRESS_THROTTLE_MS = 500;

/** Hub dry-run cap — mock turns answer instantly, so a legitimate preview
 * ends in seconds; the HTTP request must not hang for the default 2 minutes. */
const HUB_DRY_RUN_TIMEOUT_MS = 30_000;

/** Hub-local error codes (the controller maps them — no shared code added). */
export const HUB_ERRORS = {
  PROJECT_NOT_FOUND: 'PROJECT_NOT_FOUND',
  INSTANCE_NOT_FOUND: 'RUNNER_INSTANCE_NOT_FOUND',
  INVALID_ARGS: 'RUNNER_INVALID_ARGS',
  INVALID_LABEL: 'RUNNER_INVALID_LABEL',
  /** A run started from a held conversation joins the holder's tree, which
   * lives in the holder's project — another project cannot host it. */
  CHILD_PROJECT_MISMATCH: 'RUNNER_CHILD_PROJECT_MISMATCH',
  /** Story BS-35 (AC10): the project is being relocated — no run may start or resume. */
  PROJECT_RELOCATING: 'PROJECT_RELOCATING',
  /** A person's launch whose project permission would leave the run waiting for
   * approvals, without a picked run level (the client asks, then retries). */
  RUN_LEVEL_REQUIRED: RUNNER_RUN_LEVEL_REQUIRED,
  /** SR-B v2 #22: a confirmed resume named a stop that is no longer the
   * instance's current one — nothing was resumed (the card asks again).
   * Raised only for a caller that passes `expectedStop`. */
  STOP_CHANGED: 'RUNNER_STOP_CHANGED',
} as const;

export class HubError extends Error {
  constructor(
    readonly code: (typeof HUB_ERRORS)[keyof typeof HUB_ERRORS],
    message: string,
    /** Machine-readable facts for the client (e.g. RUN_LEVEL_REQUIRED's current mode). */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'HubError';
  }
}

export type LaunchInput = (
  | { scriptName: string; args?: unknown; label?: never }
  | {
      source: string;
      args?: unknown;
      /** Display base of this unsaved run ("bmad-auto #N"; absent = "ad-hoc #N")
       * — create only, checked by launchLabel. A saved script is named by its
       * file; a dry run names nothing. */
      label?: string;
    }
) & {
  /** Permission ceiling for the instance's Claude turns (2026-10 unattended-
   * mode change): set by MCP-originated spawns to the CALLING session's mode
   * — never model-settable directly. Persisted in instance meta; children
   * inherit it. A screen launch sets it to the run level the person confirmed
   * (scriptRunnerController); absent = no ceiling. */
  permissionModeCeiling?: PermissionMode;
  /** Story 58.2 unattended instance: approval/question requests on its turns
   * are auto-denied instead of parked. Set ONLY by hammoc_project_ask — the
   * REST launch schema and the spawn/dry_run tools never carry it. Persisted
   * in meta; children inherit it. dryRun ignores it (mock answers park nothing). */
  unattended?: true;
  /** Story 63.2 one-step conversation run: set ONLY by launchConversationRun
   * (hammoc_session_start and the three sharing its body). Persisted in meta
   * as a ROOT's flag — adopt() ignores it, a joined run is the tree's work. */
  conversationRun?: true;
  /** Run level — the run never waits for a tool approval. A person's launch
   * names it after confirming (resolveLaunchRunLevel), an MCP spawn takes the
   * caller's level or the one picked on its approval card. Persisted in
   * meta; children inherit it. Absent only on hammoc_project_ask's
   * unattended query, which denies every request anyway. */
  runLevel?: RunnerRunLevel;
};

const isPlainObject = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Who resumes (Story 59.1, SM Decision 5): only a person's resume lifts
 * an interjection hold; the usage-limit auto-resume never does, nor does an
 * agent's Hammoc tool call (Story 61.8 — `'agent'`). */
export type RunnerResumeOrigin = 'human' | 'auto-resume' | 'agent';

/** A member a resume left stopped because an interjection holds it. */
export type { RunnerHeldMember };

/** A resume's outcome inside the server: the row the REST answer carries,
 * plus the held members it left behind (59.2 shows them, 59.3 notifies). */
export interface RunnerResumeResult {
  row: RunnerInstanceRow;
  skippedHeld: RunnerHeldMember[];
}

/** Longest label an unsaved run may carry — it shows in lists, chips and banners. */
export const RUNNER_LABEL_MAX_LENGTH = 64;

/** The launch's display label, trimmed — refused before any instance exists
 * when blank, too long, or not a single line. One rule for every launcher
 * (REST, MCP spawn, project ask). */
function launchLabel(input: LaunchInput): string | undefined {
  if ('scriptName' in input || input.label === undefined) return undefined;
  const label = input.label.trim();
  if (!label) throw new HubError(HUB_ERRORS.INVALID_LABEL, 'label is empty', { reason: 'label-empty' });
  if (label.length > RUNNER_LABEL_MAX_LENGTH) {
    throw new HubError(HUB_ERRORS.INVALID_LABEL, `label is longer than ${RUNNER_LABEL_MAX_LENGTH} characters`, {
      reason: 'label-too-long',
      max: RUNNER_LABEL_MAX_LENGTH,
    });
  }
  if (/\p{Cc}/u.test(label)) throw new HubError(HUB_ERRORS.INVALID_LABEL, 'label must be a single line', { reason: 'label-multiline' });
  return label;
}

/** A run launched from a held conversation joins the holder's tree — so only in its project. */
function assertHolderProject(holderSlug: string, projectSlug: string): void {
  if (projectSlugKey(holderSlug) !== projectSlugKey(projectSlug)) {
    throw new HubError(
      HUB_ERRORS.CHILD_PROJECT_MISMATCH,
      `this conversation is held by a run of project ${holderSlug} — a run started from it joins that run, so it cannot be launched in project ${projectSlug}`,
    );
  }
}

/** A launch from a conversation whose lock has no instance behind it — a
 * restore casualty's kept lock (RU-15.1 v2 #5, owner decision 2026-10-27):
 * no run can take a member there, and an ordinary run would slip into the
 * conversation the lock still guards, so the launch is refused with the lock
 * named until a person releases it. */
function restoreCasualtyLock(instanceId: string): ScriptRunnerError {
  return new ScriptRunnerError(
    SCRIPT_RUNNER_ERRORS.INVALID_STATE,
    `this conversation is locked by run ${instanceId}, which could not be restored after a restart — release that restore failure's locks, then try again`,
  );
}

export interface HubDeps {
  registry: ScriptRunnerRegistry;
  ledger: SessionOwnershipLedger;
  traceStore: RunnerTraceStore;
  /** Project root; undefined = unknown project. */
  resolveProjectRoot(projectSlug: string): Promise<string | undefined>;
  makeEngine(projectSlug: string, projectRoot: string): ScriptEngine;
  listRestoreFailures(projectSlug: string): RestoreFailureView[];
  /** Batched names/index metadata; absent in isolated runner tests. */
  readSessionMetadata?(
    projectSlug: string, projectRoot: string, sessionIds: readonly string[],
  ): Promise<Map<string, { title: string; provider?: RunnerSessionSummary['provider'] }>>;
  /** Every slug journaled moves may have taken a project slug to (none = not
   * moved) — asked only for an interjection's calling project whose root no
   * longer resolves (RU-15.1 v2 #13); absent = such a caller goes untitled. */
  followMovedProject?(projectSlug: string): Promise<readonly string[]>;
  /** Checkpoint root override (tests) — meta reads go where the registry writes. */
  rootOverride?: string;
  /** Clock of the project-root verdicts' recheck (tests) — absent = Date.now. */
  now?(): number;
  /** The "stopped by an interjection" notice (Story 59.3) — absent = the
   * product notification service. */
  notifier?: {
    /** The judgment with its reason — the log names why a notice was held back. */
    notifyVerdict(viewerCount: number): NotifyVerdict;
    runnerInterjectionPause(input: RunnerInterjectionPauseNotificationInput): Promise<void>;
  };
}

/** Display cause of a held member (Story 59.3) — titles resolved separately. */
function causeOf(held: HeldInterjection): RunnerInterjectionCause {
  return {
    sessionId: held.sessionId,
    ...(held.source ?? {}),
    ...(held.causeIds.length > 0 ? { causeIds: [...held.causeIds] } : {}),
  };
}

/**
 * Check invocation args against a saved script's declaration BEFORE the
 * instance exists (contract asset policy ⑶ — the runner never enforces
 * declarations). Returns the args with declared defaults filled in.
 */
export function validateInvocationArgs(params: ScriptParams, args: unknown): Record<string, unknown> {
  if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
    throw new HubError(HUB_ERRORS.INVALID_ARGS, 'arguments must be a JSON object', { reason: 'args-not-object' });
  }
  const given = (args ?? {}) as Record<string, unknown>;
  const unknown = Object.keys(given).find((name) => !Object.prototype.hasOwnProperty.call(params, name));
  if (unknown !== undefined) {
    throw new HubError(HUB_ERRORS.INVALID_ARGS, `unknown parameter ${JSON.stringify(unknown)}`, {
      reason: 'unknown-parameter',
      name: unknown,
    });
  }
  const out: Record<string, unknown> = { ...given };
  for (const [name, decl] of Object.entries(params)) {
    // OWN properties only (RU-15 2회차 #3): the declaration grammar admits
    // JS built-in names (`toString`, `constructor`, `__proto__` — contract
    // ⑶ identifier rule), so a bare `given[name]` read inherited functions
    // as "provided values", flipping the default/required judgment.
    const value = Object.prototype.hasOwnProperty.call(given, name) ? given[name] : undefined;
    if (value === undefined) {
      // defineProperty, not assignment — `out['__proto__'] = …` would hit
      // the prototype setter instead of creating the parameter.
      if (decl.default !== undefined) {
        Object.defineProperty(out, name, { value: decl.default, enumerable: true, writable: true, configurable: true });
      } else if (decl.required) {
        throw new HubError(HUB_ERRORS.INVALID_ARGS, `missing required parameter ${JSON.stringify(name)}`, {
          reason: 'missing-parameter',
          name,
        });
      }
      continue;
    }
    if (decl.type !== 'json' && typeof value !== decl.type) {
      throw new HubError(HUB_ERRORS.INVALID_ARGS, `parameter ${JSON.stringify(name)} must be a ${decl.type}`, {
        reason: 'parameter-type',
        name,
        type: decl.type,
      });
    }
  }
  return out;
}

function toRow(d: InstanceDescriptor): RunnerInstanceRow {
  return {
    instanceId: d.instanceId,
    scriptName: d.scriptName,
    displayName: d.displayName,
    ...(d.label !== undefined ? { label: d.label } : {}),
    createdAt: d.createdAt,
    state: d.state,
    ...(d.stateReason !== undefined ? { stateReason: d.stateReason } : {}),
    ...(d.parentInstanceId !== undefined ? { parentInstanceId: d.parentInstanceId } : {}),
    ...(d.rootInstanceId !== undefined ? { rootInstanceId: d.rootInstanceId } : {}),
    ...(d.depth !== undefined ? { depth: d.depth } : {}),
    ...(d.originSessionId !== undefined ? { originSessionId: d.originSessionId } : {}),
    ...(d.stoppedAt !== undefined ? { stoppedAt: d.stoppedAt } : {}),
    ...(d.endedAt !== undefined ? { endedAt: d.endedAt } : {}),
  };
}

function toTraceNodes(nodes: DryRunTraceNode[]): RunnerTraceNode[] {
  return nodes.map((node) => {
    if (node.kind === 'child') return { ...node, nodes: toTraceNodes(node.nodes) };
    if (node.kind !== 'call') return node;
    // Same bounded previews as the live trace store (RU-15 #9 follow-up) —
    // a script must not report different prompt/response lengths depending
    // on whether it ran for real or as a preview.
    const promptTruncated = node.prompt.length > TRACE_PROMPT_PREVIEW_CHARS;
    const responseTruncated = node.response !== undefined && node.response.length > TRACE_RESPONSE_PREVIEW_CHARS;
    if (!promptTruncated && !responseTruncated) return node;
    return {
      ...node,
      prompt: promptTruncated ? node.prompt.slice(0, TRACE_PROMPT_PREVIEW_CHARS) : node.prompt,
      ...(promptTruncated ? { promptTruncated: true } : {}),
      ...(responseTruncated
        ? { response: node.response!.slice(0, TRACE_RESPONSE_PREVIEW_CHARS), responseTruncated: true }
        : {}),
    };
  });
}

/** Race a lifecycle promise against one macrotask: an IMMEDIATE rejection
 * (pause's Promise.reject, resume's async-body throw) is the caller's error;
 * a promise still pending is accepted — its later outcome reaches the user
 * through the instance state broadcast, and a late rejection is only logged. */
async function acceptOrThrow(promise: Promise<unknown>, what: string): Promise<void> {
  const PENDING = Symbol('pending');
  const settled = promise.then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  const first = await Promise.race([settled, new Promise<typeof PENDING>((resolve) => setImmediate(() => resolve(PENDING)))]);
  if (first === PENDING) {
    void settled.then((late) => {
      if (!late.ok) log.warn(`${what} ended with ${late.error instanceof Error ? late.error.message : String(late.error)}`);
    });
    return;
  }
  if (!first.ok) throw first.error;
}

let instancesChangeEmitter: ((projectSlug: string) => void) | undefined;
let instanceProgressEmitter: ((projectSlug: string, instanceId: string) => void) | undefined;

export interface RunnerSessionActivity {
  isStreaming: boolean;
  /** The running turn is the runner's own (ISSUE-161) — not a person's. */
  runnerTurn: boolean;
  isWaiting: boolean;
  hasPendingQuestion: boolean;
  firstPrompt?: string;
  provider?: RunnerSessionSummary['provider'];
}

/** One project's live auto-resume reservations (Story 55.4) — after a usage
 * limit or a transient server error. */
export interface RunnerAutoResumeReservation {
  id: string;
  instanceId: string;
  fireAt: number;
  /** The stop episode it was booked for; absent on pre-episode entries. */
  episode?: number;
  /** What stopped the run (RU-15.2 v2 #29); absent on pre-fix entries. */
  cause?: RunnerAutoResumeCause;
}

let autoResumeReader: ((projectSlug: string) => Promise<RunnerAutoResumeReservation[]>) | undefined;

/** The schedule ledger supplies its runner-resume reservations (it already
 * imports the hub, so the hub cannot import it back). */
export function setRunnerAutoResumeReader(reader: typeof autoResumeReader): void {
  autoResumeReader = reader;
}

let sessionActivityReader: ((projectSlug: string, sessionId: string) => RunnerSessionActivity | undefined) | undefined;

/** The socket layer supplies its real stream state without a service importing it. */
export function setRunnerSessionActivityReader(
  reader: typeof sessionActivityReader,
): void {
  sessionActivityReader = reader;
}

/** websocket.ts registers the project-room emit (the hub never imports the
 * socket layer's io — the triggerDashboardStatusChange precedent). */
export function setRunnerInstancesChangeEmitter(emitter: ((projectSlug: string) => void) | undefined): void {
  instancesChangeEmitter = emitter;
}

export function setRunnerInstanceProgressEmitter(
  emitter: ((projectSlug: string, instanceId: string) => void) | undefined,
): void {
  instanceProgressEmitter = emitter;
}

let interjectionReleaseListener: ((projectSlug: string, instanceId: string, by: 'person' | 'causes-cleared') => void) | undefined;

/** Story 64.2 (SM decision 6): an instance's interjection hold was switched off by a person
 * (resume or pause cancellation) or because its causes were withdrawn — the human
 * confirmation ledger closes that run's open resume cards (Story 64.3: withdrawn causes leave
 * a card that also has a ceiling reason open — `by`). Registered by the socket layer (the
 * ledger imports the hub, so the hub cannot import it back). */
export function setRunnerInterjectionReleaseListener(listener: typeof interjectionReleaseListener): void {
  interjectionReleaseListener = listener;
}

function announceInterjectionRelease(projectSlug: string, instanceId: string, by: 'person' | 'causes-cleared'): void {
  try {
    interjectionReleaseListener?.(projectSlug, instanceId, by);
  } catch (err) {
    log.warn(`interjection release listener failed for ${instanceId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

let sessionViewerCounter: ((sessionId: string) => number) | undefined;

/** The socket layer supplies how many screens are viewing a conversation
 * (Story 63.1 — screen reports, not its session room) — the "is someone
 * watching" rule of the interjection notice (Story 59.3): after the runner's
 * turn there may be no stream to count. */
export function setRunnerSessionViewerCounter(counter: typeof sessionViewerCounter): void {
  sessionViewerCounter = counter;
}

/** The trace store's sink, reporting each change after it is applied. */
function withProgress(sink: TraceSink, progressed: () => void): TraceSink {
  return {
    session: (entry) => { sink.session(entry); progressed(); },
    call: (entry) => { sink.call(entry); progressed(); },
    callResend: (entry) => { sink.callResend(entry); progressed(); },
    childSpawn: (entry) => { sink.childSpawn(entry); progressed(); },
    sessionSaved: (entry) => { sink.sessionSaved(entry); progressed(); },
    log: (entry) => { sink.log(entry); progressed(); },
    generation: (fingerprint) => { sink.generation(fingerprint); progressed(); },
    scriptEnded: () => { sink.scriptEnded(); progressed(); },
    executionSites: (sites) => { sink.executionSites?.(sites); progressed(); },
    diskWait: (volumes) => { sink.diskWait?.(volumes); progressed(); },
    slotWait: (wait) => { sink.slotWait?.(wait); progressed(); },
  };
}

/** How long a project's "root does not resolve" verdict is believed before a
 * view read measures it again (RU-15.1 v2 #17) — a folder can come back. */
export const PROJECT_VERDICT_RECHECK_MS = 60_000;

/** A run that is executing — shown whatever its project's verdict says. */
const isLiveRun = (d: InstanceDescriptor): boolean =>
  d.state === 'created' || d.state === 'running' || d.state === 'awaiting-children';

export class ScriptRunnerHubService {
  private engines = new Map<string, ScriptEngine>();
  /**
   * RU-15.1 v2 #17: the last root resolution of each project (slug key) — the
   * root, or undefined = does not resolve, and when it was measured. Every hub
   * resolution records here; only the views (runs list, its chip count, error
   * stops) READ it, to leave out a project whose runner tab cannot open. Writes
   * and opens always ask the resolver, so a stale "does not resolve" never
   * refuses them.
   */
  private rootVerdicts = new Map<string, { root: string | undefined; at: number }>();
  /** Per slug key, bumped on every record or forget: a "does not resolve" whose
   * resolution started before another record lands nowhere (a late failure
   * must not hide a project registered meanwhile). */
  private verdictWrites = new Map<string, number>();
  /** Background measurements in flight, one per slug key. */
  private verdictSettles = new Map<string, Promise<void>>();
  /** Open throttle windows by instance key, and the keys that changed inside one. */
  private progressWindows = new Map<string, ReturnType<typeof setTimeout>>();
  private progressPending = new Set<string>();
  /** BS-34 session-list runner groups, per project key: the sessions each
   * instance's tree records (creation order) and the derived session → tree
   * root map (rebuilt from it when stale). A cache of the traces, no book. */
  private sessionGroupIndex = new Map<string, { byInstance: Map<string, string[]>; bySession?: Map<string, string> }>();
  /** Interjection holds of members not attached, read off their checkpoints
   * for list rows (see rowInterjectionHold). Key: slug key / instanceId. */
  private restoredHoldCache = new Map<string, { held: boolean; cause?: RunnerInterjectionCause }>();

  constructor(private deps: HubDeps) {
    deps.traceStore.onSessionsChange((projectSlug, instanceId) => {
      const index = this.sessionGroupIndex.get(projectSlugKey(projectSlug));
      if (!index) return;
      index.byInstance.set(instanceId, deps.traceStore.sessionIds(projectSlug, instanceId));
      index.bySession = undefined;
    });
  }

  /**
   * The runner group of a session (BS-34): the tree holding it now (live
   * ledger), else the tree whose execution trace last recorded it. undefined
   * = not a runner session, or its instance tree was deleted.
   */
  sessionGroupOf(projectSlug: string, sessionId: string): SessionGroupMembership | undefined {
    const entry = this.deps.ledger.ownerOf(sessionId);
    const owner = entry && projectSlugKey(entry.projectSlug) === projectSlugKey(projectSlug) ? entry : undefined;
    const root = owner?.instanceId ?? this.sessionGroupRoots(projectSlug).get(sessionId);
    if (root === undefined) return undefined;
    const descriptor = this.deps.registry.describe(projectSlug, root);
    if (!descriptor && !owner) return undefined;
    // Same label ladder as the runner badge (owner surface): ledger name first.
    return { kind: 'runner', id: root, label: owner?.displayName ?? descriptor?.displayName ?? root };
  }

  private sessionGroupRoots(projectSlug: string): Map<string, string> {
    const key = projectSlugKey(projectSlug);
    let index = this.sessionGroupIndex.get(key);
    if (!index) {
      const byInstance = new Map<string, string[]>();
      for (const { instanceId } of this.deps.registry.treeLinks(projectSlug)) {
        byInstance.set(instanceId, this.deps.traceStore.sessionIds(projectSlug, instanceId));
      }
      index = { byInstance };
      this.sessionGroupIndex.set(key, index);
    }
    if (!index.bySession) {
      // Creation order: a session a later instance used again belongs to it.
      // Walked in the registry's link order, never byInstance's insertion
      // order (RU-15.1 v2 #8): an instance that joins a built index is
      // appended when its first record ARRIVES, so a hot index and a rebuilt
      // one would give a shared session to different trees.
      const bySession = new Map<string, string>();
      for (const { instanceId, rootInstanceId } of this.deps.registry.treeLinks(projectSlug)) {
        for (const sessionId of index.byInstance.get(instanceId) ?? []) bySession.set(sessionId, rootInstanceId);
      }
      index.bySession = bySession;
    }
    return index.bySession;
  }

  /** Register the trace sink provider on the registry (boot), and the list
   * broadcast for a restore-failure read that released a vanished run's
   * locks (RU-14.2 v2 verify5 B — every screen drops that row). */
  install(): void {
    this.deps.registry.setRestoreFailuresChangeListener((projectSlug) => this.notifyInstancesChange(projectSlug));
    this.deps.registry.setTraceSinkFactory((projectSlug, instanceId) => ({
      ...withProgress(this.deps.traceStore.sinkFor(projectSlug, instanceId), () =>
        this.notifyProgress(projectSlug, instanceId),
      ),
      interjectionStop: () => {
        void this.announceInterjectionStop(projectSlug, instanceId).catch((err) =>
          log.warn(`interjection stop notice of ${instanceId} failed: ${err instanceof Error ? err.message : String(err)}`),
        );
      },
    }));
  }

  /** One instance changed without a state transition — throttled push. */
  notifyProgress(projectSlug: string, instanceId: string): void {
    // A task's progress changes every ancestor's workspace too. Walk immutable
    // descriptor links without reading unrelated instance metadata.
    const seen = new Set<string>();
    let current: string | undefined = instanceId;
    while (current !== undefined && !seen.has(current)) {
      seen.add(current);
      this.notifyOneProgress(projectSlug, current);
      current = this.deps.registry.get(projectSlug, current)?.descriptor.parentInstanceId;
    }
  }

  /** A held conversation changed its stream/approval state. */
  notifySessionChange(sessionId: string): void {
    const owner = this.deps.ledger.ownerOf(sessionId);
    if (owner) this.notifyProgress(owner.projectSlug, owner.memberInstanceId ?? owner.instanceId);
  }

  private notifyOneProgress(projectSlug: string, instanceId: string): void {
    const key = `${projectSlug}:${instanceId}`;
    if (this.progressWindows.has(key)) {
      this.progressPending.add(key);
      return;
    }
    this.emitProgress(projectSlug, instanceId);
    this.openProgressWindow(key, projectSlug, instanceId);
  }

  private openProgressWindow(key: string, projectSlug: string, instanceId: string): void {
    const timer = setTimeout(() => {
      this.progressWindows.delete(key);
      if (!this.progressPending.delete(key)) return;
      this.emitProgress(projectSlug, instanceId);
      this.openProgressWindow(key, projectSlug, instanceId);
    }, RUNNER_PROGRESS_THROTTLE_MS);
    timer.unref?.();
    this.progressWindows.set(key, timer);
  }

  private emitProgress(projectSlug: string, instanceId: string): void {
    try {
      instanceProgressEmitter?.(projectSlug, instanceId);
    } catch (err) {
      log.warn(`runner:instance-progress emit failed for ${instanceId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  notifyInstancesChange(projectSlug: string): void {
    try {
      instancesChangeEmitter?.(projectSlug);
    } catch (err) {
      log.warn(`runner:instances-change emit failed for ${projectSlug}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The state-persistence chokepoint fired for the project. */
  onInstanceStateChange(projectSlug: string): void {
    this.notifyInstancesChange(projectSlug);
  }

  /** The boot restore loaded the project (54.1 — no state write fires). */
  onProjectRestored(projectSlug: string): void {
    this.sessionGroupIndex.delete(projectSlugKey(projectSlug));
    // RU-15.1 v2 #17: measured afresh for the loaded records — a verdict that
    // hides them announces itself again, so the chip count follows.
    this.forgetRootVerdict(projectSlug);
    this.notifyInstancesChange(projectSlug);
    void this.settleRootVerdict(projectSlug);
  }

  /** Story BS-35 (AC10): refuse a start / resume / spawn / abort while the project is moving. */
  private assertNotRelocating(projectSlug: string): void {
    if (relocationGate.blocksSlug(projectSlug)) {
      throw new HubError(HUB_ERRORS.PROJECT_RELOCATING, `project ${projectSlug} is being relocated — try again when the move has finished`);
    }
  }

  /** The project root for a write, refused while the project is moving — before
   * and after the await, as the window may open meanwhile. Every hub write
   * goes through here (RU-15.1 v2 #1): the MCP runner tools call the hub
   * directly and so bypass the REST relocation guard. */
  private async writableRoot(projectSlug: string): Promise<string> {
    this.assertNotRelocating(projectSlug);
    const root = await this.projectRoot(projectSlug);
    this.assertNotRelocating(projectSlug);
    return root;
  }

  /**
   * Story BS-35 (AC14/AC16): drop every in-memory trace of a project's runners — the
   * registry bucket and its ledger locks, the trace caches, the per-project engine,
   * the session-group index, the progress windows and the cached project root — so a
   * relocated (or rolled back) project can be loaded afresh from wherever its records
   * now live. Only stopped instances can be here: a live run blocks the move.
   */
  unloadProject(projectSlug: string): void {
    const key = projectSlugKey(projectSlug);
    const instanceIds = this.deps.registry.list(projectSlug).map((d) => d.instanceId);
    this.deps.traceStore.forget(projectSlug, instanceIds);
    this.deps.registry.unloadProject(projectSlug, this.deps.ledger);
    for (const slug of [...this.engines.keys()]) {
      if (projectSlugKey(slug) === key) this.engines.delete(slug);
    }
    this.sessionGroupIndex.delete(key);
    this.forgetRootVerdict(projectSlug);
    for (const holdKey of [...this.restoredHoldCache.keys()]) {
      if (holdKey.startsWith(`${key}/`)) this.restoredHoldCache.delete(holdKey);
    }
    for (const [windowKey, timer] of [...this.progressWindows]) {
      const slug = windowKey.slice(0, windowKey.lastIndexOf(':'));
      if (projectSlugKey(slug) !== key) continue;
      clearTimeout(timer);
      this.progressWindows.delete(windowKey);
      this.progressPending.delete(windowKey);
    }
  }

  /** ISSUE-162: runs of the project executing right now — a project delete waits for them. */
  liveRunCount(projectSlug: string): number {
    return this.deps.registry.list(projectSlug).filter((d) => d.state === 'running' || d.state === 'awaiting-children').length;
  }

  /**
   * ISSUE-162: a deleted project's runner records go with it — memory (as
   * unloadProject), the cached project root and the records on disk — so a project
   * created again at the same path (same slug) starts with an empty runner list,
   * before and after a restart. Refuses (returns false, nothing touched) while a run
   * is live; stopped instances (paused, error-paused, ended) are deleted with it.
   */
  deleteProjectRecords(projectSlug: string): boolean {
    if (this.liveRunCount(projectSlug) > 0) return false;
    this.unloadProject(projectSlug);
    forgetRunnerProjectRoot(projectSlug);
    this.deps.registry.removeProjectRecords(projectSlug);
    this.notifyInstancesChange(projectSlug);
    return true;
  }

  private async projectRoot(projectSlug: string): Promise<string> {
    const root = await this.resolveRoot(projectSlug);
    if (root === undefined) throw new HubError(HUB_ERRORS.PROJECT_NOT_FOUND, `project not found: ${projectSlug}`);
    return root;
  }

  /**
   * RU-15.1 v2 #17: every hub resolution of a project root — asks the resolver
   * (never the verdict) and records the answer. A root is always recorded; a
   * "does not resolve" only when nothing was recorded or forgotten for the slug
   * since this resolution began. A root, once resolved, stays resolved until a
   * move or delete forgets it (the wiring keeps it), so a late failure is the
   * stale side. A change in whether the views hide the project is announced.
   */
  private async resolveRoot(projectSlug: string): Promise<string | undefined> {
    const key = projectSlugKey(projectSlug);
    const started = this.verdictWrites.get(key) ?? 0;
    const root = await this.deps.resolveProjectRoot(projectSlug);
    if (root === undefined && (this.verdictWrites.get(key) ?? 0) !== started) return root;
    const before = this.rootVerdicts.get(key);
    const wasHidden = before !== undefined && before.root === undefined;
    this.verdictWrites.set(key, (this.verdictWrites.get(key) ?? 0) + 1);
    this.rootVerdicts.set(key, { root, at: (this.deps.now ?? Date.now)() });
    if (wasHidden !== (root === undefined)) this.notifyInstancesChange(projectSlug);
    return root;
  }

  private forgetRootVerdict(projectSlug: string): void {
    const key = projectSlugKey(projectSlug);
    this.rootVerdicts.delete(key);
    this.verdictWrites.set(key, (this.verdictWrites.get(key) ?? 0) + 1);
  }

  /** Measure a project's verdict when it has none or its "does not resolve" is
   * older than the recheck interval — one measurement per slug at a time.
   * Resolves when the verdict is current (at once when it already is). */
  private settleRootVerdict(projectSlug: string): Promise<void> {
    const key = projectSlugKey(projectSlug);
    const verdict = this.rootVerdicts.get(key);
    const now = (this.deps.now ?? Date.now)();
    if (verdict && (verdict.root !== undefined || now - verdict.at < PROJECT_VERDICT_RECHECK_MS)) return Promise.resolve();
    let settling = this.verdictSettles.get(key);
    if (!settling) {
      settling = this.resolveRoot(projectSlug).then(
        () => undefined,
        (err: unknown) => log.warn(`project root of ${projectSlug} unavailable: ${err instanceof Error ? err.message : String(err)}`),
      ).finally(() => this.verdictSettles.delete(key));
      this.verdictSettles.set(key, settling);
    }
    return settling;
  }

  /** The views' rule: a project is shown unless its root is known not to
   * resolve and none of its runs is executing (`hasLiveRun`). No verdict yet =
   * shown, its measurement started in the background. */
  private opensWith(projectSlug: string, hasLiveRun: () => boolean): boolean {
    void this.settleRootVerdict(projectSlug);
    const verdict = this.rootVerdicts.get(projectSlugKey(projectSlug));
    return verdict === undefined || verdict.root !== undefined || hasLiveRun();
  }

  /**
   * RU-15.1 v2 #17: does this project's runner tab open, as the views judge it
   * (synchronous — the last recorded verdict)? False only when its root is
   * known not to resolve and none of its runs is executing.
   */
  projectOpens(projectSlug: string): boolean {
    return this.opensWith(projectSlug, () => this.deps.registry.list(projectSlug).some(isLiveRun));
  }

  /** The project's last resolved root, if one is recorded (RU-15.1 v2 #17). */
  knownProjectRoot(projectSlug: string): string | undefined {
    return this.rootVerdicts.get(projectSlugKey(projectSlug))?.root;
  }

  /** The project's folder name, from its recorded root (measured when it has no
   * current verdict — the views' rule, so a root that does not resolve is not
   * asked again before the recheck interval). Absent when it does not resolve
   * (RU-03.2.2 v2 #29 — Hami's runner news names the project by it). */
  async projectName(projectSlug: string): Promise<string | undefined> {
    await this.settleRootVerdict(projectSlug);
    const root = this.knownProjectRoot(projectSlug);
    return root !== undefined ? projectFolderName(root) : undefined;
  }

  /** The descriptors whose project the views show — whole projects, so a run
   * tree (one slug) is never split. */
  private viewableRuns(all: readonly InstanceDescriptor[]): InstanceDescriptor[] {
    const live = new Set(all.filter(isLiveRun).map((d) => projectSlugKey(d.projectSlug)));
    const opens = new Map<string, boolean>();
    return all.filter((d) => {
      const key = projectSlugKey(d.projectSlug);
      let shown = opens.get(key);
      if (shown === undefined) opens.set(key, (shown = this.opensWith(d.projectSlug, () => live.has(key))));
      return shown;
    });
  }

  /** Bring the verdicts of these projects up to date before a view reads them. */
  private async settleRootVerdicts(descriptors: readonly InstanceDescriptor[]): Promise<void> {
    const slugs = new Map(descriptors.map((d) => [projectSlugKey(d.projectSlug), d.projectSlug]));
    await Promise.all([...slugs.values()].map((slug) => this.settleRootVerdict(slug)));
  }

  private engineFor(projectSlug: string, projectRoot: string): ScriptEngine {
    let engine = this.engines.get(projectSlug);
    if (!engine) {
      engine = this.deps.makeEngine(projectSlug, projectRoot);
      this.engines.set(projectSlug, engine);
    }
    return engine;
  }

  private rowOf(projectSlug: string, instanceId: string): RunnerInstanceRow {
    // Single-row read (RU-15 2회차 #4): list() pays one meta.json read per
    // runner-attached instance (stateReason), so routing every detail /
    // source / lifecycle lookup through it made single-instance cost grow
    // with the project's instance count — on the detail's 3 s poll, twice.
    const descriptor = this.deps.registry.describe(projectSlug, instanceId);
    if (!descriptor) throw new HubError(HUB_ERRORS.INSTANCE_NOT_FOUND, `no instance ${instanceId} in project ${projectSlug}`);
    return this.row(projectSlug, descriptor);
  }

  /** Descriptor → row, with the instance's latest `api.log()` line when its
   * tree is in memory (run, resumed or opened in this process — a list never
   * reads snapshots off the disk). */
  private row(projectSlug: string, d: InstanceDescriptor): RunnerInstanceRow {
    const lastLog = this.deps.traceStore.lastLog(projectSlug, d.instanceId);
    const row: RunnerInstanceRow = lastLog !== undefined ? { ...toRow(d), lastLog } : toRow(d);
    if (this.pauseCancellable(projectSlug, d.instanceId)) row.pausePending = true;
    const runner = this.deps.registry.get(projectSlug, d.instanceId)?.runner;
    if (runner?.resumeQueued) row.resumeQueued = true;
    if (isTerminal(d.state)) {
      // An ended member never holds again — its cached read goes (INTJ-105 ⑵).
      this.restoredHoldCache.delete(`${projectSlugKey(projectSlug)}/${d.instanceId}`);
    } else {
      const hold = this.rowInterjectionHold(projectSlug, d.instanceId, runner);
      if (hold.held) {
        row.interjectionHeld = true;
        if (hold.cause) row.interjection = hold.cause;
      }
    }
    const waitingForDisk = runner?.waitingForDisk;
    if (waitingForDisk && waitingForDisk.length > 0) row.waitingForDisk = waitingForDisk;
    const waitingForTurnSlot = runner?.waitingForTurnSlot;
    if (waitingForTurnSlot) row.waitingForTurnSlot = waitingForTurnSlot;
    return row;
  }

  /**
   * A pending pause the user can still call off: the member's own pause waits
   * for its turn boundary and every ancestor is live. Under a stopped or
   * stopping ancestor the member's stop belongs to the whole-tree pause
   * (contract ①) — the ancestor's resume lifts it, never a lone member's.
   */
  private pauseCancellable(projectSlug: string, instanceId: string): boolean {
    const got = this.deps.registry.get(projectSlug, instanceId);
    if (!got?.runner?.pausePending) return false;
    let parentId = got.descriptor.parentInstanceId;
    while (parentId !== undefined) {
      const parent = this.deps.registry.get(projectSlug, parentId);
      const state = parent?.runner?.state;
      if (!parent || (state !== 'running' && state !== 'awaiting-children') || parent.runner!.pausePending) {
        return false;
      }
      parentId = parent.descriptor.parentInstanceId;
    }
    return true;
  }

  /**
   * The nearest ancestor that is stopped or stopping (SR-B v2 #8) — paused,
   * error-paused, with a pause still waiting for its turn boundary, or paused
   * after its body ended (awaiting-children, verify #8). The
   * whole-tree stop rule pauseCancellable keeps: a member under such an
   * ancestor is released by that ancestor's resume, never by an automatic
   * resume of the member alone. An ended ancestor stops nothing.
   */
  private stoppedAncestor(projectSlug: string, instanceId: string): InstanceDescriptor | undefined {
    const seen = new Set([instanceId]);
    let parentId = this.deps.registry.describe(projectSlug, instanceId)?.parentInstanceId;
    while (parentId !== undefined && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = this.deps.registry.get(projectSlug, parentId);
      if (!parent) return undefined;
      const state = parent.runner?.state ?? parent.descriptor.state;
      if (state === 'paused' || state === 'error-paused') return parent.descriptor;
      // Its own pause still pending (a called-off one resumes — not counted).
      // An awaiting-children ancestor's pausePending is only its children's
      // own stops, siblings of this branch — not a stop above the member.
      if (state === 'running' && parent.runner?.pausePending === true) return parent.descriptor;
      // SR-B v2 verify #8: a person paused it after its body ended — the pause reached
      // the subtree only, so its landed children no longer show it; the node keeps it.
      if (state === 'awaiting-children' && parent.runner?.subtreePaused === true) return parent.descriptor;
      parentId = parent.descriptor.parentInstanceId;
    }
    return undefined;
  }

  /**
   * Which stop of an instance a resume confirmation is about (Story 64.2 SM
   * decision 4; SR-B v2 #21/#22): the launch the stop belongs to and the
   * conversation whose message holds it, read together in one synchronous
   * step. The launch is fixed from the moment the stop is asked — a pause
   * that has not landed and the same pause landed give the same stamp — and
   * only a resume (a new launch) or another message's hold changes it.
   */
  resumeStopStamp(projectSlug: string, instanceId: string): { held: boolean; stamp: string } {
    const runner = this.deps.registry.get(projectSlug, instanceId)?.runner;
    const hold = this.interjectionHold(projectSlug, instanceId);
    return {
      held: hold.held,
      stamp: JSON.stringify([runner?.launchGeneration ?? 0, hold.held ? (hold.cause?.sessionId ?? null) : null]),
    };
  }

  /** The instance's runner — attached first when only restored (restart). */
  private async runnerFor(projectSlug: string, instanceId: string): Promise<ScriptRunner> {
    const got = this.deps.registry.get(projectSlug, instanceId);
    if (!got) throw new HubError(HUB_ERRORS.INSTANCE_NOT_FOUND, `no instance ${instanceId} in project ${projectSlug}`);
    if (got.runner) return got.runner;
    const root = await this.projectRoot(projectSlug);
    const runner = this.deps.registry.attachRunner(projectSlug, instanceId, this.engineFor(projectSlug, root), {
      ownershipLedger: this.deps.ledger,
    });
    if (!runner) throw new HubError(HUB_ERRORS.INSTANCE_NOT_FOUND, `no instance ${instanceId} in project ${projectSlug}`);
    return runner;
  }

  async list(projectSlug: string): Promise<RunnerInstanceListResponse> {
    const projectRoot = await this.projectRoot(projectSlug);
    const isolation = await getScriptIsolationStatus();
    const instances = this.deps.registry.list(projectSlug).map((d) => this.row(projectSlug, d));
    // The registry's own delete judgement, read once for the list (RU-15.2 v2 #19).
    const undeletable = this.deps.registry.undeletableEndedRoots(projectSlug, this.deps.ledger);
    for (const row of instances) if (undeletable.has(row.instanceId)) row.deleteBlocked = true;
    await this.markAutoResumes(projectSlug, instances);
    await this.markInterjectionTitles(projectSlug, projectRoot, instances);
    return {
      instances,
      restoreFailures: this.deps.listRestoreFailures(projectSlug),
      isolation: { available: isolation.available, ...(isolation.reason !== undefined ? { reason: isolation.reason } : {}) },
    };
  }

  /**
   * Instances stopped by an error in EVERY project, newest stop first — the
   * hammoc_runner_error_stops tool (the app-wide banner that also read it was
   * retired on 2026-10-21). A project whose root no longer resolves is left
   * out: its runner tab cannot open either, so a row would point nowhere.
   */
  async listErrorStops(): Promise<RunnerErrorStopRow[]> {
    // One rule with the runs view (RU-15.1 v2 #17): the recorded verdicts, so a
    // project that does not resolve is measured once per recheck interval.
    const errorPaused = this.deps.registry.errorPaused();
    await this.settleRootVerdicts(errorPaused);
    const byProject = new Map<string, InstanceDescriptor[]>();
    for (const d of errorPaused) {
      const key = projectSlugKey(d.projectSlug);
      const group = byProject.get(key);
      if (group) group.push(d);
      else byProject.set(key, [d]);
    }
    const stops: RunnerErrorStopRow[] = [];
    for (const group of byProject.values()) {
      const projectSlug = group[0].projectSlug;
      // Error-paused runs are never executing — the verdict alone decides.
      const root = this.knownProjectRoot(projectSlug);
      if (root === undefined) continue;
      const projectName = projectFolderName(root);
      const rows = group.map(toRow);
      await this.markAutoResumes(projectSlug, rows);
      for (const row of rows) {
        const stoppedAt = runnerInstanceEpisode(projectSlug, row.instanceId, this.deps.rootOverride);
        stops.push({
          projectSlug,
          projectName,
          instanceId: row.instanceId,
          displayName: row.displayName,
          ...(row.stateReason !== undefined ? { stateReason: row.stateReason } : {}),
          ...(stoppedAt !== undefined ? { stoppedAt } : {}),
          ...(row.autoResume ? { autoResume: row.autoResume } : {}),
        });
      }
    }
    return stops.sort((a, b) => (b.stoppedAt ?? 0) - (a.stoppedAt ?? 0));
  }

  /**
   * Every project's runs as Hami's runs page shows them (2026-10-21) — the
   * runs view (runnerRunsView.ts: stops a person resumes, trees executing,
   * roots ended within a day), each row decorated like the runner tab's (a
   * booked auto-resume, an interjection hold and its conversations' titles, a
   * pending pause, a disk wait, the latest log line in memory). Memory reads,
   * plus the reservations and titles of the projects that have such rows.
   */
  async listRuns(now = Date.now()): Promise<RunnerRunsResponse> {
    // RU-15.1 v2 #17: a project whose runner tab cannot open is left out, as
    // the error stops leave it — its rows would point nowhere.
    const registered = this.deps.registry.listAll();
    await this.settleRootVerdicts(registered);
    const all = this.viewableRuns(registered);
    const view = classifyRuns(all, now);
    const treeKey = (projectSlug: string, instanceId: string) => `${projectSlugKey(projectSlug)}\0${instanceId}`;
    // A row's tree is its run's top (the root, or a script a left-out root started — SR-B v2 #24).
    const topOf = runTopFinder(all);
    const rootNames = new Map(
      all.filter((d) => topOf(d) === d.instanceId).map((d) => [treeKey(d.projectSlug, d.instanceId), d.displayName]),
    );
    const groups = { stopped: view.stopped, running: view.running, ended: view.ended };
    // A running tree with stops of its own says so — whether it waits on them
    // (an `await api.run`) or goes on beside them is not knowable from here.
    const stopsByTree = new Map<string, number>();
    for (const d of view.stopped) {
      const tree = treeKey(d.projectSlug, topOf(d) ?? d.instanceId);
      stopsByTree.set(tree, (stopsByTree.get(tree) ?? 0) + 1);
    }
    const runningSet = new Set(view.running);
    const rows = new Map<InstanceDescriptor, RunnerRunRow>();
    const byProject = new Map<string, InstanceDescriptor[]>();
    for (const d of [...groups.stopped, ...groups.running, ...groups.ended]) {
      const key = projectSlugKey(d.projectSlug);
      const list = byProject.get(key);
      if (list) list.push(d);
      else byProject.set(key, [d]);
    }
    for (const descriptors of byProject.values()) {
      const projectSlug = descriptors[0].projectSlug;
      const projectRows = descriptors.map((d) => this.row(d.projectSlug, d));
      await this.markAutoResumes(projectSlug, projectRows);
      const projectRoot = this.knownProjectRoot(projectSlug);
      if (projectRoot !== undefined && projectRows.some((row) => row.interjection !== undefined)) {
        await this.markInterjectionTitles(projectSlug, projectRoot, projectRows);
      }
      // The folder name rides on the row — a project the project list leaves out
      // (its folder gone, its root still resolving) is named, not shown by slug (RU-03.2.2 v2 #29).
      const projectName = projectRoot !== undefined ? projectFolderName(projectRoot) : undefined;
      descriptors.forEach((d, i) => {
        const top = topOf(d) ?? d.instanceId;
        const rootName = top !== d.instanceId ? rootNames.get(treeKey(d.projectSlug, top)) : undefined;
        const stoppedMembers = runningSet.has(d) ? stopsByTree.get(treeKey(d.projectSlug, top)) : undefined;
        rows.set(d, {
          ...projectRows[i],
          projectSlug: d.projectSlug,
          ...(projectName !== undefined ? { projectName } : {}),
          ...(rootName !== undefined ? { rootDisplayName: rootName } : {}),
          ...(stoppedMembers !== undefined ? { stoppedMembers } : {}),
        });
      });
    }
    const pick = (list: InstanceDescriptor[]) => list.map((d) => rows.get(d)!);
    return {
      stopped: pick(groups.stopped),
      running: pick(groups.running),
      ended: pick(groups.ended),
      endedOmitted: view.endedOmitted,
    };
  }

  /** The runs view's numbers for the Hami summary — the same classification as listRuns. */
  countRuns(now = Date.now()): { running: number; paused: number; errors: number } {
    // The recorded verdicts (synchronous); a measurement this starts announces
    // a change, and the summary counts again.
    return countRuns(classifyRuns(this.viewableRuns(this.deps.registry.listAll()), now));
  }

  /** `withTrace: false` (the MCP status tool, which never ships the tree):
   * the tree is not read — no snapshot load, `trace` empty and
   * `traceAvailable` false; the row's latest log line is the one in memory. */
  async detail(
    projectSlug: string,
    instanceId: string,
    options: { withTrace?: boolean } = {},
  ): Promise<RunnerInstanceDetail> {
    const projectRoot = await this.projectRoot(projectSlug);
    const row = this.rowOf(projectSlug, instanceId);
    const withTrace = options.withTrace !== false;
    // The tree first (it reads the instance's snapshot on first access) — the
    // row's latest log line comes from the loaded tree.
    const trace = withTrace ? this.deps.traceStore.nodes(projectSlug, instanceId) : [];
    const lastLog = this.deps.traceStore.lastLog(projectSlug, instanceId);
    const instance = lastLog !== undefined ? { ...row, lastLog } : row;
    // Read-only meta access — the runner has no public finalValue reader.
    let meta: InstanceMeta | null = null;
    try {
      meta = new CheckpointStore(projectSlug, instanceId, this.deps.rootOverride).readMeta();
    } catch (err) {
      log.warn(`meta of ${instanceId} unreadable: ${err instanceof Error ? err.message : String(err)}`);
    }
    const treeRoot = instance.rootInstanceId ?? instanceId;
    const ownedSessionIds = this.deps.ledger
      .sessionsOwnedBy(treeRoot)
      .filter((sessionId) => {
        if (treeRoot === instanceId) return true;
        return this.deps.ledger.ownerOf(sessionId)?.memberInstanceId === instanceId;
      });
    const hasFinalValue = meta !== null && Object.prototype.hasOwnProperty.call(meta, 'finalValue');
    const executionSites = this.deps.registry.get(projectSlug, instanceId)?.runner?.executionSites;
    const descendants = withTrace ? this.deps.registry.descendantsOf(projectSlug, instanceId).map((d) => this.row(projectSlug, d)) : [];
    const ancestors: RunnerInstanceRow[] = [];
    if (withTrace) {
      let parentId = instance.parentInstanceId;
      const seen = new Set([instanceId]);
      while (parentId !== undefined && !seen.has(parentId)) {
        seen.add(parentId);
        const parent = this.deps.registry.describe(projectSlug, parentId);
        if (!parent) break;
        ancestors.unshift(this.row(projectSlug, parent));
        parentId = parent.parentInstanceId;
      }
    }
    const sessions = withTrace
      ? await this.sessionsFor(projectSlug, projectRoot, instance, descendants, trace)
      : undefined;
    const lastSessionId = withTrace
      ? this.lastSessionOf(projectSlug, trace, new Set(descendants.map((d) => d.instanceId)))
      : undefined;
    const children = this.deps.registry.childrenOf(projectSlug, instanceId).map((d) => this.row(projectSlug, d));
    await this.markAutoResumes(projectSlug, [instance, ...children, ...descendants, ...ancestors]);
    await this.markInterjectionTitles(projectSlug, projectRoot, [instance, ...children, ...descendants, ...ancestors]);
    return {
      instance,
      ...(executionSites ? { executionSites } : {}),
      hasFinalValue,
      ...(hasFinalValue ? { finalValue: meta!.finalValue } : {}),
      ...(meta?.invocationArgs !== undefined ? { invocationArgs: meta.invocationArgs } : {}),
      ownedSessionIds,
      // Single-parent scan (RU-15 2회차 검증 #4): list() would pay one
      // meta.json read per runner-attached instance just to keep a few
      // children — the detail's 3 s poll must not scale with the project.
      children,
      ...(withTrace ? { descendants, ancestors, sessions } : {}),
      ...(lastSessionId !== undefined ? { lastSessionId } : {}),
      trace,
      traceAvailable: withTrace && this.deps.traceStore.has(projectSlug, instanceId),
    };
  }

  /**
   * Attach each stopped row's auto-resume reservation (Story
   * 55.4). Only a reservation for the row's CURRENT stop counts — one booked
   * for an earlier stop will refuse to fire (SR-B #7), so showing it would
   * promise a resume that never comes. The ledger is read only when a row is
   * stopped; an unreadable ledger shows nothing rather than failing the view.
   */
  private async markAutoResumes(projectSlug: string, rows: RunnerInstanceRow[]): Promise<void> {
    const stopped = rows.filter((row) => row.state === 'error-paused' || row.state === 'paused');
    if (stopped.length === 0 || !autoResumeReader) return;
    let reservations: RunnerAutoResumeReservation[];
    try {
      reservations = await autoResumeReader(projectSlug);
    } catch (err) {
      log.warn(`runner auto-resume reservations unreadable: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    for (const row of stopped) {
      const reservation = reservations.find((r) => r.instanceId === row.instanceId);
      if (!reservation) continue;
      if (reservation.episode !== undefined) {
        const current = runnerInstanceEpisode(projectSlug, row.instanceId, this.deps.rootOverride);
        if (current !== undefined && current !== reservation.episode) continue;
      }
      row.autoResume = {
        scheduleId: reservation.id,
        fireAt: reservation.fireAt,
        ...(reservation.cause !== undefined ? { cause: reservation.cause } : {}),
      };
    }
  }

  /** Name the conversations of each held row's cause (Story 59.3, AC3) —
   * read only when a row is held; an unknown title is left out. */
  private async markInterjectionTitles(projectSlug: string, projectRoot: string, rows: RunnerInstanceRow[]): Promise<void> {
    const held = rows.filter((row) => row.interjection !== undefined);
    if (held.length === 0) return;
    const titled = await this.withTitles(
      projectSlug,
      projectRoot,
      held.map((row) => row.interjection!),
      held.map((row) => row.instanceId),
    );
    held.forEach((row, i) => { row.interjection = titled[i]; });
  }

  /** Copies of `causes` with their conversation titles — the session list's
   * title ladder (saved name → first prompt), never failing the caller.
   * `instanceIds[i]` is the member `causes[i]` holds: a conversation the
   * session index has not recorded yet (its first turn just ended) takes
   * the first prompt that member sent into it. A calling conversation is
   * titled in its own project (RU-15.1 v2 #13 — another project's AI can stop
   * this run); a record without one names none, so it is the run's project.
   * A slug's conversations it does not hold — it no longer resolves, or a new
   * project took the path its project moved away from (RU-15.1 v2 verify9) —
   * are titled in whichever slug the move journal may have taken it to holds
   * them (a slug cannot tell its own move from a sibling's). */
  private async withTitles(
    projectSlug: string,
    projectRoot: string,
    causes: readonly RunnerInterjectionCause[],
    instanceIds?: readonly string[],
  ): Promise<RunnerInterjectionCause[]> {
    const callerSlugOf = (cause: RunnerInterjectionCause): string => cause.callerProjectSlug ?? projectSlug;
    const groups = new Map<string, { slug: string; ids: Set<string> }>();
    const idsIn = (slug: string): Set<string> => {
      const key = projectSlugKey(slug);
      let group = groups.get(key);
      if (!group) groups.set(key, (group = { slug, ids: new Set() }));
      return group.ids;
    };
    for (const cause of causes) {
      idsIn(projectSlug).add(cause.sessionId);
      if (cause.callerSessionId !== undefined) idsIn(callerSlugOf(cause)).add(cause.callerSessionId);
    }
    const metadata = new Map<string, Map<string, { title: string }>>();
    const read = this.deps.readSessionMetadata;
    if (read) {
      const runKey = projectSlugKey(projectSlug);
      await Promise.all([...groups].map(async ([key, group]) => {
        try {
          const found = new Map<string, { title: string }>();
          metadata.set(key, found);
          const titleIn = async (slug: string, root: string): Promise<void> => {
            const left = [...group.ids].filter((id) => !found.has(id));
            const there = await read(slug, root, left);
            for (const id of left) {
              const title = there.get(id)?.title ||
                sessionService.truncateFirstPrompt(sessionActivityReader?.(slug, id)?.firstPrompt ?? '', 120);
              if (title) found.set(id, { title });
            }
          };
          const root = key === runKey ? projectRoot : await this.resolveRoot(group.slug);
          if (root !== undefined) await titleIn(group.slug, root);
          if (found.size === group.ids.size) return;
          for (const moved of (await this.deps.followMovedProject?.(group.slug)) ?? []) {
            if (found.size === group.ids.size) break;
            const movedRoot = await this.resolveRoot(moved);
            if (movedRoot !== undefined) await titleIn(moved, movedRoot);
          }
        } catch (err) {
          log.warn(`interjection conversation titles of ${group.slug} unavailable: ${err instanceof Error ? err.message : String(err)}`);
        }
      }));
    }
    const titleOf = (slug: string, sessionId: string): string | undefined =>
      metadata.get(projectSlugKey(slug))?.get(sessionId)?.title ||
      sessionService.truncateFirstPrompt(sessionActivityReader?.(slug, sessionId)?.firstPrompt ?? '', 120) ||
      undefined;
    const runnerTitleOf = (instanceId: string | undefined, sessionId: string): string | undefined => {
      if (instanceId === undefined) return undefined;
      try {
        const prompt = runnerFirstPromptOn(new CheckpointStore(projectSlug, instanceId, this.deps.rootOverride).load(), sessionId);
        return sessionService.truncateFirstPrompt(prompt ?? '', 120) || undefined;
      } catch {
        return undefined;
      }
    };
    return causes.map((cause, i) => {
      const sessionTitle = titleOf(projectSlug, cause.sessionId) ?? runnerTitleOf(instanceIds?.[i], cause.sessionId);
      const callerTitle = cause.callerSessionId !== undefined ? titleOf(callerSlugOf(cause), cause.callerSessionId) : undefined;
      return {
        ...cause,
        ...(sessionTitle !== undefined ? { sessionTitle } : {}),
        ...(callerTitle !== undefined ? { callerTitle } : {}),
      };
    });
  }

  /** The conversation the run last took up: the latest session along its
   * timeline, inside a task it started (api.run) when that task came later.
   * `members` (the tree below) is consumed as the walk enters each task. */
  private lastSessionOf(projectSlug: string, nodes: RunnerTraceNode[], members: Set<string>): string | undefined {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i];
      if (node.kind === 'session') return node.sessionId;
      if (node.kind === 'child' && members.delete(node.childInstanceId)) {
        const found = this.lastSessionOf(projectSlug, this.deps.traceStore.peekNodes(projectSlug, node.childInstanceId), members);
        if (found !== undefined) return found;
      }
    }
    return undefined;
  }

  private async sessionsFor(
    projectSlug: string,
    projectRoot: string,
    instance: RunnerInstanceRow,
    descendants: RunnerInstanceRow[],
    ownTrace: RunnerTraceNode[],
  ): Promise<RunnerSessionSummary[]> {
    const members = [instance, ...descendants];
    const memberIds = new Set(members.map((member) => member.instanceId));
    const rows = new Map(members.map((member) => [member.instanceId, member]));
    const recorded = new Map<string, { ownerInstanceId?: string; parentSessionId?: string; savedName?: string }>();
    for (const member of members) {
      // A task's tree is only peeked (RU-15.1 v2 #9): one detail view must
      // not keep every task of a long loop in memory for good.
      const nodes = member.instanceId === instance.instanceId
        ? ownTrace
        : this.deps.traceStore.peekNodes(projectSlug, member.instanceId);
      for (const node of nodes) {
        if (node.kind === 'session') {
          const prior = recorded.get(node.sessionId);
          recorded.set(node.sessionId, {
            ...prior,
            ownerInstanceId: member.instanceId,
            ...(node.parentSessionId !== undefined ? { parentSessionId: node.parentSessionId } : {}),
          });
        } else if (node.kind === 'session-saved') {
          recorded.set(node.sessionId, { ...recorded.get(node.sessionId), savedName: node.name });
        }
      }
    }
    const treeRoot = instance.rootInstanceId ?? instance.instanceId;
    for (const sessionId of this.deps.ledger.sessionsOwnedBy(treeRoot)) {
      const owner = this.deps.ledger.ownerOf(sessionId);
      const member = owner?.memberInstanceId ?? owner?.instanceId;
      if (member !== undefined && memberIds.has(member) && !recorded.has(sessionId)) {
        recorded.set(sessionId, { ownerInstanceId: member });
      }
    }
    let metadata = new Map<string, { title: string; provider?: RunnerSessionSummary['provider'] }>();
    if (recorded.size > 0 && this.deps.readSessionMetadata) {
      try {
        metadata = await this.deps.readSessionMetadata(projectSlug, projectRoot, [...recorded.keys()]);
      } catch (err) {
        // Labels must not make the live control surface unavailable.
        log.warn(`session labels of ${instance.instanceId} unavailable: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return [...recorded].map(([sessionId, record]) => {
      const owner = this.deps.ledger.ownerOf(sessionId);
      const owned = owner?.instanceId === treeRoot && projectSlugKey(owner.projectSlug) === projectSlugKey(projectSlug);
      const ownerInstanceId = owned ? owner.memberInstanceId ?? owner.instanceId : record.ownerInstanceId;
      const activity = sessionActivityReader?.(projectSlug, sessionId);
      const known = metadata.get(sessionId);
      const ownerDisplayName = ownerInstanceId !== undefined ? rows.get(ownerInstanceId)?.displayName : undefined;
      const provider = activity?.provider ?? known?.provider;
      return {
        sessionId,
        title: known?.title || record.savedName || sessionService.truncateFirstPrompt(activity?.firstPrompt ?? '', 120),
        ...(ownerInstanceId !== undefined ? { ownerInstanceId } : {}),
        ...(ownerDisplayName !== undefined ? { ownerDisplayName } : {}),
        ...(record.parentSessionId !== undefined ? { parentSessionId: record.parentSessionId } : {}),
        isStreaming: activity?.isStreaming ?? false,
        runnerTurn: activity?.runnerTurn ?? false,
        isWaiting: (activity?.isWaiting ?? false) || (owned && owner.hooks.pendingRequestId(sessionId) !== undefined),
        hasPendingQuestion: activity?.hasPendingQuestion ?? false,
        owned,
        ...(provider !== undefined ? { provider } : {}),
      };
    });
  }

  /**
   * The instance's source pair (Story 54.5, SM Decision 6) — read-only meta
   * and checkpoint reads, like the detail's meta read; never on the polled
   * detail. An unreadable or missing meta is an error, never "unmodified".
   */
  async instanceSource(projectSlug: string, instanceId: string): Promise<RunnerInstanceSource> {
    await this.projectRoot(projectSlug);
    this.rowOf(projectSlug, instanceId);
    const store = new CheckpointStore(projectSlug, instanceId, this.deps.rootOverride);
    const meta = store.readMeta();
    if (!meta) {
      throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.CHECKPOINT_FORMAT, `instance ${instanceId} has no meta.json`);
    }
    let currentSource = meta.initialSource;
    for (const record of store.load()) {
      if (record.type === 'source') currentSource = record.source;
    }
    return {
      originalSource: meta.initialSource,
      currentSource,
      modified: currentSource !== meta.initialSource,
      scriptName: meta.scriptName,
    };
  }

  /**
   * The ceiling a run was launched under (Story 61.8): meta's
   * permissionModeCeiling / runLevel as recorded — read like instanceSource,
   * so a run not attached is answered too. Both absent = a run from before
   * ceilings were recorded (or no meta). `rootInstanceId` names the tree's
   * root for a child.
   */
  async instanceCeiling(
    projectSlug: string,
    instanceId: string,
  ): Promise<{ permissionModeCeiling?: string; runLevel?: string; rootInstanceId?: string }> {
    await this.projectRoot(projectSlug);
    const row = this.rowOf(projectSlug, instanceId);
    const meta = new CheckpointStore(projectSlug, instanceId, this.deps.rootOverride).readMeta();
    return {
      ...(meta?.permissionModeCeiling !== undefined ? { permissionModeCeiling: meta.permissionModeCeiling } : {}),
      ...(meta?.runLevel !== undefined ? { runLevel: meta.runLevel } : {}),
      ...(row.rootInstanceId !== undefined ? { rootInstanceId: row.rootInstanceId } : {}),
    };
  }

  /** Resolve a launch input to its source (+ validated args for a saved script). */
  private async launchSource(
    projectRoot: string,
    input: LaunchInput,
  ): Promise<{ source: string; scriptName?: string; args?: unknown }> {
    if ('scriptName' in input) {
      const script = await readScript(projectRoot, input.scriptName);
      // A malformed declaration never blocks the run — no declaration
      // validation then. The shape rule still holds (RU-15 #10): SM Decision
      // 10 keeps `api.args` a JSON object on EVERY path, and the declared
      // path only enforces it through validateInvocationArgs.
      if (!('params' in script) && input.args !== undefined && !isPlainObject(input.args)) {
        throw new HubError(HUB_ERRORS.INVALID_ARGS, 'arguments must be a JSON object', { reason: 'args-not-object' });
      }
      const args = 'params' in script ? validateInvocationArgs(script.params, input.args) : input.args;
      return { source: script.source, scriptName: input.scriptName, ...(args !== undefined ? { args } : {}) };
    }
    // Story 54.5 (SM Decision 10): ad-hoc args are a JSON object, like a saved
    // script's declared args — `api.args` has one shape whatever the path.
    if (input.args !== undefined && !isPlainObject(input.args)) {
      throw new HubError(HUB_ERRORS.INVALID_ARGS, 'arguments must be a JSON object', { reason: 'args-not-object' });
    }
    return { source: input.source, ...(input.args !== undefined ? { args: input.args } : {}) };
  }

  /**
   * The run level of a PERSON's launch: the level the launch names (picked in the
   * client's dialog), else the project's effective permission when it already is a
   * level (Auto / Bypass). Otherwise the launch is refused with RUN_LEVEL_REQUIRED —
   * the client asks the person, then launches again naming the pick.
   */
  async resolveLaunchRunLevel(projectSlug: string, requested?: RunnerRunLevel): Promise<RunnerRunLevel> {
    if (requested !== undefined) return requested;
    const root = await this.projectRoot(projectSlug);
    const mode = await projectService.getEffectivePermissionMode(root);
    if (mode === 'auto' || mode === 'bypassPermissions') return mode;
    throw new HubError(
      HUB_ERRORS.RUN_LEVEL_REQUIRED,
      `the project's permission setting (${mode}) would leave the run waiting for approvals — launch it at Auto or Bypass`,
      { effectivePermissionMode: mode },
    );
  }

  async create(projectSlug: string, input: LaunchInput): Promise<RunnerInstanceRow> {
    const root = await this.writableRoot(projectSlug);
    const label = launchLabel(input);
    const launch = await this.launchSource(root, input);
    // RU-14.2 v2 #4: the isolation verdict is awaited (the probe never blocks
    // the event loop) so startRoot's synchronous start refuses synchronously.
    await getScriptIsolationStatus();
    return this.startRoot(projectSlug, root, input, label, launch);
  }

  /** create()'s synchronous tail: from the last relocation check to the
   * started run, with no await between (RU-15.1 v2 #2 — a move that opens its
   * window while a saved script is read must find the run, or no run). */
  private startRoot(
    projectSlug: string,
    root: string,
    input: LaunchInput,
    label: string | undefined,
    { source, scriptName, args }: { source: string; scriptName?: string; args?: unknown },
  ): RunnerInstanceRow {
    this.assertNotRelocating(projectSlug);
    const engine = this.engineFor(projectSlug, root);
    const { descriptor, runner } = this.deps.registry.create({
      projectSlug,
      source,
      engine,
      ...(scriptName !== undefined ? { scriptName } : {}),
      ...(label !== undefined ? { label } : {}),
      ...(args !== undefined ? { invocationArgs: args } : {}),
      // 2026-10: the MCP-origin permission ceiling — persisted in meta by
      // the registry; the runner reads it from there (restart survival).
      ...(input.permissionModeCeiling !== undefined
        ? { permissionModeCeiling: input.permissionModeCeiling }
        : {}),
      ...(input.unattended === true ? { unattended: true } : {}),
      ...(input.conversationRun === true ? { conversationRun: true } : {}),
      ...(input.runLevel !== undefined ? { runLevel: input.runLevel } : {}),
      runnerOptions: { ownershipLedger: this.deps.ledger },
    });
    let started: Promise<unknown>;
    try {
      started = runner.start(source);
    } catch (err) {
      // A synchronous refusal (ISOLATION_UNAVAILABLE) lands after the
      // registry already wrote the 'created' meta — end it, or a row that
      // never started would sit in the list forever (only an ended tree can
      // be deleted).
      try {
        runner.abort(err instanceof Error ? err.message : String(err));
      } catch (abortErr) {
        log.warn(`could not end unstarted instance ${descriptor.instanceId}: ${abortErr instanceof Error ? abortErr.message : String(abortErr)}`);
      }
      this.notifyInstancesChange(projectSlug);
      throw err;
    }
    started.catch((err: unknown) => {
      log.warn(`instance ${descriptor.instanceId} run ended with ${err instanceof Error ? err.message : String(err)}`);
    });
    // store.init does not pass the state chokepoint — announce the new row.
    this.notifyInstancesChange(projectSlug);
    return this.rowOf(projectSlug, descriptor.instanceId);
  }

  /**
   * Launch a run from a conversation a run tree HOLDS (2026-10-09 owner
   * decision — RU-05 #8's child-routing alternative): the new run joins that
   * tree as a member born in the conversation (ScriptRunner.adoptChild) —
   * stopped with the tree, inside its limits, waited for before it ends —
   * instead of starting a lineage-free root. Same launch input and checks as
   * create(). The tree is the holder's, so another project is refused; a
   * conversation the run released meanwhile launches an ordinary run.
   */
  async adopt(projectSlug: string, input: LaunchInput, originSessionId: string): Promise<RunnerInstanceRow> {
    this.assertNotRelocating(projectSlug);
    const first = this.deps.ledger.ownerOf(originSessionId);
    if (!first) return this.create(projectSlug, input);
    assertHolderProject(first.projectSlug, projectSlug);
    const root = await this.writableRoot(first.projectSlug);
    const label = launchLabel(input);
    const launch = await this.launchSource(root, input);
    // RU-14.2 v2 #4: as create() — adoptChild starts the run synchronously.
    await getScriptIsolationStatus();
    // The holder is read again after every await and used without one
    // (RU-15.1 v2 #4): a tree that ended while the launch was prepared has
    // released the conversation, and its ended root refuses the adoption.
    for (;;) {
      const owner = this.deps.ledger.ownerOf(originSessionId);
      if (!owner) return this.startRoot(projectSlug, root, input, label, launch);
      assertHolderProject(owner.projectSlug, projectSlug);
      const treeSlug = owner.projectSlug;
      const member = owner.memberInstanceId;
      if (!this.deps.registry.get(treeSlug, owner.instanceId)) throw restoreCasualtyLock(owner.instanceId);
      const rootRunner = this.deps.registry.get(treeSlug, owner.instanceId)?.runner;
      if (!rootRunner) {
        await this.runnerFor(treeSlug, owner.instanceId); // attach, then judge again
        continue;
      }
      let parent = rootRunner;
      if (isTerminal(parent.state) && member !== undefined && member !== owner.instanceId) {
        // A member resumed on its own after its root ended holds it — that
        // member is all that is left of the tree (hostRunner releaseOwnership).
        if (!this.deps.registry.get(treeSlug, member)) throw restoreCasualtyLock(member);
        const memberRunner = this.deps.registry.get(treeSlug, member)?.runner;
        if (!memberRunner) {
          await this.runnerFor(treeSlug, member);
          continue;
        }
        parent = memberRunner;
      }
      this.assertNotRelocating(treeSlug);
      const { source, scriptName, args } = launch;
      const originDepth = this.deps.registry.describe(treeSlug, member ?? owner.instanceId)?.depth ?? 0;
      const { instanceId } = parent.adoptChild({
        source,
        ...(scriptName !== undefined ? { scriptName } : {}),
        ...(label !== undefined ? { label } : {}),
        ...(args !== undefined ? { invocationArgs: args } : {}),
        originSessionId,
        originDepth,
        ...(input.permissionModeCeiling !== undefined ? { permissionModeCeiling: input.permissionModeCeiling } : {}),
        ...(input.runLevel !== undefined ? { runLevel: input.runLevel } : {}),
      });
      // The new meta did not pass the state chokepoint — announce the row.
      this.notifyInstancesChange(treeSlug);
      return this.rowOf(treeSlug, instanceId);
    }
  }

  /** Dry run (52.6) with the project's saved scripts supplied so run('name')
   * previews too; default mock answers (no scenario editor — SM Decision 6).
   * Invocation arguments go through the same checks as a launch (declared
   * args validated with defaults filled, ad-hoc args a JSON object) and reach
   * the preview's `api.args` (Story 54.5). */
  async dryRun(projectSlug: string, input: LaunchInput): Promise<RunnerDryRunResult> {
    const root = await this.projectRoot(projectSlug);
    const { source, args } = await this.launchSource(root, input);
    const scripts: Record<string, string> = {};
    for (const entry of await listScripts(root)) {
      try {
        scripts[entry.name] = (await readScript(root, entry.name)).source;
      } catch {
        // vanished between list and read — run() of it previews as unknown
      }
    }
    const result = await dryRunScript(source, {
      scripts,
      timeoutMs: HUB_DRY_RUN_TIMEOUT_MS,
      ...(args !== undefined ? { args } : {}),
      // 2026-10: preview under the same ceiling a spawn would enforce.
      ...(input.permissionModeCeiling !== undefined
        ? { permissionModeCeiling: input.permissionModeCeiling }
        : {}),
    });
    return { outcome: result.outcome, trace: toTraceNodes(result.trace) };
  }

  async pause(projectSlug: string, instanceId: string): Promise<RunnerInstanceRow> {
    await this.projectRoot(projectSlug);
    const runner = await this.runnerFor(projectSlug, instanceId);
    await acceptOrThrow(runner.pause(), `pause of ${instanceId}`);
    // A pending pause persists nothing — announce it so every open view can
    // offer to call it off.
    this.notifyInstancesChange(projectSlug);
    return this.rowOf(projectSlug, instanceId);
  }

  /**
   * Resume; with `source`, resume the edited script (Story 54.5). An edited
   * resume is refused outside paused / error-paused BEFORE the runner is
   * asked: on awaiting-children the runner resumes the children and ignores
   * the new source, so the edit would vanish behind a "resumed" answer
   * (SM Decision 7). The tree follows the RUNNER's generations
   * (TraceSink.generation / scriptEnded): the replay replaces the kept nodes
   * in place, and the calls the edit dropped leave the tree once the edited
   * script ends; a launch refused or failed, or a run interrupted before
   * that, keeps the tree and its disk snapshot.
   */
  async resume(
    projectSlug: string,
    instanceId: string,
    source?: string,
    origin: RunnerResumeOrigin = 'human',
  ): Promise<RunnerInstanceRow> {
    return (await this.resumeDetailed(projectSlug, instanceId, { ...(source !== undefined ? { source } : {}), origin })).row;
  }

  /**
   * resume() with the members it left held (Story 59.1, AC6/AC7). A
   * person's resume or pause cancellation first lifts the target's
   * interjection hold — even if the resume is then refused; the
   * usage-limit auto-resume refuses a held target outright. Held members
   * below are never restarted by it (the runner's resume paths skip them);
   * they are listed here, walked at resume time, because a run() child is
   * only reattached later — when the parent's replay reaches its call.
   */
  async resumeDetailed(
    projectSlug: string,
    instanceId: string,
    opts: { source?: string; origin?: RunnerResumeOrigin; expectedStop?: string } = {},
  ): Promise<RunnerResumeResult> {
    const { source, origin = 'human', expectedStop } = opts;
    // RU-14.2 v2 #4: a settled isolation verdict makes the runner's refusal
    // immediate — acceptOrThrow below only sees a refusal that is.
    await getScriptIsolationStatus();
    const projectRoot = await this.writableRoot(projectSlug);
    const runner = await this.runnerFor(projectSlug, instanceId);
    // SR-B v2 #22: a confirmed resume is about ONE stop. Judged after the last
    // await and synchronously with the resume below — a stop that changed while
    // the card's approval read the run (or while this call waited) is not the
    // one the person confirmed: refused, nothing resumed, the card asks again.
    if (expectedStop !== undefined && this.resumeStopStamp(projectSlug, instanceId).stamp !== expectedStop) {
      throw new HubError(
        HUB_ERRORS.STOP_CHANGED,
        `instance ${instanceId} is no longer in the stop that was confirmed — it was resumed or stopped again since`,
      );
    }
    if (origin !== 'human' && runner.interjectionHeld) {
      // Story 64.1: the reason and where to resume — not a permission matter (an agent read the
      // bare refusal as one). Only non-human origins get here; the agent's adds who to tell.
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        `instance ${instanceId} was stopped by a message sent into its conversation — only the person who sent it knows ` +
          "whether the fix is done, and resuming before then could carry this step's result on before it is corrected. " +
          "This is not about permission level. A person resumes it in the runner screen (Resume on the run's detail page) " +
          `or from that conversation's runner banner.${origin === 'agent' ? ' Tell the person so.' : ''}`,
      );
    }
    if (origin !== 'human') {
      // SR-B v2 #8: the usage-limit auto-resume and an agent's resume reach a
      // member alone. Under a stopped or stopping ancestor the member's stop
      // belongs to that ancestor's stop (contract ①, the rule pauseCancellable
      // keeps): the ancestor's resume releases it (cascadeResume / the
      // adopted-run resume reach error-paused members too). Resuming it alone
      // would run unattended work inside a tree a person stopped.
      const ancestor = this.stoppedAncestor(projectSlug, instanceId);
      if (ancestor) {
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.INVALID_STATE,
          `instance ${instanceId} belongs to "${ancestor.displayName}" (${ancestor.instanceId}), which is stopped — ` +
            'resuming that run resumes this one with it; it is not resumed on its own.' +
            `${origin === 'agent' ? ' Tell the person so.' : ''}`,
        );
      }
    }
    if (source !== undefined) {
      if (runner.state !== 'paused' && runner.state !== 'error-paused') {
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.INVALID_STATE,
          `an edited resume needs a paused or error-paused instance (state ${runner.state})`,
          { reason: 'edited-resume-not-stopped', state: runner.state },
        );
      }
    } else if (runner.state === 'running' && this.pauseCancellable(projectSlug, instanceId)) {
      // Calling off a pause that has not landed: the pending pause is never
      // withdrawn (its replies were settled under "pause pending") — it lands
      // and the instance resumes itself right after, replaying what the
      // killed container never received.
      if (origin === 'human') {
        runner.clearInterjectionHold('human-cancel-pause');
        announceInterjectionRelease(projectSlug, instanceId, 'person');
      }
      runner.resumeAfterPendingPause();
      this.notifyInstancesChange(projectSlug);
      const held = this.heldMembersBelow(projectSlug, instanceId);
      return { row: this.rowOf(projectSlug, instanceId), skippedHeld: await this.titledMembers(projectSlug, projectRoot, held) };
    }
    if (origin === 'human') {
      runner.clearInterjectionHold('human-resume');
      announceInterjectionRelease(projectSlug, instanceId, 'person');
    }
    const skippedHeld = this.heldMembersBelow(projectSlug, instanceId);
    await acceptOrThrow(source !== undefined ? runner.resume(source) : runner.resume(), `resume of ${instanceId}`);
    // A waiting root's resume may only queue resumes behind its subtree's
    // pending pauses — nothing persists, so announce the change here.
    if (runner.state === 'awaiting-children') this.notifyInstancesChange(projectSlug);
    return { row: this.rowOf(projectSlug, instanceId), skippedHeld: await this.titledMembers(projectSlug, projectRoot, skippedHeld) };
  }

  /** Held members with their causes' conversation titles (Story 59.3). */
  private async titledMembers(projectSlug: string, projectRoot: string, members: RunnerHeldMember[]): Promise<RunnerHeldMember[]> {
    const withCause = members.filter((m) => m.interjection !== undefined);
    if (withCause.length === 0) return members;
    const titled = await this.withTitles(
      projectSlug,
      projectRoot,
      withCause.map((m) => m.interjection!),
      withCause.map((m) => m.instanceId),
    );
    const byId = new Map(withCause.map((m, i) => [m.instanceId, titled[i]]));
    return members.map((m) => (byId.has(m.instanceId) ? { ...m, interjection: byId.get(m.instanceId) } : m));
  }

  /** A held instance named for a notice (Story 59.3, AC10 — the usage-limit
   * auto-resume that would not resume it): its display name and cause with
   * titles. undefined = no such instance. */
  async describeHeld(projectSlug: string, instanceId: string): Promise<RunnerHeldMember | undefined> {
    const descriptor = this.deps.registry.describe(projectSlug, instanceId);
    if (!descriptor) return undefined;
    const member: RunnerHeldMember = { instanceId, displayName: descriptor.displayName };
    const hold = this.interjectionHold(projectSlug, instanceId);
    if (hold.cause) member.interjection = hold.cause;
    const projectRoot = await this.resolveRoot(projectSlug);
    return projectRoot === undefined ? member : (await this.titledMembers(projectSlug, projectRoot, [member]))[0];
  }

  /**
   * An instance's interjection line as its runner row shows it (RU-05.2 v2 #22 —
   * the Hami unread preview of a stopped run): the row's hold read and the row's
   * cause titles, so both surfaces say the same thing. An ended or unknown
   * instance is not held; a project that no longer resolves keeps the cause
   * untitled.
   */
  async interjectionNote(projectSlug: string, instanceId: string): Promise<{ held: boolean; cause?: RunnerInterjectionCause }> {
    const descriptor = this.deps.registry.describe(projectSlug, instanceId);
    if (!descriptor || isTerminal(descriptor.state)) return { held: false };
    const hold = this.rowInterjectionHold(projectSlug, instanceId, this.deps.registry.get(projectSlug, instanceId)?.runner);
    if (!hold.held || !hold.cause) return hold;
    const projectRoot = await this.resolveRoot(projectSlug);
    if (projectRoot === undefined) return hold;
    const [cause] = await this.withTitles(projectSlug, projectRoot, [hold.cause], [instanceId]);
    return { held: true, cause };
  }

  /** A conversation's title by the interjection titles' ladder (Story 64.2 — the
   * conversation that asked for a confirmation card). undefined = unknown. */
  async conversationTitle(projectSlug: string, sessionId: string): Promise<string | undefined> {
    const projectRoot = await this.resolveRoot(projectSlug);
    if (projectRoot === undefined) return undefined;
    const [titled] = await this.withTitles(projectSlug, projectRoot, [{ sessionId }]);
    return titled?.sessionTitle;
  }

  /** Is this instance held by an interjection (Story 59.1)? The live
   * runner's memory, else its checkpoint read-only (a restored member not
   * attached yet). Unreadable = held — the side that waits for a person. */
  interjectionHeld(projectSlug: string, instanceId: string): boolean {
    return this.interjectionHold(projectSlug, instanceId).held;
  }

  /** The hold and what holds it (Story 59.3, AC2): the live runner's memory,
   * else the checkpoint read-only. Unreadable = held, cause unknown. */
  private interjectionHold(projectSlug: string, instanceId: string): { held: boolean; cause?: RunnerInterjectionCause } {
    const runner = this.deps.registry.get(projectSlug, instanceId)?.runner;
    if (runner) return this.liveHold(runner);
    return this.checkpointHold(projectSlug, instanceId);
  }

  private liveHold(runner: ScriptRunner): { held: boolean; cause?: RunnerInterjectionCause } {
    if (!runner.interjectionHeld) return { held: false };
    const cause = runner.interjectionCause;
    return cause ? { held: true, cause: causeOf(cause) } : { held: true };
  }

  private checkpointHold(projectSlug: string, instanceId: string): { held: boolean; cause?: RunnerInterjectionCause } {
    try {
      const state = interjectionStateOf(new CheckpointStore(projectSlug, instanceId, this.deps.rootOverride).load());
      return state.cause ? { held: true, cause: causeOf(state.cause) } : { held: state.held };
    } catch {
      return { held: true };
    }
  }

  /** The hold for a list row (Story 59.2, AC13 / 59.3): the live runner's
   * memory, else the checkpoint read once and cached — a member not attached
   * cannot change its hold (only its runner writes it), and the list polls.
   * Unreadable reads as held with no cause, like the resume gate and
   * skippedHeld (INTJ-105 ⑴). */
  private rowInterjectionHold(
    projectSlug: string,
    instanceId: string,
    runner: ScriptRunner | undefined,
  ): { held: boolean; cause?: RunnerInterjectionCause } {
    const key = `${projectSlugKey(projectSlug)}/${instanceId}`;
    if (runner) {
      this.restoredHoldCache.delete(key);
      return this.liveHold(runner);
    }
    let hold = this.restoredHoldCache.get(key);
    if (hold === undefined) {
      hold = this.checkpointHold(projectSlug, instanceId);
      this.restoredHoldCache.set(key, hold);
    }
    return hold;
  }

  /** The held members a resume of `instanceId` would leave stopped: down the
   * live subtree, not below a held member (the resume never gets there).
   * May list a member no resume would reach anyway (an abandoned child). */
  private heldMembersBelow(projectSlug: string, instanceId: string): RunnerHeldMember[] {
    const held: RunnerHeldMember[] = [];
    const seen = new Set<string>([instanceId]);
    const walk = (parentId: string) => {
      for (const child of this.deps.registry.childrenOf(projectSlug, parentId)) {
        if (seen.has(child.instanceId) || isTerminal(child.state)) continue;
        seen.add(child.instanceId);
        const hold = this.interjectionHold(projectSlug, child.instanceId);
        if (hold.held) {
          held.push({
            instanceId: child.instanceId,
            displayName: child.displayName,
            ...(hold.cause ? { interjection: hold.cause } : {}),
          });
        } else {
          walk(child.instanceId);
        }
      }
    };
    walk(instanceId);
    return held;
  }

  /**
   * A message is about to reach `sessionId` (Story 59.1, AC3 — 59.2's chat
   * and chain paths call this before handing it on). Routed to the member
   * that drives the conversation (the ledger entry's member — its
   * `instanceId` is the tree's ROOT, whose stop would also stop the parent
   * and siblings that merely wait for it), attached first when only
   * restored. Its record is written before this resolves.
   */
  async recordInterjection(
    sessionId: string,
    causeId: string,
    source?: RunnerInterjectionSource,
    opts?: { requireConsent?: boolean },
  ): Promise<InterjectionOutcome> {
    const member = await this.interjectionMember(sessionId);
    if (!member) return { status: 'not-interjection' };
    const outcome = member.runner.recordInterjection(sessionId, causeId, source, opts);
    if (outcome.status !== 'not-interjection' && outcome.status !== 'consent-required') {
      this.notifyInstancesChange(member.projectSlug);
    }
    return outcome;
  }

  /** Whether a message into `sessionId` would be an interjection now (Story
   * 60.2, AC8) — recordInterjection's member and condition, recording
   * nothing. A restored member is attached first, as on the record path:
   * judged unattached it would miss a restored run's undelivered answer. */
  async stepInProgressOn(sessionId: string): Promise<boolean> {
    const member = await this.interjectionMember(sessionId);
    return member ? member.runner.stepInProgressOn(sessionId) : false;
  }

  /** The member that drives `sessionId`, attached — undefined when no run
   * holds it. */
  private async interjectionMember(sessionId: string): Promise<{ projectSlug: string; runner: ScriptRunner } | undefined> {
    const owner = this.deps.ledger.ownerOf(sessionId);
    if (!owner) return undefined;
    const memberId = owner.memberInstanceId ?? owner.instanceId;
    // A lock with no instance behind it (a restore casualty's kept lock):
    // nothing can ever deliver an answer from this conversation (Story 59.2).
    if (!this.deps.registry.get(owner.projectSlug, memberId)) return undefined;
    return { projectSlug: owner.projectSlug, runner: await this.runnerFor(owner.projectSlug, memberId) };
  }

  /**
   * An instance came to a stop an interjection holds (Story 59.3, AC7/AC8 —
   * the runner calls this once per hold span): notify unless someone is
   * viewing the conversation it stopped in (screen reports — Story 63.1; after
   * the runner's turn there may be no stream to count) or, with the assistant
   * on, a person is active at any screen (Story 63.5), or always when "always
   * notify" is on. The notice's switch is the permission-request toggle.
   * A machine query is never announced (RU-13.3 v2 verify14 #32-b): nobody
   * resumes it — the asking tool aborts it on seeing the pause and its
   * caller gets the outcome.
   */
  private async announceInterjectionStop(projectSlug: string, instanceId: string): Promise<void> {
    const got = this.deps.registry.get(projectSlug, instanceId);
    if (!got?.runner) return;
    if (isMachineQueryRoot(got.descriptor)) {
      log.info(`interjection stop notice of ${instanceId} skipped — a machine query, its caller gets the outcome`);
      return;
    }
    const held = got.runner.interjectionCause;
    const notifier = this.deps.notifier ?? {
      notifyVerdict: (count: number) => notificationService.notifyVerdict(count),
      runnerInterjectionPause: (input: RunnerInterjectionPauseNotificationInput) =>
        notificationService.notifyRunnerInterjectionPause(input),
    };
    const viewers = held ? sessionViewerCounter?.(held.sessionId) ?? 0 : 0;
    const verdict = notifier.notifyVerdict(viewers);
    if (verdict !== 'notify') {
      const why = verdict === 'viewing' ? 'its conversation is open' : 'the assistant is on and a screen is active — Hami relays it';
      log.info(`interjection stop notice of ${instanceId} skipped — ${why}`);
      return;
    }
    let cause = held ? causeOf(held) : undefined;
    if (cause) {
      const projectRoot = await this.resolveRoot(projectSlug);
      if (projectRoot !== undefined) [cause] = await this.withTitles(projectSlug, projectRoot, [cause], [instanceId]);
    }
    await notifier.runnerInterjectionPause({
      projectSlug,
      instanceId,
      runName: got.descriptor.displayName,
      ...(cause ? { cause } : {}),
    });
  }

  /**
   * An interjected message the engine never took (Story 59.2, AC5 — a
   * dropped steer): its cause leaves the member's standing pause request.
   * Same member resolution as recordInterjection. Synchronous, so it lands
   * before the runner collects the step's answer. A member not attached
   * holds no causes (they live in memory only) — nothing to withdraw.
   */
  dropInterjection(sessionId: string, causeId: string): void {
    const owner = this.deps.ledger.ownerOf(sessionId);
    if (!owner) return;
    const runner = this.deps.registry.get(owner.projectSlug, owner.memberInstanceId ?? owner.instanceId)?.runner;
    if (!runner) return;
    const wasHeld = runner.interjectionHeld;
    runner.dropInterjectionCause(causeId);
    if (wasHeld && !runner.interjectionHeld) announceInterjectionRelease(owner.projectSlug, owner.memberInstanceId ?? owner.instanceId, 'causes-cleared');
    this.notifyInstancesChange(owner.projectSlug);
  }

  async abort(projectSlug: string, instanceId: string): Promise<RunnerInstanceRow> {
    // A paused instance doesn't block a move, and aborting it persists its meta.json
    // under the slug folder being moved (MCP runner_stop bypasses the REST guard).
    await this.writableRoot(projectSlug);
    const runner = await this.runnerFor(projectSlug, instanceId);
    runner.abort();
    return this.rowOf(projectSlug, instanceId);
  }

  /** Hand one session back to the user. The ledger names the tree by its
   * root, so the release enters at the root and travels down the tree. */
  async releaseSession(projectSlug: string, instanceId: string, sessionId: string): Promise<void> {
    await this.writableRoot(projectSlug);
    const row = this.rowOf(projectSlug, instanceId);
    const treeRoot = row.rootInstanceId ?? instanceId;
    if (this.deps.ledger.ownerOf(sessionId)?.instanceId !== treeRoot) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        `session ${sessionId} is not held by the tree of instance ${instanceId}`,
        { reason: 'session-not-held' },
      );
    }
    const runner = await this.runnerFor(projectSlug, treeRoot);
    runner.releaseSession(sessionId);
  }

  async releaseRestoreFailureLocks(projectSlug: string, instanceId: string): Promise<string[]> {
    await this.writableRoot(projectSlug);
    const released = this.deps.registry.releaseRestoreFailureLocks(projectSlug, instanceId, this.deps.ledger);
    this.notifyInstancesChange(projectSlug);
    return released;
  }

  // ----------------------------------------------------------- script assets

  async listScripts(projectSlug: string): Promise<RunnerScriptEntry[]> {
    return listScripts(await this.projectRoot(projectSlug));
  }

  async readScript(projectSlug: string, name: string): Promise<RunnerScriptRead> {
    return readScript(await this.projectRoot(projectSlug), name);
  }

  async createScript(projectSlug: string, name: string, source: string): Promise<RunnerScriptSaved> {
    return saveScript(await this.writableRoot(projectSlug), name, source, { mode: 'create' });
  }

  /** `expected` = the mtime and content version the caller last read (RU-15.1 v2 #3). */
  async updateScript(projectSlug: string, name: string, source: string, expected: ExpectedVersion = {}): Promise<RunnerScriptSaved> {
    return saveScript(await this.writableRoot(projectSlug), name, source, {
      mode: 'update',
      ...(expected.expectedMtime !== undefined ? { expectedMtime: expected.expectedMtime } : {}),
      ...(expected.expectedVersion !== undefined ? { expectedVersion: expected.expectedVersion } : {}),
    });
  }

  async deleteScript(projectSlug: string, name: string): Promise<{ affectedInstances: RunnerAffectedInstance[] }> {
    return deleteScript(await this.writableRoot(projectSlug), projectSlug, name, this.deps.registry);
  }

  // ---------------------------------------------------------------- deletion

  /**
   * Delete an ended tree at the user's request: the root and every child,
   * their checkpoint directories and execution trees. Only a ROOT is
   * deletable (a child belongs to its tree's record); the registry refuses a
   * tree with any member not ended, or one still holding a session or a lock
   * — that refusal is the caller's 409.
   */
  async deleteInstance(projectSlug: string, instanceId: string): Promise<void> {
    await this.writableRoot(projectSlug);
    const row = this.rowOf(projectSlug, instanceId);
    if (row.rootInstanceId !== undefined) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        `${instanceId} is a child instance — delete its root ${row.rootInstanceId} instead`,
        { reason: 'child-not-deletable' },
      );
    }
    const members = this.deps.registry
      .list(projectSlug)
      .filter((d) => d.instanceId === instanceId || d.rootInstanceId === instanceId)
      .map((d) => d.instanceId);
    if (!this.deps.registry.forgetTerminalTree(projectSlug, instanceId, this.deps.ledger)) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        `${instanceId} cannot be deleted until it and all its children have ended and hold no session`,
        { reason: 'tree-not-ended' },
      );
    }
    this.deps.traceStore.forget(projectSlug, members);
    for (const member of members) this.restoredHoldCache.delete(`${projectSlugKey(projectSlug)}/${member}`);
    // Only the deleted tree leaves the session-group index (RU-15.1 v2 #10):
    // dropping the whole index made the next session list re-read every
    // other tree's snapshot synchronously.
    const index = this.sessionGroupIndex.get(projectSlugKey(projectSlug));
    if (index) {
      for (const member of members) index.byInstance.delete(member);
      index.bySession = undefined;
    }
    this.notifyInstancesChange(projectSlug);
  }

  /** Latest log line per instance — the list's cheap follow-up poll. */
  async lastLogs(projectSlug: string): Promise<Record<string, string>> {
    await this.projectRoot(projectSlug);
    return this.deps.traceStore.lastLogs(projectSlug);
  }

  /** One instance's latest log line as memory holds it — no project root,
   * no restore, no disk (Story 60.3 hammoc_overview's cross-project read). */
  lastLogInMemory(projectSlug: string, instanceId: string): string | undefined {
    return this.deps.traceStore.lastLog(projectSlug, instanceId);
  }

  /** Process exit: write the execution trees still waiting for their
   * debounced snapshot. */
  flushTraces(): void {
    this.deps.traceStore.flush();
  }

  /** Test hook — cancel the open progress-throttle windows. */
  disposeTimers(): void {
    for (const timer of this.progressWindows.values()) clearTimeout(timer);
    this.progressWindows.clear();
    this.progressPending.clear();
  }
}

/** The product hub over the shared registry and ledger. */
export const scriptRunnerHub = new ScriptRunnerHubService({
  registry: sharedScriptRunnerRegistry,
  ledger: sharedSessionOwnershipLedger,
  traceStore: new RunnerTraceStore({ instanceDir: (projectSlug, instanceId) => getInstanceDir(projectSlug, instanceId) }),
  resolveProjectRoot: (projectSlug) => ensureRunnerProjectRoot(projectSlug),
  makeEngine: (projectSlug, projectRoot) => new ProductScriptEngine({ projectSlug, workingDirectory: projectRoot }),
  listRestoreFailures: (projectSlug) => listRestoreFailures(projectSlug),
  followMovedProject: (projectSlug) => whereMovesMayHaveTakenSlug(projectSlug),
  readSessionMetadata: async (projectSlug, projectRoot, sessionIds) => {
    const results = await Promise.allSettled([
      sessionService.getSessionIndexEntries(projectSlug, sessionIds),
      projectService.readSessionNames(projectRoot),
    ]);
    const entries = results[0].status === 'fulfilled' ? results[0].value : new Map();
    const names = results[1].status === 'fulfilled' ? results[1].value : {};
    for (const result of results) {
      if (result.status === 'rejected') log.warn(`runner session metadata unavailable: ${String(result.reason)}`);
    }
    return new Map(sessionIds.map((sessionId) => {
      const entry = entries.get(sessionId);
      const name = names[sessionId];
      const title = (typeof name === 'string' ? name : '') || sessionService.truncateFirstPrompt(entry?.firstPrompt ?? '', 120);
      return [sessionId, { title, ...(entry ? { provider: entry.provider ?? 'claude' } : {}) }];
    }));
  },
});
