/**
 * Story BS-53: safe restart — restart the server (a development rebuild, or an update of an
 * installed Hammoc) without cutting the work running on it.
 *
 * A plan runs in this order:
 *
 *   1. prepare  — an update installs into a staging folder first, while nothing is held: a
 *                 version that does not install ends the plan with nothing touched.
 *   2. hold     — queued chain items stop draining, every running script run is asked to pause
 *                 at its next turn boundary.
 *   3. wait     — until no conversation turn runs, no run is mid-step and no background job
 *                 (backup, restore, project move or archive, Codex image cleanup — ISSUE-197)
 *                 runs. `when-idle` waits for the turns to end on their own; `now` also asks
 *                 each running turn, in-turn, to stop at a safe point (a run's turn is not asked:
 *                 the run pauses after it), and waits at most NOW_WAIT_CAP_MS — what still runs
 *                 then is cut, as "restart now" cuts it, and told to continue after the restart.
 *                 A background job is never cut at that cap: cut, a backup or restore starts over
 *                 and a move or archive is left half done, so the plan waits on for it (only an
 *                 explicit "restart now" cuts it).
 *   4. build    — a development rebuild builds now, so the build has every edit the stopped
 *                 turns made — beside the running build (stagedBuild.ts), which stays in use.
 *                 A turn a person started meanwhile sends the plan back to waiting (the build is
 *                 dropped: that turn may edit too); a failed build ends the plan and gives
 *                 everything back.
 *   5. restart  — what the plan held is written to one record file, the staged build is put in
 *                 place, the server exits and the next one starts. A restart that cannot start
 *                 (the build cannot be put in place, no restart script) takes the record back
 *                 and gives everything back — this server stays.
 *   6. resume   — the next server reads the record once (and deletes it): each conversation
 *                 asked to stop gets a "continue" turn first in its queue, the held items go
 *                 back behind it, and the paused runs resume.
 *
 * A cancel, a failed build or a restart that could not start gives everything back in this process: the hold lifts, the
 * runs resume, and each conversation asked to stop is told to continue.
 *
 * The planner holds no module state of its own beyond the one plan; its collaborators are
 * injected (wired in serverController), so it is tested without a server.
 */

import fs from 'fs';
import path from 'path';
import type {
  SafeRestartActivity,
  SafeRestartConversation,
  SafeRestartJobKind,
  SafeRestartKind,
  SafeRestartMode,
  SafeRestartRunner,
  SafeRestartStatus,
} from '@hammoc/shared';
import type { PermissionMode } from '@hammoc/shared';
import type { RestartChainItem, RestartTurnView } from '../handlers/websocket.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('safeRestart');

/** How often the wait re-reads what runs. */
export const SAFE_RESTART_TICK_MS = 1000;

/**
 * `now`: how long the plan waits for the asked turns once it is waiting. A turn deep in a long
 * tool call reads the request only when that call ends; past this the plan stops waiting.
 */
export const NOW_WAIT_CAP_MS = 10 * 60_000;

/** A run as the planner sees it (the registry's live descriptor). */
export interface RestartRunnerView {
  projectSlug: string;
  instanceId: string;
  displayName: string;
  state: string;
  parentInstanceId?: string;
}

