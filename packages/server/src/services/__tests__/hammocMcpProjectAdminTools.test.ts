/**
 * Story 61.4: unit coverage for the Hammoc MCP project-admin tools via injected fake deps —
 * target resolution (own / another project, unknown slug, unbound, the representative's
 * residence, hidden projects, canonical slug), bounding, the settings tools (field → PATCH key,
 * the shared check, the R3 change against effective values), and the R5 confirm / own-project /
 * in-progress / global-target judgments through the real grade gate.
 */
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { z } from 'zod';
import type { ProjectInfo, ProjectSettingsApiResponse } from '@hammoc/shared';
import {
  HAMMOC_GROVESPEC_UPGRADE_TOOL,
  HAMMOC_WEAVEDOC_UPGRADE_TOOL,
  HAMMOC_PROJECT_BROWSE_FOLDERS_TOOL,
  HAMMOC_PROJECT_COMMANDS_LIST_TOOL,
  HAMMOC_PROJECT_DELETE_TOOL,
  HAMMOC_PROJECT_INSTRUCTIONS_PREVIEW_TOOL,
  HAMMOC_PROJECT_METHODOLOGY_INSTALL_TOOL,
  HAMMOC_PROJECT_METHODOLOGY_OPTIONS_TOOL,
  HAMMOC_PROJECT_PERMISSION_SETTINGS_UPDATE_TOOL,
  HAMMOC_PROJECT_RELOCATION_BACKUP_DELETE_TOOL,
  HAMMOC_PROJECT_RELOCATION_LIST_TOOL,
  HAMMOC_PROJECT_ARCHIVE_PREVIEW_TOOL,
  HAMMOC_PROJECT_ARCHIVE_LIST_TOOL,
  HAMMOC_PROJECT_ARCHIVE_TOOL,
  HAMMOC_PROJECT_ARCHIVE_RESTORE_TOOL,
  HAMMOC_PROJECT_ARCHIVE_DELETE_TOOL,
  HAMMOC_PROJECT_SETTINGS_READ_TOOL,
  HAMMOC_PROJECT_SETTINGS_UPDATE_TOOL,
  HAMMOC_PROJECT_TRANSITION_PREVIEW_TOOL,
  HAMMOC_PROJECT_TRANSITION_TOOL,
  HAMMOC_PROJECT_VALIDATE_PATH_TOOL,
  PROJECT_ADMIN_TOOL_LIMITS,
  permissionChangeOf,
  registerProjectAdminTools,
  type ProjectAdminToolDeps,
} from '../hammocMcpProjectAdminTools.js';
import type { GradeGateDeps } from '../hammocMcpGradeGate.js';
import { ProjectArchiveError } from '../projectArchiveService.js';
import { RUNNER_LAUNCH_TOOL_NAMES, classifyHammocMcpTool, gradeOf } from '../../utils/mcpToolPolicy.js';
import type { McpCallCeiling } from '../../utils/mcpGradePolicy.js';

// ── Harness ──────────────────────────────────────────────────────────────────────────────

