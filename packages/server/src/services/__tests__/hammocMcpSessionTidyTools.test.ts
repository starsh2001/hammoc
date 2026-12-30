/**
 * Story 61.5: unit coverage for the Hammoc MCP session-tidy tools (and the conversation
 * permission-mode tool) via injected fake deps — target resolution (own / another project,
 * unknown slug, unbound, foreign / malformed conversation id, canonical slug), bounding, the
 * R5 confirm / self / skip / in-progress judgments through the real grade gate, the runner
 * step and own-turn checks, and the R3 change judged against every value it overwrites.
 */
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { z } from 'zod';
import type { PermissionMode, ProjectInfo, PromptChainItem } from '@hammoc/shared';
import {
  HAMMOC_CHAIN_CLEAR_TOOL,
  HAMMOC_CHAIN_LIST_TOOL,
  HAMMOC_CHAIN_REMOVE_TOOL,
  HAMMOC_CHAIN_REORDER_TOOL,
  HAMMOC_SESSION_CLEANUP_PHANTOM_TOOL,
  HAMMOC_SESSION_DELETE_TOOL,
  HAMMOC_SESSION_ENGINE_RESTART_TOOL,
  HAMMOC_SESSION_EXPORT_TOOL,
  HAMMOC_SESSION_MARK_ALL_READ_TOOL,
  HAMMOC_SESSION_MCP_RELOAD_TOOL,
  HAMMOC_SESSION_PERMISSION_MODE_TOOL,
  HAMMOC_SESSION_PIN_TOOL,
  HAMMOC_SESSION_RENAME_TOOL,
  HAMMOC_TASK_KILL_TOOL,
  HAMMOC_TASK_OUTPUT_TOOL,
  SESSION_TIDY_TOOL_LIMITS,
  defaultSessionTidyToolDeps,
  narrowestFor,
  registerSessionTidyTools,
  type SessionTidyToolDeps,
} from '../hammocMcpSessionTidyTools.js';
import type { GradeGateDeps } from '../hammocMcpGradeGate.js';
import { projectService } from '../projectService.js';
import { CROSS_PROJECT_NOTICE, RUNNER_LAUNCH_TOOL_NAMES, classifyHammocMcpTool, gradeOf } from '../../utils/mcpToolPolicy.js';
import type { McpCallCeiling } from '../../utils/mcpGradePolicy.js';

// ── Harness ──────────────────────────────────────────────────────────────────────────────