export interface SafeRestartDeps {
  listTurns(): RestartTurnView[];
  /** Ask a running turn to stop at a safe point. Resolves whether the engine took it. */
  steer(sessionId: string, content: string): Promise<boolean>;
  /** Stop one running turn now (its queue stays). */
  stopTurn(sessionId: string): boolean;
  setHold(on: boolean, lang: string): void;
  heldItemCount(): number;
  takeHeldItems(): Array<{ sessionId: string; items: RestartChainItem[] }>;
  restoreItems(
    sessionId: string,
    carried: { continuation?: { content: string; workingDirectory: string; permissionMode?: PermissionMode }; items: RestartChainItem[] },
    lang: string,
  ): number;
  listRunners(): RestartRunnerView[];
  /** Background work running now (ISSUE-197) — the plan waits for it. */
  listJobs(): SafeRestartJobKind[];
  pauseRunner(projectSlug: string, instanceId: string): Promise<void>;
  resumeRunner(projectSlug: string, instanceId: string): Promise<void>;
  resolveProjectPath(projectSlug: string): Promise<string>;
  /** Label of a conversation for the waiting list. */
  labelOf(firstPrompt: string): string;
  broadcast(status: SafeRestartStatus): void;
  /** Download the update's package (an update plan's prepare step). */
  prepareUpdate(version: string): Promise<void>;
  /** Run the development build. Rejects with what failed. */
  build(): Promise<void>;
  /** Drop a build that will not be installed (a cancel, a turn started after it). */
  discardBuild(): Promise<void>;
  /** Whether the restart is a development rebuild that builds here (false: a launcher respawns). */
  buildsHere(kind: SafeRestartKind): boolean;
  /** Exit into the next server. Rejects when the restart cannot start — this server stays. */
  restart(plan: { kind: SafeRestartKind; version?: string; debugMode?: boolean }): Promise<void>;
  recordPath(): string;
  /** The in-turn messages, in the language of whoever started the plan. */
  text(lang: string, key: 'stopRequest' | 'continuePrompt' | 'cancelledPrompt'): string;
  now(): number;
}

/** What one restart carries over to the next server. */
export interface SafeRestartRecord {
  version: 1;
  createdAt: number;
  kind: SafeRestartKind;
  lang: string;
  /** Conversations asked to stop (or cut by a forced restart) — each gets a continue turn. */
  conversations: Array<{ sessionId: string; projectSlug: string; workingDirectory: string; permissionMode?: PermissionMode }>;
  /** Queued items the hold kept. */
  queues: Array<{ sessionId: string; items: RestartChainItem[] }>;
  /** Runs the plan paused — resumed only when the next server restores them as paused. */
  runners: Array<{ projectSlug: string; instanceId: string }>;
}

export class SafeRestartError extends Error {
  constructor(readonly code: 'PLAN_ACTIVE' | 'NO_PLAN' | 'NOT_WAITING' | 'UNKNOWN_TURN', message: string) {
    super(message);
  }
}

interface Plan {
  kind: SafeRestartKind;
  mode: SafeRestartMode;
  lang: string;
  version?: string;
  debugMode?: boolean;
  startedAt: number;
  /** `now`: when the wait gives up on the turns still running (epoch ms). */
  deadline?: number;
  /** Conversations asked to stop: sessionId → the turn asked (its start time). */
  asked: Map<string, { startedAt: number; projectSlug: string; permissionMode?: PermissionMode }>;
  /** A steer in flight — not asked twice meanwhile. */
  asking: Set<string>;
  /** Runs asked to pause (`project\0instance`). */
  pausedRunners: Map<string, { projectSlug: string; instanceId: string; displayName: string }>;
  built: boolean;
  /** Set once the restart is under way — no second one, no cancel. */
  leaving: boolean;
}

const runnerKey = (projectSlug: string, instanceId: string) => `${projectSlug}\0${instanceId}`;
const ACTIVE_RUNNER_STATES = new Set(['running', 'awaiting-children']);

export class SafeRestartPlanner {
  private plan: Plan | null = null;
  private phase: SafeRestartStatus['phase'] = 'idle';
  private error: string | undefined;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private lastBroadcast = '';

  constructor(private readonly deps: SafeRestartDeps) {}

