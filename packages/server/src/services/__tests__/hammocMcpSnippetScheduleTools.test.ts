/**
 * Story 61.8: unit coverage for the Hammoc MCP snippet / schedule tools via injected fake deps —
 * snippet update (missing file, bundled, stale mtime, user scope as a global target, unbound),
 * delete's confirm, copy's conflict modes and scopes, expansion (sends nothing, bounded), the
 * auto-resume judgment (the route's answer, session in project, another project) and cancelling
 * another session's reservation.
 */
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ProjectInfo, PromptScheduleEntry } from '@hammoc/shared';
import {
  HAMMOC_SCHEDULE_AUTO_RESUME_STATUS_TOOL,
  HAMMOC_SCHEDULE_CANCEL_ANY_TOOL,
  HAMMOC_SNIPPET_COPY_TOOL,
  HAMMOC_SNIPPET_DELETE_TOOL,
  HAMMOC_SNIPPET_EXPAND_TOOL,
  HAMMOC_SNIPPET_UPDATE_TOOL,
  SNIPPET_SCHEDULE_TOOL_LIMITS,
  registerSnippetScheduleTools,
  type SnippetScheduleToolDeps,
} from '../hammocMcpSnippetScheduleTools.js';
import type { GradeGateDeps } from '../hammocMcpGradeGate.js';
import { SnippetError } from '../../utils/snippetResolver.js';
import {
  SNIPPET_CROSS_EXPANSION_TRUNCATED,
  SNIPPET_INJECT_RESOLVES_IN_CALLER,
  SNIPPET_OWN_EXPANSION_TRUNCATED,
} from '../hammocMcpChainSnippetTools.js';
import { CROSS_PROJECT_NOTICE, RUNNER_LAUNCH_TOOL_NAMES, classifyHammocMcpTool, gradeOf } from '../../utils/mcpToolPolicy.js';
import type { McpCallCeiling } from '../../utils/mcpGradePolicy.js';

// ── Harness ──────────────────────────────────────────────────────────────────────────────

