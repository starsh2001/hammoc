/**
 * Story 61.1 (AC 4): the grade gate — registration-time declaration checks and the
 * per-call judgment ahead of the handler — driven with fake R1–R5 tools through injected
 * deps (the real roster stays untouched; no Hammoc tool is graded yet).
 */
import { describe, it, expect, vi } from 'vitest';
import path from 'node:path';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BUSY_LIST_CAP, CONFIRMATION_STATUS_TOOLS, GradeTargetError, registerConfirmationStatusTool, registerGradedTool, type GradeGateDeps, type GradedToolSpec } from '../hammocMcpGradeGate.js';
import { HAMMOC_CONFIRMATION_STATUS_TOOL, HAMMOC_MCP_PREFIX, HAMMOC_MCP_TOOL_GRADES, type McpToolGrade } from '../../utils/mcpToolPolicy.js';
import { HumanConfirmationLedger, createDeferredCallHandler } from '../humanConfirmationService.js';
import { UNKNOWN_CEILING, type McpCallCeiling } from '../../utils/mcpGradePolicy.js';

type Handler = (input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;

const CALLER_DIR = path.resolve('/work/caller');

const FAKE_GRADES: Record<string, McpToolGrade | 'existing'> = {
  fake_read: 'R1',
  fake_change: 'R2',
  fake_setting: 'R3',
  fake_hook: 'R4',
  fake_delete: 'R5',
  fake_launch: 'R2',
  hammoc_overview: 'existing',
};
const FAKE_READS = new Set(['fake_read']);

const bypass: McpCallCeiling = { provider: 'claude', mode: 'bypassPermissions', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } };
const ask: McpCallCeiling = { provider: 'claude', mode: 'default', codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } };

function makeDeps(over: Partial<GradeGateDeps> = {}): GradeGateDeps {
  return {
    gradeOf: (name) => FAKE_GRADES[name],
    isReadTool: (name) => FAKE_READS.has(name),
    isRunLaunchTool: (name) => name === `${HAMMOC_MCP_PREFIX}fake_launch`,
    ceilingOf: () => bypass,
    runningTurnSessions: () => [],
    runningRunnerTrees: () => [],
    getSessionPermissionMode: () => 'bypassPermissions',
    takeRunLevelGrant: () => undefined,
    ...over,
  };
}

function capture() {
  const tools = new Map<string, { config: Record<string, unknown>; handler: Handler }>();
  const server = {
    registerTool: (name: string, config: Record<string, unknown>, handler: Handler) => {
      tools.set(name, { config, handler });
    },
  } as unknown as McpServer;
  return { server, tools };
}

function extraFor(ctx?: { sessionId: string; projectSlug?: string; projectPath?: string }) {
  return ctx ? { authInfo: { extra: { hammoc: ctx } } } : {};
}
const CALLER = { sessionId: 'caller', projectSlug: 'caller-proj', projectPath: CALLER_DIR };

function spec(overrides: Partial<GradedToolSpec<z.ZodRawShape>> & Pick<GradedToolSpec<z.ZodRawShape>, 'name' | 'grade'>): GradedToolSpec<z.ZodRawShape> {
  return {
    title: 't',
    description: 'd',
    inputSchema: {},
    target: () => ({}),
    ...overrides,
  };
}

const r5Spec = (over: Partial<GradedToolSpec<z.ZodRawShape>> = {}) =>
  spec({
    name: 'fake_delete',
    grade: 'R5',
    annotations: { destructiveHint: true },
    inputSchema: { projectSlug: z.string(), confirm: z.string() },
    target: (input) => ({ projectSlugs: [String(input.projectSlug)], confirm: String(input.projectSlug) }),
    ...over,
  });

describe('registerGradedTool — declaration checks at registration', () => {
  const ok = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'done' }] }));

  it('registers a well-formed tool of every grade', () => {
    const { server, tools } = capture();
    const deps = makeDeps();
    registerGradedTool(server, spec({ name: 'fake_read', grade: 'R1', annotations: { readOnlyHint: true } }), ok, deps);
    registerGradedTool(server, spec({ name: 'fake_change', grade: 'R2' }), ok, deps);
    registerGradedTool(server, spec({ name: 'fake_setting', grade: 'R3' }), ok, deps);
    registerGradedTool(server, spec({ name: 'fake_hook', grade: 'R4' }), ok, deps);
    registerGradedTool(server, r5Spec(), ok, deps);
    registerGradedTool(server, spec({ name: 'fake_launch', grade: 'R2', launchesRun: true }), ok, deps);
    expect([...tools.keys()]).toEqual(['fake_read', 'fake_change', 'fake_setting', 'fake_hook', 'fake_delete', 'fake_launch']);
  });

  it.each([
    ['not in the roster', spec({ name: 'fake_unknown', grade: 'R2' }), /not in the grade roster/],
    ['an existing tool', spec({ name: 'hammoc_overview', grade: 'R1', annotations: { readOnlyHint: true } }), /existing tool/],
    ['a grade that disagrees with the roster', spec({ name: 'fake_change', grade: 'R4' }), /roster says R2/],
    ['R1 without readOnlyHint', spec({ name: 'fake_read', grade: 'R1' }), /readOnlyHint/],
    ['a side-effect grade with readOnlyHint', spec({ name: 'fake_change', grade: 'R2', annotations: { readOnlyHint: true } }), /readOnlyHint/],
    ['R5 without destructiveHint', r5Spec({ annotations: {} }), /destructiveHint/],
    ['R5 without confirm', r5Spec({ inputSchema: { projectSlug: z.string() } }), /confirm/],
    ['R5 with an optional confirm', r5Spec({ inputSchema: { projectSlug: z.string(), confirm: z.string().optional() } }), /confirm/],
    ['a run launcher outside RUNNER_LAUNCH_TOOL_NAMES', spec({ name: 'fake_change', grade: 'R2', launchesRun: true }), /RUNNER_LAUNCH_TOOL_NAMES/],
  ])('throws for %s', (_label, s, message) => {
    const { server } = capture();
    expect(() => registerGradedTool(server, s, ok, makeDeps())).toThrow(message);
  });

  it('R1 must be a READ_TOOLS member and vice versa', () => {
    const { server } = capture();
    expect(() =>
      registerGradedTool(server, spec({ name: 'fake_read', grade: 'R1', annotations: { readOnlyHint: true } }), ok, makeDeps({ isReadTool: () => false })),
    ).toThrow(/READ_TOOLS/);
    expect(() => registerGradedTool(server, spec({ name: 'fake_change', grade: 'R2' }), ok, makeDeps({ isReadTool: () => true }))).toThrow(/READ_TOOLS/);
  });
});

