/**
 * Multi-instance registry (Story 52.1, AC3).
 *
 * Holds N script-runner instances per project — deliberately DISJOINT from
 * the queue registry it grew up next to (queueService, one queue per
 * project — retired in Story 55.5): no import, no shared state, no event
 * subscription. Instance IDs are system-issued and
 * internal; display names are "script name #N", and an unsaved script runs
 * under its launcher's label ("bmad-auto #N") or the "ad-hoc #N" fallback
 * (ordinals count per display base within the project,
 * disk-restored instances included). After a server restart the instance
 * list restores from the on-disk checkpoints (AC2).
 *
 * Making instances first-class session-list citizens and redefining schedule
 * targets are LATER epics' scope — this registry is runner-internal.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { CheckpointStore, type InstanceMeta } from './checkpointStore.js';
import { getInstanceDir, getProjectDir } from './paths.js';
import {
  ScriptRunner,
  type AdoptChildSpawnArgs,
  type BudgetPool,
  type ChildSpawner,
  type ScriptRunnerOptions,
  type SpawnChildArgs,
} from './hostRunner.js';
import { isTerminal, mapPersistedStateAfterRestart, type InstanceState } from './stateModel.js';
import { dropLocks, readLockTable, type PersistedLock } from './lockTable.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from './errors.js';
import { sharedSessionOwnershipLedger, type SessionOwner, type SessionOwnershipLedger } from './sessionOwnership.js';
import { projectSlugKey } from '../../utils/claudeProjectSlug.js';
import type { ScriptEngine, TraceSink } from './types.js';

export interface InstanceDescriptor {
  instanceId: string;
  projectSlug: string;
  scriptName: string | null;
  displayName: string;
  /** The launcher's label of an unsaved script (meta `label`). */
  label?: string;
  createdAt: string;
  state: 'created' | InstanceState;
  stateReason?: string;
  /** Tree linkage (Story 52.3) — present on CHILD instances only. */
  parentInstanceId?: string;
  rootInstanceId?: string;
  depth?: number;
  /** A member born in a conversation the tree holds (2026-10-09): that
   * conversation. Absent on run() children and roots. */
  originSessionId?: string;
  /** Story 60.5 — when a completed / aborted instance ended (meta `endedAt`).
   * Absent while it runs, or when it ended before the field was recorded. */
  endedAt?: string;
  /** Story 63.2 — when a paused / error-paused instance last stopped (meta
   * `stoppedAt`). Absent when it is not stopped or stopped before the field. */
  stoppedAt?: string;
  /** Story 58.2 machine-query flag (meta `unattended`), present only when true. */
  unattended?: true;
  /** Story 63.2 one-step conversation run (meta `conversationRun`), present only when true. */
  conversationRun?: true;
}

interface RegistryEntry {
  descriptor: InstanceDescriptor;
  store: CheckpointStore;
  runner?: ScriptRunner;
}

export interface CreateInstanceOptions {
  projectSlug: string;
  source: string;
  engine: ScriptEngine;
  /** Absent = unsaved script (display base: `label`, else "ad-hoc"). */
  scriptName?: string;
  /** Display base of an unsaved script — who launched it, e.g. "bmad-auto".
   * A saved script is always named by its file, so `scriptName` wins. */
  label?: string;
  runnerOptions?: Omit<ScriptRunnerOptions, 'store' | 'engine'>;
  /** Tree linkage for a CHILD instance (Story 52.3) — written into meta as
   * optional fields (formatVersion stays 1). */
  parent?: { parentInstanceId: string; rootInstanceId: string; depth: number };
  /** A member born in a conversation the tree holds (2026-10-09) — that
   * conversation, persisted in meta. */
  originSessionId?: string;
  /** Permission ceiling for the instance's Claude turns (2026-10 unattended-
   * mode change) — persisted in meta (restart survival) and read by the
   * runner from there; the child spawner hands the parent's down. A screen
   * launch stores the person's confirmed run level; absent = no ceiling. */
  permissionModeCeiling?: string;
  /** Story 58.2 unattended flag — approval/question requests on this
   * instance's turns are auto-denied instead of parked. Persisted in meta
   * (only when true) and handed down to children, like the ceiling. */
  unattended?: boolean;
  /** Story 63.2 one-step conversation run (launchConversationRun) — persisted
   * in meta only when true; NOT handed down (only a tree's root decides). */
  conversationRun?: boolean;
  /** Run level — persisted in meta and handed down to children, like the
   * ceiling. Absent = a pre-run-level instance. */
  runLevel?: string;
  /** Saved-script invocation arguments (plain JSON data), persisted in meta
   * so a standalone child resume replays with them. */
  invocationArgs?: unknown;
  /** Total-call budget handed down by the parent (RU-14 2nd-pass #14),
   * persisted in meta so a restarted child keeps it. */
  callBudget?: number;
}

/** A restore casualty (Story 52.5, Task 5.2): an instance whose on-disk meta
 * could not be read. Surfaced per instance so ONE torn meta never blocks the
 * rest of the project's restore. */
export interface RestoreFailure {
  instanceId: string;
  reason: string;
}

/** A restore failure as the runner hub shows it (Story 54.1 AC3, RU-14.2 v2 #9). */
export interface RestoreFailureView extends RestoreFailure {
  /** Sessions a person can release for this run: the lock table names it
   * (member or tree root) AND a restore stand-in owns the session now — the
   * release action's exact reach. Absent on the '(session-locks)' row. */
  sessionIds?: string[];
}

/** Runner options every runner this registry builds starts from (Story 54.1,
 * SM Decision 5) — per project, laid UNDER the caller's options. */
export type RunnerOptionsFactory = (projectSlug: string) => Omit<ScriptRunnerOptions, 'store' | 'engine'>;

/** Per-instance trace sink provider (Story 54.3, SM Decision 3) — the hub's
 * execution-tree collector picks the sink by instance id. undefined = keep
 * whatever sink the caller's options carry. */
export type TraceSinkFactory = (projectSlug: string, instanceId: string) => TraceSink | undefined;

/** What the stale-lock judgment needs to know about the instances a persisted
 * lock names (Story 54.1, Task 1.1). */