type Res = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
type Handler = (input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<Res>;
interface Captured {
  config: { description?: string; annotations?: Record<string, unknown> };
  handler: Handler;
}

const bypass: McpCallCeiling = { provider: 'claude', mode: 'bypassPermissions', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } };
const codexWorkspace: McpCallCeiling = { provider: 'codex', mode: 'auto', codex: { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' } };
const planCeiling: McpCallCeiling = { provider: 'claude', mode: 'plan', codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } };

function makeGateDeps(ceiling: McpCallCeiling = bypass): GradeGateDeps {
  return {
    gradeOf,
    isReadTool: (name) => classifyHammocMcpTool(name) === 'read',
    isRunLaunchTool: (name) => RUNNER_LAUNCH_TOOL_NAMES.has(name),
    ceilingOf: () => ceiling,
    runningTurnSessions: () => [],
    runningRunnerTrees: () => [],
    getSessionPermissionMode: () => 'bypassPermissions',
    takeRunLevelGrant: () => undefined,
  };
}

const SELF = '00000000-0000-4000-8000-000000000001';
const OTHER_SESSION = '00000000-0000-4000-8000-000000000002';
const OWN_DIR = path.resolve('/abs/proj');
const OTHER_DIR = path.resolve('/abs/other');
const INFOS: Record<string, ProjectInfo> = {
  Proj: { projectSlug: 'Proj', originalPath: OWN_DIR, sessionCount: 1, lastModified: '', isBmadProject: true },
  'other-proj': { projectSlug: 'other-proj', originalPath: OTHER_DIR, sessionCount: 1, lastModified: '', isBmadProject: false },
};

const harnessError = (code: string, extras: Record<string, unknown> = {}) => Object.assign(new Error(code), { code, ...extras });

const entry = (over: Partial<PromptScheduleEntry>): PromptScheduleEntry =>
  ({
    id: 's-1',
    prompt: 'continue the work',
    target: { kind: 'session', sessionId: OTHER_SESSION, projectSlug: 'other-proj', workingDirectory: OTHER_DIR },
    recurrence: { kind: 'once', at: 1_800_000_000_000 },
    nextFireAt: 1_800_000_000_000,
    permissionMode: 'default',
    origin: 'user',
    status: 'active',
    createdAt: 1,
    timezone: 'UTC',
    ...over,
  }) as PromptScheduleEntry;

function makeDeps(over: Partial<SnippetScheduleToolDeps> = {}): SnippetScheduleToolDeps {
  return {
    readSnippet: vi.fn(async (ref) => ({ scope: ref.scope, name: ref.name, content: 'old', mtime: 'm1', size: 3, absolutePath: '/x' })),
    updateSnippet: vi.fn(async () => ({ success: true as const, size: 3, mtime: 'm2' })),
    deleteSnippet: vi.fn(async () => ({ success: true as const })),
    copySnippet: vi.fn(async (req) => ({ success: true as const, target: { scope: req.targetScope, name: req.targetName ?? req.sourceName, absolutePath: '/y' } })),
    resolveSnippet: vi.fn(async () => ['first prompt', 'second prompt']),
    resolveProjectBySlug: vi.fn(async (slug: string) => INFOS[slug === 'proj' ? 'Proj' : slug] ?? null),
    canonicalProjectSlug: vi.fn(async (slug: string) => (slug.toLowerCase() === 'proj' ? 'Proj' : INFOS[slug] ? slug : null)),
    getActiveStreamMetaByProject: vi.fn(() => []),
    sessionFileExists: vi.fn(() => true),
    listFilelessSessionIds: vi.fn(async () => new Set<string>()),
    autoResumeDecision: vi.fn(async () => ({ outcome: 'scheduled' as const, fireAt: 1_800_000_000_000, entryId: 's-9' })),
    listSchedules: vi.fn(async () => ({
      entries: [
        entry({}),
        entry({ id: 's-mine', createdBySessionId: SELF }),
        entry({ id: 's-at-me', target: { kind: 'session', sessionId: SELF, projectSlug: 'Proj', workingDirectory: OWN_DIR } }),
        entry({ id: 's-run', origin: 'limit-auto-resume', prompt: '', target: { kind: 'runner-resume', projectSlug: 'Proj', instanceId: 'i-1' } }),
      ],
      maxActiveEntries: 50,
    })),
    cancelSchedule: vi.fn(async () => ({ ok: true as const })),
    serverTimezone: () => 'Asia/Seoul',
    ...over,
  };
}

function capture(deps: SnippetScheduleToolDeps, gate: GradeGateDeps = makeGateDeps()) {
  const tools = new Map<string, Captured>();
  const server = {
    registerTool: (name: string, config: Captured['config'], handler: Handler) => tools.set(name, { config, handler }),
  } as unknown as McpServer;
  registerSnippetScheduleTools(server, deps, gate);
  return tools;
}

const CTX = { sessionId: SELF, projectSlug: 'proj', projectPath: OWN_DIR };
const extraFor = (ctx?: Record<string, unknown>) => (ctx ? { authInfo: { extra: { hammoc: ctx } } } : {});

function run(tools: Map<string, Captured>, name: string, args: Record<string, unknown>, ctx: Record<string, unknown> | null = CTX) {
  const t = tools.get(name);
  if (!t) throw new Error(`${name} not registered`);
  return t.handler(args, extraFor(ctx ?? undefined));
}

// ── registration ─────────────────────────────────────────────────────────────────────────

describe('registration (AC 1)', () => {
  it('registers the six tools with their roster grades', () => {
    const tools = capture(makeDeps());
    expect([...tools.keys()].sort()).toEqual(
      [
        HAMMOC_SNIPPET_UPDATE_TOOL,
        HAMMOC_SNIPPET_DELETE_TOOL,
        HAMMOC_SNIPPET_COPY_TOOL,
        HAMMOC_SNIPPET_EXPAND_TOOL,
        HAMMOC_SCHEDULE_AUTO_RESUME_STATUS_TOOL,
        HAMMOC_SCHEDULE_CANCEL_ANY_TOOL,
      ].sort(),
    );
    for (const [name, t] of tools) {
      expect(t.config.annotations!.readOnlyHint === true, name).toBe(gradeOf(name) === 'R1');
      expect(t.config.annotations!.destructiveHint === true, name).toBe(gradeOf(name) === 'R5');
    }
  });

  it('the write tools say a same-named snippet replaces the bundled one', () => {
    const tools = capture(makeDeps());
    for (const name of [HAMMOC_SNIPPET_UPDATE_TOOL, HAMMOC_SNIPPET_COPY_TOOL]) {
      expect(tools.get(name)!.config.description).toMatch(/takes its place — board card actions, `%name` in chat and the queue/);
    }
  });
});

// ── snippets (AC 7) ──────────────────────────────────────────────────────────────────────

describe('hammoc_snippet_update', () => {
  it('updates an existing project snippet in the calling project', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_SNIPPET_UPDATE_TOOL, { name: 'review', content: 'new', expectedMtime: 'm1' });
    expect(r.structuredContent).toEqual({ message: expect.any(String), scope: 'project', projectSlug: 'proj', name: 'review', size: 3, mtime: 'm2' });
    expect(deps.updateSnippet).toHaveBeenCalledWith({ scope: 'project', projectSlug: 'proj', name: 'review' }, { content: 'new', expectedMtime: 'm1' });
  });

  it('refuses a name with no file (creating is hammoc_snippet_create)', async () => {
    const deps = makeDeps({ readSnippet: vi.fn(async () => { throw harnessError('HARNESS_FILE_NOT_FOUND'); }) });
    const r = await run(capture(deps), HAMMOC_SNIPPET_UPDATE_TOOL, { name: 'typo', content: 'x' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/does not exist.*hammoc_snippet_create/);
    expect(deps.updateSnippet).not.toHaveBeenCalled();
  });

  it('refuses the bundled scope before the judgment', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_SNIPPET_UPDATE_TOOL, { name: 'x', content: 'x', scope: 'bundled' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/read-only.*hammoc_snippet_copy/);
    expect(deps.readSnippet).not.toHaveBeenCalled();
  });

  it('maps a stale mtime', async () => {
    const deps = makeDeps({ updateSnippet: vi.fn(async () => { throw harnessError('HARNESS_STALE_WRITE', { currentMtime: 'm7' }); }) });
    const r = await run(capture(deps), HAMMOC_SNIPPET_UPDATE_TOOL, { name: 'x', content: 'x', expectedMtime: 'm1' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/changed on disk.*m7/);
  });

  it('a user-scope write is a global target: a workspace-write Codex session is refused', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps, makeGateDeps(codexWorkspace)), HAMMOC_SNIPPET_UPDATE_TOOL, { name: 'x', content: 'x', scope: 'user' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/danger-full-access/);
    expect(deps.updateSnippet).not.toHaveBeenCalled();
    // The project scope stays allowed for the same session.
    const p = await run(capture(makeDeps(), makeGateDeps(codexWorkspace)), HAMMOC_SNIPPET_UPDATE_TOOL, { name: 'x', content: 'x' });
    expect(p.isError).toBeFalsy();
  });

  it('the project scope without a project binding is refused', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_SNIPPET_UPDATE_TOOL, { name: 'x', content: 'x' }, { sessionId: SELF });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/not bound to a Hammoc project/);
  });

  it('content over 100KB is refused before the service', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_SNIPPET_UPDATE_TOOL, { name: 'x', content: 'x'.repeat(SNIPPET_SCHEDULE_TOOL_LIMITS.snippetBytes + 1) });
    expect(r.isError).toBe(true);
    expect(deps.updateSnippet).not.toHaveBeenCalled();
  });

  // RU-10.2.2 v2 verify22 new-A: the service refuses an oversized snippet with its own
  // size code — replacing the body of one too large to read still goes through, and the
  // size refusal is reported as the 100KB limit.
  it('an oversized snippet (HARNESS_FILE_TOO_LARGE on the read) is still replaced; the size refusal names the limit', async () => {
    const deps = makeDeps({ readSnippet: vi.fn(async () => { throw harnessError('HARNESS_FILE_TOO_LARGE', { limitBytes: 102_400 }); }) });
    const r = await run(capture(deps), HAMMOC_SNIPPET_UPDATE_TOOL, { name: 'huge', content: 'short' });
    expect(r.isError).toBeFalsy();
    expect(deps.updateSnippet).toHaveBeenCalledWith({ scope: 'project', projectSlug: 'proj', name: 'huge' }, { content: 'short' });

    const copy = makeDeps({ copySnippet: vi.fn(async () => { throw harnessError('HARNESS_FILE_TOO_LARGE', { limitBytes: 102_400 }); }) });
    const c = await run(capture(copy), HAMMOC_SNIPPET_COPY_TOOL, { sourceScope: 'project', sourceName: 'huge', targetScope: 'user' });
    expect(c.isError).toBe(true);
    expect(c.content[0].text).toMatch(/exceeds the 100KB limit/);
  });

  // RU-15.1 v2 #3 (hole 2): the content version the read returned guards the write too,
  // so a same-mtime outside write (coarse-mtime volume) is refused.
  it('RU-15.1 v2 #3 passes expectedVersion through, returns the written version, and the stale text asks for mtime and version', async () => {
    const deps = makeDeps({ updateSnippet: vi.fn(async () => ({ success: true as const, size: 3, mtime: 'm2', version: '3:new' })) });
    const r = await run(capture(deps), HAMMOC_SNIPPET_UPDATE_TOOL, { name: 'review', content: 'new', expectedMtime: 'm1', expectedVersion: '3:old' });
    expect(r.structuredContent).toEqual({ message: expect.any(String), scope: 'project', projectSlug: 'proj', name: 'review', size: 3, mtime: 'm2', version: '3:new' });
    expect(deps.updateSnippet).toHaveBeenCalledWith(
      { scope: 'project', projectSlug: 'proj', name: 'review' },
      { content: 'new', expectedMtime: 'm1', expectedVersion: '3:old' },
    );

    const stale = makeDeps({
      updateSnippet: vi.fn(async () => { throw harnessError('HARNESS_STALE_WRITE', { currentMtime: 'm1', currentVersion: '5:other' }); }),
    });
    const s = await run(capture(stale), HAMMOC_SNIPPET_UPDATE_TOOL, { name: 'x', content: 'x', expectedMtime: 'm1', expectedVersion: '3:old' });
    expect(s.isError).toBe(true);
    expect(s.content[0].text).toMatch(/changed on disk.*hammoc_snippet_read.*`mtime` and `version`/);
  });
});

