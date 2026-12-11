/**
 * Story 40.4 (Task 7): unit coverage for the MCP chain/snippet tools via injected fake deps —
 * every handler judgment (binding guards, blank/oversize prompts, cross-session UUID +
 * existence, escalation clamp, cap mapping, read scope fallback, derived arg schema, inject
 * quoting roundtrip + newline rejection + SnippetError mapping, create name/size/exists
 * guards) is covered with no socket/fs harness. The quoting helper is additionally
 * round-tripped through the REAL resolver parser (not a fake — fidelity is the point).
 * The HTTP/schema roundtrip lives in hammocMcpEndpoint.test.ts.
 */

import { describe, it, expect, vi, afterAll } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { PermissionMode, SnippetReadResponse, SnippetWriteResponse } from '@hammoc/shared';
import {
  registerChainSnippetTools,
  buildSnippetInvocation,
  deriveSnippetArgSchema,
  HAMMOC_CHAIN_PUSH_TOOL,
  HAMMOC_SNIPPET_READ_TOOL,
  HAMMOC_SNIPPET_INJECT_TOOL,
  HAMMOC_SNIPPET_CREATE_TOOL,
  SNIPPET_INJECT_RESOLVES_IN_CALLER,
  type ChainSnippetToolDeps,
} from '../hammocMcpChainSnippetTools.js';
import { expandSnippetBody, parseSnippetRef, resolveSnippet, SnippetError } from '../../utils/snippetResolver.js';
import { CROSS_PROJECT_NOTICE } from '../../utils/mcpToolPolicy.js';

// ── Harness (40.3 queue-tools test pattern) ──────────────────────────────────────────────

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

/** Capture registerTool calls without a live McpServer — handlers invoked directly. */
function captureTools(deps: ChainSnippetToolDeps): Map<string, CapturedTool> {
  const tools = new Map<string, CapturedTool>();
  const fakeServer = {
    registerTool: (name: string, config: CapturedTool['config'], handler: ToolHandler) => {
      tools.set(name, { config, handler });
    },
  } as unknown as McpServer;
  registerChainSnippetTools(fakeServer, deps);
  return tools;
}

/** Build the `extra` a validated request hands the handler (authInfo channel). */
function extraFor(ctx?: { sessionId: string; projectSlug?: string; projectPath?: string }) {
  return { authInfo: { extra: { hammoc: ctx } } };
}

const READ_STUB: SnippetReadResponse = {
  scope: 'user',
  name: 'greet',
  content: 'hello {arg1}',
  mtime: '2026-01-01T00:00:00.000Z',
  size: 12,
  absolutePath: '/home/.hammoc/snippets/greet.md',
};

const WRITE_STUB: SnippetWriteResponse = { success: true, size: 10, mtime: '2026-01-01T00:00:00.000Z' };

/** The calling conversation's Codex policy cap the tool hands to pushed items. */
const CALLER_CAP = { approvalPolicy: 'on-request' as const, sandboxPolicy: 'workspace-write' as const };

/** Story 59.4 (AC7): the source an MCP push from CTX carries. */
// RU-15.1 v2 verify5 신규-A: a same-project caller records no project — it follows the run's
// project across a move (only another project's caller carries its slug, RU-15.1 v2 #13).
const AGENT_SOURCE = { by: 'agent', via: 'queued', callerSessionId: 'sess-1' } as const;

function makeDeps(overrides: Partial<ChainSnippetToolDeps> = {}): ChainSnippetToolDeps {
  return {
    pushChain: vi.fn(() => ({ ok: true as const, chainLength: 1 })),
    isSessionStreamingInProject: vi.fn(() => false),
    sessionExists: vi.fn(async () => false),
    getSessionPermissionMode: vi.fn((): PermissionMode | undefined => 'default'),
    getSessionCodexPolicyCap: vi.fn(() => CALLER_CAP),
    resolveSnippet: vi.fn(async () => ['resolved prompt']),
    expandSnippetBody: vi.fn(async (_name: string, content: string) => content),
    readSnippet: vi.fn(async () => READ_STUB),
    createSnippet: vi.fn(async () => WRITE_STUB),
    checkPush: vi.fn(() => ({ ok: true as const, chainLength: 0 })),
    newItemId: vi.fn(() => 'item-x'),
    recordInterjections: vi.fn(async () => ({ ok: true as const })),
    withdrawInterjections: vi.fn(),
    isRunnerOwnTurn: vi.fn(() => false),
    resolveProjectBySlug: vi.fn(async (slug: string) =>
      slug === 'other-proj' ? ({ projectSlug: 'other-proj', originalPath: '/abs/other' } as never) : null,
    ),
    ...overrides,
  };
}

/** An Error carrying a HARNESS_* code the way snippetService throws them. */
function harnessErr(code: string, message = code): Error {
  const e = new Error(message) as Error & { code: string };
  e.code = code;
  return e;
}

const CTX = { sessionId: 'sess-1', projectSlug: 'proj', projectPath: '/abs/proj' };
const TARGET_UUID = '123e4567-e89b-42d3-a456-426614174000';

// ── Registration surface ─────────────────────────────────────────────────────────────────

