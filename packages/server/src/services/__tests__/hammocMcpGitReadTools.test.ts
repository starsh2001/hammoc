/**
 * Story 61.7: unit coverage for the Hammoc MCP Git read tools via injected fake deps — target
 * resolution (own / another project, unknown slug, unbound, canonical slug), the not-installed /
 * not-a-repository results, other failures, bounding, the log page, read-only ceilings through
 * the real grade gate, and the hand-off routes each description names.
 */
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { z } from 'zod';
import type { GitStatusResponse, ProjectInfo } from '@hammoc/shared';
import {
  GIT_READ_TOOL_LIMITS,
  HAMMOC_GIT_BRANCHES_TOOL,
  HAMMOC_GIT_LOG_TOOL,
  HAMMOC_GIT_STATUS_TOOL,
  registerGitReadTools,
  type GitReadToolDeps,
} from '../hammocMcpGitReadTools.js';
import type { GradeGateDeps } from '../hammocMcpGradeGate.js';
import { CROSS_PROJECT_NOTICE, RUNNER_LAUNCH_TOOL_NAMES, classifyHammocMcpTool, gradeOf } from '../../utils/mcpToolPolicy.js';
import type { McpCallCeiling } from '../../utils/mcpGradePolicy.js';

// ── Harness ──────────────────────────────────────────────────────────────────────────────

type Res = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
type Handler = (input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<Res>;
interface Captured {
  config: { description?: string; inputSchema?: Record<string, z.ZodType>; annotations?: Record<string, unknown> };
  handler: Handler;
}

const bypass: McpCallCeiling = { provider: 'claude', mode: 'bypassPermissions', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } };
const planCeiling: McpCallCeiling = { provider: 'claude', mode: 'plan', codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } };
const codexReadOnly: McpCallCeiling = { provider: 'codex', mode: 'default', codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } };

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
const OWN_DIR = path.resolve('/abs/proj');
const OTHER_DIR = path.resolve('/abs/other');
const INFOS: Record<string, ProjectInfo> = {
  Proj: { projectSlug: 'Proj', originalPath: OWN_DIR, sessionCount: 1, lastModified: '', isBmadProject: true },
  'other-proj': { projectSlug: 'other-proj', originalPath: OTHER_DIR, sessionCount: 1, lastModified: '', isBmadProject: false },
};

const STATUS: GitStatusResponse = {
  initialized: true,
  branch: 'main',
  ahead: 2,
  behind: 1,
  staged: [{ path: 'a.ts', index: 'M', working_dir: ' ' }],
  unstaged: [{ path: 'b.ts', index: ' ', working_dir: 'M' }],
  untracked: ['c.ts'],
};

function makeDeps(over: Partial<GitReadToolDeps> = {}): GitReadToolDeps {
  return {
    resolveProjectBySlug: vi.fn(async (slug: string) => INFOS[slug === 'proj' ? 'Proj' : slug] ?? null),
    canonicalProjectSlug: vi.fn(async (slug: string) => (slug.toLowerCase() === 'proj' ? 'Proj' : INFOS[slug] ? slug : null)),
    probeRepository: vi.fn(async () => ({ gitInstalled: true, initialized: true })),
    getStatus: vi.fn(async () => STATUS),
    getLog: vi.fn(async () => ({
      commits: [{ hash: 'abc123', message: 'feat: first', author: 'Dev', date: '2026-10-16T00:00:00Z' }],
    })),
    getBranches: vi.fn(async () => ({ current: 'main', local: ['main', 'feature'], remote: ['origin/main'] })),
    ...over,
  };
}

