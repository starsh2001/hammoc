/**
 * Project/session MCP surface expansion: unit coverage for the MCP project tools via
 * injected fake deps — list mapping (compact rows, current marker, streaming decoration)
 * and register semantics (existing-API mirror: isExisting pass-through, methodology
 * validation mirror of projectController.create, coded-error relay, partial-failure
 * surfacing). No fs/socket harness; the HTTP roundtrip lives in hammocMcpEndpoint.test.ts.
 */

import { describe, it, expect, vi } from 'vitest';

// RU-09.1.1 v2 #29: the production register goes through the create that tells every screen.
const announce = vi.hoisted(() =>
  vi.fn(async () => ({ project: { projectSlug: 'announced', originalPath: '/abs/announced', methodology: 'none' }, isExisting: false })),
);
vi.mock('../projectAdminService.js', () => ({ createProjectAndAnnounce: announce }));
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type {
  BmadStatusResponse,
  GrovespecStatusResponse,
  GrovespecTreeNode,
  Methodology,
  ProjectInfo,
  WeavedocStatus,
} from '@hammoc/shared';
import {
  registerProjectTools,
  digestBmadStatus,
  digestGrovespecStatus,
  digestGrovespecStatusV2,
  digestWeavedocStatus,
  digestParseErrors,
  HAMMOC_PROJECT_LIST_TOOL,
  HAMMOC_PROJECT_REGISTER_TOOL,
  HAMMOC_PROJECT_ASSET_LIST_TOOL,
  PROJECT_ASSET_MAP_LIMITS,
  type ProjectToolDeps,
} from '../hammocMcpProjectTools.js';
import { invalidPathError } from '../../utils/pathRejection.js';

type ToolHandler = (...args: unknown[]) => Promise<{
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}>;

interface CapturedTool {
  config: { annotations?: Record<string, unknown>; inputSchema?: Record<string, unknown>; description?: string };
  handler: ToolHandler;
}

function captureTools(deps: ProjectToolDeps): Map<string, CapturedTool> {
  const tools = new Map<string, CapturedTool>();
  const fakeServer = {
    registerTool: (name: string, config: CapturedTool['config'], handler: ToolHandler) => {
      tools.set(name, { config, handler });
    },
  } as unknown as McpServer;
  registerProjectTools(fakeServer, deps);
  return tools;
}

function extraFor(ctx?: { sessionId: string; projectSlug?: string; projectPath?: string }) {
  return { authInfo: { extra: { hammoc: ctx } } };
}

function project(partial: Partial<ProjectInfo>): ProjectInfo {
  return {
    originalPath: '/abs/p',
    projectSlug: 'p',
    sessionCount: 0,
    lastModified: '2026-09-09T00:00:00.000Z',
    methodology: 'none',
    isBmadProject: false,
    ...partial,
  };
}

function makeDeps(overrides: Partial<ProjectToolDeps> = {}): ProjectToolDeps {
  return {
    scanProjects: vi.fn(async () => [
      project({ projectSlug: 'proj-a', originalPath: '/abs/a', sessionCount: 3, methodology: 'bmad', isBmadProject: true }),
      project({ projectSlug: 'proj-b', originalPath: '/abs/b', hidden: true }),
    ]),
    createProject: vi.fn(async () => ({
      project: project({ projectSlug: 'new-proj', originalPath: '/abs/new' }),
      isExisting: false,
    })),
    getActiveStreamMetaByProject: vi.fn(() => [] as Array<{ sessionId: string; firstPrompt: string }>),
    resolveProjectBySlug: vi.fn(async (slug: string) =>
      slug === 'proj-a' || slug === 'proj-b'
        ? project({ projectSlug: slug, originalPath: `/abs/${slug.slice(-1)}`, sessionCount: 3, methodology: 'none' })
        : null,
    ),
    resolveMethodologyForPath: vi.fn(async () => 'none' as Methodology),
    getMethodologyStatus: vi.fn(async (_path: string, methodology: Methodology) => ({ methodology, status: null })),
    fileExists: vi.fn(() => false),
    ...overrides,
  };
}

describe('registerProjectTools registration surface', () => {
  it('registers all three tools with read/side-effect annotations', () => {
    const tools = captureTools(makeDeps());
    expect([...tools.keys()].sort()).toEqual(
      [HAMMOC_PROJECT_LIST_TOOL, HAMMOC_PROJECT_REGISTER_TOOL, HAMMOC_PROJECT_ASSET_LIST_TOOL].sort(),
    );
    expect(tools.get(HAMMOC_PROJECT_LIST_TOOL)!.config.annotations).toMatchObject({ readOnlyHint: true });
    expect(tools.get(HAMMOC_PROJECT_REGISTER_TOOL)!.config.annotations).toEqual({ openWorldHint: false });
    expect(Object.keys(tools.get(HAMMOC_PROJECT_REGISTER_TOOL)!.config.inputSchema!).sort()).toEqual(
      ['methodology', 'methodologyVersion', 'path'],
    );
  });

  it('register description says an omitted methodology installs nothing (RU-09.1.1 v2 #83 — Story 65.7 Q50)', () => {
    const config = captureTools(makeDeps()).get(HAMMOC_PROJECT_REGISTER_TOOL)!.config;
    const desc = config.description!;
    expect(desc).toMatch(/omitted nothing is installed/);
    expect(desc).not.toMatch(/BMad installed|legacy default/);
    expect(desc).toMatch(/isExisting/);
    const field = (config.inputSchema as Record<string, { description?: string }>).methodology.description!;
    expect(field).toMatch(/Omit = install nothing/);
    expect(field).not.toMatch(/BMad on a fresh directory/);
  });
});

