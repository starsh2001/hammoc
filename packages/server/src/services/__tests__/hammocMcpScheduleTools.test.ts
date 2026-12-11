/**
 * Story 50.2 (Task 4): unit coverage for the MCP schedule tools via injected fake deps —
 * every handler judgment (binding guard, target resolution, once.at conversion, authority
 * fail-closed, service result mapping, cancel ownership) is covered with no ledger
 * file/socket/session harness (the 40.3+ registrar-test discipline). Service pass-through
 * of createdBySessionId lives in promptScheduleService.test.ts; the policy roster/cap
 * phrasing lives in mcpToolPolicy.test.ts.
 */

import { describe, it, expect, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { PermissionMode, PromptScheduleEntry, ToolCallConfirmationContent } from '@hammoc/shared';
import type {
  PromptScheduleCreateInput,
  PromptScheduleCreateResult,
} from '../promptScheduleService.js';
import {
  registerScheduleTools,
  HAMMOC_SCHEDULE_CREATE_TOOL,
  HAMMOC_SCHEDULE_LIST_TOOL,
  HAMMOC_SCHEDULE_CANCEL_TOOL,
  type ScheduleToolDeps,
} from '../hammocMcpScheduleTools.js';
import { HumanConfirmationLedger, createDeferredCallHandler } from '../humanConfirmationService.js';
import { PromptScheduleService } from '../promptScheduleService.js';
import { UNKNOWN_CALLER_PERMISSION_REFUSAL, type CodexPolicyCap } from '../../utils/mcpToolPolicy.js';

// ── Harness (the queue-tools capture pattern) ────────────────────────────────────────────

type ToolHandler = (...args: unknown[]) => Promise<{
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}>;

interface CapturedTool {
  config: {
    title?: string;
    description?: string;
    annotations?: Record<string, unknown>;
    inputSchema?: Record<string, unknown>;
  };
  handler: ToolHandler;
}

function captureTools(deps: ScheduleToolDeps): Map<string, CapturedTool> {
  const tools = new Map<string, CapturedTool>();
  const fakeServer = {
    registerTool: (name: string, config: CapturedTool['config'], handler: ToolHandler) => {
      tools.set(name, { config, handler });
    },
  } as unknown as McpServer;
  registerScheduleTools(fakeServer, deps);
  return tools;
}

function extraFor(ctx?: { sessionId: string; projectSlug?: string; projectPath?: string }) {
  return { authInfo: { extra: { hammoc: ctx } } };
}

const BASE = 1_800_000_000_000;
const CTX = { sessionId: 'sess-1', projectSlug: 'proj', projectPath: '/abs/proj' };
const OTHER_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

/** create() fake that echoes its input back as the created entry (payload assertions). */
function echoCreate() {
  return vi.fn(async (input: PromptScheduleCreateInput): Promise<PromptScheduleCreateResult> => ({
    ok: true,
    entry: {
      id: 'new-entry',
      prompt: input.prompt,
      target: input.target,
      recurrence: input.recurrence,
      nextFireAt: input.recurrence.kind === 'once' ? input.recurrence.at : BASE,
      permissionMode: input.requestedMode ?? input.authorityMode,
      origin: input.origin,
      status: 'active',
      createdAt: BASE,
      timezone: 'Asia/Seoul',
      ...(input.createdBySessionId ? { createdBySessionId: input.createdBySessionId } : {}),
    },
  }));
}

function activeEntry(over: Partial<PromptScheduleEntry> = {}): PromptScheduleEntry {
  return {
    id: 'entry-1',
    prompt: 'p',
    target: { kind: 'session', sessionId: 'other-sess', projectSlug: 'proj', workingDirectory: '/abs/proj' },
    recurrence: { kind: 'once', at: BASE },
    nextFireAt: BASE,
    permissionMode: 'default',
    origin: 'user',
    status: 'active',
    createdAt: BASE - 1_000,
    timezone: 'Asia/Seoul',
    ...over,
  };
}

function makeDeps(over: Partial<ScheduleToolDeps> = {}): ScheduleToolDeps {
  return {
    schedule: {
      create: echoCreate(),
      list: vi.fn(async () => ({ entries: [] as PromptScheduleEntry[], maxActiveEntries: 20 })),
      cancel: vi.fn(async () => ({ ok: true as const })),
    },
    getSessionPermissionMode: vi.fn((): PermissionMode | undefined => 'acceptEdits'),
    getSessionCodexPolicyCap: vi.fn(() => ({ approvalPolicy: 'untrusted' as const, sandboxPolicy: 'workspace-write' as const })),
    isSessionStreamingInProject: vi.fn(() => false),
    sessionExists: vi.fn(async () => false),
    resolveProjectBySlug: vi.fn(async () => null),
    ...over,
  };
}

const baseArgs = (over: Record<string, unknown> = {}) => ({
  prompt: 'check the build',
  recurrence: { kind: 'once', at: BASE + 60_000 },
  ...over,
});

// ── Registration surface ─────────────────────────────────────────────────────────────────

describe('registerScheduleTools registration surface (AC1/AC2)', () => {
  it('registers the three schedule tools with the expected annotations/schema', () => {
    const tools = captureTools(makeDeps());
    expect([...tools.keys()].sort()).toEqual(
      [HAMMOC_SCHEDULE_CANCEL_TOOL, HAMMOC_SCHEDULE_CREATE_TOOL, HAMMOC_SCHEDULE_LIST_TOOL].sort(),
    );
    expect(tools.get(HAMMOC_SCHEDULE_LIST_TOOL)!.config.annotations).toMatchObject({ readOnlyHint: true });
    expect(tools.get(HAMMOC_SCHEDULE_LIST_TOOL)!.config.inputSchema).toBeUndefined();
    const createSchema = tools.get(HAMMOC_SCHEDULE_CREATE_TOOL)!.config.inputSchema!;
    expect(Object.keys(createSchema).sort()).toEqual(
      ['newSession', 'permissionMode', 'projectSlug', 'prompt', 'recurrence', 'sessionId'].sort(),
    );
    expect(Object.keys(tools.get(HAMMOC_SCHEDULE_CANCEL_TOOL)!.config.inputSchema!)).toEqual(['id']);
    // Model behavior guidance lives in the description (Task 3.5): server-local time, ownership.
    expect(tools.get(HAMMOC_SCHEDULE_CREATE_TOOL)!.config.description).toMatch(/local timezone/i);
    expect(tools.get(HAMMOC_SCHEDULE_LIST_TOOL)!.config.description).toMatch(/cancel/i);
  });
});

// ── hammoc_schedule_create ───────────────────────────────────────────────────────────────

describe('hammoc_schedule_create — binding + argument guards', () => {
  it('errors when the session is not bound to a project, without calling the service', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SCHEDULE_CREATE_TOOL)!.handler(baseArgs(), extraFor({ sessionId: 'sess-x' }));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not bound to a Hammoc project/i);
    expect(deps.schedule.create).not.toHaveBeenCalled();
  });

  it('rejects sessionId + newSession together', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_SCHEDULE_CREATE_TOOL)!
      .handler(baseArgs({ sessionId: OTHER_UUID, newSession: true }), extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not both/i);
    expect(deps.schedule.create).not.toHaveBeenCalled();
  });

  it('rejects projectSlug without newSession (no silent drop of an argument)', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_SCHEDULE_CREATE_TOOL)!
      .handler(baseArgs({ projectSlug: 'other-proj' }), extraFor(CTX));
    expect(res.isError).toBe(true);
    // Story 64.5 (AC 1): the next step names both pairings.
    expect(res.content[0].text).toMatch(/`sessionId`[\s\S]*`newSession: true`/);
    expect(deps.schedule.create).not.toHaveBeenCalled();
  });

  it('rejects an empty/whitespace prompt (dead-turn guard, spawn precedent)', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SCHEDULE_CREATE_TOOL)!.handler(baseArgs({ prompt: '   ' }), extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/empty prompt/i);
    expect(deps.schedule.create).not.toHaveBeenCalled();
  });
});