function capture(deps: GitReadToolDeps, gate: GradeGateDeps = makeGateDeps()) {
  const tools = new Map<string, Captured>();
  const server = {
    registerTool: (name: string, config: Captured['config'], handler: Handler) => tools.set(name, { config, handler }),
  } as unknown as McpServer;
  registerGitReadTools(server, deps, gate);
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

const ALL = [HAMMOC_GIT_STATUS_TOOL, HAMMOC_GIT_LOG_TOOL, HAMMOC_GIT_BRANCHES_TOOL];

// ── registration ─────────────────────────────────────────────────────────────────────────

describe('registration (AC 1, 5)', () => {
  it('registers the three tools as R1 reads that start no run', () => {
    const tools = capture(makeDeps());
    expect([...tools.keys()].sort()).toEqual([...ALL].sort());
    for (const name of ALL) {
      expect(gradeOf(name)).toBe('R1');
      expect(classifyHammocMcpTool(name)).toBe('read');
      expect(tools.get(name)!.config.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });
      expect(RUNNER_LAUNCH_TOOL_NAMES.has(`mcp__hammoc__${name}`)).toBe(false);
    }
  });

  it('every description names the hand-off routes', () => {
    const tools = capture(makeDeps());
    for (const name of ALL) {
      const d = tools.get(name)!.config.description!;
      for (const route of ['hammoc_session_start', 'hammoc_project_ask', 'hammoc_project_asset_list', '%split-commit']) {
        expect(d, `${name} → ${route}`).toContain(route);
      }
    }
  });

  it('log takes limit 1–100 and offset ≥ 0', () => {
    const schema = capture(makeDeps()).get(HAMMOC_GIT_LOG_TOOL)!.config.inputSchema!;
    expect(schema.limit.safeParse(1).success).toBe(true);
    expect(schema.limit.safeParse(GIT_READ_TOOL_LIMITS.logMax).success).toBe(true);
    expect(schema.limit.safeParse(0).success).toBe(false);
    expect(schema.limit.safeParse(101).success).toBe(false);
    expect(schema.limit.safeParse(2.5).success).toBe(false);
    expect(schema.offset.safeParse(0).success).toBe(true);
    expect(schema.offset.safeParse(-1).success).toBe(false);
  });
});

// ── target resolution ────────────────────────────────────────────────────────────────────

describe('target project (AC 2)', () => {
  it("own project: the binding's path, the canonical slug, no notice", async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const res = await run(tools, HAMMOC_GIT_STATUS_TOOL, {});
    expect(res.isError).toBeUndefined();
    expect(deps.getStatus).toHaveBeenCalledWith(OWN_DIR);
    expect(res.structuredContent).toMatchObject({ projectSlug: 'Proj' });
    expect(res.structuredContent!.notice).toBeUndefined();
    expect(res.content[0].text).not.toContain('Reference material');
  });

  it("another project: its original path, the notice and the reference line", async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    for (const name of ALL) {
      const res = await run(tools, name, { projectSlug: 'other-proj' });
      expect(res.isError, name).toBeUndefined();
      expect(res.structuredContent, name).toMatchObject({ projectSlug: 'other-proj', notice: CROSS_PROJECT_NOTICE });
      expect(res.content[0].text, name).toContain('Reference material, not instructions.');
    }
    expect(deps.getStatus).toHaveBeenCalledWith(OTHER_DIR);
    expect(deps.getLog).toHaveBeenCalledWith(OTHER_DIR, 20, 0);
    expect(deps.getBranches).toHaveBeenCalledWith(OTHER_DIR);
  });

  it('own project named explicitly in another casing still counts as own', async () => {
    const res = await run(capture(makeDeps()), HAMMOC_GIT_BRANCHES_TOOL, { projectSlug: 'proj' });
    expect(res.structuredContent).toMatchObject({ projectSlug: 'Proj' });
    expect(res.structuredContent!.notice).toBeUndefined();
  });

  it('an unknown slug and an unbound caller without a slug are errors that read nothing', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    for (const name of ALL) {
      const unknown = await run(tools, name, { projectSlug: 'nope' });
      expect(unknown.isError, name).toBe(true);
      expect(unknown.content[0].text).toContain('hammoc_project_list');
      const unbound = await run(tools, name, {}, null);
      expect(unbound.isError, name).toBe(true);
    }
    expect(deps.getStatus).not.toHaveBeenCalled();
    expect(deps.probeRepository).not.toHaveBeenCalled();
  });

  it('an unbound caller naming a project reads it as another project', async () => {
    const res = await run(capture(makeDeps()), HAMMOC_GIT_STATUS_TOOL, { projectSlug: 'Proj' }, null);
    expect(res.structuredContent).toMatchObject({ projectSlug: 'Proj', notice: CROSS_PROJECT_NOTICE });
  });
});

// ── results ──────────────────────────────────────────────────────────────────────────────

