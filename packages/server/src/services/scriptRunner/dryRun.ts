/**
 * Dry run (Story 52.6, AC1–AC3 — the ISSUE-143 definition, verbatim):
 *
 *   A dry run is the EXECUTION PREVIEW OF ONE MOCK SCENARIO — `prompt()` is
 *   replaced with mock responses (success, failure, and retry injection are
 *   the caller's scenario) and EVERY external effect (session creation, fork,
 *   name save, child spawn) is mocked, so one path is traced at zero session
 *   cost. It is NOT a verification of every branch a real answer could take —
 *   the assurance level is "one path's preview", nothing more.
 *
 * The definition's authoritative home is ISSUE-143 (§생성 스킬과 MCP 도구);
 * the execution contract document deliberately has NO dry-run clause — a dry
 * run is a preview tool ON TOP of the contract, not a clause of it.
 *
 * Mechanism (SM Decision 1 — reuse, don't rewrite): the REAL ScriptRunner
 * runs the script with injected stand-ins only — a disposable temp checkpoint
 * root (deleted on return), the mock engine (scenario responses/failures), a
 * fresh ownership ledger and turn-slot semaphore, and a dry-run child spawner
 * that never touches the product registry. Zero product-surface references
 * exist, so "no traces" (AC3) holds structurally: product checkpoint root,
 * named-session store, registry and real sessions are simply never reachable.
 *
 * Output (AC2): a structured execution tree the hub epic can render — flat
 * per-instance node lists ordered by a GLOBAL order index (cross-branch order
 * reconstruction), with the branch hierarchy encoded in each node's logical
 * path (`main`, `main.p0b1`, …) and child instances nested as subtrees. No
 * UI/REST/MCP surface is exposed here (Epic 52 hard constraint 1).
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger } from '../../utils/logger.js';
import { CheckpointStore } from './checkpointStore.js';
import { ScriptRunner, type ChildSpawner } from './hostRunner.js';
import { getScriptIsolationStatus } from './isolationAvailability.js';
import { MockScriptEngine, type MockFailure } from './mockEngine.js';
import { NamedSessionStore } from './namedSessionStore.js';
import { TRACE_MAX_LOG_NODES } from './policy.js';
import { SessionOwnershipLedger } from './sessionOwnership.js';
import { isTerminal } from './stateModel.js';
import { TurnSlots } from './turnSlots.js';
import type {
  RunOutcome,
  TraceCallEntry,
  TraceChildSpawnEntry,
  TraceSessionEntry,
  TraceSink,
} from './types.js';

/** One mock scenario — the single path this dry run previews. */
export interface DryRunScenario {
  /** Response injection: (prompt, 1-based per-session turn) → mock response.
   * Absent = the mock engine's default pure function. */
  respond?: (prompt: string, turn: number) => string;
  /** Failure/retry injection per prompt (before-accept failures preview the
   * automatic resend; after-accept failures preview the error-pause path). */
  failFor?: (prompt: string) => MockFailure | undefined;
  /** Per-prompt latency injection (cross-branch completion order control). */
  delayFor?: (prompt: string) => number;
  /** Saved-script sources for `api.run()` — child instances dry-run too,
   * over the same temp root and mock engine. */
  scripts?: Record<string, string>;
  /** Name → session bindings for `session({ name })` (RU-14 8th pass). A
   * name listed as `null` is unbound (previews the UNKNOWN_SESSION_NAME
   * path); an unlisted name resolves to a mock session — name loads are
   * mocked like every other external effect of a dry run. */
  namedSessions?: Record<string, string | null>;
  /** Wall-clock cap for the whole preview (default DRY_RUN_TIMEOUT_MS). A
   * script that waits forever (a never-settling promise, a polling loop the
   * mock answers can never satisfy) would otherwise hold the caller, its
   * containers and the temp root indefinitely (RU-14 5th-pass #15). */
  timeoutMs?: number;
  /** Root invocation arguments (Story 54.5) — the root store is initialized
   * with them as `invocationArgs`, the meta field a real instance carries, so
   * the script's `api.args` reads them exactly as in a real run. Absent =
   * `api.args` is null, as before. */
  args?: unknown;
  /** Permission ceiling preview (2026-10 unattended-mode change): an MCP
   * dry run passes the same ceiling a spawn would, so a script whose
   * `session({ permissionMode })` the valve refuses fails the SAME way in
   * the preview ("same validation" — the dry-run contract). */
  permissionModeCeiling?: string;
}

