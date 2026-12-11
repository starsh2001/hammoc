/**
 * Host-side script runner (Story 52.1, AC1/AC4/AC5).
 *
 * Owns everything with a real effect: the persistent checkpoint (3-state
 * intent→sent→completed, synchronous writes), per-path prefix replay matching
 * (ONE replay entry per (family, path, seq) and ONE judgment — judgeCall —
 * for prompts, session acquisitions, child runs and file reads: latest record
 * wins, path-scoped divergence), the recovery ladder for unfinished prompts,
 * session-ownership enforcement through the
 * shared ledger (sessionOwnership.ts — Story 52.2: load boundary judgment,
 * one writer per session, explicit release; since ISSUE-161 the ledger gates
 * only machine-fired input — people talk in an owned session freely and take
 * turns with the runner), turn-boundary pause/resume, the error-pause state machine,
 * the retry/hang-warning policy (policy.ts), and the concurrent-turn slot
 * semaphore.
 *
 * The four inherited algorithms are ports from the 51.3 spike at the
 * algorithm level with rewritten bodies (hard constraint 5).
 */
import { fork, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../../utils/logger.js';
import { CheckpointStore, type InstanceMeta } from './checkpointStore.js';
import {
  ScriptRunnerError,
  SCRIPT_RUNNER_ERRORS,
  toScriptRunnerError,
  type ScriptRunnerErrorCode,
} from './errors.js';
import {
  assertTransition,
  isTerminal,
  mapPersistedStateAfterRestart,
  PROCESS_EXIT_REASON,
  type LifecycleState,
} from './stateModel.js';
import {
  CONTAINER_ENV_ALLOWLIST,
  cutFlat,
  EXEC_SITE_LOOPS_MAX,
  EXEC_SITES_MAX,
  LOG_PATH_MAX_CHARS,
  LOG_PATHS_MAX,
  SCRIPT_LOG_LINE_MAX_CHARS,
  ISOLATE_NODE_FLAGS,
  DEFAULT_CONTAINER_BOOT_LIMIT_MS,
  DEFAULT_CONTAINER_MAX_OLD_SPACE_MB,
  DEFAULT_CPU_BUDGET_MS,
  DEFAULT_ENGINE_TURN_WARNING_MS,
  DEFAULT_HEARTBEAT_GAP_LIMIT_MS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_TOTAL_CALL_BUDGET,
  MAX_AUTO_RESEND_RETRIES,
  MAX_CHECKPOINT_RECORDS,
  MAX_RECORDED_RANDOM_BYTES,
  MAX_SESSION_BINDS,
  MAX_CHILD_INSTANCE_DEPTH,
  MAX_LIVE_CONTAINERS,
  PROJECT_FILE_MAX_BYTES,
  PROJECT_FILE_MAX_READS,
  PROJECT_FILE_TOTAL_MAX_BYTES,
  SESSION_PERMISSION_MODES,
  permissionModeWidens,
} from './policy.js';
import { sharedTurnSlots, TurnSlots } from './turnSlots.js';
import {
  sharedSessionOwnershipLedger,
  type SessionOwner,
  type SessionOwnershipLedger,
} from './sessionOwnership.js';
import { persistRunnerLocks } from './lockTable.js';
import {
  assertScriptIsolationAvailable,
  getScriptIsolationStatus,
  settledScriptIsolationStatus,
  type ScriptIsolationStatus,
} from './isolationAvailability.js';
import { NamedSessionStore } from './namedSessionStore.js';
import type {
  CallOutcomeRecord,
  CheckpointRecord,
  ContainerToHost,
  EngineTurnResult,
  ExecutionSite,
  RecoveryJudgment,
  RunOutcome,
  ScriptEngine,
  TraceSink,
} from './types.js';
import type { DiskSpaceWait, RunnerInterjectionSource, RunnerTurnSlotWait } from '@hammoc/shared';

const log = createLogger('scriptRunner');

// The container entry is forked as a separate process. Under tsx/vitest this
// module's URL ends in .ts and the child needs the tsx loader; from the tsc
// build both resolve to .js and plain node runs it.
const runningFromTs = import.meta.url.endsWith('.ts');
const containerEntryPath = fileURLToPath(
  new URL(runningFromTs ? './containerRuntime.ts' : './containerRuntime.js', import.meta.url),
);

/**
 * Child-instance factory (Story 52.3, SM Decision 1). The host never imports
 * the registry — the registry BINDS a spawner into runner options (tests
 * inject their own, the 52.1 store/engine-injection precedent). spawn()
 * creates a REAL registry instance (own CheckpointStore + ScriptRunner);
 * attach() rebuilds a runner over an existing child's checkpoint (the
 * reattach path for unfinished children after a parent restart/resume).
 */
export interface SpawnChildArgs {
  scriptName: string;
  source: string;
  /** Plain JSON data — the container validated the serialization boundary. */
  invocationArgs: unknown;
  parentInstanceId: string;
  rootInstanceId: string;
  depth: number;
  /** The parent's remaining total-call budget (RU-14 2nd-pass #14). */
  totalCallBudget: number;
  /** The parent's permission ceiling (2026-10 unattended-mode change) — a
   * ceilinged tree's children inherit and persist it in their own meta, so
   * a nested run() can never widen past the valve. */
  permissionModeCeiling?: string;
  /** Story 58.2 unattended flag — inherited like the ceiling. */
  unattended?: boolean;
  /** The parent's run level — inherited like the ceiling. */
  runLevel?: string;
  /** The tree's shared live budget pool (RU-14 3rd-pass #7). */
  budgetPool?: BudgetPool;
}

/**
 * A tree-wide, LIVE total-call budget (RU-14 3rd-pass #7). Every instance of
 * a tree draws from the same object on each engine send and each spawn, so
 * parallel children cannot each receive "the whole remainder" — the earlier
 * charge-at-completion scheme let N parallel children overspend N-fold.
 * In-memory: every charge is exactly one intent/spawn record, so the pool's
 * `used` always equals the tree's recorded sends; the root re-derives it from
 * every member's checkpoint on disk at launch (5th-pass #5) — unfinished,
 * never-reattached and abandoned members included.
 */
export interface BudgetPool {
  used: number;
  total: number;
}

/** What the spawner needs to mint a run born in a held conversation
 * (2026-10-09) — a spawn's linkage and budget, an ad-hoc source allowed. */
export interface AdoptChildSpawnArgs extends Omit<SpawnChildArgs, 'scriptName'> {
  /** A saved script's name; absent = an ad-hoc source. */
  scriptName?: string;
  /** Display base of an ad-hoc source ("label #N"). */
  label?: string;
  /** The held conversation whose turn launched it. */
  originSessionId: string;
}

export interface ChildSpawner {
  spawn(args: SpawnChildArgs): { instanceId: string; runner: ScriptRunner };
  /** Mint a run born in a conversation the tree holds (2026-10-09 —
   * ScriptRunner.adoptChild). Absent where no conversation can launch one
   * (the dry run). */
  adopt?(args: AdoptChildSpawnArgs): { instanceId: string; runner: ScriptRunner };
  /** `budgetPool` joins a runner rebuilt from disk to the tree's live pool. */
  attach(childInstanceId: string, budgetPool?: BudgetPool): ScriptRunner | undefined;
}

/** A run born in a conversation this tree holds (ScriptRunner.adoptChild). */
export interface AdoptChildArgs {
  /** Source to run — a saved script's, resolved by the launcher, or ad-hoc. */
  source: string;
  /** A saved script's name; absent = an ad-hoc source. */
  scriptName?: string;
  /** Display base of an ad-hoc source. */
  label?: string;
  /** Invocation arguments, validated by the launcher. */
  invocationArgs?: unknown;
  /** The held conversation whose turn launched it. */
  originSessionId: string;
  /** Depth of the member holding that conversation: the run nests one level
   * below it, so runs born in each other's conversations meet the depth cap
   * like nested run() calls do. */
  originDepth: number;
  /** The launching conversation's permission mode (the MCP one-way valve) —
   * narrowed against the tree's own ceiling. */
  permissionModeCeiling?: string;
  /** The launch's run level — narrowed against the tree's own run level. */
  runLevel?: string;
}

export interface ScriptRunnerOptions {
  store: CheckpointStore;
  engine: ScriptEngine;
  /** Shared turn-slot semaphore to consume — defaults to the module-shared
   * SERVER-GLOBAL one (Story 52.4, AC4); tests inject a fresh TurnSlots per
   * scenario. The registry's runnerOptions propagation carries the same
   * object into every child, so a whole tree shares one cap. */
  turnSlots?: TurnSlots;
  /** Structured trace sink (Story 52.6, AC2 — SM Decision 3): the host calls
   * it at its instrumentation points; the dry-run module injects a collector
   * that assembles the execution tree. Absent = zero-cost no-op. */
  traceSink?: TraceSink;
  /** Project root for readProjectFile (Story 52.4, AC3). INJECTED stand-in —
   * the runner is not wired to a real project filesystem yet (the 52.2
   * ledger / 52.3 resolver precedent); absent = defined error, an explicit
   * non-target. */
  projectRoot?: string;
  /** Per-instance total-call budget override (policy.ts default). */
  totalCallBudget?: number;
  /** Shared tree budget pool — children receive the root's; absent = this
   * instance owns a fresh pool (it is a root). */
  budgetPool?: BudgetPool;
  /** Container heartbeat period override (policy.ts default). */
  heartbeatIntervalMs?: number;
  /** Heartbeat-gap kill threshold override (policy.ts default). */
  heartbeatGapLimitMs?: number;
  /** Container boot deadline override — fork to first heartbeat (policy.ts default). */
  containerBootLimitMs?: number;
  /** Cumulative container JS-CPU budget override (policy.ts default). */
  cpuBudgetMs?: number;
  /** Container V8 old-space cap override in MiB (policy.ts default). */
  containerMaxOldSpaceMb?: number;
  /** Per-turn hang-risk warning threshold (policy.ts default). */
  engineTurnWarningMs?: number;
  /** Automatic resends per call when failure is confirmed pre-acceptance. */
  maxAutoResendRetries?: number;
  /** Test hook: request an instance-wide pause once N calls have completed. */
  pauseAfterCompletedCalls?: number;
  /** Checkpoint record budget override (policy.ts MAX_CHECKPOINT_RECORDS). */
  maxCheckpointRecords?: number;
  /** Server-wide live container cap override (policy.ts MAX_LIVE_CONTAINERS). */
  maxLiveContainers?: number;
  /** Ownership ledger to enforce against — defaults to the module-shared
   * single source; tests inject a fresh one per scenario. */
  ownershipLedger?: SessionOwnershipLedger;
  /** Named-session store — defaults to the project's store under the same
   * root the checkpoint store resolved. */
  namedSessions?: NamedSessionStore;
  /** name→source resolver for saved-script calls (Story 52.3) — INJECTED:
   * the product resolver is the file-based one the product wiring registers
   * (Story 54.2, scriptAssetService). Unregistered names fail with the
   * defined UNKNOWN_SCRIPT_NAME error. */
  resolveScript?: (name: string) => string | undefined;
  /** Child-instance factory — the registry binds one; tests inject directly.
   * run() without a spawner is a defined INVALID_STATE error. */
  childSpawner?: ChildSpawner;
  /** Session-provider lookup for the engine-support guard (Story 52.5, AC5 /
   * SM Decision 5). INJECTED (the 52.2 ledger / 52.4 projectRoot precedent):
   * the product wiring registers sessionService.getSessionProvider on every
   * registry-built runner since Story 54.1 (consumed, never modified —
   * scriptRunnerProductWiring). Absent (tests, and the dry-run preview —
   * mock engine, registry bypassed) = the runner has no
   * provider axis to judge (NOT a
   * silent "assume claude": with no resolver a LOADED session carries no
   * provider evidence at all; engine-specified creations (55.3) carry their
   * axis in the acquisition itself — the axis never derives from this
   * resolver, though the recovery-judgment guard still consults it).
   * A resolver answering a provider outside SUPPORTED_SESSION_PROVIDERS
   * makes every load/judgment of that session a defined immediate failure —
   * a judge silently reading a session of a provider it cannot honestly
   * read is structurally impossible (supported providers route to their own
   * judge via the engine axis — codex to the rollout judge since 55.3).
   * `undefined` from the resolver follows the product read
   * point's back-compat rule (absent record = claude). */
  resolveSessionProvider?: (
    sessionId: string,
  ) => string | undefined | Promise<string | undefined>;
  /** Load-target check (Story 54.1, AC4 / SM Decision 4 — the RU-14 10th-pass
   * handover): the engine-agnostic core cannot know whether a session exists
   * or belongs to this project, so the product injects the judgment. Called
   * once per FRESH id/name load, right after the provider guard and before
   * the load boundary — never on replay, never on recovery judgment. Throwing
   * fails the load before any ownership is taken. Absent = today's behavior. */
  verifyLoadTarget?: (sessionId: string) => void | Promise<void>;
  /** Permission ceiling for every Claude turn this instance fires (2026-10
   * unattended-mode change): set on MCP-originated spawns to the CALLING
   * session's mode (persisted in instance meta; the registry re-injects it
   * on restore and propagates it into children), so a model cannot launder
   * autonomy it does not have through a runner script — the 40.2 one-way
   * valve. `session({ permissionMode })` wider than the ceiling is a defined
   * acquisition error; the adapter clamps the per-turn DEFAULT (the
   * project's effective mode) down to the ceiling. A screen launch carries the
   * run level the person confirmed; absent = no ceiling. */
  permissionModeCeiling?: string;
  /** Story 58.2 unattended flag (hammoc_project_ask instances): approval and
   * question requests on this instance's turns are auto-denied instead of
   * parked. Persisted in meta, re-read on restore, inherited by children.
   * Absent = attended. */
  unattended?: boolean;
  /** Run level ('auto' | 'bypassPermissions'): the run never waits for a
   * tool approval. Rides every engine send; persisted in meta, re-read on
   * restore, inherited by children. Absent = a pre-run-level instance. */
  runLevel?: string;
}

/** Providers whose sessions this runner can drive AND judge (Story 52.5).
 * 'claude' covers the SDK path; the CLI path shares the same Claude JSONL
 * transcript (and is product-blocked anyway — ISSUE-132). 'codex' joined in
 * Story 55.3: the product adapter drives codex sessions through the existing
 * spawn/resume entry points and judges them via the 52.5 rollout judge
 * (content+occurrence mode). Anything else stays a defined immediate
 * failure (UNSUPPORTED_ENGINE_SESSION). */
export const SUPPORTED_SESSION_PROVIDERS: readonly string[] = ['claude', 'codex'];

/** Engine values session({ engine }) accepts (Story 55.3, SM Decision 1). */
const SESSION_ENGINE_VOCABULARY: readonly string[] = ['claude', 'codex'];

/**
 * One script-supplied value inside an acquisition request key (RU-14.1 v2
 * #8/#9). The key joins its components with `+…:` separators, so a value is
 * written bare only when it holds neither `+` nor `"` — every ordinary name,
 * id, mode and fork point, byte-identical to the keys checkpoints already
 * hold. A string that does is written as a JSON string (it starts with `"`),
 * and a non-string — always a validation failure, recorded honestly — as
 * `""` + its JSON. The three forms cannot be mistaken for each other or for
 * a separator, so two different calls never share a key. Total over every
 * value the isolate can send (plain JSON data): it never throws.
 */
function keyValue(value: unknown): string {
  if (typeof value !== 'string') return `""${JSON.stringify(value) ?? 'undefined'}`;
  return /[+"]/.test(value) ? JSON.stringify(value) : value;
}

/** Append the permission-mode component to an acquisition request key
 * (2026-10 unattended-mode change). Absent = byte-identical key (every
 * pre-change checkpoint replays unchanged); an invalid value is encoded
 * honestly for the failure record, like the engine component. */
function withModeSuffix(request: string, permissionMode?: unknown): string {
  if (permissionMode === undefined) return request;
  return `${request}+mode:${keyValue(permissionMode)}`;
}

/** The narrower of two permission ceilings (absent = no ceiling) — a run
 * born in a held conversation stays inside both the tree's valve and the
 * launching conversation's mode. */
function narrowerCeiling(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return permissionModeWidens(a, b) ? a : b;
}

/** THE read point for "is this acquisition request a NEW-session creation?"
 * (RU-14 14th-pass #1). The request-key family grew in 55.3 ('create' →
 * 'create:codex' for an engine-specified creation) and the recovery rule
 * that consumes it was not updated — every consumer must judge through this
 * one function so the next key extension cannot silently miss one. The
 * 2026-10 mode component ('create+mode:…') is content, not target shape —
 * strip it before judging. */
function isCreationRequest(request: string | undefined): boolean {
  const base = request?.split('+mode:', 1)[0];
  return base === 'create' || base === 'create:codex';
}

/** Script containers alive right now, server-wide (7th-pass #6) — counted by
 * real process lifetime (fork → 'exit'). */
let liveContainerCount = 0;

/** Script containers alive right now, server-wide (diagnostics/tests). */
export function liveScriptContainers(): number {
  return liveContainerCount;
}

/** In-memory diagnostic logs (events, callOutcomes) keep at most this many
 * entries (6th-pass #5); each event line at most this many characters. */
const DIAGNOSTIC_LOG_CAP = 10_000;
const DIAGNOSTIC_ENTRY_MAX_CHARS = 2_000;

/** A root-relative path leaves the root — judged per SEGMENT (5th-pass #14):
 * `..notes/x` is an ordinary name inside the project, not an escape. */
function escapesRoot(rel: string): boolean {
  return /^\.\.(?:[\\/]|$)/.test(rel) || nodePath.isAbsolute(rel);
}

/** Call content of a run() — the spawn record's matching key, as one string.
 * Total over every value the isolate can send (verify RU-14.1 v2 #9): it is
 * built outside the op's `try`, so it must never throw. A non-string name —
 * always a validation failure, recorded honestly — is written as JSON with no
 * NUL anywhere (JSON escapes it), while every string-name key holds the NUL
 * separator, so the two forms never share a key. */
function childRequestOf(name: unknown, args: unknown): string {
  const argsJson = JSON.stringify(args ?? null);
  if (typeof name !== 'string') return `${JSON.stringify(name) ?? 'undefined'}\u0001${argsJson}`;
  return `${name}\u0000${argsJson}`;
}

/** Call content of a saveAs (RU-14.1 v2 #2): the name and the session bound. */
function bindRequestOf(name: string, sessionId: string): string {
  return `${name}\u0000${sessionId}`;
}

/** An execution-site snapshot in the shape the isolate posts, copied field by
 * field; null when anything is off (only a tampered container sends that). */
function parseExecutionSites(raw: unknown): ExecutionSite[] | null {
  const line = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 1;
  const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
  if (!Array.isArray(raw) || raw.length > EXEC_SITES_MAX) return null;
  const sites: ExecutionSite[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) return null;
    const s = item as Record<string, unknown>;
    if (typeof s.path !== 'string' || s.path.length > LOG_PATH_MAX_CHARS || !line(s.line) || !line(s.endLine)) return null;
    if (!Array.isArray(s.loops) || s.loops.length > EXEC_SITE_LOOPS_MAX) return null;
    const loops: ExecutionSite['loops'] = [];
    for (const l of s.loops as unknown[]) {
      if (typeof l !== 'object' || l === null) return null;
      const { line: at, count: n, total } = l as Record<string, unknown>;
      if (!line(at) || !count(n) || (total !== undefined && !count(total))) return null;
      loops.push(total === undefined ? { line: at, count: n } : { line: at, count: n, total });
    }
    sites.push({ path: s.path, line: s.line, endLine: s.endLine, loops });
  }
  return sites;
}

/** The four call families whose results are external state (contract
 * §결정성 경계). Every one is judged by the SAME replay rule (judgeCall),
 * masked by the same divergence walk and carries the same failure story. */
type CallFamily = 'prompt' | 'session' | 'child' | 'file' | 'release' | 'bind';
/** The families whose delivered failures are recorded — a saveAs (bind)
 * failure re-executes on replay, as it always did. */
type FailureFamily = Exclude<CallFamily, 'bind'>;

/** A script's session handle in this generation. */
interface SessionHandle {
  path: string;
  seq: number;
  sessionId: string | null;
  released: boolean;
  releasedAt?: number;
  /** Engine axis fixed at acquisition (Story 55.3): the engine option on a
   * creation, or the resolved provider on an id/name load. Absent = the
   * pre-55.3 Claude path. Send and judge carry it to the adapter. */
  engine?: string;
  /** Permission-mode axis fixed at acquisition (2026-10 unattended-mode
   * change): the validated `session({ permissionMode })` choice. Absent =
   * the adapter resolves the project's effective mode per turn. */
  permissionMode?: string;
  /** Story 61.12: a fork the engine makes with the first prompt (deferred) —
   * its origin and fork point ride the send while the handle has no session,
   * and `request` (the acquisition's) is what the materialization records.
   * Kept on a replayed fork too, so a first turn whose session never
   * materialized can fork again. */
  fork?: { originSessionId: string; atMessageUuid?: string; request: string };
}

/** A failure delivered to the script this generation (retraction evidence). */
interface GenFailure {
  op: FailureFamily;
  path: string;
  seq: number;
  progressed: boolean;
  opId?: number;
}

type CallAttempt =
  | {
      kind: 'prompt';
      stage: 'intent' | 'sent';
      sessionId: string | null;
      promptUuid: string;
      /** The intent's session was already known → the send went down the
       * resume path, which PLANTS promptUuid into the transcript (2nd-pass #11). */
      uuidPlanted: boolean;
      /** The attempt was a ② continue nudge (4th-pass #9). */
      continuation: boolean;
      /** Codex: the engine turn it opened (ISSUE-161) — the judge's key. */
      turnId?: string;
      /** The intent's priorOccurrences (RU-14.1 v2 #1). */
      priorOccurrences?: number;
    }
  | { kind: 'child'; childInstanceId: string; scriptName: string; args: unknown }
  /** A deferred (SDK) session acquired but not materialized yet (3rd-pass #1). */
  | { kind: 'deferred' };

/**
 * ONE replay entry per (family, path, seq) — the consolidated shape every
 * call family is judged through (RU-14 5th-pass consolidation). Before it,
 * each family kept its own index, its own log-position bookkeeping, its own
 * request comparison and its own failure replay, so every cross-cutting rule
 * (target matching, position-based masking, failure retraction) had to be
 * re-implemented per family — which is where four review rounds of
 * regressions came from.
 */
interface CallEntry {
  /** Call content compared on replay (prompt text / acquisition request /
   * run name+args / relPath). Absent on pre-fix records = matching. */
  request?: string;
  /** The recorded failure at this key was RETRACTED (uncaught — the retry
   * contract fired); cleared by a newer failure (10th verify). */
  retracted?: boolean;
  /** Log position of the latest attempt at this key — the divergence cut
   * (2nd-pass #5) and the user-release comparison point (2nd-pass #9). A
   * deferred session keeps the position where session() ran (3rd-pass #1). */
  ord: number;
  /** prompt: the target session at record time (null = not materialized). */
  sessionId?: string | null;
  /** session acquisition: recorded fork origin, preserved on replay. */
  parentSessionId?: string;
  /** prompt: the handle's acquisition position — the target while
   * `sessionId` is null (4th-pass verification). */
  handle?: string;
  /** Settled success: prompt response / session id / child result / file content. */
  result?: { value: unknown };
  /** Delivered failure (RU-14 #11, 4th-pass #10) — replay re-throws it. */
  failure?: { code: string; message: string };
  /** An attempt `result` has not settled — replay reattaches/recovers it. */
  attempt?: CallAttempt;
  /** prompt: log position of the latest interjection record at this key
   * (Story 59.1). An attempt that started before it never delivers its
   * completion — the call goes to recovery and asks again. */
  interjectedOrd?: number;
  /** prompt: the attempt the recorded result settled — pending again when
   * an answer-invalidated record withdraws that result. */
  settledAttempt?: CallAttempt;
}

type ReplayVerdict =
  | { verdict: 'ok'; entry: CallEntry }
  | { verdict: 'fail'; entry: CallEntry }
  | { verdict: 'pending'; entry: CallEntry }
  | { verdict: 'fresh'; superseded?: CallEntry };

function splitCallKey(key: string): [CallFamily, string] {
  const i = key.indexOf('|');
  return [key.slice(0, i) as CallFamily, key.slice(i + 1)];
}

/** How an instance ENDED — the shape waitForEnd() resolves with. */
export type InstanceEnd = { status: 'completed'; value: unknown } | { status: 'aborted' };

/**
 * Why a pause is requested (Story 59.1, AC4) — memory only. The request
 * itself stays the separate `pauseRequested` value; the causes decide one
 * thing: whether dropping one of them lifts the stop (an interjected message
 * the engine never took). Interjection causes rebuild from their records.
 */
export type PauseCause =
  | { kind: 'user' | 'ancestor-pause' | 'ancestor-halt' | 'abandoned' }
  | { kind: 'interjection'; id: string };

/** A prompt call a message reached while it was in progress (Story 59.1). */
export interface InterjectedStep {
  path: string;
  seq: number;
  /** interjected-step: the turn had not ended; answer-invalidated: its
   * answer was recorded but not yet delivered to the script. */
  record: 'interjected-step' | 'answer-invalidated';
}

/** What recordInterjection did (Story 59.1, AC3). */
export type InterjectionOutcome =
  | { status: 'not-interjection' }
  | {
      status: 'recorded';
      steps: InterjectedStep[];
      /** An already-stopped run took the hold just now — the moment the
       * "stopped by an interjection" notice is due (59.3). */
      holdRaisedWhileStopped: boolean;
    }
  | {
      /** requireConsent was asked and a step is in progress there: nothing
       * was recorded (Story 60.2, SM 결정 2). `running` tells the caller
       * whether the push would stop the run or only void an answer. */
      status: 'consent-required';
      steps: InterjectedStep[];
      running: boolean;
    }
  | {
      status: 'write-failed';
      /** answer-invalidated: the recorded answer is still valid — the caller
       * must NOT hand the message on (it would be mixed into an answer the
       * script then receives); it goes back to the input box. */
      failedRecord: 'interjected-step' | 'answer-invalidated' | 'interjection-hold';
    };

/** The interjection hold a checkpoint's records leave on (latest wins). */
export function interjectionHoldOf(records: readonly CheckpointRecord[]): boolean {
  let on = false;
  for (const record of records) if (record.type === 'interjection-hold') on = record.on;
  return on;
}

/** The interjection a held run shows (Story 59.3, AC2): the conversation it
 * reached, and who sent it — `source` absent on a record written before 59.3. */
export interface HeldInterjection {
  sessionId: string;
  source?: RunnerInterjectionSource;
  /** Every message recorded as an interjection since the hold was last
   * switched off, oldest first — a queued message's id is its queue item's,
   * so a screen can tell one that has not left the queue yet (RU-15.2 v2 #25). */
  causeIds: string[];
}

/** The hold a checkpoint's records leave on and what holds it (Story 59.3,
 * AC2): the latest interjection record since the hold was last switched off
 * — the record that switches it on precedes its hold-on record. */
export function interjectionStateOf(records: readonly CheckpointRecord[]): { held: boolean; cause?: HeldInterjection } {
  let on = false;
  let cause: HeldInterjection | undefined;
  for (const record of records) {
    if (record.type === 'interjection-hold') {
      on = record.on;
      if (!on) cause = undefined;
    } else if (record.type === 'interjected-step' || record.type === 'answer-invalidated') {
      cause = heldInterjectionOf(record, cause);
    }
  }
  return on && cause ? { held: true, cause } : { held: on };
}

/** The first prompt this run sent into `sessionId` (Story 59.3) — the title
 * of a conversation the session index has not recorded yet (its entry lands
 * when the turn's stream ends, after the stop is announced). A new
 * session's intent carries no id yet, so the sent/completed record of the
 * same call names it. */
export function runnerFirstPromptOn(records: readonly CheckpointRecord[], sessionId: string): string | undefined {
  const prompts = new Map<string, string>();
  for (const record of records) {
    if (record.type === 'intent') {
      if (record.sessionId === sessionId) return record.prompt;
      prompts.set(`${record.path}|${record.seq}`, record.prompt);
    } else if ((record.type === 'sent' || record.type === 'completed') && record.sessionId === sessionId) {
      return prompts.get(`${record.path}|${record.seq}`) ?? (record.type === 'completed' ? record.prompt : undefined);
    }
  }
  return undefined;
}

/** The interjection `record` makes the latest, after `previous` (the latest
 * one since the hold was last switched off): its cause ids gain the record's,
 * once — a queued message is recorded again when it leaves the queue. */
function heldInterjectionOf(
  record: { sessionId: string; causeId?: string; source?: RunnerInterjectionSource },
  previous: HeldInterjection | undefined,
): HeldInterjection {
  const causeIds = (previous?.causeIds ?? []).filter((id) => id !== record.causeId);
  if (typeof record.causeId === 'string') causeIds.push(record.causeId);
  return { sessionId: record.sessionId, ...(record.source !== undefined ? { source: record.source } : {}), causeIds };
}

/** The call a record STARTS (Story 59.1 delivery evidence) — a new attempt,
 * acquisition, spawn, read, release, parallel opening or recorded value.
 * Settlements (completed, failures, sent, child results) start nothing. */
function startedCallOf(record: CheckpointRecord): { key: string; path: string } | undefined {
  switch (record.type) {
    case 'intent':
      return { key: `prompt|${record.path}|${record.seq}`, path: record.path };
    case 'session-created':
      return record.materialized ? undefined : { key: `session|${record.path}|${record.seq}`, path: record.path };
    case 'session-loaded':
    case 'session-deferred':
      return { key: `session|${record.path}|${record.seq}`, path: record.path };
    case 'child-spawned':
      return { key: `child|${record.path}|${record.seq}`, path: record.path };
    case 'session-released':
      return { key: `release|${record.path}|${record.seq}`, path: record.path };
    case 'session-saved':
      // Positioned since RU-14.1 v2 #2; a pre-fix binding names no call site.
      return record.path !== undefined && record.seq !== undefined
        ? { key: `bind|${record.path}|${record.seq}`, path: record.path }
        : undefined;
    case 'branch-opened':
      return { key: `branch|${record.path}|${record.index}`, path: record.path };
    case 'determinism':
      return record.kind === 'child-result' ? undefined : { key: `${record.kind}|${record.path}|${record.seq}`, path: record.path };
    default:
      return undefined;
  }
}

/**
 * Was this completion delivered, judged from the log alone (Story 59.1 — SM
 * Decision 2, the restored-run rule)? Yes when a call that had not started
 * yet when it was recorded later starts on its path or an enclosing one — the
 * script took the answer and moved on. A call already started before it (its
 * retry included) proves nothing: under a pending pause a running turn still
 * records. Errs only toward "not delivered" — a costlier ask, never a mixed
 * answer passed on.
 */
function deliveredPerLog(records: readonly CheckpointRecord[], path: string, seq: number, promptUuid?: string): boolean {
  let at = -1;
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r.type === 'completed' && r.path === path && r.seq === seq && (promptUuid === undefined || r.promptUuid === promptUuid)) {
      at = i;
      break;
    }
  }
  if (at < 0) return false;
  const startedBefore = new Set<string>();
  for (let i = 0; i <= at; i++) {
    const started = startedCallOf(records[i]);
    if (started) startedBefore.add(started.key);
  }
  for (let i = at + 1; i < records.length; i++) {
    const started = startedCallOf(records[i]);
    if (!started || startedBefore.has(started.key)) continue;
    if (started.path === path || path.startsWith(`${started.path}.`)) return true;
  }
  return false;
}

/** Ops identified by a logical (path, seq) — replay-matched and traced. */
const PATH_BEARING_OPS = new Set(['sessionOpen', 'prompt', 'runScript', 'readProjectFile', 'sessionRelease', 'sessionSaveAs']);

/** The isolate's counter family of each path-bearing op (its per-path seq). */
const OP_COUNTER_KIND: Record<string, string> = {
  sessionOpen: 'session',
  prompt: 'prompt',
  runScript: 'child',
  readProjectFile: 'projectFile',
  sessionRelease: 'release',
  sessionSaveAs: 'bind',
};

/** The isolate's counter family of each recorded value kind. */
const VALUE_COUNTER_KIND: Record<string, string> = {
  time: 'time',
  perf: 'perf',
  random: 'random',
  bytes: 'bytes',
  'project-file': 'projectFile',
};

/** The replay index's call family ↔ the isolate's counter family. */
const FAMILY_COUNTER_KIND: Record<CallFamily, string> = {
  prompt: 'prompt',
  session: 'session',
  child: 'child',
  file: 'projectFile',
  release: 'release',
  bind: 'bind',
};

/**
 * The (isolate counter family, path, seq) a record starts, fails or holds the
 * value of — the key its origin (RecordOrigin, RU-14.2 v2 verify10 신규-A) is
 * kept under. Settlements that start nothing (completed, sent, a child's
 * result, a materialized session) leave the origin their call's start set.
 */
