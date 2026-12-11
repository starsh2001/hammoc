/**
 * Story 61.14: unit coverage for the Hammoc MCP harness code-run / guard tools (hooks, MCP
 * servers, plugins, Codex hook approvals, the context builder) via injected fake deps —
 * registration and grades, read masking (MCP env / headers values always, flagged strings,
 * hook / Codex / context-builder command lines), the masked-content and hidden-field write
 * refusals, the R4 Bypass threshold (on / off included), the R5 + Bypass deletes, the declared
 * gate targets (project / global), relocation, the "exactly one" input rules and the error lines.
 */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { HarnessHookCard, HarnessMcpCard } from '@hammoc/shared';
import type { GradeGateDeps, GradedToolSpec } from '../hammocMcpGradeGate.js';
import { CROSS_PROJECT_NOTICE, RUNNER_LAUNCH_TOOL_NAMES, classifyHammocMcpTool, gradeOf } from '../../utils/mcpToolPolicy.js';
import type { GradeTarget, McpCallCeiling } from '../../utils/mcpGradePolicy.js';

// The gate's specs, so a test can read a tool's declared `target` (a Codex Bypass call passes
// whether or not `global` is declared — the declaration itself is asserted).
// The gate's own runtime bindings are stubbed so loading it does not pull the websocket / MCP
// service graph back in (that cycle would hand the write registrar the unwrapped gate).
vi.mock('../../handlers/websocket.js', () => ({ getActiveStreamMetaByProject: () => [], getSessionCeiling: () => undefined, getSessionPermissionMode: () => undefined }));
vi.mock('../dashboardService.js', () => ({ countRunningRunnerTrees: () => 0, runningRunnerTrees: () => [] }));
const specs = vi.hoisted(() => new Map<string, { target: (input: never, caller: never) => unknown; alsoRequireBypass?: boolean }>());
vi.mock('../hammocMcpGradeGate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../hammocMcpGradeGate.js')>();
  return {
    ...actual,
    registerGradedTool: (server: McpServer, spec: GradedToolSpec<z.ZodRawShape>, handler: never, deps?: GradeGateDeps) => {
      specs.set(spec.name, spec as never);
      return actual.registerGradedTool(server, spec, handler, deps);
    },
  };
});

import {
  HAMMOC_HARNESS_CODEX_HOOK_REVOKE_TOOL,
  HAMMOC_HARNESS_CODEX_HOOKS_READ_TOOL,
  HAMMOC_HARNESS_CONTEXT_BUILDER_READ_TOOL,
  HAMMOC_HARNESS_CONTEXT_BUILDER_WRITE_TOOL,
  HAMMOC_HARNESS_HOOK_COPY_TOOL,
  HAMMOC_HARNESS_HOOK_DELETE_TOOL,
  HAMMOC_HARNESS_HOOK_WRITE_TOOL,
  HAMMOC_HARNESS_HOOKS_READ_TOOL,
  HAMMOC_HARNESS_MCP_SERVER_COPY_TOOL,
  HAMMOC_HARNESS_MCP_SERVER_DELETE_TOOL,
  HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL,
  HAMMOC_HARNESS_MCP_SERVERS_READ_TOOL,
  HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL,
  HAMMOC_HARNESS_PLUGINS_LIST_TOOL,
  HARNESS_CODE_TOOL_LIMITS,
  HARNESS_CUT_MARK,
  HARNESS_VALUE_MASK,
  harnessCodeErrorText,
  maskMcpConfig,
  registerHarnessCodeReadTools,
  type HarnessCodeToolDeps,
} from '../hammocMcpHarnessCodeTools.js';
import { registerHarnessCodeWriteTools } from '../hammocMcpHarnessCodeWriteTools.js';
import { HARNESS_SECRET_MASK } from '../hammocMcpHarnessTools.js';

// ── Harness ──────────────────────────────────────────────────────────────────────────────