type Res = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
type Handler = (input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<Res>;
interface Captured {
  config: { inputSchema?: Record<string, z.ZodType>; annotations?: Record<string, unknown> };
  handler: Handler;
}

const bypass: McpCallCeiling = { provider: 'claude', mode: 'bypassPermissions', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } };
const askCeiling: McpCallCeiling = { provider: 'claude', mode: 'default', codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } };
const autoCeiling: McpCallCeiling = { provider: 'claude', mode: 'auto', codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } };
const planCeiling: McpCallCeiling = { provider: 'claude', mode: 'plan', codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } };
const codexWorkspace: McpCallCeiling = { provider: 'codex', mode: 'acceptEdits', codex: { approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' } };
const codexFull: McpCallCeiling = { provider: 'codex', mode: 'bypassPermissions', codex: { approvalPolicy: 'on-request', sandboxPolicy: 'danger-full-access' } };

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

const OWN_DIR = path.resolve('/abs/proj');
const OTHER_DIR = path.resolve('/abs/other');

const INFOS: Record<string, ProjectInfo> = {
  Proj: { projectSlug: 'Proj', originalPath: OWN_DIR, sessionCount: 1, lastModified: '', isBmadProject: true },
  'other-proj': { projectSlug: 'other-proj', originalPath: OTHER_DIR, sessionCount: 1, lastModified: '', isBmadProject: false },
  'hidden-proj': { projectSlug: 'hidden-proj', originalPath: path.resolve('/abs/hidden'), sessionCount: 0, lastModified: '', isBmadProject: false, hidden: true },
  'hami-home': { projectSlug: 'hami-home', originalPath: path.resolve('/abs/hami'), sessionCount: 0, lastModified: '', isBmadProject: false, isRepresentativeResidence: true },
};

function settings(over: Partial<ProjectSettingsApiResponse> = {}): ProjectSettingsApiResponse {
  return {
    modelOverride: 'opus',
    effectiveModel: 'opus',
    effectivePermissionMode: 'acceptEdits',
    effectiveEngineMode: 'sdk',
    effectiveProvider: 'claude',
    effectiveCodexApprovalPolicy: 'on-request',
    effectiveCodexSandboxPolicy: 'workspace-write',
    effectiveMethodology: 'bmad',
    effectiveHammocTools: { preset: 'standard' } as never,
    hammocToolCatalog: { bundles: {}, totalTools: 59 } as never,
    hammocToolsOverride: { preset: 'all' } as never,
    boardCardOrder: { open: ['a', 'b'], done: ['c'] },
    _overrides: ['modelOverride', 'hammocToolsOverride'],
    ...over,
  };
}

function makeDeps(over: Partial<ProjectAdminToolDeps> = {}): ProjectAdminToolDeps {
  return {
    // Case-insensitive like the real resolver on Windows; the canonical name is the folder's.
    resolveProjectBySlug: vi.fn(async (slug: string) => INFOS[slug === 'proj' ? 'Proj' : slug] ?? null),
    canonicalProjectSlug: vi.fn(async (slug: string) => (slug.toLowerCase() === 'proj' ? 'Proj' : INFOS[slug] ? slug : null)),
    validatePath: vi.fn(async () => ({ valid: true, exists: true, isProject: false })),
    browseFolders: vi.fn(async (p) => ({
      path: p ?? null,
      parent: null,
      home: '/home/u',
      isDriveRoots: p === undefined,
      entries: [{ name: 'a', path: '/a', hasChildren: true }],
    })),
    listInstallableMethodologies: vi.fn(async () => [{ methodology: 'bmad' as const, versions: ['4.44.3'] }]),
    getSettings: vi.fn(async () => settings()),
    getPermissionValues: vi.fn(async () => settings()),
    applySettingsPatch: vi.fn(async () => settings({ effectiveModel: 'sonnet', effectivePermissionMode: 'default' })),
    buildInstructionsPreview: vi.fn(async (_slug, engine) =>
      engine === 'claude'
        ? { sections: { common: 'c', engineSpecific: 's' }, engineType: 'sdk' as const, isBmadProject: true, assembled: 'A', resolved: 'RESOLVED', variables: [] }
        : { isBmadProject: true, assembled: 'A', resolved: 'CODEX', variables: [] },
    ),
    getCommands: vi.fn(async () => ({
      commands: [{ command: '/BMad:agents:pm', name: 'PM', category: 'agent' as const, description: 'Product' }],
      starCommands: { pm: [{ agentId: 'pm', command: 'create-prd', description: 'Create a PRD' }] },
    })),
    buildTransitionPreview: vi.fn(async (_slug, target) => ({
      activeMethodology: 'bmad' as const,
      targetMethodology: target,
      targetInArchive: false,
      entries: [
        { relativePath: '.bmad-core', isDirectory: true, methodologyOwned: true, defaultAction: 'archive' as const },
        { relativePath: 'docs', isDirectory: true, methodologyOwned: false, defaultAction: 'keep' as const },
      ],
    })),
    transitionMethodology: vi.fn(async (_slug, target, _version, archivePaths) => ({
      project: { ...INFOS['other-proj'], methodology: target },
      fromMethodology: 'bmad' as const,
      toMethodology: target,
      archivedPaths: archivePaths,
      restoredFromArchive: false,
      installedVersion: target === 'none' ? null : '0.24.0',
    })),
    installMethodology: vi.fn(async (_slug, m) => ({ project: { ...INFOS['other-proj'], methodology: m }, methodology: m, installedVersion: '4.44.3' })),
    upgradeGrovespec: vi.fn(async () => ({
      upgraded: true as const,
      from: '0.30.1',
      to: '1.0.0',
      commits: [
        { sha: 'a1', subject: 'chore(grovespec): upgrade GroveSpec 0.30.1 -> 1.0.0 (runtime and skills)' },
        { sha: 'a2', subject: 'migrate: onto packages, format 2 (GroveSpec 1.0)' },
      ],
    })),
    upgradeWeavedoc: vi.fn(async () => ({
      upgraded: true as const,
      from: '0.12.7',
      to: '1.0.0',
      migrated: true,
      commits: [
        { sha: 'b1', subject: 'chore(weavedoc): upgrade WeaveDoc 0.12.7 -> 1.0.0 (runtime and skills)' },
        { sha: 'b2', subject: 'chore(weavedoc): migrate v4 — the mine moves to schema 4, structure only (WeaveDoc 1.0.0)' },
      ],
    })),
    broadcastSettings: vi.fn(async () => undefined),
    deleteProject: vi.fn(async () => ({
      ok: true as const,
      removed: { sessionDataDir: '/c/other-proj', deleteFilesRequested: true, projectPath: OTHER_DIR, projectFilesDeleted: true, methodologyArchiveRemoved: true },
      runnerRecords: 'deleted' as const,
      stoppedTurns: 0,
      closedTerminals: 0,
    })),
    listRelocations: vi.fn(async () => [
      { journalId: 'j1', fromPath: '/a', toPath: '/b', status: 'done' as never, interrupted: false, undoable: true, startedAt: null, finishedAt: null, backupBytes: 10, backupForgotten: false },
    ]),
    forgetRelocationBackup: vi.fn(async (journalId) => ({ journalId, freedBytes: 2048 })),
    methodologyArchiveRoot: vi.fn((slug) => `/home/u/.hammoc/methodology-archive/${slug}`),
    previewArchive: vi.fn(async (slug: string) => ({
      projectSlug: slug, projectPath: '/w/' + slug, name: slug, projectBytes: 2_000_000, projectFiles: 12, excluded: [{ path: 'node_modules', bytes: 9_000_000 }],
      excludedBytes: 9_000_000, claudeSessions: 2, codexSessions: 1, recordBytes: 500_000, runnerRecordBytes: 100, activeSchedules: 1, answeringConversations: 0,
    })),
    archiveProject: vi.fn(async (slug: string) => ({
      archive: { archiveId: '20261228-120000-' + slug, name: slug, projectSlug: slug, projectPath: '/w/' + slug, archivedAt: '2026-12-28T03:00:00.000Z', archiveBytes: 300_000, originalBytes: 2_500_000, claudeSessions: 2, codexSessions: 1 },
      stoppedTurns: 0, closedTerminals: 1, cancelledSchedules: 1,
    })),
    listArchives: vi.fn(async () => ({ archives: [], archiveDir: '/home/u/.hammoc/project-archives' })),
    restoreArchive: vi.fn(async () => ({ projectSlug: 'Other', projectPath: '/w/Other', restoredFiles: 12 })),
    deleteArchive: vi.fn(async (archiveId: string) => ({ archiveId, freedBytes: 300_000 })),
    englishText: vi.fn((key) => `EN:${key}`),
    ...over,
  };
}

function capture(deps: ProjectAdminToolDeps, gate: GradeGateDeps = makeGateDeps()) {
  const tools = new Map<string, Captured>();
  const server = {
    registerTool: (name: string, config: Captured['config'], handler: Handler) => tools.set(name, { config, handler }),
  } as unknown as McpServer;
  registerProjectAdminTools(server, deps, gate);
  return tools;
}

// The binding slug arrives in another casing than the project folder (RU-05 #10).
const CTX = { sessionId: 'sess-1', projectSlug: 'proj', projectPath: OWN_DIR };
const extraFor = (ctx?: Record<string, unknown>) => (ctx ? { authInfo: { extra: { hammoc: ctx } } } : {});

function run(tools: Map<string, Captured>, name: string, args: Record<string, unknown>, ctx: Record<string, unknown> | null = CTX) {
  const t = tools.get(name);
  if (!t) throw new Error(`${name} not registered`);
  return t.handler(args, extraFor(ctx ?? undefined));
}

const ALL = [
  HAMMOC_PROJECT_VALIDATE_PATH_TOOL,
  HAMMOC_PROJECT_BROWSE_FOLDERS_TOOL,
  HAMMOC_PROJECT_METHODOLOGY_OPTIONS_TOOL,
  HAMMOC_PROJECT_SETTINGS_READ_TOOL,
  HAMMOC_PROJECT_INSTRUCTIONS_PREVIEW_TOOL,
  HAMMOC_PROJECT_COMMANDS_LIST_TOOL,
  HAMMOC_PROJECT_TRANSITION_PREVIEW_TOOL,
  HAMMOC_PROJECT_RELOCATION_LIST_TOOL,
  HAMMOC_PROJECT_METHODOLOGY_INSTALL_TOOL,
  HAMMOC_GROVESPEC_UPGRADE_TOOL,
  HAMMOC_WEAVEDOC_UPGRADE_TOOL,
  HAMMOC_PROJECT_SETTINGS_UPDATE_TOOL,
  HAMMOC_PROJECT_PERMISSION_SETTINGS_UPDATE_TOOL,
  HAMMOC_PROJECT_TRANSITION_TOOL,
  HAMMOC_PROJECT_DELETE_TOOL,
  HAMMOC_PROJECT_RELOCATION_BACKUP_DELETE_TOOL,
  HAMMOC_PROJECT_ARCHIVE_PREVIEW_TOOL,
  HAMMOC_PROJECT_ARCHIVE_LIST_TOOL,
  HAMMOC_PROJECT_ARCHIVE_TOOL,
  HAMMOC_PROJECT_ARCHIVE_RESTORE_TOOL,
  HAMMOC_PROJECT_ARCHIVE_DELETE_TOOL,
];

// ── registration ─────────────────────────────────────────────────────────────────────────

describe('registration', () => {
  it('registers the twenty-one tools through the grade gate (roster checks pass)', () => {
    const tools = capture(makeDeps());
    expect([...tools.keys()].sort()).toEqual([...ALL].sort());
    for (const name of ALL.slice(0, 8)) expect(tools.get(name)!.config.annotations).toMatchObject({ readOnlyHint: true });
    for (const name of [HAMMOC_PROJECT_ARCHIVE_PREVIEW_TOOL, HAMMOC_PROJECT_ARCHIVE_LIST_TOOL]) expect(tools.get(name)!.config.annotations).toMatchObject({ readOnlyHint: true });
    for (const name of [HAMMOC_PROJECT_TRANSITION_TOOL, HAMMOC_PROJECT_DELETE_TOOL, HAMMOC_PROJECT_RELOCATION_BACKUP_DELETE_TOOL, HAMMOC_PROJECT_ARCHIVE_TOOL, HAMMOC_PROJECT_ARCHIVE_DELETE_TOOL]) {
      expect(tools.get(name)!.config.annotations).toMatchObject({ destructiveHint: true });
    }
    for (const name of ALL) expect(RUNNER_LAUNCH_TOOL_NAMES.has(`mcp__hammoc__${name}`)).toBe(false);
  });

  it('the general tool takes no permission field and the permission tool no general field', () => {
    const tools = capture(makeDeps());
    const general = Object.keys(tools.get(HAMMOC_PROJECT_SETTINGS_UPDATE_TOOL)!.config.inputSchema!);
    const perm = Object.keys(tools.get(HAMMOC_PROJECT_PERMISSION_SETTINGS_UPDATE_TOOL)!.config.inputSchema!);
    expect(general.sort()).toEqual(
      ['hidden', 'pinned', 'model', 'effort', 'engineFallback', 'engineMode', 'codexModel', 'codexEffort', 'codexServiceTier', 'methodology', 'boardConfig', 'boardCardOrder', 'harnessOnboardingDismissed', 'projectSlug'].sort(),
    );
    expect(perm.sort()).toEqual(['permissionMode', 'codexApprovalPolicy', 'codexSandboxPolicy', 'defaultEngine', 'codexMaxAgentThreads', 'bmadLoopMax', 'grovespecLoopMax', 'projectSlug'].sort());
    expect(general.some((k) => perm.includes(k) && k !== 'projectSlug')).toBe(false);
    // Bypass is a project permission mode (headless-only dontAsk is not); the codex hook notice
    // and tool bundles have no field.
    const schema = tools.get(HAMMOC_PROJECT_PERMISSION_SETTINGS_UPDATE_TOOL)!.config.inputSchema!;
    expect(schema.permissionMode.safeParse('bypassPermissions').success).toBe(true);
    expect(schema.permissionMode.safeParse('dontAsk').success).toBe(false);
    expect(general).not.toContain('codexHookNoticeDismissed');
    expect(general).not.toContain('hammocToolsOverride');
  });

  it('delete requires projectSlug', () => {
    const schema = capture(makeDeps()).get(HAMMOC_PROJECT_DELETE_TOOL)!.config.inputSchema!;
    expect(schema.projectSlug.safeParse(undefined).success).toBe(false);
  });
});

// ── target resolution ─────────────────────────────────────────────────────────────────────

describe('target project', () => {
  it('own project via the binding — services and broadcasts get the canonical slug; no notice', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const read = await run(tools, HAMMOC_PROJECT_SETTINGS_READ_TOOL, {});
    expect(read.structuredContent).toMatchObject({ projectSlug: 'Proj' });
    expect(read.structuredContent!.notice).toBeUndefined();
    expect(deps.getSettings).toHaveBeenCalledWith('Proj');
    await run(tools, HAMMOC_PROJECT_SETTINGS_UPDATE_TOOL, { model: 'sonnet' });
    expect(deps.applySettingsPatch).toHaveBeenCalledWith('Proj', { modelOverride: 'sonnet' });
  });

  it('another project: the four R1 reads carry the cross-project notice', async () => {
    const tools = capture(makeDeps());
    for (const [name, args] of [
      [HAMMOC_PROJECT_SETTINGS_READ_TOOL, {}],
      [HAMMOC_PROJECT_INSTRUCTIONS_PREVIEW_TOOL, { engine: 'claude' }],
      [HAMMOC_PROJECT_COMMANDS_LIST_TOOL, {}],
      [HAMMOC_PROJECT_TRANSITION_PREVIEW_TOOL, { target: 'grovespec' }],
    ] as const) {
      const r = await run(tools, name, { ...args, projectSlug: 'other-proj' });
      expect(r.isError, name).toBeUndefined();
      expect(r.structuredContent!.notice, name).toMatch(/reference material/);
    }
  });

  it('unknown slug, bad slug shape and an unbound call are defined refusals (R1 in the handler, R2+ before the judgment)', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_PROJECT_SETTINGS_READ_TOOL, { projectSlug: 'nope' })).content[0].text).toMatch(/not registered/);
    expect((await run(tools, HAMMOC_PROJECT_SETTINGS_READ_TOOL, { projectSlug: '../x' })).content[0].text).toMatch(/not a valid project slug/);
    expect((await run(tools, HAMMOC_PROJECT_SETTINGS_READ_TOOL, {}, null)).content[0].text).toMatch(/not bound to a Hammoc project/);
    const r2 = await run(tools, HAMMOC_PROJECT_SETTINGS_UPDATE_TOOL, { projectSlug: 'nope', pinned: true });
    expect(r2.content[0].text).toMatch(/not registered/);
    expect(deps.applySettingsPatch).not.toHaveBeenCalled();
  });

  it('the representative residence is not a target (the list leaves it out) — reads and changes alike', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    for (const [name, args] of [
      [HAMMOC_PROJECT_SETTINGS_READ_TOOL, {}],
      [HAMMOC_PROJECT_INSTRUCTIONS_PREVIEW_TOOL, { engine: 'codex' }],
      [HAMMOC_PROJECT_SETTINGS_UPDATE_TOOL, { pinned: true }],
      [HAMMOC_PROJECT_DELETE_TOOL, { confirm: 'hami-home' }],
    ] as const) {
      const r = await run(tools, name, { ...args, projectSlug: 'hami-home' });
      expect(r.isError, name).toBe(true);
      expect(r.content[0].text, name).toMatch(/not a registered project .*hammoc_project_list/);
    }
    // A Hami session calling with no slug lands on its residence — refused the same way.
    const own = await run(tools, HAMMOC_PROJECT_SETTINGS_READ_TOOL, {}, { sessionId: 'hami', projectSlug: 'hami-home', projectPath: path.resolve('/abs/hami') });
    expect(own.content[0].text).toMatch(/not a registered project/);
    expect(deps.getSettings).not.toHaveBeenCalled();
    expect(deps.applySettingsPatch).not.toHaveBeenCalled();
    expect(deps.deleteProject).not.toHaveBeenCalled();
  });

  it('a hidden project is a target', async () => {
    const r = await run(capture(makeDeps()), HAMMOC_PROJECT_SETTINGS_READ_TOOL, { projectSlug: 'hidden-proj' });
    expect(r.isError).toBeUndefined();
  });
});