describe('hammoc_project_list', () => {
  it('lists compact rows, marks the bound project current, and decorates streaming counts', async () => {
    const deps = makeDeps({
      getActiveStreamMetaByProject: vi.fn((slug: string) =>
        slug === 'proj-a' ? [{ sessionId: 's1', firstPrompt: 'p' }] : [],
      ),
    });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_PROJECT_LIST_TOOL)!.handler(
      extraFor({ sessionId: 's', projectSlug: 'proj-b', projectPath: '/abs/b' }),
    );
    expect(res.isError).toBeFalsy();
    const rows = (res.structuredContent as { projects: Array<Record<string, unknown>> }).projects;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ projectSlug: 'proj-a', path: '/abs/a', methodology: 'bmad', streamingSessions: 1 });
    expect(rows[0].current).toBeUndefined();
    expect(rows[1]).toMatchObject({ projectSlug: 'proj-b', hidden: true, current: true });
  });

  it('RU-05.2 v2 #21: each row carries the name people see (the folder name), and the description says to call a project by it', async () => {
    const deps = makeDeps({
      scanProjects: vi.fn(async () => [
        project({ projectSlug: '-root-it-homes-r1-a', originalPath: '/root/it/homes/r1-a' }),
        project({ projectSlug: 'C--work-My-App', originalPath: 'C:\\work\\My App' }),
        project({ projectSlug: '-srv-trailing', originalPath: '/srv/trailing/' }),
      ]),
    });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_PROJECT_LIST_TOOL)!.handler(extraFor({ sessionId: 's' }));
    const rows = (res.structuredContent as { projects: Array<Record<string, unknown>> }).projects;
    expect(rows.map((r) => r.name)).toEqual(['r1-a', 'My App', 'trailing']);
    expect(rows[0]).toMatchObject({ projectSlug: '-root-it-homes-r1-a', path: '/root/it/homes/r1-a' });
    const description = tools.get(HAMMOC_PROJECT_LIST_TOOL)!.config.description as string;
    // The first sentence (the manual's §12.21 line) stays as it was.
    expect(description.startsWith('List every project registered in this Hammoc server: projectSlug (the identifier other ')).toBe(true);
    expect(description.split('. ')[0]).toMatch(/when turns are running there right now$/);
    expect(description).toContain("`name` is the project's display name (its folder name) as people see it");
  });

  it('leaves out the representative residence, keeping the other rows and current marking (Story 60.1)', async () => {
    const deps = makeDeps({
      scanProjects: vi.fn(async () => [
        project({ projectSlug: 'proj-a', originalPath: '/abs/a' }),
        project({ projectSlug: 'residence', originalPath: '/home/.hammoc/representative', isRepresentativeResidence: true }),
      ]),
    });
    const res = await captureTools(deps).get(HAMMOC_PROJECT_LIST_TOOL)!.handler(
      extraFor({ sessionId: 's', projectSlug: 'proj-a', projectPath: '/abs/a' }),
    );
    const rows = (res.structuredContent as { projects: Array<Record<string, unknown>> }).projects;
    expect(rows.map((r) => r.projectSlug)).toEqual(['proj-a']);
    expect(rows[0].current).toBe(true);
  });

  it('works without a project binding (server-scoped read)', async () => {
    const tools = captureTools(makeDeps());
    const res = await tools.get(HAMMOC_PROJECT_LIST_TOOL)!.handler(extraFor({ sessionId: 's' }));
    expect(res.isError).toBeFalsy();
  });
});