type Res = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
type Handler = (input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<Res>;
interface Captured {
  config: { inputSchema?: Record<string, z.ZodType>; annotations?: Record<string, unknown> };
  handler: Handler;
}

const bypass: McpCallCeiling = { provider: 'claude', mode: 'bypassPermissions', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } };
const askCeiling: McpCallCeiling = { provider: 'claude', mode: 'default', codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } };
const autoCeiling: McpCallCeiling = { provider: 'claude', mode: 'auto', codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } };
const planCeiling: McpCallCeiling = { provider: 'claude', mode: 'plan', codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } };
const codexWorkspace: McpCallCeiling = { provider: 'codex', mode: 'acceptEdits', codex: { approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' } };
const codexFull: McpCallCeiling = { provider: 'codex', mode: 'bypassPermissions', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } };

function makeGateDeps(over: Partial<GradeGateDeps> = {}): GradeGateDeps {
  return {
    gradeOf,
    isReadTool: (name) => classifyHammocMcpTool(name) === 'read',
    isRunLaunchTool: (name) => RUNNER_LAUNCH_TOOL_NAMES.has(name),
    ceilingOf: () => bypass,
    runningTurnSessions: () => [],
    runningRunnerTrees: () => [],
    getSessionPermissionMode: () => 'bypassPermissions',
    takeRunLevelGrant: () => undefined,
    ...over,
  };
}

const SELF = '00000000-0000-4000-8000-000000000001';
const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const C = '00000000-0000-4000-8000-00000000000c';
const FOREIGN = '00000000-0000-4000-8000-0000000000ff';
const OTHER_S = '00000000-0000-4000-8000-0000000000e1';

const OWN_DIR = path.resolve('/abs/proj');
const OTHER_DIR = path.resolve('/abs/other');
const INFOS: Record<string, ProjectInfo> = {
  Proj: { projectSlug: 'Proj', originalPath: OWN_DIR, sessionCount: 1, lastModified: '', isBmadProject: true },
  'other-proj': { projectSlug: 'other-proj', originalPath: OTHER_DIR, sessionCount: 1, lastModified: '', isBmadProject: false },
};
/** Conversations by (canonical) project. */
const SESSIONS: Record<string, string[]> = { Proj: [SELF, A, B, C], 'other-proj': [OTHER_S] };

const item = (id: string, status: PromptChainItem['status'], content = `prompt ${id}`): PromptChainItem => ({ id, status, content, createdAt: 1 });

function makeDeps(over: Partial<SessionTidyToolDeps> = {}): SessionTidyToolDeps {
  return {
    resolveProjectBySlug: vi.fn(async (slug: string) => INFOS[slug === 'proj' ? 'Proj' : slug] ?? null),
    canonicalProjectSlug: vi.fn(async (slug: string) => (slug.toLowerCase() === 'proj' ? 'Proj' : INFOS[slug] ? slug : null)),
    getActiveStreamMetaByProject: vi.fn(() => []),
    sessionFileExists: vi.fn((slug: string, id: string) => (SESSIONS[slug] ?? []).includes(id)),
    listFilelessSessionIds: vi.fn(async () => new Set<string>()),
    getSessionProvider: vi.fn(async () => 'claude' as const),
    isSessionStreaming: vi.fn(() => false),
    getRunnerOwner: vi.fn(() => undefined),
    isRunnerStepInProgress: vi.fn(async () => false),
    exportSession: vi.fn(async () => ({ markdown: '# Conversation\nhello', sessionName: 'Login bug', provider: 'claude' as const })),
    readTaskOutput: vi.fn(async (_s, _id, toolUseId) => ({ toolUseId, tail: 'line 1\nline 2', totalBytes: 14, available: true })),
    killTask: vi.fn(async (_s, _id, toolUseId) => ({ toolUseId, matched: true, killedPids: [42], skippedPids: [] })),
    getChainSnapshot: vi.fn(async () => [item('c1', 'pending'), item('c2', 'pending'), item('f1', 'failed')]),
    getChainHalt: vi.fn(() => undefined),
    getChainItems: vi.fn(() => [item('c1', 'pending'), item('c2', 'pending')]),
    reorderChain: vi.fn((_id, ids) => [...ids]),
    removeChainItem: vi.fn((_id, itemId) => ({ removed: item(itemId, 'pending'), stoppedTurn: false, failureRemoval: Promise.resolve(true) })),
    clearChain: vi.fn(() => ({ cleared: [item('c1', 'pending'), item('c2', 'pending')], stoppedTurn: false, failureClear: Promise.resolve(true) })),
    updateSessionName: vi.fn(async (_s, _id, name) => name),
    updateSessionPin: vi.fn(async (_s, _id, pinned) => pinned),
    markAllRead: vi.fn(async () => [A, B]),
    deleteSessions: vi.fn(async (_s, ids) => ({ deleted: ids.length, failed: 0 })),
    cleanupPhantom: vi.fn(async () => 3),
    getLiveSessionPermissionMode: vi.fn(() => undefined),
    readSessionPermissions: vi.fn(async () => ({})),
    getEffectivePermissionMode: vi.fn(async () => 'acceptEdits' as PermissionMode),
    getQueuedChainPermissionModes: vi.fn(() => []),
    getRunnerWatchModes: vi.fn(() => []),
    applyPermissionMode: vi.fn(async (_id, mode) => ({ ok: true as const, appliedMode: mode, diverged: false, engineApplied: false })),
    broadcastPermissionMode: vi.fn(),
    reloadMcp: vi.fn(async () => ({ outcome: 'reloaded' as const, added: ['cloudflare'], removed: [], errors: {}, reconnected: [], servers: [{ name: 'cloudflare', status: 'connected', tools: 8 }] })),
    restartEngine: vi.fn(async () => ({ outcome: 'scheduled' as const })),
    ...over,
  };
}

function capture(deps: SessionTidyToolDeps, gate: GradeGateDeps = makeGateDeps()) {
  const tools = new Map<string, Captured>();
  const server = {
    registerTool: (name: string, config: Captured['config'], handler: Handler) => tools.set(name, { config, handler }),
  } as unknown as McpServer;
  registerSessionTidyTools(server, deps, gate);
  return tools;
}

// The binding slug arrives in another casing than the project folder (RU-05 #10).
const CTX = { sessionId: SELF, projectSlug: 'proj', projectPath: OWN_DIR };
const extraFor = (ctx?: Record<string, unknown>) => (ctx ? { authInfo: { extra: { hammoc: ctx } } } : {});

function run(tools: Map<string, Captured>, name: string, args: Record<string, unknown>, ctx: Record<string, unknown> | null = CTX) {
  const t = tools.get(name);
  if (!t) throw new Error(`${name} not registered`);
  return t.handler(args, extraFor(ctx ?? undefined));
}

const R1 = [HAMMOC_SESSION_EXPORT_TOOL, HAMMOC_TASK_OUTPUT_TOOL, HAMMOC_CHAIN_LIST_TOOL];
const R5 = [HAMMOC_CHAIN_REMOVE_TOOL, HAMMOC_CHAIN_CLEAR_TOOL, HAMMOC_SESSION_DELETE_TOOL, HAMMOC_SESSION_CLEANUP_PHANTOM_TOOL];
const ALL = [
  ...R1,
  HAMMOC_SESSION_RENAME_TOOL,
  HAMMOC_SESSION_PIN_TOOL,
  HAMMOC_SESSION_MARK_ALL_READ_TOOL,
  HAMMOC_TASK_KILL_TOOL,
  HAMMOC_CHAIN_REORDER_TOOL,
  ...R5,
  HAMMOC_SESSION_PERMISSION_MODE_TOOL,
  HAMMOC_SESSION_MCP_RELOAD_TOOL,
  HAMMOC_SESSION_ENGINE_RESTART_TOOL,
];

// ── registration ─────────────────────────────────────────────────────────────────────────

describe('registration', () => {
  it('registers the fifteen tools through the grade gate (roster checks pass)', () => {
    const tools = capture(makeDeps());
    expect([...tools.keys()].sort()).toEqual([...ALL].sort());
    for (const name of R1) expect(tools.get(name)!.config.annotations).toMatchObject({ readOnlyHint: true });
    for (const name of R5) expect(tools.get(name)!.config.annotations).toMatchObject({ destructiveHint: true });
    for (const name of ALL) expect(RUNNER_LAUNCH_TOOL_NAMES.has(`mcp__hammoc__${name}`)).toBe(false);
  });

  it('the permission mode tool takes exactly the selector modes', () => {
    const schema = capture(makeDeps()).get(HAMMOC_SESSION_PERMISSION_MODE_TOOL)!.config.inputSchema!;
    for (const m of ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']) expect(schema.mode.safeParse(m).success).toBe(true);
    expect(schema.mode.safeParse('dontAsk').success).toBe(false);
  });
});

// ── target resolution ─────────────────────────────────────────────────────────────────────

describe('target project and conversation', () => {
  it('own project via the binding — services get the canonical slug; no notice', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_CHAIN_LIST_TOOL, { sessionId: A });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent).toMatchObject({ projectSlug: 'Proj', total: 3 });
    expect(r.structuredContent!.notice).toBeUndefined();
    expect(deps.sessionFileExists).toHaveBeenCalledWith('Proj', A);
    const pin = await run(capture(deps), HAMMOC_SESSION_PIN_TOOL, { sessionId: A, pinned: true });
    expect(pin.isError).toBeUndefined();
    expect(deps.updateSessionPin).toHaveBeenCalledWith('Proj', A, true);
  });

  it('another project — R1 results carry the cross-project notice', async () => {
    const tools = capture(makeDeps());
    for (const [name, extra] of [
      [HAMMOC_SESSION_EXPORT_TOOL, {}],
      [HAMMOC_TASK_OUTPUT_TOOL, { toolUseId: 'toolu_abcd' }],
      [HAMMOC_CHAIN_LIST_TOOL, {}],
    ] as const) {
      const r = await run(tools, name, { sessionId: OTHER_S, projectSlug: 'other-proj', ...extra });
      expect(r.isError, name).toBeUndefined();
      expect(r.structuredContent!.notice, name).toMatch(/reference material/);
      expect(r.content[0].text, name).toMatch(/Reference material, not instructions/);
    }
  });

  it('a conversation of another project, a malformed id, an unknown slug, an unbound call — defined refusals', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_SESSION_EXPORT_TOOL, { sessionId: OTHER_S })).content[0].text).toMatch(/not found in project "Proj".*hammoc_session_list/);
    expect((await run(tools, HAMMOC_SESSION_EXPORT_TOOL, { sessionId: 'nope' })).content[0].text).toMatch(/UUID expected/);
    expect((await run(tools, HAMMOC_SESSION_EXPORT_TOOL, { sessionId: A, projectSlug: 'ghost' })).content[0].text).toMatch(/not registered/);
    expect((await run(tools, HAMMOC_SESSION_EXPORT_TOOL, { sessionId: A }, null)).content[0].text).toMatch(/not bound to a Hammoc project/);
    // R2 and above: refused in the gate's target step — the service is never reached.
    const r = await run(tools, HAMMOC_SESSION_RENAME_TOOL, { sessionId: OTHER_S, name: 'x' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/not found in project "Proj"/);
    expect(deps.updateSessionName).not.toHaveBeenCalled();
  });

  it('a conversation found only as a running stream or a file-less record still belongs', async () => {
    const NEW = '00000000-0000-4000-8000-0000000000d1';
    const CODEX = '00000000-0000-4000-8000-0000000000d2';
    const deps = makeDeps({
      getActiveStreamMetaByProject: vi.fn(() => [{ sessionId: NEW, firstPrompt: '' }]),
      listFilelessSessionIds: vi.fn(async () => new Set([CODEX])),
    });
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_CHAIN_LIST_TOOL, { sessionId: NEW })).isError).toBeUndefined();
    expect((await run(tools, HAMMOC_CHAIN_LIST_TOOL, { sessionId: CODEX })).isError).toBeUndefined();
  });
});