// ── R1 reads ──────────────────────────────────────────────────────────────────────────────

describe('R1 reads', () => {
  it('validate_path relays the screen verdict with an English error', async () => {
    const deps = makeDeps({ validatePath: vi.fn(async () => ({ valid: false, exists: false, isProject: false, error: 'INVALID_PATH_FORMAT', errorCode: 'INVALID_PATH_FORMAT' as const })) });
    const r = await run(capture(deps), HAMMOC_PROJECT_VALIDATE_PATH_TOOL, { path: 'rel' });
    expect(r.structuredContent).toMatchObject({ valid: false, error: 'EN:project.validation.invalidPathFormat' });
    expect((await run(capture(deps), HAMMOC_PROJECT_VALIDATE_PATH_TOOL, { path: ' ' })).isError).toBe(true);
  });

  it('RU-09.1.1 v2 #79 validate_path tells each refusal by its own reason, not as an invalid format', async () => {
    const englishText = vi.fn((key: string, params?: Record<string, unknown>) => `EN:${key}${params ? JSON.stringify(params) : ''}`);
    const cases = [
      [{ errorCode: 'PATH_IS_FILE' as const }, 'EN:project.validation.pathIsFile'],
      [{ errorCode: 'PATH_SLUG_COLLISION' as const, errorParams: { path: '/a/b', slug: '-a-b' } }, 'EN:project.validation.pathSlugCollision{"path":"/a/b","slug":"-a-b"}'],
    ] as const;
    for (const [reason, shown] of cases) {
      const deps = makeDeps({ englishText, validatePath: vi.fn(async () => ({ valid: false, exists: true, isProject: false, error: reason.errorCode, ...reason })) });
      const r = await run(capture(deps), HAMMOC_PROJECT_VALIDATE_PATH_TOOL, { path: '/a/b' });
      expect(r.structuredContent).toMatchObject({ valid: false, errorCode: reason.errorCode, error: shown });
    }
  });

  it('browse_folders: no path = drive roots; folders only, bounded; a service code becomes a sentence', async () => {
    const many = Array.from({ length: PROJECT_ADMIN_TOOL_LIMITS.listRows + 5 }, (_, i) => ({ name: `d${i}`, path: `/d${i}`, hasChildren: false }));
    const deps = makeDeps({ browseFolders: vi.fn(async (p) => ({ path: p ?? null, parent: null, home: '/h', isDriveRoots: p === undefined, entries: many })) });
    const tools = capture(deps);
    const roots = await run(tools, HAMMOC_PROJECT_BROWSE_FOLDERS_TOOL, {});
    expect(deps.browseFolders).toHaveBeenCalledWith(undefined);
    expect(roots.structuredContent).toMatchObject({ isDriveRoots: true, truncated: true, total: PROJECT_ADMIN_TOOL_LIMITS.listRows + 5 });
    expect((roots.structuredContent!.entries as unknown[]).length).toBe(PROJECT_ADMIN_TOOL_LIMITS.listRows);
    const failing = makeDeps({ browseFolders: vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'NOT_FOUND' }); }) });
    expect((await run(capture(failing), HAMMOC_PROJECT_BROWSE_FOLDERS_TOOL, { path: '/missing' })).content[0].text).toMatch(/does not exist/);
  });

  it('methodology_options lists bundles with the latest first', async () => {
    const r = await run(capture(makeDeps()), HAMMOC_PROJECT_METHODOLOGY_OPTIONS_TOOL, {});
    expect(r.structuredContent).toEqual({ message: expect.any(String), methodologies: [{ methodology: 'bmad', versions: ['4.44.3'], latest: '4.44.3' }] });
  });

  it('settings_read: overrides, effective values, _overrides — no tool-bundle fields, card order as counts', async () => {
    const r = await run(capture(makeDeps()), HAMMOC_PROJECT_SETTINGS_READ_TOOL, {});
    const s = r.structuredContent!.settings as Record<string, unknown>;
    expect(s).toMatchObject({ modelOverride: 'opus', effectivePermissionMode: 'acceptEdits', boardCardOrder: { open: 2, done: 1 } });
    expect(s.effectiveHammocTools).toBeUndefined();
    expect(s.hammocToolCatalog).toBeUndefined();
    expect(s.hammocToolsOverride).toBeUndefined();
    expect(r.structuredContent!._overrides).toEqual(['modelOverride']);
  });

  it('instructions_preview: Claude with its engine mode, Codex without; long text cut', async () => {
    const long = 'x'.repeat(PROJECT_ADMIN_TOOL_LIMITS.previewChars + 10);
    const deps = makeDeps();
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_PROJECT_INSTRUCTIONS_PREVIEW_TOOL, { engine: 'claude' })).structuredContent).toMatchObject({
      engine: 'claude', engineType: 'sdk', instructions: 'RESOLVED', truncated: false,
    });
    const codex = await run(tools, HAMMOC_PROJECT_INSTRUCTIONS_PREVIEW_TOOL, { engine: 'codex' });
    expect(codex.structuredContent!.engineType).toBeUndefined();
    vi.mocked(deps.buildInstructionsPreview).mockResolvedValueOnce({ isBmadProject: false, assembled: '', resolved: long, variables: [] });
    const cut = await run(tools, HAMMOC_PROJECT_INSTRUCTIONS_PREVIEW_TOOL, { engine: 'codex' });
    expect(cut.structuredContent).toMatchObject({ truncated: true, length: long.length });
    vi.mocked(deps.buildInstructionsPreview).mockResolvedValueOnce(null);
    expect((await run(tools, HAMMOC_PROJECT_INSTRUCTIONS_PREVIEW_TOOL, { engine: 'codex' })).isError).toBe(true);
  });

  it('commands_list: commands and star commands, descriptions and rows bounded', async () => {
    const commands = Array.from({ length: PROJECT_ADMIN_TOOL_LIMITS.listRows + 1 }, (_, i) => ({
      command: `/c${i}`, name: `c${i}`, category: 'command' as const, description: 'd'.repeat(PROJECT_ADMIN_TOOL_LIMITS.descriptionChars + 50),
    }));
    const deps = makeDeps({ getCommands: vi.fn(async () => ({ commands, starCommands: { pm: [{ agentId: 'pm', command: 'help', description: 'Help' }] }, warnings: ['no .claude/commands'] })) });
    const r = await run(capture(deps), HAMMOC_PROJECT_COMMANDS_LIST_TOOL, {});
    const sc = r.structuredContent!;
    expect((sc.commands as unknown[]).length).toBe(PROJECT_ADMIN_TOOL_LIMITS.listRows);
    expect(sc).toMatchObject({ truncated: true, total: PROJECT_ADMIN_TOOL_LIMITS.listRows + 1, starCommands: { pm: [{ command: 'help', description: 'Help' }] }, warnings: ['no .claude/commands'] });
    expect(((sc.commands as Array<{ description: string }>)[0].description).length).toBe(PROJECT_ADMIN_TOOL_LIMITS.descriptionChars + 1);
  });

  it('transition_preview: target checked first; service codes become sentences', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_PROJECT_TRANSITION_PREVIEW_TOOL, { target: 'scrum' })).content[0].text).toMatch(/not a methodology to switch to/);
    expect(deps.buildTransitionPreview).not.toHaveBeenCalled();
    const ok = await run(tools, HAMMOC_PROJECT_TRANSITION_PREVIEW_TOOL, { target: 'none' });
    expect(ok.structuredContent).toMatchObject({ activeMethodology: 'bmad', targetMethodology: 'none', total: 2, truncated: false });
    vi.mocked(deps.buildTransitionPreview).mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'INVALID_TRANSITION_TARGET' }));
    expect((await run(tools, HAMMOC_PROJECT_TRANSITION_PREVIEW_TOOL, { target: 'bmad' })).content[0].text).toMatch(/already follows bmad/);
  });

  it('relocation_list: the screen list — projectSlug / state go to the service as filters', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const r = await run(tools, HAMMOC_PROJECT_RELOCATION_LIST_TOOL, { projectSlug: 'other-proj' });
    expect(deps.listRelocations).toHaveBeenCalledWith({ projectSlug: 'other-proj' });
    expect(r.structuredContent).toMatchObject({ total: 1, truncated: false, relocations: [{ journalId: 'j1' }] });
    expect(r.structuredContent!.notice).toBeUndefined();
    await run(tools, HAMMOC_PROJECT_RELOCATION_LIST_TOOL, { state: 'unfinished' }, null);
    expect(deps.listRelocations).toHaveBeenLastCalledWith({ state: 'unfinished' });
  });
});

