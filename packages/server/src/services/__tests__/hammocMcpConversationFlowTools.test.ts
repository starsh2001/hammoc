/**
 * Story 61.6: unit coverage for the Hammoc MCP conversation-flow tools via injected fake deps —
 * target resolution (own / another project, unknown slug, unbound, foreign / malformed ids, a
 * message that is not the person's, canonical slug), the turn ceiling (the chain push clamp on
 * both axes), send started vs queued, steer steered vs queued (wider turn, no turn, refused) and
 * its refusals, the edit branch point (the screen's rule), summarize (cancel signal, bounds),
 * branch reading (round trip by selectionKey), and the rewind preview / apply judgments through
 * the real grade gate (confirm, self, Bypass, other work in the project).
 */
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { z } from 'zod';
import type { HistoryMessage, PermissionMode, ProjectInfo } from '@hammoc/shared';
import {
  CONVERSATION_FLOW_TOOL_LIMITS,
  HAMMOC_SESSION_BRANCHES_TOOL,
  HAMMOC_SESSION_EDIT_BRANCH_TOOL,
  HAMMOC_SESSION_FORK_TOOL,
  HAMMOC_SESSION_REWIND_FILES_TOOL,
  HAMMOC_SESSION_REWIND_PREVIEW_TOOL,
  HAMMOC_SESSION_SEND_TOOL,
  HAMMOC_SESSION_STEER_TOOL,
  HAMMOC_SESSION_SUMMARIZE_FROM_TOOL,
  registerConversationFlowTools,
  turnRunsWider,
  type ConversationFlowToolDeps,
} from '../hammocMcpConversationFlowTools.js';
import { callerTurnCeiling } from '../hammocMcpChainSnippetTools.js';
import type { GradeGateDeps } from '../hammocMcpGradeGate.js';
import { RUNNER_LAUNCH_TOOL_NAMES, classifyHammocMcpTool, codexCapForMode, gradeOf, mcpToolError } from '../../utils/mcpToolPolicy.js';
import type { McpCallCeiling } from '../../utils/mcpGradePolicy.js';
import type { RewindFilesResult } from '@anthropic-ai/claude-agent-sdk';
import type { RewindSessionFilesResult } from '../../handlers/websocket.js';

// ── Harness ──────────────────────────────────────────────────────────────────────────────