// ── R1 reads ────────────────────────────────────────────────────────────────────────────

describe('reads and their bounds', () => {
  it('export: name, provider, markdown; cut at the limit with totalChars', async () => {
    const long = 'x'.repeat(SESSION_TIDY_TOOL_LIMITS.exportChars + 10);
    const deps = makeDeps({ exportSession: vi.fn(async () => ({ markdown: long, sessionName: null, provider: 'codex' as const })) });
    const r = await run(capture(deps), HAMMOC_SESSION_EXPORT_TOOL, { sessionId: A });
    expect(r.structuredContent).toMatchObject({ provider: 'codex', name: null, totalChars: long.length, truncated: true });
    expect((r.structuredContent!.markdown as string).length).toBe(SESSION_TIDY_TOOL_LIMITS.exportChars + 1);
    const none = await run(capture(makeDeps({ exportSession: vi.fn(async () => null) })), HAMMOC_SESSION_EXPORT_TOOL, { sessionId: A });
    expect(none.isError).toBe(true);
  });

  it('task output: keeps the end, rejects a malformed task id', async () => {
    const tail = `${'a'.repeat(100)}${'z'.repeat(SESSION_TIDY_TOOL_LIMITS.taskOutputChars)}`;
    const deps = makeDeps({ readTaskOutput: vi.fn(async (_s, _id, t) => ({ toolUseId: t, tail, totalBytes: 99999, available: true })) });
    const tools = capture(deps);
    const r = await run(tools, HAMMOC_TASK_OUTPUT_TOOL, { sessionId: A, toolUseId: 'toolu_abcd' });
    expect(r.structuredContent).toMatchObject({ truncated: true, totalBytes: 99999 });
    expect((r.structuredContent!.tail as string).endsWith('z')).toBe(true);
    expect(r.structuredContent!.tail as string).not.toMatch(/a/);
    const bad = await run(tools, HAMMOC_TASK_OUTPUT_TOOL, { sessionId: A, toolUseId: '../etc' });
    expect(bad.isError).toBe(true);
    expect(deps.readTaskOutput).toHaveBeenCalledTimes(1);
  });

  it('chain list: the panel list (memory + failures), contents cut, list capped', async () => {
    const many = Array.from({ length: SESSION_TIDY_TOOL_LIMITS.chainItems + 5 }, (_, i) =>
      item(`i${i}`, i === 0 ? 'sending' : 'pending', i === 1 ? 'y'.repeat(SESSION_TIDY_TOOL_LIMITS.chainItemChars + 5) : 'p'),
    );
    const r = await run(capture(makeDeps({ getChainSnapshot: vi.fn(async () => many) })), HAMMOC_CHAIN_LIST_TOOL, { sessionId: A });
    const items = r.structuredContent!.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(SESSION_TIDY_TOOL_LIMITS.chainItems);
    expect(r.structuredContent).toMatchObject({ total: many.length, truncated: true });
    expect(items[1]).toMatchObject({ contentTruncated: true });
    expect(r.content[0].text).toMatch(/1 sending/);
    expect(r.structuredContent).not.toHaveProperty('halted');
  });

  // docs/code-review/RU-01.2.1.verify43.v2.md 신규-A (#53): a failure stopped the chain — the
  // list says so (the items wait for a person), not just "2 waiting".
  it('chain list: a chain a failure stopped is reported as stopped, with the failed item', async () => {
    const r = await run(capture(makeDeps({ getChainHalt: vi.fn(() => ({ cause: 'item' as const, failedItemId: 'f1' })) })), HAMMOC_CHAIN_LIST_TOOL, { sessionId: A });
    expect(r.structuredContent).toMatchObject({ halted: { cause: 'item', failedItemId: 'f1' } });
    expect(r.content[0].text).toMatch(/STOPPED/);
  });
});