describe('hammoc_schedule_create — target resolution (AC4)', () => {
  it('defaults the target to the CALLING session, with origin mcp + createdBySessionId recorded', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SCHEDULE_CREATE_TOOL)!.handler(baseArgs(), extraFor(CTX));
    expect(res.isError).toBeUndefined();
    expect(deps.schedule.create).toHaveBeenCalledTimes(1);
    const input = (deps.schedule.create as ReturnType<typeof vi.fn>).mock.calls[0][0] as PromptScheduleCreateInput;
    expect(input.target).toEqual({
      kind: 'session',
      sessionId: 'sess-1',
      projectSlug: 'proj',
      workingDirectory: '/abs/proj',
    });
    expect(input.origin).toBe('mcp');
    expect(input.createdBySessionId).toBe('sess-1');
  });

  it('rejects a non-UUID cross-session target', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_SCHEDULE_CREATE_TOOL)!
      .handler(baseArgs({ sessionId: 'not-a-uuid' }), extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/UUID expected/i);
    expect(deps.schedule.create).not.toHaveBeenCalled();
  });

  it('rejects a cross-session target that fails BOTH existence checks (stream + index)', async () => {
    const deps = makeDeps({
      isSessionStreamingInProject: vi.fn(() => false),
      sessionExists: vi.fn(async () => false),
    });
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_SCHEDULE_CREATE_TOOL)!
      .handler(baseArgs({ sessionId: OTHER_UUID }), extraFor(CTX));
    expect(res.isError).toBe(true);
    // Story 64.5 (AC 3): no lookup across projects — the refusal names `projectSlug` and its card.
    expect(res.content[0].text).toMatch(/not found in this project[\s\S]*`projectSlug`[\s\S]*confirmation card/);
    expect(deps.sessionExists).toHaveBeenCalledWith('/abs/proj', OTHER_UUID);
    expect(deps.schedule.create).not.toHaveBeenCalled();
  });

  it('accepts a cross-session target proven by the live-stream axis alone', async () => {
    const deps = makeDeps({ isSessionStreamingInProject: vi.fn(() => true) });
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_SCHEDULE_CREATE_TOOL)!
      .handler(baseArgs({ sessionId: OTHER_UUID }), extraFor(CTX));
    expect(res.isError).toBeUndefined();
    // RU-05 #1: the live axis is judged WITH the caller's project.
    expect(deps.isSessionStreamingInProject).toHaveBeenCalledWith(OTHER_UUID, 'proj');
    const input = (deps.schedule.create as ReturnType<typeof vi.fn>).mock.calls[0][0] as PromptScheduleCreateInput;
    expect(input.target).toEqual({
      kind: 'session',
      sessionId: OTHER_UUID,
      projectSlug: 'proj',
      workingDirectory: '/abs/proj',
    });
  });

  it('newSession without projectSlug binds to the calling project', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SCHEDULE_CREATE_TOOL)!.handler(baseArgs({ newSession: true }), extraFor(CTX));
    expect(res.isError).toBeUndefined();
    const input = (deps.schedule.create as ReturnType<typeof vi.fn>).mock.calls[0][0] as PromptScheduleCreateInput;
    expect(input.target).toEqual({ kind: 'new-session', projectSlug: 'proj', workingDirectory: '/abs/proj' });
  });

  it('newSession with an explicit slug resolves through the project resolver', async () => {
    const deps = makeDeps({
      resolveProjectBySlug: vi.fn(async () => ({ projectSlug: 'other', originalPath: '/abs/other' })),
    });
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_SCHEDULE_CREATE_TOOL)!
      .handler(baseArgs({ newSession: true, projectSlug: 'other' }), extraFor(CTX));
    expect(res.isError).toBeUndefined();
    const input = (deps.schedule.create as ReturnType<typeof vi.fn>).mock.calls[0][0] as PromptScheduleCreateInput;
    expect(input.target).toEqual({ kind: 'new-session', projectSlug: 'other', workingDirectory: '/abs/other' });
  });

  it('fails LOUD on an unregistered projectSlug (resolveTargetProject convention)', async () => {
    const deps = makeDeps({ resolveProjectBySlug: vi.fn(async () => null) });
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_SCHEDULE_CREATE_TOOL)!
      .handler(baseArgs({ newSession: true, projectSlug: 'ghost' }), extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not registered/i);
    expect(res.content[0].text).toContain('hammoc_project_list');
    expect(deps.schedule.create).not.toHaveBeenCalled();
  });

  it('rejects a malformed projectSlug before any resolver call', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_SCHEDULE_CREATE_TOOL)!
      .handler(baseArgs({ newSession: true, projectSlug: '/etc/passwd' }), extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not a valid project slug/i);
    expect(deps.resolveProjectBySlug).not.toHaveBeenCalled();
  });
});