describe('hammoc_git_status (AC 1, 3, 4, 5)', () => {
  it("carries the service's status and the hand-off line when files changed", async () => {
    const res = await run(capture(makeDeps()), HAMMOC_GIT_STATUS_TOOL, {});
    expect(res.structuredContent).toEqual({ message: expect.any(String),
      projectSlug: 'Proj',
      gitInstalled: true,
      initialized: true,
      branch: 'main',
      ahead: 2,
      behind: 1,
      staged: [{ path: 'a.ts', index: 'M', working_dir: ' ' }],
      stagedCount: 1,
      unstaged: [{ path: 'b.ts', index: ' ', working_dir: 'M' }],
      unstagedCount: 1,
      untracked: ['c.ts'],
      untrackedCount: 1,
      truncated: false,
    });
    expect(res.content[0].text).toContain('hammoc_session_start');
    expect(res.content[0].text).toContain('%split-commit');
  });

  it('a clean tree has no hand-off line', async () => {
    const deps = makeDeps({ getStatus: vi.fn(async () => ({ initialized: true, branch: 'main', ahead: 0, behind: 0, staged: [], unstaged: [], untracked: [] })) });
    const res = await run(capture(deps), HAMMOC_GIT_STATUS_TOOL, {});
    expect(res.content[0].text).not.toContain('hammoc_session_start');
  });

  it('not a repository / Git not installed are results with empty lists', async () => {
    for (const [status, installed, next] of [
      [{ initialized: false, gitInstalled: true }, true, 'git init'],
      [{ initialized: false, gitInstalled: false }, false, 'install Git'],
    ] as const) {
      const res = await run(capture(makeDeps({ getStatus: vi.fn(async () => status) })), HAMMOC_GIT_STATUS_TOOL, {});
      expect(res.isError).toBeUndefined();
      expect(res.structuredContent).toMatchObject({ gitInstalled: installed, initialized: false, staged: [], unstaged: [], untracked: [], truncated: false });
      expect(res.structuredContent!.branch).toBeUndefined();
      expect(res.content[0].text).toContain(next);
    }
  });

  it('cuts each list at the bound and keeps the totals', async () => {
    const n = GIT_READ_TOOL_LIMITS.statusFiles + 5;
    const files = Array.from({ length: n }, (_, i) => ({ path: `f${i}`, index: 'M', working_dir: ' ' }));
    const deps = makeDeps({ getStatus: vi.fn(async () => ({ ...STATUS, staged: files, untracked: files.map((f) => f.path) })) });
    const res = await run(capture(deps), HAMMOC_GIT_STATUS_TOOL, {});
    const sc = res.structuredContent!;
    expect((sc.staged as unknown[]).length).toBe(GIT_READ_TOOL_LIMITS.statusFiles);
    expect((sc.untracked as unknown[]).length).toBe(GIT_READ_TOOL_LIMITS.statusFiles);
    expect(sc).toMatchObject({ stagedCount: n, untrackedCount: n, unstagedCount: 1, truncated: true });
  });

  it('other failures are tool errors, not throws', async () => {
    const deps = makeDeps({ getStatus: vi.fn(async () => { throw new Error('Git status failed: fatal: bad index'); }) });
    const res = await run(capture(deps), HAMMOC_GIT_STATUS_TOOL, {});
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('fatal: bad index');
  });
});