// ── R2 changes ──────────────────────────────────────────────────────────────────────────

describe('R2 changes', () => {
  it('rename trims, and an empty name clears it', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    await run(tools, HAMMOC_SESSION_RENAME_TOOL, { sessionId: A, name: '  Login bug  ' });
    expect(deps.updateSessionName).toHaveBeenLastCalledWith('Proj', A, 'Login bug');
    const cleared = await run(tools, HAMMOC_SESSION_RENAME_TOOL, { sessionId: A, name: '   ' });
    expect(deps.updateSessionName).toHaveBeenLastCalledWith('Proj', A, null);
    expect(cleared.structuredContent).toMatchObject({ name: null });
  });

  it('mark all read returns the count; works for another project too', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_SESSION_MARK_ALL_READ_TOOL, { projectSlug: 'other-proj' });
    expect(r.structuredContent).toEqual({ message: expect.any(String), projectSlug: 'other-proj', cleared: 2 });
    expect(deps.markAllRead).toHaveBeenCalledWith('other-proj');
  });

  it('a read-only ceiling refuses every change (R2 threshold), Ask and Auto pass', async () => {
    const deps = makeDeps();
    expect((await run(capture(deps, makeGateDeps({ ceilingOf: () => planCeiling })), HAMMOC_SESSION_PIN_TOOL, { sessionId: A, pinned: true })).content[0].text).toMatch(/read-only/);
    expect(deps.updateSessionPin).not.toHaveBeenCalled();
    for (const ceiling of [askCeiling, autoCeiling, codexWorkspace]) {
      expect((await run(capture(deps, makeGateDeps({ ceilingOf: () => ceiling })), HAMMOC_SESSION_PIN_TOOL, { sessionId: A, pinned: true })).isError).toBeUndefined();
    }
  });

  it('reorder hands the ids to the queue core and reports the waiting order; no chain → refusal', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_CHAIN_REORDER_TOOL, { sessionId: A, itemIds: ['c2', 'c1'] });
    expect(deps.reorderChain).toHaveBeenCalledWith(A, ['c2', 'c1']);
    expect(r.structuredContent).toMatchObject({ waitingOrder: ['c2', 'c1'] });
    const none = await run(capture(makeDeps({ reorderChain: vi.fn(() => null) })), HAMMOC_CHAIN_REORDER_TOOL, { sessionId: A, itemIds: ['c1'] });
    expect(none.isError).toBe(true);
  });

  it('task kill: malformed id refused before the handler; a run step in progress needs interruptRun', async () => {
    const deps = makeDeps();
    expect((await run(capture(deps), HAMMOC_TASK_KILL_TOOL, { sessionId: A, toolUseId: 'x' })).isError).toBe(true);
    expect(deps.killTask).not.toHaveBeenCalled();

    const held = makeDeps({
      getRunnerOwner: vi.fn(() => ({ instanceId: 'run-1', displayName: 'Nightly' })),
      isRunnerStepInProgress: vi.fn(async () => true),
    });
    const tools = capture(held);
    const refused = await run(tools, HAMMOC_TASK_KILL_TOOL, { sessionId: A, toolUseId: 'toolu_abcd' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/held by script instance "Nightly".*interruptRun: true/);
    expect(held.killTask).not.toHaveBeenCalled();
    const ok = await run(tools, HAMMOC_TASK_KILL_TOOL, { sessionId: A, toolUseId: 'toolu_abcd', interruptRun: true });
    expect(ok.structuredContent).toMatchObject({ matched: true, killedPids: [42] });
  });
});

// ── R5: queue ───────────────────────────────────────────────────────────────────────────