describe('hammoc_schedule_create — once.at conversion (SM Decision 4)', () => {
  it('passes an epoch-ms number through verbatim', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    await tools
      .get(HAMMOC_SCHEDULE_CREATE_TOOL)!
      .handler(baseArgs({ recurrence: { kind: 'once', at: BASE + 5_000 } }), extraFor(CTX));
    const input = (deps.schedule.create as ReturnType<typeof vi.fn>).mock.calls[0][0] as PromptScheduleCreateInput;
    expect(input.recurrence).toEqual({ kind: 'once', at: BASE + 5_000 });
  });

  it('converts an ISO-8601 string to epoch ms (the ledger only ever sees a number)', async () => {
    const iso = '2027-01-02T03:04:05.000Z';
    const deps = makeDeps();
    const tools = captureTools(deps);
    await tools
      .get(HAMMOC_SCHEDULE_CREATE_TOOL)!
      .handler(baseArgs({ recurrence: { kind: 'once', at: iso } }), extraFor(CTX));
    const input = (deps.schedule.create as ReturnType<typeof vi.fn>).mock.calls[0][0] as PromptScheduleCreateInput;
    expect(input.recurrence).toEqual({ kind: 'once', at: Date.parse(iso) });
  });

  it('rejects an unparseable at string LOUD, before the service call', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_SCHEDULE_CREATE_TOOL)!
      .handler(baseArgs({ recurrence: { kind: 'once', at: 'an hour from now' } }), extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/could not parse/i);
    expect(res.content[0].text).toMatch(/ISO-8601/);
    expect(deps.schedule.create).not.toHaveBeenCalled();
  });
});

describe('hammoc_schedule_create — authority resolution (AC3, fail-closed)', () => {
  it("hands the calling session's live mode to the service as authorityMode", async () => {
    const deps = makeDeps({ getSessionPermissionMode: vi.fn(() => 'bypassPermissions' as PermissionMode) });
    const tools = captureTools(deps);
    await tools
      .get(HAMMOC_SCHEDULE_CREATE_TOOL)!
      .handler(baseArgs({ permissionMode: 'acceptEdits' }), extraFor(CTX));
    const input = (deps.schedule.create as ReturnType<typeof vi.fn>).mock.calls[0][0] as PromptScheduleCreateInput;
    expect(deps.getSessionPermissionMode).toHaveBeenCalledWith('sess-1');
    expect(input.authorityMode).toBe('bypassPermissions');
    expect(input.requestedMode).toBe('acceptEdits');
    // A firing that runs on Codex is bounded by the calling conversation's Codex cap.
    expect(input.codexPolicyCap).toEqual({ approvalPolicy: 'untrusted', sandboxPolicy: 'workspace-write' });
  });

  // Story 64.1 (epic decision 12): an unknown caller permission is refused, never booked at Ask.
  it('refuses without booking when the calling session permission is unknown', async () => {
    const deps = makeDeps({ getSessionPermissionMode: vi.fn(() => undefined) });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SCHEDULE_CREATE_TOOL)!.handler(baseArgs(), extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('no turn in progress');
    expect(deps.schedule.create).not.toHaveBeenCalled();
  });

  it('omits requestedMode when not given', async () => {
    const deps = makeDeps({ getSessionPermissionMode: vi.fn(() => 'auto' as PermissionMode) });
    const tools = captureTools(deps);
    await tools.get(HAMMOC_SCHEDULE_CREATE_TOOL)!.handler(baseArgs(), extraFor(CTX));
    const input = (deps.schedule.create as ReturnType<typeof vi.fn>).mock.calls[0][0] as PromptScheduleCreateInput;
    expect(input.authorityMode).toBe('auto');
    expect('requestedMode' in input).toBe(false);
  });
});