describe('registerChainSnippetTools registration surface', () => {
  it('registers the four tools with the expected annotations and schema keys', () => {
    const tools = captureTools(makeDeps());
    expect([...tools.keys()].sort()).toEqual(
      [HAMMOC_CHAIN_PUSH_TOOL, HAMMOC_SNIPPET_CREATE_TOOL, HAMMOC_SNIPPET_INJECT_TOOL, HAMMOC_SNIPPET_READ_TOOL].sort(),
    );
    expect(tools.get(HAMMOC_SNIPPET_READ_TOOL)!.config.annotations).toMatchObject({ readOnlyHint: true });
    expect(tools.get(HAMMOC_CHAIN_PUSH_TOOL)!.config.annotations).toMatchObject({ openWorldHint: false });
    expect(Object.keys(tools.get(HAMMOC_CHAIN_PUSH_TOOL)!.config.inputSchema!).sort()).toEqual(
      ['interruptRun', 'permissionMode', 'projectSlug', 'prompts', 'sessionId'],
    );
    expect(Object.keys(tools.get(HAMMOC_SNIPPET_READ_TOOL)!.config.inputSchema!).sort()).toEqual(['name', 'projectSlug', 'scope']);
    expect(Object.keys(tools.get(HAMMOC_SNIPPET_INJECT_TOOL)!.config.inputSchema!).sort()).toEqual(
      ['args', 'context', 'interruptRun', 'name', 'permissionMode', 'projectSlug', 'sessionId'],
    );
    expect(Object.keys(tools.get(HAMMOC_SNIPPET_CREATE_TOOL)!.config.inputSchema!).sort()).toEqual(
      ['content', 'name', 'projectSlug', 'scope'],
    );
  });

  it('excludes bundled from the create scope enum at the schema level (AC5 double guard)', () => {
    const tools = captureTools(makeDeps());
    const scopeSchema = tools.get(HAMMOC_SNIPPET_CREATE_TOOL)!.config.inputSchema!.scope as {
      unwrap(): { options: string[] };
    };
    expect(scopeSchema.unwrap().options).toEqual(['project', 'user']);
  });
});

// ── hammoc_chain_push ────────────────────────────────────────────────────────────────────