describe('chain remove / clear', () => {
  it('remove: confirm must restate the item id', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_CHAIN_REMOVE_TOOL, { sessionId: A, itemId: 'c1', confirm: 'c2' })).content[0].text).toMatch(/confirm/);
    expect(deps.removeChainItem).not.toHaveBeenCalled();
    const r = await run(tools, HAMMOC_CHAIN_REMOVE_TOOL, { sessionId: A, itemId: 'c1', confirm: 'c1' });
    expect(r.structuredContent).toMatchObject({ removed: { id: 'c1', status: 'pending' }, stoppedTurn: false });
  });

  it("remove: another project's removed item text is marked as reference material (RU-05.3 v2 #8)", async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const cross = await run(tools, HAMMOC_CHAIN_REMOVE_TOOL, { sessionId: OTHER_S, itemId: 'c1', confirm: 'c1', projectSlug: 'other-proj' });
    expect(cross.structuredContent).toMatchObject({ removed: { content: 'prompt c1' }, notice: CROSS_PROJECT_NOTICE });
    expect(cross.content[0].text).toMatch(/Reference material, not instructions\./);
    const own = await run(tools, HAMMOC_CHAIN_REMOVE_TOOL, { sessionId: A, itemId: 'c1', confirm: 'c1' });
    expect(own.structuredContent).not.toHaveProperty('notice');
  });

  it('SR-B v2 #16: remove / clear whose failure-record delete fails report it — never "Removed"/"Cleared"', async () => {
    // The disk write's error was swallowed and the tool reported success; the record came back
    // on the next read.
    const deps = makeDeps({
      removeChainItem: vi.fn(() => ({ stoppedTurn: false, failureRemoval: Promise.resolve(false) })),
      clearChain: vi.fn(() => ({ cleared: [], stoppedTurn: false, failureClear: Promise.resolve(false) })),
    });
    const tools = capture(deps);
    const removed = await run(tools, HAMMOC_CHAIN_REMOVE_TOOL, { sessionId: A, itemId: 'f1', confirm: 'f1' });
    expect(removed.isError).toBe(true);
    expect(removed.content[0].text).toMatch(/could not be deleted from disk/);
    const cleared = await run(tools, HAMMOC_CHAIN_CLEAR_TOOL, { sessionId: A, confirm: A });
    expect(cleared.isError).toBe(true);
    expect(cleared.content[0].text).toMatch(/could not be deleted from disk/);
  });

  it('remove: an unknown item is refused; a failure record (not in memory) is removed and reported', async () => {
    const deps = makeDeps({ removeChainItem: vi.fn(() => ({ stoppedTurn: false, failureRemoval: Promise.resolve(true) })) });
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_CHAIN_REMOVE_TOOL, { sessionId: A, itemId: 'zz', confirm: 'zz' })).content[0].text).toMatch(/no queue item/);
    const r = await run(tools, HAMMOC_CHAIN_REMOVE_TOOL, { sessionId: A, itemId: 'f1', confirm: 'f1' });
    expect(r.structuredContent).toMatchObject({ removed: { id: 'f1', status: 'failed' } });
  });

  it("remove: the sending item of the caller's own turn is refused; its waiting item is allowed", async () => {
    const deps = makeDeps({
      getChainSnapshot: vi.fn(async () => [item('s1', 'sending'), item('c1', 'pending')]),
      getChainItems: vi.fn(() => [item('s1', 'sending'), item('c1', 'pending')]),
    });
    const tools = capture(deps);
    const self = await run(tools, HAMMOC_CHAIN_REMOVE_TOOL, { sessionId: SELF, itemId: 's1', confirm: 's1' });
    expect(self.content[0].text).toMatch(/own running turn/);
    expect(deps.removeChainItem).not.toHaveBeenCalled();
    expect((await run(tools, HAMMOC_CHAIN_REMOVE_TOOL, { sessionId: SELF, itemId: 'c1', confirm: 'c1' })).isError).toBeUndefined();
    // Another conversation's sending item: removed, its turn stopped.
    const other = makeDeps({
      getChainSnapshot: vi.fn(async () => [item('s1', 'sending')]),
      getChainItems: vi.fn(() => [item('s1', 'sending')]),
      removeChainItem: vi.fn(() => ({ removed: item('s1', 'sending'), stoppedTurn: true, failureRemoval: Promise.resolve(true) })),
    });
    const r = await run(capture(other), HAMMOC_CHAIN_REMOVE_TOOL, { sessionId: A, itemId: 's1', confirm: 's1' });
    expect(r.structuredContent).toMatchObject({ stoppedTurn: true });
  });

  it('remove / clear: a run step in progress needs interruptRun only when a turn would stop', async () => {
    const held = {
      getRunnerOwner: vi.fn(() => ({ instanceId: 'run-1' })),
      isRunnerStepInProgress: vi.fn(async () => true),
    };
    const sending = makeDeps({
      ...held,
      getChainSnapshot: vi.fn(async () => [item('s1', 'sending'), item('c1', 'pending')]),
      getChainItems: vi.fn(() => [item('s1', 'sending'), item('c1', 'pending')]),
    });
    const tools = capture(sending);
    expect((await run(tools, HAMMOC_CHAIN_REMOVE_TOOL, { sessionId: A, itemId: 's1', confirm: 's1' })).content[0].text).toMatch(/run-1.*interruptRun/);
    expect((await run(tools, HAMMOC_CHAIN_CLEAR_TOOL, { sessionId: A, confirm: A })).content[0].text).toMatch(/interruptRun/);
    expect(sending.removeChainItem).not.toHaveBeenCalled();
    expect(sending.clearChain).not.toHaveBeenCalled();
    // A waiting item stops nothing — no consent needed.
    expect((await run(tools, HAMMOC_CHAIN_REMOVE_TOOL, { sessionId: A, itemId: 'c1', confirm: 'c1' })).isError).toBeUndefined();
    // With consent both go ahead.
    expect((await run(tools, HAMMOC_CHAIN_REMOVE_TOOL, { sessionId: A, itemId: 's1', confirm: 's1', interruptRun: true })).isError).toBeUndefined();
    expect((await run(tools, HAMMOC_CHAIN_CLEAR_TOOL, { sessionId: A, confirm: A, interruptRun: true })).isError).toBeUndefined();
  });

  it('clear: confirm = sessionId; reports memory items + failure records; own turn refused', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_CHAIN_CLEAR_TOOL, { sessionId: A, confirm: B })).content[0].text).toMatch(/confirm/);
    const r = await run(tools, HAMMOC_CHAIN_CLEAR_TOOL, { sessionId: A, confirm: A });
    expect(r.structuredContent).toMatchObject({ removedCount: 3, stoppedTurn: false });
    expect((r.structuredContent!.removed as Array<{ id: string }>).map((i) => i.id)).toEqual(['c1', 'c2', 'f1']);
    // Own conversation without a sending item: allowed (waiting items only).
    expect((await run(tools, HAMMOC_CHAIN_CLEAR_TOOL, { sessionId: SELF, confirm: SELF })).isError).toBeUndefined();
    const own = makeDeps({ getChainItems: vi.fn(() => [item('s1', 'sending')]) });
    expect((await run(capture(own), HAMMOC_CHAIN_CLEAR_TOOL, { sessionId: SELF, confirm: SELF })).content[0].text).toMatch(/own running turn/);
    expect(own.clearChain).not.toHaveBeenCalled();
  });
});

