/**
 * Story 61.13: unit coverage for the Hammoc MCP methodology tools via injected fake deps — target
 * resolution (own / another project, unknown slug, unbound), the detail status (only what the
 * asset map's summary leaves out, sections, none, a provider throw), the story catalog, the review
 * evidence, the dashboard action list, and the action run: fresh-read refusals, argument
 * refusals in the handler (not zod), snippet steps in one run, the start-dev status change
 * (kept going when it fails, undone when the launch fails), engine default, canonical launch
 * slug, and the read-only ceiling.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { z } from 'zod';
import {
  methodologyDashboardActions,
  methodologyItemHash,
  questionAnswerPrompt,
  type BmadStatusResponse,
  type GrovespecStatusResponse,
  type MethodologyStatusEnvelope,
  type RunnerInstanceRow,
  type WeavedocStatus,
} from '@hammoc/shared';
import {
  HAMMOC_GROVESPEC_REVIEW_EVIDENCE_TOOL,
  HAMMOC_METHODOLOGY_ACTION_RUN_TOOL,
  HAMMOC_METHODOLOGY_NEXT_STEPS_TOOL,
  HAMMOC_METHODOLOGY_STATUS_TOOL,
  HAMMOC_METHODOLOGY_STORY_CATALOG_TOOL,
  METHODOLOGY_TOOL_LIMITS,
  registerMethodologyTools,
  type MethodologyToolDeps,
} from '../hammocMcpMethodologyTools.js';
import type { GradeGateDeps } from '../hammocMcpGradeGate.js';
import { CROSS_PROJECT_NOTICE, HAMMOC_MCP_PREFIX, RUNNER_LAUNCH_TOOL_NAMES, classifyHammocMcpTool, deferredResultOf, gradeOf } from '../../utils/mcpToolPolicy.js';
import type { McpCallCeiling } from '../../utils/mcpGradePolicy.js';
import { HubError, HUB_ERRORS } from '../scriptRunnerHubService.js';
import { relocationGate } from '../projectRelocationGate.js';

// ── Harness ──────────────────────────────────────────────────────────────────────────────

type Res = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
type Handler = (input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<Res>;
interface Captured {
  config: { inputSchema?: Record<string, z.ZodType>; annotations?: Record<string, unknown> };
  handler: Handler;
}

const bypass: McpCallCeiling = { provider: 'claude', mode: 'bypassPermissions', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } };
const plan: McpCallCeiling = { provider: 'claude', mode: 'plan', codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } };
const codexReadOnly: McpCallCeiling = { provider: 'codex', mode: 'default', codex: { approvalPolicy: 'on-request', sandboxPolicy: 'read-only' } };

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

const ROW: RunnerInstanceRow = {
  instanceId: 'inst-1',
  scriptName: null,
  displayName: 'methodology-bmad-step #1',
  createdAt: '2026-10-16T00:00:00.000Z',
  state: 'created',
};

function bmad(stories = [
  { file: '5.1.story.md', status: 'Done', title: 'One', gateResult: 'PASS' },
  { file: '5.2.story.md', status: 'Approved', title: 'Search' },
]): BmadStatusResponse {
  return {
    config: { prdFile: 'docs/prd.md' },
    documents: {
      prd: { exists: true, path: 'docs/prd.md' },
      architecture: { exists: true, path: 'docs/architecture.md' },
      supplementary: [{ key: 'brief', label: 'Project Brief', exists: false, path: 'docs/brief.md' }],
    },
    auxiliaryDocuments: [],
    epics: [{ number: 5, name: 'Search', stories, plannedStories: 2 }],
    gateParseErrors: [{ file: '5.0-x.yml', storyId: '5.0', message: 'bad yaml' }],
  };
}

function grovespec(): GrovespecStatusResponse {
  return {
    formatVersion: { state: 'supported', declared: '1' },
    config: { paths: { review: '.grovespec/reviews' } },
    tree: [
      { id: 'TASK-1', name: 'Root', status: 'approved', blockedBy: [], children: [{ id: 'TASK-2', name: 'Child', status: 'draft', blockedBy: ['TASK-1'], tdd: true, children: [] }] },
    ],
    derived: {
      statusCounts: {}, progress: { done: 0, total: 2 }, nodeCount: 2, maxDepth: 2,
      actionableIds: ['TASK-1'], confirmGateIds: [], fixNeededIds: ['TASK-9'], escalated: [], pendingApprovals: [], machineApprovedCount: 1, followupsTotal: 0,
    },
    reviews: [{ nodeId: 'TASK-1', kind: 'verify', status: 'passed', approvedBy: 'human', openIssues: [{ what: 'x'.repeat(1000) }], adjudications: [] }],
    specDocs: {
      brief: { exists: true, path: 'b' }, conventions: { exists: true, path: 'c' }, tree: { exists: true, path: 't' },
      ref: { exists: false, path: 'r', fileCount: 0 }, findings: { exists: false, path: 'f' }, restructuring: { exists: false, path: 'r2' }, taskFileCount: 2,
    },
  } as unknown as GrovespecStatusResponse;
}

function weavedoc(): WeavedocStatus {
  return {
    mineVersion: { state: 'supported', projectVersion: 3, configVersion: 3 },
    config: { paths: { inbox: 'i', materials: 'm', truths: 't', documents: 'd' } },
    project: { exists: true, roles: [], requiredTags: [] },
    truths: [], materials: [], documents: [],
    catalog: { exists: true, rows: [{ id: 'm001', title: 'Interview' }] },
    machineState: { conflictsState: 'ok', idSequencesPresent: true, conflicts: [{ id: 'c-001', targets: [], candidates: [{ claim: 'May', source: 'm001' }] }] },
    changelog: { exists: true, lastConfirmed: null, unconfirmedBlocks: [] },
    verify: { exists: true, humanQueue: [] },
    questions: [{ status: 'open', text: 'Who owns billing?', waiting: true, unrecognized: false }],
    gaps: [],
    derived: {
      counts: { truths: 1, tags: 0, materials: 1, documents: 0, fullText: 0, verifiedBound: 0 },
      openItems: { conflicts: 1, questions: 1, questionsUnrecognized: 0, gaps: 0, gapsLowConf: 0, gapsMalformed: 0, humanQueueOpen: { userOnly: 0, recommended: 0, machine: 0, untagged: 0 }, unconfirmedDeltaBlocks: 0, staleDocuments: 0 },
      verification: { truths: { verified: 1, stale: 0, failed: 0, 'legacy-unbound': 0, unrecorded: 0 }, materials: {} },
      provenance: {}, intake: {}, tagFrequency: [], truthsBySource: [], unminedMaterialIds: [], conflictInvolvedTruthIds: [],
    },
  } as unknown as WeavedocStatus;
}

const envelopes: Record<string, () => MethodologyStatusEnvelope> = {
  '/abs/proj': () => ({ methodology: 'bmad', status: bmad() }),
  '/abs/other': () => ({ methodology: 'weavedoc', status: weavedoc() }),
  '/abs/grove': () => ({ methodology: 'grovespec', status: grovespec() }),
  '/abs/none': () => ({ methodology: 'none', status: null }),
};
const PROJECTS: Record<string, string> = { proj: '/abs/proj', 'other-proj': '/abs/other', grove: '/abs/grove', plain: '/abs/none' };

function makeDeps(over: Partial<MethodologyToolDeps> = {}): MethodologyToolDeps {
  return {
    // runner body
    resolveProjectBySlug: vi.fn(async (slug: string) => (PROJECTS[slug] ? ({ projectSlug: slug, originalPath: PROJECTS[slug] } as never) : null)),
    canonicalProjectSlug: vi.fn(async (slug: string) => (slug === 'proj' ? 'Proj' : null)),
    judgeCallingSession: vi.fn(() => ({ allowed: true })),
    isRunnerTurn: vi.fn(() => false),
    userSpawnMode: vi.fn(async () => 'child' as const),
    hubCreate: vi.fn(async () => ROW),
    hubAdopt: vi.fn(async () => ROW),
    getSessionPermissionMode: vi.fn(() => 'bypassPermissions' as const),
    getSessionCodexPolicyCap: () => ({ approvalPolicy: 'never' as const, sandboxPolicy: 'danger-full-access' as const }),
    registerRunnerWatch: vi.fn((input) => ({
      ok: true as const,
      entry: { id: 'watch-1', registrantSessionId: input.registrantSessionId, projectSlug: input.projectSlug, workingDirectory: input.workingDirectory, targets: input.targets, ttlMs: input.ttlMs, registeredAt: 1 },
    })),
    evaluateRunnerWatchNow: vi.fn(() => ({ fired: false, states: [] })),
    getEffectiveProvider: vi.fn(async () => 'codex' as const),
    // methodology
    resolveMethodology: vi.fn(async (p: string) => envelopes[p]().methodology),
    buildMethodologyStatus: vi.fn(async (p: string) => envelopes[p]()),
    buildStoryCatalog: vi.fn(async (p: string) =>
      p === '/abs/proj'
        ? { kind: 'ok' as const, stories: [{ storyNum: '5.1', epicNum: 5, storyIndex: 1 }, { storyNum: 'BS-2', epicNum: 'BS', storyIndex: 2, title: 'Fix' }] }
        : { kind: 'not-bmad' as const },
    ),
    getReviewEvidence: vi.fn(async (_p: string, nodeId: string) => ({
      nodeId, reason: null, previousCycleSeal: false, head: 'abc', test: null,
      target: { commit: 'c1', subject: 'TASK-1: work', authoredAt: '2026-10-01' },
      scope: { commits: [{ commit: 'c1', subject: 'TASK-1: work' }], files: Array.from({ length: 250 }, (_, i) => ({ repoPath: `f${i}`, path: `f${i}` })) },
      current: { commitsSince: 0, dirty: false, changedFiles: [] },
    })),
    updateStoryStatus: vi.fn(async () => undefined),
    resolveSnippet: vi.fn(async (text: string) => (text.startsWith('%') ? [`step one of ${text}`, 'step two'] : [text])),
    ...over,
  };
}

function capture(deps: MethodologyToolDeps, gate: GradeGateDeps = makeGateDeps()) {
  const tools = new Map<string, Captured>();
  const server = {
    registerTool: (name: string, config: Captured['config'], handler: Handler) => tools.set(name, { config, handler }),
  } as unknown as McpServer;
  registerMethodologyTools(server, deps, gate);
  return tools;
}

const CTX = { sessionId: 'sess-1', projectSlug: 'proj', projectPath: '/abs/proj' };
const extraFor = (ctx?: Record<string, unknown>) => (ctx ? { authInfo: { extra: { hammoc: ctx } } } : {});

/** `ctx: null` = a call bound to no Hammoc session. */
function run(tools: Map<string, Captured>, name: string, args: Record<string, unknown>, ctx: Record<string, unknown> | null = CTX) {
  const t = tools.get(name);
  if (!t) throw new Error(`${name} not registered`);
  return t.handler(args, extraFor(ctx ?? undefined));
}

