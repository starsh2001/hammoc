/**
 * Story 55.1 (Task 4): immediate-return / session-handover NO-DEADLOCK
 * measurement (AC5) — the product-code-path junction test the contract's
 * unverified-clause table points at for the [MCP 대기 의미론] row.
 *
 * Joined REAL parts: SessionOwnershipLedger (the turn ledger), the
 * ScriptRunnerRegistry, ScriptRunnerHubService (the one launch entrance),
 * ScriptRunner over MockScriptEngine, the 55.1 MCP runner tool HANDLERS, the
 * runner watch registry+service, and the checkpoint state-persistence
 * notifier wired exactly as websocket.ts wires it. The external turn is a
 * server-shaped registration (mock stream-end promise, origin 'external' —
 * the turnObservation.test.ts convention, identical to noteStreamTurn).
 *
 * Measured chain (Task 4.1): unowned session S's own in-flight turn is live
 * → S's agent calls hammoc_runner_spawn (ad-hoc source that loads S by id)
 * and hammoc_runner_wait — BOTH return while S's turn is still open (the
 * immediate-return rule: the tools never hold S's turn hostage) → the spawned
 * instance R waits at the load boundary (contract ②'s unowned-load drain) →
 * S's turn end releases the wait → R acquires S, drives it, completes → the
 * state-persistence chokepoint fires the watch → the completion report is
 * pushed onto S's chain. Zero deadlock: the whole sequence completes without
 * timeouts, with the order asserted.
 *
 * Task 4.2 (the contract's other half): a session some tree already OWNS
 * fails the load IMMEDIATELY (no waiting) — the handover path structurally
 * cannot arise, so no wait exists to deadlock.
 *
 * Honesty note (Task 4.3): this is a product-code-path junction measurement,
 * NOT a real-SDK turn measurement — every deadlock ingredient (tool return
 * timing, turn observation, ledger acquisition, chain push) is server-internal,
 * so a real LLM has no seat in the sequence.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  HAMMOC_RUNNER_SPAWN_TOOL,
  HAMMOC_RUNNER_WAIT_TOOL,
  registerRunnerTools,
  type RunnerToolDeps,
} from '../hammocMcpRunnerTools.js';
import { RunnerWatchService } from '../runnerWatchService.js';
import { resetRunnerWatchRegistry } from '../../utils/runnerWatchRegistry.js';
import { ScriptRunnerHubService } from '../scriptRunnerHubService.js';
import { RunnerTraceStore } from '../runnerTraceStore.js';
import { CheckpointStore, setCheckpointStateNotifier } from '../scriptRunner/checkpointStore.js';
import { MockScriptEngine } from '../scriptRunner/mockEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunner/scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../scriptRunner/sessionOwnership.js';
import { useTempHammocHome } from '../scriptRunner/__tests__/testUtils.js';

const homeOf = useTempHammocHome();

const PROJECT = 'runner-mcp-handover';
const LONG = 60_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(cond: () => boolean, timeoutMs = 15_000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return true;
    await sleep(10);
  }
  return cond();
}

function externalTurn(): { turn: Promise<void>; end: () => void } {
  let end!: () => void;
  const turn = new Promise<void>((resolve) => { end = resolve; });
  return { turn, end };
}

type ToolHandler = (...args: unknown[]) => Promise<{
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}>;

interface Harness {
  ledger: SessionOwnershipLedger;
  registry: ScriptRunnerRegistry;
  hub: ScriptRunnerHubService;
  watchService: RunnerWatchService;
  pushes: Array<{ sessionId: string; note: string; workingDirectory: string }>;
  seq: string[];
  tools: Map<string, ToolHandler>;
  projectRoot: string;
  callTool(name: string, args: Record<string, unknown>, sessionId: string): ReturnType<ToolHandler>;
}

let harness: Harness;

beforeEach(() => {
  const projectRoot = join(homeOf(), 'project-root');
  mkdirSync(projectRoot, { recursive: true });
  const ledger = new SessionOwnershipLedger();
  const registry = new ScriptRunnerRegistry();
  const engine = new MockScriptEngine();
  const hub = new ScriptRunnerHubService({
    registry,
    ledger,
    traceStore: new RunnerTraceStore(),
    resolveProjectRoot: async () => projectRoot,
    makeEngine: () => engine,
    listRestoreFailures: () => [],
  });
  hub.install();
  const pushes: Harness['pushes'] = [];
  const seq: string[] = [];
  const watchService = new RunnerWatchService({
    listInstances: (slug) => registry.list(slug),
    readFinalValue: (slug, id) => {
      const meta = new CheckpointStore(slug, id).readMeta();
      if (meta === null || !Object.prototype.hasOwnProperty.call(meta, 'finalValue')) return { has: false };
      return { has: true, value: meta.finalValue };
    },
  });
  // Server-shaped chain-push seat (websocket.ts registers pushChainItems here;
  // the junction records the pushed report instead — the push PRIMITIVE's own
  // mechanics are covered by the 46.2 websocket suites).
  watchService.setChainPusher((sessionId, note, workingDirectory) => {
    pushes.push({ sessionId, note, workingDirectory });
    seq.push('report-pushed');
    return { ok: true };
  });
  // Server-shaped chokepoint wiring — the exact one-line seat websocket.ts adds.
  setCheckpointStateNotifier((projectSlug) => {
    watchService.evaluateProject(projectSlug);
  });

  const deps: RunnerToolDeps = {
    hubList: (slug) => hub.list(slug),
    hubDetail: (slug, id) => hub.detail(slug, id),
    hubCreate: (slug, input) => hub.create(slug, input),
    hubAbort: (slug, id) => hub.abort(slug, id),
    resolveProjectBySlug: async () => null,
    canonicalProjectSlug: async () => null,
    registerRunnerWatch: (input) => watchService.register(input),
    evaluateRunnerWatchNow: (watchId) => watchService.evaluateNow(watchId),
    // RU-05 #8/#9 · SR-B #1: this junction suite drives an UNOWNED caller.
    judgeCallingSession: () => ({ allowed: true }),
    // A known caller permission below a run level (RU-05.2 v2 #1: a watch refuses an unknown one).
    getSessionPermissionMode: () => 'default',
    getSessionCodexPolicyCap: () => ({ approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' }),
    // The launch was approved at Auto on its approval card.
    takeRunLevelGrant: () => 'auto',
  };
  const tools = new Map<string, ToolHandler>();
  const fakeServer = {
    registerTool: (name: string, _config: unknown, handler: ToolHandler) => {
      tools.set(name, handler);
    },
  } as unknown as McpServer;
  registerRunnerTools(fakeServer, deps);

  harness = {
    ledger,
    registry,
    hub,
    watchService,
    pushes,
    seq,
    tools,
    projectRoot,
    callTool: (name, args, sessionId) =>
      tools.get(name)!(args, {
        authInfo: { extra: { hammoc: { sessionId, projectSlug: PROJECT, projectPath: projectRoot } } },
      }),
  };
});

afterEach(() => {
  setCheckpointStateNotifier(undefined);
  resetRunnerWatchRegistry();
  harness.hub.disposeTimers();
});

describe('AC5 — 이어받기(무소속 세션 인계) 전 구간 무교착 실측 (Task 4.1)', () => {
  it('spawn+wait return mid-turn → turn end releases the load wait → acquisition → completion report wakes S', { timeout: LONG }, async () => {
    const { ledger, registry, pushes, seq, callTool, projectRoot } = harness;
    const SID = 'ext-handover-s';

    // S's own turn is live RIGHT NOW — the MCP calls below happen inside it
    // (server-shaped registration: origin 'external', mock stream-end promise).
    const { turn, end } = externalTurn();
    ledger.noteTurn(SID, turn);
    let turnEnded = false;

    // ⑴ hammoc_runner_spawn with an ad-hoc source that takes over S by id.
    const spawnRes = await callTool(
      HAMMOC_RUNNER_SPAWN_TOOL,
      {
        source: `
          const s = await api.session({ id: ${JSON.stringify(SID)} });
          await s.prompt('drive');
          return 'handover-done';
        `,
      },
      SID,
    );
    expect(spawnRes.isError).toBeUndefined();
    expect(turnEnded).toBe(false); // returned while S's turn is still open
    seq.push('spawn-returned');
    const instanceId = spawnRes.structuredContent!.instanceId as string;

    // ⑴ hammoc_runner_wait on R — also returns immediately, watch stays live.
    const waitRes = await callTool(HAMMOC_RUNNER_WAIT_TOOL, { instanceIds: [instanceId] }, SID);
    expect(waitRes.isError).toBeUndefined();
    expect(waitRes.structuredContent!.firedImmediately).toBe(false);
    expect(turnEnded).toBe(false);
    seq.push('wait-returned');

    // ⑵ R reaches the load boundary and WAITS (contract ② drain) — it must
    //    not have acquired S while S's turn is open.
    const runner = registry.get(PROJECT, instanceId)!.runner!;
    expect(await waitFor(() => runner.events.includes(`session-load-waiting ${SID}`))).toBe(true);
    await sleep(120);
    expect(runner.events).not.toContain(`session-owned ${SID}`);
    expect(pushes).toHaveLength(0);

    // ⑵→⑶ S's turn ends (the ledger settle) → the wait releases → R acquires
    //      S, drives it to completion → ⑷ the state-persistence chokepoint
    //      fires the watch → the report lands on S's chain.
    seq.push('turn-ending');
    turnEnded = true;
    end();
    expect(await waitFor(() => pushes.length === 1)).toBe(true);
    expect(runner.state).toBe('completed');

    // Order across the whole chain (deadlock 0 — completed without timeouts).
    expect(seq).toEqual(['spawn-returned', 'wait-returned', 'turn-ending', 'report-pushed']);
    const waitIdx = runner.events.indexOf(`session-load-waiting ${SID}`);
    const ownIdx = runner.events.indexOf(`session-owned ${SID}`);
    expect(waitIdx).toBeGreaterThanOrEqual(0);
    expect(ownIdx).toBeGreaterThan(waitIdx);

    // The report is self-contained: pushed to S, COMPLETE, carrying the
    // instance's state and final value.
    expect(pushes[0].sessionId).toBe(SID);
    expect(pushes[0].workingDirectory).toBe(projectRoot);
    expect(pushes[0].note).toContain('[Runner watch report — COMPLETE]');
    expect(pushes[0].note).toContain(instanceId);
    expect(pushes[0].note).toContain('state: completed');
    expect(pushes[0].note).toContain('handover-done');

    // The session came back: R released S at completion (ledger empty again).
    expect(ledger.isOwned(SID)).toBe(false);
  });
});

describe('AC5 — 계약 ② 의 나머지 반쪽: 이미 소유된 세션은 즉시 실패, 대기 자체가 없다 (Task 4.2)', () => {
  it('a load of an owned session fails immediately (no load wait), error-pause settles the watch as a NOISY WAIT', { timeout: LONG }, async () => {
    const { ledger, registry, pushes, callTool } = harness;
    const SID_OWNED = 'ext-owned-s';
    ledger.own(SID_OWNED, {
      instanceId: 'other-tree-root',
      projectSlug: PROJECT,
      hooks: { pendingRequestId: () => undefined },
    });

    const spawnRes = await callTool(
      HAMMOC_RUNNER_SPAWN_TOOL,
      { source: `const s = await api.session({ id: ${JSON.stringify(SID_OWNED)} }); await s.prompt('x');` },
      'sess-observer',
    );
    expect(spawnRes.isError).toBeUndefined();
    const instanceId = spawnRes.structuredContent!.instanceId as string;
    const runner = registry.get(PROJECT, instanceId)!.runner!;

    // Immediate failure → uncaught → error-pause. NO waiting event ever fires:
    // the handover path is structurally cut, so there is nothing to deadlock.
    expect(await waitFor(() => runner.state === 'error-paused')).toBe(true);
    expect(runner.events.some((e) => e.startsWith('session-load-waiting'))).toBe(false);
    expect(runner.stateReason() ?? '').toContain('owned');

    // error-paused = settled (SM Decision 4): the watch fires AT REGISTRATION
    // as a noisy wait, naming the state — never silenced until the TTL.
    const waitRes = await callTool(HAMMOC_RUNNER_WAIT_TOOL, { instanceIds: [instanceId] }, 'sess-observer');
    expect(waitRes.isError).toBeUndefined();
    expect(waitRes.structuredContent!.firedImmediately).toBe(true);
    expect(await waitFor(() => pushes.length === 1)).toBe(true);
    expect(pushes[0].sessionId).toBe('sess-observer');
    expect(pushes[0].note).toContain('state: error-paused');
    expect(pushes[0].note).toContain('NOISY WAIT');
  });
});