describe('hammoc_chain_push', () => {
  it('errors clearly when the session is not bound to a project (no push)', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_CHAIN_PUSH_TOOL)!.handler({ prompts: ['x'] }, extraFor({ sessionId: 's' }));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not bound to a Hammoc project/i);
    expect(deps.pushChain).not.toHaveBeenCalled();
  });

  it('rejects a blank prompt with its index, before any push', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_CHAIN_PUSH_TOOL)!.handler({ prompts: ['ok', '   '] }, extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/index 1/);
    expect(deps.pushChain).not.toHaveBeenCalled();
  });

  it('self-push: pushes to the calling session with the inherited (concrete) mode', async () => {
    const deps = makeDeps({
      pushChain: vi.fn(() => ({ ok: true as const, chainLength: 5 })),
      getSessionPermissionMode: vi.fn((): PermissionMode => 'acceptEdits'),
    });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_CHAIN_PUSH_TOOL)!.handler({ prompts: ['a', 'b'] }, extraFor(CTX));
    expect(res.isError).toBeUndefined();
    expect(deps.pushChain).toHaveBeenCalledWith('sess-1', ['a', 'b'], {
      workingDirectory: '/abs/proj',
      permissionMode: 'acceptEdits', // inherit resolves to the live session mode — always concrete
      codexPolicyCap: CALLER_CAP, // a Codex target runs no wider than the calling conversation
      interjectionSource: AGENT_SOURCE, // Story 59.4 (AC7): every MCP item carries its source
    });
    expect(res.structuredContent).toEqual({ message: expect.any(String),
      pushed: true,
      itemCount: 2,
      chainLength: 5,
      targetSessionId: 'sess-1',
      projectSlug: 'proj',
    });
    // Self-push never consults the existence checks (no cross-session).
    expect(deps.isSessionStreamingInProject).not.toHaveBeenCalled();
    expect(deps.sessionExists).not.toHaveBeenCalled();
  });

  // docs/code-review/RU-01.2.1.verify43.v2.md 신규-A (#53): a push into a chain a failure stopped
  // is queued, but "runs immediately / after the current turn" would be false — it waits for a person.
  it('a push into a stopped chain says the items wait for a person, not that they run next', async () => {
    const deps = makeDeps({ pushChain: vi.fn(() => ({ ok: true as const, chainLength: 3, halted: true as const })) });
    const res = await captureTools(deps).get(HAMMOC_CHAIN_PUSH_TOOL)!.handler({ prompts: ['a'] }, extraFor(CTX));
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toMatch(/STOPPED/);
    expect(res.content[0].text).not.toMatch(/immediately if the target session is idle/);
    expect(res.structuredContent).toMatchObject({ pushed: true, halted: true });
  });

  it('allows narrowing the mode (bypass session + default request)', async () => {
    const deps = makeDeps({ getSessionPermissionMode: vi.fn((): PermissionMode => 'bypassPermissions') });
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_CHAIN_PUSH_TOOL)!
      .handler({ prompts: ['x'], permissionMode: 'default' }, extraFor(CTX));
    expect(res.isError).toBeUndefined();
    expect(deps.pushChain).toHaveBeenCalledWith('sess-1', ['x'], {
      workingDirectory: '/abs/proj',
      permissionMode: 'default',
      // the requested narrower mode narrows the Codex cap too (Ask → untrusted × read-only)
      codexPolicyCap: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' },
      interjectionSource: AGENT_SOURCE,
    });
  });

  it('rejects escalation (Ask session + bypassPermissions request), no push', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_CHAIN_PUSH_TOOL)!
      .handler({ prompts: ['x'], permissionMode: 'bypassPermissions' }, extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/escalation blocked/i);
    expect(deps.pushChain).not.toHaveBeenCalled();
  });

  // Story 64.1 (epic decision 12): an unknown caller permission is refused — it used to fall
  // to Ask and run a Bypass conversation's push asking.
  it('refuses, pushing nothing, when the calling session permission is unknown', async () => {
    const deps = makeDeps({ getSessionPermissionMode: vi.fn(() => undefined) });
    const tools = captureTools(deps);
    for (const args of [{ prompts: ['x'], permissionMode: 'acceptEdits' as const }, { prompts: ['x'] }]) {
      const res = await tools.get(HAMMOC_CHAIN_PUSH_TOOL)!.handler(args, extraFor(CTX));
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain('no turn in progress');
      expect(res.content[0].text).not.toMatch(/read-only/);
    }
    expect(deps.pushChain).not.toHaveBeenCalled();
  });

  it('a resident engine at Bypass (the caller reading) pushes at Bypass', async () => {
    const deps = makeDeps({ getSessionPermissionMode: vi.fn(() => 'bypassPermissions' as const) });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_CHAIN_PUSH_TOOL)!.handler({ prompts: ['x'] }, extraFor(CTX));
    expect(res.isError).toBeUndefined();
    expect(deps.pushChain).toHaveBeenCalledWith('sess-1', ['x'], expect.objectContaining({ permissionMode: 'bypassPermissions' }));
  });

  it('cross-session: rejects a non-UUID target before any existence check', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_CHAIN_PUSH_TOOL)!
      .handler({ prompts: ['x'], sessionId: 'not-a-uuid' }, extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not a valid session id/i);
    expect(deps.isSessionStreamingInProject).not.toHaveBeenCalled();
    expect(deps.sessionExists).not.toHaveBeenCalled();
    expect(deps.pushChain).not.toHaveBeenCalled();
  });

  it('cross-session: a currently-streaming target counts as existing (index lag covered)', async () => {
    const deps = makeDeps({ isSessionStreamingInProject: vi.fn(() => true) });
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_CHAIN_PUSH_TOOL)!
      .handler({ prompts: ['x'], sessionId: TARGET_UUID }, extraFor(CTX));
    expect(res.isError).toBeUndefined();
    expect(deps.sessionExists).not.toHaveBeenCalled(); // short-circuited by the live axis
    // RU-05 #1: the live axis is judged WITH the caller's project — a
    // stream running in another project must not satisfy "same project only".
    expect(deps.isSessionStreamingInProject).toHaveBeenCalledWith(TARGET_UUID, 'proj');
    expect(deps.pushChain).toHaveBeenCalledWith(TARGET_UUID, ['x'], expect.anything());
    expect((res.structuredContent as { targetSessionId: string }).targetSessionId).toBe(TARGET_UUID);
  });

  it('RU-05 #1: 타 프로젝트에서만 스트리밍 중인 대상은 거부된다 (프로젝트 한정 판정)', async () => {
    // The project-scoped judge returns false for a stream of ANOTHER project;
    // the index leg also misses it → the push is refused, never planted with
    // the caller's cwd on a foreign session.
    const deps = makeDeps({
      isSessionStreamingInProject: vi.fn(() => false),
      sessionExists: vi.fn(async () => false),
    });
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_CHAIN_PUSH_TOOL)!
      .handler({ prompts: ['x'], sessionId: TARGET_UUID }, extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not found in this project/);
    expect(deps.pushChain).not.toHaveBeenCalled();
  });

  it('cross-session: an idle indexed target is found via sessionExists(projectPath, id)', async () => {
    const deps = makeDeps({ sessionExists: vi.fn(async () => true) });
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_CHAIN_PUSH_TOOL)!
      .handler({ prompts: ['x'], sessionId: TARGET_UUID }, extraFor(CTX));
    expect(res.isError).toBeUndefined();
    expect(deps.sessionExists).toHaveBeenCalledWith('/abs/proj', TARGET_UUID);
    expect(deps.pushChain).toHaveBeenCalledWith(TARGET_UUID, ['x'], expect.anything());
  });

  it('cross-session: an unknown target fails loud ("not found in this project"), no push', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_CHAIN_PUSH_TOOL)!
      .handler({ prompts: ['x'], sessionId: TARGET_UUID }, extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not found in this project/i);
    expect(deps.pushChain).not.toHaveBeenCalled();
  });

  it('maps the cap result to capExceededError("chain") naming the LIVE (preference) cap', async () => {
    const deps = makeDeps({
      pushChain: vi.fn(() => ({ ok: false as const, kind: 'cap' as const, currentCount: 9, cap: 10 })),
    });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_CHAIN_PUSH_TOOL)!.handler({ prompts: ['a', 'b'] }, extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/10-item limit/);
    expect(res.content[0].text).toMatch(/9 item\(s\) already queued, requested 2 more/);
    expect(res.content[0].text).toMatch(/existing Hammoc limit/);
  });

  it('maps content-too-long to an index-specific error', async () => {
    const deps = makeDeps({
      pushChain: vi.fn(() => ({ ok: false as const, kind: 'content-too-long' as const, index: 1 })),
    });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_CHAIN_PUSH_TOOL)!.handler({ prompts: ['a', 'b'] }, extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/index 1/);
    expect(res.content[0].text).toMatch(/100KB/);
  });

  it('SR-B v2 #2: a target project in a relocation window is refused as such — nothing queued', async () => {
    // The push used to succeed ("Pushed") and the item then failed at the drain after retries.
    const deps = makeDeps({
      pushChain: vi.fn(() => ({ ok: false as const, kind: 'relocating' as const })),
    });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_CHAIN_PUSH_TOOL)!.handler({ prompts: ['a'] }, extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/being relocated/);
    expect(res.content[0].text).toMatch(/nothing was queued/);
  });
});