describe('registerGradedTool — the judgment runs before the handler', () => {
  function setup(s: GradedToolSpec<z.ZodRawShape>, deps: GradeGateDeps) {
    const handler = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'done' }] }));
    const { server, tools } = capture();
    registerGradedTool(server, s, handler, deps);
    return { handler, call: (input: Record<string, unknown>, extra: Record<string, unknown>) => tools.get(s.name)!.handler(input, extra) };
  }

  it('a refusal returns an isError result and never calls the handler', async () => {
    const { handler, call } = setup(spec({ name: 'fake_hook', grade: 'R4' }), makeDeps({ ceilingOf: () => ask }));
    const result = await call({}, extraFor(CALLER));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/only a Bypass session/);
    expect(handler).not.toHaveBeenCalled();
  });

  it('a pass calls the handler with the input and the caller', async () => {
    const { handler, call } = setup(spec({ name: 'fake_hook', grade: 'R4' }), makeDeps());
    const result = await call({ a: 1 }, extraFor(CALLER));
    expect(result.isError).toBeUndefined();
    // The fourth argument is the launch a `launchesRun` tool's gate took (Story 61.3) — none here.
    expect(handler).toHaveBeenCalledWith({ a: 1 }, CALLER, extraFor(CALLER), undefined);
  });

  it('an unbound call: R1 passes, R2+ refused', async () => {
    const read = setup(spec({ name: 'fake_read', grade: 'R1', annotations: { readOnlyHint: true } }), makeDeps());
    expect((await read.call({}, {})).isError).toBeUndefined();
    const ceilingOf = vi.fn(() => bypass);
    const change = setup(spec({ name: 'fake_change', grade: 'R2' }), makeDeps({ ceilingOf }));
    const result = await change.call({}, {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/not bound to a Hammoc session/);
    expect(change.handler).not.toHaveBeenCalled();
    expect(ceilingOf).not.toHaveBeenCalled();
  });

  it('reads the ceiling of the calling session', async () => {
    const ceilingOf = vi.fn((): McpCallCeiling => ({ provider: 'claude', mode: 'plan', codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } }));
    const { call, handler } = setup(spec({ name: 'fake_change', grade: 'R2' }), makeDeps({ ceilingOf }));
    const result = await call({}, extraFor(CALLER));
    expect(ceilingOf).toHaveBeenCalledWith('caller');
    expect(result.content[0].text).toMatch(/read-only/);
    expect(handler).not.toHaveBeenCalled();
  });

  // Story 64.1: no stream and no resident engine — refused as unknown, not as read-only.
  it('an unknown ceiling refuses R2 and says the permission cannot be read', async () => {
    const { call, handler } = setup(spec({ name: 'fake_change', grade: 'R2' }), makeDeps({ ceilingOf: () => UNKNOWN_CEILING }));
    const result = await call({}, extraFor(CALLER));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('no turn in progress');
    expect(result.content[0].text).not.toMatch(/read-only/);
    expect(handler).not.toHaveBeenCalled();
  });

  it("a resident engine's Bypass ceiling (after the turn ended) passes R4", async () => {
    const { call, handler } = setup(spec({ name: 'fake_hook', grade: 'R4' }), makeDeps({ ceilingOf: () => bypass }));
    expect((await call({}, extraFor(CALLER))).isError).toBeUndefined();
    expect(handler).toHaveBeenCalled();
  });

  it('R5: confirm from the input is checked against the declared target', async () => {
    const { call, handler } = setup(r5Spec(), makeDeps());
    expect((await call({ projectSlug: 'p2', confirm: 'p1' }, extraFor(CALLER))).isError).toBe(true);
    expect(handler).not.toHaveBeenCalled();
    expect((await call({ projectSlug: 'p2', confirm: 'p2' }, extraFor(CALLER))).isError).toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('R5 worktree-destructive: other conversations and runner runs refuse; the caller\'s own turn does not', async () => {
    const s = r5Spec({ worktreeDestructive: true });
    const input = { projectSlug: 'p2', confirm: 'p2' };

    const own = setup(s, makeDeps({ runningTurnSessions: () => ['caller'] }));
    expect((await own.call(input, extraFor(CALLER))).isError).toBeUndefined();

    const other = setup(s, makeDeps({ runningTurnSessions: () => ['caller', 'someone-else'] }));
    const r1 = await other.call(input, extraFor(CALLER));
    expect(r1.isError).toBe(true);
    expect(r1.content[0].text).toMatch(/1 running turn/);

    const runs = vi.fn(() => [{ instanceId: 'r1', displayName: 'a' }, { instanceId: 'r2', displayName: 'b' }]);
    const runner = setup(s, makeDeps({ runningRunnerTrees: runs }));
    const r2 = await runner.call(input, extraFor(CALLER));
    expect(r2.isError).toBe(true);
    expect(runs).toHaveBeenCalledWith('p2');
  });

  it('R5 refuses the caller\'s own project path', async () => {
    const s = r5Spec({ target: (input) => ({ projectPaths: [String(input.path)], confirm: String(input.path) }), inputSchema: { path: z.string(), confirm: z.string() } });
    const { call } = setup(s, makeDeps());
    const parent = path.dirname(CALLER_DIR);
    const result = await call({ path: parent, confirm: parent }, extraFor(CALLER));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/own project folder/);
  });

  it('alsoRequireBypass stacks on R5', async () => {
    const s = r5Spec({ alsoRequireBypass: true });
    const input = { projectSlug: 'p2', confirm: 'p2' };
    expect((await setup(s, makeDeps({ ceilingOf: () => ask })).call(input, extraFor(CALLER))).isError).toBe(true);
    expect((await setup(s, makeDeps()).call(input, extraFor(CALLER))).isError).toBeUndefined();
  });

  it('passes the screen place into R3 refusals, in English', async () => {
    const s = spec({ name: 'fake_setting', grade: 'R3', screen: 'cli-path', target: () => ({ change: { kind: 'opaque' } }) });
    const result = await setup(s, makeDeps({ ceilingOf: () => ask })).call({}, extraFor(CALLER));
    expect(result.content[0].text).toContain('(Settings — advanced — Claude CLI path)');
  });
});