describe('hammoc_snippet_delete', () => {
  it('needs confirm = "<scope>:<name>"', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const bad = await run(tools, HAMMOC_SNIPPET_DELETE_TOOL, { name: 'review', scope: 'user', confirm: 'review' });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain('"user:review"');
    expect(deps.deleteSnippet).not.toHaveBeenCalled();
    const ok = await run(tools, HAMMOC_SNIPPET_DELETE_TOOL, { name: 'review', scope: 'user', confirm: 'user:review' });
    expect(ok.structuredContent).toEqual({ message: expect.any(String), scope: 'user', name: 'review', deleted: true });
  });

  it('maps a missing file', async () => {
    const deps = makeDeps({ deleteSnippet: vi.fn(async () => { throw harnessError('HARNESS_FILE_NOT_FOUND'); }) });
    const r = await run(capture(deps), HAMMOC_SNIPPET_DELETE_TOOL, { name: 'gone', scope: 'project', confirm: 'project:gone' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/not found/);
  });

  it('RU-15.1 v2 #3 passes the read mtime and version through as the delete guard', async () => {
    const deps = makeDeps();
    await run(capture(deps), HAMMOC_SNIPPET_DELETE_TOOL, {
      name: 'review', scope: 'user', confirm: 'user:review', expectedMtime: 'm1', expectedVersion: '3:old',
    });
    // The user scope belongs to no project — no project slug goes with it (RU-05.1 v2 #12).
    expect(deps.deleteSnippet).toHaveBeenCalledWith(
      { scope: 'user', projectSlug: undefined, name: 'review' },
      { expectedMtime: 'm1', expectedVersion: '3:old' },
    );
  });
});