function originKeyOf(record: CheckpointRecord): string | undefined {
  switch (record.type) {
    case 'intent':
      return `prompt|${record.path}|${record.seq}`;
    case 'session-created':
      return record.materialized ? undefined : `session|${record.path}|${record.seq}`;
    case 'session-loaded':
    case 'session-deferred':
      return `session|${record.path}|${record.seq}`;
    case 'child-spawned':
      return `child|${record.path}|${record.seq}`;
    case 'session-released':
      return `release|${record.path}|${record.seq}`;
    case 'session-saved':
      return record.path !== undefined && record.seq !== undefined ? `bind|${record.path}|${record.seq}` : undefined;
    case 'call-failed':
      return `${FAMILY_COUNTER_KIND[record.op ?? 'prompt']}|${record.path}|${record.seq}`;
    case 'branch-opened':
      return `parallel|${record.path}|${record.index}`;
    case 'determinism': {
      const kind = VALUE_COUNTER_KIND[record.kind];
      return kind === undefined ? undefined : `${kind}|${record.path}|${record.seq}`;
    }
    default:
      return undefined;
  }
}

/** The record fields for a message's timer flow (RecordOrigin) — a non-empty
 * string from the isolate with the script-clock time it was made at,
 * nothing for the body. */
function timerFlowField(timer: unknown, elapsed: unknown): { timer?: string; elapsed?: number } {
  if (typeof timer !== 'string' || timer === '') return {};
  return typeof elapsed === 'number' && Number.isFinite(elapsed) && elapsed >= 0 ? { timer, elapsed } : { timer };
}

export class ScriptRunner {
  /** Observability for tests/diagnostics — memory only, never persisted. */
  readonly events: string[] = [];
  readonly callOutcomes: CallOutcomeRecord[] = [];
  maxConcurrentTurns = 0;
  /** Budget observability (Story 52.4, AC6) — memory only, never persisted. */
  heartbeatsSeen = 0;
  lastReportedCpuMs = 0;

  private readonly store: CheckpointStore;
  private readonly engine: ScriptEngine;
  private readonly slots: TurnSlots;
  private readonly trace?: TraceSink;
  private readonly turnWarningMs: number;
  private readonly maxResends: number;
  private readonly projectRoot?: string;
  private readonly totalCallBudget: number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatGapLimitMs: number;
  private readonly containerBootLimitMs: number;
  private readonly cpuBudgetMs: number;
  private readonly containerMaxOldSpaceMb: number;
  private pauseAfterCompleted?: number;
  /** Instance-level permission ceiling (2026-10 unattended-mode change) —
   * see ScriptRunnerOptions.permissionModeCeiling. */
  private readonly permissionModeCeiling?: string;
  /** Story 58.2 — see ScriptRunnerOptions.unattended. */
  private readonly unattended?: boolean;
  /** See ScriptRunnerOptions.runLevel. */
  private readonly runLevel?: string;

  private lifecycle: LifecycleState = 'created';
  private source: string | null = null;
  private child: ChildProcess | null = null;
  /** Own containers killed but whose async 'close' has not yet decremented
   * the shared live count (SR-B verify 신규-3): a self-resume right after a
   * held pause reaches the capacity check in the same tick as the SIGKILL,
   * so its own dying container must not count against the cap. */
  private closingOwnContainers = 0;
  private outcomeResolve: ((o: RunOutcome) => void) | null = null;

  // replay index (rebuilt from the checkpoint at every start/resume): ONE
  // entry per (family, path, seq), keyed `${family}|${path}` → seq → entry.
  private calls = new Map<string, Map<number, CallEntry>>();
  private divergedPaths = new Set<string>();
  /** USER hand-backs (RU-14 #6), sessionId → log ordinal of the latest
   * release. A replayed acquisition is dead only when the release came AFTER
   * it (2nd-pass #9 — a later re-acquisition is a fresh, live handle). */
  private userReleasedSessions = new Map<string, number[]>();
  /** Records appended by THIS generation (7th-pass #4/#5 record budget) —
   * per run, so a script fixed after a budget kill can resume. */
  private recordCount = 0;
  private readonly maxRecords: number;
  private readonly maxLiveContainers: number;
  /** Container generation (RU-14 2nd-pass #4) — bumped at every launch. Async
   * work that began under an earlier generation (a slot/load waiter, a turn's
   * acceptance callback) must not act after a pause→resume. */
  private generation = 0;
  /** The generation whose script ended on its own — its tree is final: a
   * turn the script left in flight, aborted by the host afterwards, never
   * reached the script and is not traced. */
  private traceEndedGen = -1;
  /** Log position counter — every indexed record gets the next ordinal; a
   * divergence marker masks EVERY family on the path from the
   * diverged-against entry's position (RU-14 2nd-pass #5/#9). */
  private recordOrdinal = 0;
  /** The value this object completed with (11th pass — see waitForEnd). */
  private completedWith: { value: unknown } | null = null;
  /** Name bindings this instance recorded (11th pass budget). */
  private bindsRecorded = 0;
  /** Random bytes recorded by this instance (9th verify budget). */
  private randomBytesRecorded = 0;
  /** What THIS generation has judged, per path and call family (the count of
   * seqs — ops are judged in receipt order), and the branches it opened:
   * written into a divergence marker as the part of the path it keeps. */
  private genJudged = new Map<string, Map<CallFamily, number>>();
  /** Branches opened this generation, by parent path. */
  private genOpened = new Map<string, string[]>();
  /** Paths this generation told its container are answered live (RU-14.2 v2
   * #11) — sent once per path per generation. */
  private genLivePaths = new Set<string>();
  /** Calls of this generation that timer code made (verify10·verify11
   * 신규-A), by origin key → the timer flow that made them — the records
   * they write carry it as `timer` (appendRecord). */
  private genTimerKeys = new Map<string, { timer: string; elapsed?: number }>();
  /** Origin keys whose latest record timer code made → its flow and the
   * script-clock time it was made at (`true` = a record written before flows
   * were named or before they carried that time) — rebuilt from the
   * checkpoint with the other indexes; replayCounts counts them under their
   * flow. */
  private timerOrigin = new Map<string, { flow: string; elapsed: number } | true>();
  /** `api.log()` lines seen this generation, by path — the trace key of a
   * log line, so a replay's re-emitted logs replace their earlier nodes. */
  private genLogSeq = new Map<string, number>();
  /** The running generation's latest execution-site snapshot (hub progress
   * view) — memory only, reset when a container starts running the script. */
  private sites: ExecutionSite[] | undefined;
  /** The current container has not sent its first message yet — the trace
   * generation turns over when it does. */
  private generationPending = false;
  /** Handles the recorded timeline still holds at its end but this
   * generation has not replayed yet (8th verify), by session: `path#seq`.
   * The ledger's end state is held FOR them — a release decides against
   * them as against live handles. A replayed acquisition moves its entry to
   * the live handles; a divergence drops the ones it abandons. */
  private pendingHolders = new Map<string, Set<string>>();

  /** Failures DELIVERED to the script this generation (fresh or replayed),
   * and whether their path progressed since (RU-14 2nd-pass #2). On an
   * uncaught script end, the ones that never progressed are retracted — they
   * were not caught, so resume must retry them. */
  /** Keyed by `${op}|${path}|${seq}` — one delivery per call per generation
   * (8th pass: no linear scans on a catch-and-retry loop's hot path). */
  private genFailures = new Map<string, GenFailure>();
  /** The not-yet-progressed ones, by path (8th pass — noteProgress cost). */
  private unprogressed = new Map<string, Set<GenFailure>>();
  /** Parallel branches that settled this generation (6th-pass #3). */
  private settledBranches = new Set<string>();
  /** Parallels of this generation whose branches all returned — prefixes
   * `${path}.p${index}b` (8th pass): a NEW call under one is BRANCH_ENDED. */
  private endedBranches = new Set<string>();
  /** Errors thrown by replaying a recorded failure — never recorded twice. */
  private replayedFailures = new WeakSet<Error>();
  /** Name bindings this instance made in EARLIER generations, as consumable
   * counts per `${name}\0${sessionId}` (#20, 3rd-pass #10): a replayed
   * saveAs consumes one and is skipped; once consumed, a further saveAs is a
   * live call and binds (a same-run rebinding back to an earlier session is
   * honored). */
  private boundCounts = new Map<string, number>();
  /** Log position where each parallel branch path was opened (4th-pass #3). */
  private branchOpenOrd = new Map<string, number>();
  /** Children spawned or re-attached in THIS generation (3rd-pass #13) — the
   * awaiting-children join waits on these, never on a child an earlier
   * generation abandoned. */
  private genChildren = new Set<string>();
  /** A parent resumed while this instance's cascaded pause was still pending
   * (4th-pass #2): the pause completes as usual and the instance then
   * resumes itself. A pending pause is never withdrawn — replies it held
   * back die with the container and replay reproduces them. */
  private resumeAfterPause = false;
  /** Tree budget pool (3rd-pass #7) — the root's own, or the one it handed down. */
  private budgetPool: BudgetPool;
  /** This instance created the pool (a tree root or a standalone instance). */
  private ownsPool: boolean;
  /** Children ever spawned per this checkpoint (5th-pass #16) — scanned from
   * disk once, then kept current on spawn; the cascades walk it instead of
   * re-parsing the whole log on every pause/resume/release. Runs born in held
   * conversations are members too (2026-10-09 — child-adopted records). */
  private knownChildIds: Set<string> | null = null;
  /** The subset born in held conversations (child-adopted records) — the
   * members no replay reattaches, so the join and the resume reach them by
   * this list instead. Scanned with knownChildIds. */
  private knownAdoptedIds: Set<string> | null = null;
  /** Runners of those members, attached on first use. */
  private readonly adopted = new Map<string, ScriptRunner>();
  /** The end-of-body join in progress (awaiting-children): the script's
   * value and how many members it still waits for. A run born in a held
   * conversation during the wait joins it late (adoptChild). */
  private join: { value: unknown; remaining: number } | null = null;
  /** The pool reflects the tree's recorded spend — seeded at launch, or by an
   * adoption into a runner restored from disk that never launched here. */
  private poolSeeded = false;
  /** Stops of abandoned children still landing (5th-pass #1) — the join waits
   * for them before the tree may end and batch-release its locks. */
  private abandoning = new Set<Promise<void>>();
  /** Indexes reflect the checkpoint at least once in this process. */
  private indexesLoaded = false;
  /** The spend counter reflects the checkpoint (set by loadIndexes, kept
   * across releaseIndexes — the counter itself is not an index). */
  private sendsKnown = false;
  /** Last budget-watch tick — host-stall detection (3rd-pass #14). */
  private lastWatchTick = 0;
  /** readProjectFile budget accounting, reconstructed from records (#15). */
  private projectFileReads = 0;
  private projectFileBytes = 0;
  /** In-flight engine-turn aborts (RU-14 #2/#3): abort()/error-pause signal
   * these so a running turn is actually cut, not left running for up to the
   * full turn timeout after the instance stopped. */
  private inFlightAborts = new Map<AbortController, { sessionId: string | null; handle?: SessionHandle }>();
  /** Prompts of the current container waiting for a turn slot (RU-14.1 v2
   * #7) — called off when the container ends. */
  private slotWaits = new Set<AbortController>();
  /** Those of them that actually lined up because every slot was held
   * (RU-14.1 v2 #13) — the wait the views show. */
  private queuedSlotWaits = new Set<AbortController>();
  /** Whether the trace sink was last told the instance waits for a slot. */
  private reportedSlotWait = false;
  // time/random replay preload (Story 52.4): (kind, path, seq) latest-wins,
  // INDEPENDENT of divergence (SM Decision 2 — value sources carry no call
  // content, so divergence judgment does not apply to them).
  private timeRandomIdx = new Map<string, unknown>(); // `${kind}:${path}:${seq}` → value
  /** Engine send attempts so far (Story 52.4, AC5) — one per intent record,
   * so cache replays and harvests never count and the number reconstructs
   * from the checkpoint after a restart (a memory-only counter would reset on
   * restart and become a budget bypass — SM Decision 5). */
  private engineSendsUsed = 0;

  // sub-instance tree (Story 52.3) — children this runner spawned/reattached
  private readonly children = new Map<string, ScriptRunner>();
  /** child-result records already written by THIS runner's watchers (dedupe
   * across pause/resume generations of the same runner object). */
  private childResultsRecorded = new Set<string>();
  /** Tree identity from meta: registration name for the ownership ledger is
   * the ROOT; the end-of-instance release key stays the OWN instance id (a
   * child's end must not release the tree — contract ⑤). */
  private readonly rootInstanceId: string;
  private readonly depth: number;
  /** Resolvers waiting for this instance's END (completed/aborted) — the
   * parent's join/result watch. pause/error-pause do NOT settle these. */
  private endWaiters: Array<(end: InstanceEnd) => void> = [];

  // ownership enforcement (Story 52.2) — the shared ledger is the single
  // source of the lock; this runner contributes its pause/approval state
  // through ownerRef.hooks. Wiring real entry points stays out (hard
  // constraint 2 — session-unification epic).
  private readonly ledger: SessionOwnershipLedger;
  private readonly namedSessions: NamedSessionStore;
  private readonly ownerRef: SessionOwner;
  private readonly resolveScript?: (name: string) => string | undefined;
  private readonly childSpawner?: ChildSpawner;
  private readonly resolveSessionProvider?: ScriptRunnerOptions['resolveSessionProvider'];
  private readonly verifyLoadTarget?: ScriptRunnerOptions['verifyLoadTarget'];
  /** sessionId → pending approval/question request ids (contract ③). A real
   * runner turn can park several requests at once (parallel tool calls —
   * 2026-10 unattended-mode change), so the value is a stack; the harness
   * stand-in path keeps registering single entries through the same map. */
  private pendingRequests = new Map<string, string[]>();
  /** Sessions with a script prompt() in flight — one concurrent writer (②). */
  private writersInFlight = new Set<string>();
  /** Turns held by the disk-space wait, each with the volumes it waits on. */
  private diskWaits = new Map<symbol, DiskSpaceWait[]>();
  /** The last volume list reported through the trace sink. */
  private reportedDiskWait = '';
  /** Handles of this generation. `releasedAt`: the log position of the USER
   * release that killed a replayed handle (6th-pass #1) — calls recorded
   * before it still replay; anything after fails SESSION_RELEASED. */
  private sessionRefs = new Map<
    number,
    SessionHandle
  >();
  private nextRef = 1;

  // concurrency accounting (unit = turns in flight; the slot semaphore itself
  // is the shared TurnSlots object — Story 52.4 rewiring)
  private inFlightTurns = 0;

  // container budget watch (Story 52.4, AC6)
  private heartbeatWatch: NodeJS.Timeout | null = null;
  private lastHeartbeatAt = 0;
  /** Gap detection arms on the FIRST heartbeat — container boot/loader time
   * varies (tsx vs built js) and must not read as a runaway. */
  private heartbeatArmed = false;

  // pause bookkeeping
  private pauseRequested = false;
  /** A pause asked of this node while its body is done (awaiting-children) — SR-B v2
   * verify #8. That pause only cascades to the subtree and leaves nothing on the node
   * itself, so once the children landed (or one sat error-paused) the tree read as
   * "not stopped" and an automatic resume of a member ran inside it. Lifted by the
   * resume that releases the subtree (cascadeResume) and by a new join.
   * Holds the members that pause stopped, each with the launch it stopped (verify2
   * 신규-2): a person may resume them one by one from their own pages, and once
   * every one has launched again the pause holds nothing — a later stop of a member
   * is its own, not this pause's. null = no such pause. */
  private subtreePauseStops: Map<ScriptRunner, number> | null = null;
  /** Why the standing pause request was made (Story 59.1, AC4). Emptied
   * where the request is lifted — landing, abort, error-pause — and by the
   * whole-stop resumes (resumeAfterPendingPause). */
  private pauseCauses: PauseCause[] = [];
  private pausedResolvers: Array<() => void> = [];
  private completedCallCount = 0;
  /** Prompt calls (`path|seq`) received whose answer has not reached the
   * script yet — still running, or held back by a pause (Story 59.1, AC2).
   * The delivery removes it; a replay that delivers it later does too. */
  private undeliveredPrompts = new Set<string>();
  /** The interjection hold (Story 59.1, AC5): stopped by an interjection,
   * restarted only by a person. Persisted as interjection-hold records. */
  private interjectionHold = false;
  /** interjectionHold reflects the checkpoint (indexed or read once). */
  private holdKnown = false;
  /** The latest interjection since the hold was last switched off (Story
   * 59.3, AC2) — kept with interjectionHold, shown only while it is on. */
  private latestInterjection: HeldInterjection | undefined;
  /** The hold went on in this process and its stop is not announced yet
   * (Story 59.3, AC7) — memory only: a restored stop was announced already. */
  private interjectionNoticeDue = false;

  constructor(opts: ScriptRunnerOptions) {
    this.store = opts.store;
    this.engine = opts.engine;
    // Slot precedence: an injected shared object > the module-shared server-
    // global default (Story 52.4, AC4 / SM Decision 4). The legacy per-
    // instance `concurrencyCap` surface is retired (Story 52.6, Task 4.2) —
    // per-instance caps are expressed as an injected TurnSlots.
    this.slots = opts.turnSlots ?? sharedTurnSlots;
    this.trace = opts.traceSink;
    this.projectRoot = opts.projectRoot;
    // A child's budget comes down from its parent (RU-14 2nd-pass #14) and is
    // persisted in its meta so a restarted child keeps it.
    this.totalCallBudget =
      opts.totalCallBudget ?? this.store.readMeta()?.callBudget ?? DEFAULT_TOTAL_CALL_BUDGET;
    this.budgetPool = opts.budgetPool ?? { used: 0, total: this.totalCallBudget };
    this.ownsPool = opts.budgetPool === undefined;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatGapLimitMs = opts.heartbeatGapLimitMs ?? DEFAULT_HEARTBEAT_GAP_LIMIT_MS;
    this.containerBootLimitMs = opts.containerBootLimitMs ?? DEFAULT_CONTAINER_BOOT_LIMIT_MS;
    this.cpuBudgetMs = opts.cpuBudgetMs ?? DEFAULT_CPU_BUDGET_MS;
    this.containerMaxOldSpaceMb = opts.containerMaxOldSpaceMb ?? DEFAULT_CONTAINER_MAX_OLD_SPACE_MB;
    this.turnWarningMs = opts.engineTurnWarningMs ?? DEFAULT_ENGINE_TURN_WARNING_MS;
    this.maxResends = opts.maxAutoResendRetries ?? MAX_AUTO_RESEND_RETRIES;
    this.pauseAfterCompleted = opts.pauseAfterCompletedCalls;
    this.maxRecords = opts.maxCheckpointRecords ?? MAX_CHECKPOINT_RECORDS;
    this.maxLiveContainers = opts.maxLiveContainers ?? MAX_LIVE_CONTAINERS;
    this.ledger = opts.ownershipLedger ?? sharedSessionOwnershipLedger;
    // Every runner-owned lock change reaches disk (RU-14 8th pass).
    persistRunnerLocks(this.ledger, this.store.rootOverride);
    this.namedSessions =
      opts.namedSessions ?? new NamedSessionStore(this.store.projectSlug, this.store.rootOverride);
    this.resolveScript = opts.resolveScript;
    this.childSpawner = opts.childSpawner;
    this.resolveSessionProvider = opts.resolveSessionProvider;
    this.verifyLoadTarget = opts.verifyLoadTarget;
    // Ceiling precedence mirrors callBudget: an option wins, else the meta a
    // restore/child spawn persisted — a restart must not drop the valve.
    this.permissionModeCeiling =
      opts.permissionModeCeiling ?? this.store.readMeta()?.permissionModeCeiling;
    // Story 58.2: the unattended flag takes the same restart-survival path.
    this.unattended = opts.unattended ?? this.store.readMeta()?.unattended;
    this.runLevel = opts.runLevel ?? this.store.readMeta()?.runLevel;

    // Tree identity (Story 52.3, SM Decision 4): sessions any tree member
    // acquires REGISTER under the root instance id — one isOwned() covers the
    // whole tree and the batch release fires when the ROOT ends. A top-level
    // instance is its own root (meta without parent fields).
    const parentMeta = this.store.readMeta();
    this.rootInstanceId = parentMeta?.rootInstanceId ?? this.store.instanceId;
    this.depth = parentMeta?.depth ?? 0;
    // Denial-message identity (Story 53.1, SM Decision 2): the ledger entry is
    // ROOT-named, so only a root runner can honestly attach its own display
    // name — a child's meta does not carry the root's, and guessing would
    // mislabel the denial. Unresolvable → omit; consumers fall back to
    // instanceId.
    const rootDisplayName =
      this.rootInstanceId === this.store.instanceId ? parentMeta?.displayName : undefined;
    this.ownerRef = {
      instanceId: this.rootInstanceId,
      memberInstanceId: this.store.instanceId,
      projectSlug: this.store.projectSlug,
      ...(rootDisplayName ? { displayName: rootDisplayName } : {}),
      hooks: {
        pendingRequestId: (sessionId) => this.pendingRequests.get(sessionId)?.at(-1),
        // Multi-request form (2026-10): a real runner turn can park several
        // approval requests at once — every one of them is answerable.
        isPendingRequest: (sessionId, requestId) =>
          this.pendingRequests.get(sessionId)?.includes(requestId) ?? false,
      },
    };

    // Restore lifecycle from a persisted meta (restart survival — AC2). A
    // meta still saying "running" means the previous process died mid-run:
    // restore as error-pause with the reason recorded (noisy failure).
    const meta = this.store.readMeta();
    if (meta) {
      const restored = mapPersistedStateAfterRestart(meta.state);
      this.lifecycle = restored.state;
      if (restored.state !== meta.state) {
        // 6th-pass #10: a failed correction write (a locked meta on Windows)
        // must not fail construction — and with it a whole cascade walk. The
        // in-memory state is corrected; the next restore maps the meta again.
        this.persistState(restored.state as InstanceMeta['state'], restored.reason);
      }
    }
  }

  get state(): LifecycleState {
    return this.lifecycle;
  }

  /** A pause was asked of this node after its body ended and a member it stopped is
   * still in that stop (SR-B v2 verify #8, verify2 신규-2) — the tree is stopped
   * above its members. */
  get subtreePaused(): boolean {
    if (this.lifecycle !== 'awaiting-children' || this.subtreePauseStops === null) return false;
    for (const [member, generation] of this.subtreePauseStops) {
      if (!isTerminal(member.state) && member.state !== 'awaiting-children' && member.generation === generation) return true;
    }
    return false;
  }

  /** The members a pause of this awaiting-children node stops: every live one below
   * it except the awaiting intermediates (the pause only passes through them), with
   * the launch each is in. */
  private collectSubtreeStops(into: Map<ScriptRunner, number>): Map<ScriptRunner, number> {
    for (const child of this.currentChildren()) {
      if (child.state !== 'awaiting-children') into.set(child, child.generation);
      child.collectSubtreeStops(into);
    }
    return into;
  }

  /** A pause still waits for its turn boundary with no resume queued behind
   * it — in the current subtree once the body is done (awaiting-children).
   * Surfaced so the user can call the stop off before it lands. */
  get pausePending(): boolean {
    if (this.lifecycle === 'running') return this.pauseRequested && !this.resumeAfterPause;
    if (this.lifecycle === 'awaiting-children') return this.currentChildren().some((child) => child.pausePending);
    return false;
  }

  /** The launch the instance's current run — and any stop of it — belongs to
   * (SR-B v2 #21/#22): fixed from the moment a stop is asked until a resume
   * launches again, so a pause that has not landed and the same pause landed
   * read alike, and only a new launch begins another stop. 0 = not launched
   * in this process (a restored instance keeps its persisted stop). Memory
   * only, like the confirmation cards that compare it. */
  get launchGeneration(): number {
    return this.generation;
  }

  /** A called-off pause: it still lands at the turn boundary and the instance
   * resumes itself right after (resumeAfterPendingPause) — in the current
   * subtree once the body is done. Surfaced so the views can say a resume is
   * booked instead of reading as a plain run. */
  get resumeQueued(): boolean {
    if (this.lifecycle === 'running') return this.pauseRequested && this.resumeAfterPause;
    if (this.lifecycle === 'awaiting-children') return this.currentChildren().some((child) => child.resumeQueued);
    return false;
  }

  /** Volumes below the critical disk-space threshold that hold this
   * instance's next turn — empty when nothing waits. A pause (requested or
   * landed) ends the wait, so it reads empty at once rather than when the
   * wait next looks. */
  get waitingForDisk(): DiskSpaceWait[] {
    if (this.lifecycle !== 'running' || this.pauseRequested) return [];
    const byMount = new Map<string, DiskSpaceWait>();
    for (const volumes of this.diskWaits.values()) {
      for (const volume of volumes) byMount.set(volume.mount, volume);
    }
    return [...byMount.values()].sort((a, b) => a.mount.localeCompare(b.mount));
  }

  private noteDiskWait(token: symbol, volumes: DiskSpaceWait[]): void {
    if (volumes.length > 0) this.diskWaits.set(token, volumes);
    else this.diskWaits.delete(token);
    const now = this.waitingForDisk;
    const key = now.map((volume) => volume.mount).join(',');
    if (key === this.reportedDiskWait) return;
    this.reportedDiskWait = key;
    this.event(now.length > 0 ? `disk-wait ${key}` : 'disk-wait-end');
    this.trace?.diskWait?.(now);
  }

  /** The instance's next turn waits in line for a server-wide turn slot —
   * every one of the cap's slots is taken by other turns (RU-14.1 v2 #13);
   * null when nothing waits. Like the disk-space wait, a pause (requested or
   * landed) reads as not waiting at once: the queued prompt will not fire. */
  get waitingForTurnSlot(): RunnerTurnSlotWait | null {
    if (this.lifecycle !== 'running' || this.pauseRequested || this.queuedSlotWaits.size === 0) return null;
    return { cap: this.slots.cap };
  }

  private noteSlotWait(): void {
    const now = this.waitingForTurnSlot;
    if ((now !== null) === this.reportedSlotWait) return;
    this.reportedSlotWait = now !== null;
    this.event(now ? `slot-wait cap ${now.cap}` : 'slot-wait-end');
    this.trace?.slotWait?.(now);
  }

  /** Stopped by an interjection and waiting for a person (Story 59.1, AC5):
   * no automatic path restarts it — only a person's resume or pause
   * cancellation. An unreadable checkpoint reads as held (the side that
   * waits instead of running on). */
  get interjectionHeld(): boolean {
    if (!this.holdKnown) {
      try {
        const state = interjectionStateOf(this.store.load());
        this.interjectionHold = state.held;
        this.latestInterjection = state.cause;
      } catch {
        return true;
      }
      this.holdKnown = true;
    }
    return this.interjectionHold;
  }

  /** What holds this member (Story 59.3, AC2) — undefined when not held, or
   * held with nothing known (an unreadable checkpoint). */
  get interjectionCause(): HeldInterjection | undefined {
    return this.interjectionHeld ? this.latestInterjection : undefined;
  }

  /** Where the current run is (the latest snapshot the script's api calls
   * carried); undefined before the run's first call. */
  get executionSites(): ExecutionSite[] | undefined {
    return this.sites;
  }

  ownedSessionIds(): string[] {
    return this.ledger.sessionsOwnedBy(this.ownerRef.instanceId);
  }

  /** Engine sends this instance consumed (its children's folded in) — from
   * the checkpoint even for a runner rebuilt after a restart that never
   * launched here (4th-pass #1). */
  get sendsUsed(): number {
    // No I/O once the counter is known (11th verify 2): a child that ran in
    // this process answers from memory after its indexes were released.
    if (this.sendsKnown || this.lifecycle === 'running') return this.engineSendsUsed;
    // Restored from disk and never loaded: parse once, drop the indexes again
    // if terminal. A failed parse is HOST-side and never the child's failure
    // — the known count stands (the root re-derives the tree's spend from
    // disk at its next launch).
    try {
      this.loadIndexes();
    } catch (err) {
      this.event(`sends-unknown ${err instanceof Error ? err.message : String(err)}`);
      return this.engineSendsUsed;
    }
    const used = this.engineSendsUsed;
    if (isTerminal(this.lifecycle)) this.releaseIndexes();
    return used;
  }

  /**
   * Join the tree's pool (6th-pass #4). A child resumed on its own (before
   * its parent) built a private pool; when the tree re-attaches it, it must
   * draw from the tree's pool again, or its spend runs beside the tree's
   * instead of within it. The root's pool is always its own.
   */
  joinTreePool(pool: BudgetPool): void {
    if (this.budgetPool === pool || this.rootInstanceId === this.store.instanceId) return;
    this.budgetPool = pool;
    this.ownsPool = false;
    this.event('joined-tree-budget-pool');
  }

  /** The pool this runner spends from, holding the tree's recorded spend:
   * an owned pool not seeded by a launch yet is seeded from disk now — a
   * member that joins it before the owner launched (a child resumed first,
   * RU-14.1 v2 #3; a run born in a held conversation) must see what the
   * tree already spent. */
  seededBudgetPool(): BudgetPool {
    if (this.ownsPool && !this.poolSeeded) {
      this.budgetPool.used = this.recordedTreeSends();
      this.poolSeeded = true;
    }
    return this.budgetPool;
  }

  /**
   * Engine sends + spawns recorded by this instance and its WHOLE subtree on
   * disk (5th-pass #5) — every member counted once by its own records, so
   * unfinished, never-reattached and abandoned children are all included and
   * nothing is folded twice. The tree root seeds the pool from it at launch.
   */
  recordedTreeSends(seen: Set<string> = new Set()): number {
    if (seen.has(this.store.instanceId)) return 0;
    seen.add(this.store.instanceId);
    let n = 0;
    for (const record of this.store.load()) {
      if (record.type === 'intent' || record.type === 'child-spawned' || record.type === 'child-adopted') n++;
    }
    for (const id of this.childIds()) {
      n += this.childSpawner?.attach(id, this.budgetPool)?.recordedTreeSends(seen) ?? 0;
    }
    return n;
  }

  /** Take over the ledger entries a restart restored for this member
   * (8th verify): the restored stand-in answers no approval-request hooks —
   * this runner does. */
  adoptRestoredLocks(isRestored: (owner: SessionOwner) => boolean): void {
    for (const sessionId of this.ledger.sessionsOwnedBy(this.ownerRef.instanceId)) {
      const owner = this.ledger.ownerOf(sessionId);
      if (owner && owner !== this.ownerRef && this.isOwnAcquisition(owner) && isRestored(owner)) {
        this.ledger.own(sessionId, this.ownerRef);
      }
    }
  }

  /** The source recorded at registration — a never-started child's fallback
   * when its saved script can no longer be resolved (4th-pass #16). */
  recordedInitialSource(): string | undefined {
    return this.store.readMeta()?.initialSource;
  }

  /** Reason recorded with the last error-pause (from meta). */
  stateReason(): string | undefined {
    return this.store.readMeta()?.stateReason;
  }

  // ---------------------------------------------------------------- lifecycle

  /** First start of a created instance. Restarted instances use resume().
   * With the isolation verdict settled (product launch entries await it
   * first — RU-14.2 v2 #4) the refusal is synchronous, as before; a direct
   * caller that asks before any verdict waits for the shared probe and gets
   * the refusal as a rejection. */
  start(source: string): Promise<RunOutcome> {
    const isolation = settledScriptIsolationStatus();
    if (isolation === null) return getScriptIsolationStatus().then((judged) => this.startJudged(source, judged));
    return this.startJudged(source, isolation);
  }