describe('hammoc_schedule_create — service result mapping (AC5, no silent drop)', () => {
  const mapCase = async (result: PromptScheduleCreateResult) => {
    const deps = makeDeps();
    (deps.schedule.create as ReturnType<typeof vi.fn>).mockResolvedValue(result);
    const tools = captureTools(deps);
    return tools.get(HAMMOC_SCHEDULE_CREATE_TOOL)!.handler(baseArgs(), extraFor(CTX));
  };

  it('maps cap → the shared schedule cap-exceeded error with service-reported counts', async () => {
    const res = await mapCase({ ok: false, kind: 'cap', limit: 20, activeCount: 20 });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/active-reservation limit/i);
    expect(res.content[0].text).toContain('20 of 20 active reservation(s)');
    expect(res.content[0].text).toContain('hammoc_schedule_cancel');
  });

  it('maps clamp-rejected → the clamp reason verbatim', async () => {
    const res = await mapCase({ ok: false, kind: 'clamp-rejected', reason: 'permission escalation blocked: x' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toBe('permission escalation blocked: x');
  });

  it('maps past-fire-time → a re-plannable message', async () => {
    const res = await mapCase({ ok: false, kind: 'past-fire-time' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/already in the past/i);
  });

  it('maps invalid-recurrence → the service reason', async () => {
    const res = await mapCase({ ok: false, kind: 'invalid-recurrence', reason: 'weekly.day must be an integer 0–6' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('weekly.day must be an integer 0–6');
  });

  it('success → id, epoch+ISO fire time, timezone, confirmed mode, target summary', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const at = BASE + 60_000;
    const res = await tools
      .get(HAMMOC_SCHEDULE_CREATE_TOOL)!
      .handler(baseArgs({ recurrence: { kind: 'once', at } }), extraFor(CTX));
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toEqual({ message: expect.any(String),
      id: 'new-entry',
      nextFireAt: at,
      nextFireAtIso: new Date(at).toISOString(),
      timezone: 'Asia/Seoul',
      permissionMode: 'acceptEdits',
      target: { kind: 'session', sessionId: 'sess-1', projectSlug: 'proj' },
    });
    expect(res.content[0].text).toMatch(/server-local/i);
  });
});

// ── hammoc_schedule_list ─────────────────────────────────────────────────────────────────

describe('hammoc_schedule_list (AC: 4.3)', () => {
  it('returns the summary round trip: entries with epoch+ISO fire times + the cap', async () => {
    const entry = activeEntry({ createdBySessionId: 'sess-1', lastError: 'boom' });
    const deps = makeDeps();
    (deps.schedule.list as ReturnType<typeof vi.fn>).mockResolvedValue({ entries: [entry], maxActiveEntries: 20 });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SCHEDULE_LIST_TOOL)!.handler(extraFor(CTX));
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toEqual({ message: expect.any(String),
      entries: [
        {
          id: 'entry-1',
          prompt: 'p',
          target: { kind: 'session', sessionId: 'other-sess', projectSlug: 'proj' },
          recurrence: { kind: 'once', at: BASE },
          nextFireAt: BASE,
          nextFireAtIso: new Date(BASE).toISOString(),
          permissionMode: 'default',
          origin: 'user',
          timezone: 'Asia/Seoul',
          createdBySessionId: 'sess-1',
          lastError: 'boom',
        },
      ],
      maxActiveEntries: 20,
    });
    // The note carries the model guidance: server-local semantics + cancel ownership.
    expect(res.content[0].text).toMatch(/server-local/i);
    expect(res.content[0].text).toMatch(/cancel/i);
  });
});

// ── hammoc_schedule_cancel ───────────────────────────────────────────────────────────────

describe('hammoc_schedule_cancel — ownership (AC6)', () => {
  const cancelWith = async (
    entries: PromptScheduleEntry[],
    id: string,
    deps = makeDeps(),
  ): Promise<{ res: Awaited<ReturnType<ToolHandler>>; deps: ScheduleToolDeps }> => {
    (deps.schedule.list as ReturnType<typeof vi.fn>).mockResolvedValue({ entries, maxActiveEntries: 20 });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SCHEDULE_CANCEL_TOOL)!.handler({ id }, extraFor(CTX));
    return { res, deps };
  };

  it('cancels a reservation this session CREATED (createdBySessionId match)', async () => {
    const entry = activeEntry({
      createdBySessionId: 'sess-1',
      target: { kind: 'new-session', projectSlug: 'proj', workingDirectory: '/abs/proj' },
    });
    const { res, deps } = await cancelWith([entry], 'entry-1');
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toEqual({ message: expect.any(String), cancelled: true, id: 'entry-1' });
    expect(deps.schedule.cancel).toHaveBeenCalledWith('entry-1');
  });

  it('cancels a reservation TARGETING this session, whoever created it', async () => {
    const entry = activeEntry({
      target: { kind: 'session', sessionId: 'sess-1', projectSlug: 'proj', workingDirectory: '/abs/proj' },
      // no createdBySessionId — e.g. user-created via the UI entrance
    });
    const { res, deps } = await cancelWith([entry], 'entry-1');
    expect(res.isError).toBeUndefined();
    expect(deps.schedule.cancel).toHaveBeenCalledWith('entry-1');
  });

  it("REFUSES an unrelated session's reservation without calling the service (security axis)", async () => {
    const entry = activeEntry({ createdBySessionId: 'someone-else' }); // target is other-sess too
    const { res, deps } = await cancelWith([entry], 'entry-1');
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/another session/i);
    // The refusal must not disclose WHOSE it is.
    expect(res.content[0].text).not.toContain('someone-else');
    expect(res.content[0].text).not.toContain('other-sess');
    expect(deps.schedule.cancel).not.toHaveBeenCalled();
  });

  it('refuses an id not among the ACTIVE reservations (fail-closed — ownership unverifiable)', async () => {
    const { res, deps } = await cancelWith([], 'ghost-id');
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not found among active reservations/i);
    expect(deps.schedule.cancel).not.toHaveBeenCalled();
  });

  it('maps the lookup-to-cancel race (service not-active) to a clear message', async () => {
    const deps = makeDeps();
    (deps.schedule.cancel as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false, kind: 'not-active' });
    const entry = activeEntry({ createdBySessionId: 'sess-1' });
    const { res } = await cancelWith([entry], 'entry-1', deps);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/no longer active/i);
  });

  it('errors when the call carries no session binding', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SCHEDULE_CANCEL_TOOL)!.handler({ id: 'x' }, extraFor(undefined));
    expect(res.isError).toBe(true);
    expect(deps.schedule.list).not.toHaveBeenCalled();
    expect(deps.schedule.cancel).not.toHaveBeenCalled();
  });
});

// ── Story 64.5: another project's existing conversation → a human confirmation card ───────