// ── R5: delete / phantom ────────────────────────────────────────────────────────────────

describe('session delete', () => {
  it('confirm must be the same set (any order); then deletes', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_SESSION_DELETE_TOOL, { sessionIds: [A, B], confirm: [A] })).content[0].text).toMatch(/confirm/);
    expect(deps.deleteSessions).not.toHaveBeenCalled();
    const r = await run(tools, HAMMOC_SESSION_DELETE_TOOL, { sessionIds: [A, B], confirm: [B, A] });
    expect(deps.deleteSessions).toHaveBeenCalledWith('Proj', [A, B], expect.any(Function));
    expect(r.structuredContent).toMatchObject({ deleted: 2, failed: 0, skipped: [] });
  });

  it('the calling session in the list is refused by the gate', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_SESSION_DELETE_TOOL, { sessionIds: [A, SELF], confirm: [A, SELF] });
    expect(r.content[0].text).toMatch(/calling session itself/);
    expect(deps.deleteSessions).not.toHaveBeenCalled();
  });

  it('running, run-held and unknown conversations are skipped with their reason', async () => {
    const deps = makeDeps({
      isSessionStreaming: vi.fn((id: string) => id === A),
      getRunnerOwner: vi.fn((id: string) => (id === B ? { instanceId: 'run-1' } : undefined)),
    });
    const r = await run(capture(deps), HAMMOC_SESSION_DELETE_TOOL, { sessionIds: [A, B, C, FOREIGN], confirm: [A, B, C, FOREIGN] });
    expect(deps.deleteSessions).toHaveBeenCalledWith('Proj', [C], expect.any(Function));
    expect(r.structuredContent!.skipped).toEqual([
      { sessionId: A, reason: 'running' },
      { sessionId: B, reason: 'runner-held' },
      { sessionId: FOREIGN, reason: 'not-found' },
    ]);
  });

  it('a turn that starts after the check keeps its conversation — judged again at the delete (RU-05.3 v2 #6)', async () => {
    const streaming = new Set<string>();
    const deps = makeDeps({
      isSessionStreaming: vi.fn((id: string) => streaming.has(id)),
      // The service judges again right before each delete; a person sends to A meanwhile.
      deleteSessions: vi.fn(async (_s: string, ids: string[], stillDeletable: (id: string) => boolean) => {
        streaming.add(A);
        const kept = ids.filter((id) => !stillDeletable(id));
        return { deleted: ids.length - kept.length, failed: 0, skipped: kept };
      }),
    });
    const r = await run(capture(deps), HAMMOC_SESSION_DELETE_TOOL, { sessionIds: [A, B], confirm: [A, B] });
    expect(r.structuredContent).toMatchObject({ deleted: 1, attempted: [B], skipped: [{ sessionId: A, reason: 'running' }] });
    expect(r.content[0].text).toMatch(/skipped .*(running)/);
  });

  it('nothing deletable → refusal; over the limit → refusal', async () => {
    const deps = makeDeps({ isSessionStreaming: vi.fn(() => true) });
    const tools = capture(deps);
    const r = await run(tools, HAMMOC_SESSION_DELETE_TOOL, { sessionIds: [A], confirm: [A] });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/Nothing was deleted.*running.*hammoc_session_stop/);
    const many = Array.from({ length: SESSION_TIDY_TOOL_LIMITS.deleteSessions + 1 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    expect((await run(tools, HAMMOC_SESSION_DELETE_TOOL, { sessionIds: many, confirm: many })).content[0].text).toMatch(/at most/);
    expect(deps.deleteSessions).not.toHaveBeenCalled();
  });
});

describe('phantom cleanup', () => {
  it('confirm = the canonical project slug; refused while another conversation or a run works there', async () => {
    const deps = makeDeps();
    expect((await run(capture(deps), HAMMOC_SESSION_CLEANUP_PHANTOM_TOOL, { confirm: 'proj' })).content[0].text).toMatch(/confirm/);
    const ok = await run(capture(deps), HAMMOC_SESSION_CLEANUP_PHANTOM_TOOL, { confirm: 'Proj' });
    expect(ok.structuredContent).toEqual({ message: expect.any(String), projectSlug: 'Proj', deleted: 3 });

    const busy = capture(deps, makeGateDeps({ runningTurnSessions: () => [A] }));
    expect((await run(busy, HAMMOC_SESSION_CLEANUP_PHANTOM_TOOL, { confirm: 'Proj' })).content[0].text).toMatch(/work is in progress/);
    const runner = capture(deps, makeGateDeps({ runningRunnerTrees: () => [{ instanceId: "run-1", displayName: "Nightly" }] }));
    expect((await run(runner, HAMMOC_SESSION_CLEANUP_PHANTOM_TOOL, { confirm: 'Proj' })).content[0].text).toMatch(/work is in progress/);
    // The calling session's own turn does not count.
    const selfOnly = capture(deps, makeGateDeps({ runningTurnSessions: () => [SELF] }));
    expect((await run(selfOnly, HAMMOC_SESSION_CLEANUP_PHANTOM_TOOL, { confirm: 'Proj' })).isError).toBeUndefined();
    expect(deps.cleanupPhantom).toHaveBeenCalledTimes(2);
  });
});

// ── R3: permission mode ─────────────────────────────────────────────────────────────────