// ── hammoc_snippet_read ──────────────────────────────────────────────────────────────────

describe('hammoc_snippet_read', () => {
  it('explicit scope: reads exactly that scope and returns content + derived argSchema', async () => {
    const deps = makeDeps({
      readSnippet: vi.fn(async () => ({
        ...READ_STUB,
        content: 'Do {arg1} and {arg3}\n---\nThen {context}\n---\n\n',
      })),
    });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SNIPPET_READ_TOOL)!.handler({ name: 'greet', scope: 'user' }, extraFor(CTX));
    expect(res.isError).toBeUndefined();
    expect(deps.readSnippet).toHaveBeenCalledTimes(1);
    expect(deps.readSnippet).toHaveBeenCalledWith({ scope: 'user', projectSlug: 'proj', name: 'greet' });
    expect(res.structuredContent).toMatchObject({
      scope: 'user',
      name: 'greet',
      content: expect.stringContaining('Do {arg1}'),
      // {arg3} max index → 3; {context} present; trailing empty segment filtered → 2 prompts
      argSchema: { argCount: 3, expectsContext: true, promptCount: 2 },
    });
  });

  // RU-15.1 v2 #3: the read hands out the generation hammoc_snippet_update / _delete check against.
  it('RU-15.1 v2 #3 returns the mtime and content version to pass as expectedMtime / expectedVersion', async () => {
    const deps = makeDeps({ readSnippet: vi.fn(async () => ({ ...READ_STUB, mtime: 'm1', version: '5:abc' })) });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SNIPPET_READ_TOOL)!.handler({ name: 'greet', scope: 'user' }, extraFor(CTX));
    expect(res.structuredContent).toMatchObject({ mtime: 'm1', version: '5:abc' });
  });

  it("explicit scope 'project' without a bound project errors clearly", async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_SNIPPET_READ_TOOL)!
      .handler({ name: 'greet', scope: 'project' }, extraFor({ sessionId: 's' }));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/scope 'project' requires/i);
    expect(deps.readSnippet).not.toHaveBeenCalled();
  });

  it('explicit scope miss is scope-specific, not a fallback', async () => {
    const deps = makeDeps({
      readSnippet: vi.fn(async () => {
        throw harnessErr('HARNESS_FILE_NOT_FOUND');
      }),
    });
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_SNIPPET_READ_TOOL)!
      .handler({ name: 'greet', scope: 'bundled' }, extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not found in scope 'bundled'/);
    expect(deps.readSnippet).toHaveBeenCalledTimes(1);
  });

  it('omitted scope: falls project → user → bundled and stops at the first hit (runtime mirror)', async () => {
    const calls: string[] = [];
    const deps = makeDeps({
      readSnippet: vi.fn(async (ref: { scope: string }) => {
        calls.push(ref.scope);
        if (ref.scope === 'project') throw harnessErr('HARNESS_FILE_NOT_FOUND');
        return READ_STUB;
      }),
    });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SNIPPET_READ_TOOL)!.handler({ name: 'greet' }, extraFor(CTX));
    expect(res.isError).toBeUndefined();
    expect(calls).toEqual(['project', 'user']); // bundled never consulted after the user hit
    expect((res.structuredContent as { scope: string }).scope).toBe('user');
  });

  it('omitted scope on an unbound session skips the project scope entirely', async () => {
    const calls: string[] = [];
    const deps = makeDeps({
      readSnippet: vi.fn(async (ref: { scope: string }) => {
        calls.push(ref.scope);
        throw harnessErr('HARNESS_FILE_NOT_FOUND');
      }),
    });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SNIPPET_READ_TOOL)!.handler({ name: 'greet' }, extraFor({ sessionId: 's' }));
    expect(res.isError).toBe(true);
    expect(calls).toEqual(['user', 'bundled']);
    expect(res.content[0].text).toMatch(/not found in any scope/i);
  });

  it('a non-NOT_FOUND error stops the fallback loudly (size limit)', async () => {
    const deps = makeDeps({
      readSnippet: vi.fn(async () => {
        throw harnessErr('HARNESS_FILE_TOO_LARGE');
      }),
    });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SNIPPET_READ_TOOL)!.handler({ name: 'greet' }, extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/100KB/);
    expect(deps.readSnippet).toHaveBeenCalledTimes(1); // no silent continuation
  });

  it('rejects an invalid (traversal) name before touching the service', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SNIPPET_READ_TOOL)!.handler({ name: '..' }, extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/invalid snippet name/i);
    expect(deps.readSnippet).not.toHaveBeenCalled();
  });

  // RU-11.2 v2 verify4 new-1: inject sends the body with nested %name% expanded, so the
  // schema an agent reads must count the expanded body (REAL resolver expansion).
  it('RU-11.2 v2 verify4 new-1 counts the args and prompts a nested %name% reference adds', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'hammoc-read-nested-'));
    const projectDir = path.join(tmp, 'proj');
    const bundledDir = path.join(tmp, 'bundled');
    mkdirSync(path.join(projectDir, '.hammoc', 'snippets'), { recursive: true });
    mkdirSync(bundledDir);
    writeFileSync(path.join(projectDir, '.hammoc', 'snippets', 'zzinner.md'), 'do {arg1}\n---\nthen {context}', 'utf-8');
    try {
      const deps = makeDeps({
        readSnippet: vi.fn(async () => ({ ...READ_STUB, scope: 'project' as const, name: 'outer', content: 'start %zzinner%' })),
        expandSnippetBody: vi.fn((name: string, content: string, projectPath: string | undefined) =>
          expandSnippetBody(name, content, projectPath, bundledDir),
        ),
      });
      const tools = captureTools(deps);
      const res = await tools
        .get(HAMMOC_SNIPPET_READ_TOOL)!
        .handler({ name: 'outer' }, extraFor({ ...CTX, projectPath: projectDir }));
      expect(res.isError).toBeUndefined();
      expect(res.structuredContent).toMatchObject({
        content: 'start %zzinner%', // stored body, as hammoc_snippet_update replaces it
        argSchema: { argCount: 1, expectsContext: true, promptCount: 2 },
      });
      expect(res.content[0].text).toMatch(/takes 1 positional arg\(s\) \+ a context block, splits into 2 prompt\(s\)/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('RU-11.2 v2 verify4 new-1 still reads a body whose nested references fail, naming the refusal', async () => {
    const deps = makeDeps({
      readSnippet: vi.fn(async () => ({ ...READ_STUB, content: 'again %greet% {arg1}' })),
      expandSnippetBody: vi.fn(async () => {
        throw new SnippetError('PARSE_ERROR', 'Snippet reference cycle: %greet% → %greet%', 'greet');
      }),
    });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SNIPPET_READ_TOOL)!.handler({ name: 'greet', scope: 'user' }, extraFor(CTX));
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toMatchObject({
      content: 'again %greet% {arg1}',
      argSchema: { argCount: 1, expectsContext: false, promptCount: 1 },
    });
    expect(res.content[0].text).toMatch(/cannot be expanded \(Snippet reference cycle: %greet% → %greet%\)/);
    expect(res.content[0].text).toMatch(new RegExp(`${HAMMOC_SNIPPET_INJECT_TOOL} and chat %name refuse it`));
  });

  it('RU-11.2 v2 verify4 new-1 expands against the calling project, or none when unbound', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    await tools.get(HAMMOC_SNIPPET_READ_TOOL)!.handler({ name: 'greet' }, extraFor(CTX));
    await tools.get(HAMMOC_SNIPPET_READ_TOOL)!.handler({ name: 'greet' }, extraFor({ sessionId: 's' }));
    expect(deps.expandSnippetBody).toHaveBeenNthCalledWith(1, 'greet', READ_STUB.content, '/abs/proj');
    expect(deps.expandSnippetBody).toHaveBeenNthCalledWith(2, 'greet', READ_STUB.content, undefined);
  });
});