  status(): SafeRestartStatus {
    const plan = this.plan;
    if (!plan) {
      return {
        phase: this.phase,
        conversations: [],
        runners: [],
        jobs: [],
        heldQueueItems: 0,
        ...(this.error ? { error: this.error } : {}),
      };
    }
    const conversations: SafeRestartConversation[] = this.deps.listTurns().map((turn) => {
      const asked = plan.asked.get(turn.sessionId);
      const state: SafeRestartConversation['state'] = turn.runnerHeld ? 'runner'
        : turn.awaitingAnswer ? 'awaiting-answer'
          : asked && asked.startedAt === turn.startedAt ? 'asked-to-stop' : 'running';
      return {
        sessionId: turn.sessionId,
        projectSlug: turn.projectSlug,
        ...(turn.firstPrompt ? { label: this.deps.labelOf(turn.firstPrompt) } : {}),
        state,
      };
    });
    const live = new Map(this.deps.listRunners().map((r) => [runnerKey(r.projectSlug, r.instanceId), r]));
    const runners: SafeRestartRunner[] = [];
    for (const [key, runner] of plan.pausedRunners) {
      const now = live.get(key);
      if (!now || (!ACTIVE_RUNNER_STATES.has(now.state) && now.state !== 'paused')) continue;
      runners.push({ ...runner, state: now.state === 'paused' ? 'paused' : 'pausing' });
    }
    return {
      phase: this.phase,
      kind: plan.kind,
      mode: plan.mode,
      ...(plan.version ? { targetVersion: plan.version } : {}),
      startedAt: plan.startedAt,
      conversations,
      runners,
      jobs: this.deps.listJobs(),
      heldQueueItems: this.deps.heldItemCount(),
      ...(plan.deadline !== undefined && this.phase === 'waiting' ? { deadline: plan.deadline } : {}),
    };
  }

  /** What an immediate restart would cut now: conversations with a running turn, runs mid-step, background jobs. */
  activity(): SafeRestartActivity {
    return {
      conversations: this.deps.listTurns().length,
      runners: this.deps.listRunners().filter((r) => ACTIVE_RUNNER_STATES.has(r.state) && !r.parentInstanceId).length,
      jobs: this.deps.listJobs(),
    };
  }

  /** Start a plan. Resolves once it is waiting (an update has downloaded by then). */
  async start(input: { kind: SafeRestartKind; mode: SafeRestartMode; lang: string; version?: string; debugMode?: boolean }): Promise<SafeRestartStatus> {
    if (this.plan) throw new SafeRestartError('PLAN_ACTIVE', 'a restart is already being prepared');
    this.plan = {
      kind: input.kind,
      mode: input.mode,
      lang: input.lang,
      ...(input.version ? { version: input.version } : {}),
      ...(input.debugMode !== undefined ? { debugMode: input.debugMode } : {}),
      startedAt: this.deps.now(),
      asked: new Map(),
      asking: new Set(),
      pausedRunners: new Map(),
      built: false,
      leaving: false,
    };
    this.error = undefined;
    log.info(`plan started: kind=${input.kind}, mode=${input.mode}${input.version ? `, version=${input.version}` : ''}`);

    if (input.kind === 'update' && input.version) {
      this.setPhase('preparing');
      try {
        await this.deps.prepareUpdate(input.version);
      } catch (err) {
        // Nothing is held yet — the plan just ends.
        this.plan = null;
        this.fail(`the update could not be downloaded: ${errText(err)}`);
        return this.status();
      }
      if (!this.plan) return this.status(); // cancelled while downloading
    }

    this.deps.setHold(true, input.lang);
    if (input.mode === 'now') this.plan.deadline = this.deps.now() + NOW_WAIT_CAP_MS;
    this.setPhase('waiting');
    this.timer = setInterval(() => void this.tick(), SAFE_RESTART_TICK_MS);
    this.timer.unref?.();
    await this.tick();
    return this.status();
  }

  /** Call the plan off: everything held is given back. A failed plan's report is cleared. */
  cancel(): SafeRestartStatus {
    const plan = this.plan;
    if (!plan) {
      if (this.phase === 'failed') {
        this.error = undefined;
        this.setPhase('idle');
        return this.status();
      }
      throw new SafeRestartError('NO_PLAN', 'no restart is being prepared');
    }
    if (plan.leaving || this.phase === 'building') {
      throw new SafeRestartError('NOT_WAITING', 'the restart is already under way');
    }
    this.giveBack(plan, 'cancelledPrompt');
    this.plan = null;
    log.info('plan cancelled');
    this.setPhase('idle');
    return this.status();
  }

  /** Restart now without waiting: the turns still running are cut and told to continue after. */
  async restartNow(): Promise<SafeRestartStatus> {
    const plan = this.plan;
    if (!plan || this.phase !== 'waiting') throw new SafeRestartError('NOT_WAITING', 'no restart is waiting');
    log.info('restart now requested — the running turns are cut');
    await this.cutAndProceed(plan);
    return this.status();
  }

