/**
 * Story 61.3: unit coverage for the Hammoc MCP board tools via injected fake deps — target
 * resolution (own / another project, unknown slug, unbound), bounding and filters, issue and
 * story changes, the R5 confirm / in-progress judgments through the real grade gate, and the
 * card action: offered-action check, status first and undone on a failed launch, snippet steps
 * in one run, engine default, canonical launch slug.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { z } from 'zod';
import { BOARD_ISSUE_SEVERITIES, DEFAULT_BOARD_CONFIG, type BoardItem, type RunnerInstanceRow } from '@hammoc/shared';
import {
  BOARD_TOOL_LIMITS,
  HAMMOC_BOARD_ATTACHMENT_DELETE_TOOL,
  HAMMOC_BOARD_CARD_ACTION_TOOL,
  HAMMOC_BOARD_ISSUE_CREATE_TOOL,
  HAMMOC_BOARD_ISSUE_DELETE_TOOL,
  HAMMOC_BOARD_ISSUE_READ_TOOL,
  HAMMOC_BOARD_ISSUES_MIGRATE_TOOL,
  HAMMOC_BOARD_LIST_TOOL,
  HAMMOC_BOARD_STORY_STATUS_TOOL,
  HAMMOC_BOARD_UPDATE_TOOL,
  registerBoardTools,
  type BoardToolDeps,
} from '../hammocMcpBoardTools.js';
import type { GradeGateDeps } from '../hammocMcpGradeGate.js';
import { HAMMOC_MCP_PREFIX, RUNNER_LAUNCH_TOOL_NAMES, classifyHammocMcpTool, gradeOf } from '../../utils/mcpToolPolicy.js';
import type { McpCallCeiling } from '../../utils/mcpGradePolicy.js';
import { HubError, HUB_ERRORS } from '../scriptRunnerHubService.js';
import { relocationGate } from '../projectRelocationGate.js';
import { HumanConfirmationLedger, createDeferredCallHandler } from '../humanConfirmationService.js';

// ── Harness ──────────────────────────────────────────────────────────────────────────────

type Res = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
type Handler = (input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<Res>;
interface Captured {
  config: { inputSchema?: Record<string, z.ZodType>; annotations?: Record<string, unknown> };
  handler: Handler;
}

const bypass: McpCallCeiling = { provider: 'claude', mode: 'bypassPermissions', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } };
const plan: McpCallCeiling = { provider: 'claude', mode: 'plan', codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } };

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
  displayName: 'board-quick-fix #1',
  createdAt: '2026-10-16T00:00:00.000Z',
  state: 'created',
};

function board(): BoardItem[] {
  return [
    { id: 'ISSUE-1', type: 'issue', title: 'Login breaks', status: 'Open', description: 'Steps…', severity: 'high', issueType: 'bug', externalRef: 'docs/issues/ISSUE-1.md', updatedAt: 3 },
    { id: 'ISSUE-2', type: 'issue', title: 'Promoted already', status: 'Open', linkedStory: '61.9', externalRef: 'docs/issues/ISSUE-2.md', updatedAt: 1 },
    { id: 'ISSUE-3', type: 'issue', title: 'Reviewed', status: 'Ready for Review', gateResult: 'FAIL', externalRef: 'docs/issues/ISSUE-3.md', updatedAt: 2 },
    { id: 'story-61.3', type: 'story', title: 'Board tools', status: 'Approved', epicNumber: 61, filePath: 'docs/stories/61.3.story.md', updatedAt: 5 },
    { id: 'story-61.2', type: 'story', title: 'Bundles', status: 'Ready for Review', gateResult: 'PASS', epicNumber: 61, filePath: 'docs/stories/61.2.story.md', updatedAt: 4 },
    { id: 'epic-61', type: 'epic', title: 'Full control MCP', status: 'In Progress', epicNumber: 61, storyProgress: { total: 11, done: 2 } },
  ];
}

function makeDeps(over: Partial<BoardToolDeps> = {}): BoardToolDeps {
  return {
    // runner body
    resolveProjectBySlug: vi.fn(async (slug: string) =>
      slug === 'other-proj' ? ({ projectSlug: 'other-proj', originalPath: '/abs/other' } as never) : slug === 'proj' ? ({ projectSlug: 'proj', originalPath: '/abs/proj' } as never) : null,
    ),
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
    // board
    getBoard: vi.fn(async () => ({ items: board() })),
    readBoardLayout: vi.fn(async () => ({ config: DEFAULT_BOARD_CONFIG })),
    countLegacyIssues: vi.fn(async () => 2),
    getNextNum: vi.fn(async (_p: string, type: 'BS' | 'epic') => (type === 'BS' ? 48 : 63)),
    listAttachments: vi.fn(async () => [{ filename: 'a1.png', originalName: 'shot.png', mimeType: 'image/png', size: 10 }]),
    createIssue: vi.fn(async (_p, data) => ({ id: 'ISSUE-9', type: 'issue' as const, title: data.title, status: 'Open', externalRef: 'docs/issues/ISSUE-9.md' })),
    updateIssue: vi.fn(async (_p, id, data) => ({ ...board().find((i) => i.id === id)!, ...data } as BoardItem)),
    updateStoryStatus: vi.fn(async () => undefined),
    deleteIssue: vi.fn(async () => undefined),
    removeAttachment: vi.fn(async () => undefined),
    migrateIssues: vi.fn(async () => [{ from: 'old-bug', to: 'ISSUE-10' }]),
    resolveIssuesDir: vi.fn(async () => '/abs/proj/docs/issues'),
    pathExists: vi.fn(async () => true),
    resolveMethodology: vi.fn(async () => 'bmad' as const),
    resolveSnippet: vi.fn(async (text: string) => [`step one of ${text}`, 'step two']),
    ...over,
  };
}

function capture(deps: BoardToolDeps, gate: GradeGateDeps = makeGateDeps()) {
  const tools = new Map<string, Captured>();
  const server = {
    registerTool: (name: string, config: Captured['config'], handler: Handler) => tools.set(name, { config, handler }),
  } as unknown as McpServer;
  registerBoardTools(server, deps, gate);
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

const sourceOf = (deps: BoardToolDeps) => (vi.mocked(deps.hubCreate).mock.calls[0][1] as { source: string }).source;

// ── registration ─────────────────────────────────────────────────────────────────────────

describe('registration', () => {
  it('registers the nine board tools through the grade gate (roster checks pass)', () => {
    const tools = capture(makeDeps());
    expect([...tools.keys()].sort()).toEqual(
      [
        HAMMOC_BOARD_LIST_TOOL,
        HAMMOC_BOARD_ISSUE_READ_TOOL,
        HAMMOC_BOARD_ISSUE_CREATE_TOOL,
        HAMMOC_BOARD_UPDATE_TOOL,
        HAMMOC_BOARD_STORY_STATUS_TOOL,
        HAMMOC_BOARD_CARD_ACTION_TOOL,
        HAMMOC_BOARD_ISSUE_DELETE_TOOL,
        HAMMOC_BOARD_ATTACHMENT_DELETE_TOOL,
        HAMMOC_BOARD_ISSUES_MIGRATE_TOOL,
      ].sort(),
    );
    expect(tools.get(HAMMOC_BOARD_LIST_TOOL)!.config.annotations).toMatchObject({ readOnlyHint: true });
    expect(tools.get(HAMMOC_BOARD_ISSUE_DELETE_TOOL)!.config.annotations).toMatchObject({ destructiveHint: true });
    expect(RUNNER_LAUNCH_TOOL_NAMES.has(`${HAMMOC_MCP_PREFIX}${HAMMOC_BOARD_CARD_ACTION_TOOL}`)).toBe(true);
  });

  it("RU-05.3 v2 #11: the card action says its new conversation runs on the project's default model, not this one's", () => {
    const description = capture(makeDeps()).get(HAMMOC_BOARD_CARD_ACTION_TOOL)!.config.description!;
    expect(description).toContain("runs on the target project's default model and effort for its engine");
    expect(description).toContain("not on this conversation's model");
    // The first sentence (the manual's tool-list line) is unchanged.
    expect(description.startsWith("Run one action from a board card's menu — the same status change and the same first message the board screen sends — in a NEW conversation of that project:")).toBe(true);
  });

  it('the input enums are the shared board vocabularies (outside values refused)', () => {
    const tools = capture(makeDeps());
    const create = tools.get(HAMMOC_BOARD_ISSUE_CREATE_TOOL)!.config.inputSchema!;
    for (const v of BOARD_ISSUE_SEVERITIES) expect(create.severity.safeParse(v).success).toBe(true);
    expect(create.severity.safeParse('urgent').success).toBe(false);
    expect(create.issueType.safeParse('feature').success).toBe(false);
    const update = tools.get(HAMMOC_BOARD_UPDATE_TOOL)!.config.inputSchema!;
    expect(update.status.safeParse('Promoted').success).toBe(true);
    expect(update.status.safeParse('Approved').success).toBe(false);
    const story = tools.get(HAMMOC_BOARD_STORY_STATUS_TOOL)!.config.inputSchema!;
    expect(story.status.safeParse('Draft').success).toBe(false);
    const card = tools.get(HAMMOC_BOARD_CARD_ACTION_TOOL)!.config.inputSchema!;
    expect(card.action.safeParse('quick-fix').success).toBe(true);
    expect(card.action.safeParse('edit').success).toBe(false);
  });
});

// ── R1 ───────────────────────────────────────────────────────────────────────────────────

describe('hammoc_board_list', () => {
  it('rows carry badge, column and card actions, most recently changed first', async () => {
    const deps = makeDeps();
    const res = await run(capture(deps), HAMMOC_BOARD_LIST_TOOL, {});
    expect(res.isError).toBeUndefined();
    const sc = res.structuredContent!;
    const items = sc.items as Array<Record<string, unknown>>;
    expect(items.map((i) => i.id)).toEqual(['story-61.3', 'story-61.2', 'ISSUE-1', 'ISSUE-3', 'ISSUE-2', 'epic-61']);
    const issue = items.find((i) => i.id === 'ISSUE-1')!;
    expect(issue).toMatchObject({ badge: 'open', column: 'Open', file: 'docs/issues/ISSUE-1.md', severity: 'high' });
    expect(issue.actions).toEqual([
      { id: 'quick-fix', enabled: true },
      { id: 'promote-to-story', enabled: true },
      { id: 'promote-to-epic', enabled: true },
    ]);
    expect(items.find((i) => i.id === 'story-61.2')).toMatchObject({ badge: 'qa-passed', column: 'Review' });
    expect(sc).toMatchObject({ projectSlug: 'proj', methodology: 'bmad', total: 6, truncated: false, legacyIssueCount: 2, nextNumbers: { bs: 48, epic: 63 } });
    expect(sc.notice).toBeUndefined();
    expect(issue.description).toBeUndefined();
  });

  it('filters by type and badge; limit cuts and says so', async () => {
    const tools = capture(makeDeps());
    const issues = await run(tools, HAMMOC_BOARD_LIST_TOOL, { type: 'issue' });
    expect((issues.structuredContent!.items as unknown[]).length).toBe(3);
    const open = await run(tools, HAMMOC_BOARD_LIST_TOOL, { badge: 'open' });
    expect((open.structuredContent!.items as Array<{ id: string }>).map((i) => i.id)).toEqual(['ISSUE-1', 'ISSUE-2']);
    const cut = await run(tools, HAMMOC_BOARD_LIST_TOOL, { limit: 2 });
    expect(cut.structuredContent).toMatchObject({ total: 6, truncated: true });
    expect((cut.structuredContent!.items as unknown[]).length).toBe(2);
  });

  it('cuts a long title at the shared limit', async () => {
    const long = 'x'.repeat(BOARD_TOOL_LIMITS.titleChars + 50);
    const deps = makeDeps({ getBoard: vi.fn(async () => ({ items: [{ id: 'ISSUE-1', type: 'issue' as const, title: long, status: 'Open' }] })) });
    const res = await run(capture(deps), HAMMOC_BOARD_LIST_TOOL, {});
    const row = (res.structuredContent!.items as Array<Record<string, unknown>>)[0];
    expect((row.title as string).length).toBe(BOARD_TOOL_LIMITS.titleChars + 1);
    expect(row.titleTruncated).toBe(true);
  });

  it('a non-BMad board offers no promote and has no next numbers', async () => {
    const deps = makeDeps({ resolveMethodology: vi.fn(async () => 'grovespec' as const) });
    const res = await run(capture(deps), HAMMOC_BOARD_LIST_TOOL, { type: 'issue', badge: 'open' });
    const first = (res.structuredContent!.items as Array<Record<string, unknown>>)[0];
    expect(first.actions).toEqual([{ id: 'quick-fix', enabled: true }, { id: 'grovespec-work', enabled: true }]);
    expect(res.structuredContent!.nextNumbers).toBeUndefined();
    expect(deps.getNextNum).not.toHaveBeenCalled();
  });

  it('a board whose stories could not be read says so instead of listing zero stories (RU-09.1.2 v2 verify5 신규-A)', async () => {
    const issuesOnly = board().filter((i) => i.type === 'issue');
    const deps = makeDeps({ getBoard: vi.fn(async () => ({ items: issuesOnly, storyScanError: { code: 'CONFIG_PARSE_ERROR' } })) });
    const res = await run(capture(deps), HAMMOC_BOARD_LIST_TOOL, { type: 'story' });
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toMatchObject({ total: 0, storyScanError: { code: 'CONFIG_PARSE_ERROR' } });
    expect(res.content[0].text).toMatch(/stories and epics could not be read \(CONFIG_PARSE_ERROR\)/);

    const clean = await run(capture(makeDeps()), HAMMOC_BOARD_LIST_TOOL, {});
    expect(clean.structuredContent!.storyScanError).toBeUndefined();
    expect(clean.content[0].text).not.toMatch(/could not be read/);
  });

  it('a GroveSpec 1.0 board lists its packages and works as read-only rows; a runtime that does not answer is named (Story BS-55)', async () => {
    const issue = board()[0];
    const pkg: BoardItem = {
      id: 'WP-1', type: 'package', title: 'Totals', status: 'fix', filePath: '.grovespec/packages/WP-1.md', updatedAt: 9,
      storyProgress: { total: 2, done: 1 }, works: [{ id: 'W1', title: 'Sum', status: 'Done' }, { id: 'W2', title: 'Round', status: 'In Progress' }],
    };
    const works: BoardItem[] = [
      { id: 'WP-1/W1', type: 'work', title: 'Sum', status: 'Done', filePath: '.grovespec/packages/WP-1.md', updatedAt: 9 },
      { id: 'WP-1/W2', type: 'work', title: 'Round', status: 'In Progress', filePath: '.grovespec/packages/WP-1.md', updatedAt: 9 },
    ];
    const deps = makeDeps({
      resolveMethodology: vi.fn(async () => 'grovespec' as const),
      getBoard: vi.fn(async () => ({ items: [issue, pkg, ...works] })),
    });
    const tools = capture(deps);
    const packages = await run(tools, HAMMOC_BOARD_LIST_TOOL, { type: 'package' });
    const [row] = packages.structuredContent!.items as Array<Record<string, unknown>>;
    expect(row).toMatchObject({
      id: 'WP-1', type: 'package', badge: 'fixing', column: 'Doing', file: '.grovespec/packages/WP-1.md', storyProgress: { total: 2, done: 1 }, actions: [],
    });
    const workRows = (await run(tools, HAMMOC_BOARD_LIST_TOOL, { type: 'work' })).structuredContent!.items as Array<Record<string, unknown>>;
    expect(workRows.map((r) => [r.id, r.badge, r.column, r.actions])).toEqual([
      ['WP-1/W1', 'done', 'Close', []],
      ['WP-1/W2', 'in-progress', 'Doing', []],
    ]);
    // A card action on a package is refused before anything changes or starts.
    const refused = await run(tools, HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'WP-1', action: 'quick-fix' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/It offers no card action now/);
    expect(deps.updateStoryStatus).not.toHaveBeenCalled();
    expect(deps.hubCreate).not.toHaveBeenCalled();

    const message = 'status --json failed (exit 1)';
    const unread = makeDeps({ getBoard: vi.fn(async () => ({ items: [issue], packageScanError: { message } })) });
    const res = await run(capture(unread), HAMMOC_BOARD_LIST_TOOL, {});
    expect(res.structuredContent).toMatchObject({ total: 1, packageScanError: { message } });
    expect(res.content[0].text).toContain(`Its work packages could not be read: ${message}.`);
    expect(packages.structuredContent!.packageScanError).toBeUndefined();
    expect(packages.content[0].text).not.toMatch(/could not be read/);
  });

  it('lists WeaveDoc open items with their ledger file and the action id that rules on them (Story BS-57)', async () => {
    const item: BoardItem = {
      id: 'weavedoc-conflict:c-001', type: 'weavedoc', title: 'Ships in May | Ships in June', status: 'open', updatedAt: 9,
      weavedoc: { kind: 'conflict', file: '.weavedoc-state/conflicts.json' },
    };
    const deps = makeDeps({ resolveMethodology: vi.fn(async () => 'weavedoc' as const), getBoard: vi.fn(async () => ({ items: [item] })) });
    const tools = capture(deps);
    const res = await run(tools, HAMMOC_BOARD_LIST_TOOL, { type: 'weavedoc' });
    const [row] = res.structuredContent!.items as Array<Record<string, unknown>>;
    expect(row).toMatchObject({
      id: 'weavedoc-conflict:c-001', type: 'weavedoc', badge: 'open', column: 'Open', actions: [],
      file: '.weavedoc-state/conflicts.json', weavedocKind: 'conflict', methodologyActionId: 'weavedoc-conflict:c-001',
    });
    const refused = await run(tools, HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'weavedoc-conflict:c-001', action: 'quick-fix' });
    expect(refused.isError).toBe(true);
    expect(deps.hubCreate).not.toHaveBeenCalled();

    const unread = makeDeps({
      resolveMethodology: vi.fn(async () => 'weavedoc' as const),
      getBoard: vi.fn(async () => ({ items: [], weavedocScanError: { message: 'runtime timed out' }, weavedocConflictsUnknown: true as const })),
    });
    const notice = await run(capture(unread), HAMMOC_BOARD_LIST_TOOL, {});
    expect(notice.structuredContent).toMatchObject({ weavedocScanError: { message: 'runtime timed out' }, weavedocConflictsUnknown: true });
    expect(notice.content[0].text).toContain('Its WeaveDoc items could not be read: runtime timed out.');
    expect(notice.content[0].text).toContain('the open-conflict count is unknown, not zero');
  });

  it('the type filter takes the GroveSpec kinds and nothing outside the board vocabulary', () => {
    const list = capture(makeDeps()).get(HAMMOC_BOARD_LIST_TOOL)!.config.inputSchema!;
    for (const v of ['issue', 'story', 'epic', 'package', 'work', 'weavedoc']) expect(list.type.safeParse(v).success).toBe(true);
    expect(list.type.safeParse('task').success).toBe(false);
  });

  it("another project's board is reference material; unknown slugs and unbound callers are refused", async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const other = await run(tools, HAMMOC_BOARD_LIST_TOOL, { projectSlug: 'other-proj' });
    expect(deps.getBoard).toHaveBeenCalledWith('/abs/other');
    expect(other.structuredContent!.notice).toMatch(/reference material/);
    const unknown = await run(tools, HAMMOC_BOARD_LIST_TOOL, { projectSlug: 'nope' });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toMatch(/not registered/);
    const unbound = await run(tools, HAMMOC_BOARD_LIST_TOOL, {}, null);
    expect(unbound.isError).toBe(true);
    expect(unbound.content[0].text).toMatch(/not bound to a Hammoc project/);
  });
});

describe('hammoc_board_issue_read', () => {
  it("returns the board's item — its gate result and badge — with attachments, description and actions", async () => {
    const res = await run(capture(makeDeps()), HAMMOC_BOARD_ISSUE_READ_TOOL, { issueId: 'ISSUE-3' });
    expect(res.structuredContent).toMatchObject({
      id: 'ISSUE-3',
      gateResult: 'FAIL',
      badge: 'qa-failed',
      actions: [],
      attachments: [{ filename: 'a1.png', originalName: 'shot.png', path: 'docs/issues/attachments/ISSUE-3/a1.png' }],
    });
  });

  it('cuts a long description; a missing issue is refused', async () => {
    const description = 'd'.repeat(BOARD_TOOL_LIMITS.descriptionChars + 10);
    const deps = makeDeps({ getBoard: vi.fn(async () => ({ items: [{ ...board()[0], description }] })) });
    const tools = capture(deps);
    const res = await run(tools, HAMMOC_BOARD_ISSUE_READ_TOOL, { issueId: 'ISSUE-1' });
    expect(res.structuredContent!.descriptionTruncated).toBe(true);
    const missing = await run(tools, HAMMOC_BOARD_ISSUE_READ_TOOL, { issueId: 'ISSUE-77' });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toMatch(/hammoc_board_list/);
  });
});

// ── R2 ───────────────────────────────────────────────────────────────────────────────────

describe('issue and story changes', () => {
  it('creates an issue with the trimmed title in the target project', async () => {
    const deps = makeDeps();
    const res = await run(capture(deps), HAMMOC_BOARD_ISSUE_CREATE_TOOL, { title: '  Crash  ', severity: 'low', projectSlug: 'other-proj' });
    expect(deps.createIssue).toHaveBeenCalledWith('/abs/other', { title: 'Crash', description: undefined, severity: 'low', issueType: undefined });
    expect(res.structuredContent!.notice).toMatch(/reference material/);
    expect(res.structuredContent).toMatchObject({ id: 'ISSUE-9', projectSlug: 'other-proj', actions: [{ id: 'quick-fix', enabled: true }, { id: 'promote-to-story', enabled: true }, { id: 'promote-to-epic', enabled: true }] });
    const empty = await run(capture(deps), HAMMOC_BOARD_ISSUE_CREATE_TOOL, { title: '  ' });
    expect(empty.isError).toBe(true);
  });

  it('edits only the given fields; nothing to change is refused; a missing issue maps to a defined error', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const res = await run(tools, HAMMOC_BOARD_UPDATE_TOOL, { issueId: 'ISSUE-1', status: 'Closed' });
    expect(deps.updateIssue).toHaveBeenCalledWith('/abs/proj', 'ISSUE-1', { status: 'Closed' });
    expect(res.structuredContent).toMatchObject({ id: 'ISSUE-1', status: 'Closed', badge: 'closed' });
    expect((await run(tools, HAMMOC_BOARD_UPDATE_TOOL, { issueId: 'ISSUE-1' })).isError).toBe(true);
    const failing = makeDeps({ updateIssue: vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'ISSUE_NOT_FOUND' }); }) });
    const missing = await run(capture(failing), HAMMOC_BOARD_UPDATE_TOOL, { issueId: 'ISSUE-77', title: 't' });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toMatch(/does not exist/);
  });

  it("changes a story's status; a story that is not on the board maps to a defined error", async () => {
    const deps = makeDeps();
    const res = await run(capture(deps), HAMMOC_BOARD_STORY_STATUS_TOOL, { storyId: 'story-61.3', status: 'Done' });
    expect(deps.updateStoryStatus).toHaveBeenCalledWith('/abs/proj', 'story-61.3', 'Done');
    expect(res.isError).toBeUndefined();
    const failing = makeDeps({ updateStoryStatus: vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'STORY_NOT_FOUND' }); }) });
    const missing = await run(capture(failing), HAMMOC_BOARD_STORY_STATUS_TOOL, { storyId: 'story-9.9', status: 'Done' });
    expect(missing.content[0].text).toMatch(/not on the board/);
  });

  it('a read-only (Plan) session is refused by the gate before any change', async () => {
    const deps = makeDeps();
    const res = await run(capture(deps, makeGateDeps({ ceilingOf: () => plan })), HAMMOC_BOARD_ISSUE_CREATE_TOOL, { title: 'x' });
    expect(res.isError).toBe(true);
    expect(deps.createIssue).not.toHaveBeenCalled();
  });
});

// ── R5 ───────────────────────────────────────────────────────────────────────────────────

describe('R5 tools', () => {
  it('issue delete: confirm must restate the id; a match deletes and says what went', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const wrong = await run(tools, HAMMOC_BOARD_ISSUE_DELETE_TOOL, { issueId: 'ISSUE-1', confirm: 'ISSUE-2' });
    expect(wrong.isError).toBe(true);
    expect(deps.deleteIssue).not.toHaveBeenCalled();
    const ok = await run(tools, HAMMOC_BOARD_ISSUE_DELETE_TOOL, { issueId: 'ISSUE-1', confirm: 'ISSUE-1' });
    expect(deps.deleteIssue).toHaveBeenCalledWith('/abs/proj', 'ISSUE-1');
    expect(deps.pathExists).toHaveBeenCalledWith(expect.stringMatching(/reviews[\\/]ISSUE-1-review\.yml$/));
    expect(ok.structuredContent).toMatchObject({ deleted: 'ISSUE-1', attachmentsDeleted: 1, reviewFileDeleted: true });
  });

  it('attachment delete: confirm = "<issueId>/<filename>"; an unknown attachment is refused', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_BOARD_ATTACHMENT_DELETE_TOOL, { issueId: 'ISSUE-1', filename: 'a1.png', confirm: 'a1.png' })).isError).toBe(true);
    const unknown = await run(tools, HAMMOC_BOARD_ATTACHMENT_DELETE_TOOL, { issueId: 'ISSUE-1', filename: 'zz.png', confirm: 'ISSUE-1/zz.png' });
    expect(unknown.content[0].text).toMatch(/its attachments: a1\.png/);
    expect(deps.removeAttachment).not.toHaveBeenCalled();
    const ok = await run(tools, HAMMOC_BOARD_ATTACHMENT_DELETE_TOOL, { issueId: 'ISSUE-1', filename: 'a1.png', confirm: 'ISSUE-1/a1.png' });
    expect(deps.removeAttachment).toHaveBeenCalledWith('/abs/proj', 'ISSUE-1', 'a1.png');
    expect(ok.structuredContent).toMatchObject({ deleted: 'a1.png', originalName: 'shot.png' });
    // Story 64.1 AC 7: a file name the service refuses points at the stored names.
    vi.mocked(deps.removeAttachment).mockRejectedValueOnce(Object.assign(new Error('bad name'), { code: 'INVALID_FILENAME' }));
    const badName = await run(tools, HAMMOC_BOARD_ATTACHMENT_DELETE_TOOL, { issueId: 'ISSUE-1', filename: 'a1.png', confirm: 'ISSUE-1/a1.png' });
    expect(badName.content[0].text).toMatch(/not a valid attachment file name.*hammoc_board_issue_read/);
  });

  it("migrate: confirm = the project slug (the caller's when omitted); refused while other work runs there", async () => {
    const deps = makeDeps();
    expect((await run(capture(deps), HAMMOC_BOARD_ISSUES_MIGRATE_TOOL, { confirm: 'other-proj' })).isError).toBe(true);
    const busy = capture(deps, makeGateDeps({ runningTurnSessions: () => ['sess-1', 'sess-other'] }));
    const refused = await run(busy, HAMMOC_BOARD_ISSUES_MIGRATE_TOOL, { confirm: 'proj' });
    expect(refused.content[0].text).toMatch(/work is in progress/);
    const runs = capture(deps, makeGateDeps({ runningRunnerTrees: () => [{ instanceId: "run-1", displayName: "Nightly" }] }));
    expect((await run(runs, HAMMOC_BOARD_ISSUES_MIGRATE_TOOL, { confirm: 'proj' })).isError).toBe(true);
    expect(deps.migrateIssues).not.toHaveBeenCalled();
    // The calling session's own turn does not count.
    const own = capture(deps, makeGateDeps({ runningTurnSessions: () => ['sess-1'] }));
    const ok = await run(own, HAMMOC_BOARD_ISSUES_MIGRATE_TOOL, { confirm: 'proj' });
    expect(ok.structuredContent).toMatchObject({ migrated: 1, renamed: [{ from: 'old-bug', to: 'ISSUE-10' }] });
  });
});

// ── card action ──────────────────────────────────────────────────────────────────────────

describe('hammoc_board_card_action', () => {
  it('quick-fix: status first, then the expanded snippet steps in one run, on the canonical slug', async () => {
    const deps = makeDeps();
    const res = await run(capture(deps), HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'ISSUE-1', action: 'quick-fix' });
    expect(res.isError).toBeUndefined();
    expect(deps.resolveSnippet).toHaveBeenCalledWith('%quick-fix-issue docs/issues/ISSUE-1.md', '/abs/proj');
    expect(deps.updateIssue).toHaveBeenCalledWith('/abs/proj', 'ISSUE-1', { status: 'In Progress' }, { expectedStatus: 'Open' });
    expect(vi.mocked(deps.updateIssue).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(deps.hubCreate).mock.invocationCallOrder[0]);
    // Binding slug "proj" → canonical "Proj" (RU-05 #10), engine = the project's default.
    expect(vi.mocked(deps.hubCreate).mock.calls[0][0]).toBe('Proj');
    expect(vi.mocked(deps.hubCreate).mock.calls[0][1]).toMatchObject({ label: 'board-quick-fix', runLevel: 'bypassPermissions', permissionModeCeiling: 'bypassPermissions' });
    expect(sourceOf(deps)).toBe(
      [
        'const s = await api.session({ engine: "codex" });',
        'await s.prompt("step one of %quick-fix-issue docs/issues/ISSUE-1.md");',
        'const reply = await s.prompt("step two");',
        'return reply;',
      ].join('\n'),
    );
    expect(res.structuredContent).toMatchObject({
      instanceId: 'inst-1',
      projectSlug: 'Proj',
      engine: 'codex',
      watchId: 'watch-1',
      action: 'quick-fix',
      itemId: 'ISSUE-1',
      statusChanged: { from: 'Open', to: 'In Progress' },
    });
  });

  it('an explicit projectSlug launches there as given; engine and wait are honored', async () => {
    const deps = makeDeps();
    const res = await run(capture(deps), HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'story-61.2', action: 'mark-done', projectSlug: 'other-proj', engine: 'claude', wait: false });
    expect(vi.mocked(deps.hubCreate).mock.calls[0][0]).toBe('other-proj');
    expect(deps.getEffectiveProvider).not.toHaveBeenCalled();
    expect(deps.registerRunnerWatch).not.toHaveBeenCalled();
    expect(deps.updateStoryStatus).not.toHaveBeenCalled();
    expect(res.structuredContent).toMatchObject({ engine: 'claude', watchNotRegistered: 'wait: false', action: 'mark-done' });
    expect(res.structuredContent!.statusChanged).toBeUndefined();
  });

  it("start-dev moves the story's Status line first", async () => {
    const deps = makeDeps();
    await run(capture(deps), HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'story-61.3', action: 'start-dev' });
    expect(deps.updateStoryStatus).toHaveBeenCalledWith('/abs/proj', 'story-61.3', 'In Progress', 'Approved');
    expect(deps.resolveSnippet).toHaveBeenCalledWith('%develop-story 61.3', '/abs/proj');
  });

  it('an action the card does not offer now is refused with what it offers; a blocked one with its reason', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const notOffered = await run(tools, HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'ISSUE-1', action: 'start-dev' });
    expect(notOffered.content[0].text).toMatch(/offers now: quick-fix, promote-to-story, promote-to-epic/);
    const blocked = await run(tools, HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'ISSUE-2', action: 'promote-to-story' });
    expect(blocked.content[0].text).toMatch(/already promoted to story 61\.9/);
    const missing = await run(tools, HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'ISSUE-77', action: 'quick-fix' });
    expect(missing.isError).toBe(true);
    expect(deps.updateIssue).not.toHaveBeenCalled();
    expect(deps.hubCreate).not.toHaveBeenCalled();
  });

  it('an item missing from a board whose stories could not be read names the scan error (RU-09.1.2 v2 verify5 신규-A)', async () => {
    const issuesOnly = board().filter((i) => i.type === 'issue');
    const deps = makeDeps({ getBoard: vi.fn(async () => ({ items: issuesOnly, storyScanError: { code: 'ELOOP' } })) });
    const res = await run(capture(deps), HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'story-61.3', action: 'start-dev' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/stories and epics could not be read \(ELOOP\)/);
    expect(deps.updateStoryStatus).not.toHaveBeenCalled();
    expect(deps.hubCreate).not.toHaveBeenCalled();
  });

  it('a snippet that cannot be expanded changes nothing and starts nothing', async () => {
    const deps = makeDeps({ resolveSnippet: vi.fn(async () => { throw new Error('Snippet file not found: quick-fix-issue'); }) });
    const res = await run(capture(deps), HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'ISSUE-1', action: 'quick-fix' });
    expect(res.content[0].text).toMatch(/Nothing was changed or started.*not found/);
    expect(deps.updateIssue).not.toHaveBeenCalled();
    expect(deps.hubCreate).not.toHaveBeenCalled();
  });

  it('a failed status change starts nothing', async () => {
    const deps = makeDeps({ updateIssue: vi.fn(async () => { throw new Error('disk full'); }) });
    const res = await run(capture(deps), HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'ISSUE-1', action: 'quick-fix' });
    expect(res.content[0].text).toMatch(/Nothing was started.*disk full/);
    expect(deps.hubCreate).not.toHaveBeenCalled();
  });

  it('a failed launch undoes the status change (and says when it cannot)', async () => {
    const refuse = vi.fn(async () => { throw new HubError(HUB_ERRORS.INVALID_LABEL, 'cap reached'); });
    const deps = makeDeps({ hubCreate: refuse });
    const res = await run(capture(deps), HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'ISSUE-1', action: 'quick-fix' });
    expect(res.isError).toBe(true);
    expect(vi.mocked(deps.updateIssue).mock.calls.map((c) => c[2])).toEqual([{ status: 'In Progress' }, { status: 'Open' }]);
    expect(res.content[0].text).toMatch(/cap reached.*undone \(back to "Open"\)/);

    let n = 0;
    const stuck = makeDeps({ hubCreate: refuse, updateIssue: vi.fn(async (_p, id) => { if (n++ > 0) throw new Error('locked'); return board().find((i) => i.id === id)!; }) });
    const res2 = await run(capture(stuck), HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'ISSUE-1', action: 'quick-fix' });
    expect(res2.content[0].text).toMatch(/could NOT be undone.*locked/);
  });

  it("the undo writes only over this call's own status — a status set meanwhile stays (RU-05.3 v2 #7)", async () => {
    const refuse = vi.fn(async () => { throw new HubError(HUB_ERRORS.INVALID_LABEL, 'cap reached'); });
    const deps = makeDeps({ hubCreate: refuse });
    await run(capture(deps), HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'ISSUE-1', action: 'quick-fix' });
    expect(vi.mocked(deps.updateIssue).mock.calls[1]?.[3]).toEqual({ expectedStatus: 'In Progress' });

    let n = 0;
    const conflict = Object.assign(new Error('Issue ISSUE-1 is "Closed", not "In Progress"'), { code: 'ISSUE_STATUS_CONFLICT' });
    const moved = makeDeps({ hubCreate: refuse, updateIssue: vi.fn(async (_p, id) => { if (n++ > 0) throw conflict; return board().find((i) => i.id === id)!; }) });
    const res = await run(capture(moved), HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'ISSUE-1', action: 'quick-fix' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/changed meanwhile by someone else.*"Closed".*not set back to "Open"/);
  });

  it('no run level → refused before anything (the gate takes it first)', async () => {
    const deps = makeDeps();
    const gate = makeGateDeps({ getSessionPermissionMode: () => 'default', takeRunLevelGrant: () => undefined });
    const res = await run(capture(deps, gate), HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'ISSUE-1', action: 'quick-fix' });
    expect(res.content[0].text).toMatch(/no permission level was picked/);
    expect(deps.getBoard).not.toHaveBeenCalled();
  });

  it("a person's pick sets the run's level; an unbound caller wanting a report is refused before any change", async () => {
    const deps = makeDeps();
    const gate = makeGateDeps({ getSessionPermissionMode: () => 'default', takeRunLevelGrant: () => 'auto' });
    await run(capture(deps, gate), HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'ISSUE-1', action: 'quick-fix' });
    expect(vi.mocked(deps.hubCreate).mock.calls[0][1]).toMatchObject({ runLevel: 'auto' });

    const deps2 = makeDeps();
    const res = await run(capture(deps2), HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'ISSUE-1', action: 'quick-fix', projectSlug: 'proj' }, { sessionId: 'sess-x' });
    expect(res.content[0].text).toMatch(/Nothing was started: this session is not bound/);
    expect(deps2.updateIssue).not.toHaveBeenCalled();
  });

  it('RU-05.2 v2 신규-1 — 실행 수준 카드 승인 때 호출 대화 권한을 읽을 수 없어도 시작되고, 보고는 호출 때의 봉투로 등록된다', async () => {
    const ledger = new HumanConfirmationLedger({
      handlers: { 'runner-resume': createDeferredCallHandler(), 'tool-call': createDeferredCallHandler(), 'run-level': createDeferredCallHandler() },
      notifyOpened: vi.fn(),
      now: () => Date.now(),
    });
    let mode: ReturnType<GradeGateDeps['getSessionPermissionMode']> = 'acceptEdits';
    const codex = { approvalPolicy: 'never' as const, sandboxPolicy: 'workspace-write' as const };
    const deps = makeDeps({ getSessionPermissionMode: vi.fn(() => mode) });
    const gate = makeGateDeps({
      getSessionPermissionMode: () => mode,
      ceilingOf: () => ({ provider: 'codex', mode: 'acceptEdits', codex }),
      callerHasPerson: () => true,
      requestConfirmation: (input) => ledger.request(input),
    });
    const res = await run(capture(deps, gate), HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'ISSUE-1', action: 'quick-fix' });
    const cardId = (res.structuredContent?.confirmation as { cardId: string }).cardId;
    expect(deps.hubCreate).not.toHaveBeenCalled();
    // The calling turn ended and a Codex conversation is not resident: its permission no longer reads.
    mode = undefined;
    await ledger.settle(cardId, 'sess-1', true, 'auto');
    expect(ledger.get(cardId)).toMatchObject({ status: 'approved', outcome: { runLevel: 'auto' } });
    expect(deps.hubCreate).toHaveBeenCalledTimes(1);
    expect(deps.registerRunnerWatch).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: 'acceptEdits', codexPolicyCap: codex }));
  });
});

// ── SR-B v2 #17 / #18 ────────────────────────────────────────────────────────────────────

describe('SR-B v2 #18: the card action status change is a compare-and-set', () => {
  it('the first write carries the status the action was judged on; a conflict starts nothing', async () => {
    const deps = makeDeps();
    await run(capture(deps), HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'ISSUE-1', action: 'quick-fix' });
    expect(vi.mocked(deps.updateIssue).mock.calls[0]).toEqual(['/abs/proj', 'ISSUE-1', { status: 'In Progress' }, { expectedStatus: 'Open' }]);

    // Another start (or the board screen) moved the issue after this call read the board.
    const conflict = Object.assign(new Error('Issue ISSUE-1 is "In Progress", not "Open"'), { code: 'ISSUE_STATUS_CONFLICT' });
    const raced = makeDeps({ updateIssue: vi.fn(async () => { throw conflict; }) });
    const res = await run(capture(raced), HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'ISSUE-1', action: 'quick-fix' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/Nothing was started.*"In Progress", not "Open"/);
    expect(raced.hubCreate).not.toHaveBeenCalled();

    const story = makeDeps({ updateStoryStatus: vi.fn(async () => { throw Object.assign(new Error('Story story-61.3 is "In Progress", not "Approved"'), { code: 'STORY_STATUS_CONFLICT' }); }) });
    const res2 = await run(capture(story), HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'story-61.3', action: 'start-dev' });
    expect(vi.mocked(story.updateStoryStatus).mock.calls[0]).toEqual(['/abs/proj', 'story-61.3', 'In Progress', 'Approved']);
    expect(res2.content[0].text).toMatch(/Nothing was started/);
    expect(story.hubCreate).not.toHaveBeenCalled();
  });
});

describe('SR-B v2 #17: board writes ask the relocation window', () => {
  afterEach(() => relocationGate.resetForTests());

  it('every write tool refuses a project being moved and writes nothing; reads still answer', async () => {
    relocationGate.enter({ relocationId: 'r1', slugs: ['other-proj'], paths: ['/abs/other'] });
    const deps = makeDeps();
    const tools = capture(deps);
    const calls: Array<[string, Record<string, unknown>]> = [
      [HAMMOC_BOARD_ISSUE_CREATE_TOOL, { title: 'x' }],
      [HAMMOC_BOARD_UPDATE_TOOL, { issueId: 'ISSUE-1', title: 't' }],
      [HAMMOC_BOARD_STORY_STATUS_TOOL, { storyId: 'story-61.3', status: 'Done' }],
      [HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'story-61.3', action: 'start-dev' }],
      [HAMMOC_BOARD_ISSUE_DELETE_TOOL, { issueId: 'ISSUE-1', confirm: 'ISSUE-1' }],
      [HAMMOC_BOARD_ATTACHMENT_DELETE_TOOL, { issueId: 'ISSUE-1', filename: 'a1.png', confirm: 'ISSUE-1/a1.png' }],
      [HAMMOC_BOARD_ISSUES_MIGRATE_TOOL, { confirm: 'other-proj' }],
    ];
    for (const [name, args] of calls) {
      const res = await run(tools, name, { ...args, projectSlug: 'other-proj' });
      expect(res.isError, name).toBe(true);
      expect(res.content[0].text, name).toMatch(/Project "other-proj" is being moved/);
    }
    for (const write of [deps.createIssue, deps.updateIssue, deps.updateStoryStatus, deps.deleteIssue, deps.removeAttachment, deps.migrateIssues, deps.hubCreate]) {
      expect(write).not.toHaveBeenCalled();
    }
    // The calling session's own project is not in the window.
    expect((await run(tools, HAMMOC_BOARD_ISSUE_CREATE_TOOL, { title: 'x' })).isError).toBeUndefined();
    expect((await run(tools, HAMMOC_BOARD_LIST_TOOL, { projectSlug: 'other-proj' })).isError).toBeUndefined();
  });

  it('a move that enters its window mid-launch waits for the status change and its undo', async () => {
    let settled = false;
    let settling: Promise<void> | undefined;
    const refuse = vi.fn(async () => {
      relocationGate.enter({ relocationId: 'r1', slugs: ['proj'], paths: ['/abs/proj'] });
      settling = relocationGate.settleRequests(['proj']).then(() => { settled = true; });
      throw new HubError(HUB_ERRORS.INVALID_LABEL, 'project is being moved');
    });
    const settledAtWrite: boolean[] = [];
    const deps = makeDeps({
      hubCreate: refuse,
      updateIssue: vi.fn(async (_p, id) => { settledAtWrite.push(settled); return board().find((i) => i.id === id)!; }),
    });
    const res = await run(capture(deps), HAMMOC_BOARD_CARD_ACTION_TOOL, { itemId: 'ISSUE-1', action: 'quick-fix' });
    expect(res.content[0].text).toMatch(/undone \(back to "Open"\)/);
    expect(settledAtWrite).toEqual([false, false]);
    await settling;
    expect(settled).toBe(true);
  });
});
