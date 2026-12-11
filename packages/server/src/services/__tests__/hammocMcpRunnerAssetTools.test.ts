/**
 * Story 61.8: unit coverage for the Hammoc MCP runner-asset tools via injected fake deps — target
 * resolution (own / another project, unknown slug, canonical slug), script-asset refusals, the
 * resume ceiling (Claude / Codex axes, an unrecorded ceiling, a tree root), the agent resume
 * origin and held members, releasing a conversation during a step, R5 confirm, the error-stop
 * rows, and read-only ceilings through the real grade gate.
 */
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ProjectInfo, RunnerInstanceRow } from '@hammoc/shared';
import {
  HAMMOC_RUNNER_ERROR_STOPS_TOOL,
  HAMMOC_RUNNER_INSTANCE_DELETE_TOOL,
  HAMMOC_RUNNER_INSTANCE_SOURCE_TOOL,
  HAMMOC_RUNNER_PAUSE_TOOL,
  HAMMOC_RUNNER_RELEASE_SESSION_TOOL,
  HAMMOC_RUNNER_RESTORE_FAILURE_RELEASE_TOOL,
  HAMMOC_RUNNER_RESUME_TOOL,
  HAMMOC_RUNNER_SCRIPT_CREATE_TOOL,
  HAMMOC_RUNNER_SCRIPT_DELETE_TOOL,
  HAMMOC_RUNNER_SCRIPT_LIST_TOOL,
  HAMMOC_RUNNER_SCRIPT_READ_TOOL,
  HAMMOC_RUNNER_SCRIPT_UPDATE_TOOL,
  RUNNER_ASSET_TOOL_LIMITS,
  registerRunnerAssetTools,
  type RunnerAssetToolDeps,
} from '../hammocMcpRunnerAssetTools.js';
import type { GradeGateDeps } from '../hammocMcpGradeGate.js';
import { HubError, HUB_ERRORS } from '../scriptRunnerHubService.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from '../scriptRunner/errors.js';
import { CROSS_PROJECT_NOTICE, HAMMOC_CONFIRMATION_STATUS_TOOL, RUNNER_LAUNCH_TOOL_NAMES, classifyHammocMcpTool, gradeOf } from '../../utils/mcpToolPolicy.js';
import type { McpCallCeiling } from '../../utils/mcpGradePolicy.js';

// ── Harness ──────────────────────────────────────────────────────────────────────────────

type Res = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
type Handler = (input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<Res>;
interface Captured {
  config: { description?: string; annotations?: Record<string, unknown> };
  handler: Handler;
}

const claude = (mode: McpCallCeiling['mode']): McpCallCeiling => ({
  provider: 'claude',
  mode,
  codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' },
});
const codex = (approvalPolicy: McpCallCeiling['codex']['approvalPolicy'], sandboxPolicy: McpCallCeiling['codex']['sandboxPolicy']): McpCallCeiling => ({
  provider: 'codex',
  mode: 'default',
  codex: { approvalPolicy, sandboxPolicy },
});
const bypass: McpCallCeiling = { provider: 'claude', mode: 'bypassPermissions', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } };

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
const HELD = '00000000-0000-4000-8000-0000000000aa';
const OWN_DIR = path.resolve('/abs/proj');
const OTHER_DIR = path.resolve('/abs/other');
const INFOS: Record<string, ProjectInfo> = {
  Proj: { projectSlug: 'Proj', originalPath: OWN_DIR, sessionCount: 1, lastModified: '', isBmadProject: true },
  'other-proj': { projectSlug: 'other-proj', originalPath: OTHER_DIR, sessionCount: 1, lastModified: '', isBmadProject: false },
};

const row = (over: Partial<RunnerInstanceRow> = {}): RunnerInstanceRow =>
  ({ instanceId: 'i-1', displayName: 'loop #1', state: 'paused', createdAt: '2026-10-16T00:00:00Z', ...over }) as RunnerInstanceRow;

const assetError = (code: string, extras: Record<string, unknown> = {}) => Object.assign(new Error(code), { code, ...extras });

