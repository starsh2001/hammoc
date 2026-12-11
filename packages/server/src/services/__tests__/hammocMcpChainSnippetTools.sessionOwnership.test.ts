/**
 * Story 53.1 → Story 59.4 — runner ownership on the shared MCP push path
 * (`validateTargetClampAndPush` — hammoc_chain_push AND hammoc_snippet_inject
 * go through it). Since 59.4 a push into a conversation a run holds is no
 * longer refused: it is recorded as an interjection (another conversation's
 * AI) before it is queued. Only the run's OWN input — a push from a runner
 * turn of the tree that holds the target — is still refused. Sibling of the
 * 40.4 suite: same captured-tool harness with injected fake deps; ownership
 * reads the module-SHARED ledger (the production shape), so fake owners are
 * registered there and released in afterEach.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { PermissionMode, SnippetReadResponse, SnippetWriteResponse } from '@hammoc/shared';
import {
  registerChainSnippetTools,
  HAMMOC_CHAIN_PUSH_TOOL,
  HAMMOC_SNIPPET_INJECT_TOOL,
  type ChainSnippetToolDeps,
} from '../hammocMcpChainSnippetTools.js';
import { sharedSessionOwnershipLedger } from '../scriptRunner/sessionOwnership.js';

type ToolHandler = (...args: unknown[]) => Promise<{
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}>;

function captureTools(deps: ChainSnippetToolDeps): Map<string, { handler: ToolHandler }> {
  const tools = new Map<string, { handler: ToolHandler }>();
  const fakeServer = {
    registerTool: (name: string, _config: unknown, handler: ToolHandler) => {
      tools.set(name, { handler });
    },
  } as unknown as McpServer;
  registerChainSnippetTools(fakeServer, deps);
  return tools;
}

function extraFor(ctx?: { sessionId: string; projectSlug?: string; projectPath?: string }) {
  return { authInfo: { extra: { hammoc: ctx } } };
}

const READ_STUB: SnippetReadResponse = {
  scope: 'user',
  name: 'greet',
  content: 'hello',
  mtime: '2026-01-01T00:00:00.000Z',
  size: 5,
  absolutePath: '/home/.hammoc/snippets/greet.md',
};
const WRITE_STUB: SnippetWriteResponse = { success: true, size: 10, mtime: '2026-01-01T00:00:00.000Z' };

function makeDeps(overrides: Partial<ChainSnippetToolDeps> = {}): ChainSnippetToolDeps {
  let minted = 0;
  return {
    pushChain: vi.fn(() => ({ ok: true as const, chainLength: 1 })),
    isSessionStreamingInProject: vi.fn(() => true),
    sessionExists: vi.fn(async () => true),
    getSessionPermissionMode: vi.fn((): PermissionMode | undefined => 'default'),
    getSessionCodexPolicyCap: vi.fn(() => ({ approvalPolicy: 'on-request' as const, sandboxPolicy: 'workspace-write' as const })),
    resolveSnippet: vi.fn(async () => ['resolved prompt']),
    expandSnippetBody: vi.fn(async (_name: string, content: string) => content),
    readSnippet: vi.fn(async () => READ_STUB),
    createSnippet: vi.fn(async () => WRITE_STUB),
    checkPush: vi.fn(() => ({ ok: true as const, chainLength: 0 })),
    newItemId: vi.fn(() => `item-${++minted}`),
    recordInterjections: vi.fn(async () => ({ ok: true as const })),
    withdrawInterjections: vi.fn(),
    // A person's turn unless a test says otherwise.
    isRunnerOwnTurn: vi.fn(() => false),
    resolveProjectBySlug: vi.fn(async (slug: string) =>
      slug === 'other-proj' ? ({ projectSlug: 'other-proj', originalPath: '/abs/other' } as never) : null,
    ),
    ...overrides,
  };
}

const CTX = { sessionId: 'sess-1', projectSlug: 'proj', projectPath: '/abs/proj' };
const TARGET_UUID = '123e4567-e89b-42d3-a456-426614174000';
const TREE_A = 'inst-59-tree-a';
const TREE_B = 'inst-59-tree-b';
const OWNER_DISPLAY_NAME = 'push-guard #2';
// RU-15.1 v2 verify5 신규-A: a same-project caller records no project — it follows the run's
// project across a move. Only another project's caller carries its slug (RU-15.1 v2 #13).
const AGENT_SOURCE = { by: 'agent', via: 'queued', callerSessionId: CTX.sessionId } as const;
const CROSS_AGENT_SOURCE = { ...AGENT_SOURCE, callerProjectSlug: CTX.projectSlug } as const;

function ownSession(sessionId: string, instanceId: string = TREE_A): void {
  sharedSessionOwnershipLedger.own(sessionId, {
    instanceId,
    projectSlug: 'proj',
    displayName: OWNER_DISPLAY_NAME,
    hooks: { pendingRequestId: () => undefined },
  });
}

afterEach(() => {
  sharedSessionOwnershipLedger.releaseAllOwnedBy(TREE_A);
  sharedSessionOwnershipLedger.releaseAllOwnedBy(TREE_B);
});

async function push(deps: ChainSnippetToolDeps, args: Record<string, unknown>) {
  return captureTools(deps).get(HAMMOC_CHAIN_PUSH_TOOL)!.handler(args, extraFor(CTX));
}

describe('hammoc_chain_push into a run-held conversation (Story 59.4, AC2)', () => {
  it("another conversation's AI: recorded as an interjection, then queued under the recorded ids", async () => {
    ownSession(TARGET_UUID);
    const deps = makeDeps();
    const res = await push(deps, { prompts: ['x'], sessionId: TARGET_UUID });
    expect(res.isError).toBeUndefined();
    expect(deps.recordInterjections).toHaveBeenCalledWith(TARGET_UUID, ['item-1'], AGENT_SOURCE, { requireConsent: true });
    expect(deps.pushChain).toHaveBeenCalledWith(
      TARGET_UUID,
      ['x'],
      expect.objectContaining({ itemIds: ['item-1'], interjectionSource: AGENT_SOURCE }),
    );
    // A person's turn queues no own-input mark.
    expect(vi.mocked(deps.pushChain).mock.calls[0][2]).not.toHaveProperty('runnerTree');
  });

  it('a failed record queues nothing and reports a tool error (hard constraint 4)', async () => {
    ownSession(TARGET_UUID);
    const deps = makeDeps({ recordInterjections: vi.fn(async () => ({ ok: false as const })) });
    const res = await push(deps, { prompts: ['x'], sessionId: TARGET_UUID });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('could not be recorded');
    expect(deps.pushChain).not.toHaveBeenCalled();
  });

  it('checks that refuse the push run BEFORE the record — a refused push never stops the run', async () => {
    ownSession(TARGET_UUID);
    const capFull = makeDeps({ checkPush: vi.fn(() => ({ ok: false as const, kind: 'cap' as const, currentCount: 10, cap: 10 })) });
    expect((await push(capFull, { prompts: ['x'], sessionId: TARGET_UUID })).isError).toBe(true);
    expect(capFull.recordInterjections).not.toHaveBeenCalled();
    expect(capFull.pushChain).not.toHaveBeenCalled();

    const tooLong = makeDeps({ checkPush: vi.fn(() => ({ ok: false as const, kind: 'content-too-long' as const, index: 0 })) });
    expect((await push(tooLong, { prompts: ['x'], sessionId: TARGET_UUID })).isError).toBe(true);
    expect(tooLong.recordInterjections).not.toHaveBeenCalled();

    const escalation = makeDeps();
    const res = await push(escalation, { prompts: ['x'], sessionId: TARGET_UUID, permissionMode: 'bypassPermissions' });
    expect(res.content[0].text).toMatch(/escalation blocked/i);
    expect(escalation.recordInterjections).not.toHaveBeenCalled();
  });

  it('a push refused after the record (the chain filled meanwhile) withdraws every cause it recorded', async () => {
    ownSession(TARGET_UUID);
    const deps = makeDeps({
      pushChain: vi.fn(() => ({ ok: false as const, kind: 'cap' as const, currentCount: 10, cap: 10 })),
    });
    const res = await push(deps, { prompts: ['a', 'b'], sessionId: TARGET_UUID });
    expect(res.isError).toBe(true);
    expect(deps.recordInterjections).toHaveBeenCalledWith(TARGET_UUID, ['item-1', 'item-2'], AGENT_SOURCE, { requireConsent: true });
    expect(deps.withdrawInterjections).toHaveBeenCalledWith(TARGET_UUID, ['item-1', 'item-2']);
  });

  it("the run's own turn: a target its own tree holds is refused (cross-session and self-push)", async () => {
    ownSession(CTX.sessionId);
    ownSession(TARGET_UUID);
    const deps = makeDeps({ isRunnerOwnTurn: vi.fn(() => true) });
    const cross = await push(deps, { prompts: ['x'], sessionId: TARGET_UUID });
    expect(cross.isError).toBe(true);
    expect(cross.content[0].text).toContain(OWNER_DISPLAY_NAME);
    const self = await push(deps, { prompts: ['x'] });
    expect(self.isError).toBe(true);
    expect(deps.recordInterjections).not.toHaveBeenCalled();
    expect(deps.pushChain).not.toHaveBeenCalled();
  });

  it("the run's own turn: an unheld target is queued with the tree mark, no record", async () => {
    ownSession(CTX.sessionId);
    const deps = makeDeps({ isRunnerOwnTurn: vi.fn(() => true) });
    const res = await push(deps, { prompts: ['x'], sessionId: TARGET_UUID });
    expect(res.isError).toBeUndefined();
    expect(deps.recordInterjections).not.toHaveBeenCalled();
    expect(deps.checkPush).not.toHaveBeenCalled();
    expect(deps.pushChain).toHaveBeenCalledWith(
      TARGET_UUID,
      ['x'],
      expect.objectContaining({ runnerTree: TREE_A, interjectionSource: AGENT_SOURCE }),
    );
  });

  it("the run's own turn: another tree's conversation is that tree's interjection (recorded, marked)", async () => {
    ownSession(CTX.sessionId, TREE_A);
    ownSession(TARGET_UUID, TREE_B);
    const deps = makeDeps({ isRunnerOwnTurn: vi.fn(() => true) });
    const res = await push(deps, { prompts: ['x'], sessionId: TARGET_UUID });
    expect(res.isError).toBeUndefined();
    expect(deps.recordInterjections).toHaveBeenCalledWith(TARGET_UUID, ['item-1'], AGENT_SOURCE, { requireConsent: true });
    expect(deps.pushChain).toHaveBeenCalledWith(
      TARGET_UUID,
      ['x'],
      expect.objectContaining({ runnerTree: TREE_A, itemIds: ['item-1'] }),
    );
  });

  it("a turn a person steered into is the person's: a self-push is recorded, not refused, and unmarked", async () => {
    ownSession(CTX.sessionId);
    const deps = makeDeps({ isRunnerOwnTurn: vi.fn(() => false) });
    const res = await push(deps, { prompts: ['x'] });
    expect(res.isError).toBeUndefined();
    expect(deps.recordInterjections).toHaveBeenCalledWith(CTX.sessionId, ['item-1'], AGENT_SOURCE, { requireConsent: true });
    expect(vi.mocked(deps.pushChain).mock.calls[0][2]).not.toHaveProperty('runnerTree');
  });

  it('unheld targets gain no hub call — the push carries its source only (regression 0)', async () => {
    const deps = makeDeps();
    const res = await push(deps, { prompts: ['x'], sessionId: TARGET_UUID });
    expect(res.isError).toBeUndefined();
    expect(deps.checkPush).not.toHaveBeenCalled();
    expect(deps.recordInterjections).not.toHaveBeenCalled();
    expect(deps.isRunnerOwnTurn).not.toHaveBeenCalled();
    const opts = vi.mocked(deps.pushChain).mock.calls[0][2];
    expect(opts).toMatchObject({ interjectionSource: AGENT_SOURCE });
    expect(opts).not.toHaveProperty('itemIds');
    expect(opts).not.toHaveProperty('runnerTree');
  });
});

describe('hammoc_snippet_inject × run-held conversations (shared path)', () => {
  it('records one cause per resolved prompt before queueing them', async () => {
    ownSession(TARGET_UUID);
    const deps = makeDeps({ resolveSnippet: vi.fn(async () => ['p1', 'p2', 'p3']) });
    const res = await captureTools(deps)
      .get(HAMMOC_SNIPPET_INJECT_TOOL)!
      .handler({ name: 'greet', sessionId: TARGET_UUID }, extraFor(CTX));
    expect(res.isError).toBeUndefined();
    expect(deps.recordInterjections).toHaveBeenCalledWith(TARGET_UUID, ['item-1', 'item-2', 'item-3'], AGENT_SOURCE, { requireConsent: true });
    expect(deps.pushChain).toHaveBeenCalledWith(
      TARGET_UUID,
      ['p1', 'p2', 'p3'],
      expect.objectContaining({ itemIds: ['item-1', 'item-2', 'item-3'] }),
    );
  });

  it("the run's own turn cannot inject into its own conversation (one common waypoint)", async () => {
    ownSession(CTX.sessionId);
    const deps = makeDeps({ isRunnerOwnTurn: vi.fn(() => true) });
    const res = await captureTools(deps).get(HAMMOC_SNIPPET_INJECT_TOOL)!.handler({ name: 'greet' }, extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain(OWNER_DISPLAY_NAME);
    expect(deps.pushChain).not.toHaveBeenCalled();
  });
});


// ── Story 60.2 — another project's sessions, and consent before interrupting a run ───────

const OTHER_SESSION = '223e4567-e89b-42d3-a456-426614174001';

describe('Story 60.2 — hammoc_chain_push / hammoc_snippet_inject into another project', () => {
  it('checks existence in the target project and runs the items in its folder', async () => {
    const deps = makeDeps({ isSessionStreamingInProject: vi.fn(() => false) });
    const res = await push(deps, { prompts: ['x'], sessionId: OTHER_SESSION, projectSlug: 'other-proj' });
    expect(res.isError).toBeUndefined();
    expect(deps.isSessionStreamingInProject).toHaveBeenCalledWith(OTHER_SESSION, 'other-proj');
    expect(deps.sessionExists).toHaveBeenCalledWith('/abs/other', OTHER_SESSION);
    expect(vi.mocked(deps.pushChain).mock.calls[0][2]).toMatchObject({ workingDirectory: '/abs/other' });
    expect((res as { structuredContent?: Record<string, unknown> }).structuredContent).toMatchObject({ projectSlug: 'other-proj' });
  });

  it('another project needs sessionId — nothing is pushed into the calling session instead', async () => {
    const deps = makeDeps();
    const res = await push(deps, { prompts: ['x'], projectSlug: 'other-proj' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/sessionId.*required/);
    expect(deps.pushChain).not.toHaveBeenCalled();
  });

  it("the calling project's own slug is the same as omitting it (the current session)", async () => {
    const deps = makeDeps();
    const res = await push(deps, { prompts: ['x'], projectSlug: 'proj' });
    expect(res.isError).toBeUndefined();
    expect(deps.resolveProjectBySlug).not.toHaveBeenCalled();
    expect(deps.pushChain).toHaveBeenCalledWith(CTX.sessionId, ['x'], expect.objectContaining({ workingDirectory: '/abs/proj' }));
  });

  it('an unregistered or misshapen slug is refused before any push', async () => {
    const deps = makeDeps();
    const ghost = await push(deps, { prompts: ['x'], sessionId: OTHER_SESSION, projectSlug: 'ghost' });
    expect(ghost.content[0].text).toMatch(/not registered/);
    const bad = await push(deps, { prompts: ['x'], sessionId: OTHER_SESSION, projectSlug: '../x' });
    expect(bad.content[0].text).toMatch(/not a valid project slug/);
    expect(deps.pushChain).not.toHaveBeenCalled();
  });

  it('an unbound caller can push into a named project (sessionId given)', async () => {
    const deps = makeDeps();
    const res = await captureTools(deps)
      .get(HAMMOC_CHAIN_PUSH_TOOL)!
      .handler({ prompts: ['x'], sessionId: OTHER_SESSION, projectSlug: 'other-proj' }, extraFor({ sessionId: 'sess-unbound' }));
    expect(res.isError).toBeUndefined();
    expect(vi.mocked(deps.pushChain).mock.calls[0][2]).toMatchObject({ workingDirectory: '/abs/other' });
  });

  it('hard constraint 3: same-project and other-project pushes get the same clamp mode and Codex cap', async () => {
    const callerCap = vi.fn(() => ({ approvalPolicy: 'never' as const, sandboxPolicy: 'danger-full-access' as const }));
    for (const permissionMode of [undefined, 'default', 'plan'] as const) {
      const extra = permissionMode ? { permissionMode } : {};
      const same = makeDeps({ getSessionPermissionMode: vi.fn(() => 'acceptEdits' as const), getSessionCodexPolicyCap: callerCap });
      const other = makeDeps({ getSessionPermissionMode: vi.fn(() => 'acceptEdits' as const), getSessionCodexPolicyCap: callerCap });
      await push(same, { prompts: ['x'], sessionId: TARGET_UUID, ...extra });
      await push(other, { prompts: ['x'], sessionId: OTHER_SESSION, projectSlug: 'other-proj', ...extra });
      const a = vi.mocked(same.pushChain).mock.calls[0][2];
      const b = vi.mocked(other.pushChain).mock.calls[0][2];
      expect(b.permissionMode).toBe(a.permissionMode);
      expect(b.codexPolicyCap).toEqual(a.codexPolicyCap);
    }
    // A widening request is refused across projects as well.
    const widen = makeDeps();
    const res = await push(widen, { prompts: ['x'], sessionId: OTHER_SESSION, projectSlug: 'other-proj', permissionMode: 'bypassPermissions' });
    expect(res.content[0].text).toMatch(/escalation blocked/i);
    expect(widen.pushChain).not.toHaveBeenCalled();
  });

  it('snippet_inject resolves in the CALLING project and pushes into the other one', async () => {
    const deps = makeDeps();
    const res = await captureTools(deps)
      .get(HAMMOC_SNIPPET_INJECT_TOOL)!
      .handler({ name: 'greet', sessionId: OTHER_SESSION, projectSlug: 'other-proj' }, extraFor(CTX));
    expect(res.isError).toBeUndefined();
    expect(deps.resolveSnippet).toHaveBeenCalledWith('%greet', '/abs/proj');
    expect(vi.mocked(deps.pushChain).mock.calls[0]).toEqual([
      OTHER_SESSION,
      ['resolved prompt'],
      expect.objectContaining({ workingDirectory: '/abs/other' }),
    ]);
  });
});

describe('Story 60.2 (AC6) — a run with a step in progress in the target needs interruptRun', () => {
  const consent = (running: boolean) =>
    vi.fn(async (_s: string, _ids: readonly string[], _src: unknown, opts?: { requireConsent?: boolean }) =>
      opts?.requireConsent
        ? { ok: false as const, consentRequired: { label: OWNER_DISPLAY_NAME, running } }
        : { ok: true as const },
    );

  it('without it: refused naming the run and the way to retry — nothing pushed', async () => {
    ownSession(TARGET_UUID);
    const deps = makeDeps({ recordInterjections: consent(true) });
    const res = await push(deps, { prompts: ['x'], sessionId: TARGET_UUID });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain(OWNER_DISPLAY_NAME);
    expect(res.content[0].text).toContain('would stop that run');
    expect(res.content[0].text).toContain('interruptRun: true');
    expect(deps.pushChain).not.toHaveBeenCalled();
    expect(deps.withdrawInterjections).not.toHaveBeenCalled();
  });

  it('an already-stopped run: the refusal says the answer would be voided', async () => {
    ownSession(TARGET_UUID);
    const deps = makeDeps({ recordInterjections: consent(false) });
    const res = await push(deps, { prompts: ['x'], sessionId: TARGET_UUID });
    expect(res.content[0].text).toContain('already stopped');
    expect(res.content[0].text).toContain('void');
    expect(deps.pushChain).not.toHaveBeenCalled();
  });

  it('with interruptRun: true it is recorded and queued (the Epic 59 behavior)', async () => {
    ownSession(TARGET_UUID);
    const deps = makeDeps({ recordInterjections: consent(true) });
    const res = await push(deps, { prompts: ['x'], sessionId: TARGET_UUID, interruptRun: true });
    expect(res.isError).toBeUndefined();
    expect(deps.recordInterjections).toHaveBeenCalledWith(TARGET_UUID, ['item-1'], AGENT_SOURCE, { requireConsent: false });
    expect(deps.pushChain).toHaveBeenCalled();
  });

  it('the same rule holds for a self-push, a push into another project, and snippet_inject', async () => {
    ownSession(CTX.sessionId);
    const self = makeDeps({ recordInterjections: consent(true) });
    expect((await push(self, { prompts: ['x'] })).isError).toBe(true);
    expect(self.pushChain).not.toHaveBeenCalled();

    ownSession(OTHER_SESSION, TREE_B);
    const other = makeDeps({ recordInterjections: consent(true) });
    const refused = await push(other, { prompts: ['x'], sessionId: OTHER_SESSION, projectSlug: 'other-proj' });
    expect(refused.isError).toBe(true);
    expect(other.pushChain).not.toHaveBeenCalled();
    const consented = await push(other, { prompts: ['x'], sessionId: OTHER_SESSION, projectSlug: 'other-proj', interruptRun: true });
    expect(consented.isError).toBeUndefined();

    const inject = makeDeps({ recordInterjections: consent(true) });
    const res = await captureTools(inject)
      .get(HAMMOC_SNIPPET_INJECT_TOOL)!
      .handler({ name: 'greet', sessionId: OTHER_SESSION, projectSlug: 'other-proj' }, extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(inject.pushChain).not.toHaveBeenCalled();
  });

  it("RU-15.1 v2 verify5 신규-A: only another project's caller records its project — a same-project one follows the run across a move", async () => {
    // Into another project's run-held conversation: the caller's project rides along (#13).
    ownSession(OTHER_SESSION, TREE_B);
    const cross = makeDeps();
    expect((await push(cross, { prompts: ['x'], sessionId: OTHER_SESSION, projectSlug: 'other-proj', interruptRun: true })).isError).toBeUndefined();
    expect(cross.recordInterjections).toHaveBeenCalledWith(OTHER_SESSION, ['item-1'], CROSS_AGENT_SOURCE, { requireConsent: false });
    expect(vi.mocked(cross.pushChain).mock.calls[0][2]).toMatchObject({ interjectionSource: CROSS_AGENT_SOURCE });
    const inject = makeDeps();
    await captureTools(inject)
      .get(HAMMOC_SNIPPET_INJECT_TOOL)!
      .handler({ name: 'greet', sessionId: OTHER_SESSION, projectSlug: 'other-proj', interruptRun: true }, extraFor(CTX));
    expect(inject.recordInterjections).toHaveBeenCalledWith(OTHER_SESSION, ['item-1'], CROSS_AGENT_SOURCE, { requireConsent: false });

    // The calling project named explicitly is still the same project: no slug is recorded.
    ownSession(TARGET_UUID);
    const same = makeDeps();
    await push(same, { prompts: ['x'], sessionId: TARGET_UUID, projectSlug: 'proj', interruptRun: true });
    const [, , source] = vi.mocked(same.recordInterjections).mock.calls[0];
    expect(source).toEqual(AGENT_SOURCE);
    expect(source).not.toHaveProperty('callerProjectSlug');
    expect(vi.mocked(same.pushChain).mock.calls[0][2].interjectionSource).not.toHaveProperty('callerProjectSlug');
  });

  it('a conversation no run holds ignores interruptRun — no record at all', async () => {
    const deps = makeDeps();
    const res = await push(deps, { prompts: ['x'], sessionId: TARGET_UUID, interruptRun: true });
    expect(res.isError).toBeUndefined();
    expect(deps.recordInterjections).not.toHaveBeenCalled();
  });
});
