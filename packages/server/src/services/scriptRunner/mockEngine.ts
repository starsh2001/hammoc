/**
 * Deterministic test engine (Story 52.1 — SM Decision 3's test adapter).
 *
 * Zero cost, fully repeatable: the vitest suite verifies the execution-
 * contract MECHANISMS (identity, 3-state recording, matching, ownership,
 * slots, state model, retry/timeout policy), none of which needs a real
 * engine. Responses are a pure function of (prompt, per-session turn index);
 * per-prompt latency is injectable so scenarios can force a specific
 * cross-branch completion order; failures are injectable per prompt to drive
 * the AC4/AC5 error paths.
 */
import { randomUUID } from 'node:crypto';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from './errors.js';
import type { EngineSendArgs, EngineTurnResult, RecoveryJudgment, ScriptEngine } from './types.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface MockFailure {
  /** Fail before acceptance ('sent' never fires — the auto-resend-eligible case)
   * or after acceptance (never retried — the error-pause case). */
  phase: 'before-accept' | 'after-accept';
  /** How many sends of this prompt fail before succeeding. Infinity = always. */
  times: number;
  message?: string;
}

export interface MockEngineOptions {
  delayFor?: (prompt: string) => number;
  failFor?: (prompt: string) => MockFailure | undefined;
  /** Scenario response injection (Story 52.6, Task 1.2 — the dry-run axis):
   * caller-specified response per (prompt, 1-based per-session turn number).
   * Absent = the default pure function `r(<prompt>)#<turn>`. */
  respond?: (prompt: string, turn: number) => string;
  /** Story 61.12: fork like the product engine — forkSession answers null
   * and the first send (carrying EngineSendArgs.fork) makes the fork. */
  deferForks?: boolean;
}

export class MockScriptEngine implements ScriptEngine {
  readonly name = 'mock';
  callCount = 0;
  /** forkSession invocations — AC ⓐ-1 pins that the DEFAULT branch context
   * never touches the fork path. */
  forkCalls = 0;
  /** Engine axis observed per send, in call order (Story 55.3): what
   * EngineSendArgs.engine carried — undefined = the Claude path. Purely
   * additive observability; behavior is engine-agnostic. */
  readonly sendEngines: Array<string | undefined> = [];
  /** Permission-mode axis observed per send (2026-10 unattended-mode
   * change): what EngineSendArgs.permissionMode carried — undefined = the
   * adapter-side effective-mode resolution. Observability only. */
  readonly sendPermissionModes: Array<string | undefined> = [];
  /** Instance ceiling observed per send (2026-10). Observability only. */
  readonly sendPermissionCeilings: Array<string | undefined> = [];
  /** Story 58.2 unattended flag observed per send. Observability only. */
  readonly sendUnattended: Array<boolean | undefined> = [];
  /** Run level observed per send. Observability only. */
  readonly sendRunLevels: Array<string | undefined> = [];
  /** Story 61.12: the fork point each forkSession call carried. */
  readonly forkPoints: Array<string | undefined> = [];
  /** Story 61.12: EngineSendArgs.fork observed per send. Observability only. */
  readonly sendForks: Array<EngineSendArgs['fork']> = [];

  private sessions = new Map<string, { turns: number }>();
  private failuresUsed = new Map<string, number>();

  constructor(private opts: MockEngineOptions = {}) {}

  async createSession(): Promise<string | null> {
    const id = `mock-${randomUUID().slice(0, 8)}`;
    this.sessions.set(id, { turns: 0 });
    return id;
  }

  /** Optional engine-port fork (Story 52.3, ⓐ-1): a NEW session inheriting
   * the origin's context — modeled as a copied turn counter, so the next
   * response's `#N` proves the inheritance. `deferForks` answers null
   * instead — the first send makes it (the product engine's shape). */
  async forkSession(originSessionId: string, opts?: { atMessageUuid?: string }): Promise<string | null> {
    this.forkCalls++;
    this.forkPoints.push(opts?.atMessageUuid);
    if (this.opts.deferForks) return null;
    return this.makeFork(originSessionId);
  }

  private makeFork(originSessionId: string): string {
    const origin = this.sessions.get(originSessionId) ?? { turns: 0 };
    const id = `fork-${randomUUID().slice(0, 8)}`;
    this.sessions.set(id, { turns: origin.turns });
    return id;
  }

  async send(args: EngineSendArgs): Promise<EngineTurnResult> {
    this.callCount++;
    this.sendEngines.push(args.engine);
    this.sendPermissionModes.push(args.permissionMode);
    this.sendPermissionCeilings.push(args.permissionModeCeiling);
    this.sendUnattended.push(args.unattended);
    this.sendRunLevels.push(args.runLevel);
    this.sendForks.push(args.fork);
    const failure = this.opts.failFor?.(args.prompt);
    const used = this.failuresUsed.get(args.prompt) ?? 0;
    const failing = failure !== undefined && used < failure.times;

    if (failing && failure.phase === 'before-accept') {
      this.failuresUsed.set(args.prompt, used + 1);
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.ENGINE_ERROR,
        failure.message ?? `mock pre-accept failure for ${args.prompt}`,
      );
    }

    let sessionId = args.sessionId;
    if (!sessionId) sessionId = args.fork ? this.makeFork(args.fork.originSessionId) : (await this.createSession())!;
    if (!this.sessions.has(sessionId)) this.sessions.set(sessionId, { turns: 0 });
    await args.onAccepted?.(sessionId);
    await args.onProgress?.();

    if (failing) {
      this.failuresUsed.set(args.prompt, used + 1);
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.ENGINE_ERROR,
        failure!.message ?? `mock post-accept failure for ${args.prompt}`,
      );
    }

    const delay = this.opts.delayFor?.(args.prompt) ?? 0;
    if (delay > 0) {
      // Honor the host's timeout abort so a "hung turn" scenario terminates.
      await Promise.race([
        sleep(delay),
        new Promise<never>((_, reject) => {
          args.abortSignal?.addEventListener('abort', () =>
            reject(new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.ENGINE_ERROR, 'mock turn aborted')),
          );
        }),
      ]);
    }
    const state = this.sessions.get(sessionId)!;
    state.turns++;
    const response =
      this.opts.respond?.(args.prompt, state.turns) ?? `r(${args.prompt})#${state.turns}`;
    return { sessionId, response };
  }

  async judge(): Promise<RecoveryJudgment> {
    // The mock suite pauses at clean turn boundaries only — transcript
    // judgment runs against the real engine (harness / 52.5). Reaching this
    // in a unit test is a scenario bug.
    throw new ScriptRunnerError(
      SCRIPT_RUNNER_ERRORS.ENGINE_ERROR,
      'MockScriptEngine.judge: recovery judgment is a real-engine concern',
    );
  }
}