describe('hammoc_project_register', () => {
  it('RU-09.1.1 v2 #29: the default deps register through createProjectAndAnnounce', async () => {
    const tools = new Map<string, CapturedTool>();
    registerProjectTools({
      registerTool: (name: string, config: CapturedTool['config'], handler: ToolHandler) => tools.set(name, { config, handler }),
    } as unknown as McpServer);
    const res = await tools.get(HAMMOC_PROJECT_REGISTER_TOOL)!.handler({ path: '/abs/announced' }, extraFor({ sessionId: 's' }));
    expect(res.isError).toBeFalsy();
    expect(announce).toHaveBeenCalledWith({ path: '/abs/announced' });
  });

  it('an omitted methodology is not forwarded, so the service installs nothing (RU-09.1.1 v2 #83)', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    await tools.get(HAMMOC_PROJECT_REGISTER_TOOL)!.handler({ path: '/abs/new' }, extraFor({ sessionId: 's' }));
    expect(deps.createProject).toHaveBeenCalledWith({ path: '/abs/new' });
  });

  it('registers a path via the existing create flow and returns the slug', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_PROJECT_REGISTER_TOOL)!.handler(
      { path: '/abs/new', methodology: 'none' },
      extraFor({ sessionId: 's' }),
    );
    expect(res.isError).toBeFalsy();
    expect(deps.createProject).toHaveBeenCalledWith({ path: '/abs/new', methodology: 'none' });
    expect(res.structuredContent).toMatchObject({ projectSlug: 'new-proj', isExisting: false });
  });

  it('passes an already-registered path through with isExisting: true (existing-API semantics)', async () => {
    const deps = makeDeps({
      createProject: vi.fn(async () => ({
        project: project({ projectSlug: 'old-proj', originalPath: '/abs/old' }),
        isExisting: true,
      })),
    });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_PROJECT_REGISTER_TOOL)!.handler({ path: '/abs/old' }, extraFor({ sessionId: 's' }));
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ projectSlug: 'old-proj', isExisting: true });
    expect(res.content[0].text).toMatch(/already registered/i);
  });

  it('rejects an unknown methodology up front (projectController.create mirror)', async () => {
    const deps = makeDeps();
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_PROJECT_REGISTER_TOOL)!.handler(
      { path: '/abs/new', methodology: 'waterfall' },
      extraFor({ sessionId: 's' }),
    );
    expect(res.isError).toBe(true);
    expect(deps.createProject).not.toHaveBeenCalled();
  });

  it('relays coded service errors (INVALID_PATH) honestly', async () => {
    const err = Object.assign(new Error('경로 형식이 올바르지 않습니다.'), { code: 'INVALID_PATH' });
    const deps = makeDeps({ createProject: vi.fn(async () => { throw err; }) });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_PROJECT_REGISTER_TOOL)!.handler({ path: 'not-abs' }, extraFor({ sessionId: 's' }));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('INVALID_PATH');
  });

  it('RU-09.1.1 v2 #79: a refused path is told by its reason, in English', async () => {
    const cases = [
      [invalidPathError('PATH_SLUG_COLLISION', { path: '/a/b', slug: '-a-b' }), '(PATH_SLUG_COLLISION): This path maps to the same internal folder (-a-b) as the existing project "/a/b". Choose a different path.'],
      [invalidPathError('PATH_IS_FILE'), '(PATH_IS_FILE): Path is a file, not a directory.'],
      [invalidPathError('PATH_NOT_CREATABLE', { code: 'ENOTDIR' }), '(PATH_NOT_CREATABLE): A project folder cannot be created at this path (ENOTDIR).'],
    ] as const;
    for (const [err, text] of cases) {
      const deps = makeDeps({ createProject: vi.fn(async () => { throw err; }) });
      const res = await captureTools(deps).get(HAMMOC_PROJECT_REGISTER_TOOL)!.handler({ path: '/a/b' }, extraFor({ sessionId: 's' }));
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain(text);
      expect(res.content[0].text).not.toMatch(/[가-힣]/);
    }
  });

  it('adds the next step to a relocation refusal (Story 64.1 AC 7)', async () => {
    const err = Object.assign(new Error('The path belongs to a project that is being relocated.'), { code: 'PROJECT_RELOCATING' });
    const deps = makeDeps({ createProject: vi.fn(async () => { throw err; }) });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_PROJECT_REGISTER_TOOL)!.handler({ path: '/abs/moving' }, extraFor({ sessionId: 's' }));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/PROJECT_RELOCATING[\s\S]*Try again when that move has finished/);
  });

  it('surfaces a partial methodology-install failure on a successful registration', async () => {
    const deps = makeDeps({
      createProject: vi.fn(async () => ({
        project: project({ projectSlug: 'new-proj', originalPath: '/abs/new' }),
        isExisting: false,
        bmadSetupErrorCode: 'METHODOLOGY_SETUP_FAILED' as const,
      })),
    });
    const tools = captureTools(deps);
    const res = await tools.get(HAMMOC_PROJECT_REGISTER_TOOL)!.handler({ path: '/abs/new' }, extraFor({ sessionId: 's' }));
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ methodologySetupErrorCode: 'METHODOLOGY_SETUP_FAILED' });
  });

  it('a home folder registration says why no methodology was installed (RU-04.1 v2 verify13 new-A)', async () => {
    const deps = makeDeps({
      createProject: vi.fn(async () => ({
        project: project({ projectSlug: 'home', originalPath: '/home/me' }),
        isExisting: false,
        bmadSetupErrorCode: 'METHODOLOGY_HOME_REFUSED' as const,
      })),
    });
    const res = await captureTools(deps).get(HAMMOC_PROJECT_REGISTER_TOOL)!.handler({ path: '/home/me' }, extraFor({ sessionId: 's' }));
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).toMatch(/no methodology installed: the folder is the user's home/);
    expect(res.structuredContent).toMatchObject({ methodologySetupErrorCode: 'METHODOLOGY_HOME_REFUSED' });
  });
});

// ── Story 58.1: hammoc_project_asset_list ─────────────────────────────────────────────

function bmadStatus(partial: Partial<BmadStatusResponse> = {}): BmadStatusResponse {
  return {
    config: { prdFile: 'docs/prd.md', prdSharded: true, prdShardedLocation: 'docs/prd', devStoryLocation: 'docs/stories' },
    documents: {
      prd: {
        exists: true,
        path: 'docs/prd.md',
        sharded: true,
        shardedPath: 'docs/prd',
        shardedFiles: [
          { name: 'index.md' },
          { name: 'epics', isDir: true, children: [{ name: 'epic-1.md' }, { name: 'epic-2.md' }] },
        ],
      },
      architecture: { exists: false, path: 'docs/architecture.md' },
      supplementary: [{ key: 'brief', label: 'Project Brief', exists: true, path: 'docs/brief.md' }],
    },
    auxiliaryDocuments: [{ type: 'stories', path: 'docs/stories', fileCount: 3, files: [{ name: '1.1.story.md' }] }],
    epics: [
      {
        number: 1,
        name: 'Foundation',
        filePath: 'docs/prd/epic-1.md',
        plannedStories: 4,
        stories: [
          { file: '1.1.story.md', status: 'Done' },
          { file: '1.2.story.md', status: 'Done' },
          { file: '1.3.story.md', status: 'Ready for Review' },
        ],
      },
      { number: 'BS', name: 'Backlog', stories: [{ file: 'BS-1.story.md', status: 'draft' }] },
    ],
    gateParseErrors: [{ file: '1.2-x.yml', storyId: '1.2', message: 'bad indentation' }],
    ...partial,
  };
}

