/**
 * RU-14 9th-pass verdict fixes — regression suite
 * (docs/code-review/RU-14.verdict.9.md). Numbers reference that verdict.
 */
import { execSync } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const dirs = vi.hoisted(() => ({ sessions: '' }));
const resume = vi.hoisted(() => ({
  hooks: undefined as undefined | { onSessionIdResolved?: (sid: string) => void; onTextChunkReceived?: (c: { content: string }) => void },
  streamed: '',
  unfinished: false,
}));
vi.mock('../../../handlers/websocket.js', () => ({
  claimRunnerTurn: vi.fn(() => ({ stream: {}, emit: vi.fn() })),
  evictResidentEngine: vi.fn(async () => undefined),
  hydrateSessionBuffer: vi.fn(async () => {}),
  createRunnerCanUseTool: vi.fn(() => undefined), // 2026-10 approval wiring — inert here
  finalizeStream: vi.fn(async () => undefined),
  isSessionFreeForRunner: vi.fn(() => true),
  holdRunnerTurn: vi.fn(() => () => undefined),
  rekeyStream: vi.fn(),
  reportDroppedSteers: vi.fn(),
  spawnSessionTurn: vi.fn(),
  broadcastStreamChange: vi.fn(),
}));
vi.mock('../../../handlers/streamCallbacks.js', () => ({
  buildStreamCallbacks: vi.fn((_ctx: unknown, hooks: typeof resume.hooks) => {
    resume.hooks = hooks;
    return { callbacks: {} };
  }),
}));
vi.mock('../../chatService.js', () => ({
  ChatService: vi.fn(() => {
    const svc = {
      lastTurnUnfinished: false,
      sendMessageWithCallbacks: async (_prompt: string, _cb: unknown, opts: { resume: string }) => {
        resume.hooks?.onSessionIdResolved?.(opts.resume);
        resume.hooks?.onTextChunkReceived?.({ content: resume.streamed });
        svc.lastTurnUnfinished = resume.unfinished;
        return { content: resume.streamed, isError: false };
      },
    };
    return svc;
  }),
}));
// The resume leg resolves the Claude defaults from the index entry and writes
// the index on its way out (`finally`) — a missing function here throws
// synchronously there and replaces the turn's own outcome.
vi.mock('../../sessionService.js', () => ({
  sessionService: {
    getSessionsDir: () => dirs.sessions,
    getSessionIndexEntry: vi.fn(async () => null),
    updateSessionIndex: vi.fn(async () => {}),
  },
}));

import { MockScriptEngine } from '../mockEngine.js';
import { ProductScriptEngine } from '../productEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import type { EngineSendArgs, EngineTurnResult } from '../types.js';
import { makeRunner, TEST_PROJECT, useTempHammocHome } from './testUtils.js';

const home = useTempHammocHome();
const LONG = 60_000;

class CountingEngine extends MockScriptEngine {
  readonly sends = new Map<string, number>();
  override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
    this.sends.set(args.prompt, (this.sends.get(args.prompt) ?? 0) + 1);
    return super.send(args);
  }
}


// ------------------------------------------ #1 a resume turn must have ended

describe('9th #1 — a resume turn that did not end is not an answer', () => {
  const run = async (unfinished: boolean) => {
    // The interim reply of a turn holding for background work — its
    // transcript record ends like a final answer; only the stream knows.
    resume.streamed = 'started it in the background, will report back';
    resume.unfinished = unfinished;
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    return engine.send({ sessionId: 'S9', prompt: 'task9', promptUuid: 'u1', mode: 'normal' } as EngineSendArgs);
  };

  it('the stream ended without a turn-ending result → a defined engine error, nothing recorded as the answer', { timeout: LONG }, async () => {
    await expect(run(true)).rejects.toMatchObject({
      code: 'SCRIPT_RUNNER_ENGINE_ERROR',
      message: expect.stringContaining('resume turn on session S9 ended without a turn-ending result'),
    });
  });

  it('a turn that ended on its result answers with the streamed text', { timeout: LONG }, async () => {
    await expect(run(false)).resolves.toMatchObject({ response: 'started it in the background, will report back' });
  });
});