  /** Stop one conversation the plan waits for (its queue stays, it continues after the restart). */
  stopTurn(sessionId: string): SafeRestartStatus {
    const plan = this.plan;
    if (!plan || this.phase !== 'waiting') throw new SafeRestartError('NOT_WAITING', 'no restart is waiting');
    const turn = this.deps.listTurns().find((t) => t.sessionId === sessionId);
    if (!turn) throw new SafeRestartError('UNKNOWN_TURN', 'that conversation has no running turn');
    if (!turn.runnerHeld && !plan.asked.has(sessionId)) {
      plan.asked.set(sessionId, { startedAt: turn.startedAt, projectSlug: turn.projectSlug, ...(turn.permissionMode ? { permissionMode: turn.permissionMode } : {}) });
    }
    this.deps.stopTurn(sessionId);
    void this.tick();
    return this.status();
  }

  /**
   * The next server's half: read the record once (deleted first, so a crash here never replays
   * it) and give back what it carries. `runnersReady` settles once the run lists are restored.
   */
  async resumeFromRecord(runnersReady: Promise<unknown>): Promise<void> {
    const file = this.deps.recordPath();
    let record: SafeRestartRecord;
    try {
      record = JSON.parse(fs.readFileSync(file, 'utf8')) as SafeRestartRecord;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn(`safe-restart record unreadable, ignored: ${errText(err)}`);
      return;
    } finally {
      try { fs.rmSync(file, { force: true }); } catch { /* best effort — a second read finds it gone or the same */ }
    }
    if (record?.version !== 1) {
      log.warn('safe-restart record of an unknown version, ignored');
      return;
    }
    const lang = record.lang || 'en';
    const queues = new Map((record.queues ?? []).map((q) => [q.sessionId, q.items]));
    let conversations = 0;
    for (const c of record.conversations ?? []) {
      const items = queues.get(c.sessionId) ?? [];
      queues.delete(c.sessionId);
      this.deps.restoreItems(c.sessionId, {
        continuation: { content: this.deps.text(lang, 'continuePrompt'), workingDirectory: c.workingDirectory, ...(c.permissionMode ? { permissionMode: c.permissionMode } : {}) },
        items,
      }, lang);
      conversations++;
    }
    let items = 0;
    for (const [sessionId, held] of queues) items += this.deps.restoreItems(sessionId, { items: held }, lang);
    log.info(`resumed after a safe restart: ${conversations} conversation(s) told to continue, ${items} queued item(s) back`);

    await runnersReady;
    const live = new Map(this.deps.listRunners().map((r) => [runnerKey(r.projectSlug, r.instanceId), r]));
    for (const r of record.runners ?? []) {
      // Only a run the restart found paused at a boundary goes on — one cut mid-step stays
      // stopped for a person to look at, as any interrupted run does.
      if (live.get(runnerKey(r.projectSlug, r.instanceId))?.state !== 'paused') continue;
      try {
        await this.deps.resumeRunner(r.projectSlug, r.instanceId);
        log.info(`resumed run ${r.instanceId} (${r.projectSlug}) after a safe restart`);
      } catch (err) {
        log.warn(`run ${r.instanceId} not resumed after a safe restart: ${errText(err)}`);
      }
    }
  }

  // ── internals ─────────────────────────────────────────────────────────────────────────

  private async tick(): Promise<void> {
    const plan = this.plan;
    if (!plan || plan.leaving || this.phase !== 'waiting' || this.ticking) return;
    this.ticking = true;
    try {
      const turns = this.deps.listTurns();
      // A background job is waited for past the cap — cut, it starts over or stays half done.
      const jobsBusy = this.deps.listJobs().length > 0;
      if (plan.deadline !== undefined && this.deps.now() >= plan.deadline && !jobsBusy) {
        log.info('the wait for the asked turns is over — what still runs is cut');
        await this.cutAndProceed(plan);
        return;
      }
      if (plan.mode === 'now') this.askToStop(plan, turns);
      this.pauseRunners(plan);
      const runnersBusy = this.deps.listRunners().some((r) => ACTIVE_RUNNER_STATES.has(r.state));
      if (turns.length === 0 && !runnersBusy && !jobsBusy && plan.asking.size === 0) {
        await this.proceed(plan, { force: false });
      }
    } catch (err) {
      log.error(`safe-restart wait step failed: ${errText(err)}`);
    } finally {
      this.ticking = false;
      if (this.plan === plan) this.publish();
    }
  }