/** Default preview cap — mock turns answer instantly, so a legitimate dry
 * run finishes in seconds; two minutes is generous headroom. */
export const DRY_RUN_TIMEOUT_MS = 120_000;

/** Execution-tree node (exported for the hub epic's render pipeline). */
export type DryRunTraceNode =
  | {
      kind: 'session';
      /** Global order index across the whole tree (branches and children). */
      order: number;
      path: string;
      seq: number;
      action: 'created' | 'loaded' | 'forked' | 'replayed';
      /** Mock-issued id — no real session exists behind it. */
      sessionId: string;
      parentSessionId?: string;
    }
  | { kind: 'session-saved'; order: number; name: string; sessionId: string }
  | {
      kind: 'call';
      order: number;
      path: string;
      seq: number;
      prompt: string;
      status: 'completed' | 'failed';
      /** Mock response — present on completed calls. */
      response?: string;
      /** Defined error code — present on failed calls. */
      errorCode?: string;
      /** Automatic resends this call consumed (retry-injection preview). */
      resends: number;
    }
  | { kind: 'log'; order: number; path: string; seq: number; message: string; messageTruncated?: boolean }
  | {
      kind: 'child';
      order: number;
      path: string;
      seq: number;
      scriptName: string;
      args: unknown;
      childInstanceId: string;
      /** The child instance's own trace subtree. */
      nodes: DryRunTraceNode[];
    };

export interface DryRunResult {
  /** How the previewed path ended — completed, or error-paused when the
   * scenario's failure injection stopped it (failure preview is half the
   * point). A parked CHILD is reported as error-paused too: the real tree
   * would sit waiting for a standalone child resume, and a dry run has no
   * user to resume it. */
  outcome: RunOutcome;
  /** The root instance's execution tree. */
  trace: DryRunTraceNode[];
  /** The disposable checkpoint root — already DELETED when this returns
   * (diagnostics/tests only). */
  tempRoot: string;
}

const DRY_RUN_PROJECT = 'dry-run';

const log = createLogger('scriptRunner');

/** Assembles sink entries into the execution tree — one shared global order
 * counter across every instance, per-instance node lists, child subtrees
 * adopted at their spawn entry. */
class TraceCollector {
  readonly root: DryRunTraceNode[] = [];
  private nextOrder = 0;
  private readonly childNodesById = new Map<string, DryRunTraceNode[]>();

  registerChild(instanceId: string): DryRunTraceNode[] {
    const nodes: DryRunTraceNode[] = [];
    this.childNodesById.set(instanceId, nodes);
    return nodes;
  }