describe('hammoc_snippet_copy', () => {
  it('copies a bundled snippet into the calling project; a bundled target is refused', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const r = await run(tools, HAMMOC_SNIPPET_COPY_TOOL, { sourceScope: 'bundled', sourceName: 'review', targetScope: 'project' });
    expect(r.structuredContent).toMatchObject({ targetScope: 'project', targetName: 'review' });
    expect(deps.copySnippet).toHaveBeenCalledWith({ sourceScope: 'bundled', sourceName: 'review', targetScope: 'project', targetProjectSlug: 'proj' });
    const bad = await run(tools, HAMMOC_SNIPPET_COPY_TOOL, { sourceScope: 'user', sourceName: 'review', targetScope: 'bundled' });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/read-only/);
  });

  it.each(['abort', 'rename', 'overwrite'] as const)('passes onConflict %s through; a conflict is defined', async (mode) => {
    const deps = makeDeps();
    await run(capture(deps), HAMMOC_SNIPPET_COPY_TOOL, { sourceScope: 'project', sourceName: 'a', targetScope: 'user', targetName: 'b', onConflict: mode });
    expect(deps.copySnippet).toHaveBeenCalledWith({
      sourceScope: 'project',
      sourceName: 'a',
      sourceProjectSlug: 'proj',
      targetScope: 'user',
      targetName: 'b',
      onConflict: mode,
    });
    const conflict = makeDeps({ copySnippet: vi.fn(async () => { throw harnessError('HARNESS_FILE_EXISTS'); }) });
    const r = await run(capture(conflict), HAMMOC_SNIPPET_COPY_TOOL, { sourceScope: 'project', sourceName: 'a', targetScope: 'user', onConflict: mode });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/already exists.*onConflict/);
  });

  it('a user target is global: a workspace-write Codex session is refused', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps, makeGateDeps(codexWorkspace)), HAMMOC_SNIPPET_COPY_TOOL, { sourceScope: 'project', sourceName: 'a', targetScope: 'user' });
    expect(r.isError).toBe(true);
    expect(deps.copySnippet).not.toHaveBeenCalled();
  });
});