describe("Story 64.5 — a reservation on another project's existing conversation raises a confirmation card", () => {
  type Res = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
  const TARGET = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
  const OTHER = { projectSlug: 'other', originalPath: '/abs/other' };
  const AT = BASE + 60_000;
  const CLAUDE_CEILING = { provider: 'claude' as const, mode: 'acceptEdits' as const, codex: { approvalPolicy: 'untrusted' as const, sandboxPolicy: 'workspace-write' as const } };

  function setup(over: Partial<ScheduleToolDeps> = {}) {
    const ledger = new HumanConfirmationLedger({
      handlers: { 'runner-resume': createDeferredCallHandler(), 'tool-call': createDeferredCallHandler(), 'run-level': createDeferredCallHandler() },
      notifyOpened: vi.fn(),
      now: () => Date.now(),
    });
    const requestConfirmation = vi.fn((input: Parameters<NonNullable<ScheduleToolDeps['requestConfirmation']>>[0]) => ledger.request(input));
    const deps = makeDeps({
      resolveProjectBySlug: vi.fn(async (slug: string) => (slug === 'other' ? OTHER : null)),
      sessionExists: vi.fn(async (path: string, id: string) => path === '/abs/other' && id === TARGET),
      callerHasPerson: vi.fn(() => true),
      requestConfirmation,
      ceilingOf: vi.fn(() => CLAUDE_CEILING),
      conversationTitle: vi.fn(async (_slug: string, id: string) => (id === TARGET ? 'Target chat' : 'Caller chat')),
      isRunnerHeld: vi.fn(() => false),
      getTargetPermissionMode: vi.fn(async (): Promise<PermissionMode> => 'bypassPermissions'),
      now: () => BASE,
      ...over,
    });
    const tools = captureTools(deps);
    const create = (over2: Record<string, unknown> = {}, ctx: typeof CTX = CTX) =>
      tools.get(HAMMOC_SCHEDULE_CREATE_TOOL)!.handler(baseArgs({ sessionId: TARGET, projectSlug: 'other', ...over2 }), extraFor(ctx)) as Promise<Res>;
    const cardIdOf = (r: Res) => (r.structuredContent?.confirmation as { cardId: string }).cardId;
    return { ledger, deps, create, cardIdOf, requestConfirmation };
  }

  it.each<[string, PermissionMode, PermissionMode | undefined, PermissionMode]>([
    ['Ask', 'default', undefined, 'default'],
    ['Auto', 'acceptEdits', undefined, 'acceptEdits'],
    ['Auto, a narrower mode requested', 'acceptEdits', 'default', 'default'],
    ['Bypass', 'bypassPermissions', undefined, 'bypassPermissions'],
    ['Plan', 'plan', undefined, 'plan'],
    ['Codex Auto', 'auto', undefined, 'auto'],
  ])('%s caller: a card (nothing reserved) that shows where, when and with which permission', async (_name, callerMode, requested, recorded) => {
    const codex = callerMode === 'auto';
    const { ledger, deps, create, cardIdOf } = setup({
      getSessionPermissionMode: vi.fn(() => callerMode),
      ceilingOf: vi.fn(() =>
        codex
          ? { provider: 'codex' as const, mode: 'auto' as const, codex: { approvalPolicy: 'auto' as const, sandboxPolicy: 'workspace-write' as const } }
          : { ...CLAUDE_CEILING, mode: callerMode },
      ),
    });
    const res = await create(requested ? { permissionMode: requested } : {});
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toMatch(/^Awaiting a person/);
    expect(res.content[0].text).toContain(`reserve a prompt on conversation ${TARGET} of project "other" (next fire ${new Date(AT).toISOString()})`);
    expect(res.content[0].text).toContain('hammoc_schedule_list');
    expect(res.structuredContent?.confirmation).toMatchObject({ status: 'open', action: 'tool-call', target: { tool: HAMMOC_SCHEDULE_CREATE_TOOL, projectSlug: 'other', sessionId: TARGET } });
    expect(deps.schedule.create).not.toHaveBeenCalled();
    const card = ledger.get(cardIdOf(res))!;
    expect(card.action).toBe('tool-call');
    const content = card.content as ToolCallConfirmationContent;
    expect(content).toMatchObject({
      toolName: HAMMOC_SCHEDULE_CREATE_TOOL,
      toolTitle: 'Create a prompt reservation',
      global: false,
      projectSlugs: ['other'],
      sessions: [{ sessionId: TARGET, title: 'Target chat' }],
      effect: { kind: 'schedule', nextFireAt: AT, recurrence: { kind: 'once', at: AT }, mode: recorded, targetMode: 'bypassPermissions' },
      callerCeiling: codex ? 'auto × workspace-write' : callerMode,
      screen: 'schedules',
      screenHint: 'Settings › Schedules',
      callerTitle: 'Caller chat',
      reasons: ['other-project-session'],
    });
    expect(content.grade).toBeUndefined();
    expect((content.effect as { runnerHeld?: true }).runnerHeld).toBeUndefined();
    expect(content.items.find((i) => i.name === 'prompt')?.value).toBe('check the build');
  });

  it('nobody behind the call (runner / scheduled / unattended turn) → refused, no card', async () => {
    const { deps, create, requestConfirmation } = setup({ callerHasPerson: vi.fn(() => false) });
    const res = await create();
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/needs a person's approval, and nobody is behind this call/);
    expect(res.content[0].text).toMatch(/newSession: true[\s\S]*Settings › Schedules[\s\S]*hammoc_chain_push/);
    expect(requestConfirmation).not.toHaveBeenCalled();
    expect(deps.schedule.create).not.toHaveBeenCalled();

    const bare = setup({ requestConfirmation: undefined });
    expect((await bare.create()).content[0].text).toMatch(/nobody is behind this call/);
  });

  const CALLER_UUID = 'cccccccc-dddd-4eee-8fff-000000000000';
  it.each<[string, Partial<ScheduleToolDeps>, Record<string, unknown>, RegExp | string, typeof CTX?]>([
    ['the target is not in that project', { sessionExists: vi.fn(async () => false) }, {}, /not found in project "other"/],
    ['an unregistered slug', {}, { projectSlug: 'ghost' }, /not registered/],
    ['a malformed slug', {}, { projectSlug: '/etc/passwd' }, /not a valid project slug/],
    ['a malformed session id', {}, { sessionId: 'nope' }, /not a valid session id/],
    ['an unparsable once.at', {}, { recurrence: { kind: 'once', at: 'garbage' } }, /Could not parse once\.at/],
    ['a once time already past', {}, { recurrence: { kind: 'once', at: BASE - 1 } }, /already in the past/],
    ['an out-of-range daily hour', {}, { recurrence: { kind: 'daily', hour: 25, minute: 0 } }, /Invalid recurrence: daily\.hour/],
    ['an interval under 5 minutes', {}, { recurrence: { kind: 'interval', hours: 0.05 } }, /Invalid recurrence: interval\.hours must be at least/],
    ["the caller's permission is unknown", { getSessionPermissionMode: vi.fn(() => undefined) }, {}, UNKNOWN_CALLER_PERMISSION_REFUSAL],
    ['a mode broader than the caller', {}, { permissionMode: 'bypassPermissions' }, /permission escalation blocked: requested mode "bypassPermissions"/],
    [
      "a recorded mode broader than the target conversation's mode now",
      { getSessionPermissionMode: vi.fn(() => 'auto' as const), getTargetPermissionMode: vi.fn(async () => 'default' as const) },
      {},
      /recorded with mode "auto", broader than conversation .* current mode "default"[\s\S]*Pass `permissionMode` at or below/,
    ],
    [
      "a recorded mode (the caller's, inherited) broader than the target conversation's mode now",
      { getTargetPermissionMode: vi.fn(async () => 'default' as const) },
      {},
      /recorded with mode "acceptEdits", broader than conversation .* current mode "default"/,
    ],
    ['sessionId with newSession', {}, { newSession: true }, /not both/],
    ["the caller's own id with another project", {}, { sessionId: CALLER_UUID }, /not found in project "other"/, { ...CTX, sessionId: CALLER_UUID }],
  ])('refused, no card: %s', async (_name, over, args, expected, ctx) => {
    const { deps, create, requestConfirmation } = setup(over);
    const res = await create(args, ctx);
    expect(res.isError).toBe(true);
    if (typeof expected === 'string') expect(res.content[0].text).toBe(expected);
    else expect(res.content[0].text).toMatch(expected);
    expect(requestConfirmation).not.toHaveBeenCalled();
    expect(deps.schedule.create).not.toHaveBeenCalled();
  });

  it('a projectSlug naming the calling project is the same-project reservation (made at once, no card)', async () => {
    const { deps, create, requestConfirmation } = setup({ sessionExists: vi.fn(async (path: string) => path === '/abs/proj') });
    const res = await create({ projectSlug: process.platform === 'win32' ? 'PROJ' : 'proj' });
    expect(res.isError).toBeUndefined();
    expect(requestConfirmation).not.toHaveBeenCalled();
    const input = vi.mocked(deps.schedule.create).mock.calls[0][0];
    expect(input.target).toEqual({ kind: 'session', sessionId: TARGET, projectSlug: 'proj', workingDirectory: '/abs/proj' });
  });

  it('approval makes the reservation once — as the calling conversation, on the other project\'s conversation', async () => {
    const { ledger, deps, create, cardIdOf } = setup();
    const res = await create({ permissionMode: 'default' });
    const done = await ledger.settle(cardIdOf(res), 'sess-1', true);
    expect(done.ok && done.card.status).toBe('approved');
    expect(done.ok && done.card.outcome?.summary).toMatch(/^Reservation new-entry created — fires at /);
    expect(deps.schedule.create).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.schedule.create).mock.calls[0][0]).toEqual({
      prompt: 'check the build',
      target: { kind: 'session', sessionId: TARGET, projectSlug: 'other', workingDirectory: '/abs/other' },
      recurrence: { kind: 'once', at: AT },
      authorityMode: 'acceptEdits',
      codexPolicyCap: { approvalPolicy: 'untrusted', sandboxPolicy: 'workspace-write' },
      origin: 'mcp',
      createdBySessionId: 'sess-1',
      requestedMode: 'default',
    });
  });

  it.each<[string, Partial<ScheduleToolDeps>, string]>([
    ['the target conversation is gone', { sessionExists: vi.fn(async () => false) }, 'gone'],
    ['the project was unregistered', { resolveProjectBySlug: vi.fn(async () => null) }, 'gone'],
    ['the target cannot be read', { resolveProjectBySlug: vi.fn(async () => { throw new Error('disk'); }) }, 'failed'],
  ])('approval re-reads: %s → %s, nothing reserved', async (_name, later, status) => {
    const { ledger, deps, create, cardIdOf } = setup();
    const res = await create();
    Object.assign(deps, later);
    const done = await ledger.settle(cardIdOf(res), 'sess-1', true);
    expect(done.ok && done.card.status).toBe(status);
    expect(deps.schedule.create).not.toHaveBeenCalled();
  });

  it("approval: the caller's mode changed the recorded mode → asked again with it; the next approval makes it", async () => {
    const { ledger, deps, create, cardIdOf } = setup();
    const id = cardIdOf(await create());
    deps.getSessionPermissionMode = vi.fn(() => 'default' as const);
    const first = await ledger.settle(id, 'sess-1', true);
    expect(first.ok && first.card).toMatchObject({ status: 'open', reasked: true, content: { effect: { mode: 'default' } } });
    expect(deps.schedule.create).not.toHaveBeenCalled();
    const second = await ledger.settle(id, 'sess-1', true);
    expect(second.ok && second.card.status).toBe('approved');
    expect(vi.mocked(deps.schedule.create).mock.calls[0][0].authorityMode).toBe('default');
  });

  it("approval: the caller narrowed below the requested mode → failed with the clamp's reason, not asked again", async () => {
    const { ledger, deps, create, cardIdOf } = setup();
    const id = cardIdOf(await create({ permissionMode: 'acceptEdits' }));
    deps.getSessionPermissionMode = vi.fn(() => 'default' as const);
    const done = await ledger.settle(id, 'sess-1', true);
    expect(done.ok && done.card).toMatchObject({ status: 'failed', outcome: { reason: expect.stringMatching(/permission escalation blocked/) } });
    expect(deps.schedule.create).not.toHaveBeenCalled();
  });

  it("approval: the caller's mode cannot be read → made with the card's mode and Codex cap", async () => {
    const { ledger, deps, create, cardIdOf } = setup();
    const id = cardIdOf(await create());
    deps.getSessionPermissionMode = vi.fn(() => undefined);
    deps.getSessionCodexPolicyCap = vi.fn(() => ({ approvalPolicy: 'never' as const, sandboxPolicy: 'danger-full-access' as const }));
    const done = await ledger.settle(id, 'sess-1', true);
    expect(done.ok && done.card.status).toBe('approved');
    expect(vi.mocked(deps.schedule.create).mock.calls[0][0]).toMatchObject({
      authorityMode: 'acceptEdits',
      codexPolicyCap: { approvalPolicy: 'untrusted', sandboxPolicy: 'workspace-write' },
    });
  });

  it("approval: the target narrowed below the recorded mode → failed with that reason; a target change that still passes → made, not asked again", async () => {
    const narrowed = setup();
    const id = narrowed.cardIdOf(await narrowed.create());
    narrowed.deps.getTargetPermissionMode = vi.fn(async () => 'default' as const);
    const done = await narrowed.ledger.settle(id, 'sess-1', true);
    expect(done.ok && done.card).toMatchObject({ status: 'failed', outcome: { reason: expect.stringMatching(/broader than conversation/) } });
    expect(narrowed.deps.schedule.create).not.toHaveBeenCalled();

    const passing = setup();
    const id2 = passing.cardIdOf(await passing.create());
    passing.deps.getTargetPermissionMode = vi.fn(async () => 'auto' as const);
    const ok = await passing.ledger.settle(id2, 'sess-1', true);
    expect(ok.ok && ok.card.status).toBe('approved');
  });

  it.each<[string, PromptScheduleCreateResult, RegExp]>([
    ['the active cap', { ok: false, kind: 'cap', limit: 20, activeCount: 20 }, /active-reservation limit/],
    ['a clamp refusal', { ok: false, kind: 'clamp-rejected', reason: 'permission escalation blocked: x' }, /permission escalation blocked/],
    ['a past fire time', { ok: false, kind: 'past-fire-time' }, /already in the past/],
    ['a relocation', { ok: false, kind: 'relocating' }, /being relocated/],
  ])("approval: the service refuses (%s) → failed with the tool's wording", async (_name, refusal, reason) => {
    const { ledger, deps, create, cardIdOf } = setup();
    const id = cardIdOf(await create());
    deps.schedule.create = vi.fn(async () => refusal);
    const done = await ledger.settle(id, 'sess-1', true);
    expect(done.ok && done.card).toMatchObject({ status: 'failed', outcome: { reason: expect.stringMatching(reason) } });
  });

  it('one request, one card: a repeat points at the open card; after approval the same request asks again', async () => {
    const { ledger, create, cardIdOf } = setup();
    const first = await create();
    const again = await create();
    expect(cardIdOf(again)).toBe(cardIdOf(first));
    expect((again.structuredContent?.confirmation as { duplicate?: true }).duplicate).toBe(true);
    await ledger.settle(cardIdOf(first), 'sess-1', true);
    const next = await create();
    expect(cardIdOf(next)).not.toBe(cardIdOf(first));
    expect((next.structuredContent?.confirmation as { duplicate?: true }).duplicate).toBeUndefined();
  });

  it('a run holding the target is shown on the card; a change of holder does not ask again', async () => {
    const { ledger, deps, create, cardIdOf } = setup({ isRunnerHeld: vi.fn(() => true) });
    const res = await create();
    const content = ledger.get(cardIdOf(res))!.content as ToolCallConfirmationContent;
    expect(content.effect).toMatchObject({ kind: 'schedule', runnerHeld: true });
    deps.isRunnerHeld = vi.fn(() => false);
    const done = await ledger.settle(cardIdOf(res), 'sess-1', true);
    expect(done.ok && done.card.status).toBe('approved');
  });

  it('the description and arguments name the card for another project and the fire-time refusal', () => {
    const tools = captureTools(makeDeps());
    const cfg = tools.get(HAMMOC_SCHEDULE_CREATE_TOOL)!.config;
    expect(cfg.description).toMatch(/another project[\s\S]*confirmation card[\s\S]*do not send it again while that card is open/);
    expect(cfg.description).toMatch(/a firing whose recorded mode is broader than the target's mode at that time is refused/);
    expect(cfg.description).not.toMatch(/clamped AGAIN/);
  });
});