// ------------------------------------------ #2 every random/clock source the script reaches replays

describe('9th #2 — crypto and process clocks replay like Date/Math.random', () => {
  it('a UUID in a prompt text is the same after a pause — no divergence, no re-send', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const src = `
      const id = crypto.randomUUID();
      const bytes = Array.from(crypto.getRandomValues(new Uint8Array(6))).join(',');
      const s = await api.session(); await s.prompt('make ' + id); await s.prompt('then');
      return [id, bytes].join('|');`;
    const { runner } = makeRunner('det9', engine, { pauseAfterCompletedCalls: 1 });
    expect((await runner.start(src)).status).toBe('paused');
    const firstId = [...engine.sends.keys()].find((p) => p.startsWith('make '))!.slice(5);
    const { runner: again } = makeRunner('det9', engine, {});
    const out = await again.resume(src);
    expect(out.status).toBe('completed');
    // Story 54.4 (SM Decision 4/8): process.hrtime/uptime are gone with
    // process — the crypto sources keep the replay guarantee.
    const [id, bytes] = (out.status === 'completed' ? (out.value as string) : '').split('|');
    expect(id).toBe(firstId);
    expect(bytes.split(',')).toHaveLength(6);
    expect(engine.sends.get(`make ${firstId}`)).toBe(1);
    expect(again.events.some((e) => e.startsWith('path-diverged'))).toBe(false);
  });
});

// ------------------------------------------ #3 an unreadable meta keeps its locks

describe('9th #3 — a member whose meta cannot be read keeps its locks through a restore', () => {
  it('the lock survives the failed read and the next restore', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const engine = new CountingEngine();
    const ledger = new SessionOwnershipLedger();
    const src = `const s = await api.session(); await s.prompt('a'); await s.prompt('b'); return 1;`;
    const { descriptor, runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ownershipLedger: ledger, pauseAfterCompletedCalls: 1 } });
    expect((await runner.start(src)).status).toBe('paused');
    const sid = runner.events.find((e) => e.startsWith('session-owned '))!.split(' ')[1];
    const metaPath = join(home(), '.hammoc', 'script-runner', TEST_PROJECT, descriptor.instanceId, 'meta.json');
    const { readFileSync } = await import('node:fs');
    const meta = readFileSync(metaPath, 'utf8');
    writeFileSync(metaPath, '{ torn', 'utf8');
    const ledger2 = new SessionOwnershipLedger();
    const r2 = new ScriptRunnerRegistry();
    r2.restore(TEST_PROJECT, ledger2);
    expect(r2.restoreFailures(TEST_PROJECT).some((f) => f.instanceId === descriptor.instanceId)).toBe(true);
    expect(ledger2.isOwned(sid)).toBe(true);
    writeFileSync(metaPath, meta, 'utf8');
    const ledger3 = new SessionOwnershipLedger();
    new ScriptRunnerRegistry().restore(TEST_PROJECT, ledger3);
    expect(ledger3.ownerOf(sid)?.memberInstanceId).toBe(descriptor.instanceId);
  });

  it('a directory WITHOUT a meta is no instance — its leftover lock is pruned', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const ledger = new SessionOwnershipLedger();
    const src = `const s = await api.session(); await s.prompt('a'); await s.prompt('b'); return 1;`;
    const { descriptor, runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine: new CountingEngine(), runnerOptions: { ownershipLedger: ledger, pauseAfterCompletedCalls: 1 } });
    expect((await runner.start(src)).status).toBe('paused');
    const sid = runner.events.find((e) => e.startsWith('session-owned '))!.split(' ')[1];
    const dir = join(home(), '.hammoc', 'script-runner', TEST_PROJECT, descriptor.instanceId);
    const { rmSync } = await import('node:fs');
    for (const f of readdirSync(dir)) rmSync(join(dir, f), { recursive: true, force: true });
    const ledger2 = new SessionOwnershipLedger();
    new ScriptRunnerRegistry().restore(TEST_PROJECT, ledger2);
    expect(ledger2.isOwned(sid)).toBe(false);
  });
});

// ------------------------------------------ verify: recorded random bytes are budgeted