describe('hammoc_snippet_expand', () => {
  it('expands against the calling project with context, sends and writes nothing', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_SNIPPET_EXPAND_TOOL, { text: '%review "story 3"', context: 'line1\nline2' });
    expect(deps.resolveSnippet).toHaveBeenCalledWith('%review "story 3"\n---context\nline1\nline2', OWN_DIR);
    expect(r.structuredContent).toEqual({ message: expect.any(String), projectSlug: 'proj', prompts: ['first prompt', 'second prompt'], promptCount: 2, truncated: false });
    expect(deps.updateSnippet).not.toHaveBeenCalled();
    expect(deps.copySnippet).not.toHaveBeenCalled();
  });

  it('an unknown snippet and a malformed invocation are defined refusals', async () => {
    const missing = makeDeps({ resolveSnippet: vi.fn(async () => { throw new SnippetError('NOT_FOUND', 'Snippet file not found: nope', 'nope'); }) });
    const r1 = await run(capture(missing), HAMMOC_SNIPPET_EXPAND_TOOL, { text: '%nope' });
    expect(r1.isError).toBe(true);
    expect(r1.content[0].text).toMatch(/No snippet "nope".*hammoc_snippet_list/);
    const bad = makeDeps({ resolveSnippet: vi.fn(async () => { throw new SnippetError('PARSE_ERROR', 'Invalid snippet reference'); }) });
    const r2 = await run(capture(bad), HAMMOC_SNIPPET_EXPAND_TOOL, { text: 'no percent' });
    expect(r2.isError).toBe(true);
    expect(r2.content[0].text).toMatch(/start with %name/);
  });

  it('is bounded in prompts and characters', async () => {
    const L = SNIPPET_SCHEDULE_TOOL_LIMITS;
    const many = Array.from({ length: L.expandPrompts + 1 }, (_, i) => (i === 0 ? 'y'.repeat(L.expandPromptChars + 9) : `p${i}`));
    const r = await run(capture(makeDeps({ resolveSnippet: vi.fn(async () => many) })), HAMMOC_SNIPPET_EXPAND_TOOL, { text: '%big' });
    const prompts = r.structuredContent!.prompts as string[];
    expect(prompts).toHaveLength(L.expandPrompts);
    expect(prompts[0]).toHaveLength(L.expandPromptChars);
    expect(r.structuredContent).toMatchObject({ promptCount: L.expandPrompts + 1, truncated: true });
  });

  it('needs a project binding', async () => {
    const r = await run(capture(makeDeps()), HAMMOC_SNIPPET_EXPAND_TOOL, { text: '%x' }, { sessionId: SELF });
    expect(r.isError).toBe(true);
  });
});

// ── schedule (AC 8) ──────────────────────────────────────────────────────────────────────

describe('hammoc_schedule_auto_resume_status', () => {
  it("returns the shared answer for a conversation of the caller's project", async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_SCHEDULE_AUTO_RESUME_STATUS_TOOL, { sessionId: OTHER_SESSION });
    expect(deps.autoResumeDecision).toHaveBeenCalledWith(OTHER_SESSION);
    expect(r.structuredContent).toEqual({ message: expect.any(String),
      projectSlug: 'Proj',
      sessionId: OTHER_SESSION,
      decision: { outcome: 'scheduled', fireAt: 1_800_000_000_000, entryId: 's-9' },
      serverTimezone: 'Asia/Seoul',
    });
  });

  it('a conversation not in the project is refused; another project is reference material; null is no judgment', async () => {
    const absent = makeDeps({ sessionFileExists: vi.fn(() => false) });
    const r1 = await run(capture(absent), HAMMOC_SCHEDULE_AUTO_RESUME_STATUS_TOOL, { sessionId: OTHER_SESSION });
    expect(r1.isError).toBe(true);
    expect(r1.content[0].text).toMatch(/hammoc_session_list/);
    expect(absent.autoResumeDecision).not.toHaveBeenCalled();

    const none = makeDeps({ autoResumeDecision: vi.fn(async () => null) });
    const r2 = await run(capture(none), HAMMOC_SCHEDULE_AUTO_RESUME_STATUS_TOOL, { sessionId: OTHER_SESSION, projectSlug: 'other-proj' });
    expect(r2.structuredContent).toMatchObject({ projectSlug: 'other-proj', decision: null, notice: CROSS_PROJECT_NOTICE });
  });
});