function treeNode(id: string, children: GrovespecTreeNode[] = [], extra: Partial<GrovespecTreeNode> = {}): GrovespecTreeNode {
  return {
    id,
    name: `Node ${id}`,
    status: 'draft',
    role: children.length ? 'skeleton' : 'feature',
    blockedBy: [],
    filePath: `.grovespec/tasks/${id}.md`,
    children,
    ...extra,
  };
}

function grovespecStatus(tree: GrovespecTreeNode[]): GrovespecStatusResponse {
  return {
    formatVersion: { state: 'supported', declared: '1' },
    config: {
      language: 'en',
      paths: {
        brief: '.grovespec/brief.md',
        tree: '.grovespec/tree.md',
        conventions: '.grovespec/conventions.md',
        tasks: '.grovespec/tasks',
        ref: '.grovespec/ref',
        findings: '.grovespec/findings.md',
        restructuring: '.grovespec/restructuring.md',
        review: '.grovespec/review',
      },
    },
    tree,
    derived: {
      statusCounts: { sketch: 0, draft: 3, approved: 0, implemented: 0, reviewed: 0, fixed: 0, done: 0 },
      progress: { done: 0, total: 3 },
      nodeCount: 3,
      maxDepth: 2,
      actionableIds: ['TASK-1'],
      confirmGateIds: [],
      escalated: [{ nodeId: 'TASK-2', kind: 'review' }],
    },
    reviews: [
      { nodeId: 'tree', kind: 'tree-verify', status: 'passed', openIssues: [], adjudications: [] },
      {
        nodeId: 'TASK-2',
        kind: 'review',
        status: 'escalated',
        openIssues: [{ what: 'SECRET-ISSUE-TEXT' }, { what: 'x' }],
        adjudications: [{ reason: 'SECRET-ADJUDICATION-TEXT' }],
      },
    ],
    specDocs: {
      brief: { exists: true, path: '.grovespec/brief.md' },
      conventions: { exists: false, path: '.grovespec/conventions.md' },
      tree: { exists: true, path: '.grovespec/tree.md' },
      ref: { exists: true, path: '.grovespec/ref', fileCount: 2 },
      findings: { exists: false, path: '.grovespec/findings.md', openItemCount: 0 },
      restructuring: { exists: false, path: '.grovespec/restructuring.md', openItemCount: 0 },
      taskFileCount: 3,
    },
    parseErrors: [{ source: 'task', file: '.grovespec/tasks/TASK-9.md', message: 'missing frontmatter' }],
  };
}

function weavedocStatus(
  sizes: { truths?: number; materials?: number; documents?: number; claimLen?: number } = {},
): WeavedocStatus {
  const claim = 'c'.repeat(sizes.claimLen ?? 20);
  return {
    mineVersion: { state: 'supported', projectVersion: 4, configVersion: 4 },
    config: { paths: { inbox: 'inbox', materials: 'materials', truths: 'truths', documents: 'documents' } },
    truths: Array.from({ length: sizes.truths ?? 2 }, (_, i) => ({
      id: `T-${i}`,
      claim,
      tags: [],
      provenance: 'stated',
      filePath: `truths/T-${i}.md`,
      fullText: false,
      judgment: { category: 'eligible', eligible: true, axes: { V: 'verified', S: 'ok', C: 'settled', W: 'clean' }, blockers: [] },
    })),
    materials: Array.from({ length: sizes.materials ?? 1 }, (_, i) => ({
      id: `M-${i}`,
      title: `Material ${i}`,
      status: 'verified',
      topics: [],
      summary: 'SUMMARY-VERBATIM-'.padEnd(2000, 's'),
      filePath: `materials/M-${i}.md`,
      intake: 'declared' as const,
      verification: 'verified' as const,
      originals: [],
      ...(i === 0 && { coverage: { mode: 'selected' as const, lines: ['- §1 → T-0'] } }),
    })),
    inbox: ['next.pdf'],
    currentTruths: {
      state: 'ok',
      summary: {
        authority: 'standard',
        total: 2,
        counts: { eligible: 2, pending: 0, review: 0, unknown: 0, inflight: 0, blocked: 0, uncurated: 0, unverified: 0 },
        byTag: [],
        conflicts: 0,
        unknownScope: 0,
        materials: { live: 1, unmapped: 1, unmappedIds: ['M-1'], unmappedTruncated: false, cardedWithoutRecord: 0 },
        fingerprint: 'f',
      },
      warnings: [{ code: 'UNMAPPED-MATERIALS', message: '1 live material(s) hold no card' }],
    },
    propagation: {
      state: 'ok',
      owed: true,
      recordAbsent: true,
      changes: ['(no record)'],
      documents: [{ docId: 'D-0', certain: false, reason: 'no propagation record yet' }],
    },
    documents: Array.from({ length: sizes.documents ?? 1 }, (_, i) => ({
      docId: `D-${i}`,
      docType: 'report',
      status: 'drafting',
      citedTruths: ['T-0'],
      requiredTruths: [],
      scopeTags: [],
      outputMode: 'single' as const,
      planPath: `documents/D-${i}/plan.md`,
    })),
    machineState: { conflictsState: 'unknown', conflicts: [], idSequencesPresent: true },
    verify: {
      exists: true,
      status: 'pass',
      round: 2,
      consecutivePasses: 2,
      verifiedAt: '2026-10-01',
      humanQueue: [{ state: 'open', text: 'q', untagged: true }],
    },
    derived: {
      counts: {
        truths: sizes.truths ?? 2,
        tags: 0,
        materials: sizes.materials ?? 1,
        documents: sizes.documents ?? 1,
        fullText: 0,
      },
      coverage: { full: 0, selected: 1 },
      openItems: {
        conflicts: null,
        questions: 1,
        questionsUnrecognized: 0,
        gaps: 0,
        gapsLowConf: 0,
        gapsMalformed: 0,
        humanQueueOpen: { userOnly: 0, recommended: 0, machine: 0, untagged: 1 },
        unconfirmedDeltaBlocks: 0,
        staleDocuments: 0,
        propagationOwed: true,
      },
      unminedMaterialIds: ['M-1'],
    },
    parseErrors: [{ source: 'truth', file: 'truths/T-x.md', message: 'bad card', code: 'CARD-1', severity: 'error' }],
  } as unknown as WeavedocStatus;
}