// ── deriveSnippetArgSchema ───────────────────────────────────────────────────────────────

describe('deriveSnippetArgSchema', () => {
  it('argCount is the highest {argN} index, not the placeholder count', () => {
    expect(deriveSnippetArgSchema('{arg1} then {arg3}').argCount).toBe(3);
    expect(deriveSnippetArgSchema('no placeholders').argCount).toBe(0);
  });

  it('only counts unpadded 1-based indices (what the resolver actually substitutes)', () => {
    expect(deriveSnippetArgSchema('{arg0} {arg01}').argCount).toBe(0);
    expect(deriveSnippetArgSchema('{arg10}').argCount).toBe(10);
  });

  it('detects a literal {context} placeholder', () => {
    expect(deriveSnippetArgSchema('use {context} here').expectsContext).toBe(true);
    expect(deriveSnippetArgSchema('no context').expectsContext).toBe(false);
  });

  it('promptCount mirrors the resolver split (--- on its own line, empties filtered)', () => {
    expect(deriveSnippetArgSchema('one').promptCount).toBe(1);
    expect(deriveSnippetArgSchema('one\n---\ntwo\n---\nthree').promptCount).toBe(3);
    expect(deriveSnippetArgSchema('one\n---\n   \n---\ntwo').promptCount).toBe(2);
    expect(deriveSnippetArgSchema('inline --- does not split').promptCount).toBe(1);
  });
});

// ── buildSnippetInvocation (REAL parser roundtrip) ───────────────────────────────────────