type Res = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
type Handler = (input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<Res>;
interface Captured {
  config: { inputSchema?: Record<string, z.ZodType>; annotations?: Record<string, unknown> };
  handler: Handler;
}

const bypass: McpCallCeiling = { provider: 'claude', mode: 'bypassPermissions', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } };
const askCeiling: McpCallCeiling = { provider: 'claude', mode: 'default', codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } };
const autoCeiling: McpCallCeiling = { provider: 'claude', mode: 'auto', codex: { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' } };
const planCeiling: McpCallCeiling = { provider: 'claude', mode: 'plan', codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } };
const codexFull: McpCallCeiling = { provider: 'codex', mode: 'bypassPermissions', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } };
const codexWorkspace: McpCallCeiling = { provider: 'codex', mode: 'acceptEdits', codex: { approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' } };

function makeGateDeps(over: Partial<GradeGateDeps> = {}): GradeGateDeps {
  return {
    gradeOf,
    isReadTool: (name) => classifyHammocMcpTool(name) === 'read',
    isRunLaunchTool: (name) => RUNNER_LAUNCH_TOOL_NAMES.has(name),
    ceilingOf: () => bypass,
    runningTurnSessions: () => [],
    runningRunnerTrees: () => [],
    getSessionPermissionMode: () => 'bypassPermissions',
    getSessionCodexPolicyCap: () => ({ approvalPolicy: 'never' as const, sandboxPolicy: 'danger-full-access' as const }),
    takeRunLevelGrant: () => undefined,
    ...over,
  };
}

const SELF = '00000000-0000-4000-8000-000000000001';
const A = '00000000-0000-4000-8000-00000000000a';
const CX = '00000000-0000-4000-8000-0000000000cc';
const FOREIGN = '00000000-0000-4000-8000-0000000000ff';
const OTHER_S = '00000000-0000-4000-8000-0000000000e1';
// Messages of A's current branch.
const U1 = '10000000-0000-4000-8000-000000000001';
const A1 = '10000000-0000-4000-8000-0000000000a1';
const U2 = '10000000-0000-4000-8000-000000000002';
const A2 = '10000000-0000-4000-8000-0000000000a2';
const U3 = '10000000-0000-4000-8000-000000000003';

const OWN_DIR = path.resolve('/abs/proj');
const OTHER_DIR = path.resolve('/abs/other');
const INFOS: Record<string, ProjectInfo> = {
  Proj: { projectSlug: 'Proj', originalPath: OWN_DIR, sessionCount: 1, lastModified: '', isBmadProject: true },
  'other-proj': { projectSlug: 'other-proj', originalPath: OTHER_DIR, sessionCount: 1, lastModified: '', isBmadProject: false },
};
const SESSIONS: Record<string, string[]> = { Proj: [SELF, A, CX], 'other-proj': [OTHER_S] };

const msg = (id: string, type: HistoryMessage['type'], extra: Partial<HistoryMessage> = {}): HistoryMessage =>
  ({ id, type, content: `${type} ${id}`, timestamp: '2026-10-16T00:00:00Z', ...extra }) as HistoryMessage;

/** A's current branch: U1 → A1 → U2 (second of two branches at A1) → A2 → U3. */
const CURRENT: HistoryMessage[] = [
  msg(U1, 'user'),
  msg(A1, 'assistant', { parentId: U1 }),
  msg(U2, 'user', { parentId: A1, branchInfo: { total: 2, current: 1, selectionKey: A1 } }),
  msg(A2, 'assistant', { parentId: U2 }),
  msg(U3, 'user', { parentId: A2 }),
];
const OLD_U2 = '10000000-0000-4000-8000-0000000000b2';
const OLD: HistoryMessage[] = [
  msg(U1, 'user'),
  msg(A1, 'assistant', { parentId: U1 }),
  msg(OLD_U2, 'user', { parentId: A1, branchInfo: { total: 2, current: 0, selectionKey: A1 } }),
];

const FORK_ROW = { instanceId: 'inst-1', displayName: 'session-fork #1', projectSlug: 'Proj', state: 'created' } as never;

/**
 * The rewind core with the SDK's answers (RU-05.3 v2 #9): a preview lists the changed paths with
 * line stats; a real rewind answers only `{ canRewind: true, skippedLinks? }`, so `previewFirst`
 * returns the dry run taken just before it. `stillChanged` — what the core's re-preview right after
 * a skipping apply still lists (RU-03.1 v2 verify9 신규-A).
 */
const REWIND_PREVIEW: RewindFilesResult = { canRewind: true, filesChanged: ['/abs/proj/a.ts', '/abs/proj/b.ts'], insertions: 10, deletions: 3 };
function fakeRewindCore(
  opts: { dryRun: boolean; previewFirst?: boolean },
  preview: RewindFilesResult = REWIND_PREVIEW,
  applied: RewindFilesResult = { canRewind: true },
  stillChanged?: string[],
): RewindSessionFilesResult {
  if (opts.dryRun) return { kind: 'done', result: preview };
  const after = stillChanged ? { stillChanged } : {};
  if (!opts.previewFirst) return { kind: 'done', result: applied, ...after };
  return preview.canRewind ? { kind: 'done', result: applied, preview, ...after } : { kind: 'done', result: preview };
}

/** The calling session's live mode, for the real clamp. */
let callerMode: PermissionMode | undefined = 'acceptEdits';
let callerCodexCap = codexCapForMode('acceptEdits');

function makeDeps(over: Partial<ConversationFlowToolDeps> = {}): ConversationFlowToolDeps {
  return {
    resolveProjectBySlug: vi.fn(async (slug: string) => INFOS[slug === 'proj' ? 'Proj' : slug] ?? null),
    canonicalProjectSlug: vi.fn(async (slug: string) => (slug.toLowerCase() === 'proj' ? 'Proj' : INFOS[slug] ? slug : null)),
    getActiveStreamMetaByProject: vi.fn(() => []),
    sessionFileExists: vi.fn((slug: string, id: string) => (SESSIONS[slug] ?? []).includes(id)),
    listFilelessSessionIds: vi.fn(async () => new Set<string>()),
    getSessionProvider: vi.fn(async (_slug: string, id: string) => (id === CX ? ('codex' as const) : ('claude' as const))),
    getEngineMode: vi.fn(async () => 'sdk' as const),
    readBranch: vi.fn(async (_slug: string, _id: string, selections: Record<string, number>) => (selections[A1] === 0 ? OLD : CURRENT)),
    isSessionStreaming: vi.fn(() => false),
    getRunnerOwner: vi.fn(() => undefined),
    callerCeiling: vi.fn((id: string, requested: PermissionMode | undefined) =>
      callerTurnCeiling({ getSessionPermissionMode: () => (id === SELF ? callerMode : undefined), getSessionCodexPolicyCap: () => callerCodexCap }, id, requested, 'test'),
    ),
    turnCeiling: vi.fn(() => askCeiling),
    checkAttachments: vi.fn(() => ({ valid: true })),
    startTurn: vi.fn(() => ({ ok: true as const })),
    steerTurn: vi.fn(async () => ({ ok: true as const, steerId: 'st-1' })),
    queue: vi.fn(async (_c, _p, _prompts, args) => ({
      ok: true as const,
      outcome: { targetSessionId: args.sessionId, chainLength: 1, permissionMode: (args.permissionMode ?? callerMode ?? 'default') as PermissionMode },
    })),
    summarizeFrom: vi.fn(async () => ({ ok: true as const, summary: 'what happened next', messageCount: 6 })),
    rewindFiles: vi.fn(async (opts) => fakeRewindCore(opts)),
    // Story 61.12 — hammoc_session_start's launch body
    judgeCallingSession: vi.fn(() => ({ allowed: true })),
    isRunnerTurn: vi.fn(() => false),
    userSpawnMode: vi.fn(async () => 'child' as const),
    hubCreate: vi.fn(async () => FORK_ROW),
    hubAdopt: vi.fn(async () => FORK_ROW),
    getSessionPermissionMode: vi.fn(() => 'bypassPermissions' as const),
    getSessionCodexPolicyCap: () => ({ approvalPolicy: 'never' as const, sandboxPolicy: 'danger-full-access' as const }),
    registerRunnerWatch: vi.fn((input) => ({
      ok: true as const,
      entry: { id: 'watch-1', registrantSessionId: input.registrantSessionId, projectSlug: input.projectSlug, workingDirectory: input.workingDirectory, targets: input.targets, ttlMs: input.ttlMs, registeredAt: 1 },
    })),
    evaluateRunnerWatchNow: vi.fn(() => ({ fired: false, states: [] })),
    getEffectiveProvider: vi.fn(async () => 'codex' as const),
    ...over,
  };
}

function capture(deps: ConversationFlowToolDeps, gate: GradeGateDeps = makeGateDeps()) {
  const tools = new Map<string, Captured>();
  const server = {
    registerTool: (name: string, config: Captured['config'], handler: Handler) => tools.set(name, { config, handler }),
  } as unknown as McpServer;
  registerConversationFlowTools(server, deps, gate);
  return tools;
}

// The binding slug arrives in another casing than the project folder (RU-05 #10).
const CTX = { sessionId: SELF, projectSlug: 'proj', projectPath: OWN_DIR };
const extraFor = (ctx?: Record<string, unknown>, more: Record<string, unknown> = {}) => ({ ...(ctx ? { authInfo: { extra: { hammoc: ctx } } } : {}), ...more });

function run(tools: Map<string, Captured>, name: string, args: Record<string, unknown>, ctx: Record<string, unknown> | null = CTX, more: Record<string, unknown> = {}) {
  const t = tools.get(name);
  if (!t) throw new Error(`${name} not registered`);
  return t.handler(args, extraFor(ctx ?? undefined, more));
}

const R1 = [HAMMOC_SESSION_SUMMARIZE_FROM_TOOL, HAMMOC_SESSION_BRANCHES_TOOL, HAMMOC_SESSION_REWIND_PREVIEW_TOOL];
const R2 = [HAMMOC_SESSION_SEND_TOOL, HAMMOC_SESSION_STEER_TOOL, HAMMOC_SESSION_EDIT_BRANCH_TOOL];
const ALL = [...R1, ...R2, HAMMOC_SESSION_REWIND_FILES_TOOL];

// ── Registration ─────────────────────────────────────────────────────────────────────────

describe('registration (Story 61.6 AC 1)', () => {
  it('registers the seven tools with their roster grades and annotations; none launches a run', () => {
    const tools = capture(makeDeps());
    // Story 61.12: the fork is registered here too (it launches a run — its own tests below).
    expect([...tools.keys()].sort()).toEqual([...ALL, HAMMOC_SESSION_FORK_TOOL].sort());
    for (const name of R1) expect(tools.get(name)!.config.annotations?.readOnlyHint, name).toBe(true);
    for (const name of R2) {
      expect(gradeOf(name)).toBe('R2');
      expect(tools.get(name)!.config.annotations?.readOnlyHint, name).toBeUndefined();
    }
    expect(gradeOf(HAMMOC_SESSION_REWIND_FILES_TOOL)).toBe('R5');
    expect(tools.get(HAMMOC_SESSION_REWIND_FILES_TOOL)!.config.annotations?.destructiveHint).toBe(true);
    for (const name of ALL) expect(RUNNER_LAUNCH_TOOL_NAMES.has(`mcp__hammoc__${name}`)).toBe(false);
  });

  it("RU-05.3 v2 #11: the fork does NOT claim the project's default model — a fork keeps the origin's", () => {
    const description = capture(makeDeps()).get(HAMMOC_SESSION_FORK_TOOL)!.config.description!;
    expect(description).not.toContain('default model');
  });
});

// ── Targets ──────────────────────────────────────────────────────────────────────────────

describe('target project / conversation / message (AC 2)', () => {
  it('canonical slug for a differently-cased binding; another project gets the reference notice', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const own = await run(tools, HAMMOC_SESSION_BRANCHES_TOOL, { sessionId: A });
    expect(own.isError).toBeUndefined();
    expect(own.structuredContent).toMatchObject({ projectSlug: 'Proj' });
    expect(own.structuredContent!.notice).toBeUndefined();
    const other = await run(tools, HAMMOC_SESSION_BRANCHES_TOOL, { sessionId: OTHER_S, projectSlug: 'other-proj' });
    expect(other.structuredContent).toMatchObject({ projectSlug: 'other-proj', notice: expect.stringMatching(/reference material/) });
  });

  it.each([
    [{ sessionId: 'not-a-uuid' }, /not a valid session id/],
    [{ sessionId: FOREIGN }, /not found in project "Proj"/],
    [{ sessionId: OTHER_S }, /not found in project "Proj"/],
    [{ sessionId: A, projectSlug: 'nope' }, /not registered/],
  ])('refuses %o', async (args, re) => {
    const res = await run(capture(makeDeps()), HAMMOC_SESSION_BRANCHES_TOOL, args);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(re);
  });

  it('an unbound caller must name the project', async () => {
    const res = await run(capture(makeDeps()), HAMMOC_SESSION_BRANCHES_TOOL, { sessionId: A }, { sessionId: SELF });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not bound to a Hammoc project/);
  });

  it.each([
    [HAMMOC_SESSION_EDIT_BRANCH_TOOL, { content: 'x' }],
    [HAMMOC_SESSION_SUMMARIZE_FROM_TOOL, {}],
    [HAMMOC_SESSION_REWIND_PREVIEW_TOOL, {}],
    [HAMMOC_SESSION_REWIND_FILES_TOOL, { confirm: A1 }],
  ])('%s refuses a message that is not the person\'s (an answer, an old branch, not a UUID)', async (name, more) => {
    const deps = makeDeps();
    const tools = capture(deps);
    for (const messageUuid of [A1, OLD_U2, 'nope']) {
      const res = await run(tools, name, { sessionId: A, messageUuid, ...more, ...(name === HAMMOC_SESSION_REWIND_FILES_TOOL ? { confirm: messageUuid } : {}) });
      expect(res.isError, `${name} ${messageUuid}`).toBe(true);
      expect(res.content[0].text).toMatch(/hammoc_session_branches/);
    }
    expect(deps.startTurn).not.toHaveBeenCalled();
    expect(deps.summarizeFrom).not.toHaveBeenCalled();
    expect(deps.rewindFiles).not.toHaveBeenCalled();
  });

  it.each([HAMMOC_SESSION_SEND_TOOL, HAMMOC_SESSION_STEER_TOOL, HAMMOC_SESSION_EDIT_BRANCH_TOOL, HAMMOC_SESSION_REWIND_PREVIEW_TOOL, HAMMOC_SESSION_REWIND_FILES_TOOL])(
    '%s refuses the calling session itself',
    async (name) => {
      const deps = makeDeps();
      const res = await run(capture(deps), name, { sessionId: SELF, content: 'x', messageUuid: U2, confirm: U2 });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(/calling session itself/);
      expect(deps.startTurn).not.toHaveBeenCalled();
      expect(deps.steerTurn).not.toHaveBeenCalled();
      expect(deps.rewindFiles).not.toHaveBeenCalled();
    },
  );

  it('the rewind preview of the calling session says why and where a person rewinds instead (Story 64.1 AC 7)', async () => {
    const res = await run(capture(makeDeps()), HAMMOC_SESSION_REWIND_PREVIEW_TOOL, { sessionId: SELF, messageUuid: U2 });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/cannot be rewound or previewed under a running turn/);
    expect(res.content[0].text).toMatch(/Rewind Code button/);
    expect(res.content[0].text).not.toMatch(/hammoc_chain_push/);
  });

  it('summarize and branches read the calling session itself', async () => {
    const tools = capture(makeDeps());
    expect((await run(tools, HAMMOC_SESSION_BRANCHES_TOOL, { sessionId: SELF })).isError).toBeUndefined();
    expect((await run(tools, HAMMOC_SESSION_SUMMARIZE_FROM_TOOL, { sessionId: SELF, messageUuid: U2 })).isError).toBeUndefined();
  });

  it('the R2 tools are refused for a read-only (Plan) caller by the gate', async () => {
    const deps = makeDeps();
    const tools = capture(deps, makeGateDeps({ ceilingOf: () => planCeiling }));
    for (const name of R2) {
      const res = await run(tools, name, { sessionId: A, content: 'x', messageUuid: U2 });
      expect(res.isError, name).toBe(true);
    }
    expect(deps.startTurn).not.toHaveBeenCalled();
  });
});