function makeDeps(over: Partial<RunnerAssetToolDeps> = {}): RunnerAssetToolDeps {
  return {
    resolveProjectBySlug: vi.fn(async (slug: string) => INFOS[slug === 'proj' ? 'Proj' : slug] ?? null),
    canonicalProjectSlug: vi.fn(async (slug: string) => (slug.toLowerCase() === 'proj' ? 'Proj' : INFOS[slug] ? slug : null)),
    listScripts: vi.fn(async () => [
      { name: 'loop', size: 10, mtime: 'm1', params: {} },
      { name: 'bad', size: 5, mtime: 'm2', paramsError: '@hammoc-params is not valid JSON' },
    ]),
    readScript: vi.fn(async (_slug: string, name: string) => ({ name, source: 'api.log(1)', mtime: 'm1', version: 'v1', params: {} })),
    createScript: vi.fn(async () => ({ mtime: 'm-new', version: 'v-new' })),
    updateScript: vi.fn(async () => ({ mtime: 'm-upd', version: 'v-upd' })),
    deleteScript: vi.fn(async () => ({ affectedInstances: [{ instanceId: 'i-9', displayName: 'loop #9', state: 'paused' as const }] })),
    instanceSource: vi.fn(async () => ({ originalSource: 'a', currentSource: 'b', modified: true, scriptName: 'loop' })),
    instanceCeiling: vi.fn(async () => ({ permissionModeCeiling: 'auto', runLevel: 'auto' })),
    instanceRow: vi.fn(async () => row({ state: 'completed' })),
    pause: vi.fn(async () => row({ state: 'paused' })),
    resume: vi.fn(async () => ({ row: row({ state: 'running' }), skippedHeld: [] })),
    deleteInstance: vi.fn(async () => undefined),
    releaseSession: vi.fn(async () => undefined),
    releaseRestoreFailureLocks: vi.fn(async () => [HELD]),
    listErrorStops: vi.fn(async () => [
      { projectSlug: 'Proj', projectName: 'proj', instanceId: 'i-1', displayName: 'loop #1', stateReason: 'boom', stoppedAt: 1_800_000_000_000 },
      {
        projectSlug: 'other-proj',
        projectName: 'other',
        instanceId: 'i-2',
        displayName: 'x #2',
        stateReason: 'r'.repeat(900),
        stoppedAt: 1_700_000_000_000,
        autoResume: { scheduleId: 's-1', fireAt: 1_800_000_600_000, cause: 'transient' as const },
      },
    ]),
    getRunnerOwner: vi.fn(() => undefined),
    isRunnerStepInProgress: vi.fn(async () => false),
    ceilingOf: vi.fn(() => claude('auto')),
    interjectionHeld: vi.fn(() => false),
    callerHasPerson: vi.fn(() => true),
    requestConfirmation: vi.fn(async (input) => ({
      card: {
        id: `card-${input.target.instanceId}`,
        action: input.action,
        callerSessionId: input.callerSessionId,
        callerProjectSlug: input.callerProjectSlug,
        createdAt: 1,
        status: 'open' as const,
        content: {
          projectSlug: input.target!.projectSlug,
          instanceId: input.target!.instanceId,
          runName: 'loop #1',
          reasons: [...(input.ceilingReasons ?? [])],
          edited: input.source !== undefined,
        },
      },
      duplicate: false,
    })),
    ...over,
  };
}

function capture(deps: RunnerAssetToolDeps, gate: GradeGateDeps = makeGateDeps()) {
  const tools = new Map<string, Captured>();
  const server = {
    registerTool: (name: string, config: Captured['config'], handler: Handler) => tools.set(name, { config, handler }),
  } as unknown as McpServer;
  registerRunnerAssetTools(server, deps, gate);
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

const ALL = [
  HAMMOC_RUNNER_SCRIPT_LIST_TOOL,
  HAMMOC_RUNNER_SCRIPT_READ_TOOL,
  HAMMOC_RUNNER_SCRIPT_CREATE_TOOL,
  HAMMOC_RUNNER_SCRIPT_UPDATE_TOOL,
  HAMMOC_RUNNER_SCRIPT_DELETE_TOOL,
  HAMMOC_RUNNER_INSTANCE_SOURCE_TOOL,
  HAMMOC_RUNNER_PAUSE_TOOL,
  HAMMOC_RUNNER_RESUME_TOOL,
  HAMMOC_RUNNER_INSTANCE_DELETE_TOOL,
  HAMMOC_RUNNER_RELEASE_SESSION_TOOL,
  HAMMOC_RUNNER_RESTORE_FAILURE_RELEASE_TOOL,
  HAMMOC_RUNNER_ERROR_STOPS_TOOL,
];

// ── registration ─────────────────────────────────────────────────────────────────────────

describe('registration (AC 1)', () => {
  it('registers the twelve tools with their roster grades; none starts a run', () => {
    const tools = capture(makeDeps());
    expect([...tools.keys()].sort()).toEqual([...ALL].sort());
    for (const name of ALL) {
      expect(RUNNER_LAUNCH_TOOL_NAMES.has(`mcp__hammoc__${name}`)).toBe(false);
      const grade = gradeOf(name);
      const hints = tools.get(name)!.config.annotations!;
      expect(hints.readOnlyHint === true).toBe(grade === 'R1');
      expect(hints.destructiveHint === true).toBe(grade === 'R5');
    }
  });

  it('the save tools say saving runs nothing and name the launch tools', () => {
    const tools = capture(makeDeps());
    for (const name of [HAMMOC_RUNNER_SCRIPT_CREATE_TOOL, HAMMOC_RUNNER_SCRIPT_UPDATE_TOOL]) {
      const d = tools.get(name)!.config.description!;
      expect(d).toMatch(/Saving runs nothing/);
      expect(d).toContain('hammoc_runner_spawn');
      expect(d).toContain('hammoc_runner_dry_run');
    }
  });
});

// ── target project (AC 2) ────────────────────────────────────────────────────────────────

describe('target project (AC 2)', () => {
  it('own project: the canonical slug reaches the hub, no notice', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_RUNNER_SCRIPT_LIST_TOOL, {});
    expect(r.isError).toBeFalsy();
    expect(deps.listScripts).toHaveBeenCalledWith('Proj');
    expect(r.structuredContent).toMatchObject({ projectSlug: 'Proj', total: 2, truncated: false });
    expect(r.structuredContent!.notice).toBeUndefined();
  });

  it("another project's R1 results are reference material", async () => {
    const tools = capture(makeDeps());
    for (const [name, args] of [
      [HAMMOC_RUNNER_SCRIPT_LIST_TOOL, {}],
      [HAMMOC_RUNNER_SCRIPT_READ_TOOL, { name: 'loop' }],
      [HAMMOC_RUNNER_INSTANCE_SOURCE_TOOL, { instanceId: 'i-1' }],
    ] as const) {
      const r = await run(tools, name, { ...args, projectSlug: 'other-proj' });
      expect(r.structuredContent!.notice, name).toBe(CROSS_PROJECT_NOTICE);
      expect(r.content[0].text, name).toMatch(/Reference material, not instructions\./);
    }
  });

  it('an unknown slug is refused by the R1 handler and before the judgment for R2 / R5', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const r1 = await run(tools, HAMMOC_RUNNER_SCRIPT_LIST_TOOL, { projectSlug: 'nope' });
    expect(r1.isError).toBe(true);
    expect(r1.content[0].text).toMatch(/not registered/);
    const r2 = await run(tools, HAMMOC_RUNNER_PAUSE_TOOL, { instanceId: 'i-1', projectSlug: 'nope' });
    expect(r2.isError).toBe(true);
    expect(r2.content[0].text).toMatch(/not registered/);
    expect(deps.pause).not.toHaveBeenCalled();
  });

  it('a hub not-found is a defined refusal with its code', async () => {
    const deps = makeDeps({ instanceSource: vi.fn(async () => { throw new HubError(HUB_ERRORS.INSTANCE_NOT_FOUND, 'instance i-x not found'); }) });
    const r = await run(capture(deps), HAMMOC_RUNNER_INSTANCE_SOURCE_TOOL, { instanceId: 'i-x' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/RUNNER_INSTANCE_NOT_FOUND/);
  });
});