const sourceOf = (deps: MethodologyToolDeps) => (vi.mocked(deps.hubCreate).mock.calls[0][1] as { source: string }).source;

// ── registration ─────────────────────────────────────────────────────────────────────────

describe('registration', () => {
  it('registers the five methodology tools through the grade gate; only the action run launches a run', () => {
    const tools = capture(makeDeps());
    expect([...tools.keys()].sort()).toEqual(
      [
        HAMMOC_METHODOLOGY_STATUS_TOOL,
        HAMMOC_METHODOLOGY_STORY_CATALOG_TOOL,
        HAMMOC_GROVESPEC_REVIEW_EVIDENCE_TOOL,
        HAMMOC_METHODOLOGY_NEXT_STEPS_TOOL,
        HAMMOC_METHODOLOGY_ACTION_RUN_TOOL,
      ].sort(),
    );
    for (const name of [HAMMOC_METHODOLOGY_STATUS_TOOL, HAMMOC_METHODOLOGY_STORY_CATALOG_TOOL, HAMMOC_GROVESPEC_REVIEW_EVIDENCE_TOOL, HAMMOC_METHODOLOGY_NEXT_STEPS_TOOL]) {
      expect(tools.get(name)!.config.annotations).toMatchObject({ readOnlyHint: true });
    }
    expect(tools.get(HAMMOC_METHODOLOGY_ACTION_RUN_TOOL)!.config.annotations?.readOnlyHint).toBeUndefined();
    expect(RUNNER_LAUNCH_TOOL_NAMES.has(`${HAMMOC_MCP_PREFIX}${HAMMOC_METHODOLOGY_ACTION_RUN_TOOL}`)).toBe(true);
  });

  it("RU-05.3 v2 #11: the action run says its new conversation runs on the project's default model, not this one's", () => {
    const description = capture(makeDeps()).get(HAMMOC_METHODOLOGY_ACTION_RUN_TOOL)!.config.description!;
    expect(description).toContain("runs on the target project's default model and effort for its engine");
    expect(description).toContain("not on this conversation's model");
    // The first sentence (the manual's tool-list line) is unchanged.
    expect(description.startsWith("Run one action the project's methodology dashboard offers now — the same first message (and, for BMad start-dev, the same In Progress status change) the dashboard sends — in a NEW conversation of that project.")).toBe(true);
  });

  it('the action and its judgment arguments are plain strings (checked in the handler, not by zod)', () => {
    const schema = capture(makeDeps()).get(HAMMOC_METHODOLOGY_ACTION_RUN_TOOL)!.config.inputSchema!;
    for (const key of ['action', 'ruling', 'candidateSource', 'mode', 'disposition', 'text']) {
      expect(schema[key].safeParse('anything').success, key).toBe(true);
    }
  });
});