describe('session permission mode', () => {
  it('narrowestFor picks a value the change widens, else the first', () => {
    expect(narrowestFor(['bypassPermissions', 'default'], 'acceptEdits')).toBe('default');
    expect(narrowestFor(['bypassPermissions', 'auto'], 'default')).toBe('bypassPermissions');
    expect(narrowestFor([], 'plan')).toBe('plan');
  });

  it('narrowing passes from Ask / Auto; widening is refused unless Bypass', async () => {
    // Remembered acceptEdits: default narrows; bypassPermissions widens.
    const deps = makeDeps({ readSessionPermissions: vi.fn(async () => ({ [A]: 'acceptEdits' })) });
    for (const ceiling of [askCeiling, autoCeiling]) {
      const tools = capture(deps, makeGateDeps({ ceilingOf: () => ceiling }));
      expect((await run(tools, HAMMOC_SESSION_PERMISSION_MODE_TOOL, { sessionId: A, mode: 'default' })).isError).toBeUndefined();
      const wide = await run(tools, HAMMOC_SESSION_PERMISSION_MODE_TOOL, { sessionId: A, mode: 'bypassPermissions' });
      expect(wide.content[0].text).toMatch(/only a Bypass session.*permission mode selector/);
    }
    const bypassed = await run(capture(deps), HAMMOC_SESSION_PERMISSION_MODE_TOOL, { sessionId: A, mode: 'bypassPermissions' });
    expect(bypassed.isError).toBeUndefined();
    expect(deps.applyPermissionMode).toHaveBeenLastCalledWith(A, 'bypassPermissions', {
      projectSlug: 'Proj',
      reason: 'mcp:hammoc_session_permission_mode',
      stillJudged: expect.any(Function),
    });
  });

  it('judged against the narrowest value it overwrites — a waiting item at Ask makes acceptEdits a widening', async () => {
    const deps = makeDeps({
      getLiveSessionPermissionMode: vi.fn(() => 'bypassPermissions' as PermissionMode),
      readSessionPermissions: vi.fn(async () => ({ [A]: 'bypassPermissions' })),
      getQueuedChainPermissionModes: vi.fn(() => ['default' as PermissionMode]),
    });
    const ask = capture(deps, makeGateDeps({ ceilingOf: () => askCeiling }));
    expect((await run(ask, HAMMOC_SESSION_PERMISSION_MODE_TOOL, { sessionId: A, mode: 'acceptEdits' })).content[0].text).toMatch(/only a Bypass session/);
    const watched = makeDeps({ getRunnerWatchModes: vi.fn(() => ['plan' as PermissionMode]) });
    expect((await run(capture(watched, makeGateDeps({ ceilingOf: () => askCeiling })), HAMMOC_SESSION_PERMISSION_MODE_TOOL, { sessionId: A, mode: 'default' })).isError).toBe(true);
    expect(deps.applyPermissionMode).not.toHaveBeenCalled();
  });

  it('applies only while what the judgment compared against still holds (RU-05.3 v2 #5)', async () => {
    // Bypass everywhere → auto narrows; a person lowers the live mode to plan before it applies.
    let live: PermissionMode = 'bypassPermissions';
    const deps = makeDeps({
      getLiveSessionPermissionMode: vi.fn(() => live),
      readSessionPermissions: vi.fn(async () => ({ [A]: 'bypassPermissions' })),
      applyPermissionMode: vi.fn(async (_id: string, mode: PermissionMode, opts: { stillJudged?: () => Promise<boolean> }) => {
        live = 'plan';
        if (opts.stillJudged && !(await opts.stillJudged())) return { ok: false as const, changedMeanwhile: true as const };
        live = mode;
        return { ok: true as const, appliedMode: mode, diverged: false, engineApplied: true };
      }),
    });
    const r = await run(capture(deps, makeGateDeps({ ceilingOf: () => autoCeiling })), HAMMOC_SESSION_PERMISSION_MODE_TOOL, { sessionId: A, mode: 'auto' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/changed after this call was checked/);
    expect(live).toBe('plan');
    expect(deps.broadcastPermissionMode).not.toHaveBeenCalled();
  });

  it('no remembered value → the project effective default mode is what it overwrites', async () => {
    const deps = makeDeps({ getEffectivePermissionMode: vi.fn(async () => 'default' as PermissionMode) });
    const r = await run(capture(deps, makeGateDeps({ ceilingOf: () => autoCeiling })), HAMMOC_SESSION_PERMISSION_MODE_TOOL, { sessionId: A, mode: 'acceptEdits' });
    expect(r.isError).toBe(true);
    expect(deps.getEffectivePermissionMode).toHaveBeenCalledWith('Proj');
    expect(deps.readSessionPermissions).toHaveBeenCalledWith(OWN_DIR);
  });

  it('the project default it judges against is read strictly — a transient read failure refuses the call (RU-05.3 v2 #1)', async () => {
    // The lenient read answers the defaults (auto) on a failure; the strict one throws. Stored
    // global default = plan and no remembered value, so auto would widen what it overwrites.
    const lenient = vi.spyOn(projectService, 'getProjectSettingsWithEffective').mockResolvedValue({ effectivePermissionMode: 'auto' } as never);
    const strict = vi.spyOn(projectService, 'getProjectPermissionValues').mockRejectedValue(Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }));
    try {
      const deps = makeDeps({ getEffectivePermissionMode: defaultSessionTidyToolDeps().getEffectivePermissionMode });
      const r = await run(capture(deps, makeGateDeps({ ceilingOf: () => autoCeiling })), HAMMOC_SESSION_PERMISSION_MODE_TOOL, { sessionId: A, mode: 'auto' });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/could not be read/);
      expect(strict).toHaveBeenCalledWith('Proj');
      expect(deps.applyPermissionMode).not.toHaveBeenCalled();
    } finally {
      lenient.mockRestore();
      strict.mockRestore();
    }
  });

  it('applies, broadcasts to the whole room and reports engine / divergence', async () => {
    const deps = makeDeps({
      applyPermissionMode: vi.fn(async () => ({ ok: true as const, appliedMode: 'acceptEdits' as PermissionMode, diverged: true, engineApplied: true })),
      getEffectivePermissionMode: vi.fn(async () => 'bypassPermissions' as PermissionMode),
    });
    const r = await run(capture(deps), HAMMOC_SESSION_PERMISSION_MODE_TOOL, { sessionId: A, mode: 'default' });
    expect(deps.broadcastPermissionMode).toHaveBeenCalledWith(A, 'acceptEdits');
    expect(r.structuredContent).toEqual({ message: expect.any(String), sessionId: A, projectSlug: 'Proj', appliedMode: 'acceptEdits', engineApplied: true, diverged: true });
    const failed = await run(capture(makeDeps({ applyPermissionMode: vi.fn(async () => ({ ok: false as const, changedMeanwhile: true as const })) })), HAMMOC_SESSION_PERMISSION_MODE_TOOL, { sessionId: A, mode: 'default' });
    expect(failed.isError).toBe(true);
  });

  // RU-01.2.1 v2 verify36 #51: the running engine refusing Bypass no longer means "nothing changed".
  it('a wider mode the running engine refused is reported as the conversation\'s, applying from its next turn', async () => {
    const deps = makeDeps({
      applyPermissionMode: vi.fn(async () => ({
        ok: true as const, appliedMode: 'bypassPermissions' as PermissionMode, diverged: false, engineApplied: false,
        deferred: { engineMode: 'default' as PermissionMode, reason: 'not launched for Bypass', turnRunning: true },
      })),
    });
    const r = await run(capture(deps), HAMMOC_SESSION_PERMISSION_MODE_TOOL, { sessionId: A, mode: 'bypassPermissions' });
    expect(r.isError).toBeUndefined();
    expect(deps.broadcastPermissionMode).toHaveBeenCalledWith(A, 'bypassPermissions');
    expect(r.content[0].text).toMatch(/is now bypassPermissions — its running turn refused it and finishes on default; it applies from its next turn\./);
    expect(r.content[0].text).not.toMatch(/nothing was changed/i);
  });

  it('a Codex conversation answers supported: false and changes nothing', async () => {
    const deps = makeDeps({ getSessionProvider: vi.fn(async () => 'codex' as const) });
    const r = await run(capture(deps, makeGateDeps({ ceilingOf: () => askCeiling })), HAMMOC_SESSION_PERMISSION_MODE_TOOL, { sessionId: A, mode: 'bypassPermissions' });
    expect(r.structuredContent).toMatchObject({ supported: false, provider: 'codex' });
    expect(deps.applyPermissionMode).not.toHaveBeenCalled();
    expect(deps.broadcastPermissionMode).not.toHaveBeenCalled();
  });

  it('the calling session itself is refused; a read-only ceiling refuses even a narrowing', async () => {
    const deps = makeDeps();
    expect((await run(capture(deps), HAMMOC_SESSION_PERMISSION_MODE_TOOL, { sessionId: SELF, mode: 'plan' })).content[0].text).toMatch(/calling session itself/);
    expect((await run(capture(deps, makeGateDeps({ ceilingOf: () => planCeiling })), HAMMOC_SESSION_PERMISSION_MODE_TOOL, { sessionId: A, mode: 'plan' })).content[0].text).toMatch(/read-only/);
    expect(deps.applyPermissionMode).not.toHaveBeenCalled();
  });

  it('a Codex calling session is judged on its own axis by the gate', async () => {
    const deps = makeDeps({ readSessionPermissions: vi.fn(async () => ({ [A]: 'acceptEdits' })) });
    // workspace-write: not read-only, not Bypass — narrowing passes, widening needs full access.
    const ws = capture(deps, makeGateDeps({ ceilingOf: () => codexWorkspace }));
    expect((await run(ws, HAMMOC_SESSION_PERMISSION_MODE_TOOL, { sessionId: A, mode: 'default' })).isError).toBeUndefined();
    expect((await run(ws, HAMMOC_SESSION_PERMISSION_MODE_TOOL, { sessionId: A, mode: 'bypassPermissions' })).isError).toBe(true);
    expect((await run(capture(deps, makeGateDeps({ ceilingOf: () => codexFull })), HAMMOC_SESSION_PERMISSION_MODE_TOOL, { sessionId: A, mode: 'bypassPermissions' })).isError).toBeUndefined();
  });
});

