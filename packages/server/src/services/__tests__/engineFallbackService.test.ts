/**
 * Engine fallback (Story BS-46) — which failures go to the other engine, and what
 * happens on the way: tool use, availability, a start that fails, a session that
 * fails again (same target), and every outcome told to the viewers.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { EngineFallbackEvent } from '@hammoc/shared';

vi.mock('../../handlers/websocket.js', () => ({
  checkChainPush: vi.fn(() => ({ ok: true, chainLength: 0 })),
  emitEngineFallback: vi.fn(),
  pushChainItems: vi.fn(),
  spawnSessionTurn: vi.fn(),
}));

// The default wiring (the exported service) — settings and availability for its tests below.
vi.mock('../projectService.js', () => ({
  projectService: {
    readProjectSettings: vi.fn(async () => ({ engineFallback: true })),
    getEffectiveCodexDefaults: vi.fn(async () => ({ approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' })),
    getEffectivePermissionMode: vi.fn(async () => 'bypassPermissions'),
    getEffectiveClaudeDefaults: vi.fn(async () => ({})),
  },
}));
vi.mock('../codexCliService.js', () => ({
  codexCliService: { getStatus: vi.fn(async () => ({ cliInstalled: true, authenticated: true, install: { phase: 'idle' } })) },
}));
vi.mock('../cliService.js', () => ({ cliService: { checkAvailability: vi.fn(async () => true) } }));
vi.mock('../rateLimitProbeService.js', () => ({ rateLimitProbeService: { getCachedResult: vi.fn(() => null) } }));
vi.mock('../sessionHandoffStore.js', () => ({ sessionHandoffStore: { remember: vi.fn(async () => {}), read: vi.fn(async () => []) } }));
vi.mock('../sessionBufferManager.js', () => ({ sessionBufferManager: { applySessionHandoffs: vi.fn(async () => {}) } }));

import { checkChainPush, emitEngineFallback, pushChainItems, spawnSessionTurn } from '../../handlers/websocket.js';
import { sessionHandoffStore } from '../sessionHandoffStore.js';
import { sessionBufferManager } from '../sessionBufferManager.js';
import {
  EngineFallbackService,
  FALLBACK_REDIRECT_TTL_MS,
  classifyEngineFailure,
  engineFallbackService,
  fallbackPermissionMode,
  otherEngine,
  type EngineFallbackDeps,
  type FailedTurn,
} from '../engineFallbackService.js';

function makeDeps(overrides: Partial<EngineFallbackDeps> = {}) {
  let clock = 1_000_000;
  const events: EngineFallbackEvent[] = [];
  const deps: EngineFallbackDeps = {
    fallbackEnabled: vi.fn(async () => true),
    isAvailable: vi.fn(async () => true),
    start: vi.fn(async () => ({ ok: true as const, sessionId: 'codex-new' })),
    queue: vi.fn(async () => true),
    recordMove: vi.fn(async () => {}),
    notify: vi.fn((event: EngineFallbackEvent) => { events.push(event); }),
    now: () => clock,
    ...overrides,
  };
  return { deps, events, advance: (ms: number) => { clock += ms; } };
}

const turn = (overrides: Partial<FailedTurn> = {}): FailedTurn => ({
  sessionId: 'claude-1',
  projectSlug: 'res',
  workingDirectory: '/home/me/.hammoc/representative',
  provider: 'claude',
  content: '오늘 밤 러너 정리해줘',
  failure: { kind: 'api-error', code: 'rate_limit' },
  toolCalls: 0,
  ceiling: { permissionMode: 'auto', codexPolicyCap: { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' } },
  lang: 'ko',
  ...overrides,
});

describe('classifyEngineFailure', () => {
  it('limits are "limit"', () => {
    expect(classifyEngineFailure({ kind: 'api-error', code: 'rate_limit' })).toBe('limit');
    expect(classifyEngineFailure({ kind: 'thrown', code: 'RATE_LIMIT_EXCEEDED' })).toBe('limit');
  });

  it('engine, network and account trouble is "error"', () => {
    for (const code of ['overloaded', 'server_error', 'unknown', 'authentication_failed', 'billing_error', 'account_on_hold']) {
      expect(classifyEngineFailure({ kind: 'api-error', code })).toBe('error');
    }
    for (const code of ['AUTHENTICATION_ERROR', 'NETWORK_ERROR', 'SERVICE_UNAVAILABLE', 'UNKNOWN']) {
      expect(classifyEngineFailure({ kind: 'thrown', code })).toBe('error');
    }
    expect(classifyEngineFailure({ kind: 'engine-terminated' })).toBe('error');
  });

  it('RU-01.2.1 v2 #45 — the engine refusing to start (broken config file, refused org config) is "error"', () => {
    expect(classifyEngineFailure({ kind: 'startup-refused' })).toBe('error');
  });

  it('a problem with the request itself is not handed on', () => {
    for (const code of ['invalid_request', 'model_not_found', 'max_output_tokens', undefined]) {
      expect(classifyEngineFailure({ kind: 'api-error', code })).toBeNull();
    }
    for (const code of ['INVALID_REQUEST', 'CONTEXT_OVERFLOW', 'PERMISSION_DENIED', 'ABORTED']) {
      expect(classifyEngineFailure({ kind: 'thrown', code })).toBeNull();
    }
  });

  it('the other engine is the other one', () => {
    expect(otherEngine('claude')).toBe('codex');
    expect(otherEngine('codex')).toBe('claude');
  });
});

describe('EngineFallbackService.handleFailedTurn', () => {
  let ctx: ReturnType<typeof makeDeps>;
  let service: EngineFallbackService;

  beforeEach(() => {
    ctx = makeDeps();
    service = new EngineFallbackService(ctx.deps);
  });

  it('sends a limited Claude turn to a new Codex conversation and tells the viewers', async () => {
    expect(await service.handleFailedTurn(turn())).toBe(true);
    expect(ctx.deps.isAvailable).toHaveBeenCalledWith('codex');
    expect(ctx.deps.start).toHaveBeenCalledWith(expect.objectContaining({ content: '오늘 밤 러너 정리해줘' }), 'codex');
    expect(ctx.events).toEqual([{
      sessionId: 'claude-1', projectSlug: 'res', outcome: 'moved',
      fromProvider: 'claude', toProvider: 'codex', reason: 'limit', toSessionId: 'codex-new',
    }]);
  });

  it('works the other way round — a failing Codex turn goes to Claude', async () => {
    ctx.deps.start = vi.fn(async () => ({ ok: true as const, sessionId: 'claude-new' }));
    service = new EngineFallbackService(ctx.deps);
    expect(await service.handleFailedTurn(turn({ provider: 'codex', failure: { kind: 'thrown', code: 'NETWORK_ERROR' } }))).toBe(true);
    expect(ctx.deps.start).toHaveBeenCalledWith(expect.anything(), 'claude');
    expect(ctx.events[0]).toMatchObject({ outcome: 'moved', toProvider: 'claude', reason: 'error', toSessionId: 'claude-new' });
  });

  it('does nothing — and says nothing — when the project has it off or the failure is not one to hand on', async () => {
    ctx.deps.fallbackEnabled = vi.fn(async () => false);
    service = new EngineFallbackService(ctx.deps);
    expect(await service.handleFailedTurn(turn())).toBe(false);
    expect(await service.handleFailedTurn(turn({ failure: { kind: 'api-error', code: 'invalid_request' } }))).toBe(false);
    expect(ctx.deps.start).not.toHaveBeenCalled();
    expect(ctx.events).toEqual([]);
  });

  it('never resends a turn that already used a tool, and says why', async () => {
    expect(await service.handleFailedTurn(turn({ toolCalls: 2 }))).toBe(false);
    expect(ctx.deps.start).not.toHaveBeenCalled();
    expect(ctx.events).toEqual([expect.objectContaining({ outcome: 'skipped', skipReason: 'tools-ran' })]);
  });

  it('says so when the other engine cannot be used', async () => {
    ctx.deps.isAvailable = vi.fn(async () => false);
    service = new EngineFallbackService(ctx.deps);
    expect(await service.handleFailedTurn(turn())).toBe(false);
    expect(ctx.deps.start).not.toHaveBeenCalled();
    expect(ctx.events).toEqual([expect.objectContaining({ outcome: 'skipped', skipReason: 'unavailable' })]);
  });

  it('says so when the new conversation does not start', async () => {
    ctx.deps.start = vi.fn(async () => ({ ok: false as const, detail: 'id-timeout' }));
    service = new EngineFallbackService(ctx.deps);
    expect(await service.handleFailedTurn(turn())).toBe(false);
    expect(ctx.events).toEqual([expect.objectContaining({ outcome: 'skipped', skipReason: 'start-failed' })]);
  });

  it('a session failing again soon after sends to the conversation it already went to', async () => {
    await service.handleFailedTurn(turn());
    ctx.advance(60_000);
    expect(await service.handleFailedTurn(turn({ content: '하나 더' }))).toBe(true);
    expect(ctx.deps.start).toHaveBeenCalledTimes(1);
    expect(ctx.deps.queue).toHaveBeenCalledWith('codex-new', expect.objectContaining({ content: '하나 더' }), 'codex');
    expect(ctx.events[1]).toMatchObject({ outcome: 'moved', toSessionId: 'codex-new' });
  });

  it('RU-01.2.1 v2 #38 the earlier target follows the failed conversation to its confirmed id', async () => {
    await service.handleFailedTurn(turn({ sessionId: 'provisional-1' }));
    service.rekeySession('provisional-1', 'thread-1');
    ctx.advance(60_000);
    expect(await service.handleFailedTurn(turn({ sessionId: 'thread-1', content: '하나 더' }))).toBe(true);
    expect(ctx.deps.start).toHaveBeenCalledTimes(1);
    expect(ctx.deps.queue).toHaveBeenCalledWith('codex-new', expect.objectContaining({ content: '하나 더' }), 'codex');
    // The provisional id has nothing left: a failure under it would start afresh.
    await service.handleFailedTurn(turn({ sessionId: 'provisional-1', content: '셋' }));
    expect(ctx.deps.start).toHaveBeenCalledTimes(2);
  });

  it('a session failing again while its first new conversation is still starting waits and joins it', async () => {
    let finishStart!: () => void;
    ctx.deps.start = vi.fn(() => new Promise<{ ok: true; sessionId: string }>((resolve) => {
      finishStart = () => resolve({ ok: true, sessionId: 'codex-new' });
    }));
    service = new EngineFallbackService(ctx.deps);
    const first = service.handleFailedTurn(turn());
    const second = service.handleFailedTurn(turn({ content: '하나 더' }));
    await vi.waitFor(() => expect(ctx.deps.start).toHaveBeenCalledTimes(1));
    finishStart();
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(ctx.deps.start).toHaveBeenCalledTimes(1);
    expect(ctx.deps.queue).toHaveBeenCalledWith('codex-new', expect.objectContaining({ content: '하나 더' }), 'codex');
    expect(ctx.events.map((e) => e.toSessionId)).toEqual(['codex-new', 'codex-new']);
  });

  it('every moved message is recorded against the failed conversation before the viewers hear of it (SR-D v2 #5)', async () => {
    // Only the screens viewing at that moment followed the message; one asleep or on another
    // device came back to the failed turn alone and sent the same message again.
    const order: string[] = [];
    ctx.deps.recordMove = vi.fn(async () => { order.push('record'); });
    ctx.deps.notify = vi.fn((event: EngineFallbackEvent) => { order.push(`tell:${event.outcome}`); ctx.events.push(event); });
    service = new EngineFallbackService(ctx.deps);
    await service.handleFailedTurn(turn());
    ctx.advance(60_000);
    await service.handleFailedTurn(turn({ content: '하나 더', failure: { kind: 'thrown', code: 'NETWORK_ERROR' } }));
    expect(ctx.deps.recordMove).toHaveBeenNthCalledWith(1, 'claude-1', {
      at: new Date(1_000_000).toISOString(), fromProvider: 'claude', toProvider: 'codex', toSessionId: 'codex-new', reason: 'limit',
    });
    expect(ctx.deps.recordMove).toHaveBeenNthCalledWith(2, 'claude-1', {
      at: new Date(1_060_000).toISOString(), fromProvider: 'claude', toProvider: 'codex', toSessionId: 'codex-new', reason: 'error',
    });
    expect(order).toEqual(['record', 'tell:moved', 'record', 'tell:moved']);
  });

  it('records a Codex message moved to Claude too, and nothing for a message that stayed (SR-D v2 #5)', async () => {
    ctx.deps.start = vi.fn(async () => ({ ok: true as const, sessionId: 'claude-new' }));
    service = new EngineFallbackService(ctx.deps);
    await service.handleFailedTurn(turn({ sessionId: 'codex-1', provider: 'codex' }));
    expect(ctx.deps.recordMove).toHaveBeenCalledWith('codex-1', expect.objectContaining({
      fromProvider: 'codex', toProvider: 'claude', toSessionId: 'claude-new',
    }));

    ctx.deps.recordMove = vi.fn(async () => {});
    ctx.deps.isAvailable = vi.fn(async () => false);
    service = new EngineFallbackService(ctx.deps);
    await service.handleFailedTurn(turn({ sessionId: 'stays-1' }));
    await service.handleFailedTurn(turn({ sessionId: 'stays-2', toolCalls: 1 }));
    expect(ctx.deps.recordMove).not.toHaveBeenCalled();
  });

  it('after the window — or when queueing fails — a new conversation starts again', async () => {
    await service.handleFailedTurn(turn());
    ctx.advance(FALLBACK_REDIRECT_TTL_MS + 1);
    await service.handleFailedTurn(turn());
    expect(ctx.deps.start).toHaveBeenCalledTimes(2);

    ctx.deps.queue = vi.fn(async () => false);
    service = new EngineFallbackService(ctx.deps);
    await service.handleFailedTurn(turn());
    await service.handleFailedTurn(turn());
    expect(ctx.deps.start).toHaveBeenCalledTimes(4);
  });
});

describe('fallbackPermissionMode — never wider than the failed turn', () => {
  it('keeps the project default when it is not wider', () => {
    expect(fallbackPermissionMode('default', 'bypassPermissions')).toBe('default');
    expect(fallbackPermissionMode('acceptEdits', 'acceptEdits')).toBe('acceptEdits');
    expect(fallbackPermissionMode('plan', 'auto')).toBe('plan');
  });

  it("falls to the turn's own mode when the project default is wider", () => {
    expect(fallbackPermissionMode('bypassPermissions', 'default')).toBe('default');
    expect(fallbackPermissionMode('bypassPermissions', 'auto')).toBe('auto');
    expect(fallbackPermissionMode('acceptEdits', 'default')).toBe('default');
    // A message sent in Plan stays in Plan.
    expect(fallbackPermissionMode('bypassPermissions', 'plan')).toBe('plan');
    expect(fallbackPermissionMode('default', 'plan')).toBe('plan');
  });
});

describe('the default wiring records a moved message (SR-D v2 #5)', () => {
  it('writes the record, then brings an already built buffer up to date', async () => {
    vi.mocked(spawnSessionTurn).mockReset();
    vi.mocked(spawnSessionTurn).mockResolvedValue({ ok: true, sessionId: 'moved-to-1' } as never);
    const order: string[] = [];
    vi.mocked(sessionHandoffStore.remember).mockImplementation(async () => { order.push('remember'); });
    vi.mocked(sessionBufferManager.applySessionHandoffs).mockImplementation(async () => { order.push('apply'); });
    vi.mocked(emitEngineFallback).mockImplementation(() => { order.push('emit'); });
    expect(await engineFallbackService.handleFailedTurn(turn({ sessionId: 'wiring-record' }))).toBe(true);
    expect(sessionHandoffStore.remember).toHaveBeenCalledWith('wiring-record', expect.objectContaining({
      fromProvider: 'claude', toProvider: 'codex', toSessionId: 'moved-to-1', reason: 'limit',
    }));
    expect(sessionBufferManager.applySessionHandoffs).toHaveBeenCalledWith('wiring-record');
    expect(order).toEqual(['remember', 'apply', 'emit']);
  });
});

describe('the default wiring carries the ceiling into the new conversation', () => {
  // Project defaults (mocked above): Codex never × danger-full-access, Claude bypassPermissions.
  beforeEach(() => {
    vi.mocked(spawnSessionTurn).mockReset();
    vi.mocked(spawnSessionTurn).mockResolvedValue({ ok: true, sessionId: 'new-1' } as never);
    vi.mocked(pushChainItems).mockReset();
    vi.mocked(pushChainItems).mockReturnValue({ ok: true, chainLength: 1 } as never);
  });

  it('a Claude turn sent in Plan reaches Codex capped read-only, not at the project default', async () => {
    expect(await engineFallbackService.handleFailedTurn(turn({
      sessionId: 'wiring-plan',
      ceiling: { permissionMode: 'plan', codexPolicyCap: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } },
    }))).toBe(true);
    expect(spawnSessionTurn).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'codex',
      codexDefaults: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' },
      codexPolicyCap: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' },
    }));
  });

  it('a slow Codex start is waited out, not read as a failed start (SR-B v2 #1)', async () => {
    // The usual 30 s id wait ended in `id-timeout` while the Codex turn ran on: the offer
    // called it start-failed, the failed conversation booked its auto-resume for the same
    // work, and no redirect was left. The offer now waits for the id or the turn's end.
    await engineFallbackService.handleFailedTurn(turn({ sessionId: 'wiring-slow-codex' }));
    expect(spawnSessionTurn).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'codex',
      forkIdTimeoutMs: Number.POSITIVE_INFINITY,
    }));
  });

  it('a Codex turn reaches Claude no wider than it ran', async () => {
    await engineFallbackService.handleFailedTurn(turn({
      sessionId: 'wiring-codex',
      provider: 'codex',
      failure: { kind: 'thrown', code: 'NETWORK_ERROR' },
      ceiling: { permissionMode: 'default', codexPolicyCap: { approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' } },
    }));
    expect(spawnSessionTurn).toHaveBeenCalledWith(expect.objectContaining({ provider: 'claude', permissionMode: 'default' }));
  });

  it('a message resent within the window joins that conversation under the same bound', async () => {
    const ceiling = { permissionMode: 'acceptEdits' as const, codexPolicyCap: { approvalPolicy: 'untrusted' as const, sandboxPolicy: 'workspace-write' as const } };
    await engineFallbackService.handleFailedTurn(turn({ sessionId: 'wiring-again', ceiling }));
    await engineFallbackService.handleFailedTurn(turn({ sessionId: 'wiring-again', content: '하나 더', ceiling }));
    expect(spawnSessionTurn).toHaveBeenCalledTimes(1);
    expect(pushChainItems).toHaveBeenCalledWith('new-1', ['하나 더'], expect.objectContaining({
      personOrigin: true,
      codexPolicyCap: { approvalPolicy: 'untrusted', sandboxPolicy: 'workspace-write' },
    }));
  });

  it('a message resent within the window keeps its images (RU-02 v2 #2)', async () => {
    // The first move sends the images with the new conversation; the second, queued on that
    // conversation, used to drop them and still report the message as moved.
    const images = [{ mimeType: 'image/png', data: 'iVBORw0KGgo=', name: 'shot.png' }];
    await engineFallbackService.handleFailedTurn(turn({ sessionId: 'wiring-images', images }));
    await engineFallbackService.handleFailedTurn(turn({ sessionId: 'wiring-images', content: '이것도 봐줘', images }));
    expect(spawnSessionTurn).toHaveBeenCalledWith(expect.objectContaining({ images }));
    expect(pushChainItems).toHaveBeenCalledWith('new-1', ['이것도 봐줘'], expect.objectContaining({ images }));
  });

  it('the screen language a failed snippet send told travels beside the message (RU-10.2.2 v2 verify17 신규-A)', async () => {
    // The resend rebuilds the engine-only language line from it; the message itself is the
    // person's copy, which the new conversation shows as theirs.
    await engineFallbackService.handleFailedTurn(turn({ sessionId: 'wiring-language', content: '백업 설정', humanLanguage: 'ko' }));
    await engineFallbackService.handleFailedTurn(turn({ sessionId: 'wiring-language', content: '다시 한 번', humanLanguage: 'ko' }));
    expect(spawnSessionTurn).toHaveBeenCalledWith(expect.objectContaining({ prompt: '백업 설정', humanLanguage: 'ko' }));
    expect(pushChainItems).toHaveBeenCalledWith('new-1', ['다시 한 번'], expect.objectContaining({ humanLanguage: 'ko' }));
  });

  it('a Codex message resent to its Claude conversation carries the narrowed Claude mode', async () => {
    const codexTurn = (content: string) => turn({
      sessionId: 'wiring-again-codex',
      provider: 'codex',
      content,
      failure: { kind: 'thrown', code: 'NETWORK_ERROR' },
      ceiling: { permissionMode: 'acceptEdits', codexPolicyCap: { approvalPolicy: 'never', sandboxPolicy: 'workspace-write' } },
    });
    await engineFallbackService.handleFailedTurn(codexTurn('처음'));
    await engineFallbackService.handleFailedTurn(codexTurn('다시'));
    expect(pushChainItems).toHaveBeenCalledWith('new-1', ['다시'], expect.objectContaining({ personOrigin: true, permissionMode: 'acceptEdits' }));
  });
});

describe('the default wiring carries what the person steered into the failed turn (RU-01.2.1 v2 verify45 신규-A)', () => {
  // A message steered into the running turn got no answer when the turn failed; only the
  // turn's opening message went to the other engine, and the steered one was left behind.
  beforeEach(() => {
    vi.mocked(spawnSessionTurn).mockReset();
    vi.mocked(spawnSessionTurn).mockResolvedValue({ ok: true, sessionId: 'new-steer' } as never);
    vi.mocked(pushChainItems).mockReset();
    vi.mocked(pushChainItems).mockReturnValue({ ok: true, chainLength: 1 } as never);
    vi.mocked(checkChainPush).mockReset();
    vi.mocked(checkChainPush).mockReturnValue({ ok: true, chainLength: 0 } as never);
  });

  const images = [{ mimeType: 'image/png', data: 'iVBORw0KGgo=', name: 'shot.png' }];
  const cap = { approvalPolicy: 'untrusted' as const, sandboxPolicy: 'workspace-write' as const };

  it('a new conversation opens with the message and queues the follow-ups behind it, in order, under the same bound', async () => {
    expect(await engineFallbackService.handleFailedTurn(turn({
      sessionId: 'steer-new', content: '질문 A', images, humanLanguage: 'ko', followUps: ['그리고 B 도', 'C 까지'],
      ceiling: { permissionMode: 'plan', codexPolicyCap: cap },
    }))).toBe(true);
    expect(spawnSessionTurn).toHaveBeenCalledWith(expect.objectContaining({ provider: 'codex', prompt: '질문 A', images }));
    expect(pushChainItems).toHaveBeenCalledTimes(1);
    expect(pushChainItems).toHaveBeenCalledWith('new-steer', ['그리고 B 도', 'C 까지'], expect.objectContaining({
      personOrigin: true, codexPolicyCap: cap,
    }));
    // The attachments and the language line are the opening message's — a steer had neither.
    const opts = vi.mocked(pushChainItems).mock.calls[0][2] as Record<string, unknown>;
    expect(opts.images).toBeUndefined();
    expect(opts.humanLanguage).toBeUndefined();
  });

  it('a turn without follow-ups queues nothing on the new conversation', async () => {
    await engineFallbackService.handleFailedTurn(turn({ sessionId: 'steer-none' }));
    expect(spawnSessionTurn).toHaveBeenCalledTimes(1);
    expect(pushChainItems).not.toHaveBeenCalled();
  });

  it('a failure within the window queues the message and then its follow-ups on the earlier target', async () => {
    await engineFallbackService.handleFailedTurn(turn({ sessionId: 'steer-again' }));
    vi.mocked(pushChainItems).mockClear();
    await engineFallbackService.handleFailedTurn(turn({
      sessionId: 'steer-again', content: '다시 A', images, followUps: ['그리고 B 도'],
      ceiling: { permissionMode: 'default', codexPolicyCap: cap },
    }));
    expect(spawnSessionTurn).toHaveBeenCalledTimes(1);
    expect(checkChainPush).toHaveBeenCalledWith('new-steer', ['다시 A', '그리고 B 도'], false, expect.any(String), true);
    expect(vi.mocked(pushChainItems).mock.calls.map((c) => c[1])).toEqual([['다시 A'], ['그리고 B 도']]);
    expect(pushChainItems).toHaveBeenNthCalledWith(1, 'new-steer', ['다시 A'], expect.objectContaining({ images, codexPolicyCap: cap }));
    expect((vi.mocked(pushChainItems).mock.calls[1][2] as Record<string, unknown>).images).toBeUndefined();
  });

  it('when the earlier target cannot take all of them, none is queued there — a new conversation takes the turn', async () => {
    await engineFallbackService.handleFailedTurn(turn({ sessionId: 'steer-full' }));
    vi.mocked(pushChainItems).mockClear();
    vi.mocked(checkChainPush).mockReturnValueOnce({ ok: false, kind: 'cap', currentCount: 9, cap: 10 } as never);
    await engineFallbackService.handleFailedTurn(turn({ sessionId: 'steer-full', content: '다시 A', followUps: ['그리고 B 도'] }));
    // Not the opening message alone on the old target: a second start carries both.
    expect(spawnSessionTurn).toHaveBeenCalledTimes(2);
    expect(spawnSessionTurn).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: '다시 A' }));
    expect(vi.mocked(pushChainItems).mock.calls.map((c) => c[1])).toEqual([['그리고 B 도']]);
  });
});