describe('registerGradedTool — a launch tool takes its run level first (Story 61.3, AC 6)', () => {
  const launchSpec = spec({ name: 'fake_launch', grade: 'R2', launchesRun: true });
  const plainSpec = spec({ name: 'fake_change', grade: 'R2' });
  function setup(s: GradedToolSpec<z.ZodRawShape>, deps: GradeGateDeps) {
    const handler = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'done' }] }));
    const { server, tools } = capture();
    registerGradedTool(server, s, handler, deps);
    return { handler, call: (input: Record<string, unknown>, extra: Record<string, unknown>) => tools.get(s.name)!.handler(input, extra) };
  }

  it("the conversation's own level (Auto / Bypass) goes to the handler, no pick consumed", async () => {
    const takeRunLevelGrant = vi.fn(() => undefined);
    const { handler, call } = setup(launchSpec, makeDeps({ getSessionPermissionMode: () => 'auto', takeRunLevelGrant }));
    expect((await call({}, extraFor(CALLER))).isError).toBeUndefined();
    expect(handler).toHaveBeenCalledWith({}, CALLER, extraFor(CALLER), { runLevel: 'auto' });
    expect(takeRunLevelGrant).not.toHaveBeenCalled();
  });

  it("an Ask conversation takes the pick from this call's approval card", async () => {
    const takeRunLevelGrant = vi.fn(() => 'bypassPermissions' as const);
    const { handler, call } = setup(launchSpec, makeDeps({ getSessionPermissionMode: () => 'default', ceilingOf: () => bypass, takeRunLevelGrant }));
    await call({}, extraFor(CALLER));
    expect(takeRunLevelGrant).toHaveBeenCalledWith('caller');
    expect(handler).toHaveBeenCalledWith({}, CALLER, extraFor(CALLER), { runLevel: 'bypassPermissions' });
  });

  it('no level → refused before the grade judgment, handler not called', async () => {
    const ceilingOf = vi.fn(() => bypass);
    const { handler, call } = setup(launchSpec, makeDeps({ getSessionPermissionMode: () => 'default', ceilingOf }));
    const result = await call({}, extraFor(CALLER));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/no permission level was picked/);
    expect(ceilingOf).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('a call the judgment refuses still uses up its own pick', async () => {
    const takeRunLevelGrant = vi.fn(() => 'auto' as const);
    const { handler, call } = setup(launchSpec, makeDeps({ getSessionPermissionMode: () => 'plan', ceilingOf: () => ({ ...ask, mode: 'plan' }), takeRunLevelGrant }));
    const result = await call({}, extraFor(CALLER));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/read-only/);
    expect(takeRunLevelGrant).toHaveBeenCalledTimes(1);
    expect(handler).not.toHaveBeenCalled();
  });

  // Story 64.1: the caller's permission unknown (no stream, no resident engine).
  it('unknown, no pick → refused with the unknown text at the run-level step', async () => {
    const ceilingOf = vi.fn(() => UNKNOWN_CEILING);
    const { handler, call } = setup(launchSpec, makeDeps({ getSessionPermissionMode: () => undefined, ceilingOf }));
    const result = await call({}, extraFor(CALLER));
    expect(result.content[0].text).toContain('no turn in progress');
    expect(ceilingOf).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('unknown with a pick → the common threshold refuses with the unknown text; the pick is used up', async () => {
    const takeRunLevelGrant = vi.fn(() => 'auto' as const);
    const { handler, call } = setup(launchSpec, makeDeps({ getSessionPermissionMode: () => undefined, ceilingOf: () => UNKNOWN_CEILING, takeRunLevelGrant }));
    const result = await call({}, extraFor(CALLER));
    expect(result.content[0].text).toContain('no turn in progress');
    expect(takeRunLevelGrant).toHaveBeenCalledTimes(1);
    expect(handler).not.toHaveBeenCalled();
  });

  it.each(['auto', 'bypassPermissions'] as const)("a resident engine at %s launches at that level, no pick consumed", async (mode) => {
    const takeRunLevelGrant = vi.fn(() => undefined);
    const ceiling: McpCallCeiling = { provider: 'claude', mode, codex: bypass.codex };
    const { handler, call } = setup(launchSpec, makeDeps({ getSessionPermissionMode: () => mode, ceilingOf: () => ceiling, takeRunLevelGrant }));
    expect((await call({}, extraFor(CALLER))).isError).toBeUndefined();
    expect(handler).toHaveBeenCalledWith({}, CALLER, extraFor(CALLER), { runLevel: mode });
    expect(takeRunLevelGrant).not.toHaveBeenCalled();
  });

  it('an unbound call is refused by the run-level check first (nothing to take a pick from)', async () => {
    const takeRunLevelGrant = vi.fn(() => 'auto' as const);
    const { handler, call } = setup(launchSpec, makeDeps({ getSessionPermissionMode: () => undefined, takeRunLevelGrant }));
    const result = await call({}, {});
    expect(result.isError).toBe(true);
    expect(takeRunLevelGrant).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('a tool that starts no run never touches the picks', async () => {
    const takeRunLevelGrant = vi.fn(() => 'auto' as const);
    const getSessionPermissionMode = vi.fn(() => 'default' as const);
    const { handler, call } = setup(plainSpec, makeDeps({ getSessionPermissionMode, takeRunLevelGrant }));
    await call({}, extraFor(CALLER));
    expect(takeRunLevelGrant).not.toHaveBeenCalled();
    expect(getSessionPermissionMode).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledWith({}, CALLER, extraFor(CALLER), undefined);
  });
});

describe('registerGradedTool — a target read from state (Story 61.4, AC 7)', () => {
  function setup(s: GradedToolSpec<z.ZodRawShape>, deps: GradeGateDeps) {
    const handler = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'done' }] }));
    const { server, tools } = capture();
    registerGradedTool(server, s, handler, deps);
    return { handler, call: (input: Record<string, unknown>, extra: Record<string, unknown>) => tools.get(s.name)!.handler(input, extra) };
  }

  it('an async target is awaited and judged (R3 narrowing allowed, widening refused off Bypass)', async () => {
    const narrowing = spec({
      name: 'fake_setting',
      grade: 'R3',
      target: async () => ({ change: { kind: 'permission-mode', current: 'acceptEdits', next: 'default' } }),
    });
    const widening = spec({
      name: 'fake_setting',
      grade: 'R3',
      target: async () => ({ change: { kind: 'permission-mode', current: 'default', next: 'acceptEdits' } }),
    });
    const ok = setup(narrowing, makeDeps({ ceilingOf: () => ask }));
    expect((await ok.call({}, extraFor(CALLER))).isError).toBeUndefined();
    expect(ok.handler).toHaveBeenCalledTimes(1);
    const refused = setup(widening, makeDeps({ ceilingOf: () => ask }));
    expect((await refused.call({}, extraFor(CALLER))).content[0].text).toMatch(/only a Bypass session/);
    expect(refused.handler).not.toHaveBeenCalled();
  });

  it('an async R5 target declares the folder: the own project is refused', async () => {
    const s = r5Spec({ target: async () => ({ projectSlugs: ['p2'], projectPaths: [path.join(CALLER_DIR, 'inner')], confirm: 'p2' }) });
    const { handler, call } = setup(s, makeDeps());
    expect((await call({ projectSlug: 'p2', confirm: 'p2' }, extraFor(CALLER))).content[0].text).toMatch(/own project folder/);
    expect(handler).not.toHaveBeenCalled();
  });

  it('GradeTargetError → refused with its message, handler not called', async () => {
    const s = spec({ name: 'fake_change', grade: 'R2', target: async () => { throw new GradeTargetError('Project "x" is not a registered project'); } });
    const { handler, call } = setup(s, makeDeps());
    const result = await call({}, extraFor(CALLER));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('Project "x" is not a registered project');
    expect(handler).not.toHaveBeenCalled();
  });

  it('any other throw → refused (fail-closed), handler not called', async () => {
    const s = spec({ name: 'fake_change', grade: 'R2', target: () => { throw new Error('disk gone'); } });
    const { handler, call } = setup(s, makeDeps());
    const result = await call({}, extraFor(CALLER));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/could not be read/);
    expect(handler).not.toHaveBeenCalled();
  });

  it('a launch tool still takes its run level before an async target is read', async () => {
    const order: string[] = [];
    const takeRunLevelGrant = vi.fn(() => { order.push('pick'); return 'auto' as const; });
    const s = spec({ name: 'fake_launch', grade: 'R2', launchesRun: true, target: async () => { order.push('target'); return {}; } });
    const { handler, call } = setup(s, makeDeps({ getSessionPermissionMode: () => 'default', takeRunLevelGrant }));
    await call({}, extraFor(CALLER));
    expect(order).toEqual(['pick', 'target']);
    expect(handler).toHaveBeenCalledWith({}, CALLER, extraFor(CALLER), { runLevel: 'auto' });
  });
});

// ── Story 64.3: a person is asked instead ─────────────────────────────────────────────────