// ── R2 ────────────────────────────────────────────────────────────────────────────────────

describe('R2 — methodology install', () => {
  it('installs into another project and broadcasts the settings change', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_PROJECT_METHODOLOGY_INSTALL_TOOL, { methodology: 'grovespec', projectSlug: 'other-proj' });
    expect(r.isError).toBeUndefined();
    expect(deps.installMethodology).toHaveBeenCalledWith('other-proj', 'grovespec', undefined, false);
    expect(deps.broadcastSettings).toHaveBeenCalledWith('other-proj');
    expect(r.structuredContent).toMatchObject({ methodology: 'grovespec', installedVersion: '4.44.3' });
  });

  it('refuses "none" / unknown, ALREADY_INSTALLED without force, a missing version', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_PROJECT_METHODOLOGY_INSTALL_TOOL, { methodology: 'none' })).content[0].text).toMatch(/not an installable methodology/);
    expect((await run(tools, HAMMOC_PROJECT_METHODOLOGY_INSTALL_TOOL, { methodology: 'scrum' })).isError).toBe(true);
    expect(deps.installMethodology).not.toHaveBeenCalled();
    vi.mocked(deps.installMethodology).mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'ALREADY_INSTALLED' }));
    expect((await run(tools, HAMMOC_PROJECT_METHODOLOGY_INSTALL_TOOL, { methodology: 'bmad' })).content[0].text).toMatch(/force: true/);
    vi.mocked(deps.installMethodology).mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'NO_METHODOLOGY_VERSION' }));
    expect((await run(tools, HAMMOC_PROJECT_METHODOLOGY_INSTALL_TOOL, { methodology: 'bmad', version: '9.9' })).content[0].text).toMatch(/version "9.9" of bmad is not available/);
    // RU-04.1 v2 verify13 new-A: the home folder's refusal names its reason, not a bare code.
    vi.mocked(deps.installMethodology).mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'METHODOLOGY_HOME_REFUSED' }));
    expect((await run(tools, HAMMOC_PROJECT_METHODOLOGY_INSTALL_TOOL, { methodology: 'bmad', force: true })).content[0].text).toMatch(/Nothing was installed: .*home folder/);
    expect(deps.broadcastSettings).not.toHaveBeenCalled();
  });

  it('a read-only ceiling refuses it before the handler', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps, makeGateDeps({ ceilingOf: () => planCeiling })), HAMMOC_PROJECT_METHODOLOGY_INSTALL_TOOL, { methodology: 'bmad' });
    expect(r.content[0].text).toMatch(/read-only/);
    expect(deps.installMethodology).not.toHaveBeenCalled();
  });
});

describe('R2 — GroveSpec upgrade (BS-52)', () => {
  it('upgrades another project and lists the commits it made; nothing is pushed', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_GROVESPEC_UPGRADE_TOOL, { projectSlug: 'other-proj', version: '1.0.0' });
    expect(r.isError).toBeUndefined();
    expect(deps.upgradeGrovespec).toHaveBeenCalledWith('other-proj', '1.0.0');
    expect(r.content[0].text).toMatch(/0\.30\.1 -> 1\.0\.0 .*2 commit\(s\), nothing pushed/);
    expect(r.structuredContent).toMatchObject({ projectSlug: 'other-proj', from: '0.30.1', to: '1.0.0' });
    expect((r.structuredContent!.commits as unknown[]).length).toBe(2);
  });

  it("a refusal is an error naming the reason, the undo and GroveSpec's own lines", async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    vi.mocked(deps.upgradeGrovespec).mockResolvedValueOnce({
      upgraded: false, reason: 'migration', step: 'packages', rollback: 'done', start: 'abc1234', from: '0.30.1', to: '1.0.0',
      lines: ['grovespec migrate: TASK-2 is implemented — a node mid-cycle has no place in a package'],
    });
    const refused = await run(tools, HAMMOC_GROVESPEC_UPGRADE_TOOL, {});
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/\(grovespec migrate packages\).*settle what it names/);
    expect(refused.content[0].text).toMatch(/back at abc1234 and the project on GroveSpec 0\.30\.1/);
    expect(refused.content[0].text).toMatch(/TASK-2 is implemented/);
    vi.mocked(deps.upgradeGrovespec).mockResolvedValueOnce({ upgraded: false, reason: 'git', rollback: 'failed', start: 'abc1234', lines: ['HEAD moved to def5678'] });
    expect((await run(tools, HAMMOC_GROVESPEC_UPGRADE_TOOL, {})).content[0].text).toMatch(/^The GroveSpec upgrade of project "Proj" stopped: a git step failed\. Undoing what it had done FAILED — the upgrade started at abc1234/);
    vi.mocked(deps.upgradeGrovespec).mockResolvedValueOnce({ upgraded: false, reason: 'busy', lines: ['1 turn(s) running'] });
    expect((await run(tools, HAMMOC_GROVESPEC_UPGRADE_TOOL, {})).content[0].text).toMatch(/something is live[^]*1 turn\(s\) running/);
    vi.mocked(deps.upgradeGrovespec).mockResolvedValueOnce({
      upgraded: false, reason: 'dirty-records', step: 'specs', rollback: 'done', start: 'abc1234', from: '0.30.1', to: '1.0.0',
      lines: ['uncommitted changes to the node files, the tree … — commit or set them aside first, so the move is a commit of its own; nothing was moved:', '   M docs/tree.md'],
    });
    expect((await run(tools, HAMMOC_GROVESPEC_UPGRADE_TOOL, {})).content[0].text).toMatch(
      /\(grovespec migrate specs\): GroveSpec's own migration refused over uncommitted changes[^]*commit them or set them aside[^]*back at abc1234[^]*M docs\/tree\.md/,
    );
  });

  it('not GroveSpec, an unbundled version and other failures say nothing changed', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    vi.mocked(deps.upgradeGrovespec).mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'NOT_GROVESPEC' }));
    expect((await run(tools, HAMMOC_GROVESPEC_UPGRADE_TOOL, {})).content[0].text).toMatch(/does not follow GroveSpec/);
    vi.mocked(deps.upgradeGrovespec).mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'NO_METHODOLOGY_VERSION' }));
    expect((await run(tools, HAMMOC_GROVESPEC_UPGRADE_TOOL, { version: '9.9' })).content[0].text).toMatch(/GroveSpec 9\.9 is not bundled/);
    vi.mocked(deps.upgradeGrovespec).mockRejectedValueOnce(new Error('disk full'));
    expect((await run(tools, HAMMOC_GROVESPEC_UPGRADE_TOOL, {})).content[0].text).toMatch(/GroveSpec upgrade failed: disk full/);
  });

  it('a read-only ceiling refuses it before the handler', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps, makeGateDeps({ ceilingOf: () => planCeiling })), HAMMOC_GROVESPEC_UPGRADE_TOOL, {});
    expect(r.content[0].text).toMatch(/read-only/);
    expect(deps.upgradeGrovespec).not.toHaveBeenCalled();
  });
});