type Res = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
type Handler = (input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<Res>;
interface Captured {
  config: { description?: string; inputSchema?: z.ZodRawShape; annotations?: Record<string, unknown> };
  handler: Handler;
}

const bypass: McpCallCeiling = { provider: 'claude', mode: 'bypassPermissions', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } };
const autoClaude: McpCallCeiling = { provider: 'claude', mode: 'auto', codex: { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' } };
const askClaude: McpCallCeiling = { provider: 'claude', mode: 'default', codex: { approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' } };
const codexWorkspace: McpCallCeiling = { provider: 'codex', mode: 'auto', codex: { approvalPolicy: 'never', sandboxPolicy: 'workspace-write' } };
const codexFullReview: McpCallCeiling = { provider: 'codex', mode: 'auto', codex: { approvalPolicy: 'on-request', sandboxPolicy: 'danger-full-access' } };
const codexBypass: McpCallCeiling = { provider: 'codex', mode: 'auto', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } };
const planCeiling: McpCallCeiling = { provider: 'claude', mode: 'plan', codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } };
const codexReadOnly: McpCallCeiling = { provider: 'codex', mode: 'auto', codex: { approvalPolicy: 'never', sandboxPolicy: 'read-only' } };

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

const PROJECTS: Record<string, { projectSlug: string; originalPath: string; isRepresentativeResidence?: boolean }> = {
  proj: { projectSlug: 'proj', originalPath: '/abs/proj' },
  other: { projectSlug: 'other', originalPath: '/abs/other' },
  hami: { projectSlug: 'hami', originalPath: '/abs/hami', isRepresentativeResidence: true },
};

const SECRET = 'sk-abcdefghijklmnopqrstuvwxyz0123';

function harnessError(code: string, extras: Record<string, unknown> = {}) {
  return Object.assign(new Error(code), { code, ...extras });
}

const hookCard = (over: Partial<HarnessHookCard> = {}): HarnessHookCard => ({
  scope: 'project',
  absoluteFile: '/abs/proj/.claude/settings.json',
  projectSlug: 'proj',
  event: 'PreToolUse',
  groupIndex: 0,
  hookIndex: 0,
  disabledByBackup: false,
  matcher: 'Bash',
  config: { type: 'command', command: `node guard.mjs\nexport TOKEN=${SECRET}` },
  mtime: 'mh',
  enabled: true,
  ...over,
});

const MCP_CONFIG = { command: 'npx', args: ['-y', 'srv', `--key=${SECRET}`], env: { GITHUB_TOKEN: 'short1', REF: '${MY_TOKEN}', EMPTY: '' } };
const mcpCard = (): HarnessMcpCard => ({
  name: 'github',
  activeType: 'stdio',
  enabled: true,
  activeScope: 'project',
  sources: [{ scope: 'project', absoluteFile: '/abs/proj/.mcp.json', projectSlug: 'proj', sourceFileKind: 'mcp.json', config: MCP_CONFIG, mtime: 'mm', disabledByBackup: false }],
});

function makeDeps() {
  const fn = <T extends (...args: never[]) => unknown>(impl: T) => vi.fn(impl);
  const deps = {
    resolveProjectBySlug: fn(async (slug: string) => (PROJECTS[slug] ?? null) as never),
    canonicalProjectSlug: fn(async (slug: string) => slug),
    isRelocating: fn(async (_slug: string) => false),
    hooks: {
      listCards: fn(async () => ({
        cardsByEvent: {
          PreToolUse: [hookCard(), hookCard({ hookIndex: 1, enabled: false, disabledByBackup: true })],
          PostToolUse: [],
          SessionStart: Array.from({ length: HARNESS_CODE_TOOL_LIMITS.hooksPerEvent + 3 }, (_, i) => hookCard({ event: 'SessionStart', groupIndex: i, config: { type: 'command', command: 'echo hi' } })),
        },
        malformed: [],
        promptTypeSupport: 'supported',
        backupMtimeByScope: { project: 'mb' },
      }) as never),
      resolveSource: fn(async (input: Record<string, unknown>) => ({ ...input, absoluteFile: '/abs/file', disabledByBackup: input.disabledByBackup === true }) as never),
      readHook: fn(async (loc: Record<string, unknown>) => ({ source: loc, matcher: 'Bash', config: { type: 'command', command: `x ${SECRET}` }, raw: `{"hooks":[{"command":"x ${SECRET}"}]}`, mtime: 'mh', disabledByBackup: false }) as never),
      createHook: fn(async () => ({ success: true as const, newGroupIndex: 2, newHookIndex: 0, mtime: 'mc' })),
      writeLocalSibling: fn(async () => ({ success: true, mtime: 'ml', siblingRelativePath: '.claude/settings.local.json', newGroupIndex: 0, newHookIndex: 0 })),
      updateHook: fn(async () => ({ success: true as const, mtime: 'mu' })),
      copyHook: fn(async () => ({ success: true as const, newGroupIndex: 0, newHookIndex: 0, skipped: false })),
      deleteHook: fn(async () => ({ success: true as const })),
    },
    mcp: {
      listCards: fn(async () => ({ cards: [mcpCard()], malformed: [], userFileKind: 'mcp.json', disableStrategy: 'backup' }) as never),
      resolveSource: fn(async (input: Record<string, unknown>) => ({ scope: input.scope, absoluteFile: '/abs/.mcp.json', projectSlug: input.projectSlug, sourceFileKind: 'mcp.json' }) as never),
      readServer: fn(async (source: Record<string, unknown>) => ({ source, config: MCP_CONFIG, raw: JSON.stringify(MCP_CONFIG), mtime: 'mm', disabledByBackup: false }) as never),
      readLocalServer: fn(async () => {
        throw harnessError('HARNESS_MCP_NOT_FOUND');
      }),
      updateServer: fn(async () => ({ success: true as const, mtime: 'mu' })),
      writeLocalSibling: fn(async () => ({ success: true, mtime: 'ml', siblingRelativePath: '.mcp.local.json' })),
      copyServer: fn(async () => ({ success: true as const, finalName: 'github', skipped: false })),
      deleteServer: fn(async () => ({ success: true as const })),
    },
    plugins: {
      listCards: fn(async () => ({
        cards: [
          { key: 'u@m', name: 'u', marketplace: 'm', version: 'abc1234', scope: 'user', enabled: true, settingsScope: 'user', settingsMtime: 'su' },
          { key: 'p@m', name: 'p', marketplace: 'm', version: 'def5678', scope: 'project', enabled: false, settingsScope: 'project', settingsMtime: 'sp' },
        ],
        enabledPluginsFormat: 'object',
        settingsMtime: 'su',
      }) as never),
      toggle: fn(async () => ({ success: true as const, mtime: 'mt', appliedFormat: 'object' as const })),
      toggleWrites: fn(async (req: { key: string }): Promise<Array<'user' | 'project' | 'local'>> => {
        if (req.key === 'u@m') return ['user'];
        if (req.key === 'p@m') return ['project'];
        throw harnessError('HARNESS_PLUGIN_NOT_FOUND');
      }),
      dependencies: fn(async () => [{ name: 'u', marketplace: 'm', version: 'abc1234' }]),
    },
    codexHooks: {
      state: fn(async () => ({
        availability: 'ok',
        hasProjectHookFiles: true,
        hookFiles: ['/abs/proj/.codex/hooks.json'],
        projectTrust: 'trusted',
        hooks: [{ key: 'k1', currentHash: 'h', trustStatus: 'trusted', source: 'project', sourcePath: '/p', eventName: 'preToolUse', matcher: null, handlerType: 'command', command: `curl -H "Authorization: Bearer ${SECRET}"`, timeoutSec: 5, enabled: true, isManaged: false, actionable: true }],
        warnings: [],
        errors: [],
        pendingCount: 0,
        needsAttention: false,
        signature: null,
      }) as never),
      revoke: fn(async () => ({ availability: 'ok', hasProjectHookFiles: true, hookFiles: [], projectTrust: 'trusted', hooks: [], warnings: [], errors: [], pendingCount: 1, needsAttention: true, signature: 's' }) as never),
    },
    contextBuilder: {
      read: fn(async () => ({
        manifest: { version: 1, enabled: true, files: ['docs/a.md'], variables: { gitBranch: true, activeBmadStory: false, recentCommits: false, today: true, uncommittedCount: false }, customCommands: [{ command: `echo ${SECRET}`, acknowledged: true }, { command: 'git status', acknowledged: true }] },
        mtime: 'mcb',
        scriptExists: true,
        entryRegistered: true,
      }) as never),
      write: fn(async () => ({ mtime: 'mw', scriptPath: '/abs/proj/.hammoc/hooks/context-builder.mjs', settingsMtime: 'ms', secretWarningCommandIndices: [] })),
      disable: fn(async () => ({ mtime: 'md' })),
    },
  };
  return deps as typeof deps & HarnessCodeToolDeps;
}

function capture(deps: HarnessCodeToolDeps, gate: GradeGateDeps = makeGateDeps()) {
  const tools = new Map<string, Captured>();
  const server = {
    registerTool: (name: string, config: Captured['config'], handler: Handler) => tools.set(name, { config, handler }),
  } as unknown as McpServer;
  registerHarnessCodeReadTools(server, deps, gate);
  registerHarnessCodeWriteTools(server, deps, gate);
  return tools;
}

const CTX = { sessionId: '00000000-0000-4000-8000-000000000001', projectSlug: 'proj', projectPath: '/abs/proj' };
const extraFor = (ctx?: Record<string, unknown>) => (ctx ? { authInfo: { extra: { hammoc: ctx } } } : {});
const text = (r: Res) => r.content[0]?.text ?? '';

async function run(deps: HarnessCodeToolDeps, name: string, args: Record<string, unknown>, ceiling: McpCallCeiling = bypass) {
  const t = capture(deps, makeGateDeps(ceiling)).get(name);
  if (!t) throw new Error(`${name} not registered`);
  return t.handler(args, extraFor(CTX));
}

/** The declared gate target of a call (the spec captured from registerGradedTool). */
async function targetOf(deps: HarnessCodeToolDeps, name: string, args: Record<string, unknown>): Promise<GradeTarget> {
  capture(deps);
  return (await specs.get(name)!.target(args as never, CTX as never)) as GradeTarget;
}

const schemaOf = (name: string) => z.object(capture(makeDeps()).get(name)!.config.inputSchema!);

/** One passing call per R4 tool, with the service spy it reaches. */
const R4_CALLS: Array<{ name: string; args: Record<string, unknown>; spy: (d: ReturnType<typeof makeDeps>) => ReturnType<typeof vi.fn> }> = [
  { name: HAMMOC_HARNESS_HOOK_WRITE_TOOL, args: { scope: 'project', create: { event: 'PreToolUse', matcher: 'Bash', config: { type: 'command', command: 'node g.mjs' } } }, spy: (d) => d.hooks.createHook },
  { name: HAMMOC_HARNESS_HOOK_WRITE_TOOL, args: { scope: 'project', update: { event: 'PreToolUse', groupIndex: 0, hookIndex: 0, enabled: false }, expectedBackupMtime: 'mb' }, spy: (d) => d.hooks.updateHook },
  { name: HAMMOC_HARNESS_HOOK_COPY_TOOL, args: { source: { scope: 'user', event: 'Stop', groupIndex: 0, hookIndex: 0 }, targetScope: 'project', onConflict: 'skip', acknowledgedWarning: true }, spy: (d) => d.hooks.copyHook },
  { name: HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL, args: { scope: 'project', name: 'github', enabled: false }, spy: (d) => d.mcp.updateServer },
  { name: HAMMOC_HARNESS_MCP_SERVER_COPY_TOOL, args: { source: { scope: 'project', name: 'github' }, targetScope: 'project', targetProjectSlug: 'other', targetName: 'github', onConflict: 'rename' }, spy: (d) => d.mcp.copyServer },
  { name: HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL, args: { key: 'p@m', enabled: true }, spy: (d) => d.plugins.toggle },
  { name: HAMMOC_HARNESS_CONTEXT_BUILDER_WRITE_TOOL, args: { disable: true }, spy: (d) => d.contextBuilder.disable },
  { name: HAMMOC_HARNESS_CODEX_HOOK_REVOKE_TOOL, args: { key: 'k1' }, spy: (d) => d.codexHooks.revoke },
];

// ── registration ─────────────────────────────────────────────────────────────────────────

describe('registration (AC 1)', () => {
  it('registers the fourteen tools with their roster grades and hints', () => {
    const tools = capture(makeDeps());
    expect(tools.size).toBe(14);
    for (const [name, t] of tools) {
      expect(gradeOf(name), name).toMatch(/^R[1-5]$/);
      expect(t.config.annotations?.readOnlyHint === true, name).toBe(gradeOf(name) === 'R1');
      expect(RUNNER_LAUNCH_TOOL_NAMES.has(`mcp__hammoc__${name}`)).toBe(false);
    }
    const byGrade = (g: string) => [...tools.keys()].filter((n) => gradeOf(n) === g);
    expect(byGrade('R1')).toHaveLength(5);
    expect(byGrade('R4')).toHaveLength(7);
    expect(byGrade('R5').sort()).toEqual([HAMMOC_HARNESS_HOOK_DELETE_TOOL, HAMMOC_HARNESS_MCP_SERVER_DELETE_TOOL].sort());
    for (const n of byGrade('R5')) {
      expect(tools.get(n)!.config.annotations?.destructiveHint).toBe(true);
      expect(specs.get(n)!.alsoRequireBypass).toBe(true);
    }
    // No approval / trust tool for Codex hooks (decision 3).
    expect([...tools.keys()].some((n) => /approve|trust/.test(n))).toBe(false);
  });
});

// ── reads ────────────────────────────────────────────────────────────────────────────────

describe('reads (AC 2, 5, 6)', () => {
  it('hooks list: three sources by event, off hooks kept, secret command lines hidden, per-event bound', async () => {
    const deps = makeDeps();
    const r = await run(deps, HAMMOC_HARNESS_HOOKS_READ_TOOL, {}, planCeiling);
    expect(r.isError).toBeFalsy();
    const c = r.structuredContent!;
    const pre = (c.cardsByEvent as Record<string, HarnessHookCard[]>).PreToolUse;
    expect(pre).toHaveLength(2);
    expect(pre[0].config.command).toBe(`node guard.mjs\n${HARNESS_SECRET_MASK}`);
    expect(pre[1]).toMatchObject({ enabled: false, disabledByBackup: true });
    expect((c.cardsByEvent as Record<string, unknown[]>).SessionStart).toHaveLength(HARNESS_CODE_TOOL_LIMITS.hooksPerEvent);
    expect((c.cardsByEvent as Record<string, unknown>).PostToolUse).toBeUndefined();
    expect(c).toMatchObject({ truncated: true, total: 2 + HARNESS_CODE_TOOL_LIMITS.hooksPerEvent + 3, backupMtimeByScope: { project: 'mb' }, promptTypeSupport: 'supported' });
    expect(c.notice).toBeUndefined();
    expect(deps.hooks.listCards).toHaveBeenCalledWith('proj');
  });

  it('hooks: one hook by position — no raw, command masked, project slug filled', async () => {
    const deps = makeDeps();
    const r = await run(deps, HAMMOC_HARNESS_HOOKS_READ_TOOL, { hook: { scope: 'project', event: 'PreToolUse', groupIndex: 0, hookIndex: 1, disabledByBackup: true } });
    expect(deps.hooks.resolveSource).toHaveBeenCalledWith({ scope: 'project', event: 'PreToolUse', groupIndex: 0, hookIndex: 1, disabledByBackup: true, projectSlug: 'proj' });
    expect(r.structuredContent!.raw).toBeUndefined();
    expect((r.structuredContent!.config as { command: string }).command).toBe(HARNESS_SECRET_MASK);
    expect(JSON.stringify(r.structuredContent)).not.toContain(SECRET);
  });

  it('MCP servers: env / headers values always hidden (keys and ${NAME} kept), flagged args hidden, no raw, list sources masked', async () => {
    const deps = makeDeps();
    const list = await run(deps, HAMMOC_HARNESS_MCP_SERVERS_READ_TOOL, {});
    const src = (list.structuredContent!.cards as HarnessMcpCard[])[0].sources[0] as HarnessMcpCard['sources'][0] & { maskedPaths: string[] };
    expect(src.config.env).toEqual({ GITHUB_TOKEN: HARNESS_VALUE_MASK, REF: '${MY_TOKEN}', EMPTY: HARNESS_VALUE_MASK });
    expect(src.config.args).toEqual(['-y', 'srv', HARNESS_VALUE_MASK]);
    expect(src.config.command).toBe('npx');
    expect(src.maskedPaths.sort()).toEqual(['args.2', 'env.EMPTY', 'env.GITHUB_TOKEN']);
    expect(JSON.stringify(list.structuredContent)).not.toContain(SECRET);
    expect(JSON.stringify(list.structuredContent)).not.toContain('short1');

    const one = await run(deps, HAMMOC_HARNESS_MCP_SERVERS_READ_TOOL, { server: { scope: 'project', name: 'github' } });
    expect(one.structuredContent!.raw).toBeUndefined();
    expect(one.structuredContent!.maskedPaths).toEqual(expect.arrayContaining(['env.GITHUB_TOKEN', 'args.2']));
    expect(deps.mcp.resolveSource).toHaveBeenCalledWith({ scope: 'project', name: 'github', projectSlug: 'proj' });
    const bad = await run(deps, HAMMOC_HARNESS_MCP_SERVERS_READ_TOOL, { server: { scope: 'user', name: 'a/b' } });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toMatch(/not allowed/);
  });

  it('maskMcpConfig: headers fully, url only when flagged, nested extra fields through the heuristic', () => {
    const m = maskMcpConfig({ type: 'http', url: 'https://api.example.com/mcp', headers: { Authorization: 'Bearer ${TOKEN}', X: '${ONLY}' }, extra: { token: SECRET } } as never);
    expect(m.config).toMatchObject({ url: 'https://api.example.com/mcp', headers: { Authorization: HARNESS_VALUE_MASK, X: '${ONLY}' }, extra: { token: HARNESS_VALUE_MASK } });
    expect(m.maskedPaths.sort()).toEqual(['extra.token', 'headers.Authorization']);
    expect(maskMcpConfig({ command: 'node', args: ['s.js'] }).maskedPaths).toEqual([]);
  });

  it('plugins: cards plus the enabled dependency list from the same service', async () => {
    const deps = makeDeps();
    const r = await run(deps, HAMMOC_HARNESS_PLUGINS_LIST_TOOL, { projectSlug: 'other' });
    expect(r.structuredContent).toMatchObject({ total: 2, dependencies: [{ name: 'u', marketplace: 'm', version: 'abc1234' }], settingsMtime: 'su', notice: CROSS_PROJECT_NOTICE });
    expect(deps.plugins.dependencies).toHaveBeenCalledWith('other');
  });

  it('Codex hooks: the state with commands masked; no Codex answers by availability', async () => {
    const deps = makeDeps();
    const r = await run(deps, HAMMOC_HARNESS_CODEX_HOOKS_READ_TOOL, { summary: true });
    expect(deps.codexHooks.state).toHaveBeenCalledWith('proj', { summary: true });
    expect(JSON.stringify(r.structuredContent)).not.toContain(SECRET);
    expect((r.structuredContent!.hooks as Array<{ command: string }>)[0].command).toBe(HARNESS_SECRET_MASK);
    deps.codexHooks.state.mockResolvedValueOnce({ availability: 'cli-missing', hasProjectHookFiles: false, hookFiles: [], projectTrust: 'not-applicable', hooks: [], warnings: [], errors: [], pendingCount: null, needsAttention: false, signature: null } as never);
    const missing = await run(deps, HAMMOC_HARNESS_CODEX_HOOKS_READ_TOOL, {});
    expect(missing.isError).toBeFalsy();
    expect(missing.structuredContent).toMatchObject({ availability: 'cli-missing', hooks: [] });
  });

  it('context builder: user commands masked; the default manifest passes through', async () => {
    const deps = makeDeps();
    const r = await run(deps, HAMMOC_HARNESS_CONTEXT_BUILDER_READ_TOOL, {}, codexReadOnly);
    const cmds = (r.structuredContent!.manifest as { customCommands: Array<{ command: string }> }).customCommands;
    expect(cmds.map((c) => c.command)).toEqual([HARNESS_SECRET_MASK, 'git status']);
    expect(r.structuredContent).toMatchObject({ mtime: 'mcb', scriptExists: true, entryRegistered: true, engineSkipped: [] });
    // RU-10.1.2 v2 verify11 #18: a settings.json the engine skips rides along.
    const skipped = { target: 'project-settings', projectSlug: 'proj', absoluteFile: '/abs/proj/.claude/settings.json', mtime: 's1', version: 'v1' };
    deps.contextBuilder.read.mockResolvedValueOnce({ manifest: { version: 1, enabled: true, files: [], variables: {}, customCommands: [] }, mtime: 'mcb', scriptExists: true, entryRegistered: false, engineSkipped: [skipped] } as never);
    expect((await run(deps, HAMMOC_HARNESS_CONTEXT_BUILDER_READ_TOOL, {})).structuredContent).toMatchObject({ entryRegistered: false, engineSkipped: [skipped] });
    deps.contextBuilder.read.mockResolvedValueOnce({ manifest: { version: 1, enabled: false, files: [], variables: {}, customCommands: [] }, mtime: '', scriptExists: false, entryRegistered: false } as never);
    expect((await run(deps, HAMMOC_HARNESS_CONTEXT_BUILDER_READ_TOOL, {})).structuredContent).toMatchObject({ mtime: '', manifest: { enabled: false } });
  });

  it('the residence and unknown projects are refused', async () => {
    const deps = makeDeps();
    for (const projectSlug of ['hami', 'nope']) {
      const r = await run(deps, HAMMOC_HARNESS_HOOKS_READ_TOOL, { projectSlug });
      expect(r.isError, projectSlug).toBe(true);
      expect(text(r)).toMatch(/hammoc_project_list/);
    }
    expect(deps.hooks.listCards).not.toHaveBeenCalled();
  });
});

// ── R4 ───────────────────────────────────────────────────────────────────────────────────

describe('R4 — Bypass only, on / off included (AC 3)', () => {
  it.each(R4_CALLS.map((c, i) => [`${c.name}#${i}`, c] as const))('%s: Auto / Ask / Plan / Codex on-request refused (service untouched); Bypass and Codex never + full access pass', async (_label, c) => {
    for (const ceiling of [autoClaude, askClaude, planCeiling, codexFullReview, codexWorkspace]) {
      const deps = makeDeps();
      const r = await run(deps, c.name, c.args, ceiling);
      expect(r.isError, `${c.name} ${ceiling.mode}/${ceiling.codex.approvalPolicy}`).toBe(true);
      if (ceiling !== planCeiling) expect(text(r)).toMatch(/harness workbench/);
      expect(c.spy(deps)).not.toHaveBeenCalled();
    }
    for (const ceiling of [bypass, codexBypass]) {
      const deps = makeDeps();
      const r = await run(deps, c.name, c.args, ceiling);
      expect(r.isError, `${c.name}: ${text(r)}`).toBeFalsy();
      expect(c.spy(deps)).toHaveBeenCalledTimes(1);
    }
  });

  it('reads pass under read-only ceilings while writes are refused', async () => {
    for (const ceiling of [planCeiling, codexReadOnly]) {
      const deps = makeDeps();
      expect((await run(deps, HAMMOC_HARNESS_MCP_SERVERS_READ_TOOL, {}, ceiling)).isError).toBeFalsy();
      expect((await run(deps, HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL, { scope: 'project', name: 'x', enabled: true }, ceiling)).isError).toBe(true);
    }
  });

  it('hook write forms: create, update by config / matcher / raw / enabled, local sibling', async () => {
    const deps = makeDeps();
    const created = await run(deps, HAMMOC_HARNESS_HOOK_WRITE_TOOL, { scope: 'user', create: { event: 'Stop', config: { type: 'prompt', prompt: 'p' } }, expectedMtime: 'm0' });
    expect(created.structuredContent).toMatchObject({ scope: 'user', newGroupIndex: 2 });
    expect(deps.hooks.createHook).toHaveBeenCalledWith({ scope: 'user', projectSlug: undefined, event: 'Stop', matcher: undefined, config: { type: 'prompt', prompt: 'p' }, expectedMtime: 'm0' });

    await run(deps, HAMMOC_HARNESS_HOOK_WRITE_TOOL, { scope: 'project', update: { event: 'PreToolUse', groupIndex: 1, hookIndex: 0, matcher: 'Edit', splitFromGroup: true }, expectedMtime: 'mh' });
    expect(deps.hooks.resolveSource).toHaveBeenLastCalledWith({ scope: 'project', event: 'PreToolUse', groupIndex: 1, hookIndex: 0, projectSlug: 'proj', disabledByBackup: undefined });
    expect(deps.hooks.updateHook.mock.calls[0][1]).toEqual({ config: undefined, matcher: 'Edit', raw: undefined, enabled: undefined, expectedMtime: 'mh', expectedBackupMtime: undefined, splitFromGroup: true });

    const local = await run(deps, HAMMOC_HARNESS_HOOK_WRITE_TOOL, { scope: 'project', update: { event: 'Stop', groupIndex: 0, hookIndex: 0, config: { type: 'command', command: 'x' }, local: true }, expectedMtime: 'ml' });
    expect(local.isError).toBeFalsy();
    // RU-10.1.2 v2 #5: a form save names the edited hook so its other fields stay; a raw save goes as typed.
    expect(deps.hooks.resolveSource).toHaveBeenLastCalledWith({ scope: 'project', event: 'Stop', groupIndex: 0, hookIndex: 0, projectSlug: 'proj', disabledByBackup: undefined });
    const source = await deps.hooks.resolveSource.mock.results.at(-1)!.value;
    // verify2 new-A: the read mtime goes along so a changed card file stops the merge.
    expect(deps.hooks.writeLocalSibling).toHaveBeenCalledWith({ projectSlug: 'proj', event: 'Stop', matcher: undefined, config: { type: 'command', command: 'x' }, expectedMtime: 'ml', source });

    const raw = '{"hooks":[{"type":"command","command":"x","async":true}]}';
    const localRaw = await run(deps, HAMMOC_HARNESS_HOOK_WRITE_TOOL, { scope: 'project', update: { event: 'Stop', groupIndex: 0, hookIndex: 1, raw, local: true } });
    expect(localRaw.isError).toBeFalsy();
    expect(deps.hooks.writeLocalSibling).toHaveBeenLastCalledWith({ projectSlug: 'proj', event: 'Stop', matcher: undefined, raw });
  });

  it('"exactly one" rules: create / update, the update forms, local with config on the project only', async () => {
    const deps = makeDeps();
    const bad: Array<Record<string, unknown>> = [
      { scope: 'project' },
      { scope: 'project', create: { event: 'Stop', config: { type: 'command', command: 'x' } }, update: { event: 'Stop', groupIndex: 0, hookIndex: 0, enabled: true } },
      { scope: 'project', update: { event: 'Stop', groupIndex: 0, hookIndex: 0 } },
      { scope: 'project', update: { event: 'Stop', groupIndex: 0, hookIndex: 0, enabled: true, raw: '{}' } },
      { scope: 'project', update: { event: 'Stop', groupIndex: 0, hookIndex: 0, enabled: true, splitFromGroup: true } },
      { scope: 'user', update: { event: 'Stop', groupIndex: 0, hookIndex: 0, config: { type: 'command', command: 'x' }, local: true } },
    ];
    for (const args of bad) {
      const r = await run(deps, HAMMOC_HARNESS_HOOK_WRITE_TOOL, args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
    }
    for (const args of [{ scope: 'project', name: 'x' }, { scope: 'project', name: 'x', enabled: true, raw: '{}' }, { scope: 'user', name: 'x', raw: '{}', local: true }]) {
      expect((await run(deps, HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL, args)).isError, JSON.stringify(args)).toBe(true);
    }
    for (const args of [{}, { disable: true, manifest: { enabled: false, files: [], variables: {}, customCommands: [] } }]) {
      expect((await run(deps, HAMMOC_HARNESS_CONTEXT_BUILDER_WRITE_TOOL, args)).isError).toBe(true);
    }
    expect(deps.hooks.createHook).not.toHaveBeenCalled();
    expect(deps.hooks.updateHook).not.toHaveBeenCalled();
    expect(deps.mcp.updateServer).not.toHaveBeenCalled();
    expect(deps.contextBuilder.write).not.toHaveBeenCalled();
    expect(deps.contextBuilder.disable).not.toHaveBeenCalled();
  });

  it("RU-05.4 #7: an off card's position reaches the service as a backup-file source", async () => {
    const deps = makeDeps();
    await run(deps, HAMMOC_HARNESS_HOOK_COPY_TOOL, {
      source: { scope: 'project', event: 'PreToolUse', groupIndex: 0, hookIndex: 0, disabledByBackup: true },
      targetScope: 'user',
      onConflict: 'duplicate',
      acknowledgedWarning: true,
    });
    expect(deps.hooks.copyHook).toHaveBeenCalledWith(expect.objectContaining({ sourceScope: 'project', sourceDisabledByBackup: true }));
  });

  it('copy confirmations: acknowledgedWarning is required by the schema; an unacknowledged secret source names acknowledgedSecret', async () => {
    const hookCopy = schemaOf(HAMMOC_HARNESS_HOOK_COPY_TOOL);
    const base = { source: { scope: 'user', event: 'Stop', groupIndex: 0, hookIndex: 0 }, targetScope: 'user', onConflict: 'skip' };
    expect(hookCopy.safeParse(base).success).toBe(false);
    expect(hookCopy.safeParse({ ...base, acknowledgedWarning: true }).success).toBe(true);
    const deps = makeDeps();
    deps.mcp.copyServer.mockRejectedValueOnce(harnessError('HARNESS_FORBIDDEN', { cause: 'secret-not-acknowledged' }));
    const r = await run(deps, HAMMOC_HARNESS_MCP_SERVER_COPY_TOOL, { source: { scope: 'user', name: 'github' }, targetScope: 'user', targetName: 'gh2', onConflict: 'skip' });
    expect(text(r)).toMatch(/acknowledgedSecret: true/);
    const reserved = await run(deps, HAMMOC_HARNESS_MCP_SERVER_COPY_TOOL, { source: { scope: 'user', name: 'github' }, targetScope: 'user', targetName: 'a:b', onConflict: 'skip' });
    expect(text(reserved)).toMatch(/reserved/);
  });
});

// ── masks ────────────────────────────────────────────────────────────────────────────────

describe('masked content and hidden MCP fields (AC 5)', () => {
  it('a mask in hook config / raw, MCP config / raw or a context-builder command is refused before the service', async () => {
    const deps = makeDeps();
    const calls: Array<[string, Record<string, unknown>]> = [
      [HAMMOC_HARNESS_HOOK_WRITE_TOOL, { scope: 'project', create: { event: 'Stop', config: { type: 'command', command: `a\n${HARNESS_SECRET_MASK}` } } }],
      [HAMMOC_HARNESS_HOOK_WRITE_TOOL, { scope: 'project', update: { event: 'Stop', groupIndex: 0, hookIndex: 0, raw: `{"hooks":[{"type":"command","command":"${HARNESS_SECRET_MASK}"}]}` } }],
      [HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL, { scope: 'user', name: 'new', config: { command: 'npx', env: { K: HARNESS_VALUE_MASK } } }],
      [HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL, { scope: 'user', name: 'new', raw: `{"command":"npx","env":{"K":"${HARNESS_VALUE_MASK}"}}` }],
      [HAMMOC_HARNESS_CONTEXT_BUILDER_WRITE_TOOL, { manifest: { enabled: true, files: [], variables: {}, customCommands: [{ command: HARNESS_SECRET_MASK, acknowledged: true }] } }],
    ];
    for (const [name, args] of calls) {
      const r = await run(deps, name, args);
      expect(r.isError, name).toBe(true);
      expect(text(r)).toMatch(/still carries a mask/);
    }
    expect(deps.hooks.createHook).not.toHaveBeenCalled();
    expect(deps.hooks.updateHook).not.toHaveBeenCalled();
    expect(deps.mcp.updateServer).not.toHaveBeenCalled();
    expect(deps.contextBuilder.write).not.toHaveBeenCalled();
  });

  it('RU-05.4 #6: a hook prompt cut at the read bound is marked, and writing the cut text back is refused', async () => {
    const deps = makeDeps();
    const long = 'p'.repeat(HARNESS_CODE_TOOL_LIMITS.commandChars + 50);
    deps.hooks.readHook.mockResolvedValueOnce({ source: {}, matcher: '', config: { type: 'prompt', prompt: long }, raw: '', mtime: 'mh', disabledByBackup: false } as never);
    const read = await run(deps, HAMMOC_HARNESS_HOOKS_READ_TOOL, { hook: { scope: 'project', event: 'Stop', groupIndex: 0, hookIndex: 0 } });
    const config = read.structuredContent!.config as { type: string; prompt: string; timeout?: number };
    expect(config.prompt.endsWith(HARNESS_CUT_MARK)).toBe(true);
    for (const args of [
      { scope: 'project', update: { event: 'Stop', groupIndex: 0, hookIndex: 0, config: { ...config, timeout: 30 } } },
      { manifest: { enabled: true, files: [], variables: {}, customCommands: [{ command: config.prompt, acknowledged: true }] } },
    ]) {
      const r = await run(deps, 'manifest' in args ? HAMMOC_HARNESS_CONTEXT_BUILDER_WRITE_TOOL : HAMMOC_HARNESS_HOOK_WRITE_TOOL, args);
      expect(r.isError).toBe(true);
      expect(text(r)).toMatch(/would drop the rest/);
    }
    expect(deps.hooks.updateHook).not.toHaveBeenCalled();
    expect(deps.contextBuilder.write).not.toHaveBeenCalled();
  });

  it('an MCP server with hidden fields cannot be rewritten by config / raw (env left out too); toggles, new names and plain servers pass', async () => {
    const deps = makeDeps();
    // The current entry has env values — sending a config without them would erase them.
    for (const args of [{ config: { command: 'npx', args: ['-y', 'srv'] } }, { raw: '{"command":"npx"}' }]) {
      const r = await run(deps, HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL, { scope: 'project', name: 'github', ...args });
      expect(r.isError).toBe(true);
      expect(text(r)).toMatch(/env\.GITHUB_TOKEN/);
    }
    expect(deps.mcp.updateServer).not.toHaveBeenCalled();
    expect((await run(deps, HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL, { scope: 'project', name: 'github', enabled: false })).isError).toBeFalsy();
    deps.mcp.readServer.mockRejectedValueOnce(harnessError('HARNESS_MCP_NOT_FOUND'));
    expect((await run(deps, HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL, { scope: 'project', name: 'fresh', config: { command: 'node', env: { K: 'v' } } })).isError).toBeFalsy();
    deps.mcp.readServer.mockResolvedValueOnce({ source: {}, config: { command: 'node', args: ['s.js'] }, raw: '', mtime: 'm', disabledByBackup: false } as never);
    expect((await run(deps, HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL, { scope: 'project', name: 'plain', config: { command: 'node', args: ['t.js'] } })).isError).toBeFalsy();
    expect(deps.mcp.updateServer).toHaveBeenCalledTimes(3);

    // The local sibling: its own entry is the one checked.
    const local = await run(deps, HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL, { scope: 'project', name: 'github', raw: '{"command":"npx"}', local: true });
    expect(local.isError).toBeFalsy();
    expect(deps.mcp.readLocalServer).toHaveBeenCalledWith('proj', 'github');
    expect(deps.mcp.writeLocalSibling).toHaveBeenCalledWith({ projectSlug: 'proj', name: 'github', config: { command: 'npx' }, expectedMtime: undefined });
    deps.mcp.readLocalServer.mockResolvedValueOnce({ source: {}, config: { command: 'npx', env: { T: 'v' } }, raw: '', mtime: 'm', disabledByBackup: false } as never);
    expect((await run(deps, HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL, { scope: 'project', name: 'github', config: { command: 'npx' }, local: true })).isError).toBe(true);
  });
});

// ── targets ──────────────────────────────────────────────────────────────────────────────

describe('gate targets and relocation (AC 2)', () => {
  it('project writes target the project; user writes, plugin user settings and the Codex revoke declare global', async () => {
    const deps = makeDeps();
    expect(await targetOf(deps, HAMMOC_HARNESS_HOOK_WRITE_TOOL, { scope: 'project', create: { event: 'Stop', config: { type: 'command', command: 'x' } } })).toEqual({ projectSlugs: ['proj'] });
    expect(await targetOf(deps, HAMMOC_HARNESS_HOOK_WRITE_TOOL, { scope: 'user', create: { event: 'Stop', config: { type: 'command', command: 'x' } } })).toEqual({ global: true });
    expect(await targetOf(deps, HAMMOC_HARNESS_CODEX_HOOK_REVOKE_TOOL, { key: 'k1' })).toEqual({ projectSlugs: ['proj'], global: true });
    expect(await targetOf(deps, HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL, { key: 'u@m', enabled: false })).toEqual({ global: true });
    expect(await targetOf(deps, HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL, { key: 'p@m', enabled: true })).toEqual({ projectSlugs: ['proj'] });
    // A copy is judged by the side it writes.
    expect(await targetOf(deps, HAMMOC_HARNESS_MCP_SERVER_COPY_TOOL, { source: { scope: 'user', name: 'github' }, targetScope: 'project', targetProjectSlug: 'other', targetName: 'g', onConflict: 'skip' })).toEqual({ projectSlugs: ['other'] });
    expect(await targetOf(deps, HAMMOC_HARNESS_HOOK_COPY_TOOL, { source: { scope: 'project', event: 'Stop', groupIndex: 0, hookIndex: 0 }, targetScope: 'user', onConflict: 'skip', acknowledgedWarning: true })).toEqual({ global: true });
    expect(await targetOf(deps, HAMMOC_HARNESS_CONTEXT_BUILDER_WRITE_TOOL, { disable: true })).toEqual({ projectSlugs: ['proj'] });
    expect(await targetOf(deps, HAMMOC_HARNESS_HOOK_DELETE_TOOL, { scope: 'user', event: 'Stop', groupIndex: 1, hookIndex: 2, expectedMtime: 'm', confirm: 'x' })).toEqual({ global: true, confirm: 'Stop/1/2' });
    expect(await targetOf(deps, HAMMOC_HARNESS_MCP_SERVER_DELETE_TOOL, { scope: 'project', name: 'github', confirm: 'x' })).toEqual({ projectSlugs: ['proj'], confirm: 'github' });
  });

  it('a user-scope write from a Codex workspace-write session is refused (R4 needs Bypass, whatever the scope)', async () => {
    for (const scope of ['user', 'project']) {
      const deps = makeDeps();
      const r = await run(deps, HAMMOC_HARNESS_HOOK_WRITE_TOOL, { scope, create: { event: 'Stop', config: { type: 'command', command: 'x' } } }, codexWorkspace);
      expect(r.isError, scope).toBe(true);
      expect(deps.hooks.createHook).not.toHaveBeenCalled();
    }
  });

  it('an unknown plugin key is refused; a project being relocated refuses project writes', async () => {
    const deps = makeDeps();
    expect(text(await run(deps, HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL, { key: 'nope@m', enabled: true }))).toMatch(/not installed/);
    deps.isRelocating.mockResolvedValue(true);
    for (const [name, args] of [
      [HAMMOC_HARNESS_HOOK_WRITE_TOOL, { scope: 'project', create: { event: 'Stop', config: { type: 'command', command: 'x' } } }],
      [HAMMOC_HARNESS_CONTEXT_BUILDER_WRITE_TOOL, { disable: true }],
      [HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL, { key: 'p@m', enabled: true }],
    ] as const) {
      const r = await run(deps, name, args as never);
      expect(text(r), name).toMatch(/being relocated/);
    }
    // The user scope is not the project's.
    expect((await run(deps, HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL, { key: 'u@m', enabled: false })).isError).toBeFalsy();
    expect(deps.hooks.createHook).not.toHaveBeenCalled();
    expect(deps.contextBuilder.disable).not.toHaveBeenCalled();
  });

  it('RU-05.4 #9: a plugin installed for the user and this project is judged by the project install (the one the toggle writes)', async () => {
    const deps = makeDeps();
    deps.plugins.listCards.mockResolvedValue({
      cards: [
        { key: 'd@m', name: 'd', marketplace: 'm', version: 'a', scope: 'user', enabled: true, settingsScope: 'user', settingsMtime: 'su' },
        { key: 'd@m', name: 'd', marketplace: 'm', version: 'a', scope: 'project', enabled: true, settingsScope: 'project', settingsMtime: 'sp' },
      ],
      enabledPluginsFormat: 'object',
    } as never);
    deps.plugins.toggleWrites.mockResolvedValue(['project']);
    expect(await targetOf(deps, HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL, { key: 'd@m', enabled: false })).toEqual({ projectSlugs: ['proj'] });
    deps.isRelocating.mockResolvedValue(true);
    expect(text(await run(deps, HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL, { key: 'd@m', enabled: false }))).toMatch(/being relocated/);
    expect(deps.plugins.toggle).not.toHaveBeenCalled();
  });

  it('RU-05.4 v2 verify6 #11: a plugin the local settings decide is judged by that project (the toggle writes settings.local.json)', async () => {
    const deps = makeDeps();
    deps.plugins.listCards.mockResolvedValue({
      cards: [{ key: 'd@m', name: 'd', marketplace: 'm', version: 'a', scope: 'user', enabled: true, settingsScope: 'local', settingsMtime: 'sl' }],
      enabledPluginsFormat: 'object',
    } as never);
    deps.plugins.toggleWrites.mockResolvedValue(['local']);
    expect(await targetOf(deps, HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL, { key: 'd@m', enabled: false })).toEqual({ projectSlugs: ['proj'] });
    expect(deps.plugins.toggleWrites).toHaveBeenCalledWith({ key: 'd@m', enabled: false }, 'proj');
    deps.isRelocating.mockResolvedValue(true);
    expect(text(await run(deps, HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL, { key: 'd@m', enabled: false }))).toMatch(/being relocated/);
    expect(deps.plugins.toggle).not.toHaveBeenCalled();
  });

  it('RU-05.4 v2 verify6 #11: turning off in a list-format project file that cascades into the user file declares both', async () => {
    const deps = makeDeps();
    deps.plugins.toggleWrites.mockResolvedValue(['local', 'user']);
    expect(await targetOf(deps, HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL, { key: 'd@m', enabled: false })).toEqual({ projectSlugs: ['proj'], global: true });
  });
});

// ── R5 ───────────────────────────────────────────────────────────────────────────────────

describe('R5 + Bypass deletes (AC 4)', () => {
  const hookArgs = { scope: 'project', event: 'PreToolUse', groupIndex: 0, hookIndex: 1, expectedMtime: 'mh' };

  it('hook delete: Bypass required even with the right confirm; confirm must match; the result names the hook', async () => {
    const deps = makeDeps();
    const auto = await run(deps, HAMMOC_HARNESS_HOOK_DELETE_TOOL, { ...hookArgs, confirm: 'PreToolUse/0/1' }, autoClaude);
    expect(auto.isError).toBe(true);
    for (const confirm of [undefined, 'PreToolUse/0/0']) {
      const r = await run(deps, HAMMOC_HARNESS_HOOK_DELETE_TOOL, { ...hookArgs, confirm });
      expect(text(r)).toMatch(/confirm/);
    }
    expect(deps.hooks.deleteHook).not.toHaveBeenCalled();
    const ok = await run(deps, HAMMOC_HARNESS_HOOK_DELETE_TOOL, { ...hookArgs, confirm: 'PreToolUse/0/1' });
    expect(ok.isError).toBeFalsy();
    expect(deps.hooks.deleteHook).toHaveBeenCalledWith({ scope: 'project', projectSlug: 'proj', event: 'PreToolUse', groupIndex: 0, hookIndex: 1, expectedMtime: 'mh' });
    expect(ok.structuredContent!.deleted).toEqual({ scope: 'project', projectSlug: 'proj', event: 'PreToolUse', groupIndex: 0, hookIndex: 1, type: 'command', matcher: 'Bash' });
  });

  it('hook delete: expectedMtime is required by the schema; a stale file is refused with the next step', async () => {
    const schema = schemaOf(HAMMOC_HARNESS_HOOK_DELETE_TOOL);
    const { expectedMtime: _m, ...noMtime } = hookArgs;
    expect(schema.safeParse({ ...noMtime, confirm: 'PreToolUse/0/1' }).success).toBe(false);
    expect(schema.safeParse({ ...hookArgs, confirm: 'PreToolUse/0/1' }).success).toBe(true);
    const deps = makeDeps();
    deps.hooks.deleteHook.mockRejectedValueOnce(harnessError('HARNESS_STALE_WRITE', { currentMtime: 'm2', staleFile: 'main' }));
    const r = await run(deps, HAMMOC_HARNESS_HOOK_DELETE_TOOL, { ...hookArgs, expectedMtime: 'old', confirm: 'PreToolUse/0/1' });
    expect(text(r)).toMatch(/expectedMtime/);
    expect(text(r)).toMatch(/turn it on with hammoc_harness_hook_write first/);
  });

  it('MCP server delete: Codex on-request refused, confirm = name, result names the server', async () => {
    const deps = makeDeps();
    expect((await run(deps, HAMMOC_HARNESS_MCP_SERVER_DELETE_TOOL, { scope: 'user', name: 'github', confirm: 'github' }, codexFullReview)).isError).toBe(true);
    expect((await run(deps, HAMMOC_HARNESS_MCP_SERVER_DELETE_TOOL, { scope: 'user', name: 'github', confirm: 'gitlab' })).isError).toBe(true);
    expect(deps.mcp.deleteServer).not.toHaveBeenCalled();
    const ok = await run(deps, HAMMOC_HARNESS_MCP_SERVER_DELETE_TOOL, { scope: 'user', name: 'github', confirm: 'github', expectedMtime: 'mm' }, codexBypass);
    expect(ok.structuredContent!.deleted).toEqual({ scope: 'user', name: 'github' });
    expect(deps.mcp.deleteServer.mock.calls[0][2]).toEqual({ scope: 'user', projectSlug: undefined, expectedMtime: 'mm' });
  });
});

// ── errors ───────────────────────────────────────────────────────────────────────────────

describe('error lines (AC 8)', () => {
  it('each code / cause names the next step', () => {
    const line = (code: string, extras: Record<string, unknown> = {}) => harnessCodeErrorText(harnessError(code, extras));
    expect(line('HARNESS_STALE_WRITE', { staleFile: 'backup' })).toMatch(/expectedBackupMtime/);
    expect(line('HARNESS_STALE_WRITE', { currentMtime: 'x' })).toMatch(/expectedMtime/);
    expect(line('HARNESS_HOOK_NOT_FOUND')).toMatch(/hammoc_harness_hooks_read/);
    expect(line('HARNESS_MCP_NOT_FOUND')).toMatch(/hammoc_harness_mcp_servers_read/);
    expect(line('HARNESS_MCP_NAME_CONFLICT')).toMatch(/onConflict/);
    expect(line('HARNESS_PLUGIN_NOT_FOUND')).toMatch(/hammoc_harness_plugins_list/);
    expect(line('HARNESS_PLUGIN_SCOPE_DENIED')).toMatch(/projectSlug/);
    expect(line('HARNESS_CODEX_HOOK_CHANGED')).toMatch(/hammoc_harness_codex_hooks_read/);
    expect(line('HARNESS_CODEX_UNAVAILABLE')).toMatch(/Codex could not be reached/);
    expect(line('HARNESS_FORBIDDEN', { cause: 'type-warning-not-acknowledged' })).toMatch(/acknowledgedWarning: true/);
    expect(line('HARNESS_FORBIDDEN', { cause: 'not-approved' })).toMatch(/only an approved/);
    expect(line('HARNESS_FORBIDDEN')).toMatch(/read-only.*file permissions/);
    // Story 64.1 AC 7: the reason and where a person does it.
    expect(line('HARNESS_FORBIDDEN', { cause: 'not-actionable' })).toMatch(/actionable: true.*hammoc_harness_codex_hooks_read.*\/hooks.*tell a person/);
    expect(line('HARNESS_FORBIDDEN', { cause: 'project-untrusted' })).toMatch(/nothing to undo.*Hooks, Codex side.*tell a person/);
    expect(line('HARNESS_WRITE_ERROR', { cause: 'not-in-user-config' })).toMatch(/a person removes it/);
    expect(line('HARNESS_PATH_DENIED')).toMatch(/not allowed/);
  });

  it('the Codex revoke relays not-approved and an unavailable Codex', async () => {
    const deps = makeDeps();
    deps.codexHooks.revoke.mockRejectedValueOnce(harnessError('HARNESS_FORBIDDEN', { cause: 'not-approved' }));
    expect(text(await run(deps, HAMMOC_HARNESS_CODEX_HOOK_REVOKE_TOOL, { key: 'k1' }))).toMatch(/Nothing was changed — could not revoke .* only an approved/);
    deps.codexHooks.revoke.mockRejectedValueOnce(harnessError('HARNESS_CODEX_UNAVAILABLE'));
    expect(text(await run(deps, HAMMOC_HARNESS_CODEX_HOOK_REVOKE_TOOL, { key: 'k1' }))).toMatch(/Codex could not be reached/);
    const ok = await run(deps, HAMMOC_HARNESS_CODEX_HOOK_REVOKE_TOOL, { key: 'k1' });
    expect(ok.structuredContent).toMatchObject({ projectSlug: 'proj', pendingCount: 1 });
    expect(deps.codexHooks.revoke).toHaveBeenLastCalledWith({ projectSlug: 'proj', key: 'k1' });
  });
});

// ── RU-15.1 v2 #3: the content version beside the mtime ─────────────────────────────────

describe('RU-15.1 v2 #3 — content version (expectedVersion)', () => {
  it('RU-15.1 v2 #3: every change tool declares expectedVersion with a description', () => {
    const tools = capture(makeDeps());
    for (const name of [
      HAMMOC_HARNESS_HOOK_WRITE_TOOL,
      HAMMOC_HARNESS_HOOK_DELETE_TOOL,
      HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL,
      HAMMOC_HARNESS_MCP_SERVER_DELETE_TOOL,
      HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL,
      HAMMOC_HARNESS_CONTEXT_BUILDER_WRITE_TOOL,
    ]) {
      const shape = tools.get(name)!.config.inputSchema as Record<string, z.ZodType>;
      expect(shape.expectedVersion, name).toBeDefined();
      expect(shape.expectedVersion.description, name).toMatch(/content changed/);
    }
    const hookShape = tools.get(HAMMOC_HARNESS_HOOK_WRITE_TOOL)!.config.inputSchema as Record<string, z.ZodType>;
    expect(hookShape.expectedBackupVersion.description).toMatch(/backupVersionByScope/);
  });

  it('RU-15.1 v2 #3: hook writes, turn on / off and delete pass the versions to the service', async () => {
    const deps = makeDeps();
    await run(deps, HAMMOC_HARNESS_HOOK_WRITE_TOOL, { scope: 'user', create: { event: 'Stop', config: { type: 'command', command: 'c' } }, expectedMtime: 'm0', expectedVersion: 'v0' });
    expect(deps.hooks.createHook).toHaveBeenCalledWith(expect.objectContaining({ expectedMtime: 'm0', expectedVersion: 'v0' }));

    await run(deps, HAMMOC_HARNESS_HOOK_WRITE_TOOL, { scope: 'project', update: { event: 'Stop', groupIndex: 0, hookIndex: 0, enabled: false }, expectedMtime: 'mh', expectedVersion: 'vh', expectedBackupMtime: 'mb', expectedBackupVersion: 'vb' });
    expect(deps.hooks.updateHook.mock.calls[0][1]).toMatchObject({ enabled: false, expectedMtime: 'mh', expectedVersion: 'vh', expectedBackupMtime: 'mb', expectedBackupVersion: 'vb' });

    await run(deps, HAMMOC_HARNESS_HOOK_WRITE_TOOL, { scope: 'project', update: { event: 'Stop', groupIndex: 0, hookIndex: 0, config: { type: 'command', command: 'x' }, local: true }, expectedMtime: 'ml', expectedVersion: 'vl' });
    expect(deps.hooks.writeLocalSibling).toHaveBeenCalledWith(expect.objectContaining({ expectedMtime: 'ml', expectedVersion: 'vl' }));

    await run(deps, HAMMOC_HARNESS_HOOK_DELETE_TOOL, { scope: 'project', event: 'PreToolUse', groupIndex: 0, hookIndex: 1, expectedMtime: 'md', expectedVersion: 'vd', confirm: 'PreToolUse/0/1' });
    expect(deps.hooks.deleteHook).toHaveBeenCalledWith(expect.objectContaining({ expectedMtime: 'md', expectedVersion: 'vd' }));
  });

  it('RU-15.1 v2 #3: MCP server writes and delete, the plugin switch and the context builder pass the version', async () => {
    const deps = makeDeps();
    await run(deps, HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL, { scope: 'user', name: 'github', enabled: false, expectedMtime: 'mm', expectedVersion: 'vm' });
    expect(deps.mcp.updateServer.mock.calls[0][2]).toMatchObject({ enabled: false, expectedMtime: 'mm', expectedVersion: 'vm' });

    await run(deps, HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL, { scope: 'project', name: 'github', config: { command: 'npx' }, local: true, expectedMtime: 'ml', expectedVersion: 'vl' });
    expect(deps.mcp.writeLocalSibling).toHaveBeenCalledWith(expect.objectContaining({ expectedMtime: 'ml', expectedVersion: 'vl' }));

    await run(deps, HAMMOC_HARNESS_MCP_SERVER_DELETE_TOOL, { scope: 'user', name: 'github', confirm: 'github', expectedMtime: 'mx', expectedVersion: 'vx' }, codexBypass);
    expect(deps.mcp.deleteServer.mock.calls[0][2]).toMatchObject({ expectedMtime: 'mx', expectedVersion: 'vx' });

    await run(deps, HAMMOC_HARNESS_PLUGIN_TOGGLE_TOOL, { key: 'u@m', enabled: false, expectedMtime: 'su', expectedVersion: 'vu' });
    expect(deps.plugins.toggle).toHaveBeenCalledWith({ key: 'u@m', enabled: false, expectedMtime: 'su', expectedVersion: 'vu' }, 'proj');

    const manifest = { version: 1, enabled: true, files: [], variables: {}, customCommands: [] };
    await run(deps, HAMMOC_HARNESS_CONTEXT_BUILDER_WRITE_TOOL, { manifest, expectedMtime: 'mw', expectedVersion: 'vw' });
    expect(deps.contextBuilder.write).toHaveBeenCalledWith('proj', manifest, 'mw', 'vw');
    await run(deps, HAMMOC_HARNESS_CONTEXT_BUILDER_WRITE_TOOL, { disable: true, expectedMtime: 'mo', expectedVersion: 'vo' });
    expect(deps.contextBuilder.disable).toHaveBeenCalledWith('proj', 'mo', 'vo');
  });

  it('RU-15.1 v2 #3: reads return the version to send back', async () => {
    const deps = makeDeps();
    deps.hooks.readHook.mockResolvedValueOnce({ source: {}, config: { type: 'command', command: 'x' }, raw: '', mtime: 'mh', version: 'vh', disabledByBackup: false } as never);
    const hook = await run(deps, HAMMOC_HARNESS_HOOKS_READ_TOOL, { hook: { scope: 'user', event: 'Stop', groupIndex: 0, hookIndex: 0 } });
    expect(hook.structuredContent).toMatchObject({ mtime: 'mh', version: 'vh' });

    deps.hooks.listCards.mockResolvedValueOnce({ cardsByEvent: { Stop: [hookCard({ event: 'Stop', version: 'vc' } as never)] }, malformed: [], promptTypeSupport: 'supported', backupMtimeByScope: { project: 'mb' }, backupVersionByScope: { project: 'vb' } } as never);
    const list = await run(deps, HAMMOC_HARNESS_HOOKS_READ_TOOL, {});
    expect(list.structuredContent).toMatchObject({ backupVersionByScope: { project: 'vb' }, cardsByEvent: { Stop: [{ version: 'vc' }] } });

    deps.mcp.readServer.mockResolvedValueOnce({ source: {}, config: { command: 'npx' }, raw: '', mtime: 'mm', version: 'vm', disabledByBackup: false } as never);
    const server = await run(deps, HAMMOC_HARNESS_MCP_SERVERS_READ_TOOL, { server: { scope: 'user', name: 'github' } });
    expect(server.structuredContent).toMatchObject({ mtime: 'mm', version: 'vm' });

    deps.plugins.listCards.mockResolvedValueOnce({ cards: [], enabledPluginsFormat: 'object', settingsMtime: 'su', settingsVersion: 'vu' } as never);
    const plugins = await run(deps, HAMMOC_HARNESS_PLUGINS_LIST_TOOL, {});
    expect(plugins.structuredContent).toMatchObject({ settingsMtime: 'su', settingsVersion: 'vu' });

    deps.contextBuilder.read.mockResolvedValueOnce({ manifest: { version: 1, enabled: false, files: [], variables: {}, customCommands: [] }, mtime: 'mcb', version: 'vcb', scriptExists: false, entryRegistered: false } as never);
    const cb = await run(deps, HAMMOC_HARNESS_CONTEXT_BUILDER_READ_TOOL, {});
    expect(cb.structuredContent).toMatchObject({ mtime: 'mcb', version: 'vcb' });
  });

  it('RU-15.1 v2 #3: a stale refusal tells the caller to read again and pass mtime and version', async () => {
    const deps = makeDeps();
    deps.mcp.updateServer.mockRejectedValueOnce(harnessError('HARNESS_STALE_WRITE', { currentMtime: 'm2', currentVersion: 'v2' }));
    const r = await run(deps, HAMMOC_HARNESS_MCP_SERVER_WRITE_TOOL, { scope: 'user', name: 'github', enabled: false, expectedMtime: 'm1', expectedVersion: 'v1' });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/Nothing was changed.*`mtime` and `version`.*`expectedMtime` and `expectedVersion`/);
    expect(harnessCodeErrorText(harnessError('HARNESS_STALE_WRITE', { staleFile: 'backup' }))).toMatch(/backupVersionByScope.*expectedBackupVersion/);
  });
});

// ── RU-10.1.2 v2 verify23 #31: Codex trusts a git project on its own ──────────────────────

describe('RU-10.1.2 v2 verify23 #31 — where a Codex project trust comes from', () => {
  it('the untrusted-revoke line names the engine\'s own trust and keeps hook approval the person\'s', () => {
    const msg = harnessCodeErrorText(harnessError('HARNESS_FORBIDDEN', { cause: 'project-untrusted' }));
    expect(msg).toMatch(/Codex trusts a git project on its own when a Codex session first opens there with a sandbox that can write/);
    expect(msg).toMatch(/read-only sessions/);
    expect(msg).toMatch(/Approving its hooks is always a person's/);
    expect(msg).not.toMatch(/Trusting a project and approving its hooks are a person's/);
  });

  it('the Codex hooks read tool says the same', () => {
    const desc = capture(makeDeps()).get(HAMMOC_HARNESS_CODEX_HOOKS_READ_TOOL)!.config.description!;
    expect(desc).toMatch(/Codex trusts a git project on its own when a Codex session first opens there with a sandbox that can write/);
    expect(desc).toMatch(/Approving a hook is always the person's/);
    expect(desc).not.toMatch(/trusting a project stay the person's/);
  });
});