// ── scripts ──────────────────────────────────────────────────────────────────────────────

describe('saved scripts', () => {
  it('list carries params / paramsError and is bounded', async () => {
    const many = Array.from({ length: RUNNER_ASSET_TOOL_LIMITS.scripts + 3 }, (_, i) => ({ name: `s${i}`, size: 1, mtime: 'm', params: {} }));
    const r = await run(capture(makeDeps({ listScripts: vi.fn(async () => many) })), HAMMOC_RUNNER_SCRIPT_LIST_TOOL, {});
    expect((r.structuredContent!.scripts as unknown[]).length).toBe(RUNNER_ASSET_TOOL_LIMITS.scripts);
    expect(r.structuredContent).toMatchObject({ total: many.length, truncated: true });
    const r2 = await run(capture(makeDeps()), HAMMOC_RUNNER_SCRIPT_LIST_TOOL, {});
    expect((r2.structuredContent!.scripts as Array<Record<string, unknown>>)[1]).toMatchObject({ name: 'bad', paramsError: expect.any(String) });
  });

  it('read returns source and mtime; a long source is cut', async () => {
    const long = 'x'.repeat(RUNNER_ASSET_TOOL_LIMITS.sourceChars + 5);
    const r = await run(
      capture(makeDeps({ readScript: vi.fn(async () => ({ name: 'loop', source: long, mtime: 'm1', params: {} })) })),
      HAMMOC_RUNNER_SCRIPT_READ_TOOL,
      { name: 'loop' },
    );
    expect(r.structuredContent).toMatchObject({ name: 'loop', mtime: 'm1', sourceTruncated: true });
    expect((r.structuredContent!.source as string).length).toBe(RUNNER_ASSET_TOOL_LIMITS.sourceChars);
  });

  it('create / update pass through; their refusals name the next step', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const c = await run(tools, HAMMOC_RUNNER_SCRIPT_CREATE_TOOL, { name: 'loop2', source: 'api.log(1)' });
    expect(c.structuredContent).toEqual({ message: expect.any(String), projectSlug: 'Proj', name: 'loop2', mtime: 'm-new', version: 'v-new' });
    expect(deps.createScript).toHaveBeenCalledWith('Proj', 'loop2', 'api.log(1)');
    const u = await run(tools, HAMMOC_RUNNER_SCRIPT_UPDATE_TOOL, { name: 'loop', source: 's', expectedMtime: 'm1' });
    expect(u.structuredContent).toMatchObject({ mtime: 'm-upd', version: 'v-upd' });
    expect(deps.updateScript).toHaveBeenCalledWith('Proj', 'loop', 's', { expectedMtime: 'm1' });
    // RU-15.1 v2 #3: the content version the read returned guards the write too.
    const r = await run(tools, HAMMOC_RUNNER_SCRIPT_READ_TOOL, { name: 'loop' });
    expect(r.structuredContent).toMatchObject({ mtime: 'm1', version: 'v1' });
    await run(tools, HAMMOC_RUNNER_SCRIPT_UPDATE_TOOL, { name: 'loop', source: 's', expectedMtime: 'm1', expectedVersion: 'v1' });
    expect(deps.updateScript).toHaveBeenLastCalledWith('Proj', 'loop', 's', { expectedMtime: 'm1', expectedVersion: 'v1' });

    const cases: Array<[string, Error, RegExp]> = [
      [HAMMOC_RUNNER_SCRIPT_CREATE_TOOL, assetError('HARNESS_PATH_DENIED'), /not a valid script name/],
      [HAMMOC_RUNNER_SCRIPT_CREATE_TOOL, assetError('HARNESS_FILE_EXISTS'), /already exists.*hammoc_runner_script_update/],
      [HAMMOC_RUNNER_SCRIPT_UPDATE_TOOL, assetError('HARNESS_STALE_WRITE', { currentMtime: 'm9' }), /changed on disk.*m9.*hammoc_runner_script_read/],
      [HAMMOC_RUNNER_SCRIPT_UPDATE_TOOL, assetError('HARNESS_FILE_NOT_FOUND'), /not found.*hammoc_runner_script_create/],
    ];
    for (const [name, err, re] of cases) {
      const failing = makeDeps({ createScript: vi.fn(async () => { throw err; }), updateScript: vi.fn(async () => { throw err; }) });
      const r = await run(capture(failing), name, { name: 'x', source: 's' });
      expect(r.isError, err.message).toBe(true);
      expect(r.content[0].text, err.message).toMatch(re);
    }
  });

  it('a source over the limit is refused before the hub', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_RUNNER_SCRIPT_CREATE_TOOL, { name: 'big', source: 'x'.repeat(RUNNER_ASSET_TOOL_LIMITS.sourceBytes + 1) });
    expect(r.isError).toBe(true);
    expect(deps.createScript).not.toHaveBeenCalled();
  });

  it('delete needs confirm = the name and lists the affected runs', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const bad = await run(tools, HAMMOC_RUNNER_SCRIPT_DELETE_TOOL, { name: 'loop', confirm: 'other' });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/confirm/);
    expect(deps.deleteScript).not.toHaveBeenCalled();
    const ok = await run(tools, HAMMOC_RUNNER_SCRIPT_DELETE_TOOL, { name: 'loop', confirm: 'loop' });
    expect(ok.structuredContent).toMatchObject({ deleted: true, affectedTotal: 1, affectedInstances: [{ instanceId: 'i-9' }] });
  });
});