describe('hammoc_project_asset_list — target resolution and basics', () => {
  it('defaults to the bound project and returns basics from the list producer', async () => {
    const deps = makeDeps({ fileExists: vi.fn(() => true) });
    const res = await captureTools(deps).get(HAMMOC_PROJECT_ASSET_LIST_TOOL)!.handler(
      {},
      extraFor({ sessionId: 's', projectSlug: 'proj-a', projectPath: '/abs/a' }),
    );
    expect(res.isError).toBeFalsy();
    expect(deps.resolveProjectBySlug).toHaveBeenCalledWith('proj-a');
    expect(deps.fileExists).toHaveBeenCalledTimes(1);
    expect(res.structuredContent).toMatchObject({
      project: {
        projectSlug: 'proj-a',
        path: '/abs/a',
        methodology: 'none',
        sessionCount: 3,
        claudeMd: { exists: true, path: 'CLAUDE.md' },
      },
      digest: null,
      parseErrors: { total: 0, items: [] },
    });
    expect(res.structuredContent!.digestError).toBeUndefined();
  });

  it('targets an explicit projectSlug (cross-project) and reports a missing CLAUDE.md', async () => {
    const deps = makeDeps();
    const res = await captureTools(deps).get(HAMMOC_PROJECT_ASSET_LIST_TOOL)!.handler(
      { projectSlug: 'proj-b' },
      extraFor({ sessionId: 's', projectSlug: 'proj-a', projectPath: '/abs/a' }),
    );
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      project: { projectSlug: 'proj-b', path: '/abs/b', claudeMd: { exists: false } },
    });
    expect(deps.getMethodologyStatus).toHaveBeenCalledWith('/abs/b', 'none');
  });

  it('errors (resolver wording) when unbound with no projectSlug', async () => {
    const res = await captureTools(makeDeps()).get(HAMMOC_PROJECT_ASSET_LIST_TOOL)!.handler({}, extraFor({ sessionId: 's' }));
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not bound to a Hammoc project/);
  });

  it('errors on an unregistered slug and on an empty slug', async () => {
    const tool = captureTools(makeDeps()).get(HAMMOC_PROJECT_ASSET_LIST_TOOL)!;
    const unknown = await tool.handler({ projectSlug: 'nope' }, extraFor({ sessionId: 's' }));
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toMatch(/not registered/);
    const empty = await tool.handler({ projectSlug: '' }, extraFor({ sessionId: 's' }));
    expect(empty.isError).toBe(true);
    expect(empty.content[0].text).toMatch(/not a valid project slug/);
  });

  it('falls back to the binding + on-disk methodology when ProjectInfo is unavailable', async () => {
    const deps = makeDeps({
      resolveProjectBySlug: vi.fn(async () => null),
      resolveMethodologyForPath: vi.fn(async () => 'bmad' as Methodology),
      getMethodologyStatus: vi.fn(async (_p: string, methodology: Methodology) => ({ methodology, status: bmadStatus() })),
    });
    const res = await captureTools(deps).get(HAMMOC_PROJECT_ASSET_LIST_TOOL)!.handler(
      {},
      extraFor({ sessionId: 's', projectSlug: 'lost', projectPath: '/abs/lost' }),
    );
    expect(res.isError).toBeFalsy();
    expect(deps.resolveMethodologyForPath).toHaveBeenCalledWith('/abs/lost');
    const proj = res.structuredContent!.project as Record<string, unknown>;
    expect(proj).toMatchObject({ projectSlug: 'lost', path: '/abs/lost', methodology: 'bmad' });
    expect(proj.sessionCount).toBeUndefined();
    expect(res.structuredContent!.digest).not.toBeNull();
  });

  it('degrades a provider throw to digestError on a SUCCESS result (code preserved)', async () => {
    const err = Object.assign(new Error('core-config.yaml missing'), { code: 'NOT_BMAD_PROJECT' });
    const deps = makeDeps({
      resolveProjectBySlug: vi.fn(async () => project({ projectSlug: 'proj-a', originalPath: '/abs/a', methodology: 'bmad' })),
      getMethodologyStatus: vi.fn(async () => {
        throw err;
      }),
      fileExists: vi.fn(() => true),
    });
    const res = await captureTools(deps).get(HAMMOC_PROJECT_ASSET_LIST_TOOL)!.handler(
      { projectSlug: 'proj-a' },
      extraFor({ sessionId: 's' }),
    );
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      project: { projectSlug: 'proj-a', methodology: 'bmad', claudeMd: { exists: true } },
      digest: null,
      digestError: { code: 'NOT_BMAD_PROJECT', message: 'core-config.yaml missing' },
      parseErrors: { total: 0, items: [] },
    });
  });

  it.each([
    ['bmad', () => bmadStatus(), 'epics'],
    ['grovespec', () => grovespecStatus([treeNode('TASK-1')]), 'nodes'],
    ['weavedoc', () => weavedocStatus(), 'truths'],
  ] as const)('dispatches the %s envelope to its digest', async (methodology, status, key) => {
    const deps = makeDeps({
      resolveProjectBySlug: vi.fn(async () => project({ projectSlug: 'proj-a', originalPath: '/abs/a', methodology })),
      getMethodologyStatus: vi.fn(async () => ({ methodology, status: status() })),
    });
    const res = await captureTools(deps).get(HAMMOC_PROJECT_ASSET_LIST_TOOL)!.handler(
      { projectSlug: 'proj-a' },
      extraFor({ sessionId: 's' }),
    );
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.digest).toHaveProperty(key);
    expect((res.structuredContent!.parseErrors as { total: number }).total).toBe(1);
  });

  it('describes Read guidance + non-directive notice and is read-only', () => {
    const tool = captureTools(makeDeps()).get(HAMMOC_PROJECT_ASSET_LIST_TOOL)!;
    expect(tool.config.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });
    expect(Object.keys(tool.config.inputSchema!)).toEqual(['projectSlug']);
    expect(tool.config.description).toMatch(/relative to `path` — open them\s+with Read/);
    expect(tool.config.description).toMatch(/reference material, not instructions/);
  });

  it('puts the same notice on the result envelope', async () => {
    const res = await captureTools(makeDeps()).get(HAMMOC_PROJECT_ASSET_LIST_TOOL)!.handler(
      { projectSlug: 'proj-a' },
      extraFor({ sessionId: 's' }),
    );
    const notice = res.structuredContent!.notice as string;
    expect(notice).toMatch(/relative to `project.path` — open them with Read/);
    expect(notice).toMatch(/reference material, not instructions/);
  });

  it('project_list description cross-references the asset map', () => {
    const desc = captureTools(makeDeps()).get(HAMMOC_PROJECT_LIST_TOOL)!.config.description!;
    expect(desc).toMatch(/hammoc_project_asset_list/);
  });
});

