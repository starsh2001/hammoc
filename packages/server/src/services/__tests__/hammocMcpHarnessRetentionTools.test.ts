/**
 * Story 61.15: unit coverage for the transcript retention tools (Claude Code's user-scope
 * `cleanupPeriodDays`) via injected fake deps — registration and grades, the effective value
 * (local > project > user > default, a broken user file = no cleanup), the R5 change's
 * `confirm` restating the new value, the global target (Codex needs danger-full-access, no
 * Bypass needed), read-only ceilings, the read-before-write (broken file refused, the read
 * mtime passed on), the result's previous value / `shortened` / overrides, and the error lines.
 */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { HarnessTranscriptRetentionResponse } from '@hammoc/shared';
import type { GradeGateDeps, GradedToolSpec } from '../hammocMcpGradeGate.js';
import { CROSS_PROJECT_NOTICE, RUNNER_LAUNCH_TOOL_NAMES, classifyHammocMcpTool, deferredResultOf, gradeOf } from '../../utils/mcpToolPolicy.js';
import type { GradeTarget, McpCallCeiling } from '../../utils/mcpGradePolicy.js';

// The gate's specs, so a test can read a tool's declared `target` (see hammocMcpHarnessCodeTools.test.ts).
vi.mock('../../handlers/websocket.js', () => ({ getActiveStreamMetaByProject: () => [], getSessionCeiling: () => undefined, getSessionPermissionMode: () => undefined }));
vi.mock('../dashboardService.js', () => ({ countRunningRunnerTrees: () => 0, runningRunnerTrees: () => [] }));
const specs = vi.hoisted(() => new Map<string, { target: (input: never, caller: never) => unknown }>());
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
  HAMMOC_HARNESS_TRANSCRIPT_RETENTION_READ_TOOL as READ,
  HAMMOC_HARNESS_TRANSCRIPT_RETENTION_SET_TOOL as SET,
  effectiveRetention,
  registerHarnessReadTools,
  type HarnessToolDeps,
} from '../hammocMcpHarnessTools.js';
import { registerHarnessWriteTools } from '../hammocMcpHarnessWriteTools.js';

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
const planCeiling: McpCallCeiling = { provider: 'claude', mode: 'plan', codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } };
const codexReadOnly: McpCallCeiling = { provider: 'codex', mode: 'auto', codex: { approvalPolicy: 'never', sandboxPolicy: 'read-only' } };

function makeGateDeps(ceiling: McpCallCeiling = autoClaude): GradeGateDeps {
  return {
    gradeOf,
    isReadTool: (name) => classifyHammocMcpTool(name) === 'read',
    isRunLaunchTool: (name) => RUNNER_LAUNCH_TOOL_NAMES.has(name),
    ceilingOf: () => ceiling,
    runningTurnSessions: () => [],
    runningRunnerTrees: () => [],
    getSessionPermissionMode: () => 'auto',
    takeRunLevelGrant: () => undefined,
  };
}

const PROJECTS: Record<string, { projectSlug: string; originalPath: string; isRepresentativeResidence?: boolean }> = {
  proj: { projectSlug: 'proj', originalPath: '/abs/proj' },
  other: { projectSlug: 'other', originalPath: '/abs/other' },
  hami: { projectSlug: 'hami', originalPath: '/abs/hami', isRepresentativeResidence: true },
};

function harnessError(code: string, extras: Record<string, unknown> = {}) {
  return Object.assign(new Error(code), { code, ...extras });
}

/** Fake deps: only what the retention tools reach (the other harness tools are registered but not called). */
function makeDeps(state: Partial<HarnessTranscriptRetentionResponse> = {}) {
  const current: HarnessTranscriptRetentionResponse = { mtime: 'm1', userFileInvalid: false, overrides: [], ...state };
  const deps = {
    resolveProjectBySlug: vi.fn(async (slug: string) => (PROJECTS[slug] ?? null) as never),
    canonicalProjectSlug: vi.fn(async (slug: string) => slug),
    isRelocating: vi.fn(async () => false),
    transcriptRetention: {
      get: vi.fn(async () => current),
      update: vi.fn(async () => ({ success: true as const, mtime: 'm2' })),
    },
  };
  return deps as typeof deps & HarnessToolDeps;
}