describe('R2 — WeaveDoc upgrade (BS-54)', () => {
  it('upgrades another project, says the mine moved, and lists the commits; nothing is pushed', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_WEAVEDOC_UPGRADE_TOOL, { projectSlug: 'other-proj', version: '1.0.0' });
    expect(r.isError).toBeUndefined();
    expect(deps.upgradeWeavedoc).toHaveBeenCalledWith('other-proj', '1.0.0');
    expect(r.content[0].text).toMatch(/0\.12\.7 -> 1\.0\.0 .*schema 4 .*weavedoc map\) — 2 commit\(s\), nothing pushed/);
    expect(r.structuredContent).toMatchObject({ projectSlug: 'other-proj', from: '0.12.7', to: '1.0.0', migrated: true });
    expect((r.structuredContent!.commits as unknown[]).length).toBe(2);
  });

  it("a refusal is an error naming the reason, the undo and WeaveDoc's own lines", async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    vi.mocked(deps.upgradeWeavedoc).mockResolvedValueOnce({
      upgraded: false, reason: 'migration', rollback: 'done', start: 'abc1234', from: '0.12.7', to: '1.0.0',
      lines: ['blocker: truths/verify.md is in-progress'],
    });
    const refused = await run(tools, HAMMOC_WEAVEDOC_UPGRADE_TOOL, {});
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/migrate v4 refused — settle what it names/);
    expect(refused.content[0].text).toMatch(/back at abc1234 and the project on WeaveDoc 0\.12\.7/);
    expect(refused.content[0].text).toMatch(/verify\.md is in-progress/);
    vi.mocked(deps.upgradeWeavedoc).mockResolvedValueOnce({ upgraded: false, reason: 'git', rollback: 'failed', start: 'abc1234', lines: ['HEAD moved to def5678'] });
    expect((await run(tools, HAMMOC_WEAVEDOC_UPGRADE_TOOL, {})).content[0].text).toMatch(/^The WeaveDoc upgrade of project "Proj" stopped: a git step failed\. Undoing what it had done FAILED — the upgrade started at abc1234/);
    vi.mocked(deps.upgradeWeavedoc).mockResolvedValueOnce({ upgraded: false, reason: 'dirty-mine', lines: ['truths/t001.md'] });
    expect((await run(tools, HAMMOC_WEAVEDOC_UPGRADE_TOOL, {})).content[0].text).toMatch(/mine files migrate v4 rewrites[^]*truths\/t001\.md/);
  });

  it('not WeaveDoc, an unbundled version and other failures say nothing changed', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    vi.mocked(deps.upgradeWeavedoc).mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'NOT_WEAVEDOC' }));
    expect((await run(tools, HAMMOC_WEAVEDOC_UPGRADE_TOOL, {})).content[0].text).toMatch(/does not follow WeaveDoc/);
    vi.mocked(deps.upgradeWeavedoc).mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'NO_METHODOLOGY_VERSION' }));
    expect((await run(tools, HAMMOC_WEAVEDOC_UPGRADE_TOOL, { version: '9.9' })).content[0].text).toMatch(/WeaveDoc 9\.9 is not bundled/);
    vi.mocked(deps.upgradeWeavedoc).mockRejectedValueOnce(new Error('disk full'));
    expect((await run(tools, HAMMOC_WEAVEDOC_UPGRADE_TOOL, {})).content[0].text).toMatch(/WeaveDoc upgrade failed: disk full/);
  });

  it('a read-only ceiling refuses it before the handler', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps, makeGateDeps({ ceilingOf: () => planCeiling })), HAMMOC_WEAVEDOC_UPGRADE_TOOL, {});
    expect(r.content[0].text).toMatch(/read-only/);
    expect(deps.upgradeWeavedoc).not.toHaveBeenCalled();
  });
});

describe('R2 — general settings', () => {
  it('each argument goes to its PATCH key; null clears; the result is the changed fields with effective values', async () => {
    const deps = makeDeps();
    const tools = capture(deps, makeGateDeps({ ceilingOf: () => askCeiling }));
    const r = await run(tools, HAMMOC_PROJECT_SETTINGS_UPDATE_TOOL, {
      hidden: true, pinned: false, model: 'sonnet', effort: 'high', engineFallback: null, engineMode: 'cli', codexModel: 'gpt', codexEffort: 'low',
      codexServiceTier: 'flex', methodology: 'none', boardCardOrder: { open: ['x'] }, harnessOnboardingDismissed: true,
    });
    expect(r.isError).toBeUndefined();
    expect(deps.applySettingsPatch).toHaveBeenCalledWith('Proj', {
      hidden: true, pinned: false, modelOverride: 'sonnet', effortOverride: 'high', engineFallback: null, engineModeOverride: 'cli',
      codexModelOverride: 'gpt', codexEffortOverride: 'low', codexServiceTierOverride: 'flex', methodologyOverride: 'none',
      boardCardOrder: { open: ['x'] }, harnessOnboardingDismissed: true,
    });
    const changed = r.structuredContent!.changed as Array<Record<string, unknown>>;
    expect(changed.find((c) => c.field === 'model')).toEqual({ field: 'model', value: 'sonnet', effective: 'sonnet' });
    expect(changed.find((c) => c.field === 'engineFallback')).toEqual({ field: 'engineFallback', cleared: true, effective: false });
    expect(changed.find((c) => c.field === 'boardCardOrder')).toEqual({ field: 'boardCardOrder', effective: { open: 2, done: 1 } });
  });

  it('the shared check refuses a bad value in English, nothing saved', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const r = await run(tools, HAMMOC_PROJECT_SETTINGS_UPDATE_TOOL, { codexModel: '' });
    expect(r.content[0].text).toBe('Nothing was changed: EN:project.validation.invalidCodexModelOrEffort');
    const m = await run(tools, HAMMOC_PROJECT_SETTINGS_UPDATE_TOOL, { methodology: 'scrum' });
    expect(m.content[0].text).toMatch(/invalidMethodology/);
    const board = await run(tools, HAMMOC_PROJECT_SETTINGS_UPDATE_TOOL, { boardConfig: { columns: 'bad' } });
    expect(board.isError).toBe(true);
    expect(deps.applySettingsPatch).not.toHaveBeenCalled();
  });

  it('no field → nothing to change', async () => {
    const r = await run(capture(makeDeps()), HAMMOC_PROJECT_SETTINGS_UPDATE_TOOL, {});
    expect(r.content[0].text).toMatch(/Nothing to change/);
  });
});

// ── R3 ────────────────────────────────────────────────────────────────────────────────────