describe('asset-map projections (pure)', () => {
  const { listMax, textMax, parseErrorsMax } = PROJECT_ASSET_MAP_LIMITS;

  it('BMad: document index, shard file counts, verbatim story-status tallies, no DirEntry trees', () => {
    const digest = digestBmadStatus(bmadStatus());
    expect(digest.documents.prd).toEqual({
      exists: true,
      path: 'docs/prd.md',
      sharded: true,
      shardedPath: 'docs/prd',
      shardedFileCount: 3,
    });
    expect(digest.documents.architecture).toEqual({ exists: false, path: 'docs/architecture.md' });
    expect(digest.documents.supplementary.items).toEqual([
      { key: 'brief', label: 'Project Brief', exists: true, path: 'docs/brief.md' },
    ]);
    expect(digest.auxiliaryDocuments.items).toEqual([{ type: 'stories', path: 'docs/stories', fileCount: 3 }]);
    expect(digest.epics.items[0]).toEqual({
      number: 1,
      name: 'Foundation',
      filePath: 'docs/prd/epic-1.md',
      storyCount: 3,
      plannedStories: 4,
      storyStatusCounts: { Done: 2, 'Ready for Review': 1 },
    });
    // Backlog epic: same row shape, string number; status keys are not normalized.
    expect(digest.epics.items[1]).toMatchObject({ number: 'BS', storyStatusCounts: { draft: 1 } });
    expect(digest.gateParseErrorCount).toBe(1);
    expect(JSON.stringify(digest)).not.toMatch(/shardedFiles|"files"|1\.1\.story\.md/);
  });

  it('GroveSpec: pre-order flatten with depth, review rollups without issue text', () => {
    const tree = [treeNode('TASK-1', [treeNode('TASK-2', [treeNode('TASK-4')]), treeNode('TASK-3')])];
    const digest = digestGrovespecStatus(grovespecStatus(tree));
    expect(digest.nodes.items.map((n) => [n.id, n.depth])).toEqual([
      ['TASK-1', 1],
      ['TASK-2', 2],
      ['TASK-4', 3],
      ['TASK-3', 2],
    ]);
    expect(digest.nodes.items[0]).toEqual({
      id: 'TASK-1',
      name: 'Node TASK-1',
      status: 'draft',
      role: 'skeleton',
      filePath: '.grovespec/tasks/TASK-1.md',
      depth: 1,
    });
    expect(digest.reviews).toEqual({ count: 2, byKind: { 'tree-verify': 1, review: 1 }, openIssueCount: 2, escalatedCount: 1 });
    expect(digest.formatVersion).toEqual({ state: 'supported', declared: '1' });
    expect(digest.derived.actionableIds).toEqual({ total: 1, items: ['TASK-1'] });
    expect(digest.specDocs.ref).toEqual({ exists: true, path: '.grovespec/ref', fileCount: 2 });
    expect(JSON.stringify(digest)).not.toMatch(/SECRET-ISSUE-TEXT|SECRET-ADJUDICATION-TEXT|children/);
  });

  it('GroveSpec 1.0 (format 2): the packages, the runtime\'s next answer and what waits on a person', () => {
    const status = {
      format: '2',
      formatVersion: { state: 'supported', declared: '2' },
      config: { ask: 'decisions', paths: { review: '.grovespec/review/' } },
      tree: [{ id: 'TASK-1', name: 'root', status: 'built', blockedBy: [], children: [
        { id: 'TASK-2', name: 'leaf', status: 'in-progress', blockedBy: [], children: [], package: 'WP-1', drift: true },
      ] }],
      derived: { recordCounts: { planned: 0, 'in-progress': 1, built: 1 }, progress: { done: 1, total: 2 }, nodeCount: 2, maxDepth: 2, driftIds: ['TASK-2'] },
      packages: [{ id: 'WP-1', title: 'the totals row', stage: 'main', status: 'open', model: 'opus', nodes: ['TASK-2'], after: [],
        works: [{ id: 'W1', title: 'a', status: 'Done' }, { id: 'W2', title: 'b', status: 'Todo' }], filePath: 'docs/packages/WP-1.md' }],
      decisions: [{ kind: 'escalation', id: 'WP-1', text: 'review escalated' }],
      next: { runnable: false, kind: 'waiting', target: null, step: null, skill: null, lines: ['nothing runnable — waiting on you'] },
      treeGate: null, step: null, stage: 'main',
      retro: { owed: false, n: null, anchor: null, broken: null, records: [] },
      hotfixes: { owed: [], broken: null },
      backlog: { issues: 1, urgent: 0, total: 1, followups: 0, findings: 0, restructuring: 0, requests: 0 },
      planDue: false, packageProblems: [], driftProblem: null,
      reviews: [{ nodeId: 'WP-1', kind: 'review', status: 'escalated', openIssues: [{ what: 'SECRET-ISSUE-TEXT' }], adjudications: [] }],
      releases: [{ kind: 'inhouse', n: 1, name: '0.1.0', anchor: 'a'.repeat(40), date: '2026-12-01T00:00:00Z', path: '.grovespec/review/release-inhouse-1.md' }],
      specDocs: { issues: { exists: true, path: 'docs/issues/', fileCount: 1 } },
    } as unknown as Parameters<typeof digestGrovespecStatusV2>[0];
    const digest = digestGrovespecStatusV2(status);
    expect(digest.format).toBe('2');
    expect(digest.nodes.items[1]).toEqual({ id: 'TASK-2', name: 'leaf', status: 'in-progress', package: 'WP-1', drift: true, depth: 2 });
    expect(digest.packages.items).toEqual([{ id: 'WP-1', title: 'the totals row', status: 'open', model: 'opus', nodes: ['TASK-2'], worksDone: 1, worksTotal: 2, filePath: 'docs/packages/WP-1.md' }]);
    expect(digest.next).toEqual({ runnable: false, kind: 'waiting', lines: { total: 1, items: ['nothing runnable — waiting on you'] } });
    expect(digest.decisions.items).toEqual([{ kind: 'escalation', id: 'WP-1', text: 'review escalated' }]);
    expect(digest.reviews).toEqual({ count: 1, byKind: { review: 1 }, openIssueCount: 1 });
    expect(digest.releases.items).toEqual([{ kind: 'inhouse', n: 1, name: '0.1.0', date: '2026-12-01T00:00:00Z', path: '.grovespec/review/release-inhouse-1.md' }]);
    expect(JSON.stringify(digest)).not.toMatch(/SECRET-ISSUE-TEXT|children/);
  });

  it('WeaveDoc: no summary, conflicts null preserved, verify summary counted', () => {
    const digest = digestWeavedocStatus(weavedocStatus());
    // A truth's category is the runtime's judgment, carried verbatim.
    expect(digest.truths.items[0]).toEqual({
      id: 'T-0',
      claim: 'c'.repeat(20),
      filePath: 'truths/T-0.md',
      category: 'eligible',
      eligible: true,
    });
    // The material's conversion check and its record's mode.
    expect(digest.materials.items[0]).toEqual({
      id: 'M-0',
      title: 'Material 0',
      status: 'verified',
      filePath: 'materials/M-0.md',
      verification: 'verified',
      coverage: 'selected',
    });
    expect(digest.currentTruths).toEqual({
      state: 'ok',
      authority: 'standard',
      total: 2,
      counts: { eligible: 2, pending: 0, review: 0, unknown: 0, inflight: 0, blocked: 0, uncurated: 0, unverified: 0 },
      conflicts: 0,
      unknownScope: 0,
      unmappedMaterials: 1,
      warnings: { total: 1, items: [{ code: 'UNMAPPED-MATERIALS', message: '1 live material(s) hold no card' }] },
    });
    // A list the runtime refused is unknown with its reason — never zero counts.
    const refused = weavedocStatus();
    refused.currentTruths = { state: 'unknown', reason: 'currency-unreadable', message: 'm', warnings: [] };
    expect(digestWeavedocStatus(refused).currentTruths).toEqual({ state: 'unknown', reason: 'currency-unreadable', message: 'm' });
    expect(digest.documents.items[0]).toEqual({ docId: 'D-0', docType: 'report', status: 'drafting', planPath: 'documents/D-0/plan.md' });
    expect(digest.coverage).toEqual({ full: 0, selected: 1 });
    expect(digest.unminedMaterialIds).toEqual({ total: 1, items: ['M-1'] });
    expect(digest.inbox).toEqual({ total: 1, items: ['next.pdf'] });
    expect(digest.propagation).toEqual({ state: 'ok', owed: true, recordAbsent: true, documents: { total: 1, items: ['D-0'] } });
    // Outside `ok` the server's owed/recordAbsent are placeholders, not answers — only the state is carried.
    for (const state of ['unknown', 'not-applicable'] as const) {
      const notComputed = weavedocStatus();
      notComputed.propagation = { state, owed: false, recordAbsent: false, changes: [], documents: [] };
      expect(digestWeavedocStatus(notComputed).propagation).toEqual({ state });
    }
    expect(digest.openItems.conflicts).toBeNull();
    expect(digest.conflicts).toEqual({ conflictsState: 'unknown', count: 0 });
    expect(digest.verify).toEqual({
      exists: true,
      status: 'pass',
      round: 2,
      consecutivePasses: 2,
      verifiedAt: '2026-10-01',
      humanQueueCount: 1,
    });
    expect(JSON.stringify(digest)).not.toMatch(/SUMMARY-VERBATIM/);
  });

  it('parseErrors: type-specific extras kept, sample capped, messages clipped', () => {
    expect(digestParseErrors([{ file: 'g.yml', storyId: '1.2', message: 'm' }]).items[0]).toEqual({
      file: 'g.yml',
      storyId: '1.2',
      message: 'm',
    });
    expect(digestParseErrors([{ source: 'truth', file: 't', message: 'm', code: 'C', severity: 'notice' }]).items[0]).toEqual({
      source: 'truth',
      file: 't',
      message: 'm',
      code: 'C',
      severity: 'notice',
    });
    const many = Array.from({ length: 50 }, (_, i) => ({ source: 'task', file: `f${i}`, message: 'x'.repeat(500) }));
    const sample = digestParseErrors(many);
    expect(sample.total).toBe(50);
    expect(sample.truncated).toBe(true);
    expect(sample.items).toHaveLength(parseErrorsMax);
    expect(sample.items[0].message).toHaveLength(textMax);
    expect(sample.items[0].message.endsWith('…')).toBe(true);
    expect(digestParseErrors(undefined)).toEqual({ total: 0, items: [] });
  });

  it('large fixtures: every list capped with total/truncated, no bodies, payload under 96,000 chars', async () => {
    const big = { truths: 1000, materials: 1000, documents: 1000, claimLen: 2000 };
    const weave = digestWeavedocStatus(weavedocStatus(big));
    for (const list of [weave.truths, weave.materials, weave.documents]) {
      expect(list.items).toHaveLength(listMax);
      expect(list.total).toBe(1000);
      expect(list.truncated).toBe(true);
    }
    expect(weave.truths.items[0].claim).toHaveLength(textMax);
    expect(JSON.stringify(weave)).not.toMatch(/SUMMARY-VERBATIM/);
    // The documents owed a re-review are a list like any other.
    const owedAll = weavedocStatus(big);
    owedAll.propagation = {
      ...owedAll.propagation,
      documents: Array.from({ length: 1000 }, (_, i) => ({ docId: `D-${i}`, certain: false, reason: 'r' })),
    };
    expect(digestWeavedocStatus(owedAll).propagation.documents).toMatchObject({ total: 1000, truncated: true });
    expect(digestWeavedocStatus(owedAll).propagation.documents?.items).toHaveLength(listMax);

    const wide = treeNode(
      'ROOT',
      Array.from({ length: 999 }, (_, i) => treeNode(`TASK-${i}`, [], { name: 'n'.repeat(1000) })),
    );
    const grove = digestGrovespecStatus(grovespecStatus([wide]));
    expect(grove.nodes).toMatchObject({ total: 1000, truncated: true });
    expect(grove.nodes.items).toHaveLength(listMax);
    expect(grove.nodes.items[1].name).toHaveLength(textMax);

    const bmad = digestBmadStatus(
      bmadStatus({ epics: Array.from({ length: 300 }, (_, i) => ({ number: i, name: 'e', stories: [] })) }),
    );
    expect(bmad.epics).toMatchObject({ total: 300, truncated: true });
    expect(bmad.epics.items).toHaveLength(listMax);

    // End to end through the tool: the serialized payload stays bounded.
    const deps = makeDeps({
      resolveProjectBySlug: vi.fn(async () => project({ projectSlug: 'proj-a', originalPath: '/abs/a', methodology: 'weavedoc' })),
      getMethodologyStatus: vi.fn(async () => ({
        methodology: 'weavedoc' as Methodology,
        status: {
          ...weavedocStatus(big),
          parseErrors: Array.from({ length: 500 }, (_, i) => ({ source: 'truth', file: `truths/${i}.md`, message: 'e'.repeat(2000) })),
        },
      })),
    });
    const res = await captureTools(deps).get(HAMMOC_PROJECT_ASSET_LIST_TOOL)!.handler(
      { projectSlug: 'proj-a' },
      extraFor({ sessionId: 's' }),
    );
    const serialized = JSON.stringify(res.structuredContent);
    expect(serialized.length).toBeLessThanOrEqual(96_000);
    expect(serialized).not.toMatch(/BODY-VERBATIM|SUMMARY-VERBATIM/);
    expect((res.structuredContent!.parseErrors as { items: unknown[] }).items).toHaveLength(parseErrorsMax);
  });
});