// ── Send ─────────────────────────────────────────────────────────────────────────────────

describe('hammoc_session_send (AC 3, 4)', () => {
  it("an idle conversation: a turn right away under the caller's mode and Codex cap, model / effort as explicit picks", async () => {
    callerMode = 'acceptEdits';
    callerCodexCap = codexCapForMode('acceptEdits');
    const deps = makeDeps();
    const res = await run(capture(deps), HAMMOC_SESSION_SEND_TOOL, { sessionId: A, content: 'look again', model: 'opus', effort: 'high' });
    expect(res.structuredContent).toMatchObject({ delivered: 'started', permissionMode: 'acceptEdits' });
    expect(deps.startTurn).toHaveBeenCalledWith({
      sessionId: A,
      projectSlug: 'Proj',
      workingDirectory: OWN_DIR,
      data: {
        content: 'look again',
        permissionMode: 'acceptEdits',
        codexPolicyCap: codexCapForMode('acceptEdits'),
        model: 'opus',
        modelExplicit: true,
        effort: 'high',
        effortExplicit: true,
      },
    });
    expect(deps.queue).not.toHaveBeenCalled();
  });

  it('a busy conversation: the same message queued with its model / effort (not as a person)', async () => {
    const deps = makeDeps({ startTurn: vi.fn(() => ({ ok: false as const, kind: 'busy' as const })) });
    const res = await run(capture(deps), HAMMOC_SESSION_SEND_TOOL, { sessionId: A, content: 'next', model: 'sonnet', effort: 'low' });
    expect(res.structuredContent).toMatchObject({ delivered: 'queued', reason: 'busy', chainLength: 1 });
    // RU-15.1 v2 #13: the caller goes whole — its project titles it on the run it stops.
    expect(deps.queue).toHaveBeenCalledWith(expect.objectContaining({ sessionId: SELF, projectSlug: 'proj' }), expect.objectContaining({ projectSlug: 'Proj', projectPath: OWN_DIR, cross: false }), ['next'], {
      sessionId: A,
      permissionMode: undefined,
      interruptRun: undefined,
      turn: { model: 'sonnet', modelExplicit: true, effort: 'low', effortExplicit: true },
    });
  });

  it('a run-held conversation queues even when idle; interruptRun rides along; a consent refusal passes through', async () => {
    const consent = mcpToolError('Target session … a step of that run is in progress there — pushing now would stop that run. Nothing was queued.');
    const deps = makeDeps({
      startTurn: vi.fn(() => ({ ok: false as const, kind: 'runner-held' as const })),
      queue: vi.fn(async () => ({ ok: false as const, error: consent })),
    });
    const tools = capture(deps);
    const refused = await run(tools, HAMMOC_SESSION_SEND_TOOL, { sessionId: A, content: 'x' });
    expect(refused).toBe(consent);
    await run(tools, HAMMOC_SESSION_SEND_TOOL, { sessionId: A, content: 'x', interruptRun: true });
    expect(vi.mocked(deps.queue).mock.calls[1][3]).toMatchObject({ interruptRun: true });
  });

  it('images ride a turn that starts now; they cannot be queued; a bad attachment is refused before anything', async () => {
    const images = [{ mimeType: 'image/png', data: 'AAAA', name: 'shot.png' }];
    const deps = makeDeps();
    await run(capture(deps), HAMMOC_SESSION_SEND_TOOL, { sessionId: A, content: 'see this', images });
    expect(vi.mocked(deps.startTurn).mock.calls[0][0].data).toMatchObject({ images });
    expect(deps.checkAttachments).toHaveBeenCalledWith(images, 'sdk', 'claude');

    const busy = makeDeps({ startTurn: vi.fn(() => ({ ok: false as const, kind: 'busy' as const })) });
    const res = await run(capture(busy), HAMMOC_SESSION_SEND_TOOL, { sessionId: A, content: 'see this', images });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/images cannot be queued/);
    expect(busy.queue).not.toHaveBeenCalled();

    const bad = makeDeps({ checkAttachments: vi.fn(() => ({ valid: false, error: 'Too many images.' })) });
    const badRes = await run(capture(bad), HAMMOC_SESSION_SEND_TOOL, { sessionId: A, content: 'x', images });
    expect(badRes.content[0].text).toMatch(/Too many images/);
    expect(bad.startTurn).not.toHaveBeenCalled();
  });

  it('a broader mode than the caller is refused (the chain push clamp); a narrower one rides', async () => {
    callerMode = 'default';
    callerCodexCap = codexCapForMode('default');
    const deps = makeDeps();
    const tools = capture(deps);
    const wider = await run(tools, HAMMOC_SESSION_SEND_TOOL, { sessionId: A, content: 'x', permissionMode: 'bypassPermissions' });
    expect(wider.isError).toBe(true);
    expect(wider.content[0].text).toMatch(/escalation/);
    callerMode = 'bypassPermissions';
    callerCodexCap = codexCapForMode('bypassPermissions');
    await run(tools, HAMMOC_SESSION_SEND_TOOL, { sessionId: A, content: 'x', permissionMode: 'plan' });
    expect(vi.mocked(deps.startTurn).mock.calls[0][0].data).toMatchObject({ permissionMode: 'plan', codexPolicyCap: codexCapForMode('plan') });
    callerMode = 'acceptEdits';
    callerCodexCap = codexCapForMode('acceptEdits');
  });

  it("a Codex conversation gets the Codex vocabulary — no Claude mode, the caller's Codex cap", async () => {
    callerCodexCap = { approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' };
    const deps = makeDeps();
    await run(capture(deps), HAMMOC_SESSION_SEND_TOOL, { sessionId: CX, content: 'x', model: 'gpt-5', effort: 'xhigh-codex' });
    const data = vi.mocked(deps.startTurn).mock.calls[0][0].data;
    expect(data).toEqual({ content: 'x', codexPolicyCap: callerCodexCap, model: 'gpt-5', codexEffort: 'xhigh-codex' });
    callerCodexCap = codexCapForMode('acceptEdits');
  });

  it('refuses a Claude effort outside the levels, an empty message and one over the limit', async () => {
    const tools = capture(makeDeps());
    expect((await run(tools, HAMMOC_SESSION_SEND_TOOL, { sessionId: A, content: 'x', effort: 'ultra' })).content[0].text).toMatch(/not a Claude effort level/);
    expect((await run(tools, HAMMOC_SESSION_SEND_TOOL, { sessionId: A, content: '  ' })).content[0].text).toMatch(/empty/);
    const long = 'x'.repeat(CONVERSATION_FLOW_TOOL_LIMITS.messageChars + 1);
    expect((await run(tools, HAMMOC_SESSION_SEND_TOOL, { sessionId: A, content: long })).content[0].text).toMatch(/limit is 100000/);
  });
});