  private startJudged(source: string, isolation: ScriptIsolationStatus): Promise<RunOutcome> {
    if (this.lifecycle !== 'created') {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        `start() in state ${this.lifecycle} — use resume()`,
      );
    }
    if (!this.store.readMeta()) {
      // Standalone construction (tests/harness). The registry is the naming
      // authority for display names; this fallback never collides with it.
      this.store.init({
        scriptName: null,
        displayName: 'ad-hoc #1',
        createdAt: new Date().toISOString(),
        state: 'created',
        initialSource: source,
      });
    }
    this.source = source;
    return this.launch(isolation);
  }

  /**
   * Resume a paused OR error-paused instance, optionally with an edited
   * script (resume runs the modified source — user responsibility, no
   * compatibility check). ISSUE-161: nothing waits for the user's turns here
   * — each runner turn waits at its own start, for its own conversation
   * (the engine's waitForSessionTurn; 59.2 retired the run-wide reply
   * wait). After a restart the source
   * comes back from the checkpoint's latest 'source' record.
   */
  async resume(newSource?: string): Promise<RunOutcome> {
    if (this.lifecycle === 'awaiting-children') {
      // RU-14 2nd-pass #10: pause on an awaiting-children node stops only its
      // subtree (the body is already done — there is no container to relaunch).
      // Resume therefore mirrors it: restart the paused descendants and keep
      // waiting for the join; the returned outcome settles at that end.
      this.cascadeResume();
      return new Promise<RunOutcome>((resolve) => {
        const prev = this.outcomeResolve;
        this.outcomeResolve = (o) => {
          prev?.(o);
          resolve(o);
        };
      });
    }
    if (this.lifecycle !== 'paused' && this.lifecycle !== 'error-paused') {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        `resume() in state ${this.lifecycle}`,
        { reason: 'not-resumable', state: this.lifecycle },
      );
    }
    let isolation = settledScriptIsolationStatus();
    if (isolation === null) {
      // RU-14.2 v2 #4: nothing settled yet — wait for the shared probe, then
      // judge the state again (the wait let other calls run).
      isolation = await getScriptIsolationStatus();
      if (this.lifecycle !== 'paused' && this.lifecycle !== 'error-paused') {
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.INVALID_STATE,
          `resume() in state ${this.lifecycle}`,
          { reason: 'not-resumable', state: this.lifecycle },
        );
      }
    }
    // Story 54.4 (AC4): the launch chokepoint's isolation check — a refused
    // resume leaves the instance exactly as it was.
    assertScriptIsolationAvailable(isolation);
    // SR-B verify 신규-3: the container-cap question follows the same
    // placement rule — a capacity refusal never swallows an edited source.
    this.assertContainerCapacity();
    if (newSource !== undefined) {
      this.source = newSource;
    } else if (this.source === null) {
      this.source = this.latestPersistedSource();
    }
    const outcome = this.launch(isolation);
    // Runs born in held conversations are no script call, so the replay
    // never reattaches them — the resume reaches them here, the way the
    // reattach path resumes a stopped run() child (2026-10-09). Not when the
    // launch itself stopped (a fork failure error-pauses at once). The cast
    // undoes the narrowing above — launch() moved the state.
    if ((this.lifecycle as LifecycleState) === 'running') this.resumeAdopted();
    return outcome;
  }

  /** Restart the stopped runs born in held conversations — the resume mirror
   * of the pause / halt cascades that stopped them. */
  private resumeAdopted(): void {
    for (const child of this.adoptedRunners()) {
      if (this.skipHeld(child)) continue;
      if (child.state === 'paused' || child.state === 'error-paused') {
        void child.resume().catch((err: unknown) => {
          this.event(`resume of adopted child ${child.store.instanceId} failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      } else if (child.state === 'running') child.resumeAfterPendingPause();
      else if (child.state === 'awaiting-children') child.cascadeResume();
    }
  }

  /**
   * Instance-wide pause: each path stops at its turn boundary (no new sends).
   * ISSUE-161: a pause opens nothing — people talk in a runner's
   * conversations whether it runs or not; their turns and the runner's take
   * turns. On an already-paused instance it only drops a queued self-resume.
   * `cause` (Story 59.1): who asked — a person by default.
   */
  pause(cause: PauseCause = { kind: 'user' }): Promise<void> {
    if (this.lifecycle === 'paused') {
      this.resumeAfterPause = false;
      return Promise.resolve();
    }
    if (this.lifecycle === 'awaiting-children') {
      // RU-14 #21: the body is done (no live container to pause) but the child
      // subtree is still firing turns. A pause on the root must reach them at
      // their turn boundaries — contract ①'s whole-tree stop — instead of
      // rejecting and leaving the descendants running.
      this.subtreePauseStops = this.collectSubtreeStops(new Map());
      this.cascadePause();
      return Promise.resolve();
    }
    if (this.lifecycle !== 'running') {
      return Promise.reject(
        new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.INVALID_STATE, `pause() in state ${this.lifecycle}`, {
          reason: 'not-pausable',
          state: this.lifecycle,
        }),
      );
    }
    this.pauseRequested = true;
    this.pauseCauses.push(cause);
    this.resumeAfterPause = false;
    this.event('pause-requested');
    // Cascade (contract ⑤ / Story 52.3 Task 4.2): an instance-wide pause
    // pauses the sub-tree at ITS turn boundaries too.
    this.cascadePause();
    const done = new Promise<void>((resolve) => {
      this.pausedResolvers.push(resolve);
    });
    this.maybeFinishPause();
    return done;
  }

  /**
   * Abort = instance end (AC4): container killed, session locks released in
   * ONE batch (contract: 잠금 일괄 해제는 종료 시점), state persisted as aborted.
   */
  abort(reason?: string): void {
    if (isTerminal(this.lifecycle)) return;
    assertTransition(this.lifecycle, 'aborted');
    // Cascade first (contract ⑤): aborting an instance aborts its whole
    // sub-tree, recursively. Locks are NOT released per child — they are
    // registered under the ROOT and go in the root's one batch below (or stay
    // held when a mid-tree child aborts while the root lives on).
    for (const child of this.cascadeTargets()) {
      if (!isTerminal(child.state)) child.abort(reason ?? 'parent aborted');
    }
    this.abortInFlightTurns();
    this.killContainer();
    this.lifecycle = 'aborted';
    this.join = null;
    this.persistState('aborted', reason);
    this.releaseOwnership();
    this.event('aborted');
    this.pendingRequests.clear();
    this.pauseRequested = false;
    this.pauseCauses = [];
    this.resumeAfterPause = false;
    this.flushPauseWaiters();
    this.releaseIndexes();
    const resolve = this.outcomeResolve;
    this.outcomeResolve = null;
    resolve?.({ status: 'aborted' });
    this.flushEndWaiters({ status: 'aborted' });
  }

  /**
   * Resolves at instance END — completed (with the final value) or aborted;
   * immediately for an already-terminal instance (a restored completed child
   * serves its persisted finalValue). pause/error-pause do NOT settle this:
   * that is exactly how a child's error-pause keeps the parent's call waiting
   * instead of rejecting it (SM Decision 5).
   */
  waitForEnd(): Promise<InstanceEnd> {
    if (this.lifecycle === 'completed') {
      return Promise.resolve({
        status: 'completed',
        value: this.completedWith ? this.completedWith.value : this.store.readMeta()?.finalValue,
      });
    }
    if (this.lifecycle === 'aborted') {
      return Promise.resolve({ status: 'aborted' });
    }
    return new Promise((resolve) => this.endWaiters.push(resolve));
  }

  private flushEndWaiters(end: InstanceEnd): void {
    const waiters = this.endWaiters;
    this.endWaiters = [];
    for (const resolve of waiters) resolve(end);
  }

  /**
   * Pause-cascade traversal (Story 52.6, Task 4.1 — the 52.3 QA observation).
   * Contract ① "각 브랜치는 턴 경계에서 멈추고" is a WHOLE-TREE semantic, so
   * the walk visits every non-terminal node the way the abort cascade does:
   * pause() itself fires only on RUNNING nodes, while a non-running
   * intermediate (awaiting-children, paused, error-paused) is skipped but its
   * subtree is still descended — a running grandchild under an
   * awaiting-children parent reaches its turn boundary too. A running child's
   * own pause() re-enters this walk for its subtree.
   */
  private cascadePause(): void {
    for (const child of this.cascadeTargets()) {
      if (child.state === 'running') {
        void child.pause({ kind: 'ancestor-pause' }).catch(() => undefined);
      } else if (!isTerminal(child.state)) {
        child.cascadePause();
      }
    }
  }

  /**
   * An ancestor's error-pause (8th pass): every running descendant stops at
   * its turn boundary; a pause already pending lands as it is. A queued
   * self-resume dies with it, as it does on the error-paused member itself.
   * The halt is a cause even behind a pause already pending (Story 59.1):
   * dropping an interjection there must not restart a member whose ancestor
   * is stopped on an error.
   */
  private cascadeHalt(): void {
    for (const child of this.cascadeTargets()) {
      if (isTerminal(child.state)) continue;
      if (child.state === 'running') {
        child.resumeAfterPause = false;
        child.pauseCauses.push({ kind: 'ancestor-halt' });
        if (!child.pauseRequested) {
          child.pauseRequested = true;
          child.event('pause-requested (ancestor error-pause)');
          child.maybeFinishPause();
        }
      }
      child.cascadeHalt();
    }
  }

  /**
   * Resume-cascade traversal (RU-14 #9 — the mirror the pause cascade lacked).
   * A pause descends through non-running intermediates (awaiting-children,
   * paused) to stop a running grandchild; resume must descend the SAME way to
   * restart it. A paused child resumes; an awaiting-children intermediate is
   * descended so its own paused descendants restart too; a running child
   * whose cascaded pause is still pending resumes right after it lands.
   *
   * Only the CURRENT children are reached (4th-pass #4) — those this
   * generation spawned or re-attached, i.e. exactly what the join waits on.
   * A child an edit abandoned (diverged call) stays where it is: resuming it
   * would re-run the very work the user edited away, with nobody waiting.
   */
  cascadeResume(): void {
    this.subtreePauseStops = null;
    for (const child of this.currentChildren()) {
      if (this.skipHeld(child)) continue;
      // error-paused too (10th pass): resuming the awaiting root is the
      // user's retry of the whole tree — the reattach path already resumes
      // error-paused children; this cascade must reach them the same way.
      if (child.state === 'paused' || child.state === 'error-paused') {
        // SR-B verify 신규-3: a swallowed refusal here answered "resumed" on
        // the root while the child stayed paused and the join never ended —
        // record it on both diagnostics.
        void child.resume().catch((err) => {
          this.event(`cascade-resume of a child failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      else if (child.state === 'running') child.resumeAfterPendingPause();
      else if (child.state === 'awaiting-children') child.cascadeResume();
    }
  }

  /**
   * A parent resumed while this child's cascaded pause is still pending (RU-14
   * 2nd-pass #12, redesigned 4th-pass #2). Left alone, the child would park at
   * its boundary with nobody to resume it. The pending pause is NOT withdrawn
   * — withdrawing it meant delivering replies produced under "pause pending"
   * assumptions (a slot waiter's refusal, an unrecorded failure). The pause
   * lands normally and the instance resumes itself; replay reproduces
   * everything the killed container never received.
   */
  resumeAfterPendingPause(): void {
    if (this.lifecycle !== 'running' || !this.pauseRequested) return;
    // The whole stop is called off (Story 59.1, SM Decision 4): every cause
    // goes with it — the request itself stays and lands first.
    this.pauseCauses = [];
    this.resumeAfterPause = true;
    this.event('resume-queued-behind-pending-pause');
  }

  /** A non-person resume path reaching a member (Story 59.1, AC6): one held
   * by an interjection is left where it is — its parent keeps waiting. */
  private skipHeld(child: ScriptRunner): boolean {
    if (isTerminal(child.state) || !child.interjectionHeld) return false;
    this.event(`resume-skipped-interjection-hold ${child.store.instanceId}`);
    return true;
  }

  // ------------------------------------------------------------ interjection

  /**
   * A message reached `sessionId` (Story 59.1, AC2/AC3 — the 59.2 chat and
   * chain paths call this BEFORE handing the message to the engine or the
   * queue; synchronous, so nothing lands in between). When a prompt call of
   * this member is in progress there — its turn not ended, or its answer
   * recorded but not yet delivered to the script — the step is recorded
   * (interjected-step / answer-invalidated) so its answer is never
   * delivered and recovery asks again; a running member is stopped like a
   * person's pause (a queued self-resume dropped, the subtree cascaded); and
   * the hold goes on. A conversation the script already moved past is no
   * interjection: nothing is recorded and nothing stops.
   *
   * A failed write follows the host write-failure rule (a running member
   * error-pauses; a stopped one stays as it is). On `answer-invalidated` the
   * recorded answer stays valid, so the caller must keep the message out of
   * the conversation (back to the input box) — see InterjectionOutcome.
   */
  recordInterjection(
    sessionId: string,
    causeId: string,
    source: RunnerInterjectionSource = { by: 'person', via: 'queued' },
    opts?: { requireConsent?: boolean },
  ): InterjectionOutcome {
    const steps = this.interjectableSteps(sessionId);
    if (steps.length === 0) return { status: 'not-interjection' };
    // The check and the record share this synchronous span — no step can
    // start between a passed check and its record (Story 60.2, SM 결정 2).
    if (opts?.requireConsent) return { status: 'consent-required', steps, running: this.lifecycle === 'running' };
    // Withdrawals first: one whose write fails leaves a valid answer behind,
    // and the caller must hear that before anything else is attempted.
    steps.sort((a, b) => (a.record === b.record ? 0 : a.record === 'answer-invalidated' ? -1 : 1));
    const recordedAt = new Date().toISOString();
    for (const step of steps) {
      const record: CheckpointRecord = {
        type: step.record,
        path: step.path,
        seq: step.seq,
        sessionId,
        causeId,
        recordedAt,
        source,
      };
      try {
        this.appendRecord(record);
      } catch {
        return { status: 'write-failed', failedRecord: step.record };
      }
      this.indexRecord(record);
      this.event(`${step.record} ${step.path}:${step.seq} ${sessionId} cause=${causeId}`);
    }
    if (this.lifecycle === 'running') void this.pause({ kind: 'interjection', id: causeId });
    const raised = !this.interjectionHeld;
    if (raised) {
      try {
        this.writeHold(true);
      } catch {
        return { status: 'write-failed', failedRecord: 'interjection-hold' };
      }
      this.interjectionNoticeDue = true;
      // A stopped run — or a pause that landed at once, no turn in flight —
      // took the hold just now: that is its stop (Story 59.3, AC7).
      if (this.lifecycle !== 'running') this.noticeInterjectionStop();
    }
    return { status: 'recorded', steps, holdRaisedWhileStopped: raised && this.lifecycle !== 'running' };
  }

  /** Whether a message into `sessionId` would be an interjection now — the
   * read-only twin of recordInterjection's condition (Story 60.2, AC8).
   * Records nothing. */
  stepInProgressOn(sessionId: string): boolean {
    return this.interjectableSteps(sessionId).length > 0;
  }

  /** The steps an interjection into `sessionId` would record: none unless
   * the member is live (running, paused or error-paused). */
  private interjectableSteps(sessionId: string): InterjectedStep[] {
    if (this.lifecycle !== 'running' && this.lifecycle !== 'paused' && this.lifecycle !== 'error-paused') return [];
    if (!this.indexesLoaded && this.lifecycle !== 'running') this.loadIndexes();
    return this.stepsInProgressOn(sessionId);
  }

  /**
   * One interjected message is withdrawn — the engine never took it (59.2's
   * dropped steer). Its cause leaves the standing pause request; with none
   * left the stop is called off the way a person cancels it (the request
   * stays, lands, and the member resumes itself), with others left it stays.
   * After the request was lifted (landing, abort, error-pause) there is
   * nothing to withdraw from: no resume, and the hold stays for a person.
   */
  dropInterjectionCause(causeId: string): void {
    const at = this.pauseCauses.findIndex((c) => c.kind === 'interjection' && c.id === causeId);
    if (at < 0) return;
    this.pauseCauses.splice(at, 1);
    this.event(`pause-cause-dropped ${causeId}`);
    if (this.interjectionHeld && !this.pauseCauses.some((c) => c.kind === 'interjection')) {
      try {
        this.writeHold(false, 'causes-cleared');
      } catch {
        return; // the write failure stopped the member — it waits for a person
      }
    }
    if (this.pauseCauses.length === 0 && this.lifecycle === 'running' && this.pauseRequested) {
      this.resumeAfterPause = true;
      this.event('resume-queued-behind-pending-pause');
    }
  }

  /** A person resumes this member or calls its pause off (Story 59.1, AC5):
   * its interjection causes go and the hold is switched off — before the
   * resume itself, which may still be refused (the person's resume IS the
   * release; the interjected step's record stays, so recovery still asks
   * again). A failed write throws: the hold stays on. */
  clearInterjectionHold(reason: 'human-resume' | 'human-cancel-pause'): void {
    this.pauseCauses = this.pauseCauses.filter((c) => c.kind !== 'interjection');
    if (this.interjectionHeld) this.writeHold(false, reason);
  }

  private writeHold(on: boolean, reason?: 'human-resume' | 'human-cancel-pause' | 'causes-cleared'): void {
    const record: CheckpointRecord = {
      type: 'interjection-hold',
      on,
      recordedAt: new Date().toISOString(),
      ...(reason !== undefined ? { reason } : {}),
    };
    this.appendRecord(record);
    this.indexRecord(record);
    if (!on) this.interjectionNoticeDue = false;
    this.event(on ? 'interjection-hold on' : `interjection-hold off ${reason}`);
  }

  /** The stop an interjection holds is announced (Story 59.3, AC7) — once
   * per hold span; the sink's failure never reaches the run. */
  private noticeInterjectionStop(): void {
    if (!this.interjectionNoticeDue || !this.interjectionHold) return;
    this.interjectionNoticeDue = false;
    this.event('interjection-stop-notice');
    try {
      this.trace?.interjectionStop?.();
    } catch (err) {
      log.warn(`interjection stop notice failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * The prompt calls in progress on `sessionId` (Story 59.1, AC2): from the
   * moment the runner holds the conversation for a call until its outcome
   * reaches the live script — an attempt with no terminal record, or a
   * recorded answer not delivered yet. Delivery is known in memory for what
   * this generation replayed or ran; anything else is judged from the log
   * (deliveredPerLog — a restored run, a call not replayed yet).
   */
  private stepsInProgressOn(sessionId: string): InterjectedStep[] {
    const steps: InterjectedStep[] = [];
    let records: CheckpointRecord[] | undefined;
    for (const [key, m] of this.calls) {
      const [family, path] = splitCallKey(key);
      if (family !== 'prompt') continue;
      for (const [seq, entry] of m) {
        if (entry.failure) continue;
        if (entry.result) {
          if (entry.sessionId !== sessionId) continue;
          let undelivered = this.undeliveredPrompts.has(`${path}|${seq}`);
          if (!undelivered && (this.genJudged.get(path)?.get('prompt') ?? 0) <= seq) {
            records ??= this.store.load();
            const uuid = entry.settledAttempt?.kind === 'prompt' ? entry.settledAttempt.promptUuid : undefined;
            undelivered = !deliveredPerLog(records, path, seq, uuid);
          }
          if (undelivered) steps.push({ path, seq, record: 'answer-invalidated' });
        } else if (entry.attempt?.kind === 'prompt' && entry.attempt.sessionId === sessionId) {
          steps.push({ path, seq, record: 'interjected-step' });
        }
      }
    }
    return steps;
  }

  /** Children spawned or re-attached in this generation that have not ended
   * — and the live runs born in held conversations, which no generation
   * spawns (2026-10-09): the join, the resume cascade and the pending-pause
   * readouts cover them alike. */
  private currentChildren(): ScriptRunner[] {
    return [
      ...[...this.genChildren].map((id) => this.children.get(id)),
      ...this.adoptedRunners(),
    ].filter((c): c is ScriptRunner => c !== undefined && !isTerminal(c.state));
  }

  /** The runs born in held conversations, attached on first use (a restart
   * left them on disk only). */
  private adoptedRunners(): ScriptRunner[] {
    const out: ScriptRunner[] = [];
    for (const id of this.adoptedIds()) {
      let runner = this.adopted.get(id);
      if (!runner) {
        runner = this.childSpawner?.attach(id, this.budgetPool);
        if (runner) this.adopted.set(id, runner);
      }
      if (runner) out.push(runner);
    }
    return out;
  }

  /** A member born in a held conversation (not a script's run() call). */
  private isAdopted(child: ScriptRunner): boolean {
    return this.adoptedIds().has(child.store.instanceId);
  }

  /**
   * Every child the pause/abort/release cascades must reach: the live map
   * (spawned/reattached in this process) PLUS children an EARLIER process
   * generation left on disk — walked through the checkpoint's spawn records
   * and attached here. Without the disk walk, aborting a restored parent
   * BEFORE any resume/reattach would strand its children (and the root's
   * one-batch lock release could unlock sessions a separately-resumed child
   * is still driving) — the whole-tree cascade of contract ⑤ must hold
   * across restarts. Abandoned children are included: stopping or aborting
   * them is always safe (resume uses currentChildren instead).
   */
  private cascadeTargets(): ScriptRunner[] {
    const targets = new Map<string, ScriptRunner>(this.children);
    if (this.childSpawner) {
      for (const id of this.childIds()) {
        if (targets.has(id)) continue;
        const attached = this.childSpawner.attach(id, this.budgetPool);
        if (attached) targets.set(id, attached);
      }
    }
    return [...targets.values()];
  }

  /** Every child this checkpoint ever spawned or adopted (see knownChildIds). */
  private childIds(): Set<string> {
    if (!this.knownChildIds) this.scanChildRecords();
    return this.knownChildIds!;
  }

  /** The members born in held conversations (see knownAdoptedIds). */
  private adoptedIds(): Set<string> {
    if (!this.knownAdoptedIds) this.scanChildRecords();
    return this.knownAdoptedIds!;
  }

  private scanChildRecords(): void {
    const all = new Set<string>();
    const adopted = new Set<string>();
    for (const record of this.store.load()) {
      if (record.type === 'child-spawned') all.add(record.childInstanceId);
      else if (record.type === 'child-adopted') {
        all.add(record.childInstanceId);
        adopted.add(record.childInstanceId);
      }
    }
    this.knownChildIds = all;
    this.knownAdoptedIds = adopted;
  }

  // ------------------------------------------------------- approval requests

  /**
   * A runner turn parked on a human response (2026-10 unattended-mode
   * change): register that the session awaits the answer to `requestId` —
   * the hub surfaces it as "waiting for you".
   */
  registerPendingRequest(sessionId: string, requestId: string): void {
    const stack = this.pendingRequests.get(sessionId);
    if (stack) {
      if (!stack.includes(requestId)) stack.push(requestId);
    } else {
      this.pendingRequests.set(sessionId, [requestId]);
    }
    this.event(`pending-request ${sessionId} ${requestId}`);
  }

  /** The parked request was answered or settled by an abort (2026-10
   * unattended-mode change) — consume exactly that entry. */
  clearPendingRequest(sessionId: string, requestId: string): void {
    const stack = this.pendingRequests.get(sessionId);
    if (!stack) return;
    const idx = stack.indexOf(requestId);
    if (idx === -1) return;
    stack.splice(idx, 1);
    if (stack.length === 0) this.pendingRequests.delete(sessionId);
    this.event(`pending-request-consumed ${sessionId} ${requestId}`);
  }

  /**
   * Host-side user release (stand-in — the UI affordance is a later epic's):
   * hand the session back individually. The ledger entry goes away (the
   * session is unowned from here on) and every handle over it dies — a later
   * prompt() on such a handle fails with the defined SESSION_RELEASED error
   * ("the user released this session"), error-pausing the instance unless
   * the script catches it.
   *
   * The ledger names the whole tree by its ROOT, so the release entry point
   * is the root — but the handle may live in any member. The release travels
   * down the tree (4th-pass #5): every member kills its own handles over the
   * session and records the hand-back if it acquired it, so neither a live
   * child handle nor a child's replay can keep driving a released session.
   */
  releaseSession(sessionId: string): void {
    this.releaseSessionInTree(sessionId);
    this.releaseEndedMemberLock(sessionId);
  }

  private releaseSessionInTree(sessionId: string): void {
    // Through ENDED members too (7th-pass verification L3): a paused
    // descendant under a completed child still holds handles to kill.
    for (const child of this.cascadeTargets()) child.releaseSessionInTree(sessionId);
    try {
      this.releaseSessionHere(sessionId);
    } finally {
      // A terminal runner reloaded its indexes for this — drop them again,
      // record written or not (11th verify 2).
      if (isTerminal(this.lifecycle)) this.releaseIndexes();
    }
  }

  /**
   * 7th-pass #2: a member that already ENDED (completed/aborted) keeps its
   * acquisitions under the tree until the root ends — no live runner will
   * release them on the cascade. It drives nothing any more, so the tree
   * hands them back here. Judged ONCE, by the member the release entered at,
   * after every member's record landed (RU-14.1 v2 #4): a member down the
   * cascade sees only its own subtree, where a live owner above it or beside
   * it looks "ended" — it deleted that lock before the root's record was
   * even written.
   */
  private releaseEndedMemberLock(sessionId: string): void {
    const owner = this.ledger.ownerOf(sessionId);
    if (owner?.instanceId !== this.ownerRef.instanceId || owner.memberInstanceId === undefined) return;
    const live = new Set<string>();
    const seen = new Set<string>();
    const walk = (r: ScriptRunner) => {
      if (seen.has(r.store.instanceId)) return;
      seen.add(r.store.instanceId);
      if (!isTerminal(r.state)) live.add(r.store.instanceId);
      for (const c of r.cascadeTargets()) walk(c);
    };
    walk(this);
    if (!live.has(owner.memberInstanceId)) {
      this.ledger.release(sessionId);
      this.event(`session-released-for-ended-member ${sessionId}`);
    }
  }

  private releaseSessionHere(sessionId: string): void {
    // RU-14 #6: persist the USER release so a resume replay does not re-own
    // the session and revive the handle. The script's OWN release() replays by
    // re-execution and needs no record (see handleSessionRelease). Only a
    // session THIS instance acquired is recorded (2nd-pass #9) — a release
    // record for a foreign session would kill a later legitimate acquisition.
    // Recorded BEFORE it takes effect (11th pass): a failed append then
    // changes nothing (the user retries), instead of a release that held in
    // memory and vanished at the next resume.
    if (!this.indexesLoaded && this.lifecycle !== 'running') this.loadIndexes();
    const acquired = this.sessionEntries().some((e) => e.result?.value === sessionId);
    if (acquired) {
      const record: CheckpointRecord = {
        type: 'session-user-released',
        sessionId,
        recordedAt: new Date().toISOString(),
      };
      this.appendRecord(record);
      this.indexRecord(record);
    }
    this.doReleaseSession(sessionId);
    // The release is a point in this timeline too (verify L2): calls this
    // generation still replays from before it keep their recorded outcome.
    if (acquired) {
      for (const entry of this.sessionRefs.values()) {
        if (entry.sessionId === sessionId && entry.released && entry.releasedAt === undefined) {
          entry.releasedAt = this.recordOrdinal;
        }
      }
    }
  }

  private doReleaseSession(sessionId: string): void {
    const owner = this.ledger.ownerOf(sessionId);
    if (this.isOwnAcquisition(owner)) {
      this.ledger.release(sessionId);
      this.event(`session-released ${sessionId}`);
    }
    this.cutTurnsOn(sessionId);
    for (const entry of this.sessionRefs.values()) {
      if (entry.sessionId === sessionId) {
        entry.released = true;
      }
    }
    // Every recorded holder not replayed yet was acquired before this user
    // release — it replays dead and holds nothing (8th verify).
    this.pendingHolders.delete(sessionId);
  }

  /** 5th-pass #12: the lock is gone the moment of release, so a turn this
   * runner still has running there must end too — the user may enter the
   * session now (the abort/error-pause precedent, RU-14 #2). */
  private cutTurnsOn(sessionId: string, handle?: SessionHandle): void {
    for (const [controller, turn] of this.inFlightAborts) {
      if (turn.sessionId !== sessionId) continue;
      if (handle && turn.handle !== handle) continue;
      try {
        controller.abort(
          new ScriptRunnerError(
            SCRIPT_RUNNER_ERRORS.SESSION_RELEASED,
            `session ${sessionId} was released while this prompt ran — the turn was stopped`,
          ),
        );
      } catch {
        // best-effort — the attempt may already be settled
      }
    }
  }

  // ------------------------------------------------------------------ indexes

  private loadIndexes(): void {
    // Read FIRST (verify M1): a failed read (a locked file) must leave the
    // previous indexes whole — never cleared-but-marked-loaded.
    const records = this.store.load();
    this.calls.clear();
    this.divergedPaths.clear();
    this.userReleasedSessions.clear();
    this.recordOrdinal = 0;
    this.boundCounts.clear();
    this.branchOpenOrd.clear();
    this.projectFileReads = 0;
    this.projectFileBytes = 0;
    this.randomBytesRecorded = 0;
    this.bindsRecorded = 0;
    this.sessionRefs.clear();
    this.timeRandomIdx.clear();
    this.timerOrigin.clear();
    this.engineSendsUsed = 0;
    this.nextRef = 1;
    this.interjectionHold = false;
    this.latestInterjection = undefined;
    for (const record of records) {
      this.indexRecord(record);
    }
    this.indexesLoaded = true;
    this.sendsKnown = true;
    this.holdKnown = true;
  }

  private callKey(family: CallFamily, path: string): string {
    return `${family}|${path}`;
  }

  private callEntry(family: CallFamily, path: string, seq: number): CallEntry | undefined {
    return this.calls.get(this.callKey(family, path))?.get(seq);
  }

  private ensureCall(family: CallFamily, path: string, seq: number, ord: number): CallEntry {
    const m = this.pathMap(this.calls, this.callKey(family, path));
    let entry = m.get(seq);
    if (!entry) {
      entry = { ord };
      m.set(seq, entry);
    }
    return entry;
  }

  private entriesOf(family: CallFamily): CallEntry[] {
    const out: CallEntry[] = [];
    for (const [key, m] of this.calls) {
      if (splitCallKey(key)[0] === family) out.push(...m.values());
    }
    return out;
  }

  private sessionEntries(): CallEntry[] {
    return this.entriesOf('session');
  }

  /**
   * Index one record — the checkpoint replayed through this ONE switch both
   * live (right after each append) and at load. Per key the LATEST terminal
   * record wins: a new attempt (intent / spawn / acquisition / read) resets
   * the entry's position and clears the previous outcome; a result clears a
   * failure and the attempt; a failure keeps the attempt (so a retraction can
   * retry it) and, for file reads, clears the stale content (latest wins).
   */
  private indexRecord(record: CheckpointRecord): void {
    const ord = ++this.recordOrdinal;
    // Latest wins, like every other field of the call (verify10 신규-A).
    const originKey = originKeyOf(record);
    if (originKey !== undefined) {
      if (typeof record.timer === 'string' && typeof record.elapsed === 'number') {
        this.timerOrigin.set(originKey, { flow: record.timer, elapsed: record.elapsed });
      } else if (record.timer !== undefined) this.timerOrigin.set(originKey, true);
      else this.timerOrigin.delete(originKey);
    }
    switch (record.type) {
      case 'session-created':
      case 'session-loaded': {
        const entry = this.ensureCall('session', record.path, record.seq, ord);
        // A session materialized at a first prompt's acceptance keeps the
        // position of the acquisition it completes — a deferred session() is
        // where session() ran (3rd-pass #1), a fresh-restart recovery's
        // re-creation is the original call's (8th pass: moved past the
        // prompt that triggered it, a later edit of that prompt masked the
        // acquisition itself). Decided by the RECORD alone (8th verify): the
        // live index and a reload then agree whatever stale entry the key
        // held. Any other acquisition record is its call's position.
        const materialized = record.type === 'session-created' && record.materialized === true;
        if (!materialized) entry.ord = ord;
        entry.request = record.request;
        entry.attempt = undefined;
        entry.failure = undefined;
        entry.result = { value: record.sessionId };
        entry.parentSessionId = record.type === 'session-created' ? record.parentSessionId : undefined;
        if (materialized) {
          // The turn that materialized it was ACCEPTED on this session (11th
          // pass): should the 'sent' record right after have been lost (a
          // failed append, a crash between the two writes), the prompt's
          // attempt still names the session — the resume judges it instead
          // of resending an accepted turn.
          const handle = `${record.path}#${record.seq}`;
          for (const [key, m] of this.calls) {
            if (splitCallKey(key)[0] !== 'prompt') continue;
            for (const e of m.values()) {
              if (e.handle === handle && e.attempt?.kind === 'prompt' && e.attempt.sessionId === null) {
                e.attempt.sessionId = record.sessionId;
                e.sessionId = record.sessionId;
              }
            }
          }
        }
        break;
      }
      case 'session-deferred': {
        const entry = this.ensureCall('session', record.path, record.seq, ord);
        entry.ord = ord;
        entry.request = record.request;
        entry.attempt = { kind: 'deferred' };
        entry.result = undefined;
        entry.parentSessionId = undefined;
        entry.failure = undefined;
        break;
      }
      case 'intent': {
        // Total-call accounting (Story 52.4, AC5): exactly one intent record
        // precedes every engine send attempt (fresh / recovered-resend /
        // recovered-continue — an in-turn auto-resend reuses its intent),
        // while cache replays and transcript harvests write none. Counting
        // intents here makes the live counter and the restart reconstruction
        // (loadIndexes replays the whole log through this switch) one code path.
        this.engineSendsUsed++;
        const entry = this.ensureCall('prompt', record.path, record.seq, ord);
        entry.ord = ord;
        entry.request = record.prompt;
        entry.sessionId = record.sessionId;
        entry.handle = record.handle;
        entry.attempt = {
          kind: 'prompt',
          stage: 'intent',
          sessionId: record.sessionId,
          promptUuid: record.promptUuid,
          uuidPlanted: record.sessionId !== null,
          continuation: record.continuation === true,
          ...(record.priorOccurrences !== undefined ? { priorOccurrences: record.priorOccurrences } : {}),
        };
        entry.result = undefined;
        entry.failure = undefined;
        break;
      }
      case 'sent': {
        const entry = this.callEntry('prompt', record.path, record.seq);
        if (entry?.attempt?.kind === 'prompt') {
          entry.attempt.stage = 'sent';
          entry.attempt.sessionId = record.sessionId;
          entry.sessionId = record.sessionId;
          if (record.turnId !== undefined) entry.attempt.turnId = record.turnId;
        }
        break;
      }
      case 'completed': {
        const entry = this.ensureCall('prompt', record.path, record.seq, ord);
        entry.request = record.prompt;
        entry.sessionId = record.sessionId;
        entry.failure = undefined;
        const prior = entry.attempt?.kind === 'prompt' ? entry.attempt : undefined;
        const settled: CallAttempt = {
          kind: 'prompt',
          stage: 'sent',
          sessionId: record.sessionId,
          promptUuid: record.promptUuid,
          uuidPlanted: prior?.uuidPlanted ?? false,
          continuation: prior?.continuation ?? false,
          ...(prior?.turnId !== undefined ? { turnId: prior.turnId } : {}),
        };
        if (entry.interjectedOrd !== undefined && entry.ord < entry.interjectedOrd) {
          // Story 59.1: the attempt began before a message reached its
          // conversation — the answer may mix it in. Never delivered: the
          // call stays pending for recovery, which asks again.
          entry.result = undefined;
          entry.attempt = settled;
          break;
        }
        entry.result = { value: record.response };
        entry.settledAttempt = settled;
        entry.attempt = undefined;
        break;
      }
      case 'interjected-step':
      case 'answer-invalidated': {
        this.latestInterjection = heldInterjectionOf(record, this.latestInterjection);
        const entry = this.callEntry('prompt', record.path, record.seq);
        if (!entry) break;
        entry.interjectedOrd = ord;
        if (entry.result) {
          // Recorded but never delivered: withdrawn, the attempt pending again.
          entry.result = undefined;
          entry.attempt = entry.settledAttempt;
        }
        break;
      }
      case 'interjection-hold':
        this.interjectionHold = record.on;
        if (!record.on) this.latestInterjection = undefined;
        this.holdKnown = true;
        break;
      case 'call-failed': {
        // RU-14 #11: replay re-throws a recorded failure instead of re-judging
        // the call. The attempt stays indexed (2nd-pass #2): if the failure is
        // later RETRACTED (it turned out uncaught), the recovery ladder still
        // has it to retry from.
        const family: CallFamily = record.op ?? 'prompt';
        const entry = this.ensureCall(family, record.path, record.seq, ord);
        entry.request = record.prompt;
        entry.failure = { code: record.code, message: record.message };
        entry.retracted = undefined;
        if (family === 'prompt') {
          if (record.sessionId !== undefined) entry.sessionId = record.sessionId;
          if (record.handle !== undefined) entry.handle = record.handle;
        }
        // A failed acquisition/read/release has no result — a stale one
        // (the key's earlier call) must not replay if the failure is
        // retracted (8th verify). A prompt keeps its attempt for recovery.
        if (family !== 'prompt') entry.result = undefined;
        break;
      }
      case 'call-failed-retracted': {
        const entry = this.callEntry(record.op ?? 'prompt', record.path, record.seq);
        if (entry) {
          entry.failure = undefined;
          // 10th verify: the retry contract fired for this key — what the
          // reattach path may supersede (an aborted child) vs. must still
          // deliver once (an abort the paused parent never received).
          entry.retracted = true;
        }
        break;
      }
      case 'path-diverged':
        if (record.keep) this.maskAbandoned(record.path, record.keep, record.branches ?? []);
        else this.maskDivergedPath(record.path, record.kind, record.seq);
        break;
      case 'branch-opened':
        for (let i = 0; i < record.count; i++) {
          const branch = `${record.path}.p${record.index}b${i}`;
          // Re-opened under a diverged parent: everything the branch recorded
          // before this point belongs to an abandoned timeline — whatever the
          // earlier opening's position was relative to the marker's cut.
          if (record.parentDiverged) this.maskWholeBranch(branch);
          this.branchOpenOrd.set(branch, ord);
        }
        break;
      case 'session-user-released':
        // RU-14 #6: the user reclaimed this session — a replayed acquisition
        // that PRECEDES this record must not re-own it or revive the handle.
        this.userReleasedSessions.set(record.sessionId, [...(this.userReleasedSessions.get(record.sessionId) ?? []), ord]);
        break;
      case 'session-released': {
        const entry = this.ensureCall('release', record.path, record.seq, ord);
        entry.ord = ord;
        entry.request = record.handle;
        entry.result = { value: record.sessionId };
        entry.failure = undefined;
        entry.attempt = undefined;
        break;
      }
      case 'session-saved': {
        this.bindsRecorded++;
        if (record.path !== undefined && record.seq !== undefined) {
          // RU-14.1 v2 #2: a positioned binding — judged, masked and
          // replayed like every call at its (path, seq).
          const entry = this.ensureCall('bind', record.path, record.seq, ord);
          entry.ord = ord;
          entry.request = bindRequestOf(record.name, record.sessionId);
          entry.result = { value: record.sessionId };
          entry.failure = undefined;
          entry.attempt = undefined;
          break;
        }
        const key = `${record.name}\0${record.sessionId}`;
        this.boundCounts.set(key, (this.boundCounts.get(key) ?? 0) + 1);
        break;
      }
      case 'child-adopted':
        // A run born in a held conversation (2026-10-09): one unit of the
        // budget, like a spawn — no replay key (no script call made it).
        this.engineSendsUsed++;
        break;
      case 'child-spawned': {
        const entry = this.ensureCall('child', record.path, record.seq, ord);
        entry.ord = ord;
        entry.request = childRequestOf(record.scriptName, record.args);
        entry.attempt = {
          kind: 'child',
          childInstanceId: record.childInstanceId,
          scriptName: record.scriptName,
          args: record.args,
        };
        // Latest wins: a re-spawn (divergence overwrite) invalidates the
        // OLDER call's result — chronological indexing keeps the pairing honest.
        entry.result = undefined;
        entry.failure = undefined;
        // A NEW spawn starts a clean retraction history (10th verify — the
        // invariant made explicit rather than emergent from masking).
        entry.retracted = undefined;
        // RU-14 #15: charge each spawn against the parent's total-call budget
        // (the child's own sends are charged when its result is indexed —
        // 2nd-pass #14). Counted here so it reconstructs from disk, like intents.
        this.engineSendsUsed++;
        break;
      }
      case 'determinism':
        if (record.kind === 'child-result') {
          // RU-14 #8: pair a child-result with the CURRENT spawn only. A late
          // watcher from a superseded (diverged-away) child must not overwrite
          // the new child's result at the same (path, seq). Pre-fix records
          // carry no childInstanceId and are accepted as matching.
          // RU-14 2nd-pass #14: the child's own sends count against the parent
          // — spend is spend, even from a child an edit abandoned.
          this.engineSendsUsed += record.sendsUsed ?? 0;
          // 5th-pass #4: a result pairs only with the spawn it answers. With
          // no spawn at the key (masked by a divergence) there is no call for
          // it to answer — accepting it would create an entry with no call
          // content, matching ANY later run() at this key. Pre-fix records
          // carry no childInstanceId and pair with the spawn present.
          const entry = this.callEntry('child', record.path, record.seq);
          const spawn = entry?.attempt?.kind === 'child' ? entry.attempt : undefined;
          const rid = record.childInstanceId;
          if (entry && spawn && (rid === undefined || spawn.childInstanceId === rid)) {
            entry.result = { value: record.value };
            entry.failure = undefined;
          }
        } else if (record.kind === 'time' || record.kind === 'perf' || record.kind === 'random' || record.kind === 'bytes') {
          // (kind, path, seq) latest-wins — Map.set naturally keeps the last.
          this.timeRandomIdx.set(`${record.kind}:${record.path}:${record.seq}`, record.value);
          // Random-bytes budget, reconstructed from the records like the
          // file-read budget — cumulative per instance, not per run.
          if (record.kind === 'bytes' && typeof record.value === 'string') {
            this.randomBytesRecorded += Buffer.from(record.value, 'base64').length;
          }
        } else if (record.kind === 'project-file') {
          const value = record.value as { relPath: string; content: string };
          const entry = this.ensureCall('file', record.path, record.seq, ord);
          entry.ord = ord;
          entry.request = value.relPath;
          entry.result = { value: value.content };
          entry.failure = undefined;
          // RU-14 2nd-pass #15 budget, reconstructed from the records.
          this.projectFileReads++;
          this.projectFileBytes += Buffer.byteLength(value.content ?? '', 'utf8');
        }
        break;
      default:
        // 'source' snapshots are not replay keys.
        break;
    }
  }

  /**
   * Apply a persisted divergence marker during indexing (RU-14 #1, 2nd-pass
   * #5). Everything on `path` from the diverged-against entry's LOG POSITION
   * on belongs to the abandoned generation — in every call family, because
   * divergence means the whole rest of the path runs fresh. The seq spaces
   * differ per family, so position, not seq, is the cut. Records appended
   * after the marker (the new generation) repopulate.
   */
  private maskDivergedPath(path: string, kind: string, seq: number): void {
    const family: CallFamily =
      kind === 'child' || kind === 'session' || kind === 'file' || kind === 'release' || kind === 'bind' ? kind : 'prompt';
    const against = this.callEntry(family, path, seq);
    if (!against) {
      // Diverged-against record not indexed (should not happen) — fall back
      // to the seq cut within the marker's own family.
      const m = this.calls.get(this.callKey(family, path));
      if (m) for (const s of [...m.keys()]) if (s >= seq) m.delete(s);
      return;
    }
    const cut = against.ord;
    for (const [key, m] of this.calls) {
      if (splitCallKey(key)[1] !== path) continue;
      for (const [s, entry] of [...m]) if (entry.ord >= cut) m.delete(s);
    }
    // 4th-pass #3: a parallel branch the abandoned timeline opened AFTER the
    // diverged-against record belongs to that timeline as a whole (contract
    // "첫 불일치 이후는 전부 신규 실행"). Branches opened before it stay —
    // siblings are independent. Opening position, not each record's
    // position: records of concurrent branches interleave with the parent's.
    for (const [branch, opened] of [...this.branchOpenOrd]) {
      if (opened >= cut && branch.slice(0, branch.lastIndexOf('.p')) === path) {
        this.maskWholeBranch(branch);
      }
    }
  }

  /**
   * Apply a marker that names what the diverging generation kept (8th
   * verify): on the path, the seqs it had judged per family; below it, the
   * branches it had opened (independent siblings, whole). Everything else
   * the path and its sub-branches held when the marker was written belongs
   * to the abandoned timeline. Records after the marker repopulate.
   */
  private maskAbandoned(
    path: string,
    keep: Partial<Record<CallFamily, number>>,
    branches: string[],
  ): void {
    const kept = new Set(branches);
    // The branch directly under `path` that a sub-path lives in.
    const keptBranch = (p: string) => {
      const next = p.indexOf('.', path.length + 1);
      return kept.has(next < 0 ? p : p.slice(0, next));
    };
    for (const [key, m] of [...this.calls]) {
      const [family, p] = splitCallKey(key);
      if (p === path) {
        const upTo = keep[family as CallFamily] ?? 0;
        for (const s of [...m.keys()]) if (s >= upTo) m.delete(s);
      } else if (p.startsWith(`${path}.`) && !keptBranch(p)) {
        this.calls.delete(key);
      }
    }
    for (const b of [...this.branchOpenOrd.keys()]) {
      if (b.startsWith(`${path}.`) && !keptBranch(b)) this.branchOpenOrd.delete(b);
    }
  }

  /** Drop everything recorded on `branch` and its sub-branches (4th-pass #3). */
  private maskWholeBranch(branch: string): void {
    const inside = (p: string) => p === branch || p.startsWith(`${branch}.`);
    for (const key of [...this.calls.keys()]) {
      if (inside(splitCallKey(key)[1])) this.calls.delete(key);
    }
    for (const b of [...this.branchOpenOrd.keys()]) if (inside(b)) this.branchOpenOrd.delete(b);
  }

  /**
   * THE replay judgment (RU-14 5th-pass consolidation) — one rule for every
   * call family (contract §호출 식별 / §편집 후 재개):
   *  - a path that already diverged runs fresh — file reads included (5th
   *    verify #7: the new timeline may have changed the file; replaying the
   *    old content fed it pre-edit data);
   *  - no entry at the key → fresh;
   *  - different call content (or, for prompts, a different target) → the
   *    FIRST mismatch diverges the path with a persisted marker and the call
   *    runs fresh;
   *  - the latest terminal record wins: a delivered failure replays (the
   *    caller rethrows it), then a settled result, then an unsettled attempt
   *    for the caller to reattach or recover.
   * The entry a fresh run supersedes is handed back so the caller can retire
   * what it referenced (an abandoned child instance).
   */
  private judgeCall(
    family: CallFamily,
    path: string,
    seq: number,
    request: string,
    target?: { sessionId: string | null; handle: string },
  ): ReplayVerdict {
    const judged = this.judgeAgainstRecord(family, path, seq, request, target);
    // RU-14.2 v2 #11: an answer that will not come straight from the record
    // (a fresh call, a reattached or recovered attempt) takes real time — the
    // container stops fast-forwarding that path's timers.
    if (judged.verdict === 'fresh' || judged.verdict === 'pending') this.notePathLive(path);
    return judged;
  }

  /** Tell the running container that `path` now runs on real time. */
  private notePathLive(path: string): void {
    const child = this.child;
    if (!child || !this.canAnswer(child) || this.genLivePaths.has(path)) return;
    this.genLivePaths.add(path);
    this.safeSend(child, { type: 'pathLive', path });
  }

  /**
   * What the replay still holds, per logical path (RU-14.2 v2 #11): for each
   * call family the recorded seq count, and the count of parallels the path
   * opened. Read by the isolate against its own per-path counters — while a
   * path's counters are below these, the path is replaying calls the first
   * run already made, so a timer it sets there had already run out.
   */
  private replayFrontier(): { replayCounts: Record<string, Record<string, number>>; replayElapsed: Record<string, number[]> } {
    // verify10·verify11 신규-A: counted per FLOW and family — a path's body
    // under the path, a timer flow under `path|flow` (the isolate's flow
    // key) — time/random values included. The body's frontier never waits
    // for what timer code consumed (a replay does not rerun a callback at
    // the moments the first run's clock did), while a flow the callback
    // drives still replays its own record. A record from before flows were
    // named (`timer: true`) or before it carried its script-clock time
    // counts for no flow. A seq with no record left (none expected) is not
    // counted: the flow leaves the virtual clock early — a wait waited
    // again, never one skipped. Each timer flow also gets its records'
    // script-clock times, ascending (verify12·verify13 신규-A) — how far it
    // may replay on its own record.
    const out: Record<string, Record<string, number>> = {};
    const times: Record<string, number[]> = {};
    const add = (kind: string, path: string, seq: string | number) => {
      const origin = this.timerOrigin.get(`${kind}|${path}|${seq}`);
      if (origin === true) return;
      const key = origin === undefined ? path : `${path}|${origin.flow}`;
      const entry = out[key] ?? (out[key] = {});
      entry[kind] = (entry[kind] ?? 0) + 1;
      if (origin !== undefined) (times[key] ?? (times[key] = [])).push(origin.elapsed);
    };
    for (const [key, m] of this.calls) {
      const [family, path] = splitCallKey(key);
      for (const seq of m.keys()) add(FAMILY_COUNTER_KIND[family as CallFamily], path, seq);
    }
    const parallels = new Set<string>();
    for (const branch of this.branchOpenOrd.keys()) {
      const match = /^(.*)\.p(\d+)b\d+$/.exec(branch);
      if (!match || parallels.has(`${match[1]}|${match[2]}`)) continue;
      parallels.add(`${match[1]}|${match[2]}`);
      add('parallel', match[1], match[2]);
    }
    for (const key of this.timeRandomIdx.keys()) {
      // `${kind}:${path}:${seq}` — a path never contains ':'.
      const first = key.indexOf(':');
      const last = key.lastIndexOf(':');
      if (first > 0 && last > first) add(key.slice(0, first), key.slice(first + 1, last), key.slice(last + 1));
    }
    for (const list of Object.values(times)) list.sort((a, b) => a - b);
    return { replayCounts: out, replayElapsed: times };
  }

  private judgeAgainstRecord(
    family: CallFamily,
    path: string,
    seq: number,
    request: string,
    target?: { sessionId: string | null; handle: string },
  ): ReplayVerdict {
    let judged = this.genJudged.get(path);
    if (!judged) {
      judged = new Map();
      this.genJudged.set(path, judged);
    }
    judged.set(family, Math.max(judged.get(family) ?? 0, seq + 1));
    const entry = this.callEntry(family, path, seq);
    if (!entry) return { verdict: 'fresh' };
    if (this.divergedPaths.has(path)) return { verdict: 'fresh', superseded: entry };
    // Pre-4th-pass fork records carry a bare 'fork' — tolerated as matching.
    const legacyFork = family === 'session' && entry.request === 'fork' && request.startsWith('fork:');
    const sameRequest = entry.request === undefined || entry.request === request || legacyFork;
    // Same target (prompts): the recorded session when there was one;
    // otherwise (the call went out before its handle materialized) the same
    // HANDLE — its later session is the one the call was bound for. Absent =
    // pre-fix record, tolerated.
    const sameTarget =
      target === undefined ||
      (entry.sessionId != null
        ? entry.sessionId === target.sessionId
        : entry.handle === undefined || entry.handle === target.handle);
    if (!sameRequest || !sameTarget) {
      this.markDiverged(path, seq, family);
      this.event(
        `path-diverged ${family} ${path}:${seq} recorded=${entry.request ?? '?'}${sameRequest ? ` target=${entry.sessionId ?? entry.handle ?? '?'}` : ''} now=${request}${sameRequest ? ` target=${target?.sessionId ?? target?.handle ?? '?'}` : ''}`,
      );
      return { verdict: 'fresh', superseded: entry };
    }
    if (entry.failure) return { verdict: 'fail', entry };
    if (entry.result) return { verdict: 'ok', entry };
    if (entry.attempt) return { verdict: 'pending', entry };
    return { verdict: 'fresh' };
  }

  /** Re-deliver a recorded failure (RU-14 #11 / 4th-pass #10): the script
   * caught it last time and must see it again; if it now lets it escape,
   * retractUncaughtFailures() withdraws it (2nd-pass #2). */
  private throwRecordedFailure(family: FailureFamily, path: string, seq: number, entry: CallEntry): never {
    const failure = entry.failure!;
    this.event(`call-failed-replayed ${family} ${path}:${seq} ${failure.code}`);
    this.noteFailure({ op: family, path, seq, progressed: false });
    const err = new ScriptRunnerError(failure.code as ScriptRunnerErrorCode, failure.message);
    this.replayedFailures.add(err);
    throw err;
  }

  private pathMap<V>(idx: Map<string, Map<number, V>>, path: string): Map<number, V> {
    let m = idx.get(path);
    if (!m) {
      m = new Map();
      idx.set(path, m);
    }
    return m;
  }

  private latestPersistedSource(): string {
    for (const record of this.store.load().reverse()) {
      if (record.type === 'source') return record.source;
    }
    throw new ScriptRunnerError(
      SCRIPT_RUNNER_ERRORS.CHECKPOINT_FORMAT,
      'no source snapshot in checkpoint — cannot resume without a script',
    );
  }

  // ---------------------------------------------------------------- container

  /** The server-wide container cap question (SR-B #8), self-count corrected
   * (verify 신규-3): a container we just SIGKILLed is still in the shared
   * count until its async 'close' fires — a self-relaunch in that window
   * must not be refused by its own dying container. */
  private assertContainerCapacity(): void {
    const live = liveContainerCount - this.closingOwnContainers;
    if (live >= this.maxLiveContainers) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.CHILD_CAPACITY_EXCEEDED,
        `${live} script containers are already running (cap ${this.maxLiveContainers}) — the launch is refused; wait for instances to finish or stop some, then retry`,
      );
    }
  }

  private launch(isolation: ScriptIsolationStatus): Promise<RunOutcome> {
    // Story 54.4 (AC4 — SM Decision 7): the ONE fail-closed chokepoint every
    // start/resume/child spawn/dry run passes. Refused before the persistent
    // 'running' write and the source append below — isolation missing is an
    // environment condition, not the instance's failure, so it leaves no
    // state change and no error-pause history. The verdict was settled by
    // the caller (RU-14.2 v2 #4 — the probe never runs on this stack).
    assertScriptIsolationAvailable(isolation);
    if (this.source === null) {
      throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.INVALID_STATE, 'launch without source');
    }
    assertTransition(this.lifecycle, 'running');
    // SR-B #8: the server-wide container cap guards ROOT launches too — MCP
    // spawn and the hub create parentless roots, and a fan-out of roots
    // exhausts host memory exactly like the run() fan-out this cap was built
    // for (each spawned instance holds a Node process + isolate while its
    // turns queue on the shared slots). Refused as a defined error BEFORE
    // any state write — never queued (the run()-path rule verbatim).
    // resume() also asks this BEFORE contract ④'s preparation (the isolation
    // rule's placement) — this launch-time ask is the belt under it.
    this.assertContainerCapacity();
    // 6th-pass #9: the fallible I/O runs BEFORE the in-memory transition — a
    // failed write (disk full, a locked file) leaves the instance in its
    // previous state, resumable, instead of 'running' with no container.
    // SR-B #5 refinement: the MEMORY state flips just ahead of the write and
    // reverts on failure — the checkpoint write is the state-persistence
    // chokepoint, and its notification fires synchronous readers (the limit
    // observer, watch evaluation, hub rows) that read the registry's
    // memory-first overlay. With memory still on the OLD state at notify
    // time, a resume's error-paused→running transition was invisible, so the
    // observer's dedupe swallowed the NEXT error-pause episode and the
    // second limit pause of an unattended batch never got its auto-resume.
    const prior = this.lifecycle;
    this.lifecycle = 'running';
    try {
      this.store.updateState('running');
      this.appendRecord({ type: 'source', source: this.source, recordedAt: new Date().toISOString() });
      this.loadIndexes();
      // 5th-pass #5: the tree's spend is what every member recorded — derived
      // from disk, so a restart loses nothing.
      if (this.ownsPool) {
        this.budgetPool.used = this.recordedTreeSends();
        this.poolSeeded = true;
      }
    } catch (err) {
      this.lifecycle = prior; // the 6th-pass #9 guarantee, kept: no 'running' without a container
      this.persistState(prior as InstanceMeta['state'], `launch failed: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
    this.generation++;
    this.recordCount = 0;
    this.genFailures.clear();
    this.unprogressed.clear();
    this.settledBranches.clear();
    this.endedBranches.clear();
    this.genChildren.clear();
    this.genJudged.clear();
    this.genOpened.clear();
    this.genLivePaths.clear();
    this.genTimerKeys.clear();
    this.pendingHolders = this.recordedLiveHolders();


    this.event('container-spawned');
    // Memory budget (Story 52.4, AC6 — the 51.2-measured fork option, not
    // spike code): the container reads this cap back as its script isolate's
    // memoryLimit (Story 54.4), so an accumulation runaway ends INSIDE the
    // child while the host survives the process boundary. This is a V8 heap
    // limit, not an OS memory policy (hard constraint 6).
    //
    // Env boundary (2026-09-25 hardening): the container inherits ONLY the
    // OS-essential allowlist — never the server's full environment (which
    // carries the operator's API keys/secrets), and never the parent's
    // NODE_OPTIONS (which could carry --inspect into every script container).
    // See CONTAINER_ENV_ALLOWLIST in policy.ts for the rationale.
    const allowed = new Set(CONTAINER_ENV_ALLOWLIST.map((k) => k.toUpperCase()));
    const containerEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && allowed.has(key.toUpperCase())) containerEnv[key] = value;
    }
    containerEnv.NODE_OPTIONS = `--max-old-space-size=${this.containerMaxOldSpaceMb}`;
    let child: ChildProcess;
    try {
      child = fork(containerEntryPath, [], {
        // ISOLATE_NODE_FLAGS: isolated-vm's Node 20+ requirement rides every
        // container launch (RU-14 12th pass — the probe passes it too).
        execArgv: [...ISOLATE_NODE_FLAGS, ...(runningFromTs ? ['--import', 'tsx'] : [])],
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        env: containerEnv,
      });
    } catch (err) {
      // A synchronous fork failure (EAGAIN/EMFILE) is this instance's
      // error-pause, like an asynchronous one (RU-14 #17).
      const failed = new Promise<RunOutcome>((resolve) => {
        this.outcomeResolve = resolve;
      });
      this.enterErrorPause(`container fork failed: ${err instanceof Error ? err.message : String(err)}`);
      return failed;
    }
    this.child = child;
    // The trace generation turns over on the container's FIRST message —
    // the proof that it booted and runs the script: a fork that fails (also
    // asynchronously — EAGAIN after fork() returned) or a container that
    // dies while booting the isolate re-runs nothing, so the previous run's
    // tree and progress lines must stay.
    this.generationPending = true;
    liveContainerCount++;
    // 'close' fires exactly once per ChildProcess — also after a spawn that
    // failed asynchronously, which emits 'error' and 'close' but no 'exit'.
    child.once('close', () => {
      liveContainerCount--;
    });
    this.lastReportedCpuMs = 0; // per-container cumulative (a new process starts at 0)
    this.startBudgetWatch(child);

    const outcome = new Promise<RunOutcome>((resolve) => {
      this.outcomeResolve = resolve;
    });

    // RU-14 #17: a ChildProcess with no 'error' listener turns a fork failure
    // (EAGAIN/EMFILE/ENOMEM when many instances run) or an IPC error into an
    // unhandled 'error' event → the server's uncaughtException handler exits
    // the WHOLE Hammoc process. Contain it as this instance's error-pause.
    child.on('error', (err) => {
      if (this.child === child && this.lifecycle === 'running') {
        this.enterErrorPause(`container process error: ${err.message}`);
      }
    });
    child.on('message', (msg: ContainerToHost) => {
      // 4th-pass #13: a host-side failure handling a message (a determinism
      // record that could not be written) must stop the instance loudly — as
      // an unhandled rejection it only reached a log line while the script
      // ran on with a value the checkpoint never saw.
      this.onContainerMessage(child, msg).catch((err: unknown) => {
        if (this.child === child && this.lifecycle === 'running') {
          this.enterErrorPause(
            `host failed to process a container message: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });
    });
    child.on('exit', (code, signal) => {
      // A container that dies without done/scriptError while running is an
      // abnormal end → error-pause. Host kills (pause/abort/error-pause)
      // detach this.child BEFORE killing, so they never reach here — a pending
      // pause must not swallow a real crash (4th-pass #12). The exit
      // code/signal makes an OOM self-abort readable in the reason (AC6).
      if (this.child === child && this.lifecycle === 'running') {
        this.enterErrorPause(`container exited unexpectedly (code=${code}, signal=${signal})`);
      }
    });

    // Child instances receive their invocation arguments from their meta —
    // persisted at spawn, so a standalone child resume replays with the same
    // args (Story 52.3 serialization boundary). Recorded time/random values
    // ride along as the replay preload — the only shape that keeps the
    // wrapped synchronous APIs synchronous (Story 52.4, SM Decision 1).
    this.safeSend(child, {
      type: 'start',
      source: this.source,
      args: this.store.readMeta()?.invocationArgs,
      determinismPreload: Object.fromEntries(this.timeRandomIdx),
      ...this.replayFrontier(),
      heartbeatIntervalMs: this.heartbeatIntervalMs,
    });
    return outcome;
  }

  /**
   * Host-side container watch (Story 52.4, AC6 — SM Decision 6): ⑴ heartbeat
   * SILENCE past the gap limit = a blocked container event loop (synchronous
   * CPU runaway) → kill; ⑵ the self-reported cumulative CPU crossing the
   * budget is checked on receipt (onContainerMessage). Both end in
   * error-pause with a budget reason — the ONLY budget path a script cannot
   * catch: the container itself is the runaway, so there is no live script
   * to reject into. Gap detection arms on the first heartbeat (boot/loader
   * time is not a runaway); until then the boot deadline watches instead
   * (RU-14.2 v2 #8).
   */
  private startBudgetWatch(child: ChildProcess): void {
    this.heartbeatArmed = false;
    this.lastHeartbeatAt = Date.now();
    this.lastWatchTick = Date.now();
    const period = Math.max(20, Math.min(this.heartbeatIntervalMs, this.heartbeatGapLimitMs / 2));
    this.heartbeatWatch = setInterval(() => {
      const now = Date.now();
      const tickLate = now - this.lastWatchTick;
      this.lastWatchTick = now;
      if (this.child !== child || this.lifecycle !== 'running') return;
      if (tickLate > Math.max(period * 4, this.heartbeatGapLimitMs / 2)) {
        // 3rd-pass #14: THIS watch was itself held up (OS sleep, a stalled
        // host loop) — the silence is the host's, not the container's. The
        // container's beats are queued behind this tick; re-arm, don't kill.
        this.lastHeartbeatAt = now;
        return;
      }
      const gap = now - this.lastHeartbeatAt;
      if (!this.heartbeatArmed) {
        // RU-14.2 v2 #8: before the first beat the container is still
        // booting (lastHeartbeatAt = the fork). Boot time is not a runaway,
        // but a boot that never ends is no run either.
        if (gap > this.containerBootLimitMs) {
          this.enterErrorPause(
            `container did not finish starting within ${this.containerBootLimitMs}ms (no first heartbeat — script isolation boot hung)`,
          );
        }
        return;
      }
      if (gap > this.heartbeatGapLimitMs) {
        this.enterErrorPause(
          `budget kill: container heartbeat gap ${gap}ms exceeded ${this.heartbeatGapLimitMs}ms (event loop blocked — synchronous CPU runaway)`,
        );
      }
    }, period);
    this.heartbeatWatch.unref?.();
  }

  private killContainer(): void {
    // RU-14.1 v2 #7: prompts of this container still queued for a turn slot
    // leave the queue now — the generation they belong to is over.
    for (const wait of this.slotWaits) {
      wait.abort(new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.INVALID_STATE, 'the run stopped while this prompt waited for a turn slot — not firing'));
    }
    this.slotWaits.clear();
    if (this.heartbeatWatch) {
      clearInterval(this.heartbeatWatch);
      this.heartbeatWatch = null;
    }
    const child = this.child;
    this.child = null;
    if (child && !child.killed) {
      // The shared live count only drops on the async 'close' — track the
      // in-between so capacity checks can exclude our own dying container.
      this.closingOwnContainers++;
      child.once('close', () => {
        this.closingOwnContainers--;
      });
      child.kill('SIGKILL');
    }
  }

  /** Persist a lifecycle transition without letting a meta write failure
   * (disk full, a locked file on Windows) abort the transition half-way —
   * the in-memory state, lock release and waiters must still settle
   * (RU-14 3rd-pass #15). The failure is surfaced as an event. */
  private persistState(
    state: InstanceMeta['state'],
    reason?: string,
    patch?: Partial<Pick<InstanceMeta, 'finalValue'>>,
  ): void {
    try {
      this.store.updateState(state, reason, patch);
    } catch (err) {
      this.event(`state-persist-failed ${state} ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Signal every in-flight engine turn to stop (RU-14 #2). Without this an
   * abort/error-pause killed the container and released locks but left the
   * ENGINE turn running — the agent kept working, kept billing, and could
   * collide with a user who entered the now-unlocked session. Since the
   * per-turn timeout retirement (2026-10-01) this is the ONLY thing that
   * ever cuts a live turn. */
  private abortInFlightTurns(): void {
    for (const controller of this.inFlightAborts.keys()) {
      try {
        controller.abort();
      } catch {
        // best-effort — a controller may already be settled
      }
    }
    this.inFlightAborts.clear();
  }

  private releaseOwnership(): void {
    // One-batch release at instance end. The release KEY is the OWN instance
    // id while REGISTRATION runs under the root (Story 52.3, SM Decision 4):
    // for the root the two coincide and the whole tree's locks go in one
    // batch; for a child nothing matches — a child's end never releases the
    // tree (contract ⑤: 잠금 일괄 해제 = 트리 전체 종료 시점). Individually
    // released sessions are already off the ledger — no double-release.
    const released = this.ledger.releaseAllOwnedBy(this.store.instanceId);
    if (released.length > 0) {
      this.event('ownership-released');
    }
    // 6th-pass #2: a member resumed on its own AFTER its root ended is a tree
    // of one — nobody is left to batch-release what it acquired under the
    // root's name, so it releases its own acquisitions at its end.
    // Its whole subtree likewise (verify L3): a descendant it abandoned is
    // paused holding locks nobody else will ever release.
    if (this.rootInstanceId !== this.store.instanceId && this.rootHasEnded()) {
      const members = new Set<string>();
      const walk = (r: ScriptRunner) => {
        if (members.has(r.store.instanceId)) return;
        members.add(r.store.instanceId);
        for (const c of r.cascadeTargets()) walk(c);
      };
      walk(this);
      for (const sessionId of this.ledger.sessionsOwnedBy(this.ownerRef.instanceId)) {
        const member = this.ledger.ownerOf(sessionId)?.memberInstanceId;
        if (member !== undefined && members.has(member)) this.ledger.release(sessionId);
      }
    }
  }

  /** The ledger entry is THIS member's acquisition (any runner object over
   * this same instance — e.g. rebuilt after a restart — counts as itself). */
  private isOwnAcquisition(owner: SessionOwner | undefined): boolean {
    return (
      owner !== undefined &&
      owner.instanceId === this.ownerRef.instanceId &&
      owner.memberInstanceId === this.store.instanceId
    );
  }

  private rootHasEnded(): boolean {
    try {
      const state = new CheckpointStore(this.store.projectSlug, this.rootInstanceId, this.store.rootOverride).readMeta()
        ?.state;
      return state === 'completed' || state === 'aborted';
    } catch {
      return false; // unreadable root meta: keep the tree's locks (the conservative side)
    }
  }

  private complete(value: unknown): void {
    assertTransition(this.lifecycle, 'completed');
    // RU-14 2nd-pass #13: a script may end with a prompt still in flight
    // (race-with-timeout, a missing await) — the instance end releases the
    // locks, so the turn must end too, or the agent keeps working unlocked.
    this.abortInFlightTurns();
    this.killContainer();
    this.lifecycle = 'completed';
    this.join = null;
    // ONE meta write persists state + finalValue together (Story 52.5, Task
    // 5.3): the old two-write sequence had a death window that left a meta
    // saying "completed" with no finalValue — a reattaching parent would
    // silently harvest undefined. The final value survives restarts so a
    // parent reattaching later can still collect it (52.3 independent recovery).
    this.persistState('completed', undefined, { finalValue: value });
    // Kept in memory too (11th pass): a failed meta write must not hand a
    // reattaching parent `undefined` for a value this very object produced.
    this.completedWith = { value };
    // Locks release in ONE batch at instance end; pause/error-pause keep them.
    this.releaseOwnership();
    const resolve = this.outcomeResolve;
    this.outcomeResolve = null;
    resolve?.({ status: 'completed', value });
    this.flushEndWaiters({ status: 'completed', value });
    this.releaseIndexes();
  }

  /**
   * A terminal instance drops its replay indexes (11th pass): the registry
   * keeps every runner for the process lifetime, and the indexes hold every
   * response and file content the run recorded — a server running many
   * instances grew without bound. Whatever needs them later (a user release,
   * a restore walk) reloads from disk through the indexesLoaded guard.
   */
  private releaseIndexes(): void {
    this.calls.clear();
    this.timeRandomIdx.clear();
    this.timerOrigin.clear();
    this.pendingHolders.clear();
    this.sessionRefs.clear();
    this.divergedPaths.clear();
    this.userReleasedSessions.clear();
    this.branchOpenOrd.clear();
    this.boundCounts.clear();
    this.genJudged.clear();
    this.genOpened.clear();
    this.genLogSeq.clear();
    this.genFailures.clear();
    this.unprogressed.clear();
    this.settledBranches.clear();
    this.endedBranches.clear();
    this.undeliveredPrompts.clear();
    this.indexesLoaded = false;
  }

  /**
   * Contract ⑤ normal-completion join (Story 52.3, Task 4.1): the script body
   * is done but unjoined children still run — no implicit cancel. The parent
   * parks in 'awaiting-children' (the edge 52.1 deferred) until every live
   * child ENDS: all completed → completed with the script's value; any child
   * aborted by the user → error-pause (no script is left to catch it — the
   * declared awaiting-children → error-paused edge in live use). A child
   * error-pause settles nothing here — the parent keeps waiting for a
   * standalone child resume (SM Decision 5).
   *
   * A run born in a held conversation (2026-10-09) is waited for the same
   * way — the tree must not end, and batch-release its locks, while it runs —
   * but its abort is only its end: the script never asked for it, so there
   * is nothing for the script to have lost. One adopted during the wait
   * joins late (adoptChild → joinMember).
   */
  private enterAwaitingChildren(value: unknown, pending: ScriptRunner[], stops: Promise<void>[] = []): void {
    assertTransition(this.lifecycle, 'awaiting-children');
    // The body is done: this runner's OWN unawaited turns end with it (#13);
    // the children's turns are theirs and continue.
    this.abortInFlightTurns();
    this.killContainer();
    this.lifecycle = 'awaiting-children';
    this.subtreePauseStops = null;
    this.persistState('awaiting-children');
    this.event(`awaiting-children n=${pending.length}${stops.length > 0 ? ` stopping=${stops.length}` : ''}`);
    // The join is this object, not the lifecycle: a waiter of an EARLIER join
    // (error-paused, resumed, waiting again) must not count toward this one.
    const join = { value, remaining: pending.length + stops.length };
    this.join = join;
    for (const stop of stops) {
      void stop.then(() => this.joinSettled(join));
    }
    for (const child of pending) this.joinMember(join, child);
  }

  private joinMember(join: { value: unknown; remaining: number }, child: ScriptRunner): void {
    const adopted = this.isAdopted(child);
    void child.waitForEnd().then((end) => {
      if (this.join !== join || this.lifecycle !== 'awaiting-children') return;
      if (end.status === 'aborted' && !adopted) {
        this.enterErrorPause('a child instance was aborted by the user during the join wait');
        return;
      }
      this.joinSettled(join);
    });
  }

  private joinSettled(join: { value: unknown; remaining: number }): void {
    if (this.join !== join || this.lifecycle !== 'awaiting-children') return;
    join.remaining--;
    if (join.remaining === 0) this.complete(join.value);
  }

  private enterErrorPause(reason: string): void {
    if (this.lifecycle !== 'running' && this.lifecycle !== 'awaiting-children') return;
    assertTransition(this.lifecycle, 'error-paused');
    // Recorded failures are retracted ONLY when the script itself ended on
    // an error (the scriptError handler — 6th-pass #3): a crash, a budget
    // kill or a host-side error is not caused by the script leaving a
    // delivered failure uncaught, so every failure it received replays as it
    // was delivered (retracting them flipped caught failures into successes
    // and re-ran their side effects).
    this.abortInFlightTurns();
    this.killContainer();
    this.lifecycle = 'error-paused';
    this.join = null;
    this.persistState('error-paused', reason);
    this.event(`error-paused ${reason}`);
    this.noticeInterjectionStop();
    // Ownership is KEPT — error-pause is a stop, not an instance end (AC4).
    // A queued self-resume dies with it: an error-pause waits for the user.
    this.pauseRequested = false;
    this.pauseCauses = [];
    this.resumeAfterPause = false;
    // The subtree stops too, at its turn boundaries (8th pass): a stopped
    // member whose children keep firing turns and spending the tree budget is
    // not stopped at all — and a budget kill would not bound anything. A
    // pause, not an abort: the tree resumes with the member.
    this.cascadeHalt();
    this.flushPauseWaiters();
    const resolve = this.outcomeResolve;
    this.outcomeResolve = null;
    resolve?.({ status: 'error-paused', reason });
  }

  private async onContainerMessage(child: ChildProcess, msg: ContainerToHost): Promise<void> {
    if (this.child !== child) return; // message from a killed generation
    // First message that proves the SCRIPT runs: the tree generation turns
    // over now, before this message can add to it. Not the arming heartbeat
    // (sent before the script's first statement) and not a scriptError of a
    // script that never ran (boot or transform failure — the previous tree
    // stays); a script that threw out of its first statement DID run.
    if (
      this.generationPending &&
      msg.type !== 'heartbeat' &&
      !(msg.type === 'scriptError' && msg.phase !== 'run') &&
      // The container's own path-less diagnostic is not the script either.
      !(msg.type === 'log' && typeof msg.path !== 'string')
    ) {
      this.generationPending = false;
      this.genLogSeq.clear();
      // An earlier run's position may name lines of another source.
      this.sites = undefined;
      // The source's fingerprint, not a memory flag: an edit accepted on any
      // path (a drain cancelled by a pause, a late capacity refusal, a
      // restart in between) is recognized at the launch that finally runs it.
      this.trace?.generation(createHash('sha1').update(this.source ?? '').digest('hex'));
    }
    if ((msg.type === 'determinism' || msg.type === 'op' || msg.type === 'parallelOpen') && this.recordBudgetSpent()) return;
    if (msg.type === 'determinism') {
      // MUST run in this handler's synchronous prefix, with NO await before
      // or inside it (Story 52.4, SM Decision 1): IPC delivers messages in
      // order and store.append is a synchronous write, so this record is on
      // disk before any later prompt op — and therefore before any intent —
      // this value influenced. An await here would break that invariant.
      //
      // 3rd-pass #11: a forged message must not persist — only the
      // time/random shape the runtime itself emits is accepted; anything else
      // would be persisted and could corrupt every later load (or rewrite the
      // budget via a fake child-result). Since Story 54.4 the script cannot
      // reach the channel at all (no process in the isolate) — this check
      // stays as the second layer.
      const numeric = msg.kind === 'time' || msg.kind === 'perf' || msg.kind === 'random';
      if (
        !(
          (numeric && typeof msg.value === 'number' && Number.isFinite(msg.value)) ||
          // 9th pass: random bytes, base64 — at most the platform's 65536-byte quota.
          (msg.kind === 'bytes' &&
            typeof msg.value === 'string' &&
            msg.value.length <= 87_384 &&
            /^[A-Za-z0-9+/]*={0,2}$/.test(msg.value))
        ) ||
        typeof msg.path !== 'string' ||
        !Number.isInteger(msg.seq) ||
        msg.seq < 0
      ) {
        this.event('determinism-message-rejected');
        return;
      }
      // NOT path progress (11th pass): a Date.now()/Math.random() inside a
      // catch block that re-throws proves nothing about the failure being
      // handled — like the log line the progress rule already excludes.
      if (msg.kind === 'bytes') {
        // 9th verify: random bytes are recorded and shipped back on every
        // resume — a loop drawing them could grow the checkpoint (and the
        // resume message) without bound. A budget per instance, like file
        // reads (indexRecord counts what is already on disk).
        const n = Buffer.from(msg.value as string, 'base64').length;
        if (this.randomBytesRecorded + n > MAX_RECORDED_RANDOM_BYTES) {
          this.enterErrorPause(
            `budget kill: recorded random bytes over ${MAX_RECORDED_RANDOM_BYTES} per instance — draw fewer (a UUID is 16 bytes)`,
          );
          return;
        }
      }
      const record: CheckpointRecord = {
        type: 'determinism',
        kind: msg.kind,
        path: msg.path,
        seq: msg.seq,
        value: msg.value,
        ...timerFlowField(msg.timer, msg.elapsed),
      };
      this.appendRecord(record);
      this.indexRecord(record);
      return;
    }
    if (msg.type === 'heartbeat') {
      // Synchronous too — the CPU-budget verdict must not lag behind later
      // messages from a runaway container.
      const cpuMs = (msg.cpuUserMicros + msg.cpuSystemMicros) / 1000;
      if (!Number.isFinite(cpuMs) || cpuMs < 0) {
        // 5th-pass #13: a NaN/negative report would never exceed the budget —
        // only a tampered container sends one.
        this.enterErrorPause('budget kill: container sent an invalid CPU report (tampered heartbeat)');
        return;
      }
      this.heartbeatArmed = true;
      this.lastHeartbeatAt = Date.now();
      this.heartbeatsSeen++;
      // Cumulative CPU never decreases — a forged low report cannot reset it.
      this.lastReportedCpuMs = Math.max(this.lastReportedCpuMs, cpuMs);
      if (this.lastReportedCpuMs > this.cpuBudgetMs) {
        this.enterErrorPause(
          `budget kill: container JS CPU ${Math.round(this.lastReportedCpuMs)}ms exceeded budget ${this.cpuBudgetMs}ms`,
        );
      }
      return;
    }
    if (msg.type === 'log') {
      // Capped BEFORE either consumer sees it (the event ring would pin the
      // whole original too — hence the flat copy).
      const raw = String(msg.message);
      const truncated = raw.length > SCRIPT_LOG_LINE_MAX_CHARS;
      const message = truncated ? cutFlat(raw, SCRIPT_LOG_LINE_MAX_CHARS) : raw;
      this.event(`script-log ${message}`);
      // Only a script's own api.log() line (it carries its path) is progress;
      // the container's path-less diagnostics stay in the event log.
      if (
        this.trace &&
        typeof msg.path === 'string' &&
        msg.path.length <= LOG_PATH_MAX_CHARS &&
        (this.genLogSeq.has(msg.path) || this.genLogSeq.size < LOG_PATHS_MAX)
      ) {
        const seq = this.genLogSeq.get(msg.path) ?? 0;
        this.genLogSeq.set(msg.path, seq + 1);
        this.trace.log({ path: msg.path, seq, message, ...(truncated ? { truncated: true } : {}) });
      }
      return;
    }
    if (msg.type === 'site') {
      const sites = parseExecutionSites(msg.sites);
      if (sites) {
        this.sites = sites;
        this.trace?.executionSites?.(sites);
      } else this.event('site-message-rejected');
      return;
    }
    if (msg.type === 'parallelOpen') {
      // 4th-pass #3 — synchronous like determinism: IPC order puts this after
      // every op the parent path issued before parallel(), so a divergence of
      // the parent is already marked here. Branches born AFTER their parent
      // diverged belong to the new timeline from their first call on (contract
      // "첫 불일치 이후는 전부 신규 실행"); siblings opened earlier stay
      // independent. The opening POSITION is recorded (branch-opened) so a
      // later load can apply the same rule to a marker written in any earlier
      // generation. A forged message can only force fresh execution.
      if (
        typeof msg.path !== 'string' ||
        !Number.isInteger(msg.index) ||
        msg.index < 0 ||
        !Number.isInteger(msg.count) ||
        msg.count < 0 ||
        msg.count > 100_000
      ) {
        this.event('parallel-open-rejected');
        return;
      }
      this.noteProgress(msg.path);
      const branches = Array.from({ length: msg.count }, (_, i) => `${msg.path}.p${msg.index}b${i}`);
      const parentDiverged = this.divergedPaths.has(msg.path);
      // A replayed opening keeps its recorded position (re-recording it would
      // move a pre-divergence branch past a later marker's cut); a new
      // timeline's opening is recorded afresh.
      if (parentDiverged || branches.some((b) => !this.branchOpenOrd.has(b))) {
        const record: CheckpointRecord = {
          type: 'branch-opened',
          path: msg.path,
          index: msg.index,
          count: msg.count,
          ...(parentDiverged ? { parentDiverged: true } : {}),
          ...timerFlowField(msg.timer, msg.elapsed),
        };
        this.appendRecord(record);
        this.indexRecord(record);
      }
      if (parentDiverged) {
        for (const b of branches) this.divergedPaths.add(b);
        // Re-opened under a diverged parent: what the old branches held is
        // abandoned with them.
        this.dropPendingHolders((p) => branches.some((b) => p === b || p.startsWith(`${b}.`)));
      }
      const opened = this.genOpened.get(msg.path);
      if (opened) opened.push(...branches);
      else this.genOpened.set(msg.path, branches);
      return;
    }
    if (msg.type === 'parallelSettled') {
      if (
        typeof msg.path !== 'string' ||
        !Number.isInteger(msg.index) ||
        msg.index < 0 ||
        !Number.isInteger(msg.count) ||
        msg.count < 0 ||
        msg.count > 100_000 ||
        !Array.isArray(msg.fulfilled) ||
        !msg.fulfilled.every((i) => Number.isInteger(i) && i >= 0 && i < msg.count)
      ) {
        this.event('parallel-settled-rejected');
        return;
      }
      this.noteBranchesSettled(msg.path, msg.index, msg.fulfilled, msg.count);
      // The branches ended (parallel() waits for all): a recorded holder they
      // never replayed will not be reached any more (8th verify — e.g.
      // branches sharing a work queue split it differently on replay).
      this.dropPendingHolders((p) => p.startsWith(`${msg.path}.p${msg.index}b`));
      this.endedBranches.add(`${msg.path}.p${msg.index}b`);
      return;
    }
    if (msg.type === 'done') {
      this.event('script-done');
      // Under a pending pause the end is dropped with the container: the
      // pause always lands (never withdrawn), and replay re-reaches it.
      if (this.lifecycle === 'running' && !this.pauseRequested) {
        // The script ended on its own: what it never reached leaves the tree.
        this.traceEndedGen = this.generation;
        this.trace?.scriptEnded();
        this.finishScript(msg.value);
      }
      return;
    }
    if (msg.type === 'scriptError') {
      // Uncaught script failure = error-pause (contract ⓐ-2 default — the
      // script NOT catching the defined error is `on_fail: pause`).
      this.retractUncaughtFailures(new Set(msg.escapedOpIds ?? []));
      this.event(`script-error ${msg.error}`);
      // A script that ran and threw out of its body ended on its own too.
      if (msg.phase === 'run') {
        this.traceEndedGen = this.generation;
        this.trace?.scriptEnded();
      }
      this.enterErrorPause(msg.code ? `${msg.code}: ${msg.error}` : msg.error);
      return;
    }
    if (msg.type === 'op') {
      if (this.pauseRequested) {
        // 5th verify #1: under a pending pause no NEW effect starts — no turn,
        // no child, no acquisition. The reply would be dropped with the
        // container anyway, and the resumed replay re-issues the call; running
        // it now only let a child spawned mid-pause keep driving sessions after
        // the pause (and the tree) had landed.
        this.event(`op-held-by-pending-pause ${msg.op}`);
        return;
      }
      // A path-bearing op KIND must carry a real logical path and ordinal —
      // the identity every record and trace node is keyed by — whether or
      // not the fields are present at all. A malformed one is answered with
      // the defined error and touches nothing else.
      const keyed = msg as { op?: unknown; path?: unknown; seq?: unknown };
      if (
        ((typeof keyed.op === 'string' && PATH_BEARING_OPS.has(keyed.op)) || 'path' in msg) &&
        (typeof keyed.path !== 'string' || !Number.isSafeInteger(keyed.seq))
      ) {
        if (this.canAnswer(child)) {
          this.safeSend(child, {
            type: 'opResult',
            id: msg.id,
            error: { code: SCRIPT_RUNNER_ERRORS.INVALID_STATE, message: `malformed ${typeof keyed.op === 'string' ? keyed.op : 'op'} op: path/seq` },
          });
        }
        return;
      }
      if ('path' in msg) {
        this.noteProgress(msg.path);
        // verify10·verify11 신규-A: the timer flow that made this call, if
        // any — the records it writes keep it (appendRecord). Latest receipt
        // wins.
        const originKey = `${OP_COUNTER_KIND[msg.op]}|${msg.path}|${msg.seq}`;
        const origin = timerFlowField(msg.timer, msg.elapsed);
        if (origin.timer !== undefined) this.genTimerKeys.set(originKey, { timer: origin.timer, elapsed: origin.elapsed });
        else this.genTimerKeys.delete(originKey);
      }
      // The container generation this op belongs to (fixed at receipt).
      const gen = this.generation;
      // Call content of a non-prompt op, fixed at receipt — what a delivered
      // failure is recorded against (4th-pass #10).
      const failure: { op: FailureFamily; path: string; seq: number; request: string } | undefined =
        msg.op === 'sessionOpen'
          ? { op: 'session', path: msg.path, seq: msg.seq, request: this.sessionRequestOf(msg.requestedId, msg.requestedName, msg.forkFromRef, msg.engine, msg.permissionMode, msg.at) }
          : msg.op === 'runScript'
            ? { op: 'child', path: msg.path, seq: msg.seq, request: childRequestOf(msg.name, msg.args) }
            : msg.op === 'readProjectFile'
              ? { op: 'file', path: msg.path, seq: msg.seq, request: msg.relPath }
              : msg.op === 'prompt'
                ? // A non-string text is refused on the call's own argument,
                  // before any record is consulted — the same refusal on every
                  // run of that source, so it is never recorded: the record
                  // would have to name the call by a text it does not have
                  // (missing = an older record matching ANY later call there;
                  // any marker = a string an edit may really put there).
                  typeof msg.text === 'string'
                  ? { op: 'prompt', path: msg.path, seq: msg.seq, request: msg.text }
                  : undefined
                : msg.op === 'sessionRelease'
                  ? { op: 'release', path: msg.path, seq: msg.seq, request: this.handleKeyOf(msg.ref) }
                  : undefined;
      try {
        // 8th pass (owner decision): a branch that returned issues no NEW
        // calls — work it launched and did not await would drive sessions the
        // replay cannot account for (its recorded holders left when the
        // parallel settled). A call recorded while the branch was live
        // replays as usual.
        if (failure && this.onEndedBranch(failure.path) && !this.callEntry(failure.op, failure.path, failure.seq)) {
          throw new ScriptRunnerError(
            SCRIPT_RUNNER_ERRORS.BRANCH_ENDED,
            `a new ${failure.op} call on parallel branch ${failure.path} after that parallel settled — work a branch does not await must not outlive it`,
          );
        }
        let value: unknown;
        switch (msg.op) {
          case 'sessionOpen':
            value = await this.handleSessionOpen(
              msg.path,
              msg.seq,
              msg.requestedId,
              msg.requestedName,
              msg.forkFromRef,
              msg.engine,
              msg.permissionMode,
              msg.at,
            );
            break;
          case 'prompt':
            // In progress until its answer reaches the script (Story 59.1):
            // a pause holding the reply back leaves it here — a message on
            // its conversation meanwhile withdraws the answer.
            this.undeliveredPrompts.add(`${msg.path}|${msg.seq}`);
            value = await this.handlePrompt(msg.path, msg.seq, msg.ref, msg.text);
            break;
          case 'runScript':
            value = await this.handleRunScript(msg.path, msg.seq, msg.name, msg.args);
            break;
          case 'readProjectFile':
            value = this.handleReadProjectFile(msg.path, msg.seq, msg.relPath);
            break;
          case 'sessionSaveAs':
            value = await this.handleSessionSaveAs(msg.ref, msg.name, msg.path, msg.seq);
            break;
          case 'sessionRelease':
            value = this.handleSessionRelease(msg.ref, msg.path, msg.seq);
            break;
        }
        if (this.canAnswer(child)) {
          this.safeSend(child, { type: 'opResult', id: msg.id, value });
          if (msg.op === 'prompt') this.undeliveredPrompts.delete(`${msg.path}|${msg.seq}`);
        }
      } catch (err) {
        const defined = toScriptRunnerError(err);
        const deliverable =
          this.canAnswer(child) && defined.code !== SCRIPT_RUNNER_ERRORS.CHECKPOINT_WRITE_FAILED;
        // ONE failure instrumentation point for every prompt-failure shape
        // (engine failure, timeout, budget, judgment, released handle, …) —
        // except a failure replayed from the record, already traced (as
        // replayed) where it was replayed.
        // Not for an op of an earlier container generation: a turn that
        // outlived its generation must not land in the next one's tree. (The
        // container may already be gone — a turn the host error-paused on
        // killed it — and that turn still belongs to this tree.) Nor after
        // the script ended: the tree is final.
        if (
          msg.op === 'prompt' &&
          gen === this.generation &&
          this.traceEndedGen !== gen &&
          !(err instanceof Error && this.replayedFailures.has(err))
        ) {
          this.trace?.call({
            path: msg.path,
            seq: msg.seq,
            // A refused non-string text is described, never converted (an
            // object's own toString may throw).
            prompt: typeof msg.text === 'string' ? msg.text : `[${typeof msg.text}]`,
            status: 'failed',
            errorCode: defined.code,
          });
        }
        if (failure && deliverable && !(err instanceof Error && this.replayedFailures.has(err))) {
          // THE one place a delivered failure is recorded, for every call
          // family (RU-14 #11, 4th-pass #10, 5th-pass #3): whatever the
          // script is about to receive — an engine failure, a judgment it
          // could not make, a concurrent-writer or budget refusal, a released
          // handle — it may catch and take another road, so replay must hand
          // it the same failure. Failures the host caused while stopping
          // (abort, error-pause, pause) are never delivered, so never recorded:
          // the script did not see them and resume retries the call.
          const ref = msg.op === 'prompt' ? this.sessionRefs.get(msg.ref) : undefined;
          const record: CheckpointRecord = {
            type: 'call-failed',
            ...(failure.op !== 'prompt' ? { op: failure.op } : {}),
            path: failure.path,
            seq: failure.seq,
            prompt: failure.request,
            ...(ref ? { sessionId: ref.sessionId, handle: `${ref.path}#${ref.seq}` } : {}),
            code: defined.code,
            message: defined.message,
          };
          this.appendRecord(record);
          this.indexRecord(record);
          // Remember which op delivered it (3rd-pass #3), so an escaping
          // error that names the op retracts exactly this one.
          this.noteFailure({ op: failure.op, path: failure.path, seq: failure.seq, progressed: false, opId: msg.id });
          this.event(`call-failed ${failure.op} ${failure.path}:${failure.seq} ${defined.code}`);
        } else if (failure) {
          // A REPLAYED failure is re-delivered: tag it with this op too.
          const delivered = this.genFailures.get(`${failure.op}|${failure.path}|${failure.seq}`);
          if (delivered && delivered.opId === undefined) delivered.opId = msg.id;
        }
        if (deliverable) this.safeSend(child, {
          type: 'opResult',
          id: msg.id,
          error: { code: defined.code, message: defined.message },
        });
      }
    }
  }

  /** child.send guarded against a race with channel close (RU-14 #17): an
   * IPC send onto a just-closed channel throws ERR_IPC_CHANNEL_CLOSED / emits
   * 'error'. The callback form routes the failure here instead of the server's
   * fatal uncaughtException path; the container's own exit handling recovers. */
  private safeSend(child: ChildProcess, msg: Parameters<ChildProcess['send']>[0]): void {
    try {
      child.send(msg, (err) => {
        if (err) this.event(`container-send-failed ${err.message}`);
      });
    } catch (err) {
      this.event(`container-send-threw ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The script body finished: join this generation's live children or
   * complete. Only children spawned/re-attached in THIS generation count —
   * a child an earlier generation abandoned (edited call) must not hold the
   * join forever (3rd-pass #13). */
  private finishScript(value: unknown): void {
    // Every run() the new timeline makes has executed by now — a live child
    // this generation neither spawned nor re-attached is abandoned (5th-pass).
    for (const id of [...this.children.keys()]) {
      if (!this.genChildren.has(id)) this.abandonChild(id, 'unreached');
    }
    // Likewise every acquisition: a session THIS runner still holds that no
    // handle of this generation holds belongs to a timeline an edit
    // abandoned (6th-pass #7). Nobody drives it — hand it back now instead of
    // at the tree's end.
    for (const sessionId of this.ledger.sessionsOwnedBy(this.ownerRef.instanceId)) {
      if (this.isOwnAcquisition(this.ledger.ownerOf(sessionId)) && !this.hasLiveHandle(sessionId)) {
        this.ledger.release(sessionId);
        this.event(`abandoned-acquisition-released ${sessionId}`);
      }
    }
    const pending = this.currentChildren();
    // 5th-pass #1: an abandoned child still in its turn keeps driving its
    // sessions until its pause lands — the tree must not end (and batch-
    // release those locks) before every member is at rest.
    const stops = [...this.abandoning];
    if (pending.length > 0 || stops.length > 0) this.enterAwaitingChildren(value, pending, stops);
    else this.complete(value);
  }

  /**
   * An edit superseded the call that spawned this child (RU-14 5th-pass —
   * the root fix for 2nd-pass #18): nobody in the new timeline waits for it,
   * so it must not keep firing turns, spending the tree's budget, mutating
   * the project or acquiring sessions under a root that may complete without
   * it (whose one-batch release would unlock sessions it still drives, and
   * whose later acquisitions would stay locked until a restart). It is
   * PAUSED at its turn boundary — not cancelled: contract ⑤ reserves
   * cancellation for the user's explicit path, and a paused instance stays
   * resumable or abortable from the instance list.
   */
  private abandonChild(childInstanceId: string, why: string): void {
    const child = this.children.get(childInstanceId) ?? this.childSpawner?.attach(childInstanceId, this.budgetPool);
    this.children.delete(childInstanceId);
    if (!child || isTerminal(child.state)) return;
    this.event(`child-abandoned ${why} ${childInstanceId}`);
    const stopped = child.quiesce();
    this.abandoning.add(stopped);
    void stopped.finally(() => this.abandoning.delete(stopped));
  }

  /**
   * Stop this instance and its whole subtree at their turn boundaries and
   * resolve once every member is at rest — no turn in flight anywhere below
   * (5th-pass #1). Not a cancellation: members end up paused (or stay
   * paused / error-paused / awaiting their own paused children).
   */
  quiesce(): Promise<void> {
    const waits: Promise<unknown>[] = [];
    if (this.lifecycle === 'running') waits.push(this.pause({ kind: 'abandoned' }).catch(() => undefined));
    for (const child of this.cascadeTargets()) {
      if (!isTerminal(child.state)) waits.push(child.quiesce());
    }
    return Promise.all(waits).then(() => undefined);
  }

  private canAnswer(child: ChildProcess): boolean {
    return this.lifecycle === 'running' && !this.pauseRequested && this.child === child;
  }

  // --------------------------------------------------------------- operations

  private async handleSessionOpen(
    path: string,
    seq: number,
    requestedId?: string,
    requestedName?: string,
    forkFromRef?: number,
    engineRaw?: unknown,
    permissionModeRaw?: unknown,
    atRaw?: unknown,
  ): Promise<{ ref: number }> {
    const ledgerKey = `${path}#${seq}`;
    const gen = this.generation;
    // RU-14 14th-pass #8: a present id/name must be a real identifier. An
    // empty (or non-string) value is falsy, so it silently fell through to
    // the CREATE branch — the same silent-reinterpretation family the 55.3
    // engine validation forbids, here swapping the call's target for a fresh
    // context-less session. Validated BEFORE any record is consulted, like
    // the engine option: the call fails the same way on every run.
    for (const [label, value] of [['id', requestedId], ['name', requestedName]] as const) {
      if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.INVALID_STATE,
          `session({ ${label} }) expects a non-empty string — got ${JSON.stringify(value)}`,
        );
      }
    }
    // Story 55.3 (AC1): engine is validated BEFORE any record is consulted —
    // an invalid call fails the same way on every run, never silently.
    // NEW creations only: id/name loads answer the provider from the session
    // record itself and fork is an SDK(Claude) affordance, so combining
    // either with engine is a contradiction, not a preference.
    const engineOpt = this.validateSessionEngine(engineRaw, requestedId, requestedName, forkFromRef);
    // 2026-10 unattended-mode change: same discipline as engine — validated
    // BEFORE any record is consulted, so an invalid call fails identically
    // on every run. Unlike engine, the mode applies to LOADS and FORKS too
    // (it governs the runner's own turns on the session); the one hard
    // combination rule is the engine axis (Claude vocabulary only) and the
    // instance ceiling (the 40.2 valve).
    const modeOpt = this.validateSessionPermissionMode(permissionModeRaw, engineOpt);
    // Story 61.12: the fork point — same discipline, validated BEFORE any
    // record is consulted. A message id names a point in a fork's origin, so
    // it means nothing without fork.
    if (atRaw !== undefined) {
      if (typeof atRaw !== 'string' || atRaw.trim() === '') {
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.INVALID_STATE,
          `session({ at }) expects a non-empty message id string — got ${JSON.stringify(atRaw) ?? String(atRaw)}`,
        );
      }
      if (forkFromRef === undefined) {
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.INVALID_STATE,
          'session({ at }) names a fork point of the origin — it needs fork: <session handle>',
        );
      }
    }
    const atOpt = atRaw as string | undefined;
    const request = this.sessionRequestOf(requestedId, requestedName, forkFromRef, engineRaw, permissionModeRaw, atRaw);
    const judged = this.judgeCall('session', path, seq, request);
    if (judged.verdict === 'fail') this.throwRecordedFailure('session', path, seq, judged.entry);
    // A deferred placeholder (pending) re-runs the acquisition: the engine
    // defers again and the placeholder is re-recorded at the new position.
    let sessionId: string | null = judged.verdict === 'ok' ? (judged.entry.result?.value as string) : null;
    const replayed = sessionId !== null;
    const acquiredAt = judged.verdict === 'ok' ? judged.entry.ord : undefined;
    /** Provider of an id/name load (Story 55.3) — captured from the fresh
     * load's guard; a replayed load re-reads the injected read point (the
     * session ID is the fixed fact; its provider is derived, not re-decided). */
    let loadedProvider: string | undefined;
    /** Story 61.12: the fork this handle carries to its first send (deferred)
     * or keeps for a re-fork (replayed) — see SessionHandle.fork. */
    let forkInfo: SessionHandle['fork'];
    if (sessionId) {
      // Replay: the checkpoint's session ledger is authoritative — the
      // resolution was fixed at the original acquisition (결정성 경계) and
      // the boundary judgment is NOT re-run. Fork results replay the same
      // way: the session-created record fixed the issued id (ⓐ-1 / 결정성
      // 경계 "신규 생성·fork 의 결과").
      if (forkFromRef !== undefined && judged.verdict === 'ok' && judged.entry.parentSessionId !== undefined) {
        forkInfo = {
          originSessionId: judged.entry.parentSessionId,
          ...(atOpt !== undefined ? { atMessageUuid: atOpt } : {}),
          request,
        };
      }
      this.event(`session-replayed ${ledgerKey} ${sessionId}`);
      this.trace?.session({
        path, seq, action: 'replayed', sessionId,
        ...(judged.verdict === 'ok' && judged.entry.parentSessionId !== undefined
          ? { parentSessionId: judged.entry.parentSessionId }
          : {}),
      });
    } else if (forkFromRef !== undefined) {
      // ⓐ-1: fork is the EXPLICIT opt-in — the default branch context stays
      // an empty session. The fork result is external state, recorded at its
      // settlement point through the existing session-created record.
      const origin = this.requireRef(forkFromRef);
      if (origin.released) {
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.SESSION_RELEASED,
          'the fork origin session was released',
        );
      }
      if (!origin.sessionId) {
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.INVALID_STATE,
          'fork origin not materialized yet — prompt once before fork',
        );
      }
      // Story 55.3: fork is an SDK(Claude) affordance — a codex origin is
      // explicit non-support, mirroring the engine-level FORK_UNSUPPORTED
      // (the product registrar rejects codex fork sources the same way).
      if (origin.engine === 'codex') {
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.FORK_UNSUPPORTED,
          'session({ fork }) does not support a codex-session origin — fork is SDK(Claude)-only',
        );
      }
      // Forking reads the origin's transcript — it must not snapshot one
      // another member is writing (7th pass).
      await this.ensureLock(origin, gen);
      if (!this.engine.forkSession) {
        // Explicit non-support instead of silent misbehavior (SM Decision 6).
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.FORK_UNSUPPORTED,
          `engine ${this.engine.name} does not support session fork`,
        );
      }
      sessionId = await this.engine.forkSession(
        origin.sessionId,
        atOpt !== undefined ? { atMessageUuid: atOpt } : undefined,
      );
      this.assertGeneration(gen, 'session fork');
      if (sessionId) {
        const forked: CheckpointRecord = {
          type: 'session-created', path, seq, sessionId, request, parentSessionId: origin.sessionId,
        };
        this.appendRecord(forked);
        this.indexRecord(forked);
        this.event(`session-forked ${ledgerKey} ${sessionId} from=${origin.sessionId}`);
        this.trace?.session({ path, seq, action: 'forked', sessionId, parentSessionId: origin.sessionId });
      } else {
        // Story 61.12: the engine forks with the first prompt (the screen's
        // chat:send fork) — recorded like a deferred creation; the fork's
        // origin and point ride the handle to that send, and its acceptance
        // records the id with this request and the origin.
        const deferred: CheckpointRecord = { type: 'session-deferred', path, seq, request };
        this.appendRecord(deferred);
        this.indexRecord(deferred);
        forkInfo = { originSessionId: origin.sessionId, ...(atOpt !== undefined ? { atMessageUuid: atOpt } : {}), request };
        this.event(`session-fork-deferred ${ledgerKey} from=${origin.sessionId}`);
      }
    } else if (requestedId || requestedName) {
      // Load by id or by name. Name resolution reads the named store ONLY
      // here, at acquisition; the result is fixed by the session-loaded
      // record below, so a later rebinding never changes a replay.
      sessionId = requestedId ?? this.resolveSessionName(requestedName!);
      // Engine-support guard BEFORE the ownership boundary (Story 52.5, AC5):
      // an unsupported-provider session must fail with the provider error, not
      // an ownership verdict — driving it would be silent misbehavior. The
      // resolved provider doubles as the handle's engine axis (Story 55.3).
      loadedProvider = await this.assertSupportedProvider(sessionId, 'load');
      // 2026-10: the Claude-axis mode on a codex load fails HERE — before
      // the boundary claims anything (the fresh-load leg; a REPLAYED load
      // re-fails at the handle-engine check below, same code and message).
      if (modeOpt !== undefined && loadedProvider === 'codex') {
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.INVALID_STATE,
          `session({ permissionMode }) is a Claude axis — the loaded session ${sessionId} is a codex session (codex sessions carry their own approval/sandbox policies)`,
        );
      }
      // Existence/project membership (Story 54.1, AC4) — AFTER the provider
      // guard (an unsupported-provider session fails as unsupported, not as
      // unknown; codex is supported since 55.3 and reaches this check),
      // BEFORE the boundary claims anything.
      await this.verifyLoadTarget?.(sessionId);
      this.assertGeneration(gen, 'session load');
      await this.passLoadBoundary(sessionId, gen);
      const loaded: CheckpointRecord = { type: 'session-loaded', path, seq, sessionId, request };
      this.appendRecord(loaded);
      this.indexRecord(loaded);
      this.event(`session-loaded ${ledgerKey} ${sessionId}`);
      this.trace?.session({ path, seq, action: 'loaded', sessionId });
    } else {
      sessionId = await this.engine.createSession();
      this.assertGeneration(gen, 'session create');
      if (sessionId) {
        const created: CheckpointRecord = { type: 'session-created', path, seq, sessionId, request };
        this.appendRecord(created);
        this.indexRecord(created);
        this.event(`session-created ${ledgerKey} ${sessionId}`);
        this.trace?.session({ path, seq, action: 'created', sessionId });
      } else {
        // null = deferred (SDK) — materializes at the first prompt's
        // acceptance. Record WHERE it was opened (3rd-pass #1).
        const deferred: CheckpointRecord = { type: 'session-deferred', path, seq, request };
        this.appendRecord(deferred);
        this.indexRecord(deferred);
      }
    }
    let released = false;
    let diedAt: number | undefined;
    if (sessionId) {
      // RU-14 #6: a REPLAYED acquisition the USER handed back afterwards is
      // not re-owned. Only a release recorded after the acquisition counts
      // (2nd-pass #9); a fresh acquisition is always live. The handle dies AT
      // the release (6th-pass #1): what it did before replays as recorded.
      const releasedAt =
        acquiredAt === undefined
          ? undefined
          : (this.userReleasedSessions.get(sessionId) ?? []).find((o) => o > acquiredAt);
      if (replayed) this.pendingHolders.get(sessionId)?.delete(ledgerKey);
      if (replayed && releasedAt !== undefined) {
        released = true;
        diedAt = releasedAt;
        this.event(`session-replay-user-released ${sessionId}`);
      } else if (replayed) {
        // 8th verify: a replayed acquisition does not touch the ledger. The
        // ledger already holds where the recorded timeline LEFT each session
        // (kept across a pause; across a restart via the lock table) —
        // including sessions it handed back later. Re-taking them at replay
        // stalled resumes behind user turns, failed other trees' loads and
        // left handed-back sessions locked by a pause landing mid-replay; a
        // decision from the replay order or the old timeline's future flipped
        // across pauses. The lock is the MEMBER's: a handle that drives its
        // session for real makes the member hold it then (ensureLock), where
        // another holder is a loud conflict. Two handles writing at once is
        // the one-writer rule's (CONCURRENT_WRITER).
        this.event(`session-replay-live ${sessionId}`);
      } else {
        // Fresh: the load boundary (passLoadBoundary) already judged and
        // claimed a loaded session; a created one is new.
        this.own(sessionId, gen);
      }
    }
    // Engine axis of the handle (Story 55.3). Creations take the validated
    // option (the request-matching gate already guarantees a REPLAYED
    // creation's option equals the recorded choice — reuse, not
    // reinterpretation); id/name loads take the resolved provider (re-read on
    // replay: the fixed fact is the session id, the provider derives from it);
    // forks are SDK(Claude)-only. 'claude'/undefined stays absent — the
    // pre-55.3 path, byte-identical records included.
    let handleEngine: string | undefined;
    if (requestedId || requestedName) {
      handleEngine = loadedProvider ?? (sessionId ? await this.resolveSessionProvider?.(sessionId) : undefined);
      // 14th-pass #6: a REPLAYED load reaches this await with no generation
      // check after it (fresh branches assert right after their awaits —
      // the 3rd-pass #4 idiom). A pause→resume landing in that window let
      // the old generation's handler register a never-released handle into
      // the NEW generation's map, pinning the session lock until the tree
      // ended. The new generation re-issues the acquisition itself.
      this.assertGeneration(gen, 'session provider resolution');
    } else if (forkFromRef === undefined) {
      handleEngine = engineOpt;
    }
    if (handleEngine === 'claude') handleEngine = undefined;
    // 2026-10: a LOAD that resolved to a codex session cannot carry the
    // Claude mode axis — the creation-time combination rule, applied after
    // resolution (the FORK_UNSUPPORTED-on-codex-origin precedent).
    if (modeOpt !== undefined && handleEngine === 'codex') {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        `session({ permissionMode }) is a Claude axis — the loaded session ${sessionId} is a codex session (codex sessions carry their own approval/sandbox policies)`,
      );
    }
    const ref = this.nextRef++;
    this.sessionRefs.set(ref, {
      path,
      seq,
      sessionId,
      released,
      ...(diedAt !== undefined ? { releasedAt: diedAt } : {}),
      ...(handleEngine !== undefined ? { engine: handleEngine } : {}),
      ...(modeOpt !== undefined ? { permissionMode: modeOpt } : {}),
      ...(forkInfo !== undefined ? { fork: forkInfo } : {}),
    });
    return { ref };
  }

  /**
   * session({ engine }) validation (Story 55.3, AC1 — SM Decision 1): the
   * option applies to NEW creations only. Out-of-vocabulary values and any
   * combination with id/name/fork are defined errors — never a silent ignore.
   * Returns the normalized axis: 'codex', or undefined for absent/'claude'
   * (an explicit 'claude' is the self-documenting spelling of the default —
   * same path, same records).
   */
  private validateSessionEngine(
    engineRaw: unknown,
    requestedId?: string,
    requestedName?: string,
    forkFromRef?: number,
  ): string | undefined {
    if (engineRaw === undefined) return undefined;
    if (typeof engineRaw !== 'string' || !SESSION_ENGINE_VOCABULARY.includes(engineRaw)) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        `session({ engine }) expects 'claude' or 'codex' — got ${JSON.stringify(engineRaw)}`,
      );
    }
    if (requestedId !== undefined || requestedName !== undefined || forkFromRef !== undefined) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        'session({ engine }) applies to NEW sessions only — it cannot be combined with id, name or fork (a loaded session answers its own provider; fork is SDK-only)',
      );
    }
    return engineRaw === 'claude' ? undefined : engineRaw;
  }

  /**
   * session({ permissionMode }) validation (2026-10 unattended-mode change).
   * Claude permission-mode vocabulary only; a Claude-only axis, so an
   * engine-'codex' creation cannot carry it (codex approval/sandbox policies
   * are their own axes — Story 44.3); an id/name load that RESOLVES to a
   * codex session fails the same way after resolution (handleSessionOpen).
   * A ceilinged instance (MCP-originated spawn) may not request a mode wider
   * than its ceiling — the 40.2 one-way valve, enforced at acquisition so
   * the failure is deterministic across replays. Returns the mode verbatim
   * (there is no 'default value' to fold: the absent-mode default is the
   * project's effective setting, resolved per turn by the adapter).
   */
  private validateSessionPermissionMode(
    permissionModeRaw: unknown,
    engineOpt: string | undefined,
  ): string | undefined {
    if (permissionModeRaw === undefined) return undefined;
    if (typeof permissionModeRaw !== 'string' || !SESSION_PERMISSION_MODES.includes(permissionModeRaw)) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        `session({ permissionMode }) expects one of ${SESSION_PERMISSION_MODES.map((m) => `'${m}'`).join(', ')} — got ${JSON.stringify(permissionModeRaw)}`,
      );
    }
    if (engineOpt === 'codex') {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        "session({ permissionMode }) is a Claude axis — it cannot be combined with engine: 'codex' (codex sessions carry their own approval/sandbox policies)",
      );
    }
    if (
      this.permissionModeCeiling !== undefined &&
      permissionModeWidens(this.permissionModeCeiling, permissionModeRaw)
    ) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        `session({ permissionMode: '${permissionModeRaw}' }) is wider than this run's permission ceiling '${this.permissionModeCeiling}' (its run level, fixed when the run started) — narrow or match it`,
      );
    }
    return permissionModeRaw;
  }

  /** 3rd-pass #4: an async step began under an earlier container generation
   * (pause→resume while awaiting) — its result must not be recorded or
   * claimed; the new generation re-issues the call itself. */
  private assertGeneration(gen: number, what: string): void {
    if (gen !== this.generation || this.lifecycle !== 'running') {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        `${what} outlived its container generation — result discarded`,
      );
    }
  }

  /**
   * Call content of an acquisition (RU-14 2nd-pass #6) — compared on replay
   * like a prompt's text. A fork names its ORIGIN handle by the handle's
   * acquisition position (4th-pass #15) — stable across replays whether or
   * not the origin's session has materialized yet: pointing the fork at
   * another handle is an edit, not a replay.
   */
  private sessionRequestOf(requestedId?: string, requestedName?: string, forkFromRef?: number, engine?: unknown, permissionMode?: unknown, at?: unknown): string {
    const target = (() => {
      if (forkFromRef !== undefined) {
        const origin = this.sessionRefs.get(forkFromRef);
        return `fork:${origin ? `${origin.path}#${origin.seq}` : '?'}`;
      }
      // Presence, not truthiness (RU-14 verify 신규-2): an invalid-but-present
      // id/name ('' etc.) must encode as what was ASKED, never fold into
      // 'create' — a caught validation failure recorded under 'create' would
      // replay onto an edited api.session() call instead of diverging. The
      // 55.3 engine-option principle: the call always fails validation, but
      // the failure record encodes it honestly. Valid values are non-empty
      // strings, so recorded checkpoints are byte-identical (keyValue: unless
      // the value holds `+` or `"` — RU-14.1 v2 #8).
      if (requestedId !== undefined) return `id:${keyValue(requestedId)}`;
      if (requestedName !== undefined) return `name:${keyValue(requestedName)}`;
      return 'create';
    })();
    // Story 61.12: the fork point is call content too — a fork from another
    // message is an edit. Absent keeps every pre-61.12 request byte-identical;
    // an invalid value (the call always fails validation) is encoded honestly.
    const base = at === undefined ? target : `${target}+at:${keyValue(at)}`;
    // Story 55.3: the engine choice IS call content — an edit that changes it
    // diverges the path like an edited prompt. An absent or explicit-'claude'
    // engine leaves the request byte-identical to the pre-55.3 form (AC1);
    // only an engine-specified creation gets its own key ('create:codex').
    // Anything else (invalid combos/vocabulary — the call always fails
    // validation) is still encoded honestly for the failure record.
    const withEngine = (() => {
      if (engine === undefined || engine === 'claude') return base;
      if (base === 'create' && engine === 'codex') return 'create:codex';
      return `${base}+engine:${keyValue(engine)}`;
    })();
    // 2026-10: the permission mode is call content by the same principle.
    // Absent keeps the request byte-identical to the pre-change form (every
    // existing checkpoint replays unchanged); there is NO value folding —
    // an explicit mode is always a choice, because the absent-mode default
    // (the project's effective setting) is dynamic, not a fixed spelling.
    return withModeSuffix(withEngine, permissionMode);
  }

  private resolveSessionName(name: string): string {
    const resolved = this.namedSessions.resolve(name);
    if (!resolved) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.UNKNOWN_SESSION_NAME,
        `no session is saved under the name ${JSON.stringify(name)}`,
      );
    }
    return resolved;
  }

  /**
   * Contract ② load-boundary judgment (Story 52.2, AC3/AC4):
   *  - a session ANY instance tree owns (own tree included) fails
   *    IMMEDIATELY with the defined error — waiting is forbidden because it
   *    would let a parent and child wait on each other (deadlock → replaced
   *    with a noisy failure);
   *  - an unowned session with an in-flight turn waits for that turn to end,
   *    then acquisition proceeds and driving starts.
   */
  private async passLoadBoundary(sessionId: string, gen: number): Promise<void> {
    if (this.ownedByOther(sessionId)) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.SESSION_OWNED,
        `session ${sessionId} is owned by a script instance tree — release it first`,
      );
    }
    if (this.ledger.inFlightTurns(sessionId) > 0) {
      this.event(`session-load-waiting ${sessionId}`);
      await this.ledger.waitForIdle(sessionId);
      if (gen !== this.generation || this.lifecycle !== 'running') {
        // RU-14 2nd-pass #4: this load began under an earlier container
        // generation (pause→resume while draining) — the new generation
        // replays its own load; this stale one must not claim the session.
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.INVALID_STATE,
          `session load of ${sessionId} outlived its container generation — not claiming`,
        );
      }
      if (this.ownedByOther(sessionId)) {
        // Someone acquired it while we drained — owned means immediate failure.
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.SESSION_OWNED,
          `session ${sessionId} was acquired by another instance while draining its turn`,
        );
      }
    }
    // Synchronous claim at judgment success (Story 52.5, Task 5.4 — 52.2 QA
    // handover): the await window between this boundary judgment and the
    // caller's own() let two concurrent loads of the same unowned session
    // both pass and silently double-acquire. Claiming HERE, in the same
    // synchronous continuation as the final check, closes that window — the
    // second load now hits the isOwned() check above and fails loudly.
    this.own(sessionId, gen);
  }

  /**
   * Owned by anyone but THIS member (8th verify: the lock is the member's —
   * a session one of its own handles holds, or an acquisition of a timeline
   * an edit abandoned, is its own; loading it again is one more handle on
   * it). Another member of the tree, or another tree, is a competing owner
   * (contract ②). A same-member "already held" rule could not be judged the
   * same way across replay orders and pauses.
   */
  private ownedByOther(sessionId: string): boolean {
    const owner = this.ledger.ownerOf(sessionId);
    return owner !== undefined && !this.isOwnAcquisition(owner);
  }

  private handleKeyOf(ref: number): string {
    const entry = this.sessionRefs.get(ref);
    return entry ? `${entry.path}#${entry.seq}|${entry.sessionId}` : '?';
  }

  /** The path lies under a parallel of this generation that already settled
   * (every `.p<N>b<M>` segment names one parallel's branch prefix). */
  private onEndedBranch(path: string): boolean {
    let i = path.indexOf('.p');
    while (i >= 0) {
      const b = path.indexOf('b', i + 2);
      if (b < 0) break;
      if (this.endedBranches.has(path.slice(0, b + 1))) return true;
      i = path.indexOf('.p', b);
    }
    return false;
  }

  /** Recorded acquisitions still live at the recorded timeline's end: a
   * session result, no recorded script release of that handle, no user
   * release after it. */
  private recordedLiveHolders(): Map<string, Set<string>> {
    // A release names the handle by its key and session — the LATEST release
    // of that name counts only for an acquisition recorded before it (an
    // edit may have re-acquired the same key after an old release).
    const releasedAt = new Map<string, number>();
    for (const e of this.entriesOf('release')) {
      if (e.request === undefined || e.failure) continue;
      releasedAt.set(e.request, Math.max(releasedAt.get(e.request) ?? 0, e.ord));
    }
    const out = new Map<string, Set<string>>();
    for (const [key, m] of this.calls) {
      const [family, path] = splitCallKey(key);
      if (family !== 'session') continue;
      for (const [seq, entry] of m) {
        const sid = entry.result?.value;
        if (typeof sid !== 'string') continue;
        const handle = `${path}#${seq}`;
        if ((releasedAt.get(`${handle}|${sid}`) ?? 0) > entry.ord) continue;
        if ((this.userReleasedSessions.get(sid) ?? []).some((o) => o > entry.ord)) continue;
        let set = out.get(sid);
        if (!set) {
          set = new Set();
          out.set(sid, set);
        }
        set.add(handle);
      }
    }
    return out;
  }

  private dropPendingHolders(abandoned: (path: string, seq: number) => boolean): void {
    for (const [sessionId, set] of this.pendingHolders) {
      const before = set.size;
      for (const handle of [...set]) {
        const at = handle.lastIndexOf('#');
        if (abandoned(handle.slice(0, at), Number(handle.slice(at + 1)))) set.delete(handle);
      }
      // The abandoned timeline was the session's last holder (8th verify): a
      // release this generation made meanwhile was held back for it, and
      // nothing else keeps it — hand it back as that release would have.
      if (before > 0 && set.size === 0 && !this.hasLiveHandle(sessionId)) {
        this.cutTurnsOn(sessionId);
        if (this.isOwnAcquisition(this.ledger.ownerOf(sessionId))) {
          this.ledger.release(sessionId);
          this.event(`abandoned-holder-released ${sessionId}`);
        }
      }
    }
  }

  /** Hand back the ledger entries a TERMINAL subtree's members still hold
   * (10th verify): an aborted child releases nothing itself (entries are
   * root-keyed), and its replacement's loads would hit SESSION_OWNED against
   * a member that can never release. Terminal members only — a live member
   * still drives its sessions. */
  private releaseEndedSubtreeLocks(top: ScriptRunner): void {
    const terminal = new Set<string>();
    const walk = (r: ScriptRunner) => {
      if (terminal.has(r.store.instanceId)) return;
      if (!isTerminal(r.state)) return;
      terminal.add(r.store.instanceId);
      for (const c of r.cascadeTargets()) walk(c);
    };
    walk(top);
    for (const sessionId of this.ledger.sessionsOwnedBy(this.ownerRef.instanceId)) {
      const member = this.ledger.ownerOf(sessionId)?.memberInstanceId;
      if (member !== undefined && terminal.has(member)) {
        this.ledger.release(sessionId);
        this.event(`superseded-child-lock-released ${sessionId}`);
      }
    }
  }

  /** A handle of this generation is still live on the session — the member
   * holds the session for it. */
  private hasLiveHandle(sessionId: string, except?: SessionHandle): boolean {
    return [...this.sessionRefs.values()].some((r) => r !== except && r.sessionId === sessionId && !r.released);
  }

  /**
   * Engine-support guard (Story 52.5, AC5 / SM Decision 5): every non-target
   * — CLI drive, an unsupported provider's session, a judge whose evidence
   * collapsed — converges on this ONE gate: resolve the session's provider,
   * and fail with the defined error when it is outside the runner's support
   * (codex left the non-target set in 55.3 — SUPPORTED_SESSION_PROVIDERS is
   * the vocabulary). No resolver injected =
   * the guard stands down (see the option's doc comment); resolver answering
   * `undefined` = the product read point's back-compat rule (claude).
   */
  private async assertSupportedProvider(sessionId: string, context: string): Promise<string | undefined> {
    if (!this.resolveSessionProvider) return undefined;
    const provider = await this.resolveSessionProvider(sessionId);
    if (provider === undefined || SUPPORTED_SESSION_PROVIDERS.includes(provider)) return provider;
    this.event(`unsupported-engine-session ${sessionId} provider=${provider}`);
    throw new ScriptRunnerError(
      SCRIPT_RUNNER_ERRORS.UNSUPPORTED_ENGINE_SESSION,
      `session ${sessionId} is a '${provider}' engine session — outside this runner's recovery support (${context})`,
    );
  }

  private async handleSessionSaveAs(ref: number, name: string, path: string, seq: number): Promise<{ saved: true }> {
    const refEntry = this.requireRef(ref);
    // RU-14.1 v2 #2: the binding is a call at its (path, seq). One this
    // timeline already made replays without re-binding — re-executing it
    // would silently undo another instance's later rebinding of the name
    // (2nd-pass #20) — while after a divergence it runs fresh like every
    // call there: the edited timeline binds the name again. Replayed even on
    // a handle the user released since (6th-pass #1): the binding happened
    // before the release.
    if (typeof name === 'string' && refEntry.sessionId) {
      const judged = this.judgeCall('bind', path, seq, bindRequestOf(name, refEntry.sessionId));
      if (judged.verdict === 'ok') {
        this.event(`session-saved-as-replayed ${name} ${refEntry.sessionId}`);
        // 13th pass #2: re-emit the saved-name node — a node the run never
        // re-emits leaves the tree when the script ends.
        this.trace?.sessionSaved({ name, sessionId: refEntry.sessionId });
        return { saved: true };
      }
    }
    // Pre-fix records carry no position: those replay by their (name,
    // session) count — but never onto a path that diverged.
    const bindingKey = refEntry.sessionId && !this.divergedPaths.has(path) ? `${name}\0${refEntry.sessionId}` : undefined;
    const priorBindings = bindingKey ? (this.boundCounts.get(bindingKey) ?? 0) : 0;
    if (bindingKey && priorBindings > 0) {
      this.boundCounts.set(bindingKey, priorBindings - 1);
      // RU-14 2nd-pass #20: this instance already made exactly this binding
      // (an earlier generation) — re-executing it on replay would silently
      // undo another instance's later rebinding of the same name. Replayed
      // even on a handle the user released since (6th-pass #1): the binding
      // happened before the release.
      this.event(`session-saved-as-replayed ${name} ${refEntry.sessionId}`);
      // 13th pass #2: re-emit the saved-name node — a node the run never
      // re-emits leaves the tree when the script ends.
      if (refEntry.sessionId) this.trace?.sessionSaved({ name, sessionId: refEntry.sessionId });
      return { saved: true };
    }
    // A name session({ name }) could never load again is refused — for NEW bindings
    // only: one an earlier version recorded replays above like any other, or a resume
    // would fail at a call that succeeded when it was made.
    if (typeof name !== 'string' || name.trim() === '') {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        `saveAs(name) expects a non-empty string — got ${JSON.stringify(name) ?? 'nothing'}`,
      );
    }
    if (refEntry.released) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.SESSION_RELEASED,
        'the session behind this handle was released',
      );
    }
    if (!refEntry.sessionId) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        'session not materialized yet — prompt once before saveAs',
      );
    }
    // 11th pass: every binding rewrites the project's shared name table on
    // the server's main thread — a loop binding unique names stalled every
    // user quadratically, and no other budget saw it. A budget kill.
    if (this.bindsRecorded >= MAX_SESSION_BINDS) {
      this.enterErrorPause(
        `budget kill: session name bindings over ${MAX_SESSION_BINDS} per instance — a loop is binding unique names (reuse a name or bind once)`,
      );
      throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.INVALID_STATE, 'name binding budget exhausted');
    }
    // A NEW binding redirects every later load by that name — the handle
    // must hold the session's lock to make it (7th pass).
    await this.ensureLock(refEntry, this.generation);
    this.namedSessions.bind(name, refEntry.sessionId);
    // Indexed now (a positioned entry — a same-run rebinding back to this
    // session sits at another seq, 3rd-pass #10); indexing counts the
    // binding budget too.
    const saved: CheckpointRecord = { type: 'session-saved', name, sessionId: refEntry.sessionId, path, seq };
    this.appendRecord(saved);
    this.indexRecord(saved);
    this.event(`session-saved-as ${name} ${refEntry.sessionId}`);
    this.trace?.sessionSaved({ name, sessionId: refEntry.sessionId });
    return { saved: true };
  }

  /**
   * The script's own release() — a replay-identified call (7th pass). Its
   * content is the handle it releases (that handle's acquisition position);
   * replayed, it kills the handle AT its recorded position (calls recorded
   * before it keep replaying, even when a parallel branch replays the release
   * first); fresh, it is recorded. Only a lock THIS handle holds is released
   * — never a later acquisition's, never another member's.
   */
  private handleSessionRelease(ref: number, path: string, seq: number): { released: true } {
    const refEntry = this.requireRef(ref);
    const handle = `${refEntry.path}#${refEntry.seq}`;
    // The call content is the handle's position AND its session (7th verify):
    // an edit that re-creates the acquisition at that position makes it a
    // different handle — its old release must not replay onto it.
    const judged = this.judgeCall('release', path, seq, `${handle}|${refEntry.sessionId}`);
    if (judged.verdict === 'fail') this.throwRecordedFailure('release', path, seq, judged.entry);
    if (!refEntry.released) {
      if (refEntry.sessionId) this.releaseHandleLock(refEntry);
      if (judged.verdict === 'ok') {
        refEntry.releasedAt = judged.entry.ord;
      } else {
        const record: CheckpointRecord = {
          type: 'session-released',
          path,
          seq,
          handle: `${handle}|${refEntry.sessionId}`,
          sessionId: refEntry.sessionId,
        };
        this.appendRecord(record);
        this.indexRecord(record);
        refEntry.releasedAt = this.recordOrdinal;
      }
    }
    refEntry.released = true; // covers the deferred (never-materialized) case too
    return { released: true };
  }

  /** A handle is released: its runner turns end (5th-pass #12), and the
   * member hands the session back when this was its last holder of it —
   * live, or recorded and not replayed yet (8th verify). */
  private releaseHandleLock(refEntry: SessionHandle): void {
    const sessionId = refEntry.sessionId!;
    // 8th verify: a holder the recorded timeline keeps but this generation
    // has not replayed yet counts too — replay order is not timeline order
    // (a later holder's acquisition may simply not have arrived yet).
    if (this.hasLiveHandle(sessionId, refEntry) || (this.pendingHolders.get(sessionId)?.size ?? 0) > 0) {
      this.cutTurnsOn(sessionId, refEntry);
      return;
    }
    this.cutTurnsOn(sessionId);
    if (this.isOwnAcquisition(this.ledger.ownerOf(sessionId))) {
      this.ledger.release(sessionId);
      this.event(`session-released ${sessionId}`);
    }
  }

  /**
   * The member holds the session before a handle drives it for real (a turn,
   * a fork, a new name binding, a recovery) — a replayed acquisition may
   * have found it held elsewhere, or unowned. The checks of any acquisition:
   * a turn in flight on an unowned session is waited for, another holder is
   * a loud conflict.
   */
  private async ensureLock(refEntry: SessionHandle, gen: number): Promise<void> {
    if (refEntry.released || !refEntry.sessionId) return;
    const sessionId = refEntry.sessionId;
    if (this.ledger.ownerOf(sessionId) === this.ownerRef) return;
    if (!this.ledger.isOwned(sessionId) && this.ledger.inFlightTurns(sessionId) > 0) {
      this.event(`session-lock-waiting ${sessionId}`);
      await this.ledger.waitForIdle(sessionId);
      this.assertGeneration(gen, 'session lock');
      // The user may have taken the session back meanwhile (8th verify).
      if (refEntry.released) {
        throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.SESSION_RELEASED, `session ${sessionId} was released while this handle waited for it`);
      }
    }
    this.own(sessionId, gen);
  }

  /** Every checkpoint append goes through here — the record budget's count
   * (7th-pass #4/#5). */
  private appendRecord(record: CheckpointRecord): void {
    // A call timer code made: every record that starts or fails it names the
    // flow (verify10·verify11 신규-A) — set here, on the object the caller
    // indexes next.
    const originKey = originKeyOf(record);
    const origin = originKey === undefined ? undefined : this.genTimerKeys.get(originKey);
    if (origin !== undefined) {
      record.timer = origin.timer;
      if (origin.elapsed !== undefined) record.elapsed = origin.elapsed;
    }
    try {
      this.store.append(record);
    } catch (err) {
      // RU-14 10th pass: a failed append is HOST-side (disk full, a file
      // held by an indexer) — it says nothing about the call, whose turn may
      // have completed. Delivering it recorded a completed turn as an
      // ENGINE_ERROR the moment the file was writable again. The instance
      // stops; the resume re-judges the call (a completed turn harvests).
      const reason = err instanceof Error ? err.message : String(err);
      this.enterErrorPause(`checkpoint write failed (${record.type}): ${reason}`);
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.CHECKPOINT_WRITE_FAILED,
        `checkpoint write failed (${record.type}): ${reason}`,
      );
    }
    this.recordCount++;
  }

  /** The record budget is spent: stop the instance loudly (a budget kill)
   * before a record-producing message is handled. */
  private recordBudgetSpent(): boolean {
    if (this.recordCount < this.maxRecords) return false;
    this.enterErrorPause(
      `budget kill: checkpoint record budget (${this.maxRecords} per run) exhausted — a loop is recording without bound (a Date.now()/performance.now() busy-wait — use setTimeout — or a retry loop polling something that keeps failing)`,
    );
    return true;
  }

  /**
   * Saved-script call (Story 52.3, SM Decision 1): the child is a REAL
   * registry instance — own CheckpointStore, own ScriptRunner, own recovery
   * unit. The parent keeps two records: the spawn record (call content =
   * name + args, the prefix-matching key) and the child-result determinism
   * record (written by the host-side completion watch at the child's
   * settlement point — even while the parent is paused). Parent replay
   * reuses a recorded result without re-running the child, reattaches to an
   * unfinished child by its instance id, and treats an edited call content
   * as path divergence (fresh spawn, latest wins).
   */
  private async handleRunScript(
    path: string,
    seq: number,
    name: unknown,
    args: unknown,
  ): Promise<unknown> {
    const key = `${path}:${seq}`;
    // The container passes the name through unchecked (verify RU-14.1 v2
    // #9): a non-string is the call's own defined error, validated BEFORE any
    // record is consulted like session()'s id/name — the call fails the same
    // way on every run, and nothing below ever converts it.
    if (typeof name !== 'string') {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        `run(name) expects a saved script name string — got ${JSON.stringify(name) ?? String(typeof name)}`,
      );
    }
    // RU-14.2 v2 #4: the child's start below refuses SYNCHRONOUSLY (so this
    // call gets ISOLATION_UNAVAILABLE) only on a settled verdict — a running
    // parent normally holds one; when it does not, wait for the shared probe.
    if (settledScriptIsolationStatus() === null) await getScriptIsolationStatus();
    const judged = this.judgeCall('child', path, seq, childRequestOf(name, args));
    if (judged.verdict === 'fail') {
      // A replayed FAILURE of a child that was spawned (the user aborted it
      // and the parent caught the error) re-emits the spawn node too — a
      // node a run never re-emits leaves the tree when the script ends.
      const attempt = judged.entry.attempt;
      if (attempt?.kind === 'child') {
        this.trace?.childSpawn({ path, seq, scriptName: name, args, childInstanceId: attempt.childInstanceId });
      }
      this.throwRecordedFailure('child', path, seq, judged.entry);
    }
    if (judged.verdict === 'ok') {
      // Completed child: the settled result replays — zero child engine
      // calls, zero new instances (결정성 경계 child-result).
      this.event(`child-result-replayed ${key}`);
      // 13th pass #2: a node the run never re-emits leaves the tree when the
      // script ends — a replayed child that emitted nothing vanished for good.
      // Re-emit like the fresh spawn does.
      const attempt = judged.entry.attempt;
      if (attempt?.kind === 'child') {
        this.trace?.childSpawn({ path, seq, scriptName: name, args, childInstanceId: attempt.childInstanceId });
      }
      return judged.entry.result?.value;
    }
    // The child an abandoned timeline spawned at this key (5th-pass): retired
    // below, whether the call itself changed or the path diverged earlier.
    let superseded = judged.verdict === 'fresh' ? judged.superseded?.attempt : undefined;
    if (judged.verdict === 'pending' && judged.entry.attempt?.kind === 'child') {
      const spawn = judged.entry.attempt;
      // Unfinished child: REATTACH to the existing instance (no re-spawn)
      // and resume it — the parent-resume path for a paused/error-paused
      // sub-tree rides this same edge (Task 4.2, no separate resume chain).
      const attached = this.childSpawner?.attach(spawn.childInstanceId, this.budgetPool);
      if (attached && attached.state === 'aborted' && judged.entry.retracted === true) {
        // The user aborted the child, the parent received CHILD_ABORTED and
        // let it escape (recorded → retracted → error-pause → resume): the
        // contract's retry re-runs the call — an aborted child cannot be
        // resumed, so a fresh one takes its place (10th pass; reattaching
        // threw the same CHILD_ABORTED on every resume with no way out).
        // WITHOUT a retraction the abort was never delivered (the parent was
        // paused when it landed) — the reattach below delivers it once
        // (10th verify: superseding there re-ran work the user cancelled).
        this.event(`child-aborted-superseded ${key} ${spawn.childInstanceId}`);
        this.markDiverged(path, seq, 'child');
        // The dead member's ledger entries would block the replacement's
        // loads (its abort released nothing — entries are root-keyed):
        // hand back what its terminal subtree still holds (10th verify).
        this.releaseEndedSubtreeLocks(attached);
      } else if (attached) {
        // RU-14 #20: the spawn record was written but the child's start()
        // never ran (crash in the window between the two). Reattach lands a
        // 'created' runner that neither resume nor the parent's wait would
        // ever start — it is begun below with its source. 4th-pass #16: the
        // source recorded at registration backs a saved script renamed or
        // deleted since; with neither, fail loudly (before the child joins
        // the active set) instead of waiting forever on it.
        const createdSource =
          attached.state === 'created'
            ? (this.resolveScript?.(spawn.scriptName) ?? attached.recordedInitialSource())
            : undefined;
        if (attached.state === 'created' && createdSource === undefined) {
          throw new ScriptRunnerError(
            SCRIPT_RUNNER_ERRORS.UNKNOWN_SCRIPT_NAME,
            `child ${spawn.childInstanceId} never started and no source is available for ${JSON.stringify(spawn.scriptName)}`,
          );
        }
        if (createdSource !== undefined) this.startChild(attached, createdSource, spawn.childInstanceId);
        this.event(`child-reattached ${key} ${spawn.childInstanceId}`);
        // 13th pass #2: same as the completed-child replay — the reattach must
        // re-emit its node or a generation reset loses it from the tree.
        this.trace?.childSpawn({ path, seq, scriptName: spawn.scriptName, args, childInstanceId: spawn.childInstanceId });
        this.children.set(spawn.childInstanceId, attached);
        this.genChildren.add(spawn.childInstanceId);
        // Held by an interjection (Story 59.1): reattached but not resumed —
        // this call waits for its result like for any stopped child.
        const held = this.skipHeld(attached);
        if (!held && (attached.state === 'paused' || attached.state === 'error-paused')) {
          void attached.resume().catch((err: unknown) => {
            this.event(`child-resume-failed ${spawn.childInstanceId} ${err instanceof Error ? err.message : String(err)}`);
          });
        } else if (!held && attached.state === 'awaiting-children') {
          // RU-14 #9: the child's body is done but a paused grandchild sits
          // under it — descend and resume it (the pause cascade reached it,
          // the resume must too).
          attached.cascadeResume();
        } else if (!held && attached.state === 'running') {
          // RU-14 2nd-pass #12: still running with the cascade's pause
          // pending (parent resumed right after pausing).
          attached.resumeAfterPendingPause();
        }
        return await this.awaitChildResult(path, seq, spawn.childInstanceId, attached);
      }
      // The child's checkpoint is gone — fall through to a fresh spawn
      // (inherited assurance level: no full-reproduction promise).
      this.markDiverged(path, seq, 'child');
      superseded = spawn;
    }
    if (superseded?.kind === 'child') {
      this.event(`child-diverged ${key} recorded=${superseded.scriptName} now=${name}`);
      this.abandonChild(superseded.childInstanceId, key);
    }

    // RU-14 #15: charge the spawn against the parent's total-call budget BEFORE
    // creating the child. Each child gets its OWN fresh budget, so without this
    // a `while (…) await api.run(…)` loop (same depth every iteration, so the
    // depth cap never trips, and the parent writes no intents of its own) would
    // spawn unboundedly. The count is reconstructed from child-spawned records
    // on restart (see indexRecord), so this survives a resume.
    if (this.engineSendsUsed >= this.totalCallBudget || this.poolExhausted()) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.TOTAL_CALL_BUDGET_EXCEEDED,
        `total-call budget exhausted (${this.budgetText()}) — run() rejects like prompt()`,
      );
    }

    // Fresh spawn. Depth is enforced HERE, at spawn time (AC6): parent depth
    // + 1 against the structure-only cap in policy.ts.
    const childDepth = this.depth + 1;
    if (childDepth > MAX_CHILD_INSTANCE_DEPTH) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.CHILD_DEPTH_EXCEEDED,
        `child instance depth ${childDepth} exceeds the cap ${MAX_CHILD_INSTANCE_DEPTH} (runaway-recursion guard)`,
      );
    }
    const source = this.resolveScript?.(name);
    if (source === undefined) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.UNKNOWN_SCRIPT_NAME,
        `no saved script is registered under ${JSON.stringify(name)}`,
      );
    }
    if (liveContainerCount >= this.maxLiveContainers) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.CHILD_CAPACITY_EXCEEDED,
        `${liveContainerCount} script containers are already running (cap ${this.maxLiveContainers}) — run() is refused; batch the fan-out`,
      );
    }
    if (!this.childSpawner) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        'no child spawner configured — the registry binds one; tests inject it',
      );
    }
    const { instanceId, runner } = this.childSpawner.spawn({
      scriptName: name,
      source,
      invocationArgs: args,
      parentInstanceId: this.store.instanceId,
      rootInstanceId: this.rootInstanceId,
      depth: childDepth,
      // RU-14 2nd-pass #14: the child may spend at most what the tree has
      // left (minus this spawn's own unit). 3rd-pass #7: and it draws LIVE
      // from the same pool, so parallel siblings cannot each spend it all.
      totalCallBudget: Math.max(0, this.budgetPool.total - this.budgetPool.used - 1),
      // Ceiling inheritance (2026-10): the valve covers the whole tree.
      ...(this.permissionModeCeiling !== undefined
        ? { permissionModeCeiling: this.permissionModeCeiling }
        : {}),
      ...(this.unattended === true ? { unattended: true } : {}),
      ...(this.runLevel !== undefined ? { runLevel: this.runLevel } : {}),
      budgetPool: this.budgetPool,
    });
    const record: CheckpointRecord = {
      type: 'child-spawned',
      path,
      seq,
      childInstanceId: instanceId,
      scriptName: name,
      args,
    };
    try {
      this.appendRecord(record);
    } catch (err) {
      // RU-14.1 v2 #6 (adoptChild's rule): a child whose spawn the parent
      // could not record never joined the tree — no cascade or tree delete
      // reaches it, and the next replay spawns its own. End it.
      runner.abort('its parent could not record the spawn');
      throw err;
    }
    this.indexRecord(record);
    this.budgetPool.used++;
    this.childIds().add(instanceId);
    this.event(`child-spawned ${key} ${instanceId}`);
    this.trace?.childSpawn({ path, seq, scriptName: name, args, childInstanceId: instanceId });
    this.startChild(runner, source, instanceId);
    this.children.set(instanceId, runner);
    this.genChildren.add(instanceId);
    return await this.awaitChildResult(path, seq, instanceId, runner);
  }

  /** Start a child, surfacing a failure to LAUNCH (a write that failed before
   * its container existed) as this call's defined failure (verify M2). A
   * child that never started must not join the active set — the join would
   * wait forever on it. Its spawn record stays: the next replay re-attaches
   * the still-'created' child and starts it again. */
  private startChild(runner: ScriptRunner, source: string, childInstanceId: string): void {
    try {
      void runner.start(source).catch(() => undefined);
    } catch (err) {
      // Story 54.4 (Task 5.4): an environment without script isolation keeps
      // its own defined code, so the parent script can tell it apart.
      // SR-B #8: the launch-time capacity refusal keeps its code too — the
      // parent's own pre-spawn check can race a cap that filled meanwhile.
      if (
        err instanceof ScriptRunnerError &&
        (err.code === SCRIPT_RUNNER_ERRORS.ISOLATION_UNAVAILABLE || err.code === SCRIPT_RUNNER_ERRORS.CHILD_CAPACITY_EXCEEDED)
      ) throw err;
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        `child ${childInstanceId} could not start: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Host-side child completion watch: waits for the child's END and records
   * the result at its settlement point (외부 상태 확정 원칙 — the append
   * happens even while the parent is paused; only the op REPLY is parked).
   * A child error-pause settles nothing — the parent's call stays pending
   * for a standalone child resume; ONLY a user abort rejects it, with the
   * defined error (caught = continue, uncaught = parent error-pause).
   */
  private async awaitChildResult(
    path: string,
    seq: number,
    childInstanceId: string,
    runner: ScriptRunner,
  ): Promise<unknown> {
    const end = await runner.waitForEnd();
    if (end.status === 'aborted') {
      // The dead subtree's sessions are unreachable now — hand them back at
      // DELIVERY too (10th verify L2, the supersede edge's sibling): a
      // script catching this and taking the session over, or re-running the
      // work itself, must not hit SESSION_OWNED against a member that can
      // never release.
      this.releaseEndedSubtreeLocks(runner);
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.CHILD_ABORTED,
        `child instance ${childInstanceId} was aborted by the user`,
      );
    }
    const dedupeKey = `${path}#${seq}:${childInstanceId}`;
    if (!this.childResultsRecorded.has(dedupeKey)) {
      const record: CheckpointRecord = {
        type: 'determinism',
        kind: 'child-result',
        path,
        seq,
        value: end.value,
        // RU-14 #8: stamp the producing child so a late watcher from a
        // superseded (diverged-away) child cannot be paired with the current
        // spawn at the same (path, seq).
        childInstanceId,
        // RU-14 2nd-pass #14: the child's sends charge the parent's budget.
        sendsUsed: runner.sendsUsed,
      };
      this.appendRecord(record);
      this.indexRecord(record);
      // AFTER the append (10th verify): a failed write must not mark the
      // result recorded — the healed disk gets it on a later pass.
      this.childResultsRecorded.add(dedupeKey);
      this.event(`child-result-recorded ${path}:${seq}`);
    }
    return end.value;
  }

  /**
   * A run born in a conversation this tree holds (2026-10-09 owner decision —
   * the child-routing alternative RU-05 #8 left open): an MCP spawn from a
   * held conversation becomes a MEMBER of the tree instead of a lineage-free
   * root. It lives inside the tree's discipline — the depth cap (one level
   * below the member holding the conversation), the shared call budget, the
   * permission ceiling, the stop / pause / release cascades and the
   * end-of-tree join (the tree does not end, and batch-release its locks,
   * while it runs) — but outside the script's replay: the script never asked
   * for it, so nothing waits for its value, an edited resume never abandons
   * it, and its abort is only its end. A `child-adopted` record carries the
   * membership across restarts. It starts at once, whatever the tree's own
   * state — a stop issued after it exists reaches it. A stop already pending
   * on the member it is born under reaches it too (SR-B v2 #7): that pause
   * cascaded to the subtree once, when it was asked, so a member born
   * after it gets the same cascade here — under a pending pause no new
   * effect starts (the op rule), and the stop lands on it at once.
   */
  adoptChild(args: AdoptChildArgs): { instanceId: string; runner: ScriptRunner } {
    if (isTerminal(this.lifecycle)) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        `the run holding the conversation has ended (state ${this.lifecycle})`,
      );
    }
    if (!this.childSpawner?.adopt) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        'no child spawner that can adopt is configured — the registry binds one; tests inject it',
      );
    }
    const childDepth = args.originDepth + 1;
    if (childDepth > MAX_CHILD_INSTANCE_DEPTH) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.CHILD_DEPTH_EXCEEDED,
        `child instance depth ${childDepth} exceeds the cap ${MAX_CHILD_INSTANCE_DEPTH} (runaway-recursion guard)`,
      );
    }
    // A runner restored from disk and never launched here has neither its
    // indexes nor the tree's spend yet — the charge below needs both.
    if (!this.indexesLoaded && this.lifecycle !== 'running') this.loadIndexes();
    this.seededBudgetPool();
    if (this.engineSendsUsed >= this.totalCallBudget || this.poolExhausted()) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.TOTAL_CALL_BUDGET_EXCEEDED,
        `total-call budget exhausted (${this.budgetText()}) — the run holding this conversation cannot take another member`,
      );
    }
    if (liveContainerCount >= this.maxLiveContainers) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.CHILD_CAPACITY_EXCEEDED,
        `${liveContainerCount} script containers are already running (cap ${this.maxLiveContainers}) — the launch is refused; wait for instances to finish or stop some, then retry`,
      );
    }
    const ceiling = narrowerCeiling(this.permissionModeCeiling, args.permissionModeCeiling);
    // The tree's own level bounds a member born in its conversation, like the ceiling.
    const runLevel = narrowerCeiling(this.runLevel, args.runLevel);
    const { instanceId, runner } = this.childSpawner.adopt({
      source: args.source,
      ...(args.scriptName !== undefined ? { scriptName: args.scriptName } : {}),
      ...(args.label !== undefined ? { label: args.label } : {}),
      invocationArgs: args.invocationArgs,
      parentInstanceId: this.store.instanceId,
      rootInstanceId: this.rootInstanceId,
      depth: childDepth,
      totalCallBudget: Math.max(0, this.budgetPool.total - this.budgetPool.used - 1),
      ...(ceiling !== undefined ? { permissionModeCeiling: ceiling } : {}),
      ...(this.unattended === true ? { unattended: true } : {}),
      ...(runLevel !== undefined ? { runLevel } : {}),
      budgetPool: this.budgetPool,
      originSessionId: args.originSessionId,
    });
    const record: CheckpointRecord = {
      type: 'child-adopted',
      childInstanceId: instanceId,
      originSessionId: args.originSessionId,
      recordedAt: new Date().toISOString(),
    };
    try {
      this.appendRecord(record);
    } catch (err) {
      // Never joined the tree — end it, or a 'created' row would sit in the
      // list forever (only an ended tree can be deleted).
      runner.abort('it could not join the run holding its conversation');
      throw err;
    }
    this.indexRecord(record);
    this.budgetPool.used++;
    this.childIds().add(instanceId);
    this.adoptedIds().add(instanceId);
    this.adopted.set(instanceId, runner);
    this.event(`child-adopted ${instanceId} from ${args.originSessionId}`);
    try {
      this.startChild(runner, args.source, instanceId);
    } catch (err) {
      // A launch refused before its container existed: it never ran — end it
      // so the join does not wait on a run that cannot start.
      runner.abort(err instanceof Error ? err.message : String(err));
      throw err;
    }
    // SR-B v2 #7: born while this member's stop is pending (its own or a
    // person's pause, an interjection, an ancestor's pause or error-pause
    // cascaded onto it) — the cascade that stop ran when it was asked missed
    // this member, so it is applied now, the way cascadePause reaches a
    // running child. The member has no turn out yet, so it lands at once and
    // the tree's resume (resumeAdopted) restarts it with the rest. An already
    // paused or error-paused tree is left as before: there the adoption is a
    // person's act in the held conversation, and it runs.
    if (this.pauseRequested && runner.state === 'running') {
      void runner.pause({ kind: 'ancestor-pause' }).catch(() => undefined);
    }
    // Born during the end-of-body join: the tree waits for it too.
    if (this.lifecycle === 'awaiting-children' && this.join) {
      this.join.remaining++;
      this.joinMember(this.join, runner);
    }
    return { instanceId, runner };
  }

  /**
   * readProjectFile host enforcement (Story 52.4, AC3 — contract ⓐ-3):
   * read-only (no write surface exists), root-bounded (absolute paths and
   * `..` escapes are judged AFTER normalization), size-limited with NO
   * truncation (over the limit = defined error — SM Decision 3), and the
   * WHOLE content is recorded as a determinism record so replay returns the
   * recorded copy with zero disk re-reads. Replay matching is (kind, path,
   * seq) latest-wins, independent of prompt divergence (SM Decision 2).
   */
  private handleReadProjectFile(path: string, seq: number, relPath: string): string {
    // RU-14 #12: replay only when the RECORDED relPath matches the requested
    // one (judgeCall's request comparison) — an edited relPath is a
    // mismatch like any other call content and diverges the path.
    const judged = this.judgeCall('file', path, seq, relPath);
    if (judged.verdict === 'fail') this.throwRecordedFailure('file', path, seq, judged.entry);
    if (judged.verdict === 'ok') {
      this.event(`project-file-replayed ${path}:${seq} ${relPath}`);
      return judged.entry.result?.value as string;
    }
    if (this.projectFileReads >= PROJECT_FILE_MAX_READS || this.projectFileBytes >= PROJECT_FILE_TOTAL_MAX_BYTES) {
      // RU-14 2nd-pass #15: every read records the whole content — an
      // unbounded polling loop would grow the checkpoint without limit.
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.PROJECT_FILE_BUDGET_EXCEEDED,
        `readProjectFile budget exhausted (${this.projectFileReads}/${PROJECT_FILE_MAX_READS} reads, ${this.projectFileBytes}/${PROJECT_FILE_TOTAL_MAX_BYTES} bytes recorded)`,
      );
    }
    if (!this.projectRoot) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.PROJECT_ROOT_UNAVAILABLE,
        'no project root is wired into this runner — readProjectFile is an explicit non-target here',
      );
    }
    const root = nodePath.resolve(this.projectRoot);
    const resolved = nodePath.resolve(root, relPath);
    const rel = nodePath.relative(root, resolved);
    if (escapesRoot(rel)) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.PROJECT_FILE_OUTSIDE_ROOT,
        `readProjectFile(${JSON.stringify(relPath)}) escapes the project root`,
      );
    }
    let size: number;
    let content: string;
    try {
      // RU-14 #22: the string check above only bounds the lexical path. A
      // symlink/junction INSIDE the project pointing OUT of it would pass and
      // read an out-of-root file. Compare REAL paths (symlinks resolved) too —
      // the boundary the API promises is the real directory tree, not string
      // shape. realpath throws for a missing file → the read-failed path below.
      const realRoot = realpathSync(root);
      const assertInside = (real: string) => {
        if (escapesRoot(nodePath.relative(realRoot, real))) {
          throw new ScriptRunnerError(
            SCRIPT_RUNNER_ERRORS.PROJECT_FILE_OUTSIDE_ROOT,
            `readProjectFile(${JSON.stringify(relPath)}) resolves through a link to outside the project root`,
          );
        }
      };
      // A link already there is refused before anything is opened.
      assertInside(realpathSync(resolved));
      // RU-14 9th pass: a FIFO, socket or device would block this synchronous
      // read — and with it the whole server's event loop — or never end. One
      // non-blocking handle is checked AND read: a stat then a re-open by
      // path could be swapped in between.
      const fd = openSync(resolved, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
      try {
        // RU-14.1 v2 #10: the check above judged a PATH, and the path may have
        // become a link out of the project by the time it was opened. The
        // boundary is judged again for the opened FILE: it must be the very
        // file (device + file id) the path's real location — inside the
        // root — names now. A swap at any point makes the two differ or the
        // real location leave the root: refused, never read.
        const realNow = realpathSync(resolved);
        assertInside(realNow);
        const opened = fstatSync(fd, { bigint: true });
        const named = statSync(realNow, { bigint: true });
        if (opened.dev !== named.dev || opened.ino !== named.ino) {
          throw new ScriptRunnerError(
            SCRIPT_RUNNER_ERRORS.PROJECT_FILE_OUTSIDE_ROOT,
            `readProjectFile(${JSON.stringify(relPath)}) changed while it was being opened — not read`,
          );
        }
        const stat = fstatSync(fd);
        if (!stat.isFile()) {
          throw new ScriptRunnerError(
            SCRIPT_RUNNER_ERRORS.PROJECT_FILE_READ_FAILED,
            `readProjectFile(${JSON.stringify(relPath)}) is not a regular file`,
          );
        }
        size = stat.size;
        if (size > PROJECT_FILE_MAX_BYTES) {
          throw new ScriptRunnerError(
            SCRIPT_RUNNER_ERRORS.PROJECT_FILE_TOO_LARGE,
            `readProjectFile(${JSON.stringify(relPath)}) is ${size} bytes — over the ${PROJECT_FILE_MAX_BYTES}-byte limit; reads are never truncated`,
          );
        }
        content = readFileSync(fd, 'utf8');
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      if (err instanceof ScriptRunnerError) throw err;
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.PROJECT_FILE_READ_FAILED,
        `readProjectFile(${JSON.stringify(relPath)}) failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const record: CheckpointRecord = {
      type: 'determinism',
      kind: 'project-file',
      path,
      seq,
      value: { relPath, content },
    };
    this.appendRecord(record);
    this.indexRecord(record);
    this.event(`project-file-recorded ${path}:${seq} ${relPath}`);
    return content;
  }

  private requireRef(ref: number): SessionHandle {
    const refEntry = this.sessionRefs.get(ref);
    if (!refEntry) {
      throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.INVALID_STATE, `unknown session ref ${ref}`);
    }
    return refEntry;
  }

  private own(sessionId: string, gen?: number): void {
    // RU-14 #4: an abort/error-pause during an await window before this call
    // must not leave a terminal instance owning the session — that lock would
    // survive until a server restart, rejecting every input on the session.
    if (isTerminal(this.lifecycle)) {
      this.event(`session-own-skipped-terminal ${sessionId}`);
      return;
    }
    if (gen !== undefined && gen !== this.generation) {
      // 2nd-pass #4: work begun under an earlier container generation.
      this.event(`session-own-skipped-stale-generation ${sessionId}`);
      return;
    }
    const current = this.ledger.ownerOf(sessionId);
    if (current === this.ownerRef) return;
    if (current && !this.isOwnAcquisition(current)) {
      // RU-14 #7: another instance tree legitimately owns this session. The
      // replay path used to overwrite it silently (latest-owner-wins), stealing
      // a session another instance was driving. A genuine conflict is a noisy
      // failure, not a silent steal — and so is another MEMBER of this same
      // tree holding it (6th-pass verification: contract ② forbids a tree
      // member taking a session another member holds; the replay path used to
      // take it over by tree name alone).
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.SESSION_OWNED,
        `session ${sessionId} is owned by another instance${current.instanceId === this.ownerRef.instanceId ? ' of this tree' : ' tree'} — cannot re-take it on replay`,
      );
    }
    // This member's own earlier acquisition (e.g. a runner rebuilt over the
    // same checkpoint) or unowned: take it (Task 1.3).
    this.ledger.own(sessionId, this.ownerRef);
    this.event(`session-owned ${sessionId}`);
  }

  /** Persist a path divergence (RU-14 #1) so a later resume drops the abandoned
   * generation's records for this path instead of replaying pre-edit values. */
  private markDiverged(path: string, seq: number, kind: CallFamily): void {
    if (this.divergedPaths.has(path)) return;
    this.divergedPaths.add(path);
    // 8th verify: the marker names what this generation's timeline already
    // holds on the path — every seq it judged before this one, per family,
    // and the branches it opened. A reload keeps exactly that and drops the
    // rest, so it reproduces the view this generation ran on. (Log positions
    // could not tell: a moved call, a recovery's re-intent or a late result
    // put records of either timeline on either side of any cut.)
    const keep: Partial<Record<CallFamily, number>> = Object.fromEntries(this.genJudged.get(path) ?? []);
    keep[kind] = seq;
    const branches = [...(this.genOpened.get(path) ?? [])];
    this.dropPendingHolders((p, s) =>
      p === path
        ? s >= (keep.session ?? 0)
        : p.startsWith(`${path}.`) && !branches.some((b) => p === b || p.startsWith(`${b}.`)),
    );
    this.appendRecord({ type: 'path-diverged', path, kind, seq, keep, branches });
  }

  private async handlePrompt(path: string, seq: number, ref: number, text: string): Promise<string> {
    // The text crosses from the isolate untyped: a non-string (a number, an
    // object, a missing argument) is the defined error BEFORE any record is
    // consulted — like session({ id }) — never a value the engine, the
    // checkpoint or the trace snapshot has to make sense of.
    if (typeof text !== 'string') {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        `prompt(text) expects a string — got ${text === undefined ? 'nothing' : typeof text}`,
      );
    }
    const key = `${path}:${seq}`;
    const refEntry = this.requireRef(ref);
    // 3rd-pass #12: the TARGET session is call content too — an edit that
    // moves the same text to another handle must not replay (or recover
    // into) the old session's turn. 4th-pass #8: compared STRICTLY — a handle
    // whose session is not materialized (null) does not match a record made
    // on a real session; it is a different target, not a wildcard.
    const refSid = this.requireRef(ref).sessionId;
    const refHandle = `${this.requireRef(ref).path}#${this.requireRef(ref).seq}`;
    const gen = this.generation;

    const judged = this.judgeCall('prompt', path, seq, text, { sessionId: refSid, handle: refHandle });
    // A released handle is dead — noisy failure instead of silent pollution
    // (contract lock-policy exception ③; "유저가 해제한 세션"). 6th-pass #1:
    // dead FROM the release on — a call recorded before a user release
    // replays its recorded outcome, or the replay would turn what the script
    // already got into a failure and lock the instance in an error loop.
    // A recorded FAILURE replays as recorded whatever its position (verify
    // L4) — on a released handle it already was the release's outcome.
    const settledBeforeRelease =
      judged.verdict === 'fail' ||
      (judged.verdict === 'ok' && refEntry.releasedAt !== undefined && judged.entry.ord < refEntry.releasedAt);
    // A turn DELIVERED before the release (11th pass): its answer may be in
    // the transcript — harvesting reads without driving the session, so it
    // is judged first; only a turn that did not complete dies with the handle.
    const pendingBeforeRelease =
      judged.verdict === 'pending' && refEntry.releasedAt !== undefined && judged.entry.ord < refEntry.releasedAt;
    if (refEntry.released && !settledBeforeRelease && !pendingBeforeRelease) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.SESSION_RELEASED,
        'the session behind this handle was released — the handle is dead',
      );
    }
    if (judged.verdict === 'ok') {
      // Per-path prefix cache: the recorded response replays, no engine call.
      const response = judged.entry.result?.value as string;
      this.recordOutcome(key, text, 'cache');
      this.event(`cache-hit ${key} prompt=${text}`);
      this.trace?.call({ path, seq, prompt: text, status: 'completed', outcome: 'cache', response });
      return response;
    }
    if (judged.verdict === 'fail') {
      this.trace?.call({ path, seq, prompt: text, status: 'failed', outcome: 'cache', errorCode: judged.entry.failure?.code });
      this.throwRecordedFailure('prompt', path, seq, judged.entry);
    }
    // An unsettled attempt → recovery ladder (transcript is the source of
    // truth). An intent that never reached a session (deferred handle, died
    // before acceptance) has nothing to judge — it simply runs fresh.
    const unfinished =
      judged.verdict === 'pending' && judged.entry.attempt?.kind === 'prompt' && judged.entry.attempt.sessionId
        ? {
            ...judged.entry.attempt,
            sessionId: judged.entry.attempt.sessionId,
            // Story 59.1: a message reached the conversation after this
            // attempt began (interjected-step / answer-invalidated).
            interjectedByRecord:
              judged.entry.interjectedOrd !== undefined && judged.entry.ord < judged.entry.interjectedOrd,
          }
        : undefined;
    if (unfinished) {
      // Recovery drives the session (judge, then resend/continue/harvest):
      // the handle holds its lock first (8th verify — a replayed handle may
      // be lock-less). A conflict here says nothing about the recorded turn
      // (it WAS sent — it may have completed): the instance stops instead of
      // recording a failure for it, and the next resume judges again.
      try {
        await this.ensureLock(refEntry, gen);
      } catch (err) {
        const defined = toScriptRunnerError(err);
        if (defined.code === SCRIPT_RUNNER_ERRORS.SESSION_OWNED && gen === this.generation) {
          this.enterErrorPause(`${defined.code}: ${defined.message} — the pending prompt ${key} is judged on the next resume`);
        }
        throw defined;
      }
      // Engine-support guard before judging (Story 52.5, AC5): a session no
      // judge of this runner can honestly read (an unsupported provider —
      // codex routes to its own rollout judge since 55.3) fails here with
      // the defined error.
      await this.assertSupportedProvider(unfinished.sessionId, 'recovery judgment');
      // RU-14.1 v2 #1: the transcript's own count at send time when the
      // engine gave one — this runner's completions miss the person's
      // same-text turns and the turns of an abandoned timeline.
      const occurrence =
        unfinished.priorOccurrences !== undefined
          ? unfinished.priorOccurrences + 1
          : this.countCompletedOccurrences(unfinished.sessionId, text) + 1;
      let judgment: RecoveryJudgment;
      try {
        judgment = await this.engine.judge({
          sessionId: unfinished.sessionId,
          prompt: text,
          occurrence,
          promptUuid: unfinished.promptUuid,
          uuidAuthoritative: unfinished.uuidPlanted,
          // The user's session now (11th verify): the judge must not wait for
          // it to fall quiet — only harvest what is there, or give up.
          ...(refEntry.released ? { sessionReleased: true } : {}),
          // Story 55.3: routes the product judge (codex → rollout judge).
          ...(refEntry.engine !== undefined ? { engine: refEntry.engine } : {}),
          ...(unfinished.turnId !== undefined ? { turnId: unfinished.turnId } : {}),
          // RU-14.3 v2 #3: a fork's first turn plants no uuid — its judgment
          // must tell the origin's copied turns from its own.
          ...(refEntry.fork !== undefined && !unfinished.uuidPlanted
            ? { forkOriginSessionId: refEntry.fork.originSessionId }
            : {}),
        });
      } catch (err) {
        if (refEntry.released) {
          // The session is the user's: a judgment that cannot complete there
          // is the release's outcome for this handle, delivered to the script
          // — never an error-pause loop behind the user's own activity.
          throw new ScriptRunnerError(
            SCRIPT_RUNNER_ERRORS.SESSION_RELEASED,
            'the session behind this handle was released before this turn could be judged — the handle is dead',
          );
        }
        // Judgment-impossible (Story 52.5, AC6): a judge failure is NO
        // evidence — folding it into ① would be guessed progress. It rejects
        // as a defined error (an already-defined code, e.g. the judge's own
        // JUDGMENT_INDETERMINATE, passes through); uncaught, the instance
        // lands in error-pause with the reason — the ⓐ-2 default.
        const defined = toScriptRunnerError(err, SCRIPT_RUNNER_ERRORS.JUDGMENT_INDETERMINATE);
        this.event(`recovery-judgment-indeterminate ${key} ${defined.message}`);
        if (defined.code === SCRIPT_RUNNER_ERRORS.SESSION_STILL_ACTIVE && gen === this.generation) {
          // Transient and host-side: the instance stops (resume judges again
          // later); the script never sees it, so nothing freezes into a
          // replayed failure (7th-pass verification L1).
          this.enterErrorPause(`${defined.code}: ${defined.message}`);
        }
        throw defined;
      }
      // 4th-pass #7: the judgment may outlive its container generation (pause
      // while judging, then an edited resume). Acting on it would re-drive or
      // record a call the new generation no longer makes — it re-issues its
      // own. (executeFresh would adopt the NEW generation at entry.)
      this.assertGeneration(gen, 'recovery judgment');
      this.event(
        `recovery-judged ${key} ${judgment.verdict} evidence=${JSON.stringify(judgment.evidence)}`,
      );
      // Story 59.1 (AC8/AC9): a message reached this call's conversation while
      // it was in progress — recorded (the attempt judged began before the
      // record), or found in the transcript after the judged anchor. Its
      // answer may mix that message in: never delivered, the call asks again.
      const interjectedByRecord = unfinished.interjectedByRecord;
      const interjected = interjectedByRecord || judgment.evidence.interjectedAfter === true;
      if (refEntry.released && judgment.verdict !== 'completed') {
        // Delivered before the release but not answered: the handle is dead
        // and the session is the user's — no resend, no continue (11th pass).
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.SESSION_RELEASED,
          'the session behind this handle was released before this turn completed — the handle is dead',
        );
      }
      if (refEntry.released && (interjectedByRecord || judgment.evidence.interjectedInTurn === true)) {
        // The answer may carry a message that reached the turn, and the
        // session is the user's now — no requery there (AC10). Messages only
        // after the turn ended leave the answer whole: harvested below.
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.SESSION_RELEASED,
          'the session behind this handle was released and a message reached this turn — its answer is not the instruction\'s alone; the handle is dead',
        );
      }
      if (judgment.verdict === 'completed' && (refEntry.released || !interjected)) {
        // ③ harvest from the transcript — no engine call.
        const record: CheckpointRecord = {
          type: 'completed',
          path,
          seq,
          sessionId: unfinished.sessionId,
          prompt: text,
          response: judgment.response,
          promptUuid: unfinished.promptUuid,
        };
        this.appendRecord(record);
        this.indexRecord(record);
        this.recordOutcome(key, text, 'recovered-harvest');
        this.trace?.call({
          path,
          seq,
          prompt: text,
          status: 'completed',
          outcome: 'recovered-harvest',
          response: judgment.response,
        });
        this.afterCompletion(key, text);
        return judgment.response;
      }
      // RU-14 #10: a deferred (new-session) FIRST turn that was accepted but
      // crashed before the SDK flushed the transcript leaves an unfinished
      // 'sent' record pointing at a session id whose transcript never
      // materialized. Judged not-delivered (transcript absent), the old code
      // resent as a RESUME of that id — resuming a non-existent session fails
      // every time, error-pausing forever. When the transcript is provably
      // absent AND nothing ever completed on that session, resend as a FRESH
      // new session so a real one is created. (A loaded/continued session has
      // a transcript, so this never fires for it.)
      // 6th-pass #8: only a handle the script CREATED may be re-created — a
      // loaded (id/name) handle names a specific session; swapping it for a
      // new one would silently change the target and rewrite the acquisition.
      // 14th-pass #1: judged through the ONE creation-family read point —
      // comparing `=== 'create'` here missed 55.3's `create:codex`, so a
      // codex first-turn crash resent as a resume of a never-materialized
      // thread and error-paused on every resume.
      // Story 61.12: a fork the first prompt made (it carries its origin) is
      // made again the same way — from the same origin and point, the
      // acceptance re-recording the id (a fork request is no creation).
      const handleCreated =
        isCreationRequest(this.callEntry('session', refEntry.path, refEntry.seq)?.request) ||
        refEntry.fork !== undefined;
      if (
        handleCreated &&
        judgment.verdict === 'not-delivered' &&
        judgment.evidence.transcriptFound === false &&
        !this.hasAnyCompletedOn(unfinished.sessionId)
      ) {
        this.event(`recovery-fresh-restart ${key}`);
        // The handle lets go of the id that never became a session: nothing
        // will drive it again, and the re-creation takes its own lock at
        // acceptance. Left held, it stayed on the instance as an empty
        // conversation until the script ended (incident 2026-10-09).
        this.releaseHandleLock(refEntry);
        this.requireRef(ref).sessionId = null;
        return this.executeFresh(path, seq, ref, text, {
          mode: 'normal',
          outcome: 'recovered-resend',
        });
      }
      // ① resend original prompt / ② continue the same session. A ② attempt
      // whose nudge never landed (4th-pass #9) leaves the ORIGINAL turn
      // interrupted — continue again; resending the original would redo
      // half-done work from scratch. An interjected ② or ③ asks again in the
      // same session — the requery quotes the instruction and takes the
      // later messages in (Story 59.1); an interjected ① never reached the
      // engine, so the original goes as it is (SM Decision 3).
      const requery = interjected && judgment.verdict !== 'not-delivered';
      const mode = judgment.verdict === 'interrupted' || unfinished.continuation || requery ? 'continue' : 'normal';
      if (requery) this.event(`recovery-requery ${key}`);
      return this.executeFresh(path, seq, ref, text, {
        sessionId: unfinished.sessionId,
        mode,
        // ISSUE-161: someone talked in the session after the interrupted turn
        // — "continue my previous instruction" would mean THEIR message.
        ...(mode === 'continue' && (judgment.evidence.followedByOtherPrompt || interjected) ? { quoteOriginal: true } : {}),
        // RU-14.1 v2 #1: a ② continuation is judged on the ORIGINAL turn —
        // it keeps that turn's count (the original is in the transcript now).
        ...(mode === 'continue' && unfinished.priorOccurrences !== undefined
          ? { priorOccurrences: unfinished.priorOccurrences }
          : {}),
        outcome: mode === 'continue' ? 'recovered-continue' : 'recovered-resend',
      });
    }

    // 3) Fresh execution.
    return this.executeFresh(path, seq, ref, text, { mode: 'normal', outcome: 'fresh' });
  }

  private countCompletedOccurrences(sessionId: string, prompt: string): number {
    return this.entriesOf('prompt').filter(
      (e) => e.result !== undefined && e.sessionId === sessionId && e.request === prompt,
    ).length;
  }

  /** Any completed record on this session across all paths (RU-14 #10 guard). */
  private hasAnyCompletedOn(sessionId: string): boolean {
    return this.entriesOf('prompt').some((e) => e.result !== undefined && e.sessionId === sessionId);
  }

  private async executeFresh(
    path: string,
    seq: number,
    ref: number,
    text: string,
    opts: {
      sessionId?: string;
      mode: 'normal' | 'continue';
      quoteOriginal?: boolean;
      /** A ② continuation's carried count (RU-14.1 v2 #1). */
      priorOccurrences?: number;
      outcome: 'fresh' | 'recovered-resend' | 'recovered-continue';
    },
  ): Promise<string> {
    const key = `${path}:${seq}`;
    const refEntry = this.requireRef(ref);
    // A real turn drives the session: the handle must hold its lock (7th pass).
    await this.ensureLock(refEntry, this.generation);
    let sessionId = opts.sessionId ?? refEntry.sessionId;
    const promptUuid = randomUUID();

    // One concurrent writer per session (contract ② — Story 52.2): a second
    // prompt() overlapping an in-flight one on the same session is rejected
    // BEFORE any record is written; sequential reuse claims freely.
    // RU-14 #13: a DEFERRED session has no id yet, so two parallel prompts on
    // the same handle both saw a null key and skipped the guard, materializing
    // TWO sessions. Key the guard on the session HANDLE (ref) until the id is
    // known — one handle drives one turn at a time regardless of materialization.
    // 2nd-pass #7: the HANDLE key is held for the whole call and the session
    // key joins it once known (at entry or at acceptance) — keying on the
    // session id alone let a second prompt on the same handle slip past the
    // guard the moment the first one's session materialized.
    const gen = this.generation;
    const claimed: string[] = [];
    const releaseClaims = () => {
      for (const k of claimed) this.writersInFlight.delete(k);
      claimed.length = 0;
    };
    // 3rd-pass #5: keys are generation-scoped — a previous generation's slot
    // waiter still holds its keys until it wakes and bails, and must neither
    // block the new generation's identical call nor, on waking, delete the
    // new generation's claims.
    const entryKeys = [`${gen}|ref:${ref}`, ...(sessionId ? [`${gen}|${sessionId}`] : [])];
    if (entryKeys.some((k) => this.writersInFlight.has(k))) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.CONCURRENT_WRITER,
        `${sessionId ? `session ${sessionId}` : `session handle #${ref}`} already has a prompt in flight — one concurrent writer per session`,
      );
    }
    for (const k of entryKeys) {
      this.writersInFlight.add(k);
      claimed.push(k);
    }

    let priorOccurrences = opts.priorOccurrences;
    try {
      const giveUp = () =>
        gen !== this.generation || this.lifecycle !== 'running' || this.pauseRequested || refEntry.released;
      // 2026-10-11: a volume the run writes to below the critical disk-space
      // threshold holds the turn — on a full disk the engine silently drops
      // lines of the conversation record (incident 2026-10-10). Before the
      // session wait, so the session wait stays the last gate before the slot.
      if (this.engine.waitForDiskSpace) {
        const token = Symbol(key);
        try {
          await this.engine.waitForDiskSpace(giveUp, (volumes) => this.noteDiskWait(token, volumes));
        } finally {
          this.noteDiskWait(token, []);
        }
      }
      // ISSUE-161: a known session waits until it is free for the runner (a
      // user turn on it ends, a queued one goes first) BEFORE the global slot
      // — a slot held through someone else's turn starves every instance.
      // A pause, a new generation or a release ends the wait; the stale check
      // below then bails exactly as it does for a slot waiter.
      if (sessionId && this.engine.waitForSessionTurn) {
        await this.engine.waitForSessionTurn(sessionId, giveUp);
      } else if (!sessionId && refEntry.fork && this.engine.waitForSessionTurn) {
        // Story 61.12: a deferred fork copies its origin with this turn — the
        // origin must not be mid-turn then (the screen locks its fork button
        // while a reply runs). Its handle may have been handed back since the
        // fork opened, so the origin lock no longer guarantees that.
        await this.engine.waitForSessionTurn(refEntry.fork.originSessionId, giveUp);
      }
      // RU-14.1 v2 #1: the same-text turns the session already holds — read
      // once it is free for this turn, before anything is recorded. A
      // recovery judging this attempt by text then knows which occurrence
      // is its own; this runner's completions alone miss the person's turns
      // and an abandoned timeline's.
      if (opts.mode === 'normal' && sessionId && this.engine.promptOccurrences) {
        priorOccurrences = await this.engine.promptOccurrences({
          sessionId,
          prompt: text,
          ...(refEntry.engine !== undefined ? { engine: refEntry.engine } : {}),
        });
      }
      // RU-14.1 v2 #7: the wait ends with this container (killContainer).
      // v2 #13: a prompt that actually lines up (every slot held) is told to
      // the views until it gets its slot or leaves the line.
      const slotWait = new AbortController();
      this.slotWaits.add(slotWait);
      try {
        await this.slots.acquire(slotWait.signal, () => {
          this.queuedSlotWaits.add(slotWait);
          this.noteSlotWait();
        });
      } finally {
        this.slotWaits.delete(slotWait);
        if (this.queuedSlotWaits.delete(slotWait)) this.noteSlotWait();
      }
    } catch (err) {
      releaseClaims();
      throw err;
    }
    // RU-14 #3 + 2nd-pass #4/#8: a turn that queued on the slot may wake up
    // after the instance stopped, after a pause→resume replaced its container
    // generation (the new generation re-issues its own call), or after the
    // script released this handle. Firing in any of those states would drive
    // an engine turn nobody wants. Re-check before spending the slot.
    const stale =
      gen !== this.generation
        ? 'from an earlier container generation'
        : this.lifecycle !== 'running' || this.pauseRequested
          ? `in state ${this.lifecycle}${this.pauseRequested ? ' (pause requested)' : ''}`
          : null;
    if (stale || refEntry.released) {
      releaseClaims();
      this.slots.release();
      if (refEntry.released && !stale) {
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.SESSION_RELEASED,
          'the session behind this handle was released while the prompt waited for a turn slot',
        );
      }
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        `prompt() woke from the slot queue ${stale} — not firing`,
      );
    }
    this.inFlightTurns++;
    if (this.inFlightTurns > this.maxConcurrentTurns) this.maxConcurrentTurns = this.inFlightTurns;
    try {
      // Total-call budget (Story 52.4, AC5): checked right before the intent
      // append, in the same synchronous block — a call that passes here IS
      // counted (indexRecord increments on the intent), so parallel branches
      // cannot slip past the cap between check and count. Only real send
      // attempts get this far: cache replays and harvests returned earlier.
      if (this.engineSendsUsed >= this.totalCallBudget || this.poolExhausted()) {
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.TOTAL_CALL_BUDGET_EXCEEDED,
          `total-call budget exhausted (${this.budgetText()} engine sends) — every further prompt() rejects`,
        );
      }
      // 3-state persistence: intent on disk BEFORE the send — the recovery premise.
      const intent: CheckpointRecord = {
        type: 'intent',
        path,
        seq,
        sessionId,
        prompt: text,
        promptUuid,
        // 4th-pass #9: a ② continue attempt stays a continuation if it dies
        // too — its nudge missing from the transcript does not make the
        // ORIGINAL turn undelivered.
        ...(opts.mode === 'continue' ? { continuation: true } : {}),
        handle: `${refEntry.path}#${refEntry.seq}`,
        ...(priorOccurrences !== undefined ? { priorOccurrences } : {}),
      };
      this.appendRecord(intent);
      this.indexRecord(intent);
      this.budgetPool.used++;
      this.event(`intent ${key}`);

      const turnPromise = this.runEngineTurn({
        sessionId,
        prompt: text,
        promptUuid,
        mode: opts.mode,
        ...(opts.quoteOriginal ? { quoteOriginal: true } : {}),
        key,
        path,
        seq,
        handle: refEntry,
        onAccepted: async (sid) => {
          if (gen !== this.generation || this.lifecycle !== 'running') {
            // 4th-pass #14 (second line of defense; runEngineTurn drops
            // callbacks of settled attempts): never record into another
            // generation's indexes.
            this.event(`late-acceptance-ignored ${key}`);
            return;
          }
          if (refEntry.released) {
            // Released before its session even materialized (7th verify):
            // the handle holds nothing and must not start holding now — the
            // turn is cut, as a release cuts a materialized handle's turn.
            throw new ScriptRunnerError(
              SCRIPT_RUNNER_ERRORS.SESSION_RELEASED,
              'the session behind this handle was released before its first turn was accepted — the turn was stopped',
            );
          }
          const sidKey = `${gen}|${sid}`;
          if (!this.writersInFlight.has(sidKey)) {
            this.writersInFlight.add(sidKey);
            claimed.push(sidKey);
          }
          if (!sessionId) {
            // Deferred (SDK) session materialized — record the external state
            // at its settlement point and take ownership.
            sessionId = sid;
            refEntry.sessionId = sid;
            // Story 61.12: a deferred fork records ITS acquisition request
            // (fork point and mode included) and its origin — a creation's
            // request here would make the replay read the call as edited.
            const fork = refEntry.fork;
            const created: CheckpointRecord = {
              type: 'session-created',
              path: refEntry.path,
              seq: refEntry.seq,
              sessionId: sid,
              // Story 55.3: a deferred engine-specified creation keeps its
              // recorded choice at materialization (acquisition-time fixing).
              // 2026-10: the mode component too — the record must equal the
              // acquisition's request key or the replay match would diverge.
              request: fork
                ? fork.request
                : withModeSuffix(
                    refEntry.engine === 'codex' ? 'create:codex' : 'create',
                    refEntry.permissionMode,
                  ),
              ...(fork ? { parentSessionId: fork.originSessionId } : {}),
              materialized: true,
            };
            this.appendRecord(created);
            this.indexRecord(created);
            this.own(sid, gen);
            if (fork) this.event(`session-forked ${refEntry.path}#${refEntry.seq} ${sid} from=${fork.originSessionId}`);
            this.trace?.session({
              path: refEntry.path,
              seq: refEntry.seq,
              action: fork ? 'forked' : 'created',
              sessionId: sid,
              ...(fork ? { parentSessionId: fork.originSessionId } : {}),
            });
          }
          const sent: CheckpointRecord = { type: 'sent', path, seq, sessionId: sid, promptUuid };
          this.appendRecord(sent);
          this.indexRecord(sent);
          this.event(`sent ${key}`);
        },
        // ISSUE-161: the turn id rides a second 'sent' record — recovery then
        // judges this turn by id, not by its text's occurrence.
        onTurnStarted: (sid, turnId) => {
          if (gen !== this.generation || this.lifecycle !== 'running') return;
          const started: CheckpointRecord = { type: 'sent', path, seq, sessionId: sid, promptUuid, turnId };
          this.appendRecord(started);
          this.indexRecord(started);
        },
      });
      // Runner-fired turns register in the shared ledger's per-session
      // in-flight view (Task 4.3 — what the unowned-load path drains).
      if (sessionId) this.ledger.noteTurn(sessionId, turnPromise);
      const result = await turnPromise;
      // RU-14 10th pass (the onAccepted guard's mirror): a completion
      // arriving after this container's generation ended must not be indexed
      // into the NEW generation — recorded at the same key as an edited
      // call, its old response could replay for the new text.
      if (gen !== this.generation) {
        this.event(`late-completion-ignored ${key}`);
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.INVALID_STATE,
          `turn ${key} outlived its container generation — its result is not recorded`,
        );
      }

      const completed: CheckpointRecord = {
        type: 'completed',
        path,
        seq,
        sessionId: result.sessionId,
        prompt: text,
        response: result.response,
        promptUuid,
      };
      this.appendRecord(completed);
      this.indexRecord(completed);
      this.recordOutcome(key, text, opts.outcome);
      this.trace?.call({
        path,
        seq,
        prompt: text,
        status: 'completed',
        outcome: opts.outcome,
        response: result.response,
      });
      this.afterCompletion(key, text);
      return result.response;
    } catch (err) {
      // Delivered failures are recorded where every call family's are — at
      // the op boundary (5th-pass #3).
      throw toScriptRunnerError(err);
    } finally {
      releaseClaims();
      this.inFlightTurns--;
      this.slots.release();
      this.maybeFinishPause();
    }
  }

  private poolExhausted(): boolean {
    return this.budgetPool.used >= this.budgetPool.total;
  }

  private budgetText(): string {
    return `tree ${this.budgetPool.used}/${this.budgetPool.total}`;
  }

  /** A path-keyed script message arrived: failures delivered earlier on this
   * path were survived — the script caught them (RU-14 2nd-pass #2). Failures
   * inside a parallel branch that already SETTLED under this path were
   * survived too (6th-pass #3): a fulfilled branch caught them itself, and a
   * rejected one handed them to this path's aggregate, which this path —
   * progressing — caught. */
  private noteProgress(path: string): void {
    // Only UNPROGRESSED failures are visited (8th pass): a catch-and-retry
    // loop progresses its path on every attempt, so the set stays small.
    const own = this.unprogressed.get(path);
    if (own) {
      for (const f of own) f.progressed = true;
      this.unprogressed.delete(path);
    }
    for (const b of this.settledBranches) {
      if (b.slice(0, b.lastIndexOf('.p')) !== path) continue;
      for (const [p, set] of [...this.unprogressed]) {
        if (p !== b && !p.startsWith(`${b}.`)) continue;
        for (const f of set) f.progressed = true;
        this.unprogressed.delete(p);
      }
      this.settledBranches.delete(b);
    }
  }

  /** Track a delivered failure (retraction evidence). */
  private noteFailure(entry: GenFailure): void {
    this.genFailures.set(`${entry.op}|${entry.path}|${entry.seq}`, entry);
    let set = this.unprogressed.get(entry.path);
    if (!set) {
      set = new Set();
      this.unprogressed.set(entry.path, set);
    }
    set.add(entry);
  }

  /** A parallel() call settled (6th-pass #3): each fulfilled branch caught
   * every failure delivered inside it. */
  private noteBranchesSettled(path: string, index: number, fulfilled: number[], count: number): void {
    const ok = new Set(fulfilled);
    const prefix = `${path}.p${index}b`;
    for (const [p, set] of [...this.unprogressed]) {
      if (!p.startsWith(prefix)) continue;
      const i = Number.parseInt(p.slice(prefix.length), 10);
      if (!Number.isInteger(i) || i < 0 || i >= count) continue;
      if (ok.has(i)) {
        for (const f of set) f.progressed = true;
        this.unprogressed.delete(p);
      } else {
        // Only a REJECTED branch that actually holds a delivered failure is
        // remembered (bounded by the failures, not by the branch count).
        this.settledBranches.add(`${prefix}${i}`);
      }
    }
  }

  /**
   * The script ended on an UNCAUGHT error (RU-14 2nd-pass #2). A failure
   * delivered this generation whose path never progressed afterwards was not
   * caught — it (or an aggregate/wrapper of it) is what escaped. Withdraw its
   * record so resume retries the call through the recovery ladder (contract:
   * error-pause → resume → retry) instead of replaying the failure forever.
   * Path progress — not "any next message" — is the evidence: a log line
   * before a re-throw, or a sibling branch's activity, proves nothing about
   * THIS call being caught.
   */
  private retractUncaughtFailures(escaped?: Set<number>): void {
    // 3rd-pass #3: when the escaping error NAMES its ops (the rejection
    // itself, a cause chain, a parallel aggregate), retract exactly those —
    // a failure caught earlier (even with no path progress since) stays. Only
    // an error carrying no op evidence (a wrapper without `cause`, a crash,
    // a budget kill) falls back to path progress.
    const byOp = escaped !== undefined && escaped.size > 0;
    for (const f of this.genFailures.values()) {
      if (!this.callEntry(f.op, f.path, f.seq)?.failure) continue;
      const uncaught = byOp ? f.opId !== undefined && escaped.has(f.opId) : !f.progressed;
      if (!uncaught) continue;
      const record: CheckpointRecord = {
        type: 'call-failed-retracted',
        path: f.path,
        seq: f.seq,
        ...(f.op !== 'prompt' ? { op: f.op } : {}),
      };
      this.appendRecord(record);
      this.indexRecord(record);
      this.event(`call-failed-retracted ${f.op} ${f.path}:${f.seq}`);
    }
    this.genFailures.clear();
    this.unprogressed.clear();
  }

  /**
   * One engine turn under the AC5 policy. The host NEVER cuts a running turn
   * on time (owner decision 2026-10-01 — the former 30-min abort is retired):
   * a turn running past `turnWarningMs` only raises a hang-risk warning
   * (diagnostics event + server log) and keeps waiting; stopping a truly
   * wedged turn is the human's call (abort / pause). At most `maxResends`
   * automatic resends — ONLY when the engine itself failed BEFORE acceptance
   * ('sent' never fired), i.e. non-delivery is a fact. The promptUuid is
   * reused across the resend: the failed attempt provably left no engine-side
   * record to collide with.
   */
  private async runEngineTurn(args: {
    sessionId: string | null;
    prompt: string;
    promptUuid: string;
    mode: 'normal' | 'continue';
    quoteOriginal?: boolean;
    key: string;
    path: string;
    seq: number;
    handle?: SessionHandle;
    onAccepted: (sessionId: string) => Promise<void>;
    onTurnStarted: (sessionId: string, turnId: string) => void;
  }): Promise<EngineTurnResult> {
    let resendsLeft = this.maxResends;
    for (;;) {
      const attemptAbort = new AbortController();
      // RU-14 #2: track this attempt so abort()/error-pause can cut it — and
      // (5th-pass #12) with its session, so a release can cut the one on it.
      const tracked = { sessionId: args.sessionId, handle: args.handle };
      this.inFlightAborts.set(attemptAbort, tracked);
      let accepted = false;
      let attemptSettled = false;
      let timer: NodeJS.Timeout | undefined;
      // Approval requests this attempt has parked on a human response
      // (2026-10 unattended-mode change): registered with the ownership
      // hooks so contract ③'s approval-response exception admits exactly
      // their answers, and the hang-warning clock stops while any is open
      // ("respond when you can" is by-design indefinite — the Story 35.1
      // inactivity-timer rule, applied to the host's own clock).
      const parkedApprovals = new Map<string, string>(); // requestId → sessionId
      const fireHangWarning = () => {
        timer = undefined;
        const text =
          `engine-turn-hang-risk ${args.key}: still running after ${this.turnWarningMs}ms — ` +
          'the host never cuts a turn on time; abort/pause the instance if it is wedged';
        this.event(text);
        log.warn(`[${this.store.instanceId}] ${text}`);
      };
      const armTimer = () => {
        timer = setTimeout(fireHangWarning, this.turnWarningMs);
        timer.unref?.();
      };
      try {
        const sendPromise = this.engine.send({
          sessionId: args.sessionId,
          prompt: args.prompt,
          promptUuid: args.promptUuid,
          mode: args.mode,
          ...(args.quoteOriginal ? { quoteOriginal: true } : {}),
          // Story 55.3: the handle's acquisition-fixed engine axis rides every
          // send — absent = the Claude path (mock/product unchanged).
          ...(args.handle?.engine !== undefined ? { engine: args.handle.engine } : {}),
          // Story 61.12: a deferred fork's first send makes the fork.
          ...(args.sessionId === null && args.handle?.fork
            ? {
                fork: {
                  originSessionId: args.handle.fork.originSessionId,
                  ...(args.handle.fork.atMessageUuid !== undefined
                    ? { atMessageUuid: args.handle.fork.atMessageUuid }
                    : {}),
                },
              }
            : {}),
          // 2026-10: the handle's acquisition-fixed permission mode (absent =
          // the adapter resolves the project's effective mode per turn) and
          // the instance ceiling (the 40.2 valve on the DEFAULT resolution).
          ...(args.handle?.permissionMode !== undefined
            ? { permissionMode: args.handle.permissionMode }
            : {}),
          ...(this.permissionModeCeiling !== undefined
            ? { permissionModeCeiling: this.permissionModeCeiling }
            : {}),
          // Story 58.2: rides next to the ceiling on every send.
          ...(this.unattended === true ? { unattended: true } : {}),
          ...(this.runLevel !== undefined ? { runLevel: this.runLevel } : {}),
          abortSignal: attemptAbort.signal,
          onApprovalRequest: (sid, requestId) => {
            if (attemptSettled || attemptAbort.signal.aborted) return;
            parkedApprovals.set(requestId, sid);
            this.registerPendingRequest(sid, requestId);
            // Stop the clock: waiting on a human is not engine time.
            if (timer) {
              clearTimeout(timer);
              timer = undefined;
            }
          },
          onApprovalSettled: (sid, requestId) => {
            if (!parkedApprovals.delete(requestId)) return;
            this.clearPendingRequest(sid, requestId);
            // Re-arm only when NOTHING is parked any more — a full fresh
            // warning window per resumed stretch of engine work.
            if (parkedApprovals.size === 0 && !attemptSettled && timer === undefined) {
              armTimer();
            }
          },
          onAccepted: async (sid) => {
            // 4th-pass #14: an acceptance arriving after this attempt settled
            // (host-aborted / already failed) belongs to nobody —
            // the call's outcome is decided; recording it now could land in a
            // later generation's indexes.
            if (attemptSettled || attemptAbort.signal.aborted) {
              this.event(`late-acceptance-ignored ${args.key}`);
              return;
            }
            accepted = true;
            tracked.sessionId = sid;
            await args.onAccepted(sid);
          },
          onTurnStarted: (sid, turnId) => {
            // Only the live, accepted attempt records (the onAccepted rule).
            if (!accepted || attemptSettled || attemptAbort.signal.aborted) return;
            args.onTurnStarted(sid, turnId);
          },
        });
        if (parkedApprovals.size === 0) armTimer();
        return await sendPromise;
      } catch (err) {
        const reason: unknown = attemptAbort.signal.reason;
        const defined =
          reason instanceof ScriptRunnerError
            ? reason // a deliberate cut with its own defined cause (release)
            : toScriptRunnerError(err);
        // RU-14 2nd-pass #3: an attempt the HOST aborted (abort/error-pause
        // cutting in-flight turns) is not an engine-reported pre-acceptance
        // failure — resending it would start a fresh turn on a stopped instance
        // with a controller nobody can abort any more.
        const hostAborted = attemptAbort.signal.aborted;
        // 14th-pass #2 (+ verify): delivery-unknown (a codex spawn whose
        // thread id never surfaced — the detached turn may be LIVE) is
        // neither a pre-acceptance failure (resend forbidden: the prompt
        // could run twice) nor a script-deliverable outcome (recording it
        // would freeze a possibly-successful turn as a failure). Stop
        // loudly instead: error-pause kills the container, the op boundary
        // drops the delivery, and the intent stays pending WITHOUT a
        // session id — so a resume re-runs it fresh (nothing to judge).
        // The resend is thereby gated on the human's explicit resume; the
        // adapter's message spells that out.
        if (
          defined.code === SCRIPT_RUNNER_ERRORS.ENGINE_DELIVERY_UNKNOWN &&
          !hostAborted &&
          this.lifecycle === 'running' &&
          !this.pauseRequested
        ) {
          this.enterErrorPause(`${defined.code}: ${defined.message}`);
        }
        // RU-02 v2 verify12 신규-B: the server's shutdown closed the engine mid-turn. The
        // process is exiting — the run stops exactly as the restart's restore would leave
        // it (the same reason, no error notice), and like delivery-unknown the call is
        // neither delivered nor recorded: it stays pending with its session, and the
        // resume judges the turn from the transcript. Under a pending pause the pause
        // lands instead (the call is withheld the same way).
        if (
          defined.code === SCRIPT_RUNNER_ERRORS.SERVER_CLOSING &&
          !hostAborted &&
          this.lifecycle === 'running' &&
          !this.pauseRequested
        ) {
          this.enterErrorPause(PROCESS_EXIT_REASON);
        }
        const retriable =
          !accepted &&
          !hostAborted &&
          this.lifecycle === 'running' &&
          // 11th pass: under a pending pause no NEW turn starts (5th verify
          // #1) — the pause lands, and the resume's recovery resends.
          !this.pauseRequested &&
          defined.code === SCRIPT_RUNNER_ERRORS.ENGINE_ERROR &&
          resendsLeft > 0;
        if (retriable) {
          resendsLeft--;
          this.event(`auto-resend ${args.key} (${defined.message})`);
          this.trace?.callResend({ path: args.path, seq: args.seq });
          continue;
        }
        throw defined;
      } finally {
        attemptSettled = true;
        if (timer) clearTimeout(timer);
        // Belt-and-braces (2026-10): if a parked approval never reported its
        // settlement (the stream was torn down around the wait), the ledger
        // wait state must not outlive the attempt — later responses would
        // pass the gate for a request nothing consumes.
        for (const [requestId, sid] of parkedApprovals) {
          this.clearPendingRequest(sid, requestId);
        }
        parkedApprovals.clear();
        this.inFlightAborts.delete(attemptAbort);
      }
    }
  }

  private recordOutcome(key: string, prompt: string, outcome: CallOutcomeRecord['outcome']): void {
    if (this.callOutcomes.length >= DIAGNOSTIC_LOG_CAP) this.callOutcomes.splice(0, DIAGNOSTIC_LOG_CAP / 2);
    this.callOutcomes.push({ key, prompt, outcome });
  }

  private afterCompletion(key: string, text: string): void {
    this.completedCallCount++;
    this.event(`completed ${key} prompt=${text}`);
    if (
      this.pauseAfterCompleted !== undefined &&
      this.completedCallCount >= this.pauseAfterCompleted &&
      this.lifecycle === 'running' &&
      !this.pauseRequested
    ) {
      this.pauseAfterCompleted = undefined; // one-shot
      void this.pause();
    }
    this.maybeFinishPause();
  }

  private maybeFinishPause(): void {
    if (this.pauseRequested && this.lifecycle === 'running' && this.inFlightTurns === 0) {
      this.pauseRequested = false;
      this.pauseCauses = [];
      this.killContainer();
      // resume() takes a paused instance — memory flips first either way.
      this.lifecycle = 'paused';
      // SR-B v2 #9: a landing that resumes itself is no stop, so it publishes
      // none. Persisting 'paused' here fired the state notification, whose
      // synchronous readers (runner_wait's evaluation, the hub rows) read a
      // settled 'paused' just before the resume below made it 'running' — a
      // watch reported "paused" and was used up, and the real end was never
      // reported. The relaunch's own 'running' write is the one published;
      // only a refused resume publishes the stop it leaves behind.
      const selfResume = this.resumeAfterPause;
      if (!selfResume) this.persistState('paused');
      this.event('paused');
      // A landing that resumes itself is no stop (its hold went with the
      // causes or the person's call-off).
      if (!selfResume) this.noticeInterjectionStop();
      this.flushPauseWaiters();
      const settle = this.outcomeResolve;
      this.outcomeResolve = null;
      settle?.({ status: 'paused' });
      if (selfResume) {
        this.resumeAfterPause = false;
        this.event('resume-after-pending-pause');
        // SR-B verify 신규-3: never swallow this refusal silently — the
        // instance stays paused and the diagnostics must say why; the stop
        // it stays in is persisted now (SR-B v2 #9 — nothing wrote it above),
        // unless the failed launch already wrote it back with its reason.
        void this.resume().catch((err) => {
          this.event(`resume-after-pending-pause failed: ${err instanceof Error ? err.message : String(err)}`);
          if (this.lifecycle !== 'paused') return;
          let persisted: InstanceMeta['state'] | undefined;
          try {
            persisted = this.store.readMeta()?.state;
          } catch {
            persisted = undefined;
          }
          if (persisted !== 'paused') this.persistState('paused');
        });
      }
    }
  }

  private flushPauseWaiters(): void {
    const waiters = this.pausedResolvers;
    this.pausedResolvers = [];
    for (const resolve of waiters) resolve();
  }

  private event(text: string): void {
    // Diagnostics only — bounded (6th-pass #5): a script logging in a loop
    // would otherwise grow host memory until the whole server ran out.
    if (this.events.length >= DIAGNOSTIC_LOG_CAP) this.events.splice(0, DIAGNOSTIC_LOG_CAP / 2);
    this.events.push(text.length > DIAGNOSTIC_ENTRY_MAX_CHARS ? `${text.slice(0, DIAGNOSTIC_ENTRY_MAX_CHARS)}…` : text);
  }
}