  /** `now`: ask each running turn once (per turn) to stop at a safe point. */
  private askToStop(plan: Plan, turns: RestartTurnView[]): void {
    for (const turn of turns) {
      // A run's turn is not asked (the run pauses after it); a turn waiting on a person's
      // answer is asked once it is answered — a steer there would be read as the answer.
      if (turn.runnerHeld || turn.awaitingAnswer || plan.asking.has(turn.sessionId)) continue;
      if (plan.asked.get(turn.sessionId)?.startedAt === turn.startedAt) continue;
      plan.asking.add(turn.sessionId);
      void this.deps.steer(turn.sessionId, this.deps.text(plan.lang, 'stopRequest'))
        .then((taken) => {
          if (taken && this.plan === plan) {
            plan.asked.set(turn.sessionId, { startedAt: turn.startedAt, projectSlug: turn.projectSlug, ...(turn.permissionMode ? { permissionMode: turn.permissionMode } : {}) });
          }
        })
        .catch((err) => log.warn(`could not ask ${turn.sessionId} to stop: ${errText(err)}`))
        .finally(() => {
          plan.asking.delete(turn.sessionId);
          if (this.plan === plan) this.publish();
        });
    }
  }

  /** Ask every running run (root or member) to pause at its next turn boundary — once each. */
  private pauseRunners(plan: Plan): void {
    for (const runner of this.deps.listRunners()) {
      if (!ACTIVE_RUNNER_STATES.has(runner.state)) continue;
      // A member pauses with its tree: only a run with no running parent is asked.
      if (runner.parentInstanceId) continue;
      const key = runnerKey(runner.projectSlug, runner.instanceId);
      if (plan.pausedRunners.has(key)) continue;
      plan.pausedRunners.set(key, { projectSlug: runner.projectSlug, instanceId: runner.instanceId, displayName: runner.displayName });
      this.deps.pauseRunner(runner.projectSlug, runner.instanceId)
        .catch((err) => log.warn(`could not pause run ${runner.instanceId}: ${errText(err)}`));
    }
  }

  private async proceed(plan: Plan, opts: { force: boolean }): Promise<void> {
    if (plan.leaving) return;
    if (!plan.built && this.deps.buildsHere(plan.kind)) {
      this.setPhase('building');
      try {
        await this.deps.build();
      } catch (err) {
        if (this.plan !== plan) return;
        this.giveBack(plan, 'cancelledPrompt');
        this.plan = null;
        this.fail(`the build failed — nothing was restarted: ${errText(err)}`);
        return;
      }
      if (this.plan !== plan) return;
      plan.built = true;
      // A person may have started a turn while it built — wait for it like any other (a forced
      // restart does not wait). The build is dropped: that turn may edit what it built from.
      if (!opts.force && this.deps.listTurns().length > 0) {
        plan.built = false;
        await this.deps.discardBuild().catch((err) => log.warn(`staged build not removed: ${errText(err)}`));
        this.setPhase('waiting');
        return;
      }
      // A backup, move… that started meanwhile is waited for too (ISSUE-197); it edits no code,
      // so the build stays and the next idle tick restarts with it.
      if (!opts.force && this.deps.listJobs().length > 0) {
        this.setPhase('waiting');
        return;
      }
    }
    plan.leaving = true;
    this.setPhase('restarting');
    this.stopTimer();
    try {
      await this.writeRecord(plan);
    } catch (err) {
      // Without the record the next server could give nothing back — stay up instead.
      plan.leaving = false;
      this.giveBack(plan, 'cancelledPrompt');
      this.plan = null;
      this.fail(`the restart record could not be written — nothing was restarted: ${errText(err)}`);
      return;
    }
    log.info(`restarting (${plan.kind}) — the record is written`);
    try {
      await this.deps.restart({ kind: plan.kind, ...(plan.version ? { version: plan.version } : {}), ...(plan.debugMode !== undefined ? { debugMode: plan.debugMode } : {}) });
    } catch (err) {
      // Still here: the next server will not read the record — this one gives it all back.
      try { fs.rmSync(this.deps.recordPath(), { force: true }); } catch { /* the next boot finds held items already given back — none are lost */ }
      plan.leaving = false;
      this.giveBack(plan, 'cancelledPrompt');
      this.plan = null;
      this.fail(`the restart could not start — nothing was restarted: ${errText(err)}`);
    }
  }