// ── R1 ───────────────────────────────────────────────────────────────────────────────────

describe('hammoc_methodology_status', () => {
  it('BMad: story rows with their gate and the gate parse errors — no summary fields', async () => {
    const res = await run(capture(makeDeps()), HAMMOC_METHODOLOGY_STATUS_TOOL, {});
    const sc = res.structuredContent!;
    expect(sc).toMatchObject({ projectSlug: 'proj', methodology: 'bmad', truncated: false });
    expect(sc.notice).toBeUndefined();
    const detail = sc.detail as Record<string, unknown>;
    expect(Object.keys(detail).sort()).toEqual(['gateParseErrors', 'stories']);
    expect(detail.stories).toEqual([
      { epic: 5, file: '5.1.story.md', storyNum: '5.1', title: 'One', status: 'Done', gateResult: 'PASS' },
      { epic: 5, file: '5.2.story.md', storyNum: '5.2', title: 'Search', status: 'Approved' },
    ]);
    expect(res.content[0].text).toMatch(/hammoc_project_asset_list/);
  });

  it('GroveSpec: review cycles, derived ids, node dependencies and TDD; long text is cut', async () => {
    const res = await run(capture(makeDeps()), HAMMOC_METHODOLOGY_STATUS_TOOL, { projectSlug: 'grove' });
    const sc = res.structuredContent!;
    const detail = sc.detail as { derived: unknown; nodes: unknown; reviews: Array<{ openIssues: Array<{ what: string }> }> };
    expect(Object.keys(detail).sort()).toEqual(['derived', 'milestone', 'nodes', 'recheck', 'reviews']);
    expect(detail.derived).toEqual({ fixNeededIds: ['TASK-9'], pendingApprovals: [], machineApprovedCount: 1, followupsTotal: 0, escalated: [] });
    expect(detail.nodes).toEqual([{ id: 'TASK-2', blockedBy: ['TASK-1'], tdd: true }]);
    expect(detail.reviews[0]).toMatchObject({ nodeId: 'TASK-1', kind: 'verify', approvedBy: 'human' });
    expect(detail.reviews[0].openIssues[0].what).toHaveLength(METHODOLOGY_TOOL_LIMITS.textChars + 1);
    expect(sc.truncated).toBe(true);
    expect(sc.notice).toBe(CROSS_PROJECT_NOTICE);
  });

  it('WeaveDoc on another project: a section alone, with the notice; a section of another methodology is refused', async () => {
    const tools = capture(makeDeps());
    const res = await run(tools, HAMMOC_METHODOLOGY_STATUS_TOOL, { projectSlug: 'other-proj', section: 'questions' });
    expect(res.structuredContent).toMatchObject({
      methodology: 'weavedoc',
      detail: { questions: [{ status: 'open', waiting: true, unrecognized: false, text: 'Who owns billing?' }] },
      notice: CROSS_PROJECT_NOTICE,
    });
    const wrong = await run(tools, HAMMOC_METHODOLOGY_STATUS_TOOL, { projectSlug: 'other-proj', section: 'stories' });
    expect(wrong.isError).toBe(true);
    expect(wrong.content[0].text).toMatch(/Sections of project "other-proj": questions, gaps, humanQueue/);
  });

  it('none → methodology none only; a provider throw is reported, not thrown', async () => {
    const tools = capture(makeDeps({ buildMethodologyStatus: vi.fn(async () => { throw Object.assign(new Error('bad config'), { code: 'CONFIG_PARSE_ERROR' }); }) }));
    const none = await run(tools, HAMMOC_METHODOLOGY_STATUS_TOOL, { projectSlug: 'plain' });
    expect(none.structuredContent).toMatchObject({ methodology: 'none' });
    expect(none.structuredContent!.detail).toBeUndefined();
    const broken = await run(tools, HAMMOC_METHODOLOGY_STATUS_TOOL, {});
    expect(broken.isError).toBeUndefined();
    expect(broken.structuredContent).toMatchObject({ methodology: 'bmad', detail: null, statusError: 'CONFIG_PARSE_ERROR: bad config' });
  });

  it('target resolution: unknown slug and an unbound caller are refused', async () => {
    const tools = capture(makeDeps());
    expect((await run(tools, HAMMOC_METHODOLOGY_STATUS_TOOL, { projectSlug: 'ghost' })).content[0].text).toMatch(/not registered/);
    expect((await run(tools, HAMMOC_METHODOLOGY_STATUS_TOOL, {}, null)).content[0].text).toMatch(/not bound to a Hammoc project/);
  });
});

