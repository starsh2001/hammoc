/**
 * RU-02 v2 verify12 신규-B: the server's shutdown (a signal, the in-app restart or update)
 * closes every resident engine — a runner's new-conversation turn still generating included,
 * which then ends without a result. That end is the process exiting, not the engine failing:
 *  - the Claude spawn leg fails the call as SCRIPT_RUNNER_SERVER_CLOSING, not as an engine
 *    error ("ended without a turn-ending result") — a turn that answered before the close
 *    still answers;
 *  - the host stops the run exactly as the restart's restore would leave it ("interrupted by
 *    process exit"), never delivers the failure to the script (a catch would freeze it into
 *    a recorded failure that replays forever), never resends, and the resume judges the turn.
 * (The run-error notice for that stop: runnerLimitResumeObserver.ru133v2.test.ts.)
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../handlers/websocket.js', () => ({
  claimRunnerTurn: vi.fn(),
  evictResidentEngine: vi.fn(async () => undefined),
  hydrateSessionBuffer: vi.fn(async () => {}),
  finalizeStream: vi.fn(async () => undefined),
  isSessionFreeForRunner: vi.fn(() => true),
  holdRunnerTurn: vi.fn(() => () => undefined),
  rekeyStream: vi.fn(),
  reportDroppedSteers: vi.fn(),
  spawnSessionTurn: vi.fn(),
  broadcastStreamChange: vi.fn(),
  createRunnerCanUseTool: vi.fn(() => undefined),
}));
vi.mock('../../projectService.js', () => ({
  projectService: {
    getEffectivePermissionMode: vi.fn(async () => 'default'),
    getEffectiveClaudeDefaults: vi.fn(async () => ({})),
    checkBmadProject: vi.fn(async () => false),
  },
}));
vi.mock('../../sessionService.js', () => ({
  sessionService: {
    getSessionsDir: () => '',
    getSessionIndexEntry: vi.fn(async () => null),
    updateSessionIndex: vi.fn(async () => {}),
  },
}));

import { spawnSessionTurn } from '../../../handlers/websocket.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from '../errors.js';
import { MockScriptEngine } from '../mockEngine.js';
import { ProductScriptEngine } from '../productEngine.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import type { EngineSendArgs, EngineTurnResult, RecoveryJudgment } from '../types.js';
import { makeRunner, TEST_PROJECT, useTempHammocHome } from './testUtils.js';

const home = useTempHammocHome();
const LONG = 60_000;

const spawnMock = spawnSessionTurn as ReturnType<typeof vi.fn>;
const makeEngine = () => new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });

beforeEach(() => {
  spawnMock.mockReset();
});

describe('Claude spawn leg — a turn the shutdown closed is no engine error', () => {
  it('ended result-less while the server closed: SERVER_CLOSING, not ENGINE_ERROR', async () => {
    spawnMock.mockResolvedValue({
      ok: true,
      sessionId: 'SP-closing',
      turn: { ended: Promise.resolve({ unfinished: true, serverClosing: true }), stop: vi.fn() },
    });
    await expect(
      makeEngine().send({ sessionId: null, prompt: 'grovespec next', promptUuid: 'u1', mode: 'normal' } as EngineSendArgs),
    ).rejects.toMatchObject({ code: SCRIPT_RUNNER_ERRORS.SERVER_CLOSING, message: expect.stringContaining('SP-closing') });
  });
});

describe('host — a turn the shutdown closed stops the run as the restart would', () => {
  /** Accepted, then closed by the shutdown, once; the resume's judge finds the turn interrupted. */
  class ClosedOnceEngine extends MockScriptEngine {
    readonly sent: EngineSendArgs[] = [];
    closedSession: string | null = null;
    judged = 0;
    override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
      this.sent.push(args);
      if (this.closedSession === null) {
        const sessionId = args.sessionId ?? (await this.createSession())!;
        this.closedSession = sessionId;
        await args.onAccepted?.(sessionId);
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.SERVER_CLOSING,
          `the server closed the engine of session ${sessionId} while shutting down, before the turn answered`,
        );
      }
      return super.send(args);
    }
    override async judge(): Promise<RecoveryJudgment> {
      this.judged++;
      return { verdict: 'interrupted', evidence: { transcriptFound: true, userRecordCount: 1, assistantInTurn: 1 } };
    }
  }

  it('the restart\'s stop, never delivered to the script, never resent; the resume continues the call', { timeout: LONG }, async () => {
    // The script catches: had the failure been delivered it would end "completed" with it,
    // and the recorded failure would replay on every resume.
    const src = `const s = await api.session();
try { return await s.prompt('grovespec next'); } catch (e) { return 'caught ' + e.code; }`;
    const engine = new ClosedOnceEngine();
    const { runner } = makeRunner('server-closing', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const out = await runner.start(src);
    expect(out).toEqual({ status: 'error-paused', reason: 'interrupted by process exit' });
    expect(engine.sent).toHaveLength(1);

    const resumed = await runner.resume();
    expect(resumed.status).toBe('completed');
    expect(resumed.status === 'completed' ? String(resumed.value) : '').not.toMatch(/^caught/);
    expect(engine.judged).toBe(1);
    expect(engine.sent).toHaveLength(2);
    expect(engine.sent[1]).toMatchObject({ mode: 'continue', sessionId: engine.closedSession });
  });
});