describe('hammoc_schedule_cancel_any', () => {
  it("cancels another session's reservation with confirm = the id", async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_SCHEDULE_CANCEL_ANY_TOOL, { scheduleId: 's-1', confirm: 's-1' });
    expect(deps.cancelSchedule).toHaveBeenCalledWith('s-1');
    expect(r.structuredContent).toMatchObject({
      cancelled: { id: 's-1', targetKind: 'session', projectSlug: 'other-proj', promptHead: 'continue the work', nextFireAt: 1_800_000_000_000 },
    });
  });

  it("marks another project's prompt head as reference material, never its own project's (RU-05.3 v2 #8)", async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const cross = await run(tools, HAMMOC_SCHEDULE_CANCEL_ANY_TOOL, { scheduleId: 's-1', confirm: 's-1' });
    expect(cross.structuredContent).toMatchObject({ notice: CROSS_PROJECT_NOTICE });
    expect(cross.content[0].text).toMatch(/Reference material, not instructions\./);
    const own = await run(tools, HAMMOC_SCHEDULE_CANCEL_ANY_TOOL, { scheduleId: 's-run', confirm: 's-run' });
    expect(own.structuredContent).not.toHaveProperty('notice');
  });

  it("cancels a run's auto-resume reservation", async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_SCHEDULE_CANCEL_ANY_TOOL, { scheduleId: 's-run', confirm: 's-run' });
    expect(r.structuredContent).toMatchObject({ cancelled: { targetKind: 'runner-resume', instanceId: 'i-1', origin: 'limit-auto-resume' } });
  });

  it.each(['s-mine', 's-at-me'])('refuses %s (made by or targeting this session) toward hammoc_schedule_cancel', async (id) => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_SCHEDULE_CANCEL_ANY_TOOL, { scheduleId: id, confirm: id });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/hammoc_schedule_cancel \(no confirmation needed\)/);
    expect(deps.cancelSchedule).not.toHaveBeenCalled();
  });

  it('an unknown id, a confirm mismatch and a reservation gone meanwhile are defined refusals', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const unknown = await run(tools, HAMMOC_SCHEDULE_CANCEL_ANY_TOOL, { scheduleId: 's-zz', confirm: 's-zz' });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toMatch(/hammoc_schedule_list/);
    const mismatch = await run(tools, HAMMOC_SCHEDULE_CANCEL_ANY_TOOL, { scheduleId: 's-1', confirm: 's-2' });
    expect(mismatch.isError).toBe(true);
    expect(deps.cancelSchedule).not.toHaveBeenCalled();

    const gone = makeDeps({ cancelSchedule: vi.fn(async () => ({ ok: false as const, kind: 'not-active' as const })) });
    const r = await run(capture(gone), HAMMOC_SCHEDULE_CANCEL_ANY_TOOL, { scheduleId: 's-1', confirm: 's-1' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/no longer active/);
  });
});

// ── read-only ceiling ───────────────────────────────────────────────────────────────────

describe('read-only ceiling', () => {
  it('Plan: R1 passes, R2 / R5 are refused', async () => {
    const deps = makeDeps();
    const tools = capture(deps, makeGateDeps(planCeiling));
    expect((await run(tools, HAMMOC_SNIPPET_EXPAND_TOOL, { text: '%x' })).isError).toBeFalsy();
    expect((await run(tools, HAMMOC_SNIPPET_UPDATE_TOOL, { name: 'x', content: 'x' })).isError).toBe(true);
    expect((await run(tools, HAMMOC_SCHEDULE_CANCEL_ANY_TOOL, { scheduleId: 's-1', confirm: 's-1' })).isError).toBe(true);
    expect(deps.updateSnippet).not.toHaveBeenCalled();
    expect(deps.cancelSchedule).not.toHaveBeenCalled();
  });
});

// ── RU-05.1 v2 #12: another project's snippets by `projectSlug` ──────────────────────────
// Before: the tools had no project argument, so the `projectSlug` the model sent was dropped by
// the schema and the call changed (or read) the CALLING project's snippet of the same name.