function capture(deps: HarnessToolDeps, gate: GradeGateDeps = makeGateDeps()) {
  const tools = new Map<string, Captured>();
  const server = {
    registerTool: (name: string, config: Captured['config'], handler: Handler) => tools.set(name, { config, handler }),
  } as unknown as McpServer;
  registerHarnessReadTools(server, deps, gate);
  registerHarnessWriteTools(server, deps, gate);
  return tools;
}

const CTX = { sessionId: '00000000-0000-4000-8000-000000000001', projectSlug: 'proj', projectPath: '/abs/proj' };
const HAMI_CTX = { sessionId: '00000000-0000-4000-8000-000000000002', projectSlug: 'hami', projectPath: '/abs/hami' };
const extraFor = (ctx: Record<string, unknown>) => ({ authInfo: { extra: { hammoc: ctx } } });
const text = (r: Res) => r.content[0]?.text ?? '';
const payload = (r: Res) => r.structuredContent ?? JSON.parse(r.content[r.content.length - 1].text);

async function run(deps: HarnessToolDeps, name: string, args: Record<string, unknown>, ceiling: McpCallCeiling = autoClaude, ctx: Record<string, unknown> = CTX) {
  return capture(deps, makeGateDeps(ceiling)).get(name)!.handler(args, extraFor(ctx));
}

async function targetOf(name: string, args: Record<string, unknown>): Promise<GradeTarget> {
  capture(makeDeps());
  return (await specs.get(name)!.target(args as never, CTX as never)) as GradeTarget;
}

const schemaOf = (name: string) => z.object(capture(makeDeps()).get(name)!.config.inputSchema!);

// ── registration ─────────────────────────────────────────────────────────────────────────

describe('registration (AC 1)', () => {
  it('registers the read (R1, readOnlyHint) and the change (R5, destructiveHint, required confirm)', () => {
    const tools = capture(makeDeps());
    expect(gradeOf(READ)).toBe('R1');
    expect(gradeOf(SET)).toBe('R5');
    expect(tools.get(READ)!.config.annotations?.readOnlyHint).toBe(true);
    expect(tools.get(SET)!.config.annotations?.destructiveHint).toBe(true);
    expect(tools.get(SET)!.config.annotations?.readOnlyHint).toBeUndefined();
    expect(schemaOf(SET).safeParse({ days: 14 }).success).toBe(false); // confirm is required
    expect(Object.keys(tools.get(READ)!.config.inputSchema!)).toEqual(['projectSlug']);
  });

  it('the descriptions name the settings key, the engine-start deletion, the confirm form, cleanup across projects, the residence and Codex', () => {
    const tools = capture(makeDeps());
    for (const name of [READ, SET]) {
      const d = tools.get(name)!.config.description!;
      expect(d, name).toMatch(/cleanupPeriodDays/);
      expect(d, name).toMatch(/~\/\.claude\/settings\.json/);
      expect(d, name).toMatch(/engine start/);
      expect(d, name).toMatch(/not limited to one project/);
      expect(d, name).toMatch(/residence/);
      expect(d, name).toMatch(/Codex/);
    }
    expect(tools.get(SET)!.config.description).toMatch(/"14".*"default"/);
  });
});

// ── read ─────────────────────────────────────────────────────────────────────────────────