  /** Stop waiting: the turns still running are cut and continue after the restart ("restart now", the `now` cap). */
  private async cutAndProceed(plan: Plan): Promise<void> {
    // A cut turn's work was not finished — it continues after the restart like an asked one.
    for (const turn of this.deps.listTurns()) {
      if (turn.runnerHeld || plan.asked.has(turn.sessionId)) continue;
      plan.asked.set(turn.sessionId, { startedAt: turn.startedAt, projectSlug: turn.projectSlug, ...(turn.permissionMode ? { permissionMode: turn.permissionMode } : {}) });
    }
    await this.proceed(plan, { force: true });
  }

  private async writeRecord(plan: Plan): Promise<void> {
    const conversations: SafeRestartRecord['conversations'] = [];
    for (const [sessionId, asked] of plan.asked) {
      let workingDirectory: string;
      try {
        workingDirectory = await this.deps.resolveProjectPath(asked.projectSlug);
      } catch (err) {
        log.warn(`no folder for ${sessionId} (${asked.projectSlug}) — it will not be told to continue: ${errText(err)}`);
        continue;
      }
      conversations.push({ sessionId, projectSlug: asked.projectSlug, workingDirectory, ...(asked.permissionMode ? { permissionMode: asked.permissionMode } : {}) });
    }
    const record: SafeRestartRecord = {
      version: 1,
      createdAt: this.deps.now(),
      kind: plan.kind,
      lang: plan.lang,
      conversations,
      queues: this.deps.takeHeldItems(),
      runners: [...plan.pausedRunners.values()].map(({ projectSlug, instanceId }) => ({ projectSlug, instanceId })),
    };
    const file = this.deps.recordPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  /** Give back what the plan held, in this process (a cancel or a failed build). */
  private giveBack(plan: Plan, key: 'cancelledPrompt'): void {
    this.stopTimer();
    this.deps.setHold(false, plan.lang);
    if (plan.built) {
      plan.built = false;
      void this.deps.discardBuild().catch((err) => log.warn(`staged build not removed: ${errText(err)}`));
    }
    for (const runner of plan.pausedRunners.values()) {
      this.deps.resumeRunner(runner.projectSlug, runner.instanceId)
        .catch((err) => log.warn(`run ${runner.instanceId} not resumed after the plan ended: ${errText(err)}`));
    }
    for (const [sessionId, asked] of plan.asked) {
      void this.deps.resolveProjectPath(asked.projectSlug)
        .then((workingDirectory) => this.deps.restoreItems(sessionId, {
          continuation: { content: this.deps.text(plan.lang, key), workingDirectory, ...(asked.permissionMode ? { permissionMode: asked.permissionMode } : {}) },
          items: [],
        }, plan.lang))
        .catch((err) => log.warn(`could not tell ${sessionId} to continue: ${errText(err)}`));
    }
  }

  private fail(message: string): void {
    log.warn(`plan ended: ${message}`);
    this.error = message;
    this.setPhase('failed');
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private setPhase(phase: SafeRestartStatus['phase']): void {
    this.phase = phase;
    this.publish();
  }

  /** Push the status to every tab when it changed. */
  private publish(): void {
    const status = this.status();
    const key = JSON.stringify(status);
    if (key === this.lastBroadcast) return;
    this.lastBroadcast = key;
    try {
      this.deps.broadcast(status);
    } catch (err) {
      log.warn(`safe-restart status not broadcast: ${errText(err)}`);
    }
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