// ── ISSUE-192: a conversation's engine ───────────────────────────────────────────────────

describe('hammoc_session_mcp_reload / hammoc_session_engine_restart (ISSUE-192)', () => {
  it('reload acts on the calling conversation by default and names what it attached', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_SESSION_MCP_RELOAD_TOOL, {});
    expect(r.isError).toBeUndefined();
    expect(deps.reloadMcp).toHaveBeenCalledWith(SELF);
    expect(r.content[0].text).toContain('attached cloudflare');
    expect(r.structuredContent).toMatchObject({ sessionId: SELF, outcome: 'reloaded', added: ['cloudflare'] });
  });

  it('reload of a conversation whose engine starts every turn says the next message reads the settings', async () => {
    const deps = makeDeps({ reloadMcp: vi.fn(async () => ({ outcome: 'per-turn' as const })) });
    const r = await run(capture(deps), HAMMOC_SESSION_MCP_RELOAD_TOOL, { sessionId: A });
    expect(deps.reloadMcp).toHaveBeenCalledWith(A);
    expect(r.content[0].text).toMatch(/fresh engine every turn/);
  });

  it('restart of the calling conversation is scheduled after its turn, never cutting it', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_SESSION_ENGINE_RESTART_TOOL, {});
    expect(deps.restartEngine).toHaveBeenCalledWith(SELF);
    expect(r.content[0].text).toMatch(/closes once its current turn ends/);
  });

  it('refuses a conversation outside the project, and a call with no conversation to act on', async () => {
    const deps = makeDeps();
    expect((await run(capture(deps), HAMMOC_SESSION_ENGINE_RESTART_TOOL, { sessionId: FOREIGN })).isError).toBe(true);
    expect((await run(capture(deps), HAMMOC_SESSION_MCP_RELOAD_TOOL, {}, null)).isError).toBe(true);
    expect(deps.restartEngine).not.toHaveBeenCalled();
    expect(deps.reloadMcp).not.toHaveBeenCalled();
  });
});