// ── Steer ────────────────────────────────────────────────────────────────────────────────

describe('hammoc_session_steer (AC 3, 4)', () => {
  it("steers into the running turn under another AI's source; consent is asked unless interruptRun", async () => {
    const deps = makeDeps({ isSessionStreaming: vi.fn(() => true) });
    const tools = capture(deps);
    const res = await run(tools, HAMMOC_SESSION_STEER_TOOL, { sessionId: A, content: '  skip the tests  ' });
    expect(res.structuredContent).toMatchObject({ delivered: 'steered' });
    // RU-15.1 v2 verify5 신규-A: a same-project caller records no project — it follows the
    // run's project across a move.
    expect(deps.steerTurn).toHaveBeenCalledWith(A, 'skip the tests', {
      source: { by: 'agent', via: 'direct', callerSessionId: SELF },
      requireConsent: true,
    });
    await run(tools, HAMMOC_SESSION_STEER_TOOL, { sessionId: A, content: 'x', interruptRun: true });
    expect(vi.mocked(deps.steerTurn).mock.calls[1][2]).toMatchObject({ requireConsent: false });
    expect(deps.queue).not.toHaveBeenCalled();
  });

  it("RU-15.1 v2 #13: a steer into another project's conversation names the caller's project", async () => {
    const deps = makeDeps({ isSessionStreaming: vi.fn(() => true) });
    await run(capture(deps), HAMMOC_SESSION_STEER_TOOL, { sessionId: OTHER_S, content: 'x', projectSlug: 'other-proj' });
    expect(deps.steerTurn).toHaveBeenCalledWith(OTHER_S, 'x', {
      source: { by: 'agent', via: 'direct', callerSessionId: SELF, callerProjectSlug: 'proj' },
      requireConsent: true,
    });
  });

  it.each([
    ['a Claude turn wider than the caller', autoCeiling, 'default' as PermissionMode],
    ['a Codex turn wider than the caller', codexWorkspace, 'default' as PermissionMode],
  ])('%s is not steered — queued under the caller ceiling (wider-ceiling)', async (_label, turn, mode) => {
    callerMode = mode;
    callerCodexCap = codexCapForMode(mode);
    const deps = makeDeps({ isSessionStreaming: vi.fn(() => true), turnCeiling: vi.fn(() => turn) });
    const res = await run(capture(deps), HAMMOC_SESSION_STEER_TOOL, { sessionId: A, content: 'x' });
    expect(res.structuredContent).toMatchObject({ delivered: 'queued', reason: 'wider-ceiling' });
    expect(deps.steerTurn).not.toHaveBeenCalled();
    expect(deps.queue).toHaveBeenCalledWith(expect.objectContaining({ sessionId: SELF, projectSlug: 'proj' }), expect.anything(), ['x'], { sessionId: A, permissionMode: undefined, interruptRun: undefined });
    callerMode = 'acceptEdits';
    callerCodexCap = codexCapForMode('acceptEdits');
  });

  it('a turn as narrow as the caller is steered (Bypass caller into an Ask turn)', async () => {
    callerMode = 'bypassPermissions';
    callerCodexCap = codexCapForMode('bypassPermissions');
    const deps = makeDeps({ isSessionStreaming: vi.fn(() => true), turnCeiling: vi.fn(() => codexFull) });
    expect((await run(capture(deps), HAMMOC_SESSION_STEER_TOOL, { sessionId: A, content: 'x' })).structuredContent).toMatchObject({ delivered: 'steered' });
    callerMode = 'acceptEdits';
    callerCodexCap = codexCapForMode('acceptEdits');
  });

  it.each([
    ['no-active-turn', 'no-active-turn'],
    ['steer-failed', 'steer-refused'],
  ] as const)('a steer that did not go in (%s) is queued instead', async (reason, expected) => {
    const deps = makeDeps({ steerTurn: vi.fn(async () => ({ ok: false as const, reason })) });
    const res = await run(capture(deps), HAMMOC_SESSION_STEER_TOOL, { sessionId: A, content: 'x' });
    expect(res.structuredContent).toMatchObject({ delivered: 'queued', reason: expected });
  });

  it('consent needed or an unrecorded interjection is a refusal — nothing is queued', async () => {
    const consent = makeDeps({ steerTurn: vi.fn(async () => ({ ok: false as const, reason: 'consent-required' as const, label: 'nightly #2', running: true })) });
    const r1 = await run(capture(consent), HAMMOC_SESSION_STEER_TOOL, { sessionId: A, content: 'x' });
    expect(r1.isError).toBe(true);
    expect(r1.content[0].text).toMatch(/nightly #2.*interruptRun: true/s);
    expect(consent.queue).not.toHaveBeenCalled();
    const unrec = makeDeps({ steerTurn: vi.fn(async () => ({ ok: false as const, reason: 'interjection-unrecorded' as const })) });
    const r2 = await run(capture(unrec), HAMMOC_SESSION_STEER_TOOL, { sessionId: A, content: 'x' });
    expect(r2.content[0].text).toMatch(/could not be recorded/);
    expect(unrec.queue).not.toHaveBeenCalled();
  });

  it('turnRunsWider: unreadable turn reads as wider; same ceiling is not', () => {
    const c = { permissionMode: 'default' as PermissionMode, codexPolicyCap: codexCapForMode('default') };
    expect(turnRunsWider({ provider: 'unknown', mode: 'default', codex: codexCapForMode('default') }, c)).toBe(true);
    expect(turnRunsWider(askCeiling, c)).toBe(false);
    expect(turnRunsWider(autoCeiling, c)).toBe(true);
  });
});

// ── Edit branch ──────────────────────────────────────────────────────────────────────────

describe('hammoc_session_edit_branch (AC 5)', () => {
  it("a message without branches resumes at its parent; one starting a branch resumes at the branch point with one more branch expected", async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const plain = await run(tools, HAMMOC_SESSION_EDIT_BRANCH_TOOL, { sessionId: A, messageUuid: U3, content: 'redo' });
    expect(plain.structuredContent).toMatchObject({ delivered: 'started', branchFrom: A2 });
    expect(vi.mocked(deps.startTurn).mock.calls[0][0].data).toMatchObject({ content: 'redo', resumeSessionAt: A2 });
    expect(vi.mocked(deps.startTurn).mock.calls[0][0].data.expectedBranchTotal).toBeUndefined();
    await run(tools, HAMMOC_SESSION_EDIT_BRANCH_TOOL, { sessionId: A, messageUuid: U2, content: 'again' });
    expect(vi.mocked(deps.startTurn).mock.calls[1][0].data).toMatchObject({ resumeSessionAt: A1, expectedBranchTotal: 3 });
  });

  it('the first message, a busy conversation and a run-held one are refused', async () => {
    const tools = capture(makeDeps());
    expect((await run(tools, HAMMOC_SESSION_EDIT_BRANCH_TOOL, { sessionId: A, messageUuid: U1, content: 'x' })).content[0].text).toMatch(/first message/);
    const busy = makeDeps({ startTurn: vi.fn(() => ({ ok: false as const, kind: 'busy' as const })) });
    const r = await run(capture(busy), HAMMOC_SESSION_EDIT_BRANCH_TOOL, { sessionId: A, messageUuid: U3, content: 'x' });
    expect(r.content[0].text).toMatch(/cannot be queued.*hammoc_session_stop/s);
    expect(busy.queue).not.toHaveBeenCalled();
    const held = makeDeps({ getRunnerOwner: vi.fn(() => ({ instanceId: 'i-1', displayName: 'nightly #2' }) as never) });
    const h = await run(capture(held), HAMMOC_SESSION_EDIT_BRANCH_TOOL, { sessionId: A, messageUuid: U3, content: 'x' });
    expect(h.content[0].text).toMatch(/nightly #2.*cut the run off/s);
    expect(held.startTurn).not.toHaveBeenCalled();
  });

  it('a Codex conversation and a CLI project answer supported: false and send nothing', async () => {
    const deps = makeDeps();
    const codex = await run(capture(deps), HAMMOC_SESSION_EDIT_BRANCH_TOOL, { sessionId: CX, messageUuid: U3, content: 'x' });
    expect(codex.structuredContent).toMatchObject({ supported: false, reason: 'codex-no-branches' });
    const cli = makeDeps({ getEngineMode: vi.fn(async () => 'cli' as const) });
    const c = await run(capture(cli), HAMMOC_SESSION_EDIT_BRANCH_TOOL, { sessionId: A, messageUuid: U3, content: 'x' });
    expect(c.structuredContent).toMatchObject({ supported: false, reason: 'cli-transmission' });
    expect(deps.startTurn).not.toHaveBeenCalled();
    expect(cli.startTurn).not.toHaveBeenCalled();
  });

  it("the edited turn runs under the caller's ceiling", async () => {
    callerMode = 'auto';
    callerCodexCap = codexCapForMode('auto');
    const deps = makeDeps();
    await run(capture(deps), HAMMOC_SESSION_EDIT_BRANCH_TOOL, { sessionId: A, messageUuid: U3, content: 'x' });
    expect(vi.mocked(deps.startTurn).mock.calls[0][0].data).toMatchObject({ permissionMode: 'auto', codexPolicyCap: codexCapForMode('auto') });
    callerMode = 'acceptEdits';
    callerCodexCap = codexCapForMode('acceptEdits');
  });
});

// ── Summarize from ───────────────────────────────────────────────────────────────────────

describe('hammoc_session_summarize_from (AC 6)', () => {
  it("runs the screen's core with the call's cancel signal and points to edit_branch", async () => {
    const deps = makeDeps();
    const controller = new AbortController();
    const res = await run(capture(deps), HAMMOC_SESSION_SUMMARIZE_FROM_TOOL, { sessionId: A, messageUuid: U2 }, CTX, { signal: controller.signal });
    expect(deps.summarizeFrom).toHaveBeenCalledWith('Proj', A, U2, { signal: controller.signal, lang: 'en' });
    expect(res.structuredContent).toMatchObject({ sessionId: A, messageUuid: U2, summary: 'what happened next', truncated: false });
    expect(res.content[0].text).toMatch(/hammoc_session_edit_branch/);
  });

  it('a cancelled call reports the cancel; too few messages and Codex are refused', async () => {
    const controller = new AbortController();
    const cancelled = makeDeps({
      summarizeFrom: vi.fn(async () => {
        controller.abort();
        throw new Error('aborted');
      }),
    });
    const r = await run(capture(cancelled), HAMMOC_SESSION_SUMMARIZE_FROM_TOOL, { sessionId: A, messageUuid: U2 }, CTX, { signal: controller.signal });
    expect(r.content[0].text).toMatch(/cancelled/);
    const few = makeDeps({ summarizeFrom: vi.fn(async () => ({ ok: false as const, kind: 'too-few' as const })) });
    expect((await run(capture(few), HAMMOC_SESSION_SUMMARIZE_FROM_TOOL, { sessionId: A, messageUuid: U2 })).content[0].text).toMatch(/at least 4/);
    const deps = makeDeps();
    expect((await run(capture(deps), HAMMOC_SESSION_SUMMARIZE_FROM_TOOL, { sessionId: CX, messageUuid: U2 })).content[0].text).toMatch(/Codex sessions cannot be summarized/);
    expect(deps.summarizeFrom).not.toHaveBeenCalled();
  });

  it('cuts a long summary', async () => {
    const deps = makeDeps({ summarizeFrom: vi.fn(async () => ({ ok: true as const, summary: 's'.repeat(CONVERSATION_FLOW_TOOL_LIMITS.summaryChars + 5), messageCount: 9 })) });
    const res = await run(capture(deps), HAMMOC_SESSION_SUMMARIZE_FROM_TOOL, { sessionId: A, messageUuid: U2 });
    expect(res.structuredContent).toMatchObject({ truncated: true });
    expect((res.structuredContent!.summary as string).length).toBe(CONVERSATION_FLOW_TOOL_LIMITS.summaryChars + 1);
  });
});

// ── Branches ─────────────────────────────────────────────────────────────────────────────

describe('hammoc_session_branches (AC 7)', () => {
  it('lists branch points with their selectionKey; that key reads the other branch (round trip); reads only', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const first = await run(tools, HAMMOC_SESSION_BRANCHES_TOOL, { sessionId: A });
    expect(deps.readBranch).toHaveBeenCalledWith('Proj', A, {});
    const points = first.structuredContent!.branchPoints as Array<{ messageUuid: string; selectionKey: string; total: number; current: number }>;
    expect(points).toEqual([{ messageUuid: U2, selectionKey: A1, total: 2, current: 1 }]);
    const second = await run(tools, HAMMOC_SESSION_BRANCHES_TOOL, { sessionId: A, branchSelections: { [points[0].selectionKey]: 0 } });
    expect(deps.readBranch).toHaveBeenLastCalledWith('Proj', A, { [A1]: 0 });
    expect((second.structuredContent!.messages as Array<{ id: string }>).map((m) => m.id)).toEqual([U1, A1, OLD_U2]);
    expect(second.structuredContent!.branchPoints).toEqual([{ messageUuid: OLD_U2, selectionKey: A1, total: 2, current: 0 }]);
  });

  it('pages from the newest end and bounds message text (hammoc_session_history shape)', async () => {
    const long = msg(U3, 'user', { content: 'y'.repeat(5000) });
    const deps = makeDeps({ readBranch: vi.fn(async () => [...CURRENT.slice(0, 4), long]) });
    const res = await run(capture(deps), HAMMOC_SESSION_BRANCHES_TOOL, { sessionId: A, limit: 2, offset: 1, maxContentChars: 200 });
    expect((res.structuredContent!.messages as Array<{ id: string }>).map((m) => m.id)).toEqual([U2, A2]);
    expect(res.structuredContent!.pagination).toEqual({ total: 5, limit: 2, offset: 1, hasMore: true });
    const last = await run(capture(deps), HAMMOC_SESSION_BRANCHES_TOOL, { sessionId: A, limit: 1, maxContentChars: 200 });
    expect((last.structuredContent!.messages as Array<{ contentTruncated?: boolean }>)[0].contentTruncated).toBe(true);
  });

  it('a Codex conversation has no branch points', async () => {
    const deps = makeDeps({ readBranch: vi.fn(async () => [msg(U1, 'user'), msg(A1, 'assistant')]) });
    const res = await run(capture(deps), HAMMOC_SESSION_BRANCHES_TOOL, { sessionId: CX });
    expect(res.structuredContent!.branchPoints).toEqual([]);
  });

  it('caps the branch point list', async () => {
    const many = Array.from({ length: CONVERSATION_FLOW_TOOL_LIMITS.branchPoints + 3 }, (_, i) =>
      msg(`20000000-0000-4000-8000-${String(i).padStart(12, '0')}`, 'user', { branchInfo: { total: 2, current: 1, selectionKey: `k${i}` } }),
    );
    const res = await run(capture(makeDeps({ readBranch: vi.fn(async () => many) })), HAMMOC_SESSION_BRANCHES_TOOL, { sessionId: A });
    expect((res.structuredContent!.branchPoints as unknown[]).length).toBe(CONVERSATION_FLOW_TOOL_LIMITS.branchPoints);
    expect(res.structuredContent!.truncated).toBe(true);
  });
});