describe('registerGradedTool — needs Bypass, a person behind the call → a tool-call card (Story 64.3, AC 5–8, 12)', () => {
  const autoCodex: McpCallCeiling = { provider: 'codex', mode: 'auto', codex: { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' } };
  const plan: McpCallCeiling = { provider: 'claude', mode: 'plan', codex: ask.codex };

  /** A real ledger behind the gate: raise through the deps, answer as the socket layer does. */
  function setup(s: GradedToolSpec<z.ZodRawShape>, over: Partial<GradeGateDeps> = {}, handlerResult?: () => Promise<{ content: Array<{ type: 'text'; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean }>) {
    const ledger = new HumanConfirmationLedger({
      handlers: { 'runner-resume': createDeferredCallHandler(), 'tool-call': createDeferredCallHandler(), 'run-level': createDeferredCallHandler() },
      notifyOpened: vi.fn(),
      now: () => Date.now(),
    });
    const handler = vi.fn(handlerResult ?? (async () => ({ content: [{ type: 'text' as const, text: 'Changed it. Next time too.\n{}' }] })));
    const { server, tools } = capture();
    const deps = makeDeps({
      ceilingOf: () => ask,
      getSessionPermissionMode: () => 'default',
      callerHasPerson: () => true,
      requestConfirmation: (input) => ledger.request(input),
      conversationTitle: async () => 'Caller convo',
      ...over,
    });
    registerGradedTool(server, s, handler as never, deps);
    const call = (input: Record<string, unknown>, ctx: typeof CALLER = CALLER) =>
      tools.get(s.name)!.handler(input, extraFor(ctx)) as Promise<{ isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> }>;
    const cardIdOf = (r: { structuredContent?: Record<string, unknown> }) => (r.structuredContent?.confirmation as { cardId: string }).cardId;
    return { ledger, handler, call, cardIdOf };
  }

  const r3 = (change: Record<string, unknown> = { kind: 'permission-mode', current: 'default', next: 'bypassPermissions' }) =>
    spec({ name: 'fake_setting', grade: 'R3', screen: 'global-permissions', inputSchema: { mode: z.string(), projectSlug: z.string().optional() }, target: (input) => ({ projectSlugs: [String(input.projectSlug ?? 'caller-proj')], change: change as never }) });
  const r4 = () => spec({ name: 'fake_hook', grade: 'R4', inputSchema: { name: z.string() }, target: () => ({ projectSlugs: ['caller-proj'] }) });

  it.each<[string, GradedToolSpec<z.ZodRawShape>, Record<string, unknown>]>([
    ['R3 widening', r3(), { mode: 'bypassPermissions' }],
    ['R4', r4(), { name: 'pre-commit' }],
    ['R5 + alsoRequireBypass (confirm right)', r5Spec({ alsoRequireBypass: true }), { projectSlug: 'p2', confirm: 'p2' }],
  ])('#1 %s off Bypass → a card result (not an error, "Awaiting a person"), the handler not called', async (_label, s, input) => {
    const { call, handler, ledger } = setup(s);
    const result = await call(input);
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text.startsWith('Awaiting a person — nothing has been done yet.')).toBe(true);
    expect(result.structuredContent?.confirmation).toMatchObject({ status: 'open', action: 'tool-call' });
    expect(handler).not.toHaveBeenCalled();
    expect(ledger.listOpen()).toHaveLength(1);
  });

  it('#1 the card body: tool, grade, place, now → new, the caller permission, the request, the screen place', async () => {
    const { call, ledger } = setup(r3());
    await call({ mode: 'bypassPermissions' });
    const [card] = ledger.listOpen();
    expect(card.action).toBe('tool-call');
    expect(card.content).toMatchObject({
      toolName: 'fake_setting',
      toolTitle: 't',
      grade: 'R3',
      global: false,
      projectSlugs: ['caller-proj'],
      effect: { kind: 'permission-mode', current: 'default', next: 'bypassPermissions' },
      callerCeiling: 'default',
      items: [{ name: 'mode', value: 'bypassPermissions' }],
      // RU-03.2.2 v2 #13: the place's id (the card names it in the viewer's language) and its English text.
      screen: 'global-permissions',
      screenHint: 'Settings — global permission and safety settings',
      callerTitle: 'Caller convo',
    });
  });

  it('RU-05.4 v2 verify7 new-1: a target of a project and a setting of no project — the pending result names both', async () => {
    const both = spec({ name: 'fake_hook', grade: 'R4', inputSchema: { name: z.string() }, target: () => ({ projectSlugs: ['proj'], global: true }) });
    const { call, ledger } = setup(both);
    const result = await call({ name: 'x' });
    expect(result.content[0].text).toContain('as requested in project "proj" and a setting of no project');
    expect(ledger.listOpen()[0].content).toMatchObject({ global: true, projectSlugs: ['proj'] });
    const globalOnly = setup(spec({ name: 'fake_hook', grade: 'R4', inputSchema: { name: z.string() }, target: () => ({ global: true }) }));
    expect((await globalOnly.call({ name: 'x' })).content[0].text).toContain('as requested (a setting of no project)');
  });

  it('#2 no person behind the call → the needs-Bypass refusal as before, no card', async () => {
    const { call, ledger, handler } = setup(r4(), { callerHasPerson: () => false });
    const result = await call({ name: 'x' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/only a Bypass session/);
    expect(ledger.listOpen()).toEqual([]);
    expect(handler).not.toHaveBeenCalled();
  });

  // Story 64.4 moved work in progress from this refusal to the card's reasons (its own block below).
  it('#3 R5 + Bypass: a wrong confirm is refused before any card', async () => {
    const wrong = setup(r5Spec({ alsoRequireBypass: true }));
    expect((await wrong.call({ projectSlug: 'p2', confirm: 'p1' })).content[0].text).toMatch(/`confirm` must restate/);
    expect(wrong.ledger.listOpen()).toEqual([]);
  });

  it.each<[string, Partial<GradeGateDeps>, GradedToolSpec<z.ZodRawShape>, RegExp]>([
    ['Plan', { ceilingOf: () => plan }, r4(), /read-only/],
    ['an unknown ceiling', { ceilingOf: () => UNKNOWN_CEILING }, r4(), /no turn in progress/],
  ])('#4 %s → refused as before, no card', async (_label, over, s, text) => {
    const { call, ledger } = setup(s, over);
    const result = await call({ name: 'x' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(text);
    expect(ledger.listOpen()).toEqual([]);
  });

  it('#4 an unbound call → refused, no card', async () => {
    const { ledger } = setup(r4());
    const { tools, server } = capture();
    registerGradedTool(server, r4(), vi.fn(), makeDeps({ ceilingOf: () => ask, callerHasPerson: () => true, requestConfirmation: (i) => ledger.request(i) }));
    const result = (await tools.get('fake_hook')!.handler({ name: 'x' }, {})) as { isError?: boolean };
    expect(result.isError).toBe(true);
    expect(ledger.listOpen()).toEqual([]);
  });

  it('#5 a Bypass conversation, a verifiable narrowing → the handler runs at once, no card', async () => {
    const bypassCall = setup(r4(), { ceilingOf: () => bypass });
    await bypassCall.call({ name: 'x' });
    expect(bypassCall.handler).toHaveBeenCalledTimes(1);
    const narrowing = setup(r3({ kind: 'permission-mode', current: 'bypassPermissions', next: 'default' }));
    await narrowing.call({ mode: 'default' });
    expect(narrowing.handler).toHaveBeenCalledTimes(1);
    expect(bypassCall.ledger.listOpen().length + narrowing.ledger.listOpen().length).toBe(0);
  });

  it('#5 Codex Auto (auto × workspace-write) is not Bypass: a project R4 becomes a card', async () => {
    const { call, ledger } = setup(r4(), { ceilingOf: () => autoCodex });
    await call({ name: 'x' });
    expect(ledger.listOpen()[0]).toMatchObject({ action: 'tool-call', content: { callerCeiling: 'auto × workspace-write' } });
  });

  it('RU-05.1 v2 #18: a Codex caller card carries its approval × sandbox values; a Claude caller card does not', async () => {
    const codex = setup(r4(), { ceilingOf: () => autoCodex });
    await codex.call({ name: 'x' });
    expect((codex.ledger.listOpen()[0].content as { callerCodex?: unknown }).callerCodex).toEqual({ approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' });
    const claude = setup(r4(), { ceilingOf: () => ask });
    await claude.call({ name: 'x' });
    const content = claude.ledger.listOpen()[0].content as { callerCeiling: string; callerCodex?: unknown };
    expect(content.callerCeiling).toBe('default');
    expect(content).not.toHaveProperty('callerCodex');
  });

  it('#6 the same input twice → one card; other input → another; the same input from another project → another', async () => {
    const { call, ledger, cardIdOf } = setup(r4());
    const a = await call({ name: 'x' });
    const b = await call({ name: 'x' });
    expect(cardIdOf(b)).toBe(cardIdOf(a));
    expect((b.structuredContent?.confirmation as { duplicate?: true }).duplicate).toBe(true);
    const c = await call({ name: 'y' });
    expect(cardIdOf(c)).not.toBe(cardIdOf(a));
    const d = await call({ name: 'x' }, { sessionId: 'other', projectSlug: 'other-proj', projectPath: path.resolve('/work/other') });
    expect(cardIdOf(d)).not.toBe(cardIdOf(a));
    expect(ledger.listOpen()).toHaveLength(3);
  });

  it('#7 approval → the handler once, with the same input and caller and no run level; approved with the summary', async () => {
    const { call, ledger, handler, cardIdOf } = setup(r4());
    const id = cardIdOf(await call({ name: 'x' }));
    const done = await ledger.settle(id, 'caller', true);
    expect(done.ok && done.card).toMatchObject({ status: 'approved', outcome: { summary: 'Changed it. Next time too.' } });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith({ name: 'x' }, CALLER, {}, undefined);
  });

  it('#8 at approval: the target gone → gone; changed → ask again; work in progress now → ask again with it (Story 64.4)', async () => {
    let state = 'ok';
    const s = spec({
      name: 'fake_delete',
      grade: 'R5',
      annotations: { destructiveHint: true },
      alsoRequireBypass: true,
      worktreeDestructive: true,
      inputSchema: { projectSlug: z.string(), confirm: z.string() },
      target: (input) => {
        if (state === 'gone') throw new GradeTargetError('No such thing any more.');
        return { projectSlugs: [String(input.projectSlug)], confirm: String(input.projectSlug), ...(state === 'changed' ? { sessionIds: ['s-new'] } : {}) };
      },
    });
    let runs = 0;
    const { call, ledger, handler, cardIdOf } = setup(s, { runningRunnerTrees: () => (runs ? [{ instanceId: 'r1', displayName: 'Nightly' }] : []) });
    const input = { projectSlug: 'p2', confirm: 'p2' };

    const gone = cardIdOf(await call(input));
    state = 'gone';
    await ledger.settle(gone, 'caller', true);
    expect(ledger.get(gone)).toMatchObject({ status: 'gone', outcome: { reason: 'No such thing any more.' } });

    state = 'ok';
    const changed = cardIdOf(await call(input));
    state = 'changed';
    const asked = await ledger.settle(changed, 'caller', true);
    expect(asked.ok && asked.card).toMatchObject({ status: 'open', reasked: true });

    state = 'changed';
    runs = 1;
    await ledger.settle(changed, 'caller', true);
    expect(ledger.get(changed)).toMatchObject({ status: 'open', reasked: true, content: { reasons: ['in-progress', 'needs-bypass'], busy: { runs: [{ instanceId: 'r1' }] } } });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    ['a refusal', { isError: true, content: [{ type: 'text' as const, text: 'Refused: the file changed.' }] }, 'Refused: the file changed.'],
    ['supported: false', { content: [{ type: 'text' as const, text: 'Codex conversations cannot rewind files. Nothing changed.\n{}' }], structuredContent: { supported: false } }, 'Codex conversations cannot rewind files. Nothing changed.'],
  ])('#9 the handler answers %s → failed with its text', async (_label, result, reason) => {
    const { call, ledger, cardIdOf } = setup(r4(), {}, async () => result);
    const id = cardIdOf(await call({ name: 'x' }));
    await ledger.settle(id, 'caller', true);
    expect(ledger.get(id)).toMatchObject({ status: 'failed', outcome: { reason } });
  });

  it('#10 after an approval, the same conversation\'s next change of the same kind raises a new card', async () => {
    const { call, ledger, handler, cardIdOf } = setup(r4());
    const first = cardIdOf(await call({ name: 'x' }));
    await ledger.settle(first, 'caller', true);
    const next = await call({ name: 'y' });
    expect(next.isError).toBeUndefined();
    expect(cardIdOf(next)).not.toBe(first);
    expect(handler).toHaveBeenCalledTimes(1);
    // The very same request again is a new card too — the approval is gone.
    const again = await call({ name: 'x' });
    expect(cardIdOf(again)).not.toBe(first);
  });

  describe('ISSUE-170 — a Codex conversation without full access changing something of no project', () => {
    const globalChange = () => spec({ name: 'fake_change', grade: 'R2', inputSchema: { name: z.string() }, target: () => ({ global: true }) });
    const globalDelete = () =>
      spec({
        name: 'fake_delete',
        grade: 'R5',
        annotations: { destructiveHint: true },
        inputSchema: { id: z.string(), confirm: z.string() },
        target: (input) => ({ global: true, confirm: String(input.id) }),
      });

    it('R2 → a card with the narrow-sandbox reason, an ordinary change; the handler waits', async () => {
      const { call, ledger, handler } = setup(globalChange(), { ceilingOf: () => autoCodex });
      const result = await call({ name: 'review' });
      expect(result.isError).toBeUndefined();
      expect(handler).not.toHaveBeenCalled();
      expect(ledger.listOpen()[0]).toMatchObject({
        action: 'tool-call',
        content: {
          grade: 'R2',
          global: true,
          effect: { kind: 'change' },
          reasons: ['narrow-sandbox'],
          callerCeiling: 'auto × workspace-write',
          callerCodex: { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' },
        },
      });
    });

    it('R4 → one card, both reasons, the code-surface effect', async () => {
      const { call, ledger } = setup(spec({ name: 'fake_hook', grade: 'R4', target: () => ({ global: true }) }), { ceilingOf: () => autoCodex });
      await call({ name: 'x' });
      expect(ledger.listOpen()[0]).toMatchObject({ content: { effect: { kind: 'code-surface' }, reasons: ['narrow-sandbox', 'needs-bypass'] } });
    });

    it('R5: the right confirm → a card for a plain deletion; a wrong confirm → that refusal, no card', async () => {
      const right = setup(globalDelete(), { ceilingOf: () => autoCodex });
      await right.call({ id: 'j1', confirm: 'j1' });
      expect(right.ledger.listOpen()[0]).toMatchObject({ content: { effect: { kind: 'delete' }, reasons: ['narrow-sandbox'] } });
      const wrong = setup(globalDelete(), { ceilingOf: () => autoCodex });
      expect((await wrong.call({ id: 'j1', confirm: 'j2' })).content[0].text).toMatch(/`confirm` must restate/);
      expect(wrong.ledger.listOpen()).toEqual([]);
    });

    it('no person behind the call → the global-target refusal as before, no card', async () => {
      const { call, ledger, handler } = setup(globalChange(), { ceilingOf: () => autoCodex, callerHasPerson: () => false });
      const result = await call({ name: 'x' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/belongs to no project/);
      expect(ledger.listOpen()).toEqual([]);
      expect(handler).not.toHaveBeenCalled();
    });

    it('approval → the handler once — the person is not held to the sandbox', async () => {
      const { call, ledger, handler, cardIdOf } = setup(globalChange(), { ceilingOf: () => autoCodex });
      const id = cardIdOf(await call({ name: 'review' }));
      const done = await ledger.settle(id, 'caller', true);
      expect(done.ok && done.card).toMatchObject({ status: 'approved' });
      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledWith({ name: 'review' }, CALLER, {}, undefined);
    });

    it.each<[string, McpCallCeiling]>([
      ['Codex with full access', { provider: 'codex', mode: 'auto', codex: { approvalPolicy: 'on-request', sandboxPolicy: 'danger-full-access' } }],
      ['a Claude Ask conversation', ask],
    ])('%s → the handler at once, no card', async (_label, ceiling) => {
      const { call, ledger, handler } = setup(globalChange(), { ceilingOf: () => ceiling });
      await call({ name: 'x' });
      expect(handler).toHaveBeenCalledTimes(1);
      expect(ledger.listOpen()).toEqual([]);
    });
  });

  it('the status tool named in the result: the read tool of that value, a generic hint for any other', async () => {
    const { call } = setup(r4());
    expect((await call({ name: 'x' })).content[0].text).toContain('approved — check the result with the matching read tool');
    expect(CONFIRMATION_STATUS_TOOLS.hammoc_harness_hook_write).toBe('hammoc_harness_hooks_read');
  });

  // A narrow-sandbox card (ISSUE-170) can stand for any R2 / R5 tool of no project; those use the generic hint.
  it('every tool a card can stand for has a status tool (R3 / R4 + the three R5 + Bypass + the 64.4 working-tree four), each a listed tool', () => {
    const cardable = [
      ...[...HAMMOC_MCP_TOOL_GRADES].filter(([, g]) => g === 'R3' || g === 'R4').map(([n]) => n),
      'hammoc_session_rewind_files',
      'hammoc_harness_hook_delete',
      'hammoc_harness_mcp_server_delete',
      'hammoc_project_delete',
      'hammoc_project_methodology_transition',
      'hammoc_session_cleanup_phantom',
      'hammoc_board_issues_migrate',
    ];
    expect(cardable).toHaveLength(24);
    expect(cardable.filter((n) => !CONFIRMATION_STATUS_TOOLS[n])).toEqual([]);
    expect(Object.values(CONFIRMATION_STATUS_TOOLS).filter((t) => !HAMMOC_MCP_TOOL_GRADES.has(t))).toEqual([]);
  });
});

describe('registerGradedTool — a launch with no run level, a person behind the call → a run-level card (Story 64.3, AC 9, 10, 12)', () => {
  function setup(over: Partial<GradeGateDeps> = {}, s = spec({ name: 'fake_launch', grade: 'R2', launchesRun: true, inputSchema: { projectSlug: z.string().optional() } })) {
    const ledger = new HumanConfirmationLedger({
      handlers: { 'runner-resume': createDeferredCallHandler(), 'tool-call': createDeferredCallHandler(), 'run-level': createDeferredCallHandler() },
      notifyOpened: vi.fn(),
      now: () => Date.now(),
    });
    const handler = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'Started.\n{}' }], structuredContent: { instanceId: 'inst-9', projectSlug: 'caller-proj' } }));
    const takeRunLevelGrant = vi.fn(() => undefined);
    const { server, tools } = capture();
    registerGradedTool(
      server,
      s,
      handler as never,
      makeDeps({
        getSessionPermissionMode: () => 'acceptEdits',
        ceilingOf: () => ({ provider: 'codex', mode: 'acceptEdits', codex: { approvalPolicy: 'never', sandboxPolicy: 'workspace-write' } }),
        takeRunLevelGrant,
        callerHasPerson: () => true,
        requestConfirmation: (input) => ledger.request(input),
        ...over,
      }),
    );
    const call = (input: Record<string, unknown> = {}) => tools.get(s.name)!.handler(input, extraFor(CALLER)) as Promise<{ isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> }>;
    const cardIdOf = (r: { structuredContent?: Record<string, unknown> }) => (r.structuredContent?.confirmation as { cardId: string }).cardId;
    return { ledger, handler, call, cardIdOf, takeRunLevelGrant };
  }

  it('no level → a run-level card once the judgment passes; nothing launched', async () => {
    const { call, ledger, handler } = setup();
    const result = await call();
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toMatch(/^Awaiting a person/);
    expect(ledger.listOpen()[0]).toMatchObject({ action: 'run-level', content: { toolName: 'fake_launch', projectSlug: 'caller-proj', callerMode: 'acceptEdits' } });
    expect(handler).not.toHaveBeenCalled();
  });

  it('approval with Auto → the handler once at Auto; no grant is left; the next launch asks again', async () => {
    const { call, ledger, handler, cardIdOf, takeRunLevelGrant } = setup();
    const id = cardIdOf(await call());
    const done = await ledger.settle(id, 'caller', true, 'auto');
    expect(done.ok && done.card).toMatchObject({ status: 'approved', outcome: { runLevel: 'auto', instanceId: 'inst-9' } });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith({}, CALLER, {}, {
      runLevel: 'auto',
      callerEnvelope: { permissionMode: 'acceptEdits', codexPolicyCap: { approvalPolicy: 'never', sandboxPolicy: 'workspace-write' } },
      // SR-B v2 #6: the call was a person's (a card is raised only with a person behind it) —
      // the launch must not re-judge "whose turn" when the turn is over at approval.
      byPerson: true,
    });
    expect(takeRunLevelGrant).toHaveBeenCalledTimes(1); // the call's own (empty) pick only
    const next = await call();
    expect(cardIdOf(next)).not.toBe(id);
  });

  it('the judgment refuses (a read-only ceiling) → that refusal, no card', async () => {
    const { call, ledger } = setup({ ceilingOf: () => ({ provider: 'codex', mode: 'default', codex: { approvalPolicy: 'never', sandboxPolicy: 'read-only' } }) });
    const result = await call();
    expect(result.content[0].text).toMatch(/read-only/);
    expect(ledger.listOpen()).toEqual([]);
  });

  it('no person behind the call / an unknown permission → the refusal as before', async () => {
    const nobody = setup({ callerHasPerson: () => false });
    expect((await nobody.call()).content[0].text).toMatch(/no permission level was picked/);
    const unknown = setup({ getSessionPermissionMode: () => undefined });
    expect((await unknown.call()).content[0].text).toContain('no turn in progress');
    expect(nobody.ledger.listOpen().length + unknown.ledger.listOpen().length).toBe(0);
  });

  it('RU-05.2 v2 신규-1 — 승인 때 호출 대화 권한을 읽을 수 없어도 처리기는 호출 때 읽은 모드·Codex 상한을 받는다', async () => {
    let mode: ReturnType<GradeGateDeps['getSessionPermissionMode']> = 'acceptEdits';
    let codex: McpCallCeiling['codex'] = { approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' };
    const { call, ledger, handler, cardIdOf } = setup({
      getSessionPermissionMode: () => mode,
      ceilingOf: () => ({ provider: 'codex', mode: 'acceptEdits', codex }),
    });
    const id = cardIdOf(await call());
    // The calling turn ended: a Codex conversation is not resident, so nothing reads any more.
    mode = undefined;
    codex = { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' };
    await ledger.settle(id, 'caller', true, 'auto');
    expect(handler).toHaveBeenCalledWith({}, CALLER, {}, {
      runLevel: 'auto',
      callerEnvelope: { permissionMode: 'acceptEdits', codexPolicyCap: { approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' } },
      byPerson: true,
    });
  });

  it('the handler refuses at approval → failed with its text', async () => {
    const { call, ledger, handler, cardIdOf } = setup();
    handler.mockImplementationOnce(async () => ({ isError: true, content: [{ type: 'text' as const, text: 'No such script.' }] }) as never);
    const id = cardIdOf(await call());
    await ledger.settle(id, 'caller', true, 'bypassPermissions');
    expect(ledger.get(id)).toMatchObject({ status: 'failed', outcome: { reason: 'No such script.' } });
  });
});

// ── Story 64.4: work in progress where a working-tree change acts → a card ──────────────────

describe('registerGradedTool — work in progress, a person behind the call → a tool-call card (Story 64.4)', () => {
  const autoCodex: McpCallCeiling = { provider: 'codex', mode: 'auto', codex: { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' } };
  const auto: McpCallCeiling = { provider: 'claude', mode: 'auto', codex: bypass.codex };
  const plan: McpCallCeiling = { provider: 'claude', mode: 'plan', codex: ask.codex };
  const RUN = (id: string, name = `Run ${id}`) => ({ instanceId: id, displayName: name });

  type Result = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };

  /** Live work the test moves between calls and approvals. */
  function setup(s: GradedToolSpec<z.ZodRawShape>, over: Partial<GradeGateDeps> = {}, handlerResult?: () => Promise<Result>) {
    const work = { turns: ['caller', 'busy-1'] as string[], runs: [RUN('r1', 'Nightly')] as Array<{ instanceId: string; displayName: string }> };
    const ledger = new HumanConfirmationLedger({
      handlers: { 'runner-resume': createDeferredCallHandler(), 'tool-call': createDeferredCallHandler(), 'run-level': createDeferredCallHandler() },
      notifyOpened: vi.fn(),
      now: () => Date.now(),
    });
    const handler = vi.fn(handlerResult ?? (async () => ({ content: [{ type: 'text' as const, text: 'Cleaned up. Two went.\n{}' }] })));
    const { server, tools } = capture();
    registerGradedTool(
      server,
      s,
      handler as never,
      makeDeps({
        ceilingOf: () => auto,
        callerHasPerson: () => true,
        requestConfirmation: (input) => ledger.request(input),
        conversationTitle: async (_slug, id) => `Title ${id}`,
        runningTurnSessions: () => [...work.turns],
        runningRunnerTrees: () => [...work.runs],
        ...over,
      }),
    );
    const call = (input: Record<string, unknown>) => tools.get(s.name)!.handler(input, extraFor(CALLER)) as Promise<Result>;
    const cardIdOf = (r: Result) => (r.structuredContent?.confirmation as { cardId: string }).cardId;
    return { ledger, handler, call, cardIdOf, work };
  }

  const tidy = (over: Partial<GradedToolSpec<z.ZodRawShape>> = {}) => r5Spec({ worktreeDestructive: true, ...over });
  const INPUT = { projectSlug: 'p2', confirm: 'p2' };
  const REWIND_INPUT = { sessionId: 'target-convo', confirm: 'target-convo' };
  const rewind = () =>
    spec({
      name: 'fake_delete',
      grade: 'R5',
      annotations: { destructiveHint: true },
      worktreeDestructive: true,
      alsoRequireBypass: true,
      screen: 'rewind-button',
      inputSchema: { sessionId: z.string(), confirm: z.string() },
      target: (input) => ({ sessionIds: [String(input.sessionId)], projectSlugs: ['p2'], confirm: String(input.sessionId) }),
    });

  it.each([
    ['Ask', ask],
    ['Auto', auto],
    ['Bypass', bypass],
    ['Codex auto × workspace-write', autoCodex],
  ])('#1 %s: a card (not an error) with the work listed and the working-tree effect; the handler not called', async (_label, ceiling) => {
    const { call, ledger, handler } = setup(tidy(), { ceilingOf: () => ceiling });
    const result = await call(INPUT);
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text.startsWith('Awaiting a person — nothing has been done yet.')).toBe(true);
    expect(result.content[0].text).toContain('approve fake_delete ("t") in project "p2" while 1 other conversation turn(s) and 1 script run(s) are in progress');
    expect(handler).not.toHaveBeenCalled();
    const [card] = ledger.listOpen();
    expect(card).toMatchObject({
      action: 'tool-call',
      content: {
        reasons: ['in-progress'],
        effect: { kind: 'worktree' },
        busy: { sessions: [{ projectSlug: 'p2', sessionId: 'busy-1', title: 'Title busy-1' }], runs: [{ projectSlug: 'p2', instanceId: 'r1', name: 'Nightly' }], moreSessions: 0, moreRuns: 0 },
      },
    });
    expect(card.action === 'tool-call' && card.content.runsBlock).toBeFalsy();
  });

  it('#1 a long list: the first few and how many more; a project delete says to stop its runs first', async () => {
    const { call, ledger, work } = setup(tidy({ refusedWhileRunsLive: true }));
    work.turns = ['caller', ...Array.from({ length: 7 }, (_, i) => `t${i}`)];
    work.runs = Array.from({ length: 6 }, (_, i) => RUN(`r${i}`));
    const result = await call(INPUT);
    expect(result.content[0].text).toContain('while 7 other conversation turn(s) and 6 script run(s) are in progress');
    const [card] = ledger.listOpen();
    if (card.action !== 'tool-call') throw new Error('not a tool-call card');
    expect(card.content.busy?.sessions).toHaveLength(BUSY_LIST_CAP);
    expect(card.content.busy).toMatchObject({ moreSessions: 2, moreRuns: 1 });
    expect(card.content.runsBlock).toBe(true);
  });

  it('#1 a project delete with only other turns running → no stop-first line', async () => {
    const { call, ledger, work } = setup(tidy({ refusedWhileRunsLive: true }));
    work.runs = [];
    await call(INPUT);
    const [card] = ledger.listOpen();
    expect(card.action === 'tool-call' && card.content.runsBlock).toBeFalsy();
  });

  it('#2 no person behind the call / work that cannot be counted → the in-progress refusal as before', async () => {
    const nobody = setup(tidy(), { callerHasPerson: () => false });
    const r1 = await nobody.call(INPUT);
    expect(r1.isError).toBe(true);
    expect(r1.content[0].text).toMatch(/work is in progress in the target project — 1 running turn\(s\) of other conversations, 1 script run\(s\)/);
    const uncounted = setup(tidy({ target: (input) => ({ confirm: String(input.projectSlug) }) }));
    const r2 = await uncounted.call(INPUT);
    expect(r2.content[0].text).toMatch(/could not be checked/);
    expect(nobody.ledger.listOpen().length + uncounted.ledger.listOpen().length).toBe(0);
    expect(nobody.handler).not.toHaveBeenCalled();
    expect(uncounted.handler).not.toHaveBeenCalled();
  });

  const ownProject = tidy({
    inputSchema: { path: z.string(), confirm: z.string() },
    target: (input) => ({ projectSlugs: ['p2'], projectPaths: [String(input.path)], confirm: String(input.path) }),
  });
  const parent = path.dirname(CALLER_DIR);
  it.each<[string, Partial<GradeGateDeps>, Record<string, unknown>, GradedToolSpec<z.ZodRawShape> | undefined, RegExp]>([
    ['a wrong confirm', {}, { projectSlug: 'p2', confirm: 'p1' }, undefined, /`confirm` must restate/],
    ['the own project', {}, { path: parent, confirm: parent }, ownProject, /own project folder/],
    ['Plan', { ceilingOf: () => plan }, INPUT, undefined, /read-only/],
    ['an unknown ceiling', { ceilingOf: () => UNKNOWN_CEILING }, INPUT, undefined, /no turn in progress/],
  ])('#3 %s with work in progress → refused as before, no card', async (_label, over, input, s, text) => {
    const { call, ledger, handler } = setup(s ?? tidy(), over);
    const result = await call(input);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(text);
    expect(ledger.listOpen()).toEqual([]);
    expect(handler).not.toHaveBeenCalled();
  });

  it('#4 a rewind whose own conversation is answering → no card, the in-progress refusal', async () => {
    const { call, ledger, work } = setup(rewind());
    work.turns = ['target-convo', 'busy-1'];
    const result = await call(REWIND_INPUT);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/work is in progress/);
    expect(ledger.listOpen()).toEqual([]);
  });

  it('#5 a rewind off Bypass while other work runs → one card, both reasons, the rewind effect; a Bypass caller → the in-progress reason only', async () => {
    const off = setup(rewind());
    const result = await off.call(REWIND_INPUT);
    expect(result.isError).toBeUndefined();
    expect(off.ledger.listOpen()).toHaveLength(1);
    expect(off.ledger.listOpen()[0]).toMatchObject({ content: { reasons: ['in-progress', 'needs-bypass'], effect: { kind: 'rewind' }, sessions: [{ sessionId: 'target-convo' }] } });
    const on = setup(rewind(), { ceilingOf: () => bypass });
    await on.call(REWIND_INPUT);
    expect(on.ledger.listOpen()[0]).toMatchObject({ content: { reasons: ['in-progress'], effect: { kind: 'worktree' } } });
  });

  it.each(['none', 'some', 'all'] as const)('#6 approval with %s of the listed work ended → the handler once (same input, caller), approved', async (end) => {
    const { call, ledger, handler, cardIdOf, work } = setup(tidy());
    const id = cardIdOf(await call(INPUT));
    if (end !== 'none') work.runs = [];
    if (end === 'all') work.turns = ['caller'];
    const done = await ledger.settle(id, 'caller', true);
    expect(done.ok && done.card).toMatchObject({ status: 'approved', outcome: { summary: 'Cleaned up. Two went.' } });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(INPUT, CALLER, {}, undefined);
  });

  it('#7 work the card did not show → ask again with the list as it is now; approve again → runs', async () => {
    const { call, ledger, handler, cardIdOf, work } = setup(tidy());
    const id = cardIdOf(await call(INPUT));
    work.turns = ['caller', 'busy-1', 'busy-2'];
    const asked = await ledger.settle(id, 'caller', true);
    expect(asked.ok && asked.card).toMatchObject({ status: 'open', reasked: true });
    const card = ledger.get(id)!;
    expect(card.action === 'tool-call' && card.content.busy?.sessions.map((s) => s.sessionId)).toEqual(['busy-1', 'busy-2']);
    expect(handler).not.toHaveBeenCalled();
    await ledger.settle(id, 'caller', true);
    expect(ledger.get(id)).toMatchObject({ status: 'approved' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('#7 asked again, then the newly shown work ends → runs without asking once more', async () => {
    const { call, ledger, handler, cardIdOf, work } = setup(tidy());
    const id = cardIdOf(await call(INPUT));
    work.runs = [RUN('r1', 'Nightly'), RUN('r2')];
    await ledger.settle(id, 'caller', true);
    expect(ledger.get(id)).toMatchObject({ status: 'open', reasked: true });
    work.runs = [RUN('r1', 'Nightly')];
    await ledger.settle(id, 'caller', true);
    expect(ledger.get(id)).toMatchObject({ status: 'approved' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  const turnRunning = async (): Promise<Result> => ({ isError: true, content: [{ type: 'text', text: 'A turn is running in conversation target-convo — wait for it to end.' }] });

  it.each([
    ['an in-progress card (Ask)', ask],
    ['an in-progress card (Bypass)', bypass],
  ])('#7a %s approved while its own conversation started answering → no asking again; failed with the handler text', async (_label, ceiling) => {
    const { call, ledger, cardIdOf, work, handler } = setup(rewind(), { ceilingOf: () => ceiling }, turnRunning);
    const id = cardIdOf(await call(REWIND_INPUT));
    work.turns = ['caller', 'busy-1', 'target-convo'];
    await ledger.settle(id, 'caller', true);
    expect(ledger.get(id)).toMatchObject({ status: 'failed', outcome: { reason: 'A turn is running in conversation target-convo — wait for it to end.' } });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('#7a a 64.3 Bypass card (nothing ran when raised) approved while its own conversation started answering → failed with the handler text', async () => {
    const { call, ledger, cardIdOf, work } = setup(rewind(), { ceilingOf: () => ask }, turnRunning);
    work.turns = ['caller'];
    work.runs = [];
    const id = cardIdOf(await call(REWIND_INPUT));
    expect(ledger.get(id)).toMatchObject({ content: { reasons: ['needs-bypass'], effect: { kind: 'rewind' } } });
    work.turns = ['caller', 'target-convo'];
    await ledger.settle(id, 'caller', true);
    expect(ledger.get(id)).toMatchObject({ status: 'failed', outcome: { reason: 'A turn is running in conversation target-convo — wait for it to end.' } });
  });

  it('#8 at approval: the target gone → gone; changed → ask again; the handler refuses (a live run) → failed with its text', async () => {
    let state = 'ok';
    const s = tidy({
      refusedWhileRunsLive: true,
      target: (input) => {
        if (state === 'gone') throw new GradeTargetError('No such project any more.');
        return { projectSlugs: [String(input.projectSlug)], confirm: String(input.projectSlug), ...(state === 'changed' ? { projectPaths: [path.resolve('/work/moved')] } : {}) };
      },
    });
    const live = async (): Promise<Result> => ({ isError: true, content: [{ type: 'text', text: 'Nothing was deleted: a script run is still live in project "p2". Stop it (hammoc_runner_stop) or wait for it, then call again.' }] });
    const { call, ledger, cardIdOf, handler } = setup(s, {}, live);
    const gone = cardIdOf(await call(INPUT));
    state = 'gone';
    await ledger.settle(gone, 'caller', true);
    expect(ledger.get(gone)).toMatchObject({ status: 'gone', outcome: { reason: 'No such project any more.' } });
    state = 'ok';
    const changed = cardIdOf(await call(INPUT));
    state = 'changed';
    await ledger.settle(changed, 'caller', true);
    expect(ledger.get(changed)).toMatchObject({ status: 'open', reasked: true });
    expect(handler).not.toHaveBeenCalled();
    await ledger.settle(changed, 'caller', true);
    expect(ledger.get(changed)).toMatchObject({ status: 'failed' });
    expect(ledger.get(changed)?.outcome?.reason).toMatch(/still live/);
  });

  it('#9 a 64.3 rewind Bypass card (no work when raised) approved while other work now runs → ask again with the in-progress reason and the list', async () => {
    const { call, ledger, cardIdOf, work, handler } = setup(rewind(), { ceilingOf: () => ask });
    work.turns = ['caller'];
    work.runs = [];
    const id = cardIdOf(await call(REWIND_INPUT));
    work.runs = [RUN('r7', 'Deploy')];
    await ledger.settle(id, 'caller', true);
    expect(ledger.get(id)).toMatchObject({ status: 'open', reasked: true, content: { reasons: ['in-progress', 'needs-bypass'], effect: { kind: 'rewind' }, busy: { runs: [{ instanceId: 'r7', name: 'Deploy' }] } } });
    expect(handler).not.toHaveBeenCalled();
  });

  it('#10 the same request twice → the same card; after an approval, the next working-tree change with work running → a new card', async () => {
    const { call, ledger, cardIdOf } = setup(tidy());
    const a = await call(INPUT);
    const b = await call(INPUT);
    expect(cardIdOf(b)).toBe(cardIdOf(a));
    expect((b.structuredContent?.confirmation as { duplicate?: true }).duplicate).toBe(true);
    await ledger.settle(cardIdOf(a), 'caller', true);
    const next = await call({ projectSlug: 'p3', confirm: 'p3' });
    expect(next.isError).toBeUndefined();
    expect(cardIdOf(next)).not.toBe(cardIdOf(a));
    expect(cardIdOf(await call(INPUT))).not.toBe(cardIdOf(a));
  });

  it('#11 nothing running / a Bypass rewind with nothing running → the handler at once, no card', async () => {
    const idle = setup(tidy());
    idle.work.turns = ['caller'];
    idle.work.runs = [];
    expect((await idle.call(INPUT)).isError).toBeUndefined();
    expect(idle.handler).toHaveBeenCalledTimes(1);
    const rw = setup(rewind(), { ceilingOf: () => bypass });
    rw.work.turns = [];
    rw.work.runs = [];
    await rw.call(REWIND_INPUT);
    expect(rw.handler).toHaveBeenCalledTimes(1);
    expect(idle.ledger.listOpen().length + rw.ledger.listOpen().length).toBe(0);
  });
});

// RU-05.1 v2 #13: the "Awaiting a person" result told the model, unconditionally, never to send
// the request again, and no tool could read how the card ended — a denied card stayed "awaiting
// approval" for the model, which then refused the person's own retry.
describe('RU-05.1 v2 #13 — a card is "do not send again" only while open, and its end is readable', () => {
  function setup() {
    const ledger = new HumanConfirmationLedger({
      handlers: { 'runner-resume': createDeferredCallHandler(), 'tool-call': createDeferredCallHandler(), 'run-level': createDeferredCallHandler() },
      notifyOpened: vi.fn(),
      now: () => Date.now(),
    });
    const handler = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'Changed the hook.\n{}' }] }));
    const { server, tools } = capture();
    registerGradedTool(
      server,
      spec({ name: 'fake_hook', grade: 'R4', inputSchema: { name: z.string() }, target: () => ({ projectSlugs: ['caller-proj'] }) }),
      handler as never,
      makeDeps({ ceilingOf: () => ask, getSessionPermissionMode: () => 'default', callerHasPerson: () => true, requestConfirmation: (input) => ledger.request(input), conversationTitle: async () => undefined }),
    );
    registerConfirmationStatusTool(
      server,
      async (sessionId, cardId) => ledger.readFor(sessionId, cardId),
      makeDeps({ gradeOf: (n) => HAMMOC_MCP_TOOL_GRADES.get(n), isReadTool: (n) => n === HAMMOC_CONFIRMATION_STATUS_TOOL }),
    );
    type R = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
    const call = (name: string, input: Record<string, unknown>, ctx: typeof CALLER = CALLER) => tools.get(name)!.handler(input, extraFor(ctx)) as Promise<R>;
    const cardIdOf = (r: R) => (r.structuredContent?.confirmation as { cardId: string }).cardId;
    return { ledger, handler, call, cardIdOf, tools };
  }

  it('the pending result scopes "do not send it again" to the open card and names the outcome tool with the card id', async () => {
    const { call, cardIdOf } = setup();
    const r = await call('fake_hook', { name: 'pre-commit' });
    const id = cardIdOf(r);
    expect(r.content[0].text).toMatch(/While that card is open, do not send the same request again/);
    expect(r.content[0].text).toContain(`${HAMMOC_CONFIRMATION_STATUS_TOOL} (cardId "${id}")`);
    expect(r.content[0].text).toMatch(/denied or ended without running — call again only if the person still wants it \(a new card is raised\)/);
    expect(r.content[0].text).not.toMatch(/(^|\. )Do not send the same request again/);
  });

  it('open → denied is readable; the request after a denial raises a new card', async () => {
    const { call, cardIdOf, ledger, handler } = setup();
    const id = cardIdOf(await call('fake_hook', { name: 'pre-commit' }));
    const open = await call(HAMMOC_CONFIRMATION_STATUS_TOOL, { cardId: id });
    expect(open.isError).toBeUndefined();
    expect(open.structuredContent).toMatchObject({ cardId: id, status: 'open', action: 'tool-call', tool: 'fake_hook' });
    await ledger.settle(id, 'caller', false);
    const denied = await call(HAMMOC_CONFIRMATION_STATUS_TOOL, { cardId: id });
    expect(denied.structuredContent).toMatchObject({ status: 'denied', settledAt: expect.any(String) });
    expect(denied.content[0].text).toMatch(/denied it — nothing was done\. Call the tool again only if the person asks for it again/);
    const again = await call('fake_hook', { name: 'pre-commit' });
    expect(cardIdOf(again)).not.toBe(id);
    expect((again.structuredContent?.confirmation as { duplicate?: boolean }).duplicate).toBeUndefined();
    expect(handler).not.toHaveBeenCalled();
  });

  it('approved carries the result line', async () => {
    const { call, cardIdOf, ledger } = setup();
    const id = cardIdOf(await call('fake_hook', { name: 'pre-commit' }));
    await ledger.settle(id, 'caller', true);
    const done = await call(HAMMOC_CONFIRMATION_STATUS_TOOL, { cardId: id });
    expect(done.structuredContent).toMatchObject({ status: 'approved', outcome: { summary: 'Changed the hook.' } });
    expect(done.content[0].text).toMatch(/is approved: Changed the hook\./);
  });

  it("another conversation's card and an unknown id answer alike (unknown), and no binding is refused", async () => {
    const { call, cardIdOf } = setup();
    const id = cardIdOf(await call('fake_hook', { name: 'pre-commit' }));
    const other = await call(HAMMOC_CONFIRMATION_STATUS_TOOL, { cardId: id }, { sessionId: 'someone-else', projectSlug: 'caller-proj', projectPath: CALLER_DIR });
    const unknown = await call(HAMMOC_CONFIRMATION_STATUS_TOOL, { cardId: 'no-such-card' });
    expect(other.structuredContent).toEqual({ message: expect.any(String), cardId: id, status: 'unknown' });
    expect(unknown.structuredContent).toMatchObject({ status: 'unknown' });
    const note = (r: { content: Array<{ text: string }> }, cardId: string) => r.content[0].text.split('\n')[0].replace(cardId, 'X');
    expect(note(other, id)).toBe(note(unknown, 'no-such-card'));
    expect(other.content[0].text).toMatch(/server memory only[\s\S]*Read the target/);
  });
});