describe('read (AC 2)', () => {
  it('effective value: local > project > user > default', () => {
    const base = { mtime: 'm', userFileInvalid: false };
    expect(effectiveRetention({ ...base, overrides: [] })).toEqual({ effectiveDays: 30, effectiveSource: 'default' });
    expect(effectiveRetention({ ...base, userDays: 90, overrides: [] })).toEqual({ effectiveDays: 90, effectiveSource: 'user' });
    expect(effectiveRetention({ ...base, userDays: 90, overrides: [{ target: 'project', days: 60 }] })).toEqual({ effectiveDays: 60, effectiveSource: 'project' });
    expect(
      effectiveRetention({ ...base, userDays: 90, overrides: [{ target: 'local', days: 7 }, { target: 'project', days: 60 }] }),
    ).toEqual({ effectiveDays: 7, effectiveSource: 'local' });
  });

  it('a broken user file: no cleanup (null) unless a project value applies', () => {
    expect(effectiveRetention({ mtime: 'm', userFileInvalid: true, overrides: [] })).toEqual({ effectiveDays: null, effectiveSource: 'user-file-invalid' });
    expect(effectiveRetention({ mtime: 'm', userFileInvalid: true, overrides: [{ target: 'project', days: 60 }] })).toEqual({ effectiveDays: 60, effectiveSource: 'project' });
  });

  it("relays the service result with the default and the effective value for the caller's project", async () => {
    const deps = makeDeps({ userDays: 365, overrides: [{ target: 'project', days: 60 }] });
    const r = await run(deps, READ, {});
    expect(r.isError).toBeFalsy();
    expect(deps.transcriptRetention.get).toHaveBeenCalledWith('proj');
    expect(payload(r)).toMatchObject({ projectSlug: 'proj', userDays: 365, mtime: 'm1', userFileInvalid: false, defaultDays: 30, effectiveDays: 60, effectiveSource: 'project', overrides: [{ target: 'project', days: 60 }] });
    expect(payload(r).notice).toBeUndefined();
    expect(text(r)).toMatch(/60 days \(the project settings file\)/);
  });

  it('a broken user file reads as "not cleaned up"; with a project value the assumption is named', async () => {
    const r = await run(makeDeps({ userFileInvalid: true }), READ, {});
    expect(payload(r)).toMatchObject({ userFileInvalid: true, effectiveDays: null, effectiveSource: 'user-file-invalid' });
    expect(text(r)).toMatch(/not cleaned up/);
    const withProject = await run(makeDeps({ userFileInvalid: true, overrides: [{ target: 'local', days: 5 }] }), READ, {});
    expect(payload(withProject)).toMatchObject({ effectiveDays: 5, effectiveSource: 'local' });
    expect(text(withProject)).toMatch(/not verified/);
  });

  it("another project's result carries the non-directive notice; the residence and unknown projects are refused", async () => {
    const deps = makeDeps();
    const r = await run(deps, READ, { projectSlug: 'other' });
    expect(payload(r).notice).toBe(CROSS_PROJECT_NOTICE);
    expect(deps.transcriptRetention.get).toHaveBeenCalledWith('other');
    for (const [args, ctx] of [[{ projectSlug: 'hami' }, CTX], [{}, HAMI_CTX], [{ projectSlug: 'nope' }, CTX]] as const) {
      const refused = await run(deps, READ, args, autoClaude, ctx);
      expect(refused.isError).toBe(true);
      expect(text(refused)).toMatch(/hammoc_project_list/);
    }
    expect(deps.transcriptRetention.get).toHaveBeenCalledTimes(1);
  });

  it('passes under Plan and Codex read-only ceilings; a service error is a defined line', async () => {
    for (const ceiling of [planCeiling, codexReadOnly]) expect((await run(makeDeps(), READ, {}, ceiling)).isError).toBeFalsy();
    const deps = makeDeps();
    deps.transcriptRetention.get.mockRejectedValueOnce(harnessError('HARNESS_ROOT_MISSING'));
    const r = await run(deps, READ, {});
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/^Could not read the transcript retention: the project folder could not be resolved/);
  });
});

// ── change ───────────────────────────────────────────────────────────────────────────────