describe('R3 — permission settings', () => {
  const callPerm = (args: Record<string, unknown>, ceiling: McpCallCeiling, deps = makeDeps()) =>
    run(capture(deps, makeGateDeps({ ceilingOf: () => ceiling })), HAMMOC_PROJECT_PERMISSION_SETTINGS_UPDATE_TOOL, args).then((r) => ({ r, deps }));

  it('narrowing the permission mode against the effective value works from Ask and Auto', async () => {
    for (const ceiling of [askCeiling, autoCeiling]) {
      const { r, deps } = await callPerm({ permissionMode: 'default' }, ceiling); // effective acceptEdits → default
      expect(r.isError).toBeUndefined();
      // RU-05.3 v2 #5: the save is bound to the values the judgment read.
      expect(deps.applySettingsPatch).toHaveBeenCalledWith('Proj', { permissionModeOverride: 'default' }, expect.objectContaining({ effectivePermissionMode: 'acceptEdits' }));
      expect(r.structuredContent!.changed).toEqual([{ field: 'permissionMode', value: 'default', effective: 'default' }]);
    }
  });

  it('widening is Bypass-only and names the settings screen', async () => {
    const askEffective = () => makeDeps({ getPermissionValues: vi.fn(async () => settings({ effectivePermissionMode: 'default' })) });
    const { r, deps } = await callPerm({ permissionMode: 'auto' }, askCeiling, askEffective()); // default → auto
    expect(r.content[0].text).toMatch(/only a Bypass session.*Project settings/);
    expect(deps.applySettingsPatch).not.toHaveBeenCalled();
    expect((await callPerm({ permissionMode: 'auto' }, bypass, askEffective())).r.isError).toBeUndefined();
    // To Bypass itself: only a Bypass session (effective acceptEdits → bypassPermissions).
    const toBypass = await callPerm({ permissionMode: 'bypassPermissions' }, autoCeiling);
    expect(toBypass.r.content[0].text).toMatch(/only a Bypass session/);
    expect(toBypass.deps.applySettingsPatch).not.toHaveBeenCalled();
    expect((await callPerm({ permissionMode: 'bypassPermissions' }, bypass)).r.isError).toBeUndefined();
  });

  it('the current value is the effective one (no override → the global value)', async () => {
    const deps = makeDeps({ getPermissionValues: vi.fn(async () => settings({ permissionModeOverride: undefined, effectivePermissionMode: 'plan' })) });
    // plan (global) → default is a widening even though the project has no value of its own.
    expect((await callPerm({ permissionMode: 'default' }, askCeiling, deps)).r.isError).toBe(true);
  });

  it('Codex approval / sandbox: narrowing allowed per axis, widening refused', async () => {
    // effective on-request × workspace-write
    expect((await callPerm({ codexSandboxPolicy: 'read-only' }, askCeiling)).r.isError).toBeUndefined();
    expect((await callPerm({ codexApprovalPolicy: 'untrusted' }, askCeiling)).r.isError).toBeUndefined();
    expect((await callPerm({ codexApprovalPolicy: 'untrusted', codexSandboxPolicy: 'read-only' }, askCeiling)).r.isError).toBeUndefined();
    expect((await callPerm({ codexSandboxPolicy: 'danger-full-access' }, askCeiling)).r.isError).toBe(true);
    expect((await callPerm({ codexApprovalPolicy: 'never' }, askCeiling)).r.isError).toBe(true);
  });

  it.each([
    [{ defaultEngine: 'codex' }],
    [{ codexMaxAgentThreads: 2 }],
    [{ bmadLoopMax: 5 }],
    [{ grovespecLoopMax: 5 }],
    [{ permissionMode: null }],
    [{ codexSandboxPolicy: null }],
    [{ permissionMode: 'default', codexSandboxPolicy: 'read-only' }],
  ])('%j is Bypass-only', async (args) => {
    expect((await callPerm(args, askCeiling)).r.content[0].text).toMatch(/only a Bypass session/);
    expect((await callPerm(args, bypass)).r.isError).toBeUndefined();
  });

  it('pinning the value the project inherits now is Bypass-only — it would stop it following the global setting (RU-05.3 v2 #4)', async () => {
    // settings(): no own values — inherits acceptEdits × on-request × workspace-write.
    for (const args of [{ permissionMode: 'acceptEdits' }, { codexSandboxPolicy: 'workspace-write' }, { codexApprovalPolicy: 'untrusted', codexSandboxPolicy: 'workspace-write' }]) {
      const { r, deps } = await callPerm(args, autoCeiling);
      expect(r.content[0].text, JSON.stringify(args)).toMatch(/only a Bypass session/);
      expect(deps.applySettingsPatch).not.toHaveBeenCalled();
      expect((await callPerm(args, bypass)).r.isError).toBeUndefined();
    }
    // A value the project already has of its own stays a plain "same".
    const pinned = makeDeps({ getPermissionValues: vi.fn(async () => settings({ permissionModeOverride: 'acceptEdits' })) });
    expect((await callPerm({ permissionMode: 'acceptEdits' }, autoCeiling, pinned)).r.isError).toBeUndefined();
    expect(permissionChangeOf({ permissionMode: 'acceptEdits' }, settings())).toEqual({ kind: 'opaque' });
    expect(permissionChangeOf({ permissionMode: 'acceptEdits' }, settings({ permissionModeOverride: 'acceptEdits' }))).toEqual({
      kind: 'permission-mode',
      current: 'acceptEdits',
      next: 'acceptEdits',
    });
  });

  it('a save refused because the values moved after the judgment changes nothing and says so (RU-05.3 v2 #5)', async () => {
    const moved = Object.assign(new Error('moved'), { code: 'PERMISSION_CHANGED_MEANWHILE' });
    const deps = makeDeps({ applySettingsPatch: vi.fn(async () => { throw moved; }) });
    const { r } = await callPerm({ permissionMode: 'default' }, autoCeiling, deps);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/changed after this call was checked/);
    // An opaque change (Bypass) is not bound — nothing was judged against current values.
    const opaque = makeDeps();
    await callPerm({ defaultEngine: 'codex' }, bypass, opaque);
    expect(vi.mocked(opaque.applySettingsPatch).mock.calls[0]).toHaveLength(2);
  });

  it('a read-only ceiling refuses even a narrowing', async () => {
    expect((await callPerm({ permissionMode: 'plan' }, planCeiling)).r.content[0].text).toMatch(/read-only/);
  });

  it('no field → refused before the judgment; an out-of-range cap → the shared check', async () => {
    expect((await callPerm({}, bypass)).r.content[0].text).toMatch(/Nothing to change/);
    expect((await callPerm({ bmadLoopMax: 0 }, bypass)).r.content[0].text).toMatch(/invalidLoopMax/);
  });

  it('permissionChangeOf maps the call to the gate change', () => {
    const eff = settings();
    expect(permissionChangeOf({ permissionMode: 'plan' }, eff)).toEqual({ kind: 'permission-mode', current: 'acceptEdits', next: 'plan' });
    expect(permissionChangeOf({ codexSandboxPolicy: 'read-only' }, eff)).toEqual({
      kind: 'codex-policy',
      current: { approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' },
      next: { approvalPolicy: 'on-request', sandboxPolicy: 'read-only' },
    });
    expect(permissionChangeOf({ defaultEngine: 'claude' }, eff)).toEqual({ kind: 'opaque' });
  });
});

// ── R5 ────────────────────────────────────────────────────────────────────────────────────