// RU-05.2 v2 #16: the target's "mode now" — the request pre-check, the card and the
// approval re-check — is the fire-time ladder's own reading (live stream → remembered
// mode → project mode), so a card never promises what the firing then refuses.
describe('RU-05.2 v2 #16 — another project\'s conversation is judged by the fire-time ladder', () => {
  const TARGET = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
  const AT = BASE + 60_000;

  /** The real service ladder over fake seams. `remembered: undefined` = none / memory off. */
  function ladder(state: { live?: PermissionMode; remembered?: PermissionMode; project: PermissionMode }) {
    return new PromptScheduleService({
      session: {
        isStreaming: () => state.live !== undefined,
        exists: async () => true,
        getLiveMode: () => state.live,
        getRememberedMode: async () => state.remembered,
      },
      project: {
        resolve: async () => ({ originalPath: '/abs/other' }),
        getEffectivePermissionMode: async () => state.project,
        getEffectiveProvider: async () => 'claude',
        getEffectiveCodexDefaults: async () => ({ approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' }),
      },
      now: () => BASE,
    });
  }

  function setup(state: { live?: PermissionMode; remembered?: PermissionMode; project: PermissionMode }) {
    const ledger = new HumanConfirmationLedger({
      handlers: { 'runner-resume': createDeferredCallHandler(), 'tool-call': createDeferredCallHandler(), 'run-level': createDeferredCallHandler() },
      notifyOpened: vi.fn(),
      now: () => Date.now(),
    });
    const service = ladder(state);
    const requestConfirmation = vi.fn((input: Parameters<NonNullable<ScheduleToolDeps['requestConfirmation']>>[0]) => ledger.request(input));
    const deps = makeDeps({
      resolveProjectBySlug: vi.fn(async (slug: string) => (slug === 'other' ? { projectSlug: 'other', originalPath: '/abs/other' } : null)),
      sessionExists: vi.fn(async (path: string, id: string) => path === '/abs/other' && id === TARGET),
      callerHasPerson: vi.fn(() => true),
      requestConfirmation,
      ceilingOf: vi.fn(() => ({ provider: 'claude' as const, mode: 'acceptEdits' as const, codex: { approvalPolicy: 'untrusted' as const, sandboxPolicy: 'workspace-write' as const } })),
      conversationTitle: vi.fn(async () => 'chat'),
      isRunnerHeld: vi.fn(() => false),
      getTargetPermissionMode: (projectPath, sessionId, projectSlug) => service.sessionAuthorityNow(projectPath, sessionId, projectSlug),
      now: () => BASE,
    });
    const tools = captureTools(deps);
    const create = (over: Record<string, unknown> = {}) =>
      tools.get(HAMMOC_SCHEDULE_CREATE_TOOL)!.handler(
        { prompt: 'check the build', recurrence: { kind: 'once', at: AT }, sessionId: TARGET, projectSlug: 'other', ...over },
        extraFor(CTX),
      );
    const targetModeOf = async (res: Awaited<ReturnType<typeof create>>) => {
      const cardId = (res.structuredContent?.confirmation as { cardId: string }).cardId;
      return ((ledger.get(cardId)!.content as ToolCallConfirmationContent).effect as { targetMode: PermissionMode }).targetMode;
    };
    return { ledger, deps, state, create, targetModeOf, requestConfirmation };
  }

  it('project Auto, the rested conversation remembered as Ask: an inherited Auto reservation is refused up front, no card', async () => {
    const { create, requestConfirmation } = setup({ remembered: 'default', project: 'acceptEdits' });
    const res = await create();
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/recorded with mode "acceptEdits", broader than conversation .* current mode "default"/);
    expect(requestConfirmation).not.toHaveBeenCalled();
  });

  it('the card names the remembered mode as the conversation\'s mode now', async () => {
    const { create, targetModeOf } = setup({ remembered: 'default', project: 'acceptEdits' });
    const res = await create({ permissionMode: 'default' });
    expect(res.isError).toBeUndefined();
    expect(await targetModeOf(res)).toBe('default');
  });

  it('project Ask, the conversation remembered as Auto: a card (not a refusal) naming Auto', async () => {
    const { create, targetModeOf } = setup({ remembered: 'acceptEdits', project: 'default' });
    const res = await create();
    expect(res.isError).toBeUndefined();
    expect(await targetModeOf(res)).toBe('acceptEdits');
  });

  it('no remembered mode (memory off) → the project mode; a live stream → the stream mode', async () => {
    const off = setup({ project: 'default' });
    expect((await off.create()).content[0].text).toMatch(/current mode "default"/);
    const live = setup({ live: 'acceptEdits', remembered: 'default', project: 'default' });
    expect(await live.targetModeOf(await live.create())).toBe('acceptEdits');
  });

  it('the remembered mode narrowed between the card and the approval → the approval re-check refuses', async () => {
    const { ledger, deps, state, create } = setup({ remembered: 'acceptEdits', project: 'default' });
    const res = await create();
    const cardId = (res.structuredContent?.confirmation as { cardId: string }).cardId;
    state.remembered = 'default';
    const done = await ledger.settle(cardId, 'sess-1', true);
    expect(done.ok && done.card).toMatchObject({ status: 'failed', outcome: { reason: expect.stringMatching(/broader than conversation/) } });
    expect(deps.schedule.create).not.toHaveBeenCalled();
  });
});

// RU-13.3 v2 #41: a resting Codex conversation's mode now is its own approval × sandbox pair,
// read by the function a live Codex stream uses — not the project's Claude mode.
describe('RU-13.3 v2 #41 — a resting Codex conversation is judged by its own approval × sandbox', () => {
  const TARGET = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
  const AT = BASE + 60_000;

  function setup(pair: CodexPolicyCap | undefined, provider: 'codex' | 'claude' = 'codex') {
    const ledger = new HumanConfirmationLedger({
      handlers: { 'runner-resume': createDeferredCallHandler(), 'tool-call': createDeferredCallHandler(), 'run-level': createDeferredCallHandler() },
      notifyOpened: vi.fn(),
      now: () => Date.now(),
    });
    const slugsAsked: string[] = [];
    const service = new PromptScheduleService({
      session: {
        isStreaming: () => false,
        exists: async () => true,
        getLiveMode: () => undefined,
        getRememberedMode: async () => undefined,
        getCodexPolicy: async (projectSlug) => {
          slugsAsked.push(projectSlug);
          return pair;
        },
        getProvider: async () => provider,
      },
      project: {
        resolve: async () => ({ originalPath: '/abs/other' }),
        getEffectivePermissionMode: async () => 'acceptEdits',
        getEffectiveProvider: async () => 'claude',
        getEffectiveCodexDefaults: async () => ({ approvalPolicy: 'untrusted', sandboxPolicy: 'workspace-write' }),
      },
      now: () => BASE,
    });
    const requestConfirmation = vi.fn((input: Parameters<NonNullable<ScheduleToolDeps['requestConfirmation']>>[0]) => ledger.request(input));
    const deps = makeDeps({
      resolveProjectBySlug: vi.fn(async (slug: string) => (slug === 'other' ? { projectSlug: 'other', originalPath: '/abs/other' } : null)),
      sessionExists: vi.fn(async (path: string, id: string) => path === '/abs/other' && id === TARGET),
      callerHasPerson: vi.fn(() => true),
      requestConfirmation,
      ceilingOf: vi.fn(() => ({ provider: 'claude' as const, mode: 'acceptEdits' as const, codex: { approvalPolicy: 'untrusted' as const, sandboxPolicy: 'workspace-write' as const } })),
      conversationTitle: vi.fn(async () => 'chat'),
      isRunnerHeld: vi.fn(() => false),
      getTargetPermissionMode: (projectPath, sessionId, projectSlug) => service.sessionAuthorityNow(projectPath, sessionId, projectSlug),
      now: () => BASE,
    });
    const tools = captureTools(deps);
    const create = (over: Record<string, unknown> = {}) =>
      tools.get(HAMMOC_SCHEDULE_CREATE_TOOL)!.handler(
        { prompt: 'check the build', recurrence: { kind: 'once', at: AT }, sessionId: TARGET, projectSlug: 'other', ...over },
        extraFor(CTX),
      );
    const targetModeOf = async (res: Awaited<ReturnType<typeof create>>) => {
      const cardId = (res.structuredContent?.confirmation as { cardId: string }).cardId;
      return ((ledger.get(cardId)!.content as ToolCallConfirmationContent).effect as { targetMode: PermissionMode }).targetMode;
    };
    return { create, targetModeOf, requestConfirmation, slugsAsked };
  }

  it('project Edit, the Codex conversation narrowed to Ask: an inherited Edit reservation is refused, no card', async () => {
    const { create, requestConfirmation, slugsAsked } = setup({ approvalPolicy: 'untrusted', sandboxPolicy: 'workspace-write' });
    const res = await create();
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/broader than conversation .* current mode "default"/);
    expect(requestConfirmation).not.toHaveBeenCalled();
    expect(slugsAsked).toContain('other');
  });

  it('the card names the Codex pair, read onto the mode scale', async () => {
    const { create, targetModeOf } = setup({ approvalPolicy: 'never', sandboxPolicy: 'workspace-write' });
    const res = await create();
    expect(res.isError).toBeUndefined();
    expect(await targetModeOf(res)).toBe('acceptEdits');
  });

  it("a Codex conversation whose pair is unreadable takes the project's Codex defaults, not its Claude mode", async () => {
    const { create, requestConfirmation } = setup(undefined);
    const res = await create();
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/current mode "default"/);
    expect(requestConfirmation).not.toHaveBeenCalled();
  });

  it('a Claude conversation keeps the Claude ladder (project mode)', async () => {
    const { create, targetModeOf } = setup(undefined, 'claude');
    expect(await targetModeOf(await create())).toBe('acceptEdits');
  });
});