describe('9th verify — recorded random bytes have a per-instance budget', () => {
  it('a loop drawing random bytes without bound is a budget kill, not an unbounded checkpoint', { timeout: LONG }, async () => {
    const { runner } = makeRunner('bytes9', new CountingEngine(), {});
    const out = await runner.start(`for (;;) crypto.getRandomValues(new Uint8Array(65536));`);
    expect(out.status).toBe('error-paused');
    expect(out.status === 'error-paused' ? out.reason : '').toMatch(/random bytes/);
  });

  it('the budget counts what earlier runs recorded — resuming does not grant a fresh one', { timeout: LONG }, async () => {
    const draw = (n: number, tail: string) => `for (let i = 0; i < ${n}; i++) crypto.getRandomValues(new Uint8Array(65536)); ${tail}`;
    const { runner } = makeRunner('bytes9b', new CountingEngine(), {});
    // 10 × 64 KiB = 640 KiB — under the budget; then 10 more on resume.
    expect((await runner.start(draw(10, `throw new Error('stop');`))).status).toBe('error-paused');
    const out = await runner.resume(draw(20, `return 1;`));
    expect(out.status).toBe('error-paused');
    expect(out.status === 'error-paused' ? out.reason : '').toMatch(/random bytes/);
  });
});

// ------------------------------------------ #5 regular files only

describe('9th #5 — readProjectFile reads regular files only', () => {
  it.skipIf(process.platform === 'win32')('a FIFO is refused instead of blocking the server', { timeout: LONG }, async () => {
    mkdirSync(join(home(), 'proj'), { recursive: true });
    execSync(`mkfifo ${JSON.stringify(join(home(), 'proj', 'pipe'))}`);
    const { runner } = makeRunner('fifo9', new CountingEngine(), { projectRoot: join(home(), 'proj') });
    const out = await runner.start(`try { await api.readProjectFile('pipe'); return 'read'; } catch (e) { return e.code; }`);
    expect(out.status === 'completed' ? out.value : out).toBe('SCRIPT_RUNNER_PROJECT_FILE_READ_FAILED');
  });
});

// ------------------------------------------ incident 2026-10-09: the engine died during a spawned turn

describe('a spawned turn whose engine died is not an answer — and says why (incident 2026-10-09)', () => {
  const send = async (sessionId: string) => {
    const websocket = await import('../../../handlers/websocket.js');
    (websocket.spawnSessionTurn as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      sessionId,
      turn: { ended: Promise.resolve({ unfinished: true }), stop: vi.fn() },
    });
    dirs.sessions = home();
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    return engine.send({ sessionId: null, prompt: 'go', promptUuid: 'u1', mode: 'normal' } as EngineSendArgs);
  };

  it("the failure carries the engine's own error, recorded at the turn's end", { timeout: LONG }, async () => {
    const { recordTurnOutcome } = await import('../../../utils/sessionTurnLedger.js');
    recordTurnOutcome({
      sessionId: 'SP-crash',
      outcome: 'error',
      endedAt: Date.now(),
      errorSummary: 'Claude Code process exited with code 3221226505',
      unfinished: true,
    });
    await expect(send('SP-crash')).rejects.toMatchObject({
      code: 'SCRIPT_RUNNER_ENGINE_ERROR',
      message: expect.stringMatching(/without a turn-ending result.*exited with code 3221226505/),
    });
  });

  it('a turn that ended on an API error keeps that notice — the limit auto-resume reads it', { timeout: LONG }, async () => {
    const limit = "You've hit your session limit · resets 4:30am (Asia/Seoul)";
    writeFileSync(
      join(home(), 'SP-limit.jsonl'),
      [
        { type: 'user', message: { role: 'user', content: 'go' } },
        {
          type: 'assistant',
          isApiErrorMessage: true,
          message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: limit }], stop_reason: 'stop_sequence' },
        },
      ].map((l) => JSON.stringify(l)).join('\n') + '\n',
      'utf8',
    );
    await expect(send('SP-limit')).rejects.toMatchObject({
      message: `spawned turn ended in an API error: ${limit}`,
    });
  });
});
