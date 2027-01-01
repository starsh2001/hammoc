/**
 * Runner turns in shared sessions (2026-10-05):
 *  - a resume turn evicts the session's resident engine after claiming the
 *    stream and before its own engine writes — a resident engine kept in
 *    memory would answer the next chat send from a stale conversation and
 *    fork the transcript;
 *  - every runner turn's stream is marked as a runner turn (a viewer's
 *    permission-mode change never reaches its live engine) — the resume leg's
 *    claim primitive marks it (pinned in the websocket ownership suite), the
 *    spawn leg asks for it;
 *  - Story 58.2: an unattended instance's flag reaches both legs — the spawn
 *    leg hands it to spawnSessionTurn, the resume leg sets it on the claimed
 *    stream; an unflagged send carries no flag;
 *  - a resume turn carries the session's own Hammoc MCP binding — the spawn
 *    leg gets it from handleChatSend, so without it a script's second prompt
 *    lost the `hammoc_*` tools its first turn had;
 *  - ISSUE-145: a resume turn hands the engine the parked-wait probe over its
 *    claimed stream — the spawn leg gets it from handleChatSend, so without it
 *    a question parked after background work was settled as a deny at the
 *    engine's 2h hold expiry;
 *  - RU-14.3 v2: the spawn leg names Claude (#1), the resume leg carries the
 *    chat send's Claude settings (#2), a setup failure after the claim
 *    still ends the claimed stream (#6), and an unattended resume turn's
 *    engine is created without the shell tools (#10).
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const order = vi.hoisted(() => [] as string[]);
const streams = vi.hoisted(() => [] as Array<{
  runnerTurn?: boolean;
  unattended?: boolean;
  pendingPermissions: Map<string, unknown>;
}>);
const sentOptions = vi.hoisted(() => [] as Array<{ resume: string; hammocMcp?: { url: string; token: string }; disallowedTools?: string[] }>);
const humanWaitProbes = vi.hoisted(() => [] as Array<(() => boolean) | undefined>);
vi.mock('../../../handlers/websocket.js', () => ({
  claimRunnerTurn: vi.fn(() => {
    order.push('claim');
    const stream = { pendingPermissions: new Map<string, unknown>() };
    streams.push(stream);
    return { stream, emit: vi.fn() };
  }),
  evictResidentEngine: vi.fn(async () => {
    order.push('evict');
  }),
  hydrateSessionBuffer: vi.fn(async () => {}),
  createRunnerCanUseTool: vi.fn(() => undefined),
  finalizeStream: vi.fn(async () => undefined),
  isSessionFreeForRunner: vi.fn(() => true),
  holdRunnerTurn: vi.fn(() => () => undefined),
  rekeyStream: vi.fn(),
  reportDroppedSteers: vi.fn(),
  spawnSessionTurn: vi.fn(async () => ({ ok: false, kind: 'refused' })),
  stopRunningStream: vi.fn(() => true),
  broadcastStreamChange: vi.fn(),
  UNATTENDED_DISALLOWED_TOOLS: ['Bash', 'PowerShell'],
}));
const hooks = vi.hoisted(() => ({
  current: undefined as undefined | {
    onSessionIdResolved?: (sid: string) => void;
    onTextChunkReceived?: (chunk: { content: string; messageId?: string }) => void;
  },
}));
vi.mock('../../../handlers/streamCallbacks.js', () => ({
  buildStreamCallbacks: vi.fn((_ctx: unknown, h: typeof hooks.current) => {
    hooks.current = h;
    return { callbacks: {} };
  }),
}));
vi.mock('../../chatService.js', () => ({
  ChatService: vi.fn(() => ({
    lastTurnUnfinished: false,
    sendMessageWithCallbacks: async (
      _prompt: string,
      _cb: unknown,
      opts: (typeof sentOptions)[number],
      ...rest: unknown[]
    ) => {
      order.push('send');
      sentOptions.push(opts);
      // The ChatEngine slot after canUseTool + 8 others: humanWaitSource.
      humanWaitProbes.push(rest[9] as (() => boolean) | undefined);
      hooks.current?.onSessionIdResolved?.(opts.resume);
      return { content: 'answer', isError: false };
    },
  })),
}));

import { claimRunnerTurn, evictResidentEngine, finalizeStream, spawnSessionTurn, stopRunningStream } from '../../../handlers/websocket.js';
import { ChatService } from '../../chatService.js';
import { hammocMcpEndpointUrl } from '../../hammocMcpService.js';
import { mcpSessionRegistry } from '../../../utils/mcpSessionRegistry.js';
import { preferencesService } from '../../preferencesService.js';
import { projectService } from '../../projectService.js';
import { sessionService } from '../../sessionService.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from '../errors.js';
import { ProductScriptEngine } from '../productEngine.js';
import { harvestLatestTurn } from '../transcriptJudge.js';
import type { EngineSendArgs } from '../types.js';
import { TEST_PROJECT, useTempHammocHome } from './testUtils.js';

const home = useTempHammocHome();

describe('runner turns in a shared session', () => {
  it('a resume turn claims the session, evicts the resident engine, then writes', async () => {
    order.length = 0;
    streams.length = 0;
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    // The stand-in turn streams no answer — only the order before it matters.
    await engine.send({ sessionId: 'S1', prompt: 'next', promptUuid: 'u1', mode: 'normal' } as EngineSendArgs).catch(() => undefined);
    expect(order).toEqual(['claim', 'evict', 'send']);
    expect(streams).toHaveLength(1);
  });

  // RU-01.2.1 v2 verify49 신규-A: no chat:send resolves this leg's engine, so the claimed stream
  // names Claude itself — before the history load, whose late delivery to a screen that joined
  // meanwhile (and every join answer) carries the stream's engine.
  it('a Claude resume turn names its engine on the claimed stream before the history loads', async () => {
    streams.length = 0;
    const { hydrateSessionBuffer } = await import('../../../handlers/websocket.js');
    let providerAtHydration: unknown = 'not loaded';
    vi.mocked(hydrateSessionBuffer).mockImplementationOnce(async () => {
      providerAtHydration = (streams[0] as { provider?: string }).provider;
    });
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await engine.send({ sessionId: 'S-provider', prompt: 'next', promptUuid: 'u-provider', mode: 'normal' } as EngineSendArgs).catch(() => undefined);
    expect(providerAtHydration).toBe('claude');
  });

  it("a resume turn carries the session's own Hammoc MCP binding", async () => {
    sentOptions.length = 0;
    const context = { projectSlug: TEST_PROJECT, projectPath: home() };
    // The spawn turn's token — the resume turn must reuse it, not mint a rival.
    const spawnToken = mcpSessionRegistry.issueForSession('S-mcp', context);
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await engine.send({ sessionId: 'S-mcp', prompt: 'next', promptUuid: 'u7', mode: 'normal' } as EngineSendArgs).catch(() => undefined);
    expect(sentOptions[0].hammocMcp).toEqual({ url: hammocMcpEndpointUrl(), token: spawnToken });
    expect(mcpSessionRegistry.resolve(spawnToken)).toEqual({ sessionId: 'S-mcp', ...context });
  });

  it('a resume turn lets a parked question defer the hold expiry (ISSUE-145)', async () => {
    streams.length = 0;
    humanWaitProbes.length = 0;
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await engine.send({ sessionId: 'S-ask', prompt: 'next', promptUuid: 'u11', mode: 'normal' } as EngineSendArgs).catch(() => undefined);
    const probe = humanWaitProbes[0];
    expect(probe).toBeTypeOf('function');
    expect(probe!()).toBe(false);
    streams[0].pendingPermissions.set('toolu_ask', { interactionType: 'question' });
    expect(probe!()).toBe(true);
  });

  // RU-15.2 v2 verify24 신규-A: the turn-start event says whose turn it is, so a watching
  // screen never reads it from a task summary taken before the turn.
  it("a resume turn's user:message carries the runner mark", async () => {
    const emit = vi.fn();
    vi.mocked(claimRunnerTurn).mockImplementationOnce(() => {
      const stream = { pendingPermissions: new Map<string, unknown>(), runnerTurn: true };
      streams.push(stream);
      return { stream, emit } as unknown as ReturnType<typeof claimRunnerTurn>;
    });
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await engine.send({ sessionId: 'S-mark', prompt: 're-ask', promptUuid: 'u-mark', mode: 'normal' } as EngineSendArgs).catch(() => undefined);
    expect(emit).toHaveBeenCalledWith('user:message', expect.objectContaining({ content: 're-ask', sessionId: 'S-mark', runnerTurn: true }));
  });

  it('a spawn turn asks for a runner-marked stream', async () => {
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await expect(engine.send({ prompt: 'first', promptUuid: 'u2', mode: 'normal' } as EngineSendArgs)).rejects.toThrow();
    expect(vi.mocked(spawnSessionTurn).mock.calls[0][0]).toMatchObject({ runnerTurn: true });
  });
});

describe('Story 58.2 — the unattended flag reaches both legs', () => {
  it('spawn leg: passed to spawnSessionTurn only when set', async () => {
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    vi.mocked(spawnSessionTurn).mockClear();
    await expect(engine.send({ prompt: 'q', promptUuid: 'u3', mode: 'normal', unattended: true } as EngineSendArgs)).rejects.toThrow();
    expect(vi.mocked(spawnSessionTurn).mock.calls[0][0]).toMatchObject({ unattended: true });
    await expect(engine.send({ prompt: 'q', promptUuid: 'u4', mode: 'normal' } as EngineSendArgs)).rejects.toThrow();
    expect(vi.mocked(spawnSessionTurn).mock.calls[1][0]).not.toHaveProperty('unattended');
  });

  it('resume leg: set on the claimed stream (false when absent)', async () => {
    streams.length = 0;
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await engine.send({ sessionId: 'S2', prompt: 'n', promptUuid: 'u5', mode: 'normal', unattended: true } as EngineSendArgs).catch(() => undefined);
    await engine.send({ sessionId: 'S3', prompt: 'n', promptUuid: 'u6', mode: 'normal' } as EngineSendArgs).catch(() => undefined);
    expect(streams.map((s) => s.unattended)).toEqual([true, false]);
  });

  // RU-14.3 v2 #10: the query session's read-only promise does not rest on plan alone —
  // plan lets an allow-rule Bash command run with no approval callback.
  it('resume leg: an unattended turn\'s engine is created without the shell tools; an unflagged one keeps them', async () => {
    sentOptions.length = 0;
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await engine.send({ sessionId: 'S-q1', prompt: 'n', promptUuid: 'u-q1', mode: 'normal', unattended: true } as EngineSendArgs).catch(() => undefined);
    await engine.send({ sessionId: 'S-q2', prompt: 'n', promptUuid: 'u-q2', mode: 'normal' } as EngineSendArgs).catch(() => undefined);
    expect(sentOptions[0].disallowedTools).toEqual(['Bash', 'PowerShell']);
    expect(sentOptions[1]).not.toHaveProperty('disallowedTools');
  });
});

describe('run level — the run never waits for an approval', () => {
  it('an unpinned resume turn runs at the run level and denies approvals instead of parking', async () => {
    streams.length = 0;
    vi.mocked(ChatService).mockClear();
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await engine
      .send({ sessionId: 'S-lvl', prompt: 'next', promptUuid: 'u8', mode: 'normal', runLevel: 'bypassPermissions' } as EngineSendArgs)
      .catch(() => undefined);
    expect(vi.mocked(ChatService).mock.calls[0][0]).toMatchObject({ permissionMode: 'bypassPermissions' });
    expect(streams[0]).toMatchObject({ denyApprovals: true });
  });

  it("a session the script pinned keeps its own mode and its approvals park (the author's choice)", async () => {
    streams.length = 0;
    vi.mocked(ChatService).mockClear();
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await engine
      .send({ sessionId: 'S-pin', prompt: 'next', promptUuid: 'u9', mode: 'normal', runLevel: 'auto', permissionMode: 'default' } as EngineSendArgs)
      .catch(() => undefined);
    expect(vi.mocked(ChatService).mock.calls[0][0]).toMatchObject({ permissionMode: 'default' });
    expect(streams[0]).toMatchObject({ denyApprovals: false });
  });

  it('a spawn turn asks for the run level and the no-wait flag', async () => {
    vi.mocked(spawnSessionTurn).mockClear();
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await expect(engine.send({ prompt: 'first', promptUuid: 'u10', mode: 'normal', runLevel: 'auto' } as EngineSendArgs)).rejects.toThrow();
    expect(vi.mocked(spawnSessionTurn).mock.calls[0][0]).toMatchObject({ permissionMode: 'auto', denyApprovals: true });
  });
});

describe('RU-14.3 v2 #1 — the Claude spawn leg names its engine', () => {
  it("a new session asks for Claude — the project's default engine may be Codex", async () => {
    vi.mocked(spawnSessionTurn).mockClear();
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await expect(engine.send({ prompt: 'first', promptUuid: 'u12', mode: 'normal' } as EngineSendArgs)).rejects.toThrow();
    expect(vi.mocked(spawnSessionTurn).mock.calls[0][0]).toMatchObject({ provider: 'claude' });
  });

  it('a fork carries no provider — it follows its (Claude) origin', async () => {
    vi.mocked(spawnSessionTurn).mockClear();
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await expect(
      engine.send({ prompt: 'branch', promptUuid: 'u13', mode: 'normal', fork: { originSessionId: 'S-origin' } } as EngineSendArgs),
    ).rejects.toThrow();
    const call = vi.mocked(spawnSessionTurn).mock.calls[0][0];
    expect(call).toMatchObject({ fork: { sourceSessionId: 'S-origin' } });
    expect(call).not.toHaveProperty('provider');
  });
});

describe('RU-14.3 v2 #2 — the resume leg takes the Claude settings a chat send takes', () => {
  async function resumeWith(sessionId: string, opts: { model?: string } = {}) {
    sentOptions.length = 0;
    vi.mocked(ChatService).mockClear();
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home(), ...opts });
    await engine.send({ sessionId, prompt: 'next', promptUuid: `u-${sessionId}`, mode: 'normal' } as EngineSendArgs).catch(() => undefined);
    return { ctor: vi.mocked(ChatService).mock.calls[0][0], options: sentOptions[0] as unknown as Record<string, unknown> };
  }

  it("the project's model / effort and the preferences' auto-compaction reach the engine", async () => {
    const defaults = vi.spyOn(projectService, 'getEffectiveClaudeDefaults').mockResolvedValue({ model: 'claude-opus-5-5', effort: 'high' });
    const real = await preferencesService.getEffectivePreferences();
    const prefs = vi.spyOn(preferencesService, 'getEffectivePreferences').mockResolvedValue({ ...real, autoCompactEnabled: false });
    try {
      const { ctor, options } = await resumeWith('S-settings');
      expect(ctor).toMatchObject({ autoCompactEnabled: false });
      expect(options).toMatchObject({ resume: 'S-settings', model: 'claude-opus-5-5', effort: 'high' });
    } finally {
      defaults.mockRestore();
      prefs.mockRestore();
    }
  });

  it("the conversation's recorded pick wins over the project; an explicit engine model wins over both", async () => {
    const defaults = vi.spyOn(projectService, 'getEffectiveClaudeDefaults').mockResolvedValue({ model: 'claude-opus-5-5', effort: 'high' });
    const recorded = vi
      .spyOn(sessionService, 'getSessionIndexEntry')
      .mockResolvedValue({ sessionId: 'S-picked', claudeModel: 'claude-sonnet-5-5', claudeEffort: 'low' } as Awaited<ReturnType<typeof sessionService.getSessionIndexEntry>>);
    try {
      expect((await resumeWith('S-picked')).options).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'low' });
      expect((await resumeWith('S-picked', { model: 'claude-haiku-5-5' })).options).toMatchObject({ model: 'claude-haiku-5-5', effort: 'low' });
    } finally {
      defaults.mockRestore();
      recorded.mockRestore();
    }
  });
});

// RU-01.2.1 v2 verify54 (#58): the runner's resume leg says on its turn-start signal whether the
// turn runs on a model picked for the conversation, like the chat-send funnel — without it a
// screen set back to "Default" took the turn's reported (recorded) model as Default's name.
describe('RU-01.2.1 v2 verify54 — the Claude resume leg says whether its turn runs on a picked model', () => {
  async function signalOf(sessionId: string, opts: { model?: string } = {}) {
    const emit = vi.fn();
    vi.mocked(claimRunnerTurn).mockImplementationOnce(() => {
      const stream = { pendingPermissions: new Map<string, unknown>(), runnerTurn: true };
      streams.push(stream);
      return { stream, emit } as unknown as ReturnType<typeof claimRunnerTurn>;
    });
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home(), ...opts });
    await engine.send({ sessionId, prompt: 'next', promptUuid: `u-${sessionId}`, mode: 'normal' } as EngineSendArgs).catch(() => undefined);
    return emit.mock.calls.find(([event]) => event === 'user:message')?.[1] as Record<string, unknown> | undefined;
  }

  it('a conversation with a recorded model: the turn runs on that pick', async () => {
    const defaults = vi.spyOn(projectService, 'getEffectiveClaudeDefaults').mockResolvedValue({ model: 'claude-opus-5-5', effort: 'high' });
    const recorded = vi
      .spyOn(sessionService, 'getSessionIndexEntry')
      .mockResolvedValue({ sessionId: 'S-rec', claudeModel: 'claude-sonnet-5-5' } as Awaited<ReturnType<typeof sessionService.getSessionIndexEntry>>);
    try {
      expect(await signalOf('S-rec')).toMatchObject({ sessionId: 'S-rec', runnerTurn: true, modelPicked: true });
    } finally {
      defaults.mockRestore();
      recorded.mockRestore();
    }
  });

  it('no recorded model and no instance model: the turn follows the default chain', async () => {
    const defaults = vi.spyOn(projectService, 'getEffectiveClaudeDefaults').mockResolvedValue({ model: 'claude-opus-5-5', effort: 'high' });
    const recorded = vi
      .spyOn(sessionService, 'getSessionIndexEntry')
      .mockResolvedValue({ sessionId: 'S-none', claudeEffort: 'low' } as Awaited<ReturnType<typeof sessionService.getSessionIndexEntry>>);
    try {
      expect(await signalOf('S-none')).toMatchObject({ sessionId: 'S-none', modelPicked: false });
    } finally {
      defaults.mockRestore();
      recorded.mockRestore();
    }
  });

  it("an instance's engine model is a pick", async () => {
    const recorded = vi.spyOn(sessionService, 'getSessionIndexEntry').mockResolvedValue(null);
    try {
      expect(await signalOf('S-inst', { model: 'claude-haiku-5-5' })).toMatchObject({ sessionId: 'S-inst', modelPicked: true });
    } finally {
      recorded.mockRestore();
    }
  });
});

describe('RU-14.3 v2 #6 — a setup failure after the claim still ends the claimed stream', () => {
  it('an eviction that fails ends the stream instead of leaving the session busy', async () => {
    streams.length = 0;
    vi.mocked(finalizeStream).mockClear();
    vi.mocked(evictResidentEngine).mockRejectedValueOnce(new Error('resident engine close failed'));
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await expect(
      engine.send({ sessionId: 'S-evict-fail', prompt: 'next', promptUuid: 'u14', mode: 'normal' } as EngineSendArgs),
    ).rejects.toThrow('resident engine close failed');
    expect(vi.mocked(finalizeStream)).toHaveBeenCalledWith('S-evict-fail', 'en', streams[0], expect.objectContaining({ success: false }));
  });
});

describe('RU-09.1.1 v2 #45 — the Claude resume leg tells the turn-end ledger how the turn ended', () => {
  it('an answer is a success, on the turn\'s own abort signal', async () => {
    vi.mocked(finalizeStream).mockClear();
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await engine.send({ sessionId: 'S-turn-end', prompt: 'next', promptUuid: 'u-turn-end', mode: 'normal' } as EngineSendArgs).catch(() => undefined);
    expect(vi.mocked(finalizeStream)).toHaveBeenCalledWith('S-turn-end', 'en', expect.anything(), { success: true, signal: expect.any(AbortSignal) });
  });
});

describe("RU-14.3 v2 #12 — a host stop of a Claude resume turn takes the conversation's Stop path", () => {
  // Every way the host cuts a running turn: the run's end / an error pause (no reason) and
  // a session release (SESSION_RELEASED).
  const released = new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.SESSION_RELEASED, 'session released while this prompt ran');
  it.each([
    ['the run ends', undefined],
    ['the session is released', released],
  ])('%s: the claimed stream is stopped (Stop path — an interrupt, so the ledger reads it as stopped), the turn is not aborted outright', async (_label, reason) => {
    vi.mocked(claimRunnerTurn).mockClear();
    vi.mocked(stopRunningStream).mockClear();
    const host = new AbortController();
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await engine.send({ sessionId: 'S-host-stop', prompt: 'next', promptUuid: 'u-host-stop', mode: 'normal', abortSignal: host.signal } as EngineSendArgs).catch(() => undefined);
    const [, turnAbort] = vi.mocked(claimRunnerTurn).mock.calls[0];
    const claimedStream = vi.mocked(claimRunnerTurn).mock.results[0].value!.stream;
    host.abort(reason);
    expect(vi.mocked(stopRunningStream)).toHaveBeenCalledWith(claimedStream);
    // Aborting it closed the engine before it wrote its partial answer or the interrupt line.
    expect(turnAbort.signal.aborted).toBe(false);
  });

  it('a host stop mid-turn fails the step as a host abort — not a conversation stop, and the partial reply is no answer', async () => {
    const host = new AbortController();
    // The Stop path raises the stop flag; the interrupted turn then ends normally with its partial text.
    vi.mocked(stopRunningStream).mockImplementationOnce((stream) => {
      (stream as { userInterrupted?: boolean }).userInterrupted = true;
      return true;
    });
    vi.mocked(ChatService).mockImplementationOnce((() => ({
      lastTurnUnfinished: false,
      sendMessageWithCallbacks: async (_prompt: string, _cb: unknown, opts: { resume: string }) => {
        hooks.current?.onSessionIdResolved?.(opts.resume);
        hooks.current?.onTextChunkReceived?.({ content: 'partial' });
        host.abort();
        return { content: 'partial', isError: false };
      },
    })) as never);
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await expect(
      engine.send({ sessionId: 'S-host-mid', prompt: 'next', promptUuid: 'u-host-mid', mode: 'normal', abortSignal: host.signal } as EngineSendArgs),
    ).rejects.toMatchObject({ code: SCRIPT_RUNNER_ERRORS.ENGINE_ERROR, message: 'turn aborted by host policy' });
  });

  it('a host stop before the engine is up still ends the step right away (no send)', async () => {
    const host = new AbortController();
    order.length = 0;
    vi.mocked(evictResidentEngine).mockImplementationOnce(async () => {
      order.push('evict');
      host.abort();
    });
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await expect(
      engine.send({ sessionId: 'S-host-early', prompt: 'next', promptUuid: 'u-host-early', mode: 'normal', abortSignal: host.signal } as EngineSendArgs),
    ).rejects.toThrow('turn aborted by host policy');
    expect(order).toEqual(['claim', 'evict']);
  });
});

describe('SR-A v2 #3 — the resume leg waits out a detached follow-up before closing the resident engine', () => {
  it('asks for the eviction only after the engine settled, bound to the turn\'s own abort', async () => {
    streams.length = 0;
    vi.mocked(evictResidentEngine).mockClear();
    vi.mocked(evictResidentEngine).mockRejectedValueOnce(new Error('stop here'));
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await expect(
      engine.send({ sessionId: 'S-settle', prompt: 'next', promptUuid: 'u15', mode: 'normal' } as EngineSendArgs),
    ).rejects.toThrow('stop here');
    expect(vi.mocked(evictResidentEngine)).toHaveBeenCalledWith(
      'S-settle',
      expect.objectContaining({ afterGeneration: expect.any(AbortSignal) }),
    );
  });

  // SR-A v2 #2 addendum: a card the follow-up raises during that wait parks on the claimed
  // stream — the step's own approval hooks and the run's rules must already be in force.
  it("has the step's approval hooks and the run's rules on the claimed stream during the wait", async () => {
    streams.length = 0;
    let atWait: { onPermissionPark?: unknown; onPermissionSettle?: unknown; unattended?: boolean } | undefined;
    vi.mocked(evictResidentEngine).mockImplementationOnce(async () => {
      atWait = { ...(streams.at(-1) as typeof atWait) };
      throw new Error('stop here');
    });
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await expect(
      engine.send({
        sessionId: 'S-wait-rules', prompt: 'next', promptUuid: 'u16', mode: 'normal', unattended: true,
        onApprovalRequest: vi.fn(), onApprovalSettled: vi.fn(),
      } as EngineSendArgs),
    ).rejects.toThrow('stop here');
    expect(atWait?.onPermissionPark).toEqual(expect.any(Function));
    expect(atWait?.onPermissionSettle).toEqual(expect.any(Function));
    expect(atWait?.unattended).toBe(true);
  });
});

// Story 66.4 (QA REL-002): the follow-up the eviction waited out wrote its answer after the claim.
// The history the hydration places stops at the stream's start, so that start is this turn's own
// engine start — past the wait — and the answer counts as a prior turn.
describe('Story 66.4 QA REL-002 — the Claude resume leg starts its turn after the eviction wait', () => {
  it("moves the stream's start past the wait before the history loads", async () => {
    streams.length = 0;
    const claimedAt = Date.now() - 60_000;
    vi.mocked(claimRunnerTurn).mockImplementationOnce(() => {
      const stream = { pendingPermissions: new Map<string, unknown>(), startedAt: claimedAt };
      streams.push(stream);
      return { stream, emit: vi.fn() } as unknown as ReturnType<typeof claimRunnerTurn>;
    });
    let waitEndedAt = Number.NaN;
    vi.mocked(evictResidentEngine).mockImplementationOnce(async () => {
      waitEndedAt = Date.now();
    });
    const { hydrateSessionBuffer } = await import('../../../handlers/websocket.js');
    let startAtHydration: number | undefined;
    vi.mocked(hydrateSessionBuffer).mockImplementationOnce(async () => {
      startAtHydration = (streams[0] as { startedAt?: number }).startedAt;
    });
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await engine.send({ sessionId: 'S-cut', prompt: 'next', promptUuid: 'u-cut', mode: 'normal' } as EngineSendArgs).catch(() => undefined);
    expect(startAtHydration).toBeGreaterThan(claimedAt);
    expect(startAtHydration).toBeGreaterThanOrEqual(waitEndedAt);
  });
});

describe('RU-14.3 v2 verify12 신규-A — the Claude resume leg keeps the text blocks of its stream apart', () => {
  const streamTurn = (chunks: Array<{ content: string; messageId?: string }>) =>
    vi.mocked(ChatService).mockImplementationOnce((() => ({
      lastTurnUnfinished: false,
      sendMessageWithCallbacks: async (_prompt: string, _cb: unknown, opts: { resume: string }) => {
        hooks.current?.onSessionIdResolved?.(opts.resume);
        for (const chunk of chunks) hooks.current?.onTextChunkReceived?.(chunk);
        return { content: chunks.at(-1)?.content ?? '', isError: false };
      },
    })) as never);

  it('a new block id opens a new block: the answer joins blocks with a blank line — the transcript harvest of the same turn', async () => {
    // Y-02-26: numbers written before and after a `sleep` call — "…14\n15" + "1\n2" read as "151".
    streamTurn([
      { content: '13\n14', messageId: 'm1' },
      { content: '\n15', messageId: 'm1' },
      { content: '1\n', messageId: 'm2' },
      { content: '2', messageId: 'm2' },
    ]);
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    const result = await engine.send({ sessionId: 'S-blocks', prompt: 'count', promptUuid: 'u-blocks', mode: 'normal' } as EngineSendArgs);
    expect(result.response).toBe('13\n14\n15\n\n1\n2');

    // 결정성 경계: the same turn read back from its transcript (crash recovery, the resume fallback) gives the same value.
    const transcript = join(home(), 'blocks-transcript.jsonl');
    const rec = (type: string, content: unknown, stop?: string) => JSON.stringify({ type, message: { role: type, content, ...(stop ? { stop_reason: stop } : {}) } });
    writeFileSync(transcript, [
      rec('user', 'count'),
      rec('assistant', [{ type: 'text', text: '13\n14\n15' }], 'tool_use'),
      rec('assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 20' } }], 'tool_use'),
      rec('user', [{ type: 'tool_result', tool_use_id: 't1', content: '' }]),
      rec('assistant', [{ type: 'text', text: '1\n2' }], 'end_turn'),
    ].join('\n') + '\n', 'utf8');
    expect(await harvestLatestTurn(transcript, 'count')).toEqual({ ok: true, response: result.response });
  });

  it('chunks without an id stay in the current block (one block = the bare text, as before)', async () => {
    streamTurn([{ content: 'an ' }, { content: 'answer' }]);
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    const result = await engine.send({ sessionId: 'S-noid', prompt: 'next', promptUuid: 'u-noid', mode: 'normal' } as EngineSendArgs);
    expect(result.response).toBe('an answer');
  });
});

describe('RU-09.1.2 v2 #51 — the Claude resume leg rewrites the session index at its turn end', () => {
  const failingTurn = (fail: (opts: { resume: string }) => never) =>
    vi.mocked(ChatService).mockImplementationOnce((() => ({
      lastTurnUnfinished: false,
      sendMessageWithCallbacks: async (_prompt: string, _cb: unknown, opts: { resume: string }) => {
        hooks.current?.onSessionIdResolved?.(opts.resume);
        return fail(opts);
      },
    })) as never);

  it.each([
    ['an answered turn', () => undefined],
    ['an engine error', () => failingTurn(() => { throw new Error('engine died'); })],
    ['a stop from the conversation', () => failingTurn(() => {
      (streams.at(-1) as { userInterrupted?: boolean }).userInterrupted = true;
      throw new Error('interrupted');
    })],
  ])('%s: one index write for the conversation, after the stream is finalized', async (_label, arrange) => {
    arrange();
    vi.mocked(finalizeStream).mockClear();
    const write = vi.spyOn(sessionService, 'updateSessionIndex').mockResolvedValue(undefined);
    try {
      const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
      await engine.send({ sessionId: 'S-index', prompt: 'next', promptUuid: 'u-index', mode: 'normal' } as EngineSendArgs).catch(() => undefined);
      expect(write).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledWith(TEST_PROJECT, 'S-index');
      expect(write.mock.invocationCallOrder[0]).toBeGreaterThan(vi.mocked(finalizeStream).mock.invocationCallOrder[0]);
    } finally {
      write.mockRestore();
    }
  });
});