describe('buildSnippetInvocation ↔ parseSnippetRef roundtrip (real parser)', () => {
  const roundtrip = (args: string[]) => {
    const parsed = parseSnippetRef(buildSnippetInvocation('fix', args));
    expect(parsed).not.toBeNull();
    expect(parsed!.name).toBe('fix');
    return parsed!.args;
  };

  it('round-trips plain, multi-word, and empty-string args exactly', () => {
    expect(roundtrip(['story-3', 'PASSED'])).toEqual(['story-3', 'PASSED']);
    expect(roundtrip(['multi word arg', 'x'])).toEqual(['multi word arg', 'x']);
    expect(roundtrip([''])).toEqual(['']); // quoted empty token is preserved
    expect(roundtrip([])).toEqual([]);
  });

  it('round-trips quotes and backslashes through the escape rules', () => {
    expect(roundtrip(['say "hi"', 'back\\slash', 'mix\\"end'])).toEqual(['say "hi"', 'back\\slash', 'mix\\"end']);
  });

  it('attaches the context block with the resolver marker', () => {
    expect(buildSnippetInvocation('fix', ['a'], 'CTX\nline2')).toBe('%fix "a"\n---context\nCTX\nline2');
    expect(buildSnippetInvocation('fix', [])).toBe('%fix');
  });

  it('full REAL resolver roundtrip: args + context + separators substitute exactly', async () => {
    // Bundled-dir override via the resolver's own parameter: project/global scopes miss
    // (nonexistent project path + a collision-proof name), bundled hits our fixture.
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'hammoc-404-snip-'));
    const name = 'hammoc-40-4-roundtrip-fixture';
    writeFileSync(path.join(tmp, `${name}.md`), 'Do {arg1} with {arg2}\n---\nThen {context}', 'utf-8');
    try {
      const text = buildSnippetInvocation(name, ['multi word', 'x"y\\z'], 'CTX BLOCK');
      const prompts = await resolveSnippet(text, path.join(tmp, 'no-such-project'), tmp);
      expect(prompts).toEqual(['Do multi word with x"y\\z', 'Then CTX BLOCK']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ── hammoc_snippet_inject ────────────────────────────────────────────────────────────────

describe('hammoc_snippet_inject', () => {
  it('errors clearly when the session is not bound to a project', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SNIPPET_INJECT_TOOL)!.handler({ name: 'greet' }, extraFor({ sessionId: 's' }));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not bound to a Hammoc project/i);
    expect(deps.resolveSnippet).not.toHaveBeenCalled();
  });

  it('rejects a newline-containing arg (index-specific) before reconstruction', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_SNIPPET_INJECT_TOOL)!
      .handler({ name: 'greet', args: ['line1\nline2'] }, extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/index 0/);
    expect(res.content[0].text).toMatch(/context/);
    expect(deps.resolveSnippet).not.toHaveBeenCalled();
  });

  it('reconstructs the exact invocation text (quoted args + context marker) for the resolver', async () => {
    const deps = makeDeps({ resolveSnippet: vi.fn(async () => ['p1']) });
    const tools = captureTools(deps);
    await tools
      .get(HAMMOC_SNIPPET_INJECT_TOOL)!
      .handler({ name: 'greet', args: ['a b'], context: 'CTX' }, extraFor(CTX));
    expect(deps.resolveSnippet).toHaveBeenCalledWith('%greet "a b"\n---context\nCTX', '/abs/proj');
  });

  it('pushes the resolved prompts through the SAME path and reports resolvedPromptCount', async () => {
    const deps = makeDeps({
      resolveSnippet: vi.fn(async () => ['p1', 'p2', 'p3']),
      pushChain: vi.fn(() => ({ ok: true as const, chainLength: 4 })),
    });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SNIPPET_INJECT_TOOL)!.handler({ name: 'greet' }, extraFor(CTX));
    expect(res.isError).toBeUndefined();
    expect(deps.pushChain).toHaveBeenCalledWith('sess-1', ['p1', 'p2', 'p3'], {
      workingDirectory: '/abs/proj',
      permissionMode: 'default',
      codexPolicyCap: CALLER_CAP,
      interjectionSource: AGENT_SOURCE,
    });
    expect(res.structuredContent).toEqual({ message: expect.any(String),
      pushed: true,
      resolvedPromptCount: 3,
      chainLength: 4,
      targetSessionId: 'sess-1',
      projectSlug: 'proj',
    });
  });

  it('maps the three SnippetError codes to distinct clear errors', async () => {
    const codes: Array<['NOT_FOUND' | 'SIZE_EXCEEDED' | 'PARSE_ERROR', RegExp]> = [
      ['NOT_FOUND', /not found in any scope/i],
      ['SIZE_EXCEEDED', /100KB/],
      ['PARSE_ERROR', /failed to resolve/i],
    ];
    for (const [code, re] of codes) {
      const deps = makeDeps({
        resolveSnippet: vi.fn(async () => {
          throw new SnippetError(code, `boom ${code}`, 'greet');
        }),
      });
      const tools = captureTools(deps);
      const res = await tools.get(HAMMOC_SNIPPET_INJECT_TOOL)!.handler({ name: 'greet' }, extraFor(CTX));
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(re);
      expect(deps.pushChain).not.toHaveBeenCalled();
    }
  });

  it('a resolved N-prompt overflow hits the same chain cap contract', async () => {
    const deps = makeDeps({
      resolveSnippet: vi.fn(async () => ['p1', 'p2']),
      pushChain: vi.fn(() => ({ ok: false as const, kind: 'cap' as const, currentCount: 9, cap: 10 })),
    });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SNIPPET_INJECT_TOOL)!.handler({ name: 'greet' }, extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/10-item limit/);
    expect(res.content[0].text).toMatch(/requested 2 more/);
  });

  it('applies the escalation clamp after resolution (no push on rejection)', async () => {
    const deps = makeDeps({ resolveSnippet: vi.fn(async () => ['p1']) });
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_SNIPPET_INJECT_TOOL)!
      .handler({ name: 'greet', permissionMode: 'bypassPermissions' }, extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/escalation blocked/i);
    expect(deps.pushChain).not.toHaveBeenCalled();
  });

  it('rejects an invalid snippet name before resolution', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SNIPPET_INJECT_TOOL)!.handler({ name: 'a/b' }, extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/invalid snippet name/i);
    expect(deps.resolveSnippet).not.toHaveBeenCalled();
  });

  // RU-11.2 v2 verify4 new-2: a referenced snippet over 100KB is the one to shorten, not
  // the small one invoked (REAL resolver).
  it('RU-11.2 v2 verify4 new-2 names the oversized referenced snippet, not the invoked one', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'hammoc-inject-nested-size-'));
    const projectDir = path.join(tmp, 'proj');
    const snippetsDir = path.join(projectDir, '.hammoc', 'snippets');
    const bundledDir = path.join(tmp, 'bundled');
    mkdirSync(snippetsDir, { recursive: true });
    mkdirSync(bundledDir);
    writeFileSync(path.join(snippetsDir, 'zzsmall.md'), 'hi %zzbig%', 'utf-8');
    writeFileSync(path.join(snippetsDir, 'zzbig.md'), 'x'.repeat(102_401), 'utf-8');
    try {
      const deps = makeDeps({
        resolveSnippet: vi.fn((text: string, projectPath: string) => resolveSnippet(text, projectPath, bundledDir)),
      });
      const tools = captureTools(deps);
      const res = await tools
        .get(HAMMOC_SNIPPET_INJECT_TOOL)!
        .handler({ name: 'zzsmall' }, extraFor({ ...CTX, projectPath: projectDir }));
      expect(res.isError).toBe(true);
      const text = res.content[0].text;
      expect(text).toMatch(/Snippet "zzbig" \(referenced as %zzbig% from "zzsmall"\) exceeds the 100KB limit/);
      expect(text).toMatch(/Replace the body of "zzbig"/);
      expect(text).not.toMatch(/Snippet "zzsmall" exceeds/);
      expect(deps.pushChain).not.toHaveBeenCalled();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ── hammoc_snippet_create ────────────────────────────────────────────────────────────────

describe('hammoc_snippet_create', () => {
  it('rejects an invalid name before touching the service', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_SNIPPET_CREATE_TOOL)!
      .handler({ name: '../evil', content: 'x' }, extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/invalid snippet name/i);
    expect(deps.createSnippet).not.toHaveBeenCalled();
  });

  it('rejects content over 100KB (existing file-limit mirror, byte-accurate)', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_SNIPPET_CREATE_TOOL)!
      .handler({ name: 'big', content: 'x'.repeat(102_401) }, extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/100KB/);
    expect(deps.createSnippet).not.toHaveBeenCalled();
  });

  it("guides an unbound session toward scope:'user' for project-scope creates", async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_SNIPPET_CREATE_TOOL)!
      .handler({ name: 'n', content: 'c' }, extraFor({ sessionId: 's' }));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/scope:'user'/);
    expect(deps.createSnippet).not.toHaveBeenCalled();
  });

  it('defaults to project scope on a bound session', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SNIPPET_CREATE_TOOL)!.handler({ name: 'n', content: 'c' }, extraFor(CTX));
    expect(res.isError).toBeUndefined();
    expect(deps.createSnippet).toHaveBeenCalledWith(
      { scope: 'project', projectSlug: 'proj', name: 'n' },
      { content: 'c' },
    );
    expect(res.structuredContent).toEqual({ message: expect.any(String), created: true, scope: 'project', name: 'n', size: 10, projectSlug: 'proj' });
  });

  it("creates in the user scope on request, even when the session is unbound", async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools
      .get(HAMMOC_SNIPPET_CREATE_TOOL)!
      .handler({ name: 'n', content: 'c', scope: 'user' }, extraFor({ sessionId: 's' }));
    expect(res.isError).toBeUndefined();
    expect(deps.createSnippet).toHaveBeenCalledWith(
      { scope: 'user', projectSlug: undefined, name: 'n' },
      { content: 'c' },
    );
  });

  it('maps HARNESS_FILE_EXISTS to a no-overwrite guidance error', async () => {
    const deps = makeDeps({
      createSnippet: vi.fn(async () => {
        throw harnessErr('HARNESS_FILE_EXISTS');
      }),
    });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SNIPPET_CREATE_TOOL)!.handler({ name: 'n', content: 'c' }, extraFor(CTX));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/already exists/i);
    expect(res.content[0].text).toMatch(/read it first/i);
  });
});

