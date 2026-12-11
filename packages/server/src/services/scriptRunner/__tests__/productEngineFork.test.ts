/**
 * Story 61.12 — the product adapter's fork (the screen's chat:send fork on
 * the spawn leg):
 *  - forkSession defers (null) and refuses a CLI-transmission project;
 *  - the first send carries the origin and fork point to spawnSessionTurn's
 *    fork leg with the spawn leg's runner marks;
 *  - an unknown fork point is refused BEFORE anything is sent (the engine
 *    refuses it only as a generic resume error — Task 1);
 *  - the origin is held while the fork copies it, released once the new id
 *    surfaced; a busy origin is waited out;
 *  - an id that never surfaces is delivery-unknown, never a resendable error.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const order = vi.hoisted(() => [] as string[]);
const free = vi.hoisted(() => ({ answers: [] as boolean[] }));
const sessionsDir = vi.hoisted(() => ({ dir: '' }));
const engineMode = vi.hoisted(() => ({ mode: 'sdk' as 'sdk' | 'cli' }));
vi.mock('../../../handlers/websocket.js', () => ({
  claimRunnerTurn: vi.fn(),
  evictResidentEngine: vi.fn(async () => undefined),
  hydrateSessionBuffer: vi.fn(async () => {}),
  finalizeStream: vi.fn(async () => undefined),
  isSessionFreeForRunner: vi.fn(() => (free.answers.length > 0 ? free.answers.shift()! : true)),
  holdRunnerTurn: vi.fn((sid: string) => {
    order.push(`hold:${sid}`);
    return () => order.push(`release:${sid}`);
  }),
  rekeyStream: vi.fn(),
  reportDroppedSteers: vi.fn(),
  spawnSessionTurn: vi.fn(async () => {
    order.push('spawn');
    return { ok: false, kind: 'engine-error', message: 'stand-in' };
  }),
  broadcastStreamChange: vi.fn(),
  createRunnerCanUseTool: vi.fn(() => undefined),
}));
vi.mock('../../../handlers/streamCallbacks.js', () => ({ buildStreamCallbacks: vi.fn() }));
vi.mock('../../chatService.js', () => ({ ChatService: vi.fn() }));
vi.mock('../../chatEngineFactory.js', () => ({ createChatEngine: vi.fn() }));
vi.mock('../../projectService.js', () => ({
  projectService: {
    getEffectiveEngineMode: vi.fn(async () => engineMode.mode),
    getEffectivePermissionMode: vi.fn(async () => 'default'),
  },
}));
vi.mock('../../sessionService.js', () => ({
  sessionService: { getSessionsDir: () => sessionsDir.dir },
}));

import { spawnSessionTurn } from '../../../handlers/websocket.js';
import { SCRIPT_RUNNER_ERRORS } from '../errors.js';
import { ProductScriptEngine } from '../productEngine.js';
import type { EngineSendArgs } from '../types.js';

const ORIGIN = 'origin-1';
const REPLY = 'a1111111-1111-4111-8111-111111111111';
const QUESTION = 'u2222222-2222-4222-8222-222222222222';

function engine(): ProductScriptEngine {
  return new ProductScriptEngine({ projectSlug: 'p', workingDirectory: '/work', model: 'm1' });
}

function forkSend(at?: string, extra: Partial<EngineSendArgs> = {}): EngineSendArgs {
  return {
    sessionId: null,
    prompt: 'go',
    promptUuid: 'pu',
    mode: 'normal',
    fork: { originSessionId: ORIGIN, ...(at !== undefined ? { atMessageUuid: at } : {}) },
    ...extra,
  } as EngineSendArgs;
}

beforeEach(() => {
  order.length = 0;
  free.answers = [];
  engineMode.mode = 'sdk';
  vi.mocked(spawnSessionTurn).mockClear();
  sessionsDir.dir = mkdtempSync(join(tmpdir(), 'hs-fork-adapter-'));
  mkdirSync(sessionsDir.dir, { recursive: true });
  writeFileSync(
    join(sessionsDir.dir, `${ORIGIN}.jsonl`),
    [
      { type: 'user', uuid: QUESTION, parentUuid: null, timestamp: 't', message: { role: 'user', content: 'q' } },
      { type: 'assistant', uuid: REPLY, parentUuid: QUESTION, timestamp: 't', message: { role: 'assistant', content: [{ type: 'text', text: 'a' }] } },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
    'utf8',
  );
});

afterEach(() => rmSync(sessionsDir.dir, { recursive: true, force: true }));

describe('forkSession', () => {
  it('defers the fork to the first prompt', async () => {
    await expect(engine().forkSession(ORIGIN, { atMessageUuid: REPLY })).resolves.toBeNull();
  });

  it('refuses a project whose turns go over the CLI', async () => {
    engineMode.mode = 'cli';
    await expect(engine().forkSession(ORIGIN)).rejects.toMatchObject({ code: SCRIPT_RUNNER_ERRORS.FORK_UNSUPPORTED });
  });
});

describe('the fork first send', () => {
  it("rides spawnSessionTurn's fork leg with the point and the spawn leg's runner marks", async () => {
    await expect(engine().send(forkSend(REPLY, { runLevel: 'auto' }))).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.ENGINE_ERROR,
    });
    expect(vi.mocked(spawnSessionTurn).mock.calls[0][0]).toMatchObject({
      prompt: 'go',
      workingDirectory: '/work',
      projectSlug: 'p',
      runnerTurn: true,
      permissionMode: 'auto',
      denyApprovals: true,
      model: 'm1',
      fork: { sourceSessionId: ORIGIN, atMessageUuid: REPLY },
    });
  });

  it('a HEAD fork carries no point', async () => {
    await engine().send(forkSend()).catch(() => undefined);
    expect(vi.mocked(spawnSessionTurn).mock.calls[0][0].fork).toEqual({ sourceSessionId: ORIGIN });
  });

  it('holds the origin while the fork copies it, released once spawn returns', async () => {
    await engine().send(forkSend(REPLY)).catch(() => undefined);
    expect(order).toEqual([`hold:${ORIGIN}`, 'spawn', `release:${ORIGIN}`]);
  });

  it('waits out a busy origin before holding it', async () => {
    free.answers = [false, true];
    await engine().send(forkSend(REPLY)).catch(() => undefined);
    expect(order).toEqual([`hold:${ORIGIN}`, 'spawn', `release:${ORIGIN}`]);
  });

  it('a host abort while waiting for the origin sends nothing', async () => {
    free.answers = [false, false, false];
    const abort = new AbortController();
    abort.abort();
    await expect(engine().send(forkSend(REPLY, { abortSignal: abort.signal }))).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.ENGINE_ERROR,
    });
    expect(spawnSessionTurn).not.toHaveBeenCalled();
    expect(order).toEqual([]);
  });

  for (const [label, at] of [
    ['a message the origin does not hold', 'a9999999-9999-4999-8999-999999999999'],
    ["a person's message (not an assistant reply)", QUESTION],
  ] as const) {
    it(`refuses ${label} before sending anything (INVALID_STATE)`, async () => {
      await expect(engine().send(forkSend(at))).rejects.toMatchObject({ code: SCRIPT_RUNNER_ERRORS.INVALID_STATE });
      expect(spawnSessionTurn).not.toHaveBeenCalled();
      expect(order).toEqual([]);
    });
  }

  it('refuses when the project switched to the CLI since the fork opened', async () => {
    engineMode.mode = 'cli';
    await expect(engine().send(forkSend(REPLY))).rejects.toMatchObject({ code: SCRIPT_RUNNER_ERRORS.FORK_UNSUPPORTED });
    expect(spawnSessionTurn).not.toHaveBeenCalled();
  });

  it('an id that never surfaced is delivery-unknown (never auto-resent)', async () => {
    vi.mocked(spawnSessionTurn).mockImplementationOnce(async () => ({ ok: false, kind: 'id-timeout' }));
    const err = await engine().send(forkSend(REPLY)).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: SCRIPT_RUNNER_ERRORS.ENGINE_DELIVERY_UNKNOWN });
    expect(String((err as Error).message)).toContain('RESUMING WILL FORK AND SEND THIS PROMPT AGAIN');
    expect(order).toEqual([`hold:${ORIGIN}`, `release:${ORIGIN}`]);
  });

  it('a non-fork spawn is unchanged — no fork, no origin hold', async () => {
    await engine().send({ sessionId: null, prompt: 'new', promptUuid: 'pu', mode: 'normal' } as EngineSendArgs).catch(() => undefined);
    expect(vi.mocked(spawnSessionTurn).mock.calls[0][0]).not.toHaveProperty('fork');
    expect(order).toEqual(['spawn']);
  });
});