describe('hammoc_methodology_story_catalog', () => {
  it('lists the catalog; a project that is not BMad is refused; no PRD is an empty catalog with the reason', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const res = await run(tools, HAMMOC_METHODOLOGY_STORY_CATALOG_TOOL, {});
    expect(res.structuredContent).toMatchObject({ projectSlug: 'proj', total: 2, truncated: false, stories: [{ storyNum: '5.1', epicNum: 5, storyIndex: 1 }, { storyNum: 'BS-2', epicNum: 'BS', storyIndex: 2, title: 'Fix' }] });
    const notBmad = await run(tools, HAMMOC_METHODOLOGY_STORY_CATALOG_TOOL, { projectSlug: 'other-proj' });
    expect(notBmad.content[0].text).toMatch(/not a BMad project.*hammoc_methodology_status/);
    vi.mocked(deps.buildStoryCatalog).mockResolvedValueOnce({ kind: 'no-prd' });
    const noPrd = await run(tools, HAMMOC_METHODOLOGY_STORY_CATALOG_TOOL, {});
    expect(noPrd.structuredContent).toMatchObject({ stories: [], total: 0, error: expect.stringMatching(/No PRD/) });
  });

  // RU-15.1 verify11 new-A — a config that is there but unparseable is not "not a BMad project".
  it('an unreadable core-config is reported with its reason, not as a project that is not BMad', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    vi.mocked(deps.buildStoryCatalog).mockResolvedValueOnce({ kind: 'config-unreadable', reason: 'bad indentation (2:3)' });
    const res = await run(tools, HAMMOC_METHODOLOGY_STORY_CATALOG_TOOL, {});
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/core-config\.yaml \(bad indentation \(2:3\)\)/);
    expect(res.content[0].text).not.toMatch(/not a BMad project/);
  });

  it('cuts at the row bound', async () => {
    const many = Array.from({ length: METHODOLOGY_TOOL_LIMITS.rows + 5 }, (_, i) => ({ storyNum: `1.${i}`, epicNum: 1, storyIndex: i }));
    const res = await run(capture(makeDeps({ buildStoryCatalog: vi.fn(async () => ({ kind: 'ok' as const, stories: many })) })), HAMMOC_METHODOLOGY_STORY_CATALOG_TOOL, {});
    expect((res.structuredContent!.stories as unknown[]).length).toBe(METHODOLOGY_TOOL_LIMITS.rows);
    expect(res.structuredContent).toMatchObject({ total: many.length, truncated: true });
  });
});