interface LockMemberView {
  /** Present on disk — a meta that exists but cannot be READ counts (9th pass). */
  onDisk(instanceId: string): boolean;
  /** Current state; undefined = not known (absent or unreadable meta). */
  stateOf(instanceId: string): string | undefined;
  /** A runner for the instance is live in this process (10th pass). */
  hasRunner(instanceId: string): boolean;
}

/**
 * The ONE judgment of a persisted lock entry (RU-14 8th–10th pass, extracted
 * in Story 54.1 so the boot preregistration and the full restore can never
 * diverge): 'stale' — nobody can hold it any more, drop it; 'keep' — the
 * session is owned already, leave ledger and table alone; 'restore' —
 * re-register it under a stand-in owner.
 */
function judgeLock(lock: PersistedLock, alreadyOwned: boolean, view: LockMemberView): 'stale' | 'keep' | 'restore' {
  const ended = (id: string) => {
    const state = view.stateOf(id);
    if (state === undefined) return !view.onDisk(id);
    return state === 'completed' || state === 'aborted';
  };
  // An entry nobody can hold any more — its member is gone, or the member
  // ended in a tree that ended (the runtime hands those back at the root's
  // end; a member of a LIVE tree keeps them, contract ⑤) — is a leftover of a
  // lost write, not a lock.
  if (!view.onDisk(lock.memberInstanceId) || (ended(lock.memberInstanceId) && ended(lock.instanceId))) {
    return 'stale';
  }
  if (alreadyOwned) return 'keep';
  // A member whose runner is LIVE in this process answers for its own locks
  // — the ledger, not the table, is current (10th pass): a lost table write
  // must not re-lock a session that runner released. The stale entry heals.
  if (view.hasRunner(lock.memberInstanceId)) return 'stale';
  return 'restore';
}

/** The disk facts a tree delete checks — read once per delete or per list. */
interface TreeDeleteFacts {
  unregistered: Array<{ id: string; rootInstanceId: string | undefined; state: string; depth: number }>;
  locked: Set<string> | undefined;
}

export class ScriptRunnerRegistry {
  private byProject = new Map<string, Map<string, RegistryEntry>>();
  /** Highest display ordinal per `${project}\0${base}` (RU-14 3rd-pass #17)
   * — seeded by ONE disk scan, then incremented in memory. Every spawn used
   * to read every instance meta in the project synchronously. */
  private ordinalCache = new Map<string, number>();
  private restoreFailuresByProject = new Map<string, RestoreFailure[]>();
  /** Stand-in owners the restore registered (8th pass) — a runner attached
   * over that member adopts their entries. */
  private restoredOwners = new WeakSet<SessionOwner>();
  /** Product runner options (Story 54.1) — absent = today's behavior. */
  private runnerOptionsFactory?: RunnerOptionsFactory;
  /** Hub trace sinks (Story 54.3) — absent = today's behavior. */
  private traceSinkFactory?: TraceSinkFactory;
  /** Told when a read of the restore failures released a vanished run's
   * locks (RU-14.2 v2 verify5 B) — the hub turns it into a list broadcast. */
  private restoreFailuresChangeListener?: (projectSlug: string) => void;

  constructor(private rootOverride?: string) {}

  /** Register the per-project runner options every create/attach starts from
   * (Story 54.1, SM Decision 5): whichever product path builds a runner, it
   * cannot skip them. The caller's explicit keys still win. */
  setRunnerOptionsFactory(factory: RunnerOptionsFactory | undefined): void {
    this.runnerOptionsFactory = factory;
  }

  /** Register the per-instance trace sink provider (Story 54.3, Task 2.1).
   * Every runner this registry builds — root, child spawn, reattach — records
   * into the sink of ITS OWN id, ahead of a sink propagated from the parent's
   * options (the child spawner hands the parent's options down, so a single
   * sink would mix a child's records into the parent's tree). */
  setTraceSinkFactory(factory: TraceSinkFactory | undefined): void {
    this.traceSinkFactory = factory;
  }

  /** Register who hears that a restore-failure read changed the list on its
   * own — a deleted record folder's locks were released and its row dropped
   * (RU-14.2 v2 verify5 B). Every other change goes through a write the
   * caller already announces. */
  setRestoreFailuresChangeListener(listener: ((projectSlug: string) => void) | undefined): void {
    this.restoreFailuresChangeListener = listener;
  }

  private withTraceSink(
    projectSlug: string,
    instanceId: string,
    runnerOptions: Omit<ScriptRunnerOptions, 'store' | 'engine'>,
  ): Omit<ScriptRunnerOptions, 'store' | 'engine'> {
    const traceSink = this.traceSinkFactory?.(projectSlug, instanceId);
    return traceSink ? { ...runnerOptions, traceSink } : runnerOptions;
  }

  private withDefaults(
    projectSlug: string,
    runnerOptions?: Omit<ScriptRunnerOptions, 'store' | 'engine'>,
  ): Omit<ScriptRunnerOptions, 'store' | 'engine'> | undefined {
    if (!this.runnerOptionsFactory) return runnerOptions;
    return { ...this.runnerOptionsFactory(projectSlug), ...runnerOptions };
  }

  /** Register a new instance and build its runner (not started yet). */
  create(opts: CreateInstanceOptions): { descriptor: InstanceDescriptor; runner: ScriptRunner } {
    const instanceId = randomUUID();
    const scriptName = opts.scriptName ?? null;
    const base = scriptName ?? opts.label ?? 'ad-hoc';
    const displayName = `${base} #${this.nextOrdinal(opts.projectSlug, base)}`;
    const store = new CheckpointStore(opts.projectSlug, instanceId, this.rootOverride);
    const meta = store.init({
      scriptName,
      displayName,
      ...(scriptName === null && opts.label !== undefined ? { label: opts.label } : {}),
      createdAt: new Date().toISOString(),
      state: 'created',
      initialSource: opts.source,
      ...(opts.parent ?? {}),
      ...(opts.originSessionId !== undefined ? { originSessionId: opts.originSessionId } : {}),
      ...(opts.invocationArgs !== undefined ? { invocationArgs: opts.invocationArgs } : {}),
      ...(opts.callBudget !== undefined ? { callBudget: opts.callBudget } : {}),
      // 2026-10: persisted BEFORE the runner is built — the runner reads the
      // ceiling from meta (the callBudget restart-survival pattern).
      ...(opts.permissionModeCeiling !== undefined
        ? { permissionModeCeiling: opts.permissionModeCeiling }
        : {}),
      // Story 58.2: same restart-survival path; key written only when set.
      ...(opts.unattended === true ? { unattended: true } : {}),
      ...(opts.conversationRun === true ? { conversationRun: true as const } : {}),
      ...(opts.runLevel !== undefined ? { runLevel: opts.runLevel } : {}),
    });
    const runner = new ScriptRunner({
      store,
      engine: opts.engine,
      ...this.withTraceSink(
        opts.projectSlug,
        instanceId,
        this.withChildSpawner(opts.projectSlug, opts.engine, this.withDefaults(opts.projectSlug, opts.runnerOptions)),
      ),
    });
    const entry: RegistryEntry = { descriptor: toDescriptor(meta), store, runner };
    this.projectMap(opts.projectSlug).set(instanceId, entry);
    return { descriptor: entry.descriptor, runner };
  }