// ── Rewind ───────────────────────────────────────────────────────────────────────────────

describe('file rewind (AC 8)', () => {
  it('the preview runs the core with dryRun and reports the counts', async () => {
    const deps = makeDeps();
    const res = await run(capture(deps), HAMMOC_SESSION_REWIND_PREVIEW_TOOL, { sessionId: A, messageUuid: U2 });
    expect(deps.rewindFiles).toHaveBeenCalledWith({ sessionId: A, workingDirectory: OWN_DIR, messageUuid: U2, dryRun: true });
    expect(res.structuredContent).toMatchObject({ canRewind: true, filesChanged: 2, insertions: 10, deletions: 3 });
  });

  it('applying needs confirm = messageUuid; with it the core runs without dryRun', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const wrong = await run(tools, HAMMOC_SESSION_REWIND_FILES_TOOL, { sessionId: A, messageUuid: U2, confirm: U3 });
    expect(wrong.isError).toBe(true);
    expect(deps.rewindFiles).not.toHaveBeenCalled();
    const ok = await run(tools, HAMMOC_SESSION_REWIND_FILES_TOOL, { sessionId: A, messageUuid: U2, confirm: U2 });
    expect(ok.structuredContent).toMatchObject({ rewound: true, filesChanged: 2 });
    expect(deps.rewindFiles).toHaveBeenCalledWith({ sessionId: A, workingDirectory: OWN_DIR, messageUuid: U2, dryRun: false, previewFirst: true });
  });

  // RU-05.3 v2 #9: the SDK's `filesChanged` is a list of paths, and its real rewind carries no stats.
  it('the preview counts the paths the SDK lists; none listed = 0', async () => {
    const res = await run(capture(makeDeps()), HAMMOC_SESSION_REWIND_PREVIEW_TOOL, { sessionId: A, messageUuid: U2 });
    expect(res.content[0].text).toMatch(/^Rewinding to that message would change 2 file\(s\) \(\+10 \/ -3 lines\)\. Nothing was changed\./);
    expect(res.structuredContent!.filesChanged).toBe(2);
    const none = makeDeps({ rewindFiles: vi.fn(async (opts) => fakeRewindCore(opts, { canRewind: true, filesChanged: [], insertions: 0, deletions: 0 })) });
    const empty = await run(capture(none), HAMMOC_SESSION_REWIND_PREVIEW_TOOL, { sessionId: A, messageUuid: U2 });
    expect(empty.content[0].text).toMatch(/would change 0 file\(s\)/);
    expect(empty.structuredContent!.filesChanged).toBe(0);
  });

  it('the apply reports the preview taken in the same mark; an apply answer with its own stats wins', async () => {
    const res = await run(capture(makeDeps()), HAMMOC_SESSION_REWIND_FILES_TOOL, { sessionId: A, messageUuid: U2, confirm: U2 });
    expect(res.content[0].text).toMatch(/^Rewound 2 file\(s\) \(\+10 \/ -3 lines\): every file conversation .* is back to how it was then\./);
    expect(res.structuredContent).toMatchObject({ rewound: true, filesChanged: 2, insertions: 10, deletions: 3, skippedLinks: 0 });
    const own = makeDeps({ rewindFiles: vi.fn(async (opts) => fakeRewindCore(opts, REWIND_PREVIEW, { canRewind: true, filesChanged: ['/abs/proj/a.ts'], insertions: 4, deletions: 1 })) });
    const r = await run(capture(own), HAMMOC_SESSION_REWIND_FILES_TOOL, { sessionId: A, messageUuid: U2, confirm: U2 });
    expect(r.structuredContent).toMatchObject({ filesChanged: 1, insertions: 4, deletions: 1 });
  });

  it('files left alone for link safety are named and the apply does not say every file is back', async () => {
    const deps = makeDeps({ rewindFiles: vi.fn(async (opts) => fakeRewindCore(opts, REWIND_PREVIEW, { canRewind: true, skippedLinks: 1 })) });
    const res = await run(capture(deps), HAMMOC_SESSION_REWIND_FILES_TOOL, { sessionId: A, messageUuid: U2, confirm: U2 });
    expect(res.content[0].text).toMatch(/^Rewound 2 file\(s\) \(\+10 \/ -3 lines\), but 1 of them were NOT put back: a symbolic or hard link/);
    expect(res.content[0].text).not.toMatch(/every file/);
    expect(res.structuredContent).toMatchObject({ rewound: true, filesChanged: 2, skippedLinks: 1 });
  });

  // RU-03.1 v2 #23: the SDK answers a rewind that refused every file for link safety as a success.
  it('an apply whose link-safety refusals cover every previewed file is a tool error, not a rewind', async () => {
    const deps = makeDeps({ rewindFiles: vi.fn(async (opts) => fakeRewindCore(opts, REWIND_PREVIEW, { canRewind: true, skippedLinks: 2 }, ['/abs/proj/a.ts', '/abs/proj/b.ts'])) });
    const res = await run(capture(deps), HAMMOC_SESSION_REWIND_FILES_TOOL, { sessionId: A, messageUuid: U2, confirm: U2 });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/^Nothing was put back: all 2 file\(s\) conversation .* have a symbolic or hard link/);
    expect(res.content[0].text).not.toMatch(/Rewound/);
    expect(res.structuredContent?.rewound).toBeUndefined();
  });

  // RU-03.1 v2 verify9 신규-A: the SDK's skip count also takes in unchanged tracked files with a link
  // at their path — the paths still differing right after the apply decide what was left.
  it('a skip count that covers unchanged linked files is still a rewind: nothing still differs = every file back', async () => {
    const deps = makeDeps({ rewindFiles: vi.fn(async (opts) => fakeRewindCore(opts, REWIND_PREVIEW, { canRewind: true, skippedLinks: 2 }, [])) });
    const res = await run(capture(deps), HAMMOC_SESSION_REWIND_FILES_TOOL, { sessionId: A, messageUuid: U2, confirm: U2 });
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).toMatch(/^Rewound 2 file\(s\) \(\+10 \/ -3 lines\): every file conversation .* is back to how it was then\./);
    expect(res.structuredContent).toMatchObject({ rewound: true, filesChanged: 2, skippedLinks: 2, notRestored: [] });
  });

  it('names as left only the previewed files that still differ after the apply', async () => {
    const deps = makeDeps({ rewindFiles: vi.fn(async (opts) => fakeRewindCore(opts, REWIND_PREVIEW, { canRewind: true, skippedLinks: 2 }, ['/abs/proj/b.ts'])) });
    const res = await run(capture(deps), HAMMOC_SESSION_REWIND_FILES_TOOL, { sessionId: A, messageUuid: U2, confirm: U2 });
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).toMatch(/^Rewound 2 file\(s\) .*, but 1 of them were NOT put back \(\/abs\/proj\/b\.ts\): a symbolic or hard link/);
    expect(res.structuredContent).toMatchObject({ rewound: true, skippedLinks: 2, notRestored: ['/abs/proj/b.ts'] });
  });

  it('without the still-differing list (the check failed) reports the skip count, never "nothing put back"', async () => {
    const deps = makeDeps({ rewindFiles: vi.fn(async (opts) => fakeRewindCore(opts, REWIND_PREVIEW, { canRewind: true, skippedLinks: 2 })) });
    const res = await run(capture(deps), HAMMOC_SESSION_REWIND_FILES_TOOL, { sessionId: A, messageUuid: U2, confirm: U2 });
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).toMatch(/, but 2 of them were NOT put back: a symbolic or hard link/);
    expect(res.structuredContent).toMatchObject({ rewound: true, skippedLinks: 2 });
    expect(res.structuredContent?.notRestored).toBeUndefined();
  });

  it('a preview that refuses inside the apply changes nothing and says so', async () => {
    const deps = makeDeps({ rewindFiles: vi.fn(async (opts) => fakeRewindCore(opts, { canRewind: false, error: 'No file checkpoint found for this message.' })) });
    const res = await run(capture(deps), HAMMOC_SESSION_REWIND_FILES_TOOL, { sessionId: A, messageUuid: U2, confirm: U2 });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/cannot be rewound to that message: No file checkpoint found.*Nothing was changed/s);
  });

  it("a person's card for the apply keeps the right count as its result", async () => {
    const raised: Array<NonNullable<Parameters<NonNullable<GradeGateDeps['requestConfirmation']>>[0]['call']>> = [];
    const gate = makeGateDeps({
      ceilingOf: () => askCeiling,
      callerHasPerson: () => true,
      requestConfirmation: async (input) => {
        raised.push(input.call!);
        return { card: { id: 'card-1', action: 'tool-call', callerSessionId: input.callerSessionId, callerProjectSlug: input.callerProjectSlug, createdAt: 0, status: 'open', content: input.call!.content } as never, duplicate: false };
      },
    });
    const deps = makeDeps();
    const res = await run(capture(deps, gate), HAMMOC_SESSION_REWIND_FILES_TOOL, { sessionId: A, messageUuid: U2, confirm: U2 });
    expect(res.content[0].text).toMatch(/^Awaiting a person/);
    expect(deps.rewindFiles).not.toHaveBeenCalled();
    const done = await raised[0].execute();
    expect(done).toMatchObject({ ok: true });
    expect(done.ok && done.outcome.summary).toMatch(/^Rewound 2 file\(s\) \(\+10 \/ -3 lines\): every file/);
  });

  it.each([
    ['Ask', askCeiling],
    ['Auto', autoCeiling],
    ['Plan (read-only)', planCeiling],
    ['Codex workspace-write', codexWorkspace],
  ])('applying from a %s caller is refused (Bypass only)', async (_label, ceiling) => {
    const deps = makeDeps();
    const res = await run(capture(deps, makeGateDeps({ ceilingOf: () => ceiling })), HAMMOC_SESSION_REWIND_FILES_TOOL, { sessionId: A, messageUuid: U2, confirm: U2 });
    expect(res.isError).toBe(true);
    expect(deps.rewindFiles).not.toHaveBeenCalled();
  });

  it('a Codex never × full-access caller is Bypass', async () => {
    const deps = makeDeps();
    const res = await run(capture(deps, makeGateDeps({ ceilingOf: () => codexFull })), HAMMOC_SESSION_REWIND_FILES_TOOL, { sessionId: A, messageUuid: U2, confirm: U2 });
    expect(res.isError).toBeUndefined();
  });

  it("another conversation's turn or a run in the project refuses it; the caller's own turn does not", async () => {
    const deps = makeDeps();
    const other = await run(capture(deps, makeGateDeps({ runningTurnSessions: () => [SELF, A] })), HAMMOC_SESSION_REWIND_FILES_TOOL, { sessionId: A, messageUuid: U2, confirm: U2 });
    expect(other.isError).toBe(true);
    const run2 = await run(capture(deps, makeGateDeps({ runningRunnerTrees: () => [{ instanceId: "run-1", displayName: "Nightly" }] })), HAMMOC_SESSION_REWIND_FILES_TOOL, { sessionId: A, messageUuid: U2, confirm: U2 });
    expect(run2.isError).toBe(true);
    expect(deps.rewindFiles).not.toHaveBeenCalled();
    const own = await run(capture(deps, makeGateDeps({ runningTurnSessions: () => [SELF] })), HAMMOC_SESSION_REWIND_FILES_TOOL, { sessionId: A, messageUuid: U2, confirm: U2 });
    expect(own.isError).toBeUndefined();
  });

  it('a running conversation is refused by the core (stop it first)', async () => {
    const deps = makeDeps({ rewindFiles: vi.fn(async () => ({ kind: 'streaming' as const })) });
    const res = await run(capture(deps), HAMMOC_SESSION_REWIND_PREVIEW_TOOL, { sessionId: A, messageUuid: U2 });
    expect(res.content[0].text).toMatch(/turn is running.*hammoc_session_stop/s);
  });

  it.each([HAMMOC_SESSION_REWIND_PREVIEW_TOOL, HAMMOC_SESSION_REWIND_FILES_TOOL])('%s: Codex and a CLI project answer supported: false without the core', async (name) => {
    const deps = makeDeps();
    const codex = await run(capture(deps), name, { sessionId: CX, messageUuid: U2, confirm: U2 });
    expect(codex.structuredContent).toMatchObject({ supported: false, reason: 'codex-no-checkpoints' });
    const cli = makeDeps({ getEngineMode: vi.fn(async () => 'cli' as const) });
    const c = await run(capture(cli), name, { sessionId: A, messageUuid: U2, confirm: U2 });
    expect(c.structuredContent).toMatchObject({ supported: false, reason: 'cli-transmission' });
    expect(deps.rewindFiles).not.toHaveBeenCalled();
    expect(cli.rewindFiles).not.toHaveBeenCalled();
  });
});