describe('hammoc_grovespec_review_evidence', () => {
  it('reads the evidence with its file list cut; a project that is not GroveSpec answers not-grovespec', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const res = await run(tools, HAMMOC_GROVESPEC_REVIEW_EVIDENCE_TOOL, { nodeId: 'TASK-1', projectSlug: 'grove' });
    const sc = res.structuredContent as Record<string, unknown> & { scope: { files: unknown[] } };
    expect(sc).toMatchObject({ nodeId: 'TASK-1', reason: null, truncated: true, notice: CROSS_PROJECT_NOTICE });
    expect(sc.scope.files).toHaveLength(METHODOLOGY_TOOL_LIMITS.rows);
    const notGrove = await run(tools, HAMMOC_GROVESPEC_REVIEW_EVIDENCE_TOOL, { nodeId: 'TASK-1' });
    expect(notGrove.structuredContent).toMatchObject({ nodeId: 'TASK-1', reason: 'not-grovespec' });
    expect(deps.getReviewEvidence).toHaveBeenCalledTimes(1);
  });
});

describe('hammoc_methodology_next_steps', () => {
  it("returns the shared action list as is (BMad: steps, missing documents, blocked stories)", async () => {
    const res = await run(capture(makeDeps()), HAMMOC_METHODOLOGY_NEXT_STEPS_TOOL, {});
    const sc = res.structuredContent!;
    const expected = methodologyDashboardActions({ methodology: 'bmad', status: bmad() });
    expect(sc).toMatchObject({ projectSlug: 'proj', methodology: 'bmad', phase: 'implementation', blockedStories: [], truncated: false });
    expect(sc.actions).toEqual(expected.actions);
  });

  it('WeaveDoc on another project carries the arguments and the notice; none lists nothing', async () => {
    const tools = capture(makeDeps());
    const res = await run(tools, HAMMOC_METHODOLOGY_NEXT_STEPS_TOOL, { projectSlug: 'other-proj' });
    const actions = res.structuredContent!.actions as Array<Record<string, unknown>>;
    expect(actions.find((a) => a.id === 'weavedoc-conflict:c-001')!.args).toEqual([
      { name: 'ruling', required: true, values: ['keep', 'adopt', 'sameFact', 'split', 'rejectAll'] },
      expect.objectContaining({ name: 'candidateSource', values: ['m001'] }),
    ]);
    expect(res.structuredContent!.notice).toBe(CROSS_PROJECT_NOTICE);
    const none = await run(tools, HAMMOC_METHODOLOGY_NEXT_STEPS_TOOL, { projectSlug: 'plain' });
    expect(none.structuredContent).toMatchObject({ methodology: 'none', actions: [] });
  });
});

// ── R2: hammoc_methodology_action_run ────────────────────────────────────────────────────