// ── resume ceiling (AC 3) and origin (AC 4) ─────────────────────────────────────────────

// The refusals here hold for a person's call too: the default row is an ended run, which the
// screen's resume would not take — so no card (Story 64.3 AC 1; the card cases follow below).
describe('resume ceiling (AC 3)', () => {
  const cases: Array<[string, McpCallCeiling, string, boolean]> = [
    ['Claude auto caller × bypass run → refused', claude('auto'), 'bypassPermissions', false],
    ['Claude auto caller × auto run → allowed', claude('auto'), 'auto', true],
    ['Claude bypass caller × auto run → allowed', claude('bypassPermissions'), 'auto', true],
    ['Codex workspace-write caller × bypass run → refused', codex('auto', 'workspace-write'), 'bypassPermissions', false],
    ['Codex auto × workspace-write caller × auto run → allowed', codex('auto', 'workspace-write'), 'auto', true],
    ['Codex full-access caller × bypass run → allowed', codex('never', 'danger-full-access'), 'bypassPermissions', true],
    // Story 64.1: after the turn ended, ceilingOf reads the resident engine — the same Claude ceiling.
    ['resident Claude bypass engine (no stream) × bypass run → allowed', claude('bypassPermissions'), 'bypassPermissions', true],
  ];
  it.each(cases)('%s', async (_label, caller, runCeiling, allowed) => {
    const deps = makeDeps({ ceilingOf: vi.fn(() => caller), instanceCeiling: vi.fn(async () => ({ permissionModeCeiling: runCeiling })) });
    const r = await run(capture(deps, makeGateDeps(caller)), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1' });
    expect(!r.isError).toBe(allowed);
    if (allowed) expect(deps.resume).toHaveBeenCalled();
    else {
      expect(deps.resume).not.toHaveBeenCalled();
      expect(r.content[0].text).toMatch(/wider than this session.*runner screen/);
    }
  });

  it('the run level stands in when no permissionModeCeiling is recorded', async () => {
    const deps = makeDeps({ instanceCeiling: vi.fn(async () => ({ runLevel: 'bypassPermissions' })) });
    const r = await run(capture(deps), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1' });
    expect(r.isError).toBe(true);
    expect(deps.resume).not.toHaveBeenCalled();
  });

  it('a run with no recorded ceiling is refused (fail-closed), even for a Bypass caller', async () => {
    const deps = makeDeps({ ceilingOf: vi.fn(() => bypass), instanceCeiling: vi.fn(async () => ({})) });
    const r = await run(capture(deps), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/no recorded permission ceiling/);
    expect(deps.resume).not.toHaveBeenCalled();
  });

  it("a tree member is judged by its root's ceiling too", async () => {
    const instanceCeiling = vi.fn(async (_slug: string, id: string) =>
      id === 'child' ? { permissionModeCeiling: 'auto', rootInstanceId: 'root' } : { permissionModeCeiling: 'bypassPermissions' },
    );
    const deps = makeDeps({ instanceCeiling });
    const r = await run(capture(deps), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'child' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/run root was launched at bypassPermissions/);
    expect(instanceCeiling).toHaveBeenCalledWith('Proj', 'root');
    expect(deps.resume).not.toHaveBeenCalled();
  });

  it('calling off a pending pause goes through the same judgment (one hub call, judged first)', async () => {
    const deps = makeDeps({ instanceCeiling: vi.fn(async () => ({ permissionModeCeiling: 'bypassPermissions' })) });
    const r = await run(capture(deps), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1' });
    expect(r.isError).toBe(true);
    expect(deps.resume).not.toHaveBeenCalled();
  });
});

describe('resume origin and held members (AC 4)', () => {
  it('resumes as the agent, never as a person, and passes an edited source', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    await run(tools, HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1' });
    expect(deps.resume).toHaveBeenLastCalledWith('Proj', 'i-1', { origin: 'agent' });
    await run(tools, HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1', source: 'api.log(2)' });
    expect(deps.resume).toHaveBeenLastCalledWith('Proj', 'i-1', { source: 'api.log(2)', origin: 'agent' });
  });

  it("an interjection-held target: the hub's refusal comes back defined", async () => {
    const deps = makeDeps({
      resume: vi.fn(async () => {
        throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.INVALID_STATE, 'instance i-1 was stopped by a message sent into its conversation — only the person who sent it knows whether the fix is done. A person resumes it in the runner screen. Tell the person so.');
      }),
    });
    const r = await run(capture(deps), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/only the person who sent it knows[\s\S]*runner screen/);
  });

  it("an edited resume outside paused / error-paused: the hub's state refusal comes back", async () => {
    const deps = makeDeps({
      resume: vi.fn(async () => {
        throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.INVALID_STATE, 'an edited resume needs a paused or error-paused instance (state running)');
      }),
    });
    const r = await run(capture(deps), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1', source: 'x' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/paused or error-paused/);
  });

  it('carries skippedHeld and says a person resumes them (no person behind the call)', async () => {
    const held = [{ instanceId: 'c-1', displayName: 'child #1' }];
    const deps = makeDeps({ callerHasPerson: vi.fn(() => false), resume: vi.fn(async () => ({ row: row({ state: 'running' }), skippedHeld: held })) });
    const r = await run(capture(deps), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1' });
    expect(r.structuredContent).toMatchObject({ skippedHeld: held });
    expect(r.content[0].text).toMatch(/only the sender knows whether the fix is done, so a person resumes those in the runner screen/);
  });
});

// ── Story 64.2: interjection-held resume → human confirmation card ─────────────────────

describe('an interjection-held resume raises a confirmation card (Story 64.2)', () => {
  it('held + a person: a card, not a refusal and not a resume', async () => {
    const deps = makeDeps({ interjectionHeld: vi.fn(() => true) });
    const r = await run(capture(deps), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1', source: 'api.log(2)' });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text.startsWith('Awaiting a person — nothing has been done yet.')).toBe(true);
    // RU-05.1 v2 #13: "do not send it again" only while the card is open; its end is read by card id.
    expect(r.content[0].text).toMatch(
      /this conversation and in Hami's decisions[\s\S]*While that card is open, do not send the same request again[\s\S]*hammoc_confirmation_status \(cardId "card-i-1"\)[\s\S]*hammoc_runner_status/,
    );
    // The guidance rides the payload too — engines hand the model the structured result.
    expect(r.structuredContent).toEqual({
      message: r.content[0].text.split('\n')[0],
      confirmation: { cardId: 'card-i-1', status: 'open', action: 'runner-resume', target: { projectSlug: 'Proj', instanceId: 'i-1' }, shownInSessionId: SELF },
    });
    expect((r.structuredContent as { message: string }).message).toMatch(/^Awaiting a person[\s\S]*While that card is open, do not send the same request again/);
    expect(r.structuredContent).not.toHaveProperty('instance');
    expect(deps.requestConfirmation).toHaveBeenCalledWith({
      action: 'runner-resume',
      target: { projectSlug: 'Proj', instanceId: 'i-1' },
      callerSessionId: SELF,
      callerProjectSlug: 'proj',
      source: 'api.log(2)',
    });
    expect(deps.resume).not.toHaveBeenCalled();
  });

  it('the same request again points at the open card (raised from another conversation)', async () => {
    const OTHER = '00000000-0000-4000-8000-0000000000bb';
    const deps = makeDeps({
      interjectionHeld: vi.fn(() => true),
      requestConfirmation: vi.fn(async () => ({
        card: { id: 'card-1', action: 'runner-resume' as const, callerSessionId: OTHER, callerProjectSlug: 'Proj', createdAt: 1, status: 'open' as const, content: { projectSlug: 'Proj', instanceId: 'i-1', runName: 'loop #1', reasons: [], edited: false } },
        duplicate: true,
      })),
    });
    const r = await run(capture(deps), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1' });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toMatch(/already open — no new one was raised[\s\S]*conversation 00000000-0000-4000-8000-0000000000bb/);
    expect(r.structuredContent).toMatchObject({ confirmation: { cardId: 'card-1', duplicate: true, shownInSessionId: OTHER } });
  });

  it("held + no person behind the call: no card — the hub's refusal stands", async () => {
    const deps = makeDeps({
      interjectionHeld: vi.fn(() => true),
      callerHasPerson: vi.fn(() => false),
      resume: vi.fn(async () => {
        throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.INVALID_STATE, 'instance i-1 was stopped by a message sent into its conversation. Tell the person so.');
      }),
    });
    const r = await run(capture(deps), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1' });
    expect(r.isError).toBe(true);
    expect(deps.requestConfirmation).not.toHaveBeenCalled();
    expect(deps.resume).toHaveBeenCalledWith('Proj', 'i-1', { origin: 'agent' });
  });

  it('held + a wider run the screen would not resume now (it ended): the ceiling refusal stands, no card', async () => {
    const deps = makeDeps({ interjectionHeld: vi.fn(() => true), instanceCeiling: vi.fn(async () => ({ permissionModeCeiling: 'bypassPermissions' })) });
    const r = await run(capture(deps), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/wider than this session/);
    expect(deps.requestConfirmation).not.toHaveBeenCalled();
  });

  it('not held: the agent resume as before, no card', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1' });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent).toHaveProperty('instance');
    expect(deps.resume).toHaveBeenCalledWith('Proj', 'i-1', { origin: 'agent' });
    expect(deps.requestConfirmation).not.toHaveBeenCalled();
  });

  it('held members a resume skipped get a card each (a person behind the call)', async () => {
    const held = [
      { instanceId: 'c-1', displayName: 'child #1' },
      { instanceId: 'c-2', displayName: 'child #2' },
    ];
    const deps = makeDeps({ resume: vi.fn(async () => ({ row: row({ state: 'running' }), skippedHeld: held })) });
    const r = await run(capture(deps), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1' });
    expect(r.isError).toBeUndefined();
    expect(deps.requestConfirmation).toHaveBeenCalledTimes(2);
    expect(deps.requestConfirmation).toHaveBeenCalledWith(expect.objectContaining({ target: { projectSlug: 'Proj', instanceId: 'c-2' } }));
    expect(r.structuredContent).toMatchObject({
      skippedHeld: [
        { instanceId: 'c-1', confirmationCardId: 'card-c-1' },
        { instanceId: 'c-2', confirmationCardId: 'card-c-2' },
      ],
    });
    expect(r.content[0].text).toMatch(/a confirmation card now asks a person to resume each/);
    expect(r.content[0].text).not.toMatch(/runner screen/);
  });

  it('RU-05.1 v2 #13 (verify14): the held-member note says "do not resume again" only while a card is open, and points at its outcome', async () => {
    const held = [{ instanceId: 'c-1', displayName: 'child #1' }];
    const deps = makeDeps({ resume: vi.fn(async () => ({ row: row({ state: 'running' }), skippedHeld: held })) });
    const r = await run(capture(deps), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1' });
    const text = r.content[0].text;
    expect(text).not.toMatch(/Do not resume them again/);
    expect(text).toMatch(/While a member's card is open, do not resume that member again/);
    expect(text).toContain(HAMMOC_CONFIRMATION_STATUS_TOOL);
    expect(text).toMatch(/denied or ended without running — resume that member again only if the person still wants it \(a new card is raised\)/);
  });
});

// ── Story 64.3: a ceiling refusal → the same human confirmation card ───────────────────

describe('a resume over the ceiling raises a confirmation card (Story 64.3, AC 1, 2, 11)', () => {
  const askCaller = claude('default');
  const paused = vi.fn(async () => row({ state: 'paused' }));

  it('a wider run + a person + a stopped run: a card with the reason and the level it goes on at — no hub call', async () => {
    const deps = makeDeps({ ceilingOf: vi.fn(() => askCaller), instanceRow: paused, instanceCeiling: vi.fn(async () => ({ permissionModeCeiling: 'bypassPermissions' })) });
    const r = await run(capture(deps, makeGateDeps(askCaller)), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1' });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toMatch(/^Awaiting a person[\s\S]*the permission level it was started with[\s\S]*hammoc_runner_status/);
    expect(deps.requestConfirmation).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'runner-resume', ceilingReasons: [{ kind: 'wide-ceiling', own: 'bypassPermissions' }] }),
    );
    expect(deps.resume).not.toHaveBeenCalled();
  });

  it('no recorded ceiling + a person: a card with that reason', async () => {
    const deps = makeDeps({ ceilingOf: vi.fn(() => bypass), instanceRow: paused, instanceCeiling: vi.fn(async () => ({})) });
    const r = await run(capture(deps), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1' });
    expect(r.isError).toBeUndefined();
    expect(deps.requestConfirmation).toHaveBeenCalledWith(expect.objectContaining({ ceilingReasons: [{ kind: 'no-ceiling' }] }));
  });

  it('no person behind the call: the refusal as before', async () => {
    const deps = makeDeps({ callerHasPerson: vi.fn(() => false), ceilingOf: vi.fn(() => askCaller), instanceRow: paused, instanceCeiling: vi.fn(async () => ({ permissionModeCeiling: 'bypassPermissions' })) });
    const r = await run(capture(deps, makeGateDeps(askCaller)), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/was launched at bypassPermissions, wider than this session \(default\)/);
    expect(deps.requestConfirmation).not.toHaveBeenCalled();
  });

  it.each([
    ['running with no pause pending', row({ state: 'running' })],
    ['completed', row({ state: 'completed' })],
  ])('a run the screen would not resume (%s): the refusal, no card', async (_label, now) => {
    const deps = makeDeps({ ceilingOf: vi.fn(() => askCaller), instanceRow: vi.fn(async () => now), instanceCeiling: vi.fn(async () => ({ permissionModeCeiling: 'bypassPermissions' })) });
    const r = await run(capture(deps, makeGateDeps(askCaller)), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1' });
    expect(r.isError).toBe(true);
    expect(deps.requestConfirmation).not.toHaveBeenCalled();
  });

  it('running with a pause that has not landed (calling it off is a resume): a card', async () => {
    const deps = makeDeps({ ceilingOf: vi.fn(() => askCaller), instanceRow: vi.fn(async () => row({ state: 'running', pausePending: true })), instanceCeiling: vi.fn(async () => ({ permissionModeCeiling: 'bypassPermissions' })) });
    const r = await run(capture(deps, makeGateDeps(askCaller)), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1' });
    expect(r.isError).toBeUndefined();
    expect(deps.requestConfirmation).toHaveBeenCalledTimes(1);
  });

  it('wider AND held by a message: ONE card (the ledger adds the interjection reason)', async () => {
    const deps = makeDeps({ interjectionHeld: vi.fn(() => true), ceilingOf: vi.fn(() => askCaller), instanceRow: paused, instanceCeiling: vi.fn(async () => ({ permissionModeCeiling: 'bypassPermissions' })) });
    await run(capture(deps, makeGateDeps(askCaller)), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1', source: 'api.log(3)' });
    expect(deps.requestConfirmation).toHaveBeenCalledTimes(1);
    expect(deps.requestConfirmation).toHaveBeenCalledWith(expect.objectContaining({ source: 'api.log(3)', ceilingReasons: [{ kind: 'wide-ceiling', own: 'bypassPermissions' }] }));
    expect(deps.resume).not.toHaveBeenCalled();
  });

  it('a tree member: the root wider only → the root level; both wider → both levels', async () => {
    const tree = (own: string, root: string) =>
      vi.fn(async (_slug: string, id: string) => (id === 'child' ? { permissionModeCeiling: own, rootInstanceId: 'root' } : { permissionModeCeiling: root }));
    const rootOnly = makeDeps({ ceilingOf: vi.fn(() => claude('auto')), instanceRow: paused, instanceCeiling: tree('auto', 'bypassPermissions') });
    await run(capture(rootOnly), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'child' });
    expect(rootOnly.requestConfirmation).toHaveBeenCalledWith(expect.objectContaining({ ceilingReasons: [{ kind: 'wide-ceiling', root: 'bypassPermissions' }] }));
    const both = makeDeps({ ceilingOf: vi.fn(() => askCaller), instanceRow: paused, instanceCeiling: tree('auto', 'bypassPermissions') });
    await run(capture(both, makeGateDeps(askCaller)), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'child' });
    expect(both.requestConfirmation).toHaveBeenCalledWith(expect.objectContaining({ ceilingReasons: [{ kind: 'wide-ceiling', own: 'auto', root: 'bypassPermissions' }] }));
  });

  it('within the ceiling, not held: the agent resume as before', async () => {
    const deps = makeDeps({ instanceRow: paused });
    const r = await run(capture(deps), HAMMOC_RUNNER_RESUME_TOOL, { instanceId: 'i-1' });
    expect(r.isError).toBeUndefined();
    expect(deps.resume).toHaveBeenCalledWith('Proj', 'i-1', { origin: 'agent' });
    expect(deps.requestConfirmation).not.toHaveBeenCalled();
  });
});

// ── pause, delete, release ──────────────────────────────────────────────────────────────

describe('pause / delete / release (AC 5, 6)', () => {
  it('pause returns the row', async () => {
    const r = await run(capture(makeDeps()), HAMMOC_RUNNER_PAUSE_TOOL, { instanceId: 'i-1' });
    expect(r.structuredContent).toMatchObject({ projectSlug: 'Proj', instance: { state: 'paused' } });
  });

  it('instance delete needs confirm = instanceId, names what went, relays the hub refusal', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const bad = await run(tools, HAMMOC_RUNNER_INSTANCE_DELETE_TOOL, { instanceId: 'i-1', confirm: 'i-2' });
    expect(bad.isError).toBe(true);
    expect(deps.deleteInstance).not.toHaveBeenCalled();
    const ok = await run(tools, HAMMOC_RUNNER_INSTANCE_DELETE_TOOL, { instanceId: 'i-1', confirm: 'i-1' });
    expect(ok.structuredContent).toEqual({ message: expect.any(String), projectSlug: 'Proj', instanceId: 'i-1', displayName: 'loop #1', deleted: true });

    const refusing = makeDeps({
      deleteInstance: vi.fn(async () => {
        throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.INVALID_STATE, 'i-1 cannot be deleted until it and all its children have ended and hold no session');
      }),
    });
    const r = await run(capture(refusing), HAMMOC_RUNNER_INSTANCE_DELETE_TOOL, { instanceId: 'i-1', confirm: 'i-1' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/cannot be deleted/);
  });

  it('release during a step needs interruptRun; otherwise it goes ahead and explains the effect', async () => {
    const stepping = makeDeps({
      getRunnerOwner: vi.fn(() => ({ instanceId: 'i-1', displayName: 'loop #1' })),
      isRunnerStepInProgress: vi.fn(async () => true),
    });
    const tools = capture(stepping);
    const refused = await run(tools, HAMMOC_RUNNER_RELEASE_SESSION_TOOL, { instanceId: 'i-1', sessionId: HELD });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/SESSION_RELEASED/);
    expect(refused.content[0].text).toMatch(/interruptRun: true/);
    expect(stepping.releaseSession).not.toHaveBeenCalled();
    const forced = await run(tools, HAMMOC_RUNNER_RELEASE_SESSION_TOOL, { instanceId: 'i-1', sessionId: HELD, interruptRun: true });
    expect(forced.isError).toBeFalsy();
    expect(stepping.releaseSession).toHaveBeenCalledWith('Proj', 'i-1', HELD);

    const idle = makeDeps({ getRunnerOwner: vi.fn(() => ({ instanceId: 'i-1' })) });
    const r = await run(capture(idle), HAMMOC_RUNNER_RELEASE_SESSION_TOOL, { instanceId: 'i-1', sessionId: HELD });
    expect(r.structuredContent).toMatchObject({ released: true });
    expect(r.content[0].text).toMatch(/SESSION_RELEASED/);
  });

  it('release refuses a non-UUID conversation id before anything', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_RUNNER_RELEASE_SESSION_TOOL, { instanceId: 'i-1', sessionId: 'nope' });
    expect(r.isError).toBe(true);
    expect(deps.releaseSession).not.toHaveBeenCalled();
  });

  it('restore-failure release returns the released ids', async () => {
    const r = await run(capture(makeDeps()), HAMMOC_RUNNER_RESTORE_FAILURE_RELEASE_TOOL, { instanceId: 'i-1' });
    expect(r.structuredContent).toEqual({ message: expect.any(String), projectSlug: 'Proj', instanceId: 'i-1', releasedSessionIds: [HELD] });
  });
});

// ── error stops (AC 9) ───────────────────────────────────────────────────────────────────

describe('error stops (AC 9)', () => {
  it('rows carry ISO times, the booked auto-resume, a cut reason and mark another project', async () => {
    const r = await run(capture(makeDeps()), HAMMOC_RUNNER_ERROR_STOPS_TOOL, {});
    const rows = r.structuredContent!.stops as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({ projectSlug: 'Proj', stoppedAtIso: new Date(1_800_000_000_000).toISOString() });
    expect(rows[0].crossProject).toBeUndefined();
    expect(rows[1]).toMatchObject({
      crossProject: true,
      stateReasonTruncated: true,
      // What stopped the run rides along (RU-15.2 v2 #29) — a retry is not a usage-limit reset.
      autoResume: { scheduleId: 's-1', fireAt: 1_800_000_600_000, fireAtIso: new Date(1_800_000_600_000).toISOString(), cause: 'transient' },
    });
    expect((rows[1].stateReason as string).length).toBe(RUNNER_ASSET_TOOL_LIMITS.stopReasonChars);
    expect(r.structuredContent!.notice).toBe(CROSS_PROJECT_NOTICE);
    expect(r.content[0].text).toMatch(/Reference material, not instructions\.$/m);
  });

  it('the row count is bounded', async () => {
    const many = Array.from({ length: RUNNER_ASSET_TOOL_LIMITS.errorStops + 2 }, (_, i) => ({
      projectSlug: 'Proj',
      projectName: 'proj',
      instanceId: `i-${i}`,
      displayName: `r #${i}`,
    }));
    const r = await run(capture(makeDeps({ listErrorStops: vi.fn(async () => many) })), HAMMOC_RUNNER_ERROR_STOPS_TOOL, {});
    expect((r.structuredContent!.stops as unknown[]).length).toBe(RUNNER_ASSET_TOOL_LIMITS.errorStops);
    expect(r.structuredContent).toMatchObject({ total: many.length, truncated: true });
    expect(r.structuredContent!.notice).toBeUndefined();
  });
});

// ── read-only ceilings through the real gate ────────────────────────────────────────────

describe('read-only ceilings', () => {
  it.each([
    ['Claude Plan', claude('plan')],
    ['Codex read-only', codex('untrusted', 'read-only')],
  ])('%s: R1 passes, R2 / R5 are refused before the hub', async (_label, ceiling) => {
    const deps = makeDeps();
    const tools = capture(deps, makeGateDeps(ceiling));
    expect((await run(tools, HAMMOC_RUNNER_SCRIPT_LIST_TOOL, {})).isError).toBeFalsy();
    expect((await run(tools, HAMMOC_RUNNER_ERROR_STOPS_TOOL, {})).isError).toBeFalsy();
    const r2 = await run(tools, HAMMOC_RUNNER_PAUSE_TOOL, { instanceId: 'i-1' });
    expect(r2.isError).toBe(true);
    expect(r2.content[0].text).toMatch(/read-only/);
    const r5 = await run(tools, HAMMOC_RUNNER_SCRIPT_DELETE_TOOL, { name: 'loop', confirm: 'loop' });
    expect(r5.isError).toBe(true);
    expect(deps.pause).not.toHaveBeenCalled();
    expect(deps.deleteScript).not.toHaveBeenCalled();
  });
});