  sinkFor(nodes: DryRunTraceNode[]): TraceSink {
    const resends = new Map<string, number>();
    const logs: DryRunTraceNode[] = [];
    return {
      session: (entry: TraceSessionEntry) => {
        nodes.push({ kind: 'session', order: this.nextOrder++, ...entry });
      },
      sessionSaved: (entry) => {
        nodes.push({ kind: 'session-saved', order: this.nextOrder++, ...entry });
      },
      callResend: (entry) => {
        const key = `${entry.path}:${entry.seq}`;
        resends.set(key, (resends.get(key) ?? 0) + 1);
      },
      call: (entry: TraceCallEntry) => {
        nodes.push({
          kind: 'call',
          order: this.nextOrder++,
          path: entry.path,
          seq: entry.seq,
          prompt: entry.prompt,
          status: entry.status,
          ...(entry.response !== undefined ? { response: entry.response } : {}),
          ...(entry.errorCode !== undefined ? { errorCode: entry.errorCode } : {}),
          resends: resends.get(`${entry.path}:${entry.seq}`) ?? 0,
        });
      },
      generation: () => undefined, // a preview never resumes
      scriptEnded: () => undefined,
      log: (entry) => {
        const node: DryRunTraceNode = {
          kind: 'log',
          order: this.nextOrder++,
          path: entry.path,
          seq: entry.seq,
          message: entry.message,
          ...(entry.truncated ? { messageTruncated: true } : {}),
        };
        nodes.push(node);
        logs.push(node);
        // Same bound as the live tree: only the most recent lines are kept.
        // From the tail: the evicted line is the window's oldest, usually
        // near the end of the node list.
        if (logs.length > TRACE_MAX_LOG_NODES) nodes.splice(nodes.lastIndexOf(logs.shift()!), 1);
      },
      childSpawn: (entry: TraceChildSpawnEntry) => {
        nodes.push({
          kind: 'child',
          order: this.nextOrder++,
          path: entry.path,
          seq: entry.seq,
          scriptName: entry.scriptName,
          args: entry.args,
          childInstanceId: entry.childInstanceId,
          // The spawner registered this array BEFORE the spawn record was
          // appended, so no child entry can precede this adoption.
          nodes: this.childNodesById.get(entry.childInstanceId) ?? [],
        });
      },
    };
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Run one mock scenario of `source` and return its execution trace.
 * See the module header for the assurance level: ONE path's preview,
 * never a verification of all branches real answers could produce.
 */
/**
 * Name resolution for a dry run (RU-14 8th pass): the runner's store lives in
 * the preview's temp root, so every `session({ name })` used to fail with
 * UNKNOWN_SESSION_NAME — a preview that could not show a real run's success.
 * Names resolve from the scenario, else to a mock session; binds stay in
 * memory (a preview never writes the project's name table).
 */
class DryRunNamedSessions extends NamedSessionStore {
  private readonly bound = new Map<string, string>();

  constructor(
    tempRoot: string,
    private readonly scenarioNames: Record<string, string | null> | undefined,
  ) {
    super(DRY_RUN_PROJECT, tempRoot);
  }

  override resolve(name: string): string | undefined {
    const b = this.bound.get(name);
    if (b !== undefined) return b;
    if (this.scenarioNames && Object.prototype.hasOwnProperty.call(this.scenarioNames, name)) {
      return this.scenarioNames[name] ?? undefined;
    }
    return `dry-run-named-${name}`;
  }

  override bind(name: string, sessionId: string): void {
    this.bound.set(name, sessionId);
  }
}

/**
 * Delete the disposable root (AC3) — cleanup, never the preview's verdict
 * (RU-14.2 v2 #7). A scanner or indexer on Windows can hold a just-written
 * meta / checkpoint file for a moment: the delete is retried, and a root that
 * still will not go is logged and left in the OS temp folder.
 */
function removeTempRoot(tempRoot: string): void {
  try {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (err) {
    log.warn(`dry run could not delete its temp root ${tempRoot}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function dryRunScript(
  source: string,
  scenario: DryRunScenario = {},
): Promise<DryRunResult> {
  // RU-14.2 v2 verify2 new-1: a launch entry like the hub's — ask for the
  // isolation verdict first, so a transient one past its retry window is
  // re-judged before start() reads the settled verdict.
  await getScriptIsolationStatus();
  const tempRoot = mkdtempSync(join(tmpdir(), 'hs-dryrun-'));
  const engine = new MockScriptEngine({
    respond: scenario.respond,
    failFor: scenario.failFor,
    delayFor: scenario.delayFor,
  });
  const ledger = new SessionOwnershipLedger();
  const turnSlots = new TurnSlots();
  const collector = new TraceCollector();
  // Own names only (RU-14.2 v2 #6): `run('toString')` must be an unknown
  // script here as in a real run, not the object's inherited method.
  const resolveScript = (name: string) =>
    scenario.scripts && Object.prototype.hasOwnProperty.call(scenario.scripts, name) ? scenario.scripts[name] : undefined;
  // One table for the whole preview tree — a bind in one member is seen by
  // the others, as with the project's real table.
  const namedSessions = new DryRunNamedSessions(tempRoot, scenario.namedSessions);

  // Dry-run child spawner (Task 1.3): real ScriptRunner children over the
  // SAME temp root and mock engine — the product registry is never involved
  // (registering there would pollute the product instance list, AC3).
  const spawned = new Map<string, ScriptRunner>();
  const spawner: ChildSpawner = {
    spawn: (args) => {
      const instanceId = randomUUID();
      const store = new CheckpointStore(DRY_RUN_PROJECT, instanceId, tempRoot);
      store.init({
        scriptName: args.scriptName,
        displayName: `${args.scriptName} (dry-run)`,
        createdAt: new Date().toISOString(),
        state: 'created',
        initialSource: args.source,
        parentInstanceId: args.parentInstanceId,
        rootInstanceId: args.rootInstanceId,
        depth: args.depth,
        invocationArgs: args.invocationArgs,
      });
      const runner = new ScriptRunner({
        store,
        engine,
        turnSlots,
        ownershipLedger: ledger,
        resolveScript,
        namedSessions,
        childSpawner: spawner,
        // RU-14 3rd-pass #9: the preview must enforce the same tree budget
        // as a real run, or it shows success where the run would stop.
        totalCallBudget: args.totalCallBudget,
        ...(args.budgetPool ? { budgetPool: args.budgetPool } : {}),
        // 2026-10: the parent's ceiling covers dry-run children too.
        ...(args.permissionModeCeiling !== undefined
          ? { permissionModeCeiling: args.permissionModeCeiling }
          : {}),
        traceSink: collector.sinkFor(collector.registerChild(instanceId)),
      });
      spawned.set(instanceId, runner);
      return { instanceId, runner };
    },
    // Everything spawned in this dry run lives in this process — no disk walk.
    attach: (childInstanceId) => spawned.get(childInstanceId),
  };

  const rootStore = new CheckpointStore(DRY_RUN_PROJECT, randomUUID(), tempRoot);
  if (scenario.args !== undefined) {
    // start() skips its own standalone init when meta exists, so this one
    // carries the same required fields plus the arguments.
    try {
      rootStore.init({
        scriptName: null,
        displayName: 'ad-hoc (dry-run)',
        createdAt: new Date().toISOString(),
        state: 'created',
        initialSource: source,
        invocationArgs: scenario.args,
      });
    } catch (err) {
      // RU-14 13th pass #4: this init runs BEFORE the teardown-carrying try
      // below — a failed meta write (unserializable args, disk full) must not
      // leave the disposable root behind (AC3: no residue).
      removeTempRoot(tempRoot);
      throw err;
    }
  }
  const runner = new ScriptRunner({
    store: rootStore,
    engine,
    turnSlots,
    ownershipLedger: ledger,
    resolveScript,
    namedSessions,
    childSpawner: spawner,
    // 2026-10: preview the MCP-origin ceiling with the launch's semantics.
    ...(scenario.permissionModeCeiling !== undefined
      ? { permissionModeCeiling: scenario.permissionModeCeiling }
      : {}),
    traceSink: collector.sinkFor(collector.root),
  });

  // A child that error-pauses has no user to resume it in a dry run, so the
  // real semantics ("parent keeps waiting") would hang the preview forever.
  // Report the parked tree as the preview's verdict instead.
  let settled = false;
  const parkedChildWatch = (async (): Promise<RunOutcome> => {
    for (;;) {
      if (settled) return { status: 'aborted' }; // race already decided — unused
      for (const child of spawned.values()) {
        if (child.state === 'error-paused') {
          return {
            status: 'error-paused',
            reason: `a child instance parked in error-pause during the dry run: ${child.stateReason() ?? 'unknown reason'}`,
          };
        }
      }
      await sleep(20);
    }
  })();

  const timeoutMs = scenario.timeoutMs ?? DRY_RUN_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<RunOutcome>((resolve) => {
    timer = setTimeout(
      () =>
        resolve({
          status: 'error-paused',
          reason: `the dry run did not finish within ${timeoutMs}ms — the script may wait forever on this path (a never-settling await, or a loop the mock answers cannot satisfy)`,
        }),
      timeoutMs,
    );
    timer.unref?.();
  });

  try {
    const outcome = await Promise.race([runner.start(source), parkedChildWatch, timeout]);
    return { outcome, trace: collector.root, tempRoot };
  } finally {
    settled = true;
    if (timer) clearTimeout(timer);
    // Teardown: kill every container and delete the disposable root (AC3).
    if (!isTerminal(runner.state)) {
      try {
        runner.abort('dry-run teardown');
      } catch {
        // best-effort — a created-but-never-started runner has nothing to abort
      }
    }
    for (const child of spawned.values()) {
      if (!isTerminal(child.state)) {
        try {
          child.abort('dry-run teardown');
        } catch {
          // best-effort
        }
      }
    }
    removeTempRoot(tempRoot);
  }
}