// Windows CI hygiene: nothing else to clean — the resolver roundtrip test removes its own tmp dir.
afterAll(() => {
  vi.restoreAllMocks();
});

// RU-05.1 v2 #12: read / create took no project argument, so a `projectSlug` was dropped by the
// schema and the call read (or wrote) the CALLING project's snippet of that name.
describe('RU-05.1 v2 #12 — snippet_read / snippet_create take `projectSlug`', () => {
  it("read resolves in the named project (path too, for nested references) and marks it reference material", async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SNIPPET_READ_TOOL)!.handler({ name: 'greet', projectSlug: 'other-proj' }, extraFor(CTX));
    expect(res.isError).toBeUndefined();
    expect(deps.readSnippet).toHaveBeenCalledWith({ scope: 'project', projectSlug: 'other-proj', name: 'greet' });
    expect(deps.expandSnippetBody).toHaveBeenCalledWith(expect.any(String), expect.any(String), '/abs/other');
    expect(res.structuredContent).toMatchObject({ projectSlug: 'other-proj', notice: CROSS_PROJECT_NOTICE });
    expect(tools.get(HAMMOC_SNIPPET_READ_TOOL)!.config.inputSchema).toHaveProperty('projectSlug');
  });

  it('read of the own project carries no notice; an unregistered slug is refused before the service', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const own = await tools.get(HAMMOC_SNIPPET_READ_TOOL)!.handler({ name: 'greet' }, extraFor(CTX));
    expect(own.structuredContent).toMatchObject({ projectSlug: 'proj' });
    expect((own.structuredContent as { notice?: string }).notice).toBeUndefined();
    const bad = await tools.get(HAMMOC_SNIPPET_READ_TOOL)!.handler({ name: 'greet', projectSlug: 'nope' }, extraFor(CTX));
    expect(bad.isError).toBe(true);
    expect(deps.readSnippet).toHaveBeenCalledTimes(1);
  });

  it('create lands in the named project; beside scope user the slug is refused, not dropped', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_SNIPPET_CREATE_TOOL)!.handler({ name: 'n', content: 'c', projectSlug: 'other-proj' }, extraFor(CTX));
    expect(res.isError).toBeUndefined();
    expect(deps.createSnippet).toHaveBeenCalledWith({ scope: 'project', projectSlug: 'other-proj', name: 'n' }, { content: 'c' });
    expect(res.structuredContent).toMatchObject({ projectSlug: 'other-proj' });
    const user = await tools.get(HAMMOC_SNIPPET_CREATE_TOOL)!.handler({ name: 'u', content: 'c', scope: 'user', projectSlug: 'other-proj' }, extraFor(CTX));
    expect(user.isError).toBe(true);
    expect(deps.createSnippet).toHaveBeenCalledTimes(1);
  });
});