// ── Story 61.12: hammoc_session_fork ──────────────────────────────────────────────────────

describe('hammoc_session_fork (Story 61.12)', () => {
  const sourceOf = (deps: ConversationFlowToolDeps) => (vi.mocked(deps.hubCreate).mock.calls[0][1] as { source: string }).source;

  it('registers R2 as a run launch, no readOnlyHint', () => {
    const tools = capture(makeDeps());
    expect(gradeOf(HAMMOC_SESSION_FORK_TOOL)).toBe('R2');
    expect(tools.get(HAMMOC_SESSION_FORK_TOOL)!.config.annotations?.readOnlyHint).toBeUndefined();
    expect(RUNNER_LAUNCH_TOOL_NAMES.has(`mcp__hammoc__${HAMMOC_SESSION_FORK_TOOL}`)).toBe(true);
  });

  it('launches the session-start body with a fork source (origin load → fork at the reply → release → prompt) and the start result + fork fields', async () => {
    const deps = makeDeps();
    const res = await run(capture(deps), HAMMOC_SESSION_FORK_TOOL, { sessionId: A, messageUuid: A1, message: 'try "the other" way' });
    expect(res.isError).toBeUndefined();
    expect(vi.mocked(deps.hubCreate).mock.calls[0][0]).toBe('Proj');
    expect(vi.mocked(deps.hubCreate).mock.calls[0][1]).toMatchObject({ label: 'session-fork', runLevel: 'bypassPermissions', permissionModeCeiling: 'bypassPermissions' });
    expect(sourceOf(deps)).toBe(
      [
        `const origin = await api.session({ id: ${JSON.stringify(A)} });`,
        `const s = await api.session({ fork: origin, at: ${JSON.stringify(A1)} });`,
        'await origin.release();',
        `const reply = await s.prompt(${JSON.stringify('try "the other" way')});`,
        'return reply;',
      ].join('\n'),
    );
    expect(res.structuredContent).toMatchObject({
      instanceId: 'inst-1',
      displayName: 'session-fork #1',
      projectSlug: 'Proj',
      engine: 'claude',
      state: 'created',
      watchId: 'watch-1',
      forkedFromSessionId: A,
      messageUuid: A1,
    });
    expect(res.structuredContent).not.toHaveProperty('originSessionId');
    expect(res.content[0].text).toMatch(/Fork of conversation .*\(up to message/);
    // Claude whatever the project's default engine for new conversations.
    expect(deps.getEffectiveProvider).not.toHaveBeenCalled();
  });

  it('no messageUuid = a fork from the latest point (no at)', async () => {
    const deps = makeDeps();
    const res = await run(capture(deps), HAMMOC_SESSION_FORK_TOOL, { sessionId: A, message: 'go' });
    expect(res.isError).toBeUndefined();
    expect(sourceOf(deps)).toContain('api.session({ fork: origin });');
    expect(res.structuredContent).not.toHaveProperty('messageUuid');
  });

  it("a reply's piece id (<uuid>-text-0) forks at its base id", async () => {
    const deps = makeDeps({
      readBranch: vi.fn(async () => [msg(U1, 'user'), msg(`${A1}-thinking`, 'assistant'), msg(`${A1}-text-0`, 'assistant')]),
    });
    const res = await run(capture(deps), HAMMOC_SESSION_FORK_TOOL, { sessionId: A, messageUuid: `${A1}-text-0`, message: 'go' });
    expect(res.isError).toBeUndefined();
    expect(sourceOf(deps)).toContain(`at: ${JSON.stringify(A1)}`);
    expect(res.structuredContent).toMatchObject({ messageUuid: A1 });
  });

  it('a child run from a held conversation keeps the shared originSessionId next to forkedFromSessionId', async () => {
    const deps = makeDeps({
      judgeCallingSession: vi.fn(() => ({ allowed: false })),
      isRunnerTurn: vi.fn(() => true),
      hubAdopt: vi.fn(async () => ({ ...(FORK_ROW as object), parentInstanceId: 'parent-1', originSessionId: SELF }) as never),
    });
    const res = await run(capture(deps), HAMMOC_SESSION_FORK_TOOL, { sessionId: A, message: 'go', wait: false });
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toMatchObject({ parentInstanceId: 'parent-1', originSessionId: SELF, forkedFromSessionId: A });
  });

  it("another project's conversation forks into that project", async () => {
    const deps = makeDeps();
    const res = await run(capture(deps), HAMMOC_SESSION_FORK_TOOL, { sessionId: OTHER_S, message: 'go', projectSlug: 'other-proj' });
    expect(res.isError).toBeUndefined();
    expect(vi.mocked(deps.hubCreate).mock.calls[0][0]).toBe('other-proj');
  });

  const refusals: Array<[string, Record<string, unknown>, RegExp]> = [
    ['a conversation of another project named by id only', { sessionId: OTHER_S, message: 'go' }, /not found in project/],
    ['a malformed id', { sessionId: 'nope', message: 'go' }, /not a valid session id/],
    ["a person's message", { sessionId: A, messageUuid: U2, message: 'go' }, /not a reply of the AI/],
    ['a message of an older branch', { sessionId: A, messageUuid: OLD_U2, message: 'go' }, /not a reply of the AI/],
    ['an unknown message', { sessionId: A, messageUuid: FOREIGN, message: 'go' }, /not a reply of the AI/],
    ['the calling session itself', { sessionId: SELF, message: 'go' }, /calling session itself/],
  ];
  for (const [label, args, pattern] of refusals) {
    it(`refuses ${label} — nothing launched`, async () => {
      const deps = makeDeps();
      const res = await run(capture(deps), HAMMOC_SESSION_FORK_TOOL, args);
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(pattern);
      expect(deps.hubCreate).not.toHaveBeenCalled();
    });
  }

  it('a Codex conversation and a CLI-transmission project answer supported: false — nothing launched', async () => {
    const deps = makeDeps();
    const codex = await run(capture(deps), HAMMOC_SESSION_FORK_TOOL, { sessionId: CX, messageUuid: A1, message: 'go' });
    expect(codex.structuredContent).toMatchObject({ supported: false, reason: 'codex-latest-point-only' });
    const cliDeps = makeDeps({ getEngineMode: vi.fn(async () => 'cli' as const) });
    const cli = await run(capture(cliDeps), HAMMOC_SESSION_FORK_TOOL, { sessionId: A, message: 'go' });
    expect(cli.structuredContent).toMatchObject({ supported: false, reason: 'cli-transmission' });
    expect(deps.hubCreate).not.toHaveBeenCalled();
    expect(cliDeps.hubCreate).not.toHaveBeenCalled();
  });

  it('a held origin and a running origin are refused before anything starts', async () => {
    const held = makeDeps({ getRunnerOwner: vi.fn(() => ({ instanceId: 'i-9', displayName: 'loop #2' }) as never) });
    const r1 = await run(capture(held), HAMMOC_SESSION_FORK_TOOL, { sessionId: A, message: 'go' });
    expect(r1.isError).toBe(true);
    expect(r1.content[0].text).toMatch(/held by script instance "loop #2".*hammoc_runner_status/);
    const busy = makeDeps({ isSessionStreaming: vi.fn(() => true) });
    const r2 = await run(capture(busy), HAMMOC_SESSION_FORK_TOOL, { sessionId: A, message: 'go' });
    expect(r2.isError).toBe(true);
    expect(r2.content[0].text).toMatch(/A turn is running/);
    expect(held.hubCreate).not.toHaveBeenCalled();
    expect(busy.hubCreate).not.toHaveBeenCalled();
  });

  it('an empty or over-long message is refused', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_SESSION_FORK_TOOL, { sessionId: A, message: '  ' })).isError).toBe(true);
    const long = await run(tools, HAMMOC_SESSION_FORK_TOOL, { sessionId: A, message: 'x'.repeat(8_001) });
    expect(long.content[0].text).toMatch(/at most 8000/);
    expect(deps.hubCreate).not.toHaveBeenCalled();
  });

  it('wait: false starts without a watch; the default registers one', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const quiet = await run(tools, HAMMOC_SESSION_FORK_TOOL, { sessionId: A, message: 'go', wait: false });
    expect(quiet.structuredContent).toMatchObject({ watchNotRegistered: 'wait: false' });
    expect(deps.registerRunnerWatch).not.toHaveBeenCalled();
    await run(tools, HAMMOC_SESSION_FORK_TOOL, { sessionId: A, message: 'go' });
    expect(deps.registerRunnerWatch).toHaveBeenCalledTimes(1);
  });

  it('a read-only ceiling is refused by the common gate (R2)', async () => {
    const deps = makeDeps();
    const res = await run(capture(deps, makeGateDeps({ ceilingOf: () => planCeiling })), HAMMOC_SESSION_FORK_TOOL, { sessionId: A, message: 'go' });
    expect(res.isError).toBe(true);
    expect(deps.hubCreate).not.toHaveBeenCalled();
  });
});