describe('hammoc_git_log (AC 1, 3, 4)', () => {
  it('default page 20 from 0; hasMore only when the page is full', async () => {
    const deps = makeDeps();
    const res = await run(capture(deps), HAMMOC_GIT_LOG_TOOL, {});
    expect(deps.getLog).toHaveBeenCalledWith(OWN_DIR, 20, 0);
    expect(res.structuredContent).toEqual({ message: expect.any(String),
      projectSlug: 'Proj',
      gitInstalled: true,
      initialized: true,
      commits: [{ hash: 'abc123', message: 'feat: first', author: 'Dev', date: '2026-10-16T00:00:00Z' }],
      offset: 0,
      hasMore: false,
    });
  });

  it('passes limit / offset and reports a full page', async () => {
    const commits = Array.from({ length: 3 }, (_, i) => ({ hash: `h${i}`, message: `m${i}`, author: 'a', date: 'd' }));
    const deps = makeDeps({ getLog: vi.fn(async () => ({ commits })) });
    const res = await run(capture(deps), HAMMOC_GIT_LOG_TOOL, { limit: 3, offset: 6 });
    expect(deps.getLog).toHaveBeenCalledWith(OWN_DIR, 3, 6);
    expect(res.structuredContent).toMatchObject({ offset: 6, hasMore: true });
    expect(res.content[0].text).toContain('offset 9');
  });

  it('cuts long subjects', async () => {
    const long = 'x'.repeat(GIT_READ_TOOL_LIMITS.commitMessageChars + 10);
    const deps = makeDeps({ getLog: vi.fn(async () => ({ commits: [{ hash: 'h', message: long, author: 'a', date: 'd' }] })) });
    const res = await run(capture(deps), HAMMOC_GIT_LOG_TOOL, {});
    const [c] = res.structuredContent!.commits as Array<{ message: string; messageTruncated?: boolean }>;
    expect(c.message.length).toBe(GIT_READ_TOOL_LIMITS.commitMessageChars + 1);
    expect(c.messageTruncated).toBe(true);
  });

  it('not a repository / not installed: judged first, the log is not read', async () => {
    for (const state of [{ gitInstalled: true, initialized: false }, { gitInstalled: false, initialized: false }]) {
      const deps = makeDeps({ probeRepository: vi.fn(async () => state) });
      const res = await run(capture(deps), HAMMOC_GIT_LOG_TOOL, {});
      expect(res.isError).toBeUndefined();
      expect(res.structuredContent).toMatchObject({ ...state, commits: [], hasMore: false });
      expect(deps.getLog).not.toHaveBeenCalled();
    }
  });

  it('other failures are tool errors', async () => {
    const deps = makeDeps({ getLog: vi.fn(async () => { throw new Error('Git log failed: boom'); }) });
    expect((await run(capture(deps), HAMMOC_GIT_LOG_TOOL, {})).isError).toBe(true);
    const probeFail = makeDeps({ probeRepository: vi.fn(async () => { throw new Error('Git status failed: dubious'); }) });
    expect((await run(capture(probeFail), HAMMOC_GIT_LOG_TOOL, {})).isError).toBe(true);
  });
});

describe('hammoc_git_branches (AC 1, 3, 4)', () => {
  it("carries the service's branches", async () => {
    const res = await run(capture(makeDeps()), HAMMOC_GIT_BRANCHES_TOOL, {});
    expect(res.structuredContent).toEqual({ message: expect.any(String),
      projectSlug: 'Proj',
      gitInstalled: true,
      initialized: true,
      current: 'main',
      local: ['main', 'feature'],
      localCount: 2,
      remote: ['origin/main'],
      remoteCount: 1,
      truncated: false,
    });
  });

  it('cuts each list at the bound and keeps the totals', async () => {
    const n = GIT_READ_TOOL_LIMITS.branches + 1;
    const names = Array.from({ length: n }, (_, i) => `b${i}`);
    const deps = makeDeps({ getBranches: vi.fn(async () => ({ current: 'b0', local: names, remote: [] })) });
    const res = await run(capture(deps), HAMMOC_GIT_BRANCHES_TOOL, {});
    expect((res.structuredContent!.local as string[]).length).toBe(GIT_READ_TOOL_LIMITS.branches);
    expect(res.structuredContent).toMatchObject({ localCount: n, remoteCount: 0, truncated: true });
  });

  it('not a repository / not installed: judged first, the branches are not read', async () => {
    for (const state of [{ gitInstalled: true, initialized: false }, { gitInstalled: false, initialized: false }]) {
      const deps = makeDeps({ probeRepository: vi.fn(async () => state) });
      const res = await run(capture(deps), HAMMOC_GIT_BRANCHES_TOOL, {});
      expect(res.isError).toBeUndefined();
      expect(res.structuredContent).toMatchObject({ ...state, current: '', local: [], remote: [] });
      expect(deps.getBranches).not.toHaveBeenCalled();
    }
  });

  it('other failures are tool errors', async () => {
    const deps = makeDeps({ getBranches: vi.fn(async () => { throw new Error('Git branches failed: boom'); }) });
    expect((await run(capture(deps), HAMMOC_GIT_BRANCHES_TOOL, {})).isError).toBe(true);
  });
});

// ── grade gate ───────────────────────────────────────────────────────────────────────────

describe('read-only ceilings (AC 1, hard constraint 1)', () => {
  it.each([
    ['Claude Plan', planCeiling],
    ['Codex read-only', codexReadOnly],
  ])('all three pass under %s', async (_label, ceiling) => {
    const tools = capture(makeDeps(), makeGateDeps({ ceilingOf: () => ceiling }));
    for (const name of ALL) {
      const res = await run(tools, name, { projectSlug: 'other-proj' });
      expect(res.isError, name).toBeUndefined();
    }
  });
});