// RU-05.1 v2 verify14 new-A: read promised "what this shows is what inject will use", but inject
// always resolves in the CALLING project — so another project's read showed a body inject would
// not send (it sent the caller's same-named snippet, or found none).
describe('RU-05.1 v2 verify14 new-A — read / create of another project do not promise what inject sends', () => {
  it("read's description limits the inject promise to an omitted projectSlug and names the expand + push way", () => {
    const desc = captureTools(makeDeps()).get(HAMMOC_SNIPPET_READ_TOOL)!.config.description as string;
    expect(desc).toMatch(/With `projectSlug` omitted, what this shows is what hammoc_snippet_inject will use; with another project's `projectSlug` it is not/);
    expect(desc).toMatch(/hammoc_snippet_expand \+ hammoc_chain_push/);
  });

  // RU-05.1 v2 verify15 new-B: expand returns a copy bounded per prompt, so "expand + push" sends
  // another project's snippet intact only when the expansion is not truncated.
  it("read's description and another project's read limit expand + push to an untruncated expansion", async () => {
    const desc = captureTools(makeDeps()).get(HAMMOC_SNIPPET_READ_TOOL)!.config.description as string;
    expect(desc).toMatch(/hammoc_snippet_expand \+ hammoc_chain_push when that expansion is not `truncated` \(a truncated one would be sent cut short — then only hammoc_snippet_inject called from a conversation of that project sends it whole\)/);
    const other = await captureTools(makeDeps()).get(HAMMOC_SNIPPET_READ_TOOL)!.handler({ name: 'greet', projectSlug: 'other-proj' }, extraFor(CTX));
    expect(other.content[0].text).toMatch(/if that expansion is not `truncated`, push the prompts it returns with hammoc_chain_push; a truncated expansion would be sent cut short/);
  });

  it("another project's read says where inject resolves; the own project's read does not", async () => {
    const tools = captureTools(makeDeps());
    const other = await tools.get(HAMMOC_SNIPPET_READ_TOOL)!.handler({ name: 'greet', projectSlug: 'other-proj' }, extraFor(CTX));
    expect(other.content[0].text).toContain(SNIPPET_INJECT_RESOLVES_IN_CALLER);
    expect(SNIPPET_INJECT_RESOLVES_IN_CALLER).toMatch(/resolves a snippet in the CALLING session's project/);
    expect(SNIPPET_INJECT_RESOLVES_IN_CALLER).toMatch(/hammoc_chain_push/);
    const own = await tools.get(HAMMOC_SNIPPET_READ_TOOL)!.handler({ name: 'greet' }, extraFor(CTX));
    expect(own.content[0].text).not.toContain(SNIPPET_INJECT_RESOLVES_IN_CALLER);
  });

  it("a create in another project does not say this conversation's inject can use it", async () => {
    const tools = captureTools(makeDeps());
    const other = await tools.get(HAMMOC_SNIPPET_CREATE_TOOL)!.handler({ name: 'n', content: 'c', projectSlug: 'other-proj' }, extraFor(CTX));
    expect(other.content[0].text).toMatch(/hammoc_snippet_inject called from a conversation of that project/);
    const own = await tools.get(HAMMOC_SNIPPET_CREATE_TOOL)!.handler({ name: 'n2', content: 'c' }, extraFor(CTX));
    expect(own.content[0].text).toMatch(/in chat, or hammoc_snippet_inject\./);
  });
});