describe('change — target, confirm and ceilings (AC 3, 8)', () => {
  it('declares a global target whose confirm restates the new value ("14" / "default")', async () => {
    expect(await targetOf(SET, { days: 14, confirm: '14' })).toEqual({ global: true, confirm: '14' });
    expect(await targetOf(SET, { days: null, confirm: 'default' })).toEqual({ global: true, confirm: 'default' });
  });

  it('refuses a missing / mismatched confirm without calling the service', async () => {
    expect(schemaOf(SET).safeParse({ days: 14, confirm: 14 }).success).toBe(false); // a number is not the restated string
    const deps = makeDeps();
    for (const args of [{ days: 14, confirm: 14 }, { days: 14, confirm: '15' }, { days: null, confirm: '30' }, { days: 14 }]) {
      const r = await run(deps, SET, args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(text(r)).toMatch(/`confirm` must restate/);
    }
    expect(deps.transcriptRetention.get).not.toHaveBeenCalled();
    expect(deps.transcriptRetention.update).not.toHaveBeenCalled();
  });

  it('Auto / Ask Claude and Codex danger-full-access pass (no Bypass needed); Plan, Codex read-only and workspace-write are refused', async () => {
    for (const ceiling of [autoClaude, askClaude, codexFullReview, bypass]) {
      const deps = makeDeps();
      const r = await run(deps, SET, { days: 365, confirm: '365' }, ceiling);
      expect(r.isError, ceiling.mode + ceiling.provider).toBeFalsy();
      expect(deps.transcriptRetention.update).toHaveBeenCalledTimes(1);
    }
    for (const [ceiling, re] of [[planCeiling, /read-only/], [codexReadOnly, /read-only/], [codexWorkspace, /danger-full-access/]] as const) {
      const deps = makeDeps();
      const r = await run(deps, SET, { days: 365, confirm: '365' }, ceiling);
      expect(r.isError).toBe(true);
      expect(text(r)).toMatch(re);
      expect(deps.transcriptRetention.update).not.toHaveBeenCalled();
    }
  });

  it('refuses a project being relocated, the residence and an unknown project before the judgment', async () => {
    const deps = makeDeps();
    deps.isRelocating.mockResolvedValueOnce(true);
    expect(text(await run(deps, SET, { days: 365, confirm: '365' }))).toMatch(/being relocated/);
    expect(text(await run(deps, SET, { days: 365, confirm: '365' }, autoClaude, HAMI_CTX))).toMatch(/hammoc_project_list/);
    expect(text(await run(deps, SET, { days: 365, confirm: '365', projectSlug: 'nope' }))).toMatch(/hammoc_project_list/);
    expect(deps.transcriptRetention.update).not.toHaveBeenCalled();
    // The residence names a listed project.
    expect((await run(deps, SET, { days: 365, confirm: '365', projectSlug: 'proj' }, autoClaude, HAMI_CTX)).isError).toBeFalsy();
  });

  it('days is checked by the route schema: 0, 36501 and fractions refused; 1, 36500 and null accepted', () => {
    const schema = schemaOf(SET);
    for (const days of [0, 36501, 1.5, '30']) expect(schema.safeParse({ days, confirm: String(days) }).success, String(days)).toBe(false);
    for (const days of [1, 36500]) expect(schema.safeParse({ days, confirm: String(days) }).success).toBe(true);
    expect(schema.safeParse({ days: null, confirm: 'default' }).success).toBe(true);
  });
});

describe('change — the screen path and its result (AC 4, 5)', () => {
  it('reads first and passes the read mtime when expectedMtime is omitted; a given one is passed as is', async () => {
    const deps = makeDeps({ userDays: 30, mtime: 'read-mtime' });
    await run(deps, SET, { days: 90, confirm: '90' });
    expect(deps.transcriptRetention.update).toHaveBeenCalledWith({ days: 90, expectedMtime: 'read-mtime' }, 'proj');
    await run(deps, SET, { days: 90, confirm: '90', expectedMtime: 'given' });
    expect(deps.transcriptRetention.update).toHaveBeenLastCalledWith({ days: 90, expectedMtime: 'given' }, 'proj');
    // No file yet: the empty mtime is the base (the service compares it with its own '').
    const fresh = makeDeps({ mtime: '' });
    await run(fresh, SET, { days: 90, confirm: '90' });
    expect(fresh.transcriptRetention.update).toHaveBeenCalledWith({ days: 90, expectedMtime: '' }, 'proj');
  });

  // RU-15.1 v2 #3: on a coarse-mtime volume a write in the same tick keeps the mtime.
  it('RU-15.1 v2 #3: binds the save to the read content version too; a given one is passed as is; the result names the new one', async () => {
    const deps = makeDeps({ userDays: 30, mtime: 'read-mtime', version: 'read-version' });
    deps.transcriptRetention.update.mockResolvedValue({ success: true as const, mtime: 'm2', version: 'v2' } as never);
    const r = await run(deps, SET, { days: 90, confirm: '90' });
    expect(deps.transcriptRetention.update).toHaveBeenLastCalledWith({ days: 90, expectedMtime: 'read-mtime', expectedVersion: 'read-version' }, 'proj');
    expect(payload(r)).toMatchObject({ mtime: 'm2', version: 'v2' });
    await run(deps, SET, { days: 90, confirm: '90', expectedMtime: 'given', expectedVersion: 'given-version' });
    expect(deps.transcriptRetention.update).toHaveBeenLastCalledWith({ days: 90, expectedMtime: 'given', expectedVersion: 'given-version' }, 'proj');
    expect((capture(deps).get(SET)!.config as { inputSchema: Record<string, unknown> }).inputSchema).toHaveProperty('expectedVersion');
  });

  it('a broken user file is refused before the service, like the panel', async () => {
    const deps = makeDeps({ userFileInvalid: true });
    const r = await run(deps, SET, { days: 90, confirm: '90' });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/^Nothing was changed: ~\/\.claude\/settings\.json cannot be parsed.*A person fixes that file/);
    expect(deps.transcriptRetention.update).not.toHaveBeenCalled();
  });

  it('previousDays / shortened: longer, shorter, back to the default from below and from above', async () => {
    const cases: Array<[number | undefined, number | null, boolean]> = [
      [30, 365, false],
      [365, 14, true],
      [14, null, false], // 14 → default 30 is longer
      [365, null, true], // 365 → default 30 is shorter
      [undefined, 7, true], // default 30 → 7
      [undefined, null, false],
    ];
    for (const [userDays, days, shortened] of cases) {
      const r = await run(makeDeps({ userDays }), SET, { days, confirm: days === null ? 'default' : String(days) });
      expect(r.isError, `${userDays} → ${days}`).toBeFalsy();
      expect(payload(r), `${userDays} → ${days}`).toMatchObject({ projectSlug: 'proj', previousDays: userDays ?? null, days, defaultDays: 30, mtime: 'm2', shortened });
      if (userDays === undefined) expect(text(r)).toMatch(/^Transcript retention: 30 \(engine default\) → /);
      if (shortened) expect(text(r)).toMatch(/From the next engine start, Claude transcripts whose last activity is older than \d+ days are deleted and disappear from Hammoc's conversation list/);
      else expect(text(r)).toMatch(/Nothing more is deleted than before/);
    }
  });

  it('names the project / local value that still wins in the target project', async () => {
    const r = await run(makeDeps({ userDays: 30, overrides: [{ target: 'local', days: 3 }] }), SET, { days: 365, confirm: '365' });
    expect(payload(r).overrides).toEqual([{ target: 'local', days: 3 }]);
    expect(text(r)).toMatch(/the local settings file sets 3 days, which wins for engines started there/);
    // RU-05.1 v2 #9: approved on a card (a Codex narrow-sandbox call), the card's line keeps it too
    const card = deferredResultOf(r);
    expect(card.ok && card.outcome.summary).toMatch(/^Transcript retention: .*which wins for engines started there/);
  });

  it('service refusals come back as harness error lines', async () => {
    const stale = makeDeps();
    stale.transcriptRetention.update.mockRejectedValueOnce(harnessError('HARNESS_STALE_WRITE', { currentMtime: 'm9' }));
    expect(text(await run(stale, SET, { days: 90, confirm: '90' }))).toMatch(/^Nothing was changed — could not change the transcript retention: the file changed on disk since it was read \(now m9\)/);
    const parse = makeDeps();
    parse.transcriptRetention.update.mockRejectedValueOnce(harnessError('HARNESS_PARSE_ERROR'));
    expect(text(await run(parse, SET, { days: 90, confirm: '90' }))).toMatch(/could not be parsed/);
    const gone = makeDeps();
    gone.transcriptRetention.get.mockRejectedValueOnce(harnessError('HARNESS_ROOT_MISSING'));
    const r = await run(gone, SET, { days: 90, confirm: '90' });
    expect(text(r)).toMatch(/^Nothing was changed — could not read the transcript retention first: the project folder could not be resolved/);
    expect(gone.transcriptRetention.update).not.toHaveBeenCalled();
  });
});