  /**
   * Restore the project's instance list from on-disk checkpoints. Instances
   * already registered in memory are left as they are. A persisted
   * running/awaiting-children state restores as error-pause ("interrupted by
   * process exit") — see mapPersistedStateAfterRestart.
   *
   * RU-14 8th pass: a STOPPED instance (paused / error-paused) keeps its
   * session locks (contract ①, AC4), but the ledger is memory-only — after a
   * restart every session it held was open to anyone until the instance was
   * resumed. The restore re-registers the persisted lock table (lockTable.ts
   * — the ledger's runner entries exactly as they stood) under stand-in
   * owners; the runner attached later adopts them.
   */
  restore(projectSlug: string, ledger: SessionOwnershipLedger = sharedSessionOwnershipLedger): InstanceDescriptor[] {
    const dir = getProjectDir(projectSlug, this.rootOverride);
    const failures: RestoreFailure[] = [];
    if (existsSync(dir)) {
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        if (!name.isDirectory()) continue;
        const instanceId = name.name;
        if (this.projectMap(projectSlug).has(instanceId)) continue;
        const store = new CheckpointStore(projectSlug, instanceId, this.rootOverride);
        // Per-instance failure isolation (Story 52.5, Task 5.2 — 52.1 QA
        // handover): one unreadable meta used to propagate out of this loop
        // and abort the WHOLE project restore. It now surfaces as a visible
        // per-instance failure (reason kept) and the walk continues.
        let meta: InstanceMeta | null;
        try {
          meta = store.readMeta();
        } catch (err) {
          failures.push({
            instanceId,
            reason: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
        if (!meta) continue; // stray directory without a descriptor — not an instance
        const restored = mapPersistedStateAfterRestart(meta.state);
        let fresh: InstanceMeta = meta;
        if (restored.state !== meta.state) {
          // RU-14 6th-pass #10: the correction write failing (a meta held by
          // an indexer/antivirus on Windows) must not abort the whole walk —
          // the descriptor carries the corrected state; the next restore
          // maps the on-disk meta again.
          try {
            store.updateState(restored.state as InstanceMeta['state'], restored.reason);
            fresh = store.readMeta() ?? meta;
          } catch {
            fresh = { ...meta, state: restored.state as InstanceMeta['state'], ...(restored.reason ? { stateReason: restored.reason } : {}) };
          }
        }
        this.projectMap(projectSlug).set(instanceId, { descriptor: toDescriptor(fresh), store });
      }
    }
    this.relock(projectSlug, ledger, failures);
    this.restoreFailuresByProject.set(projectSlugKey(projectSlug), failures);
    return this.list(projectSlug);
  }

  /**
   * Boot-time lock preregistration (Story 54.1, AC1 / SM Decision 2): the
   * lock-table half of restore(), run BEFORE the server accepts input so a
   * restart leaves no window in which a stopped instance's sessions are open.
   * Reads the table and ONLY the metas it names (no project scan — the cost
   * scales with the lock holders, not the instance count), judges with the
   * same judgeLock and registers the same stand-ins. A later restore()
   * converges on exactly the state a single restore() would have produced:
   * its relock skips the sessions owned here and re-surfaces every failure.
   * Returns this pass's failures (the restore walk recomputes the visible
   * list).
   */
  preregisterLocks(projectSlug: string, ledger: SessionOwnershipLedger = sharedSessionOwnershipLedger): RestoreFailure[] {
    const failures: RestoreFailure[] = [];
    this.relock(projectSlug, ledger, failures, () => this.metaView(projectSlug, failures));
    return failures;
  }

  /** Lock view over the registered instances + the named metas on disk. */
  private metaView(projectSlug: string, failures: RestoreFailure[]): LockMemberView {
    const members = this.projectMap(projectSlug);
    const seen = new Map<string, { onDisk: boolean; state?: string }>();
    const look = (id: string) => {
      const known = seen.get(id);
      if (known) return known;
      let store: CheckpointStore | undefined;
      try {
        store = new CheckpointStore(projectSlug, id, this.rootOverride);
      } catch {
        // not a valid instance directory name — the restore walk never sees one
      }
      let result: { onDisk: boolean; state?: string } = { onDisk: false };
      if (store) {
        try {
          const meta = store.readMeta();
          if (meta) result = { onDisk: true, state: mapPersistedStateAfterRestart(meta.state).state };
        } catch (err) {
          failures.push({ instanceId: id, reason: err instanceof Error ? err.message : String(err) });
          result = { onDisk: true };
        }
      }
      seen.set(id, result);
      return result;
    };
    return {
      onDisk: (id) => members.has(id) || look(id).onDisk,
      stateOf: (id) => {
        const entry = members.get(id);
        if (entry) return entry.runner?.state ?? entry.descriptor.state;
        return look(id).state;
      },
      hasRunner: (id) => members.get(id)?.runner !== undefined,
    };
  }

  /** Re-register the persisted runner locks (8th pass) for members that
   * still exist on disk. A session someone holds already stays theirs.
   * `viewFor` defaults to the restore walk's view (registered instances +
   * the metas the walk could not read). */
  private relock(
    projectSlug: string,
    ledger: SessionOwnershipLedger,
    failures: RestoreFailure[],
    viewFor?: () => LockMemberView,
  ): void {
    let table: ReturnType<typeof readLockTable>;
    try {
      table = readLockTable(projectSlug, this.rootOverride);
    } catch (err) {
      failures.push({
        instanceId: '(session-locks)',
        reason: `session locks not restored: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
    const members = this.projectMap(projectSlug);
    let view: LockMemberView;
    if (viewFor) {
      view = viewFor();
    } else {
      // 9th pass: a member this walk could not READ (a meta held by an
      // indexer on Windows — reported in the restore failures) still exists:
      // its locks are kept, never pruned as stale — a transient read failure
      // must not turn into a permanently unlocked session. A directory
      // WITHOUT a meta is not an instance (the walk skips it) and keeps
      // nothing.
      const unreadable = new Set(failures.map((f) => f.instanceId));
      view = {
        onDisk: (id) => members.has(id) || unreadable.has(id),
        stateOf: (id) => {
          const entry = members.get(id);
          return entry?.runner?.state ?? entry?.descriptor.state;
        },
        hasRunner: (id) => members.get(id)?.runner !== undefined,
      };
    }
    const stale: string[] = [];
    for (const [sessionId, lock] of Object.entries(table)) {
      const verdict = judgeLock(lock, ledger.isOwned(sessionId), view);
      if (verdict === 'stale') {
        stale.push(sessionId);
        continue;
      }
      if (verdict === 'keep') continue;
      const owner: SessionOwner = {
        instanceId: lock.instanceId,
        memberInstanceId: lock.memberInstanceId,
        projectSlug,
        ...(lock.displayName !== undefined ? { displayName: lock.displayName } : {}),
        // A stand-in until a runner attaches and takes the entry over
        // (adoptRestoredLocks): no pending approval — machine input stays
        // locked out.
        hooks: { pendingRequestId: () => undefined },
      };
      this.restoredOwners.add(owner);
      ledger.own(sessionId, owner);
    }
    // A runner already attached answers for its entries at once.
    for (const entry of members.values()) {
      entry.runner?.adoptRestoredLocks((owner) => this.restoredOwners.has(owner));
    }
    try {
      dropLocks(projectSlug, this.rootOverride, stale);
    } catch (err) {
      failures.push({
        instanceId: '(session-locks)',
        reason: `stale session locks not pruned: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  /**
   * Hand back the locks an unreadable instance holds (Story 54.1, AC3 / SM
   * Decision 6 — the RU-14 9th-pass handover: a meta that never becomes
   * readable again would keep its sessions locked forever). Safety: ⑴ only
   * an id in the CURRENT restore failures (one that became readable and
   * registered meanwhile is refused — a stale screen cannot unlock a live
   * instance); ⑵ only entries a restore STAND-IN owns (a live runner's locks
   * are untouchable); ⑶ the table entries go first, so a failed write
   * releases nothing and the next boot cannot re-lock what was released. The
   * ledger release notifies its subscribers — the source the lock bar reads.
   * Returns the released session ids. Once released the run has nothing
   * left to release, so it leaves pendingRestoreFailures (RU-14.2 v2 #9).
   * A run whose record folder vanished has its stand-in locks released by
   * the read this call starts with; that release is this call's work, so it
   * counts as released, not refused (RU-14.2 v2 verify5 B — the row on the
   * person's screen was still there).
   */
  releaseRestoreFailureLocks(
    projectSlug: string,
    instanceId: string,
    ledger: SessionOwnershipLedger = sharedSessionOwnershipLedger,
  ): string[] {
    const { rows, swept } = this.readRestoreFailures(projectSlug, ledger);
    const row = rows.find((f) => f.instanceId === instanceId);
    const sweptHere = swept.get(instanceId) ?? [];
    if (instanceId === '(session-locks)' || (!row && sweptHere.length === 0)) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        `instance ${instanceId} is not a current restore failure of project ${projectSlug} — nothing to release`,
        { reason: 'not-restore-failure' },
      );
    }
    const targets = row?.sessionIds ?? [];
    if (targets.length > 0) {
      dropLocks(projectSlug, this.rootOverride, targets);
      for (const sessionId of targets) ledger.release(sessionId);
    }
    return [...sweptHere, ...targets];
  }

  /**
   * The restore failures a person still has something to do about (RU-14.2
   * v2 #9) — the ONE read behind the hub list, the MCP row count, the
   * release check and the restart notice. The last restore walk's casualty
   * list (restoreFailures) is a snapshot; a row stays only while a restore
   * stand-in still holds a session the lock table names for that run, the
   * same predicate the release acts on, so a released run — or one that
   * never held a lock (the server log keeps its warning) — leaves the list.
   * A run whose record directory is gone releases the stand-in locks it held
   * as member (the next boot would drop those entries as stale — table
   * first, then ledger) so no lock outlives its hidden row; entries it names
   * only as tree root belong to a member still on disk and keep the row. That
   * release changes the list without any write a caller announces, so the
   * change listener hears it (RU-14.2 v2 verify5 B). An unreadable lock
   * table is "unknown", not "none": every row stays.
   */
  pendingRestoreFailures(
    projectSlug: string,
    ledger: SessionOwnershipLedger = sharedSessionOwnershipLedger,
  ): RestoreFailureView[] {
    return this.readRestoreFailures(projectSlug, ledger).rows;
  }

  /** pendingRestoreFailures plus what its vanished-folder release freed, per
   * run id of the last restore walk. */
  private readRestoreFailures(
    projectSlug: string,
    ledger: SessionOwnershipLedger,
  ): { rows: RestoreFailureView[]; swept: Map<string, string[]> } {
    const swept = new Map<string, string[]>();
    const failures = this.restoreFailures(projectSlug);
    if (failures.length === 0) return { rows: [], swept };
    let table: ReturnType<typeof readLockTable>;
    try {
      table = readLockTable(projectSlug, this.rootOverride);
    } catch {
      return { rows: failures.map((f) => (f.instanceId === '(session-locks)' ? f : { ...f, sessionIds: [] })), swept };
    }
    const projectDir = getProjectDir(projectSlug, this.rootOverride);
    const out: RestoreFailureView[] = [];
    for (const failure of failures) {
      if (failure.instanceId === '(session-locks)') {
        out.push(failure);
        continue;
      }
      const held = Object.entries(table).filter(([sessionId, lock]) => {
        if (lock.memberInstanceId !== failure.instanceId && lock.instanceId !== failure.instanceId) return false;
        const owner = ledger.ownerOf(sessionId);
        return owner !== undefined && this.restoredOwners.has(owner);
      });
      let sessionIds = held.map(([sessionId]) => sessionId);
      if (sessionIds.length > 0 && !existsSync(join(projectDir, failure.instanceId))) {
        const gone = held.filter(([, lock]) => lock.memberInstanceId === failure.instanceId).map(([sessionId]) => sessionId);
        try {
          dropLocks(projectSlug, this.rootOverride, gone);
          for (const sessionId of gone) ledger.release(sessionId);
          sessionIds = sessionIds.filter((sessionId) => !gone.includes(sessionId));
          if (gone.length > 0) swept.set(failure.instanceId, gone);
        } catch {
          // the table write failed — nothing was released; the row stays
        }
      }
      if (sessionIds.length > 0) out.push({ ...failure, sessionIds });
    }
    if (swept.size > 0) {
      try {
        this.restoreFailuresChangeListener?.(projectSlug);
      } catch {
        // a listener's failure must not fail the read that already released
      }
    }
    return { rows: out, swept };
  }

  /**
   * Story BS-35 (AC14/AC16): forget everything this registry holds for a project —
   * its instance bucket, its restore failures and ordinal cache, and the ledger
   * locks owned in its name (stand-ins and stopped runners alike) — so a restore()
   * under the project's new slug starts from disk. Runners of a live run are never
   * here (a running instance blocks the relocation). The locks are only forgotten,
   * never handed back (RU-14.2 v2 #1): a failed move reloads the same records, and
   * a release would have erased them from the persisted lock table first.
   */
  unloadProject(projectSlug: string, ledger: SessionOwnershipLedger = sharedSessionOwnershipLedger): void {
    const key = projectSlugKey(projectSlug);
    for (const { sessionId, owner } of ledger.entriesForProject(projectSlug)) {
      if (projectSlugKey(owner.projectSlug) === key) ledger.forget(sessionId);
    }
    // entriesForProject compares exactly; a differently-cased spelling of the same
    // project (Windows drive letter) owns entries too.
    for (const entry of this.projectMap(projectSlug).values()) {
      for (const sessionId of ledger.sessionsOwnedBy(entry.descriptor.instanceId)) {
        const owner = ledger.ownerOf(sessionId);
        if (owner && projectSlugKey(owner.projectSlug) === key) ledger.forget(sessionId);
      }
    }
    this.byProject.delete(key);
    this.restoreFailuresByProject.delete(key);
    for (const cacheKey of [...this.ordinalCache.keys()]) {
      if (cacheKey.startsWith(`${key}\0`)) this.ordinalCache.delete(cacheKey);
    }
  }

  /**
   * ISSUE-162: remove a deleted project's runner records from disk — its whole
   * checkpoint directory, session-lock table included. The caller unloads the
   * project first and makes sure none of its runs is live.
   */
  removeProjectRecords(projectSlug: string): void {
    rmSync(getProjectDir(projectSlug, this.rootOverride), { recursive: true, force: true });
  }

  /** Casualties of the last restore(projectSlug) walk, per instance — the
   * snapshot the restore logs. What the hub shows is pendingRestoreFailures. */
  restoreFailures(projectSlug: string): RestoreFailure[] {
    return this.restoreFailuresByProject.get(projectSlugKey(projectSlug)) ?? [];
  }

  /** Current descriptors (live runner state wins over the persisted one). */
  list(projectSlug: string): InstanceDescriptor[] {
    const out: InstanceDescriptor[] = [];
    for (const entry of this.projectMap(projectSlug).values()) {
      out.push(entry.runner ? this.current(entry, entry.runner) : entry.descriptor);
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.instanceId.localeCompare(b.instanceId));
  }

  /** A runner-attached instance as it stands now: the live state and reason,
   * and the end / stop time from the store's memory (as listAll) — the times
   * the descriptor was loaded with can belong to an earlier stop. */
  private current(entry: RegistryEntry, runner: ScriptRunner): InstanceDescriptor {
    const state = runner.state;
    const { endedAt: _persistedEnd, stoppedAt: _persistedStop, ...descriptor } = entry.descriptor;
    const endedAt = isTerminal(state) ? entry.store.endedAt : undefined;
    const stoppedAt = state === 'paused' || state === 'error-paused' ? entry.store.stoppedAt : undefined;
    return {
      ...descriptor,
      state,
      stateReason: runner.stateReason(),
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(stoppedAt !== undefined ? { stoppedAt } : {}),
    };
  }

  /** Instances stopped by an error, across EVERY project (live runner state
   * wins) — hammoc_runner_error_stops. The state is checked first, so
   * only the matches pay list()'s per-runner stateReason() meta read. */
  errorPaused(): InstanceDescriptor[] {
    const out: InstanceDescriptor[] = [];
    for (const members of this.byProject.values()) {
      for (const entry of members.values()) {
        if (entry.runner) {
          if (entry.runner.state === 'error-paused') {
            out.push({ ...entry.descriptor, state: 'error-paused', stateReason: entry.runner.stateReason() });
          }
        } else if (entry.descriptor.state === 'error-paused') {
          out.push(entry.descriptor);
        }
      }
    }
    return out;
  }

  /** Every project's instances (live runner state wins) — Story 60.3
   * hammoc_overview, a memory read like errorPaused() (no restore). The state
   * is checked first, so only a live runner stopped for a person (paused /
   * error-paused) pays the stateReason() meta read; other live rows carry no
   * reason (the persisted one may be stale). An ended row carries its end time
   * (Story 60.5) from the store's memory, a stopped row its stop time (Story
   * 63.2) likewise. */
  listAll(): InstanceDescriptor[] {
    const out: InstanceDescriptor[] = [];
    for (const members of this.byProject.values()) {
      for (const entry of members.values()) {
        if (!entry.runner) {
          out.push(entry.descriptor);
          continue;
        }
        const state = entry.runner.state;
        const { stateReason: _persisted, endedAt: _persistedEnd, stoppedAt: _persistedStop, ...descriptor } = entry.descriptor;
        const stopped = state === 'paused' || state === 'error-paused';
        const reason = stopped ? entry.runner.stateReason() : undefined;
        // Story 60.5: the end time the store wrote or read — memory, no meta read.
        const endedAt = isTerminal(state) ? entry.store.endedAt : undefined;
        // Story 63.2: the stop time likewise.
        const stoppedAt = stopped ? entry.store.stoppedAt : undefined;
        out.push({
          ...descriptor,
          state,
          ...(reason !== undefined ? { stateReason: reason } : {}),
          ...(endedAt !== undefined ? { endedAt } : {}),
          ...(stoppedAt !== undefined ? { stoppedAt } : {}),
        });
      }
    }
    return out;
  }

  get(projectSlug: string, instanceId: string): { descriptor: InstanceDescriptor; runner?: ScriptRunner } | undefined {
    const entry = this.projectMap(projectSlug).get(instanceId);
    if (!entry) return undefined;
    return { descriptor: entry.descriptor, runner: entry.runner };
  }

  /** ONE instance's current descriptor (live runner state wins) — the
   * single-row read the hub's detail/source/lifecycle paths use (RU-15 2회차
   * #4): building the whole list reads every runner-attached instance's
   * meta.json (stateReason), so a single lookup must not pay for N. */
  describe(projectSlug: string, instanceId: string): InstanceDescriptor | undefined {
    const entry = this.projectMap(projectSlug).get(instanceId);
    if (!entry) return undefined;
    return entry.runner ? this.current(entry, entry.runner) : entry.descriptor;
  }

  /** Every instance's tree link, creation-ordered, from the persisted
   * descriptors only (BS-34) — parentage never changes at run time, so this
   * needs none of list()'s per-runner meta reads. */
  treeLinks(projectSlug: string): Array<{ instanceId: string; rootInstanceId: string }> {
    return [...this.projectMap(projectSlug).values()]
      .map((entry) => entry.descriptor)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.instanceId.localeCompare(b.instanceId))
      .map((d) => ({ instanceId: d.instanceId, rootInstanceId: d.rootInstanceId ?? d.instanceId }));
  }

  /** Children of ONE instance, list-ordered (RU-15 2회차 검증 #4): filter on
   * the persisted parent link FIRST (parentage never changes at run time),
   * then overlay live state only on the matches — the detail's children
   * scan must not pay one stateReason() meta read per unrelated instance. */
  childrenOf(projectSlug: string, parentInstanceId: string): InstanceDescriptor[] {
    const out: InstanceDescriptor[] = [];
    for (const entry of this.projectMap(projectSlug).values()) {
      if (entry.descriptor.parentInstanceId !== parentInstanceId) continue;
      out.push(
        entry.runner
          ? { ...entry.descriptor, state: entry.runner.state, stateReason: entry.runner.stateReason() }
          : entry.descriptor,
      );
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.instanceId.localeCompare(b.instanceId));
  }

  /** Walk actual parent links, overlaying live state only for this subtree. */
  descendantsOf(projectSlug: string, instanceId: string): InstanceDescriptor[] {
    const byParent = new Map<string, RegistryEntry[]>();
    for (const entry of this.projectMap(projectSlug).values()) {
      const parent = entry.descriptor.parentInstanceId;
      if (parent === undefined) continue;
      const siblings = byParent.get(parent) ?? [];
      siblings.push(entry);
      byParent.set(parent, siblings);
    }
    const out: InstanceDescriptor[] = [];
    const seen = new Set([instanceId]);
    const pending = [instanceId];
    for (let i = 0; i < pending.length; i++) {
      const children = byParent.get(pending[i]) ?? [];
      children.sort((a, b) => a.descriptor.createdAt.localeCompare(b.descriptor.createdAt)
        || a.descriptor.instanceId.localeCompare(b.descriptor.instanceId));
      for (const entry of children) {
        if (seen.has(entry.descriptor.instanceId)) continue;
        seen.add(entry.descriptor.instanceId);
        pending.push(entry.descriptor.instanceId);
        out.push(entry.runner
          ? { ...entry.descriptor, state: entry.runner.state, stateReason: entry.runner.stateReason() }
          : entry.descriptor);
      }
    }
    return out;
  }

  /** Build a runner over a restored instance's checkpoint (resume path). */
  attachRunner(
    projectSlug: string,
    instanceId: string,
    engine: ScriptEngine,
    runnerOptions?: Omit<ScriptRunnerOptions, 'store' | 'engine'>,
  ): ScriptRunner | undefined {
    const entry = this.projectMap(projectSlug).get(instanceId);
    if (!entry) return undefined;
    const rootId = entry.descriptor.rootInstanceId;
    if (!entry.runner && rootId !== undefined && runnerOptions?.budgetPool === undefined) {
      // RU-14.1 v2 #3: a member attached on its own (a child resumed before
      // its root after a restart) spends from the TREE's pool — built here
      // from the root, seeded with the whole tree's recorded spend. Left to
      // itself it built a private pool holding its whole spawn-time
      // allowance, and parallel siblings resumed this way could each spend
      // the tree's remainder again. Seeding attaches the tree's members,
      // this one included — it comes back already built on that pool.
      const pool = this.attachRunner(projectSlug, rootId, engine, runnerOptions)?.seededBudgetPool();
      if (entry.runner) return entry.runner;
      if (pool) runnerOptions = { ...runnerOptions, budgetPool: pool };
    }
    if (!entry.runner) {
      entry.runner = new ScriptRunner({
        store: entry.store,
        engine,
        ...this.withTraceSink(
          projectSlug,
          instanceId,
          this.withChildSpawner(projectSlug, engine, this.withDefaults(projectSlug, runnerOptions)),
        ),
      });
      entry.runner.adoptRestoredLocks((owner) => this.restoredOwners.has(owner));
    }
    return entry.runner;
  }

  /**
   * Forget an ended instance tree (Story 54.3, Task 2.2 — the hub's retention
   * cleanup; registry/disk level, runner semantics untouched). The tree = the
   * root + every member whose rootInstanceId names it (registered, or on disk
   * and not registered). Safety, all three or nothing happens: ⑴ every member
   * ended (completed/aborted — a live runner's state wins over the persisted
   * one) ⑵ the ledger holds nothing under the tree ⑶ the persisted lock table
   * names none of its members. On success the members are removed deepest
   * first, the root last — a failed directory delete throws and leaves the
   * root, so the next cleanup pass finds the tree again. Returns false when a
   * safety condition refused (nothing touched).
   */
  forgetTerminalTree(
    projectSlug: string,
    rootInstanceId: string,
    ledger: SessionOwnershipLedger = sharedSessionOwnershipLedger,
  ): boolean {
    const registered = this.projectMap(projectSlug);
    const members = this.deletableTreeMembers(projectSlug, rootInstanceId, ledger, this.treeDeleteFacts(projectSlug));
    if (!members) return false;
    const order = [...members.entries()].sort(
      (a, b) => (a[0] === rootInstanceId ? 1 : 0) - (b[0] === rootInstanceId ? 1 : 0) || b[1].depth - a[1].depth,
    );
    for (const [id] of order) {
      rmSync(getInstanceDir(projectSlug, id, this.rootOverride), { recursive: true, force: true });
      registered.delete(id);
    }
    return true;
  }

  /**
   * The ended roots forgetTerminalTree would refuse right now (RU-15.2 v2
   * #19) — the list marks them so a person is never asked to delete what the
   * server keeps. The disk facts are read once for the whole list.
   */
  undeletableEndedRoots(
    projectSlug: string,
    ledger: SessionOwnershipLedger = sharedSessionOwnershipLedger,
  ): Set<string> {
    const out = new Set<string>();
    const roots = [...this.projectMap(projectSlug)].filter(
      ([, entry]) =>
        entry.descriptor.rootInstanceId === undefined && isTerminal(entry.runner?.state ?? entry.descriptor.state),
    );
    if (roots.length === 0) return out;
    const facts = this.treeDeleteFacts(projectSlug);
    for (const [id] of roots) {
      if (!this.deletableTreeMembers(projectSlug, id, ledger, facts)) out.add(id);
    }
    return out;
  }

  /** What deleting a tree checks on disk: the members not registered (their
   * metas) and every instance the persisted lock table names — `locked` is
   * undefined when the table is unreadable (it then proves nothing). */
  private treeDeleteFacts(projectSlug: string): TreeDeleteFacts {
    const registered = this.projectMap(projectSlug);
    const unregistered: TreeDeleteFacts['unregistered'] = [];
    const dir = getProjectDir(projectSlug, this.rootOverride);
    if (existsSync(dir)) {
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        if (!name.isDirectory() || registered.has(name.name)) continue;
        try {
          const meta = new CheckpointStore(projectSlug, name.name, this.rootOverride).readMeta();
          if (meta) {
            unregistered.push({
              id: name.name,
              rootInstanceId: meta.rootInstanceId,
              state: mapPersistedStateAfterRestart(meta.state).state,
              depth: meta.depth ?? 0,
            });
          }
        } catch {
          // unreadable — a restore failure of its own, not a known member
        }
      }
    }
    let locked: Set<string> | undefined;
    try {
      const table = readLockTable(projectSlug, this.rootOverride);
      locked = new Set<string>();
      for (const lock of Object.values(table)) {
        locked.add(lock.instanceId);
        locked.add(lock.memberInstanceId);
      }
    } catch {
      locked = undefined;
    }
    return { unregistered, locked };
  }

  /** The members of an ended tree forgetTerminalTree may delete, or null when
   * one of its safety conditions refuses — the one judgement the delete and
   * the list's marking share (RU-15.2 v2 #19). */
  private deletableTreeMembers(
    projectSlug: string,
    rootInstanceId: string,
    ledger: SessionOwnershipLedger,
    facts: TreeDeleteFacts,
  ): Map<string, { state: string; depth: number }> | null {
    const registered = this.projectMap(projectSlug);
    const members = new Map<string, { state: string; depth: number }>();
    const rootEntry = registered.get(rootInstanceId);
    if (!rootEntry || rootEntry.descriptor.rootInstanceId !== undefined) return null;
    for (const [id, entry] of registered) {
      if (id === rootInstanceId || entry.descriptor.rootInstanceId === rootInstanceId) {
        members.set(id, { state: entry.runner?.state ?? entry.descriptor.state, depth: entry.descriptor.depth ?? 0 });
      }
    }
    for (const m of facts.unregistered) {
      if (m.rootInstanceId === rootInstanceId) members.set(m.id, { state: m.state, depth: m.depth });
    }
    for (const { state } of members.values()) {
      if (state === 'created' || !isTerminal(state as InstanceState)) return null;
    }
    for (const id of members.keys()) {
      if (ledger.sessionsOwnedBy(id).length > 0) return null;
    }
    if (!facts.locked) return null; // an unreadable table cannot prove the tree holds nothing
    for (const id of members.keys()) {
      if (facts.locked.has(id)) return null;
    }
    return members;
  }

  /**
   * Bind a child-instance spawner (Story 52.3, SM Decision 1): the registry
   * — not the runner — knows how to mint and restore instances, so it hands
   * runners a factory instead of being imported by them. The spawner
   * propagates itself (and the caller's options: resolver, ledger, …) into
   * every child it spawns/attaches, so nesting works to the depth cap.
   */
  childSpawner(
    projectSlug: string,
    engine: ScriptEngine,
    runnerOptions?: Omit<ScriptRunnerOptions, 'store' | 'engine'>,
  ): ChildSpawner {
    // One minting path for both kinds of member: a script's run() call and a
    // run born in a held conversation (2026-10-09) differ only in naming and
    // the origin they record.
    const mint = (
      args: SpawnChildArgs | AdoptChildSpawnArgs,
      naming: { scriptName?: string; label?: string; originSessionId?: string },
    ) => {
      const { descriptor, runner } = this.create({
        projectSlug,
        source: args.source,
        engine,
        ...naming,
        parent: {
          parentInstanceId: args.parentInstanceId,
          rootInstanceId: args.rootInstanceId,
          depth: args.depth,
        },
        invocationArgs: args.invocationArgs,
        callBudget: args.totalCallBudget,
        // 2026-10: the parent's ceiling persists into the child's own meta
        // (SpawnChildArgs carries it), so a standalone child resume keeps
        // the valve too.
        ...(args.permissionModeCeiling !== undefined
          ? { permissionModeCeiling: args.permissionModeCeiling }
          : {}),
        ...(args.unattended === true ? { unattended: true } : {}),
        ...(args.runLevel !== undefined ? { runLevel: args.runLevel } : {}),
        runnerOptions: {
          ...runnerOptions,
          childSpawner: spawner,
          totalCallBudget: args.totalCallBudget,
          ...(args.budgetPool ? { budgetPool: args.budgetPool } : {}),
        },
      });
      return { instanceId: descriptor.instanceId, runner };
    };
    const spawner: ChildSpawner = {
      spawn: (args: SpawnChildArgs) => mint(args, { scriptName: args.scriptName }),
      adopt: (args: AdoptChildSpawnArgs) =>
        mint(args, {
          ...(args.scriptName !== undefined ? { scriptName: args.scriptName } : {}),
          ...(args.label !== undefined ? { label: args.label } : {}),
          originSessionId: args.originSessionId,
        }),
      attach: (childInstanceId: string, budgetPool?: BudgetPool) => {
        // The child may only exist on disk (parent restart) — the restore
        // scan is the 52.1 path this reattach reuses. Scan ONLY when the child
        // is not registered yet (RU-14 2nd-pass #19): the abort/pause cascade
        // attaches once per spawn record, and a full project scan per record
        // blocked the event loop for seconds on large trees.
        if (!this.projectMap(projectSlug).has(childInstanceId)) this.restore(projectSlug, runnerOptions?.ownershipLedger);
        // The tree pool joins a runner REBUILT from disk (RU-14 4th-pass #1)
        // — without it a restarted child owned a private pool and parallel
        // siblings could each spend the whole remainder again.
        const runner = this.attachRunner(projectSlug, childInstanceId, engine, {
          ...runnerOptions,
          childSpawner: spawner,
          ...(budgetPool ? { budgetPool } : {}),
        });
        // An already-built runner ignores the options above — it may hold a
        // private pool from a standalone resume (RU-14 6th-pass #4).
        if (runner && budgetPool) runner.joinTreePool(budgetPool);
        return runner;
      },
    };
    return spawner;
  }

  /** Default a child spawner into runner options unless the caller injected one. */
  private withChildSpawner(
    projectSlug: string,
    engine: ScriptEngine,
    runnerOptions?: Omit<ScriptRunnerOptions, 'store' | 'engine'>,
  ): Omit<ScriptRunnerOptions, 'store' | 'engine'> {
    if (runnerOptions?.childSpawner) return runnerOptions;
    return { ...runnerOptions, childSpawner: this.childSpawner(projectSlug, engine, runnerOptions) };
  }

  /** Project bucket, keyed through projectSlugKey (RU-05 #10): the MCP
   * binding slug is encoded from the client-sent working directory, whose
   * Windows drive-letter casing can differ from the registered slug — an
   * exact-match key split ONE project's instances into two invisible halves
   * (the disk never split: instance directories resolve case-insensitively
   * there). Descriptors keep their recorded slug for display. */
  private projectMap(projectSlug: string): Map<string, RegistryEntry> {
    const key = projectSlugKey(projectSlug);
    let m = this.byProject.get(key);
    if (!m) {
      m = new Map();
      this.byProject.set(key, m);
    }
    return m;
  }

  /** Next display ordinal for a base name — memory ∪ disk, per project
   * (key-folded like the bucket — RU-05 #10). */
  private nextOrdinal(projectSlug: string, base: string): number {
    const cacheKey = `${projectSlugKey(projectSlug)}\0${base}`;
    const cached = this.ordinalCache.get(cacheKey);
    if (cached !== undefined) {
      this.ordinalCache.set(cacheKey, cached + 1);
      return cached + 1;
    }
    let max = 0;
    const consider = (displayName: string) => {
      const match = /^(.*) #(\d+)$/.exec(displayName);
      if (match && match[1] === base) max = Math.max(max, Number(match[2]));
    };
    for (const entry of this.projectMap(projectSlug).values()) {
      consider(entry.descriptor.displayName);
    }
    const dir = getProjectDir(projectSlug, this.rootOverride);
    if (existsSync(dir)) {
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        if (!name.isDirectory() || this.projectMap(projectSlug).has(name.name)) continue;
        try {
          const meta = new CheckpointStore(projectSlug, name.name, this.rootOverride).readMeta();
          if (meta) consider(meta.displayName);
        } catch {
          // torn meta — the restore walk surfaces it; naming just skips it
        }
      }
    }
    this.ordinalCache.set(cacheKey, max + 1);
    return max + 1;
  }
}

/** The module-shared product registry (Story 53.2 — the sharedSessionOwnershipLedger
 * / sharedTurnSlots precedent): the single source for product-side instance
 * consumption (display names, list queries). Defaults to the real root; tests
 * keep constructing their own instances with a rootOverride. */
export const sharedScriptRunnerRegistry = new ScriptRunnerRegistry();

/** The launcher's label: the recorded one, or for a run recorded before the
 * label was kept, the base of its "label #N" name (built from that label). */
function labelOf(meta: InstanceMeta): { label?: string } {
  if (meta.label !== undefined) return { label: meta.label };
  if (meta.scriptName !== null) return {};
  const base = /^(.+) #\d+$/.exec(meta.displayName)?.[1];
  return base !== undefined && base !== 'ad-hoc' ? { label: base } : {};
}

function toDescriptor(meta: InstanceMeta): InstanceDescriptor {
  return {
    instanceId: meta.instanceId,
    projectSlug: meta.projectSlug,
    scriptName: meta.scriptName,
    displayName: meta.displayName,
    ...labelOf(meta),
    createdAt: meta.createdAt,
    state: meta.state,
    ...(meta.stateReason !== undefined ? { stateReason: meta.stateReason } : {}),
    ...(meta.parentInstanceId !== undefined ? { parentInstanceId: meta.parentInstanceId } : {}),
    ...(meta.rootInstanceId !== undefined ? { rootInstanceId: meta.rootInstanceId } : {}),
    ...(meta.depth !== undefined ? { depth: meta.depth } : {}),
    ...(meta.originSessionId !== undefined ? { originSessionId: meta.originSessionId } : {}),
    ...(meta.endedAt !== undefined ? { endedAt: meta.endedAt } : {}),
    ...((meta.state === 'paused' || meta.state === 'error-paused') && meta.stoppedAt !== undefined
      ? { stoppedAt: meta.stoppedAt }
      : {}),
    ...(meta.unattended === true ? { unattended: true as const } : {}),
    ...(meta.conversationRun === true ? { conversationRun: true as const } : {}),
  };
}