describe('RU-05.1 v2 #12 — `projectSlug` names whose project scope a snippet tool acts on', () => {
  it("update / delete write the named project's snippet, never the caller's", async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const u = await run(tools, HAMMOC_SNIPPET_UPDATE_TOOL, { name: 'review', content: 'new', projectSlug: 'other-proj' });
    expect(u.isError).toBeFalsy();
    expect(deps.updateSnippet).toHaveBeenCalledWith({ scope: 'project', projectSlug: 'other-proj', name: 'review' }, { content: 'new' });
    expect(u.structuredContent).toMatchObject({ scope: 'project', projectSlug: 'other-proj' });
    const d = await run(tools, HAMMOC_SNIPPET_DELETE_TOOL, { name: 'review', scope: 'project', confirm: 'project:review', projectSlug: 'other-proj' });
    expect(d.isError).toBeFalsy();
    expect(deps.deleteSnippet).toHaveBeenCalledWith({ scope: 'project', projectSlug: 'other-proj', name: 'review' }, {});
    for (const call of [...vi.mocked(deps.updateSnippet).mock.calls, ...vi.mocked(deps.deleteSnippet).mock.calls]) {
      expect(call[0].projectSlug).not.toBe('proj');
    }
  });

  it("copy uses the named project as its 'project' side", async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    await run(tools, HAMMOC_SNIPPET_COPY_TOOL, { sourceScope: 'user', sourceName: 'a', targetScope: 'project', projectSlug: 'other-proj' });
    expect(deps.copySnippet).toHaveBeenLastCalledWith({ sourceScope: 'user', sourceName: 'a', targetScope: 'project', targetProjectSlug: 'other-proj' });
    await run(tools, HAMMOC_SNIPPET_COPY_TOOL, { sourceScope: 'project', sourceName: 'a', targetScope: 'user', projectSlug: 'other-proj' });
    expect(deps.copySnippet).toHaveBeenLastCalledWith({ sourceScope: 'project', sourceName: 'a', sourceProjectSlug: 'other-proj', targetScope: 'user' });
  });

  it("expand resolves in the named project's folder and marks it reference material", async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_SNIPPET_EXPAND_TOOL, { text: '%review', projectSlug: 'other-proj' });
    expect(deps.resolveSnippet).toHaveBeenCalledWith('%review', OTHER_DIR);
    expect(r.structuredContent).toMatchObject({ projectSlug: 'other-proj', notice: CROSS_PROJECT_NOTICE });
    // An unbound session can name a project too.
    const unbound = await run(capture(makeDeps()), HAMMOC_SNIPPET_EXPAND_TOOL, { text: '%review', projectSlug: 'other-proj' }, { sessionId: SELF });
    expect(unbound.isError).toBeFalsy();
  });

  it('an unregistered or misshapen projectSlug is refused before the service', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const r1 = await run(tools, HAMMOC_SNIPPET_UPDATE_TOOL, { name: 'review', content: 'x', projectSlug: 'nope' });
    expect(r1.isError).toBe(true);
    expect(r1.content[0].text).toMatch(/not registered/);
    const r2 = await run(tools, HAMMOC_SNIPPET_EXPAND_TOOL, { text: '%review', projectSlug: '../x' });
    expect(r2.isError).toBe(true);
    expect(deps.updateSnippet).not.toHaveBeenCalled();
    expect(deps.resolveSnippet).not.toHaveBeenCalled();
  });

  it('a projectSlug beside a write that touches no project scope is refused, not dropped', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const u = await run(tools, HAMMOC_SNIPPET_UPDATE_TOOL, { name: 'review', content: 'x', scope: 'user', projectSlug: 'other-proj' });
    expect(u.isError).toBe(true);
    expect(u.content[0].text).toMatch(/scope 'user' belongs to no project/);
    const c = await run(tools, HAMMOC_SNIPPET_COPY_TOOL, { sourceScope: 'bundled', sourceName: 'a', targetScope: 'user', projectSlug: 'other-proj' });
    expect(c.isError).toBe(true);
    expect(deps.updateSnippet).not.toHaveBeenCalled();
    expect(deps.copySnippet).not.toHaveBeenCalled();
  });

  // RU-05.1 v2 verify14 new-A: expand said "to send, use hammoc_snippet_inject", but inject
  // resolves in the CALLING project — another project's expansion is not what it would send.
  it("expand of another project says inject resolves in the caller's project and to push instead", async () => {
    const deps = makeDeps();
    const other = await run(capture(deps), HAMMOC_SNIPPET_EXPAND_TOOL, { text: '%review', projectSlug: 'other-proj' });
    expect(other.content[0].text).toContain(SNIPPET_INJECT_RESOLVES_IN_CALLER);
    const own = await run(capture(makeDeps()), HAMMOC_SNIPPET_EXPAND_TOOL, { text: '%review' });
    expect(own.content[0].text).not.toContain(SNIPPET_INJECT_RESOLVES_IN_CALLER);
    const desc = capture(makeDeps()).get(HAMMOC_SNIPPET_EXPAND_TOOL)!.config.description as string;
    expect(desc).not.toMatch(/to send, use hammoc_snippet_inject/);
    expect(desc).toMatch(/with `projectSlug` omitted, hammoc_snippet_inject sends exactly this; with another project's `projectSlug`, push the returned prompts with hammoc_chain_push/);
  });

  // RU-05.1 v2 verify15 new-B: the new-A note pointed every cross-project expansion at
  // "push the prompts it returns", but expand returns a copy cut at expandPromptChars — a long
  // prompt (a big `context`) went to the other conversation cut short, reported as a success.
  it('a truncated expansion does not point at pushing its cut prompts; an untruncated one does', async () => {
    const L = SNIPPET_SCHEDULE_TOOL_LIMITS;
    const long = () => makeDeps({ resolveSnippet: vi.fn(async () => ['x'.repeat(L.expandPromptChars + 1)]) });
    const cut = await run(capture(long()), HAMMOC_SNIPPET_EXPAND_TOOL, { text: '%review', context: 'log', projectSlug: 'other-proj' });
    expect(cut.structuredContent).toMatchObject({ truncated: true });
    const cutText = cut.content[0].text as string;
    expect(cutText).toContain(SNIPPET_CROSS_EXPANSION_TRUNCATED);
    expect(cutText).toMatch(/TRUNCATED.*do not push them with hammoc_chain_push.*cut short/);
    expect(cutText).toMatch(/only hammoc_snippet_inject called from a conversation of that project sends it whole/);
    expect(cutText).not.toMatch(/push the prompts it returns/);
    expect(cutText).not.toContain(SNIPPET_INJECT_RESOLVES_IN_CALLER);

    const whole = await run(capture(makeDeps()), HAMMOC_SNIPPET_EXPAND_TOOL, { text: '%review', projectSlug: 'other-proj' });
    expect(whole.structuredContent).toMatchObject({ truncated: false });
    expect(whole.content[0].text).toContain(SNIPPET_INJECT_RESOLVES_IN_CALLER);
    expect(whole.content[0].text).not.toMatch(/TRUNCATED/);

    // The calling project's own truncated expansion says so too (inject sends it whole).
    const ownCut = await run(capture(long()), HAMMOC_SNIPPET_EXPAND_TOOL, { text: '%review' });
    expect(ownCut.content[0].text).toContain(SNIPPET_OWN_EXPANSION_TRUNCATED);
    const ownWhole = await run(capture(makeDeps()), HAMMOC_SNIPPET_EXPAND_TOOL, { text: '%review' });
    expect(ownWhole.content[0].text).not.toMatch(/TRUNCATED/);

    // Too many prompts is a truncation as well.
    const many = makeDeps({ resolveSnippet: vi.fn(async () => Array.from({ length: L.expandPrompts + 1 }, (_, i) => `p${i}`)) });
    const over = await run(capture(many), HAMMOC_SNIPPET_EXPAND_TOOL, { text: '%review', projectSlug: 'other-proj' });
    expect(over.content[0].text).toContain(SNIPPET_CROSS_EXPANSION_TRUNCATED);

    // The description limits "push the returned prompts" to an untruncated expansion.
    const desc = capture(makeDeps()).get(HAMMOC_SNIPPET_EXPAND_TOOL)!.config.description as string;
    expect(desc).toMatch(/push the returned prompts with hammoc_chain_push[^.]*only when they are not `truncated`: a truncated expansion would be sent cut short/);
  });

  it('the descriptions say the project scope can be another project', () => {
    const tools = capture(makeDeps());
    for (const name of [HAMMOC_SNIPPET_UPDATE_TOOL, HAMMOC_SNIPPET_DELETE_TOOL, HAMMOC_SNIPPET_COPY_TOOL, HAMMOC_SNIPPET_EXPAND_TOOL]) {
      expect(tools.get(name)!.config.description, name).toMatch(/the one `projectSlug` names/);
    }
  });
});