describe('R5 — project delete', () => {
  it('confirm must restate the slug; then deletes and reports what went', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_PROJECT_DELETE_TOOL, { projectSlug: 'other-proj', confirm: 'other' })).content[0].text).toMatch(/confirm/);
    expect(deps.deleteProject).not.toHaveBeenCalled();
    const r = await run(tools, HAMMOC_PROJECT_DELETE_TOOL, { projectSlug: 'other-proj', confirm: 'other-proj', deleteFiles: true });
    expect(r.isError).toBeUndefined();
    expect(deps.deleteProject).toHaveBeenCalledWith('other-proj', true);
    expect(r.structuredContent).toEqual({ message: expect.any(String),
      projectSlug: 'other-proj',
      deleted: { sessionDataDir: '/c/other-proj', projectFolder: OTHER_DIR, methodologyArchive: true, runnerRecords: true },
    });
  });

  it.each([
    ['the same folder', OTHER_DIR],
    ['a folder containing it', path.join(OTHER_DIR, 'sub')],
    ['a folder inside it', path.dirname(OTHER_DIR)],
  ])('refuses the caller\'s own project — %s (by real path, not name)', async (_label, callerDir) => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_PROJECT_DELETE_TOOL, { projectSlug: 'other-proj', confirm: 'other-proj' }, { sessionId: 's', projectSlug: 'zzz', projectPath: callerDir });
    expect(r.content[0].text).toMatch(/own project folder/);
    expect(deps.deleteProject).not.toHaveBeenCalled();
  });

  it('refused while another conversation or a script run works there — with or without deleteFiles; the caller\'s own turn is ignored', async () => {
    for (const deleteFiles of [false, true]) {
      const deps = makeDeps();
      const busy = capture(deps, makeGateDeps({ runningTurnSessions: (slug) => (slug === 'other-proj' ? ['sess-1', 'sess-9'] : []) }));
      expect((await run(busy, HAMMOC_PROJECT_DELETE_TOOL, { projectSlug: 'other-proj', confirm: 'other-proj', deleteFiles })).content[0].text).toMatch(/in progress/);
      const running = capture(deps, makeGateDeps({ runningRunnerTrees: () => [{ instanceId: "run-1", displayName: "Nightly" }] }));
      expect((await run(running, HAMMOC_PROJECT_DELETE_TOOL, { projectSlug: 'other-proj', confirm: 'other-proj', deleteFiles })).content[0].text).toMatch(/in progress/);
      expect(deps.deleteProject).not.toHaveBeenCalled();
    }
    const deps = makeDeps();
    const selfOnly = capture(deps, makeGateDeps({ runningTurnSessions: () => ['sess-1'] }));
    expect((await run(selfOnly, HAMMOC_PROJECT_DELETE_TOOL, { projectSlug: 'other-proj', confirm: 'other-proj' })).isError).toBeUndefined();
  });

  // Story 64.4: a person behind the call — a card listing the work; its approval runs this
  // handler, which still refuses while a run is live (the screen's delete does too).
  it('a person behind the call: work in progress raises a card; a live run says stop it first and its approval fails with the service refusal', async () => {
    const raised: Array<NonNullable<Parameters<NonNullable<GradeGateDeps['requestConfirmation']>>[0]['call']>> = [];
    const person = (over: Partial<GradeGateDeps>) =>
      makeGateDeps({
        callerHasPerson: () => true,
        requestConfirmation: async (input) => {
          raised.push(input.call!);
          return { card: { id: `card-${raised.length}`, action: 'tool-call', callerSessionId: input.callerSessionId, callerProjectSlug: input.callerProjectSlug, createdAt: 0, status: 'open', content: input.call!.content } as never, duplicate: false };
        },
        ...over,
      });
    const live = makeDeps({ deleteProject: vi.fn(async () => ({ ok: false as const, reason: 'runner-active' as const })) });
    const r = await run(capture(live, person({ runningRunnerTrees: (slug) => (slug === 'other-proj' ? [{ instanceId: 'run-1', displayName: 'Nightly' }] : []) })), HAMMOC_PROJECT_DELETE_TOOL, { projectSlug: 'other-proj', confirm: 'other-proj' });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toMatch(/^Awaiting a person/);
    expect(raised[0].content).toMatchObject({ reasons: ['in-progress'], effect: { kind: 'worktree' }, runsBlock: true, busy: { runs: [{ instanceId: 'run-1', name: 'Nightly' }] } });
    expect(live.deleteProject).not.toHaveBeenCalled();
    const done = await raised[0].execute();
    expect(done).toMatchObject({ ok: false });
    expect(!done.ok && done.reason).toMatch(/script run is still live/);

    const turns = makeDeps();
    await run(capture(turns, person({ runningTurnSessions: (slug) => (slug === 'other-proj' ? ['sess-9'] : []) })), HAMMOC_PROJECT_DELETE_TOOL, { projectSlug: 'other-proj', confirm: 'other-proj', deleteFiles: true });
    expect(raised[1].content).toMatchObject({ reasons: ['in-progress'], busy: { sessions: [{ sessionId: 'sess-9' }] } });
    expect((raised[1].content as { runsBlock?: true }).runsBlock).toBeUndefined();
    expect(await raised[1].execute()).toMatchObject({ ok: true });
    expect(turns.deleteProject).toHaveBeenCalledWith('other-proj', true);
  });

  it('the service refusal (a live run) and a partial delete are reported', async () => {
    const deps = makeDeps({ deleteProject: vi.fn(async () => ({ ok: false as const, reason: 'runner-active' as const })) });
    expect((await run(capture(deps), HAMMOC_PROJECT_DELETE_TOOL, { projectSlug: 'other-proj', confirm: 'other-proj' })).content[0].text).toMatch(/script run is still live/);
    const partial = makeDeps({
      deleteProject: vi.fn(async () => ({
        ok: true as const,
        removed: { sessionDataDir: '/c/o', deleteFilesRequested: true, projectFilesDeleted: false, projectFilesError: 'EBUSY', methodologyArchiveRemoved: false },
        runnerRecords: 'kept' as const,
        stoppedTurns: 0,
        closedTerminals: 0,
      })),
    });
    const r = await run(capture(partial), HAMMOC_PROJECT_DELETE_TOOL, { projectSlug: 'other-proj', confirm: 'other-proj', deleteFiles: true });
    expect(r.structuredContent!.remaining).toEqual(['the project folder (EBUSY)', 'the script-runner records (kept)']);
  });

  // RU-09.1.1 v2 #27·#30 (owner answer ⓐ): what the delete stopped is told, as the screen's confirmation tells it beforehand.
  it('reports the turns it stopped and the terminals it closed', async () => {
    const deps = makeDeps({
      deleteProject: vi.fn(async () => ({
        ok: true as const,
        removed: { sessionDataDir: '/c/o', deleteFilesRequested: false, projectFilesDeleted: false, methodologyArchiveRemoved: false },
        runnerRecords: 'deleted' as const,
        stoppedTurns: 2,
        closedTerminals: 1,
      })),
    });
    const r = await run(capture(deps), HAMMOC_PROJECT_DELETE_TOOL, { projectSlug: 'other-proj', confirm: 'other-proj' });
    expect(r.content[0].text).toContain('First stopped 2 conversation turn(s) still answering and closed 1 open terminal(s).');
    expect(r.structuredContent).toMatchObject({ stoppedTurns: 2, closedTerminals: 1 });
  });

  // RU-05.1 v2 #9: stopped turns only happen behind a card (a conversation answering there raises
  // one), and the card's line is all the person sees — what it stopped and what it left stay on it.
  it('an approved card keeps what the delete stopped and what it left in place', async () => {
    const raised: Array<NonNullable<Parameters<NonNullable<GradeGateDeps['requestConfirmation']>>[0]['call']>> = [];
    const gate = makeGateDeps({
      callerHasPerson: () => true,
      runningTurnSessions: (slug) => (slug === 'other-proj' ? ['sess-9'] : []),
      requestConfirmation: async (input) => {
        raised.push(input.call!);
        return { card: { id: 'card-1', action: 'tool-call', callerSessionId: input.callerSessionId, callerProjectSlug: input.callerProjectSlug, createdAt: 0, status: 'open', content: input.call!.content } as never, duplicate: false };
      },
    });
    const deps = makeDeps({
      deleteProject: vi.fn(async () => ({
        ok: true as const,
        removed: { sessionDataDir: '/c/o', deleteFilesRequested: true, projectFilesDeleted: false, projectFilesError: 'EACCES', methodologyArchiveRemoved: false },
        runnerRecords: 'deleted' as const,
        stoppedTurns: 1,
        closedTerminals: 1,
      })),
    });
    await run(capture(deps, gate), HAMMOC_PROJECT_DELETE_TOOL, { projectSlug: 'other-proj', confirm: 'other-proj', deleteFiles: true });
    const done = await raised[0].execute();
    expect(done.ok).toBe(true);
    expect(done.ok && done.outcome.summary).toBe(
      'Deleted project "other-proj": its conversation records and its script-runner records.' +
        ' First stopped 1 conversation turn(s) still answering and closed 1 open terminal(s).' +
        ' Left in place: the project folder (EACCES).',
    );
  });

  it('a project whose folder cannot be resolved is refused before anything runs (fail-closed)', async () => {
    const deps = makeDeps({ resolveProjectBySlug: vi.fn(async (slug: string) => (slug === 'other-proj' ? null : INFOS[slug] ?? null)) });
    const r = await run(capture(deps), HAMMOC_PROJECT_DELETE_TOOL, { projectSlug: 'other-proj', confirm: 'other-proj' });
    expect(r.isError).toBe(true);
    expect(deps.deleteProject).not.toHaveBeenCalled();
  });
});