describe('hammoc_methodology_action_run', () => {
  it('start-dev: status first, then the expanded snippet steps in one run, on the canonical slug, default engine', async () => {
    const deps = makeDeps();
    const res = await run(capture(deps), HAMMOC_METHODOLOGY_ACTION_RUN_TOOL, { action: 'bmad:start-dev:5.2' });
    expect(res.isError).toBeUndefined();
    expect(deps.updateStoryStatus).toHaveBeenCalledWith('/abs/proj', 'story-5.2', 'In Progress', 'Approved');
    expect(vi.mocked(deps.updateStoryStatus).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(deps.hubCreate).mock.invocationCallOrder[0]);
    expect(deps.resolveSnippet).toHaveBeenCalledWith('%develop-story 5.2', '/abs/proj');
    expect(vi.mocked(deps.hubCreate).mock.calls[0][0]).toBe('Proj');
    expect(vi.mocked(deps.hubCreate).mock.calls[0][1]).toMatchObject({ label: 'methodology-bmad-step', runLevel: 'bypassPermissions' });
    expect(sourceOf(deps)).toBe(
      [
        'const s = await api.session({ engine: "codex" });',
        'await s.prompt("step one of %develop-story 5.2");',
        'const reply = await s.prompt("step two");',
        'return reply;',
      ].join('\n'),
    );
    expect(res.structuredContent).toMatchObject({
      instanceId: 'inst-1',
      projectSlug: 'Proj',
      engine: 'codex',
      watchId: 'watch-1',
      action: 'bmad:start-dev:5.2',
      statusChange: { storyId: 'story-5.2', from: 'Approved', to: 'In Progress', ok: true },
    });
  });

  it('a failed status change still starts the conversation (the dashboard does) and says so', async () => {
    const deps = makeDeps({ updateStoryStatus: vi.fn(async () => { throw new Error('locked'); }) });
    const res = await run(capture(deps), HAMMOC_METHODOLOGY_ACTION_RUN_TOOL, { action: 'bmad:start-dev:5.2' });
    expect(res.isError).toBeUndefined();
    expect(deps.hubCreate).toHaveBeenCalledTimes(1);
    expect(res.structuredContent!.statusChange).toEqual({ storyId: 'story-5.2', from: 'Approved', to: 'In Progress', ok: false, error: 'locked' });
    expect(res.content[0].text).toMatch(/FAILED \(locked\).*started anyway/);
    // RU-05.1 v2 #9: approved on a run-level card, the card's line still says the status change failed
    const card = deferredResultOf(res, 'auto');
    expect(card.ok && card.outcome.summary).toMatch(/it is working now\. .*FAILED \(locked\)/);
  });

  /**
   * Story 5.2's status lives in one place: the status change writes it, the dashboard envelope reads
   * it. The write honors `expectedStatus` as issueService does (STORY_STATUS_CONFLICT).
   * `beforeWrite(n)` runs just before write n lands — another writer getting in first.
   */
  function storyOnDisk(over: { failSecondWrite?: boolean; beforeWrite?: (n: number, set: (s: string) => void) => void } = {}) {
    let status = 'Approved';
    let writes = 0;
    const set = (s: string) => { status = s; };
    return {
      set,
      get: () => status,
      deps: {
        buildMethodologyStatus: vi.fn(async (p: string) =>
          p === '/abs/proj' ? { methodology: 'bmad' as const, status: bmad([{ file: '5.2.story.md', status, title: 'Search' }]) } : envelopes[p](),
        ),
        updateStoryStatus: vi.fn(async (_p: string, id: string, s: string, expected?: string) => {
          writes += 1;
          over.beforeWrite?.(writes, set);
          if (over.failSecondWrite && writes > 1) throw new Error('locked');
          if (expected !== undefined && status !== expected) {
            throw Object.assign(new Error(`Story ${id} is "${status}", not "${expected}"`), { code: 'STORY_STATUS_CONFLICT' });
          }
          status = s;
        }),
      },
    };
  }

  it('a failed launch undoes the status change (and says when it cannot)', async () => {
    const refuse = vi.fn(async () => { throw new HubError(HUB_ERRORS.INVALID_LABEL, 'cap reached'); });
    const story = storyOnDisk();
    const deps = makeDeps({ hubCreate: refuse, ...story.deps });
    const res = await run(capture(deps), HAMMOC_METHODOLOGY_ACTION_RUN_TOOL, { action: 'bmad:start-dev:5.2' });
    expect(res.isError).toBe(true);
    expect(vi.mocked(deps.updateStoryStatus).mock.calls.map((c) => c[2])).toEqual(['In Progress', 'Approved']);
    expect(res.content[0].text).toMatch(/cap reached.*undone \(story-5\.2 back to "Approved"\)/);

    const stuck = makeDeps({ hubCreate: refuse, ...storyOnDisk({ failSecondWrite: true }).deps });
    const res2 = await run(capture(stuck), HAMMOC_METHODOLOGY_ACTION_RUN_TOOL, { action: 'bmad:start-dev:5.2' });
    expect(res2.content[0].text).toMatch(/could NOT be undone.*locked/);
  });

  it('RU-05.4 #8: a status changed by someone else before the launch failed is left alone', async () => {
    const story = storyOnDisk();
    // A person moves the story to Review while the launch is being refused.
    const refuse = vi.fn(async () => {
      story.set('Review');
      throw new HubError(HUB_ERRORS.INVALID_LABEL, 'cap reached');
    });
    const deps = makeDeps({ hubCreate: refuse, ...story.deps });
    const res = await run(capture(deps), HAMMOC_METHODOLOGY_ACTION_RUN_TOOL, { action: 'bmad:start-dev:5.2' });
    expect(res.isError).toBe(true);
    expect(story.get()).toBe('Review');
    expect(res.content[0].text).toMatch(/NOT undone.*"Review"/);
  });

  it('SR-B v2 #18: the first status write is a compare-and-set — of two starts on one story only one starts', async () => {
    const story = storyOnDisk();
    // Both calls read the dashboard before either writes (the two starts overlap).
    let reads = 0;
    let bothRead!: () => void;
    const barrier = new Promise<void>((resolve) => { bothRead = resolve; });
    const read = story.deps.buildMethodologyStatus;
    const deps = makeDeps({
      ...story.deps,
      buildMethodologyStatus: vi.fn(async (p: string, m: never) => {
        const envelope = await read(p, m);
        if (++reads === 2) bothRead();
        await barrier;
        return envelope;
      }),
    });
    const tools = capture(deps);
    const [a, b] = await Promise.all([
      run(tools, HAMMOC_METHODOLOGY_ACTION_RUN_TOOL, { action: 'bmad:start-dev:5.2' }),
      run(tools, HAMMOC_METHODOLOGY_ACTION_RUN_TOOL, { action: 'bmad:start-dev:5.2' }),
    ]);
    expect(deps.hubCreate).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.updateStoryStatus).mock.calls.every((c) => c[3] === 'Approved')).toBe(true);
    const refused = [a, b].find((r) => r.isError)!;
    expect(refused.content[0].text).toMatch(/Nothing was started: story-5\.2 moved off "Approved"/);
  });

  it('SR-B v2 #18: the undo is a compare-and-set — a status set just before it lands is not overwritten', async () => {
    const refuse = vi.fn(async () => { throw new HubError(HUB_ERRORS.INVALID_LABEL, 'cap reached'); });
    // A screen sets Done after the launch failed, just before the undo's write lands.
    const story = storyOnDisk({ beforeWrite: (n, set) => { if (n === 2) set('Done'); } });
    const deps = makeDeps({ hubCreate: refuse, ...story.deps });
    const res = await run(capture(deps), HAMMOC_METHODOLOGY_ACTION_RUN_TOOL, { action: 'bmad:start-dev:5.2' });
    expect(res.isError).toBe(true);
    expect(story.get()).toBe('Done');
    expect(vi.mocked(deps.updateStoryStatus).mock.calls[1]).toEqual(['/abs/proj', 'story-5.2', 'Approved', 'In Progress']);
    expect(res.content[0].text).toMatch(/NOT undone.*"Done"/);
  });

  describe('SR-B v2 #17: the relocation window', () => {
    afterEach(() => relocationGate.resetForTests());

    it('a project being moved is refused before the status change and the launch', async () => {
      relocationGate.enter({ relocationId: 'r1', slugs: ['proj'], paths: ['/abs/proj'] });
      const deps = makeDeps();
      const res = await run(capture(deps), HAMMOC_METHODOLOGY_ACTION_RUN_TOOL, { action: 'bmad:start-dev:5.2' });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(/is being moved — nothing was changed or started/);
      expect(deps.updateStoryStatus).not.toHaveBeenCalled();
      expect(deps.hubCreate).not.toHaveBeenCalled();
    });

    it('a move that enters its window mid-launch waits for the status change and its undo', async () => {
      let settled = false;
      let settling: Promise<void> | undefined;
      const refuse = vi.fn(async () => {
        // The move starts while the launch is being created (the hub then refuses it).
        relocationGate.enter({ relocationId: 'r1', slugs: ['proj'], paths: ['/abs/proj'] });
        settling = relocationGate.settleRequests(['proj']).then(() => { settled = true; });
        throw new HubError(HUB_ERRORS.INVALID_LABEL, 'project is being moved');
      });
      const story = storyOnDisk({ beforeWrite: (n) => { if (n === 2) expect(settled).toBe(false); } });
      const deps = makeDeps({ hubCreate: refuse, ...story.deps });
      const res = await run(capture(deps), HAMMOC_METHODOLOGY_ACTION_RUN_TOOL, { action: 'bmad:start-dev:5.2' });
      expect(res.content[0].text).toMatch(/undone \(story-5\.2 back to "Approved"\)/);
      expect(story.get()).toBe('Approved');
      await settling;
      expect(settled).toBe(true);
    });
  });

  it('other steps change no status; a plain prompt goes as one message; explicit project / engine / wait are honored', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    await run(tools, HAMMOC_METHODOLOGY_ACTION_RUN_TOOL, { action: 'bmad:validate-approved-story:5.2' });
    expect(deps.updateStoryStatus).not.toHaveBeenCalled();

    const q = `weavedoc-question:${methodologyItemHash('Who owns billing?')}`;
    const res = await run(tools, HAMMOC_METHODOLOGY_ACTION_RUN_TOOL, { action: q, text: 'Finance', projectSlug: 'other-proj', engine: 'claude', wait: false });
    expect(res.isError).toBeUndefined();
    expect(vi.mocked(deps.hubCreate).mock.calls[1][0]).toBe('other-proj');
    expect(vi.mocked(deps.hubCreate).mock.calls[1][1]).toMatchObject({ label: 'methodology-weavedoc-question' });
    expect((vi.mocked(deps.hubCreate).mock.calls[1][1] as { source: string }).source).toContain(JSON.stringify(questionAnswerPrompt('Who owns billing?', 'Finance')));
    expect(res.structuredContent).toMatchObject({ engine: 'claude', watchNotRegistered: 'wait: false', action: q });
    expect(res.structuredContent!.statusChange).toBeUndefined();
  });

  it('an id the dashboard does not offer now is refused with the current ids; bad arguments are refused in the handler', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const gone = await run(tools, HAMMOC_METHODOLOGY_ACTION_RUN_TOOL, { action: 'bmad:start-dev:5.9' });
    expect(gone.content[0].text).toMatch(/Nothing was started: "bmad:start-dev:5\.9" is not an action.*offers now: bmad:start-dev:5\.2, .*bmad-doc:brief/);
    const bad = await run(tools, HAMMOC_METHODOLOGY_ACTION_RUN_TOOL, { action: 'weavedoc-conflict:c-001', ruling: 'merge', projectSlug: 'other-proj' });
    expect(bad.content[0].text).toMatch(/`ruling` must be one of: keep, adopt/);
    const empty = await run(tools, HAMMOC_METHODOLOGY_ACTION_RUN_TOOL, { action: `weavedoc-question:${methodologyItemHash('Who owns billing?')}`, text: ' ', projectSlug: 'other-proj' });
    expect(empty.content[0].text).toMatch(/empty/);
    expect(deps.hubCreate).not.toHaveBeenCalled();
    expect(deps.updateStoryStatus).not.toHaveBeenCalled();
  });

  it('a refused argument still uses up the call\'s run-level pick (the gate takes it before the handler)', async () => {
    const take = vi.fn(() => 'auto' as const);
    const deps = makeDeps();
    const gate = makeGateDeps({ getSessionPermissionMode: () => 'default', takeRunLevelGrant: take });
    const res = await run(capture(deps, gate), HAMMOC_METHODOLOGY_ACTION_RUN_TOOL, { action: 'weavedoc-delta', mode: 'all', projectSlug: 'other-proj' });
    expect(res.isError).toBe(true);
    expect(take).toHaveBeenCalledTimes(1);
  });

  it('a snippet that cannot be expanded changes nothing and starts nothing', async () => {
    const deps = makeDeps({ resolveSnippet: vi.fn(async () => { throw new Error('Snippet file not found: develop-story'); }) });
    const res = await run(capture(deps), HAMMOC_METHODOLOGY_ACTION_RUN_TOOL, { action: 'bmad:start-dev:5.2' });
    expect(res.content[0].text).toMatch(/Nothing was changed or started.*not found/);
    expect(deps.updateStoryStatus).not.toHaveBeenCalled();
    expect(deps.hubCreate).not.toHaveBeenCalled();
  });

  it('no run level → refused before anything; an unbound caller wanting a report is refused before any change', async () => {
    const deps = makeDeps();
    const gate = makeGateDeps({ getSessionPermissionMode: () => 'default', takeRunLevelGrant: () => undefined });
    const res = await run(capture(deps, gate), HAMMOC_METHODOLOGY_ACTION_RUN_TOOL, { action: 'bmad:start-dev:5.2' });
    expect(res.content[0].text).toMatch(/no permission level was picked/);
    expect(deps.buildMethodologyStatus).not.toHaveBeenCalled();

    const deps2 = makeDeps();
    const res2 = await run(capture(deps2), HAMMOC_METHODOLOGY_ACTION_RUN_TOOL, { action: 'bmad:start-dev:5.2', projectSlug: 'proj' }, { sessionId: 'sess-x' });
    expect(res2.content[0].text).toMatch(/Nothing was started: this session is not bound/);
    expect(deps2.updateStoryStatus).not.toHaveBeenCalled();
  });

  it('a read-only ceiling (Claude Plan, Codex read-only) lets the reads through and refuses the run', async () => {
    for (const ceiling of [plan, codexReadOnly]) {
      const deps = makeDeps();
      const tools = capture(deps, makeGateDeps({ ceilingOf: () => ceiling }));
      expect((await run(tools, HAMMOC_METHODOLOGY_NEXT_STEPS_TOOL, {})).isError).toBeUndefined();
      expect((await run(tools, HAMMOC_METHODOLOGY_STATUS_TOOL, {})).isError).toBeUndefined();
      const refused = await run(tools, HAMMOC_METHODOLOGY_ACTION_RUN_TOOL, { action: 'bmad:start-dev:5.2' });
      expect(refused.isError).toBe(true);
      expect(deps.updateStoryStatus).not.toHaveBeenCalled();
      expect(deps.hubCreate).not.toHaveBeenCalled();
    }
  });
});