describe('R5 — methodology transition', () => {
  it('confirm = the canonical slug of the own project when projectSlug is omitted; the own project is allowed', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_PROJECT_TRANSITION_TOOL, { targetMethodology: 'grovespec', confirm: 'proj' })).content[0].text).toMatch(/"Proj"/);
    const r = await run(tools, HAMMOC_PROJECT_TRANSITION_TOOL, { targetMethodology: 'grovespec', confirm: 'Proj' });
    expect(r.isError).toBeUndefined();
    // archivePaths omitted → the dialog's default: the entries marked archive.
    expect(deps.transitionMethodology).toHaveBeenCalledWith('Proj', 'grovespec', undefined, ['.bmad-core']);
    expect(deps.broadcastSettings).toHaveBeenCalledWith('Proj');
    expect(r.structuredContent).toMatchObject({
      fromMethodology: 'bmad', toMethodology: 'grovespec', archivedPaths: ['.bmad-core'], archiveDir: '/home/u/.hammoc/methodology-archive/Proj', installedVersion: '0.24.0',
    });
  });

  it('given archivePaths are checked element by element; refused while work runs there', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    for (const bad of [['../x'], ['/abs'], ['.']]) {
      const r = await run(tools, HAMMOC_PROJECT_TRANSITION_TOOL, { targetMethodology: 'none', archivePaths: bad, confirm: 'Proj' });
      expect(r.content[0].text).toMatch(/project-relative/);
    }
    expect(deps.transitionMethodology).not.toHaveBeenCalled();
    const ok = await run(tools, HAMMOC_PROJECT_TRANSITION_TOOL, { targetMethodology: 'none', archivePaths: ['docs'], confirm: 'Proj' });
    expect(ok.isError).toBeUndefined();
    expect(deps.transitionMethodology).toHaveBeenCalledWith('Proj', 'none', undefined, ['docs']);
    const busy = capture(makeDeps(), makeGateDeps({ runningRunnerTrees: () => [{ instanceId: "run-1", displayName: "Nightly" }] }));
    expect((await run(busy, HAMMOC_PROJECT_TRANSITION_TOOL, { targetMethodology: 'none', confirm: 'Proj' })).content[0].text).toMatch(/in progress/);
  });

  it('an unknown target and a failed version are defined errors', async () => {
    const deps = makeDeps({ transitionMethodology: vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'NO_METHODOLOGY_VERSION' }); }) });
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_PROJECT_TRANSITION_TOOL, { targetMethodology: 'scrum', confirm: 'Proj' })).content[0].text).toMatch(/not a methodology/);
    expect((await run(tools, HAMMOC_PROJECT_TRANSITION_TOOL, { targetMethodology: 'bmad', version: '0.0', confirm: 'Proj', archivePaths: [] })).content[0].text).toMatch(/version "0.0"/);
    expect(deps.broadcastSettings).not.toHaveBeenCalled();
  });

  it('a home-folder refusal says why and that only "none" is open (RU-04.1 v2 verify13 new-A)', async () => {
    const deps = makeDeps({ transitionMethodology: vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'METHODOLOGY_HOME_REFUSED' }); }) });
    const r = await run(capture(deps), HAMMOC_PROJECT_TRANSITION_TOOL, { targetMethodology: 'grovespec', confirm: 'Proj', archivePaths: [] });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/home folder.*Only a switch to "none"/s);
    expect(deps.broadcastSettings).not.toHaveBeenCalled();
  });
});

describe('R5 — relocation backup delete (a global target)', () => {
  it('confirm restates the journal id; the freed size is reported', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_PROJECT_RELOCATION_BACKUP_DELETE_TOOL, { journalId: 'j1', confirm: 'j2' })).isError).toBe(true);
    const r = await run(tools, HAMMOC_PROJECT_RELOCATION_BACKUP_DELETE_TOOL, { journalId: 'j1', confirm: 'j1' });
    expect(r.structuredContent).toEqual({ message: expect.any(String), journalId: 'j1', freedBytes: 2048 });
  });

  it('a running move is refused by the service; an unknown journal too', async () => {
    const deps = makeDeps({ forgetRelocationBackup: vi.fn(async () => ({ rejected: 'blocked' as const })) });
    expect((await run(capture(deps), HAMMOC_PROJECT_RELOCATION_BACKUP_DELETE_TOOL, { journalId: 'j1', confirm: 'j1' })).content[0].text).toMatch(/still running/);
    const missing = makeDeps({ forgetRelocationBackup: vi.fn(async () => ({ rejected: 'not-found' as const })) });
    expect((await run(capture(missing), HAMMOC_PROJECT_RELOCATION_BACKUP_DELETE_TOOL, { journalId: 'jx', confirm: 'jx' })).content[0].text).toMatch(/no relocation "jx"/);
  });

  it('a Codex workspace-write session is refused (global target); danger-full-access is allowed', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps, makeGateDeps({ ceilingOf: () => codexWorkspace })), HAMMOC_PROJECT_RELOCATION_BACKUP_DELETE_TOOL, { journalId: 'j1', confirm: 'j1' });
    expect(r.content[0].text).toMatch(/danger-full-access/);
    expect(deps.forgetRelocationBackup).not.toHaveBeenCalled();
    const ok = await run(capture(deps, makeGateDeps({ ceilingOf: () => codexFull })), HAMMOC_PROJECT_RELOCATION_BACKUP_DELETE_TOOL, { journalId: 'j1', confirm: 'j1' });
    expect(ok.isError).toBeUndefined();
  });
});

describe('ISSUE-195 — project archive tools', () => {
  it('the preview reads only and says what goes in, what is left out and what ends', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_PROJECT_ARCHIVE_PREVIEW_TOOL, { projectSlug: 'other-proj' });
    expect(r.isError).toBeUndefined();
    expect(deps.previewArchive).toHaveBeenCalledWith('other-proj');
    expect(r.content[0].text).toMatch(/12 file\(s\).*2 Claude and 1 Codex.*1 folder\(s\), 8\.6 MB.*1 reservation\(s\) end/);
    expect(deps.archiveProject).not.toHaveBeenCalled();
  });

  it('a preview that is blocked names why, in the REST words', async () => {
    const deps = makeDeps({
      previewArchive: vi.fn(async () => ({ ...(await makeDeps().previewArchive('other-proj')), blocked: { code: 'runner-active' as const } })),
    });
    const r = await run(capture(deps), HAMMOC_PROJECT_ARCHIVE_PREVIEW_TOOL, { projectSlug: 'other-proj' });
    expect(r.content[0].text).toMatch(/cannot be archived now: EN:projectArchive\.error\.runner-active/);
  });

  it('archive: confirm must restate the slug; then archives and reports the archive', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_PROJECT_ARCHIVE_TOOL, { projectSlug: 'other-proj', confirm: 'other' })).content[0].text).toMatch(/confirm/);
    expect(deps.archiveProject).not.toHaveBeenCalled();
    const r = await run(tools, HAMMOC_PROJECT_ARCHIVE_TOOL, { projectSlug: 'other-proj', confirm: 'other-proj' });
    expect(r.isError).toBeUndefined();
    expect(deps.archiveProject).toHaveBeenCalledWith('other-proj');
    expect(r.content[0].text).toMatch(/Archived project "other-proj" as 20261228-120000-other-proj.*closed 1 open terminal\(s\), ended 1 reservation\(s\)/);
  });

  it("archive refuses the caller's own project and work in progress there, like the delete", async () => {
    const deps = makeDeps();
    const own = await run(capture(deps), HAMMOC_PROJECT_ARCHIVE_TOOL, { projectSlug: 'other-proj', confirm: 'other-proj' }, { sessionId: 's', projectSlug: 'zzz', projectPath: OTHER_DIR });
    expect(own.content[0].text).toMatch(/own project folder/);
    const busy = capture(deps, makeGateDeps({ runningTurnSessions: (slug) => (slug === 'other-proj' ? ['sess-9'] : []) }));
    expect((await run(busy, HAMMOC_PROJECT_ARCHIVE_TOOL, { projectSlug: 'other-proj', confirm: 'other-proj' })).content[0].text).toMatch(/in progress/);
    expect(deps.archiveProject).not.toHaveBeenCalled();
  });

  it("a service refusal comes back in the REST words, and nothing is claimed done", async () => {
    const deps = makeDeps({ archiveProject: vi.fn(async () => { throw new ProjectArchiveError('changed', 'x'); }) });
    const r = await run(capture(deps), HAMMOC_PROJECT_ARCHIVE_TOOL, { projectSlug: 'other-proj', confirm: 'other-proj' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe('The project was not archived: EN:projectArchive.error.changed');
  });

  it('list, restore and delete — restore and delete are global targets (Codex needs full access); delete restates the id', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_PROJECT_ARCHIVE_LIST_TOOL, {})).content[0].text).toMatch(/^No archived projects\./);
    const restored = await run(tools, HAMMOC_PROJECT_ARCHIVE_RESTORE_TOOL, { archiveId: 'a1' });
    expect(restored.content[0].text).toMatch(/Restored project "Other" to \/w\/Other \(12 file\(s\)\)/);
    expect((await run(tools, HAMMOC_PROJECT_ARCHIVE_DELETE_TOOL, { archiveId: 'a1', confirm: 'a2' })).isError).toBe(true);
    expect(deps.deleteArchive).not.toHaveBeenCalled();
    expect((await run(tools, HAMMOC_PROJECT_ARCHIVE_DELETE_TOOL, { archiveId: 'a1', confirm: 'a1' })).content[0].text).toMatch(/Deleted archive a1/);
    const codex = capture(deps, makeGateDeps({ ceilingOf: () => codexWorkspace }));
    expect((await run(codex, HAMMOC_PROJECT_ARCHIVE_RESTORE_TOOL, { archiveId: 'a1' })).content[0].text).toMatch(/danger-full-access/);
    expect(deps.restoreArchive).toHaveBeenCalledTimes(1);
  });
});
