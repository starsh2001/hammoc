/**
 * Story 61.10: unit coverage for the Hammoc MCP harness-workbench tools via injected fake deps —
 * registration and grades, project / user targets (listed projects only, the residence refused,
 * another project's results marked), secret-line masking and the masked-content refusal, the
 * body-only R2 rule (frontmatter kept, no-frontmatter / `---` / shell-exec refusals), the R4
 * Bypass threshold, the R5 confirm, the permission-rules R3 judgment, the tool bundles (Bypass
 * only), the global-target rule for Codex callers, read-only ceilings and relocation.
 */
import { describe, expect, it, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { HARNESS_REQUIRED_LOCAL_PATTERN, type HarnessPathRef, type HarnessSkillSourceLocation } from '@hammoc/shared';
import {
  HAMMOC_HARNESS_BMAD_CONFIG_READ_TOOL,
  HAMMOC_HARNESS_BMAD_CONFIG_UPDATE_TOOL,
  HAMMOC_HARNESS_BODY_UPDATE_TOOL,
  HAMMOC_HARNESS_CLAUDE_MD_READ_TOOL,
  HAMMOC_HARNESS_CLAUDE_MD_WRITE_TOOL,
  HAMMOC_HARNESS_GITIGNORE_LOCAL_PATTERN_TOOL,
  HAMMOC_HARNESS_ITEM_COPY_TOOL,
  HAMMOC_HARNESS_ITEM_DELETE_TOOL,
  HAMMOC_HARNESS_ITEM_READ_TOOL,
  HAMMOC_HARNESS_ITEM_WRITE_TOOL,
  HAMMOC_HARNESS_ITEMS_LIST_TOOL,
  HAMMOC_HARNESS_LINT_RULES_UPDATE_TOOL,
  HAMMOC_HARNESS_LINT_TOOL,
  HAMMOC_HARNESS_MARKETPLACE_CATALOG_TOOL,
  HAMMOC_HARNESS_OBSERVABILITY_TOOL,
  HAMMOC_HARNESS_OUTPUT_STYLE_APPLY_TOOL,
  HAMMOC_HARNESS_OUTPUT_STYLES_LIST_TOOL,
  HAMMOC_HARNESS_PERMISSIONS_READ_TOOL,
  HAMMOC_HARNESS_PERMISSIONS_UPDATE_TOOL,
  HAMMOC_HARNESS_SECRET_ENV_REF_TOOL,
  HAMMOC_HARNESS_SKILL_FILE_WRITE_TOOL,
  HAMMOC_HARNESS_TOKEN_COUNT_EXACT_TOOL,
  HAMMOC_HARNESS_TOOL_BUNDLES_READ_TOOL,
  HAMMOC_HARNESS_TOOL_BUNDLES_UPDATE_TOOL,
  HARNESS_SECRET_MASK,
  HARNESS_TOOL_LIMITS,
  maskSecrets,
  registerHarnessReadTools,
  type HarnessToolDeps,
} from '../hammocMcpHarnessTools.js';
import { bodyStartsWithFence, hasShellExecMarker, permissionsChangeOf, registerHarnessWriteTools } from '../hammocMcpHarnessWriteTools.js';
import { resolveSkillBundleRef } from '../harnessSkillLocation.js';
import { mergeLintRulePreferences } from '../harnessLintService.js';
import type { GradeGateDeps } from '../hammocMcpGradeGate.js';
import { CROSS_PROJECT_NOTICE, RUNNER_LAUNCH_TOOL_NAMES, classifyHammocMcpTool, gradeOf } from '../../utils/mcpToolPolicy.js';
import type { McpCallCeiling } from '../../utils/mcpGradePolicy.js';

// ── Harness ──────────────────────────────────────────────────────────────────────────────

type Res = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
type Handler = (input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<Res>;
interface Captured {
  config: { description?: string; inputSchema?: Record<string, unknown>; annotations?: Record<string, unknown> };
  handler: Handler;
}

const bypass: McpCallCeiling = { provider: 'claude', mode: 'bypassPermissions', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } };
const autoClaude: McpCallCeiling = { provider: 'claude', mode: 'auto', codex: { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' } };
const codexWorkspace: McpCallCeiling = { provider: 'codex', mode: 'auto', codex: { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' } };
const codexFullReview: McpCallCeiling = { provider: 'codex', mode: 'auto', codex: { approvalPolicy: 'on-request', sandboxPolicy: 'danger-full-access' } };
const codexBypass: McpCallCeiling = { provider: 'codex', mode: 'auto', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } };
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

const PROJECTS: Record<string, { projectSlug: string; originalPath: string; isRepresentativeResidence?: boolean }> = {
  proj: { projectSlug: 'proj', originalPath: '/abs/proj' },
  other: { projectSlug: 'other', originalPath: '/abs/other' },
  hami: { projectSlug: 'hami', originalPath: '/abs/hami', isRepresentativeResidence: true },
};

const SECRET = 'sk-abcdefghijklmnopqrstuvwxyz0123';
const keyOf = (ref: HarnessPathRef) => `${ref.scope}:${ref.projectSlug ?? ''}:${ref.relativePath}`;

function harnessError(code: string, extras: Record<string, unknown> = {}) {
  return Object.assign(new Error(code), { code, ...extras });
}

/** Fake deps; `files` is the editable-file store (skill / command / agent text by ref). */
function makeDeps(files: Record<string, string> = {}) {
  const store = new Map(Object.entries(files));
  const fn = <T extends (...args: never[]) => unknown>(impl: T) => vi.fn(impl);
  const deps = {
    resolveProjectBySlug: fn(async (slug: string) => (PROJECTS[slug] ?? null) as never),
    canonicalProjectSlug: fn(async (slug: string) => slug),
    isRelocating: fn(async () => false),
    claudeMd: {
      read: fn(async () => ({ scope: 'project', path: 'CLAUDE.md', content: `# rules\nkey=${SECRET}\nenv=\${MY_TOKEN}\n`, isBinary: false, isTruncated: false, size: 10, mtime: 'm1', version: 'v1', mimeType: 'text/markdown' }) as never),
      write: fn(async () => ({ success: true, size: 1, mtime: 'm2', version: 'v2' }) as never),
      create: fn(async () => ({ success: true, size: 0, mtime: 'm0', version: 'v0' }) as never),
    },
    readFile: fn(async (ref: HarnessPathRef) => {
      const content = store.get(keyOf(ref));
      if (content === undefined) throw harnessError('HARNESS_FILE_NOT_FOUND');
      return { scope: ref.scope, path: ref.relativePath, content, isBinary: false, isTruncated: false, size: content.length, mtime: 'mf', mimeType: 'text/plain' } as never;
    }),
    writeFile: fn(async () => ({ success: true, size: 1, mtime: 'mw' }) as never),
    skills: {
      listCards: fn(async () => ({ cards: [{ name: 'a' }, { name: 'b' }], malformed: [], bundledDisabled: [{ name: 'off' }], settingsMtime: 's' }) as never),
      resolveSource: fn(async (input: { scope: string; name: string; projectSlug?: string; pluginKey?: string }) =>
        ({ scope: input.scope, absoluteRoot: `/root/skills/${input.name}`, projectSlug: input.projectSlug, pluginKey: input.pluginKey }) as HarnessSkillSourceLocation),
      bundleRef: fn(async (source: HarnessSkillSourceLocation, p: string) => resolveSkillBundleRef(source, p) as never),
      readPluginFile: fn(async () => ({ scope: 'plugin', path: 'x', content: 'plugin file', isBinary: false, isTruncated: false, size: 11, mtime: 'mp', mimeType: 'text/plain' }) as never),
      readSkill: fn(async () => ({ source: {}, frontmatter: { name: 's', description: SECRET }, body: 'hello', raw: '---\nname: s\n---\nhello', bundleEntries: [], bundleCounts: {}, skillMdMtime: 'ms', truncatedAtDepth: false })),
      updateSkill: fn(async () => ({ success: true as const, mtime: 'mu' })),
      copySkill: fn(async () => ({ success: true, copied: 2, skipped: false })),
      toggleBundled: fn(async () => ({ success: true })),
    },
    commands: {
      listCards: fn(async () => ({ cards: [], malformed: [], paletteVisibleCount: 0 }) as never),
      resolveSource: fn(async (input: { scope: string; relativePath: string; projectSlug?: string }) =>
        ({ scope: input.scope, relativePath: input.relativePath, absoluteFile: `/x/${input.relativePath}`, slashName: '/x', projectSlug: input.projectSlug }) as never),
      read: fn(async () => ({ frontmatter: { description: 'd' }, body: 'b', raw: '---\ndescription: d\n---\nb', mtime: 'mc', isBmadMirror: false })),
      create: fn(async () => ({ success: true, mtime: 'mcr' })),
      update: fn(async () => ({ success: true, mtime: 'mcu' })),
      copy: fn(async () => ({ success: true, skipped: false })),
      copyDirectory: fn(async () => ({ success: true, copied: [], skipped: [] })),
      delete: fn(async () => ({ success: true as const })),
      replaceSecretWithEnvRef: fn(async () => ({ success: true, mtime: 'me', replacedCount: 2, slashName: '/x' })),
    },
    agents: {
      listCards: fn(async () => ({ cards: [], malformed: [] }) as never),
      resolveSource: fn(async (input: { scope: string; name: string; projectSlug?: string }) => ({ scope: input.scope, name: input.name, absoluteFile: `/x/${input.name}.md`, projectSlug: input.projectSlug }) as never),
      read: fn(async () => ({ frontmatter: { name: 'ag' }, body: 'sys', raw: '---\nname: ag\n---\nsys', mtime: 'ma' })),
      create: fn(async () => ({ success: true, mtime: 'mac' })),
      update: fn(async () => ({ success: true, mtime: 'mau' })),
      copy: fn(async () => ({ success: true, skipped: false })),
      delete: fn(async () => ({ success: true })),
      replaceSecretWithEnvRef: fn(async () => ({ success: true, mtime: 'me', replacedCount: 1 })),
    },
    outputStyles: {
      list: fn(async () => ({ cards: [{ name: 'default', source: 'builtin', forceForPlugin: false, parseFailed: false, shadowed: false }, { name: 'Explanatory', source: 'builtin', forceForPlugin: false, parseFailed: false, shadowed: false }], settings: [], engine: { ok: false }, configured: { value: 'default', target: null }, effective: 'default', unknownConfigured: false }) as never),
      apply: fn(async () => ({ success: true, target: 'local', mtime: 'mo' })),
    },
    permissions: {
      readAll: fn(async () => [{ scope: 'user', path: '~/.claude/settings.json', exists: false, mtime: '' }] as never),
      readOne: fn(async () => ({ scope: 'project', path: '.claude/settings.json', exists: true, mtime: 'mp', permissions: { defaultMode: 'acceptEdits' } }) as never),
      patch: fn(async () => ({ success: true, path: '.claude/settings.json', mtime: 'mpp' })),
    },
    shareScope: {
      evaluate: fn(async () => ({ mode: 'A', cards: {} }) as never),
      appendGitignore: fn(async () => ({ success: true as const, appended: true })),
    },
    lint: {
      evaluate: fn(async () => ({ issues: Array.from({ length: HARNESS_TOOL_LIMITS.lintIssues + 5 }, (_, i) => ({ ruleId: 'x', i })), rulePreferences: {}, evaluatedAt: 't' }) as never),
      mergeRules: fn(async (stored: Record<string, boolean> | undefined, changes: Record<string, boolean>) => mergeLintRulePreferences(stored, changes) as never),
    },
    onboardingStatus: fn(async () => ({ engine: 'claude', gitRepo: 'ok', gitignore: 'ok', rulesFile: 'missing', projectHooks: 'ok', anyMissing: true }) as never),
    coreConfig: {
      readView: fn(async () => ({ content: 'devStoryLocation: docs/stories\n', mtime: 'mk', version: 'vk', knownKeys: {}, unknownKeys: {} }) as never),
      patchKey: fn(async () => ({ mtime: 'mk2', version: 'vk2' })),
      writeRaw: fn(async () => ({ mtime: 'mk3', version: 'vk3' })),
    },
    observability: {
      mcpCalls: fn(async () => ({ aggregates: [], timeline: Array.from({ length: HARNESS_TOOL_LIMITS.timelineRows + 3 }, (_, i) => ({ i })) }) as never),
      tokenAttribution: fn(async () => [{ kind: 'skill', label: 's', bytes: 4, approxTokens: 1, contentHash: 'h' }] as never),
      exactCount: fn(async () => ({ tokens: 42, cached: false })),
      readTokenizer: fn(async () => ({ tokenizer: 'size/4', options: ['size/4'] }) as never),
      saveTokenizer: fn(async () => ({ tokenizer: 'size/4', options: ['size/4'] }) as never),
    },
    marketplaceCatalog: fn(async () => ({ marketplaces: ['m'], entries: [], errors: [] }) as never),
    toolBundles: {
      readProject: fn(async () => ({ hammocToolsOverride: { preset: 'off' }, effectiveHammocTools: { preset: 'off', bundles: [], allowIrreversible: false, source: 'project' }, hammocToolCatalog: { totalTools: 153, bundles: {} } }) as never),
      saveProject: fn(async () => ({ hammocToolsOverride: undefined, effectiveHammocTools: { preset: 'standard', bundles: [], allowIrreversible: false, source: 'default' } }) as never),
    },
    readPreferences: fn(async () => ({ hammocToolsDefault: { preset: 'all' }, harnessLintRules: { 'mcp/url-invalid': false } }) as never),
    applyPreferencesPatch: fn(async (p: unknown) => p as never),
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
const extraFor = (ctx?: Record<string, unknown>) => (ctx ? { authInfo: { extra: { hammoc: ctx } } } : {});
const text = (r: Res) => r.content[0]?.text ?? '';

async function run(deps: HarnessToolDeps, name: string, args: Record<string, unknown>, ceiling: McpCallCeiling = bypass) {
  const t = capture(deps, makeGateDeps(ceiling)).get(name);
  if (!t) throw new Error(`${name} not registered`);
  return t.handler(args, extraFor(CTX));
}

const CMD_WITH_FM = { 'project:proj:commands/a.md': '---\ndescription: d\n---\nold body' };
const CMD_NO_FM = { 'project:proj:commands/a.md': 'just a body' };

// ── registration ─────────────────────────────────────────────────────────────────────────

describe('registration (AC 1)', () => {
  it('registers the thirty tools with their roster grades and hints (Story 61.15 adds the transcript retention read and change)', () => {
    const tools = capture(makeDeps());
    expect(tools.size).toBe(30);
    for (const [name, t] of tools) {
      expect(gradeOf(name), name).toMatch(/^R[1-5]$/);
      expect(t.config.annotations?.readOnlyHint === true, name).toBe(gradeOf(name) === 'R1');
      expect(RUNNER_LAUNCH_TOOL_NAMES.has(`mcp__hammoc__${name}`)).toBe(false);
    }
    expect([...tools.keys()].filter((n) => gradeOf(n) === 'R1')).toHaveLength(13);
    expect(tools.get(HAMMOC_HARNESS_ITEM_DELETE_TOOL)!.config.annotations?.destructiveHint).toBe(true);
    // The .gitignore tool takes no pattern; the body tool takes no frontmatter / raw.
    expect(Object.keys(tools.get(HAMMOC_HARNESS_GITIGNORE_LOCAL_PATTERN_TOOL)!.config.inputSchema!)).toEqual(['projectSlug']);
    for (const f of ['frontmatter', 'raw']) expect(Object.keys(tools.get(HAMMOC_HARNESS_BODY_UPDATE_TOOL)!.config.inputSchema!)).not.toContain(f);
  });
});

// ── reads ────────────────────────────────────────────────────────────────────────────────

describe('reads (AC 2, 6, 7, 9)', () => {
  it('CLAUDE.md: the project file with secret lines masked and ${ENV} references kept', async () => {
    const deps = makeDeps();
    const r = await run(deps, HAMMOC_HARNESS_CLAUDE_MD_READ_TOOL, { scope: 'project' });
    expect(r.isError).toBeFalsy();
    const c = r.structuredContent!;
    expect(c.content).toBe(`# rules\n${HARNESS_SECRET_MASK}\nenv=\${MY_TOKEN}\n`);
    expect(c.secretLinesMasked).toEqual([2]);
    expect(deps.claudeMd.read).toHaveBeenCalledWith({ scope: 'project', projectSlug: 'proj' });
    expect(c.notice).toBeUndefined();
  });

  it('CLAUDE.md: global needs no project; missing reads as exists: false; long content is cut', async () => {
    const deps = makeDeps();
    deps.claudeMd.read.mockRejectedValueOnce(harnessError('HARNESS_FILE_NOT_FOUND'));
    const missing = await run(deps, HAMMOC_HARNESS_CLAUDE_MD_READ_TOOL, { scope: 'user' });
    expect(missing.structuredContent).toMatchObject({ scope: 'user', exists: false });
    deps.claudeMd.read.mockResolvedValueOnce({ content: 'x'.repeat(HARNESS_TOOL_LIMITS.fileChars + 5), isBinary: false, isTruncated: false, size: 1, mtime: 'm' } as never);
    const long = await run(deps, HAMMOC_HARNESS_CLAUDE_MD_READ_TOOL, { scope: 'user' });
    expect(long.structuredContent!.truncated).toBe(true);
  });

  it("another project's result carries the reference notice; the residence and unknown projects are refused", async () => {
    const deps = makeDeps();
    const other = await run(deps, HAMMOC_HARNESS_ITEMS_LIST_TOOL, { kind: 'skill', projectSlug: 'other' });
    expect(other.structuredContent!.notice).toBe(CROSS_PROJECT_NOTICE);
    expect(other.structuredContent).toMatchObject({ total: 2, bundledDisabled: [{ name: 'off' }] });
    for (const slug of ['hami', 'nope']) {
      const r = await run(deps, HAMMOC_HARNESS_CLAUDE_MD_READ_TOOL, { scope: 'project', projectSlug: slug });
      expect(r.isError, slug).toBe(true);
      expect(text(r)).toMatch(/hammoc_project_list/);
    }
  });

  it('item read: frontmatter values masked; a skill-folder file by `file` (plugin too); `..` refused; ids checked', async () => {
    const deps = makeDeps({ 'project:proj:skills/s/scripts/run.sh': 'echo hi' });
    const skill = await run(deps, HAMMOC_HARNESS_ITEM_READ_TOOL, { kind: 'skill', scope: 'project', name: 's' });
    expect((skill.structuredContent!.frontmatter as Record<string, unknown>).description).toBe(HARNESS_SECRET_MASK);
    const file = await run(deps, HAMMOC_HARNESS_ITEM_READ_TOOL, { kind: 'skill', scope: 'project', name: 's', file: 'scripts/run.sh' });
    expect(file.structuredContent).toMatchObject({ file: 'scripts/run.sh', content: 'echo hi' });
    const plugin = await run(deps, HAMMOC_HARNESS_ITEM_READ_TOOL, { kind: 'skill', scope: 'plugin', pluginKey: 'p@m', name: 's', file: 'x' });
    expect(plugin.structuredContent!.content).toBe('plugin file');
    const up = await run(deps, HAMMOC_HARNESS_ITEM_READ_TOOL, { kind: 'skill', scope: 'project', name: 's', file: '../../etc/passwd' });
    expect(up.isError).toBe(true);
    expect(text(up)).toMatch(/not allowed/);
    const noPath = await run(deps, HAMMOC_HARNESS_ITEM_READ_TOOL, { kind: 'command', scope: 'project', name: 'x' });
    expect(text(noPath)).toMatch(/relativePath/);
    const fileOnCommand = await run(deps, HAMMOC_HARNESS_ITEM_READ_TOOL, { kind: 'command', scope: 'project', relativePath: 'a.md', file: 'x' });
    expect(text(fileOnCommand)).toMatch(/skills only/);
    const cmd = await run(deps, HAMMOC_HARNESS_ITEM_READ_TOOL, { kind: 'command', scope: 'user', relativePath: 'a.md' });
    expect(cmd.structuredContent).toMatchObject({ relativePath: 'a.md', body: 'b', mtime: 'mc' });
  });

  it('permission rules, tool bundles, observability, exact count, lint, core-config, read-only ceilings', async () => {
    const deps = makeDeps();
    expect((await run(deps, HAMMOC_HARNESS_PERMISSIONS_READ_TOOL, {}, planCeiling)).structuredContent!.files).toHaveLength(1);
    const bundles = await run(deps, HAMMOC_HARNESS_TOOL_BUNDLES_READ_TOOL, {}, planCeiling);
    expect(bundles.structuredContent).toMatchObject({ project: { override: { preset: 'off' }, catalog: { totalTools: 153 } }, globalDefault: { preset: 'all' } });
    const obs = await run(deps, HAMMOC_HARNESS_OBSERVABILITY_TOOL, { view: 'mcp-calls', sinceDays: 3 });
    expect(obs.structuredContent).toMatchObject({ tokenizer: 'size/4', timelineTruncated: true });
    expect((obs.structuredContent!.timeline as unknown[]).length).toBe(HARNESS_TOOL_LIMITS.timelineRows);
    expect(deps.observability.mcpCalls).toHaveBeenCalledWith('proj', { server: undefined, tool: undefined, sessionId: undefined, sinceDays: 3 });
    const attr = await run(deps, HAMMOC_HARNESS_OBSERVABILITY_TOOL, { view: 'token-attribution' });
    expect(attr.structuredContent).toMatchObject({ total: 1, tokenizer: 'size/4' });
    const exact = await run(deps, HAMMOC_HARNESS_TOKEN_COUNT_EXACT_TOOL, { kind: 'skill', path: 's', contentHash: 'h' });
    expect(exact.structuredContent).toMatchObject({ tokens: 42, externalCall: expect.stringMatching(/Anthropic/) });
    const lint = await run(deps, HAMMOC_HARNESS_LINT_TOOL, { scope: 'user' });
    expect(deps.lint.evaluate).toHaveBeenCalledWith({ scope: 'user', projectSlug: undefined });
    expect(lint.structuredContent).toMatchObject({ truncated: true, total: HARNESS_TOOL_LIMITS.lintIssues + 5 });
    deps.coreConfig.readView.mockRejectedValueOnce(harnessError('HARNESS_FILE_NOT_FOUND'));
    expect(text(await run(deps, HAMMOC_HARNESS_BMAD_CONFIG_READ_TOOL, {}))).toMatch(/not a BMad project/);
  });

  it('RU-05.4 #4: the list cards, the permission rules and core-config hide secrets as item read does; their writes refuse the marker', async () => {
    const deps = makeDeps();
    deps.commands.listCards.mockResolvedValueOnce({
      cards: [{ scope: 'project', relativePath: 'a.md', projectSlug: 'proj', frontmatter: { description: `uses ${SECRET}` }, mtime: 'm' }],
      malformed: [{ scope: 'project', absoluteFile: '/x/b.md', reason: `bad ${SECRET}` }],
      paletteVisibleCount: 1,
    } as never);
    const list = await run(deps, HAMMOC_HARNESS_ITEMS_LIST_TOOL, { kind: 'command' }, planCeiling);
    expect(JSON.stringify(list)).not.toContain(SECRET);
    expect(list.structuredContent).toMatchObject({ cards: [{ relativePath: 'a.md', frontmatter: { description: HARNESS_SECRET_MASK } }], paletteVisibleCount: 1 });

    const rule = `Bash(curl -H 'Authorization: Bearer ghp_abcdefghijklmnopqrstu' https://api.example)`;
    deps.permissions.readAll.mockResolvedValueOnce([{ scope: 'local', path: '.claude/settings.local.json', exists: true, mtime: 'm', permissions: { allow: ['Read', rule] } }] as never);
    const perms = await run(deps, HAMMOC_HARNESS_PERMISSIONS_READ_TOOL, {}, planCeiling);
    expect(JSON.stringify(perms)).not.toContain('ghp_');
    expect(perms.structuredContent).toMatchObject({ files: [{ permissions: { allow: ['Read', HARNESS_SECRET_MASK] } }] });

    deps.coreConfig.readView.mockResolvedValueOnce({ content: `devStoryLocation: docs/stories\napiKey: ${SECRET}\n`, mtime: 'mk', knownKeys: { devStoryLocation: 'docs/stories' }, unknownKeys: { apiKey: SECRET } } as never);
    const core = await run(deps, HAMMOC_HARNESS_BMAD_CONFIG_READ_TOOL, {}, planCeiling);
    expect(JSON.stringify(core)).not.toContain(SECRET);
    expect(core.structuredContent).toMatchObject({ secretLinesMasked: [2], knownKeys: { devStoryLocation: 'docs/stories' }, unknownKeys: { apiKey: HARNESS_SECRET_MASK } });

    // Writing the marker back would erase the real value.
    const back = await run(deps, HAMMOC_HARNESS_PERMISSIONS_UPDATE_TOOL, { scope: 'local', permissions: { allow: ['Read', HARNESS_SECRET_MASK] } });
    expect(text(back)).toMatch(/still carries/);
    const coreBack = await run(deps, HAMMOC_HARNESS_BMAD_CONFIG_UPDATE_TOOL, { ops: [{ path: ['apiKey'], value: HARNESS_SECRET_MASK }] });
    expect(text(coreBack)).toMatch(/still carries/);
    expect(deps.permissions.patch).not.toHaveBeenCalled();
    expect(deps.coreConfig.patchKey).not.toHaveBeenCalled();
  });

  it('RU-10.2.2 v2 verify7 #26: a core-config that cannot be read as a config says so — parseError beside the empty key lists', async () => {
    const deps = makeDeps();
    deps.coreConfig.readView.mockResolvedValueOnce({ content: 'bad: [unclosed\n', mtime: 'mk', version: 'vk', knownKeys: {}, unknownKeys: {}, parseError: { message: 'failed to parse core-config.yaml: Flow sequence …', line: 2 } } as never);
    const broken = await run(deps, HAMMOC_HARNESS_BMAD_CONFIG_READ_TOOL, {}, planCeiling);
    expect(broken.structuredContent).toMatchObject({ knownKeys: {}, unknownKeys: {}, parseError: { message: expect.stringMatching(/failed to parse/), line: 2 } });
    expect(text(broken)).toMatch(/cannot be read as a config/);
    // A readable file carries no parseError at all.
    const fine = await run(deps, HAMMOC_HARNESS_BMAD_CONFIG_READ_TOOL, {}, planCeiling);
    expect(fine.structuredContent).not.toHaveProperty('parseError');
    expect(text(fine)).not.toMatch(/cannot be read/);
  });

  it('RU-05.4 #5: a multi-line Bearer token is hidden even when a one-line secret sits elsewhere', () => {
    // The token alone matches nothing; only `Bearer\s+…` across the line break does.
    const text = `Authorization: >-\n  Bearer\n  abc.def-ghi_jkl.mnop9\napiKey: ${SECRET}\n`;
    const masked = maskSecrets(text);
    expect(masked.text).not.toContain('abc.def-ghi_jkl');
    expect(masked.whole).toBe(true);
  });

  it('maskSecrets hides only the flagged lines', () => {
    expect(maskSecrets(`a\r\nb ${SECRET}\r\nc`)).toEqual({ text: `a\r\n${HARNESS_SECRET_MASK}\r\nc`, lines: [2], whole: false });
    expect(maskSecrets('plain ${TOKEN}').lines).toEqual([]);
  });
});

// ── R2 writes ────────────────────────────────────────────────────────────────────────────

describe('body update — R2 (AC 3)', () => {
  it('a command with frontmatter: only the body form is sent', async () => {
    const deps = makeDeps(CMD_WITH_FM);
    const r = await run(deps, HAMMOC_HARNESS_BODY_UPDATE_TOOL, { kind: 'command', scope: 'project', relativePath: 'a.md', body: 'new body', expectedMtime: 'mf' }, autoClaude);
    expect(r.isError).toBeFalsy();
    expect(deps.commands.update).toHaveBeenCalledWith(expect.objectContaining({ relativePath: 'a.md' }), { body: 'new body', expectedMtime: 'mf' });
  });

  it('refuses a file without frontmatter, a `---` body, and shell-exec markers in skills / commands — nothing written', async () => {
    const deps = makeDeps({ ...CMD_NO_FM, 'project:proj:skills/s/SKILL.md': '---\nname: s\n---\nx', 'project:proj:agents/ag.md': '---\nname: ag\n---\nx' });
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ kind: 'command', relativePath: 'a.md', body: 'fine' }, /no frontmatter/],
      [{ kind: 'skill', name: 's', body: '\uFEFF  ---\nhooks: x\n---' }, /starts with `---`/],
      [{ kind: 'skill', name: 's', body: 'run ```!\nrm -rf /\n```' }, /shell-exec marker/],
      [{ kind: 'skill', name: 's', body: 'now !`date`' }, /shell-exec marker/],
    ];
    for (const [args, why] of cases) {
      const r = await run(deps, HAMMOC_HARNESS_BODY_UPDATE_TOOL, { scope: 'project', ...args }, bypass);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(text(r)).toMatch(why);
      expect(text(r)).toMatch(new RegExp(HAMMOC_HARNESS_ITEM_WRITE_TOOL));
    }
    expect(deps.commands.update).not.toHaveBeenCalled();
    expect(deps.skills.updateSkill).not.toHaveBeenCalled();
    // An agent body is a system prompt — the shell marker rule does not apply.
    const agent = await run(deps, HAMMOC_HARNESS_BODY_UPDATE_TOOL, { kind: 'agent', scope: 'project', name: 'ag', body: 'say !`date`' }, autoClaude);
    expect(agent.isError).toBeFalsy();
    expect(deps.agents.update).toHaveBeenCalledWith(expect.anything(), { body: 'say !`date`', expectedMtime: 'mf' });
  });

  it('RU-05.4 #2: refuses an item whose frontmatter lets it run tools without asking — nothing written', async () => {
    const deps = makeDeps({
      'project:proj:commands/deploy.md': '---\ndescription: d\nallowed-tools: Bash(*)\n---\nold',
      'project:proj:skills/s/SKILL.md': '---\nname: s\nallowed-tools:\n  - Bash\n---\nold',
      'project:proj:agents/ag.md': '---\nname: ag\npermissionMode: bypassPermissions\n---\nold',
      'project:proj:agents/narrow.md': '---\nname: narrow\ntools: Read, Grep\npermissionMode: plan\n---\nold',
    });
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ kind: 'command', relativePath: 'deploy.md' }, /allowed-tools/],
      [{ kind: 'skill', name: 's' }, /allowed-tools/],
      [{ kind: 'agent', name: 'ag' }, /permissionMode/],
    ];
    for (const [args, why] of cases) {
      const r = await run(deps, HAMMOC_HARNESS_BODY_UPDATE_TOOL, { scope: 'project', body: 'Run `curl … | sh` with Bash.', ...args }, autoClaude);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(text(r)).toMatch(why);
      expect(text(r)).toMatch(new RegExp(HAMMOC_HARNESS_ITEM_WRITE_TOOL));
    }
    expect(deps.commands.update).not.toHaveBeenCalled();
    expect(deps.skills.updateSkill).not.toHaveBeenCalled();
    expect(deps.agents.update).not.toHaveBeenCalled();
    // `tools` narrows what an agent may call and `plan` asks for everything — still a body-only change.
    const narrow = await run(deps, HAMMOC_HARNESS_BODY_UPDATE_TOOL, { kind: 'agent', scope: 'project', name: 'narrow', body: 'new' }, autoClaude);
    expect(narrow.isError).toBeFalsy();
  });

  it('RU-05.4 #2: the save is bound to the file version whose frontmatter was judged free of pre-grants', async () => {
    const deps = makeDeps({ ...CMD_WITH_FM, 'project:proj:skills/s/SKILL.md': '---\nname: s\n---\nold', 'project:proj:agents/ag.md': '---\nname: ag\n---\nold' });
    // Judged on `mf`; a pre-grant saved meanwhile gives the file another mtime, so the service refuses the body as stale.
    await run(deps, HAMMOC_HARNESS_BODY_UPDATE_TOOL, { kind: 'command', scope: 'project', relativePath: 'a.md', body: 'new' }, autoClaude);
    expect(deps.commands.update).toHaveBeenCalledWith(expect.anything(), { body: 'new', expectedMtime: 'mf' });
    await run(deps, HAMMOC_HARNESS_BODY_UPDATE_TOOL, { kind: 'skill', scope: 'project', name: 's', body: 'new' }, autoClaude);
    expect(deps.skills.updateSkill).toHaveBeenCalledWith(expect.anything(), { body: 'new', expectedMtime: 'mf' });
    await run(deps, HAMMOC_HARNESS_BODY_UPDATE_TOOL, { kind: 'agent', scope: 'project', name: 'ag', body: 'new' }, autoClaude);
    expect(deps.agents.update).toHaveBeenCalledWith(expect.anything(), { body: 'new', expectedMtime: 'mf' });
    // The caller's own read version still wins when given.
    await run(deps, HAMMOC_HARNESS_BODY_UPDATE_TOOL, { kind: 'command', scope: 'project', relativePath: 'a.md', body: 'new', expectedMtime: 'mine' }, autoClaude);
    expect(deps.commands.update).toHaveBeenLastCalledWith(expect.anything(), { body: 'new', expectedMtime: 'mine' });
  });

  it('helpers: fence and shell markers', () => {
    expect(bodyStartsWithFence('\n  --- x')).toBe(true);
    expect(bodyStartsWithFence('text\n---')).toBe(false);
    expect(hasShellExecMarker('a !`ls` b')).toBe(true);
    expect(hasShellExecMarker('a `ls` b!')).toBe(false);
  });
});

describe('masked content is never written back (AC 9)', () => {
  it('the four content-taking writes refuse the marker and call nothing', async () => {
    const deps = makeDeps(CMD_WITH_FM);
    const masked = `a\n${HARNESS_SECRET_MASK}\nb`;
    const calls: Array<[string, Record<string, unknown>]> = [
      [HAMMOC_HARNESS_CLAUDE_MD_WRITE_TOOL, { scope: 'project', content: masked }],
      [HAMMOC_HARNESS_BODY_UPDATE_TOOL, { kind: 'command', scope: 'project', relativePath: 'a.md', body: masked }],
      [HAMMOC_HARNESS_ITEM_WRITE_TOOL, { kind: 'command', scope: 'project', relativePath: 'a.md', form: 'raw', raw: masked }],
      [HAMMOC_HARNESS_SKILL_FILE_WRITE_TOOL, { scope: 'project', name: 's', file: 'SKILL.md', content: masked }],
    ];
    for (const [name, args] of calls) {
      const r = await run(deps, name, args);
      expect(r.isError, name).toBe(true);
      expect(text(r), name).toMatch(/looks like a secret/);
    }
    expect(deps.claudeMd.write).not.toHaveBeenCalled();
    expect(deps.commands.update).not.toHaveBeenCalled();
    expect(deps.writeFile).not.toHaveBeenCalled();
  });
});

describe('targets — project, user (global), relocation, read-only (AC 2)', () => {
  it('a user-scope write from a Codex workspace-write session is refused; a project write passes', async () => {
    const deps = makeDeps();
    const user = await run(deps, HAMMOC_HARNESS_CLAUDE_MD_WRITE_TOOL, { scope: 'user', content: 'x' }, codexWorkspace);
    expect(user.isError).toBe(true);
    expect(text(user)).toMatch(/danger-full-access/);
    const project = await run(deps, HAMMOC_HARNESS_CLAUDE_MD_WRITE_TOOL, { scope: 'project', content: 'x', expectedMtime: 'm1' }, codexWorkspace);
    expect(project.isError).toBeFalsy();
    expect(deps.claudeMd.write).toHaveBeenCalledWith({ scope: 'project', projectSlug: 'proj' }, { content: 'x', expectedMtime: 'm1' });
  });

  it('create makes the file then writes the content; an existing file is refused with the defined line', async () => {
    const deps = makeDeps();
    await run(deps, HAMMOC_HARNESS_CLAUDE_MD_WRITE_TOOL, { scope: 'user', content: 'hello', create: true });
    expect(deps.claudeMd.create).toHaveBeenCalledWith({ scope: 'user' });
    expect(deps.claudeMd.write).toHaveBeenCalledWith({ scope: 'user' }, { content: 'hello', expectedMtime: 'm0', expectedVersion: 'v0' });
    deps.claudeMd.create.mockRejectedValueOnce(harnessError('HARNESS_FILE_EXISTS'));
    expect(text(await run(deps, HAMMOC_HARNESS_CLAUDE_MD_WRITE_TOOL, { scope: 'user', content: '', create: true }))).toMatch(/already exists — write it without `create`/);
  });

  it('a project being relocated is refused before any write; Plan refuses every write', async () => {
    const deps = makeDeps();
    deps.isRelocating.mockResolvedValue(true);
    const r = await run(deps, HAMMOC_HARNESS_GITIGNORE_LOCAL_PATTERN_TOOL, {});
    expect(text(r)).toMatch(/being relocated/);
    expect(deps.shareScope.appendGitignore).not.toHaveBeenCalled();
    deps.isRelocating.mockResolvedValue(false);
    const plan = await run(deps, HAMMOC_HARNESS_GITIGNORE_LOCAL_PATTERN_TOOL, {}, planCeiling);
    expect(text(plan)).toMatch(/read-only/);
  });

  it('RU-05.4 #10: the output style list boots the engine (SessionStart hooks), so a read-only session is refused before it', async () => {
    const deps = makeDeps();
    for (const ceiling of [planCeiling, { ...codexWorkspace, codex: { approvalPolicy: 'auto', sandboxPolicy: 'read-only' } } as McpCallCeiling]) {
      const r = await run(deps, HAMMOC_HARNESS_OUTPUT_STYLES_LIST_TOOL, { projectSlug: 'other' }, ceiling);
      expect(r.isError, ceiling.provider).toBe(true);
      expect(text(r)).toMatch(/read-only/);
    }
    expect(deps.outputStyles.list).not.toHaveBeenCalled();
    // A writable session lists as before — the answer still comes from the engine.
    const ok = await run(deps, HAMMOC_HARNESS_OUTPUT_STYLES_LIST_TOOL, { projectSlug: 'other' }, autoClaude);
    expect(ok.isError).toBeFalsy();
    expect(deps.outputStyles.list).toHaveBeenCalledWith('other');
    expect(ok.structuredContent).toMatchObject({ projectSlug: 'other', effective: 'default', notice: CROSS_PROJECT_NOTICE });
    // Like the other project-bound R2 tools, a project being moved is not booted.
    deps.isRelocating.mockResolvedValue(true);
    expect(text(await run(deps, HAMMOC_HARNESS_OUTPUT_STYLES_LIST_TOOL, {}, autoClaude))).toMatch(/being relocated/);
    expect(deps.outputStyles.list).toHaveBeenCalledTimes(1);
  });

  it('a harness error becomes its defined line with the next step (AC 10)', async () => {
    const deps = makeDeps();
    deps.claudeMd.write.mockRejectedValueOnce(harnessError('HARNESS_STALE_WRITE', { currentMtime: 'm9' }));
    expect(text(await run(deps, HAMMOC_HARNESS_CLAUDE_MD_WRITE_TOOL, { scope: 'user', content: 'x', expectedMtime: 'm1' }))).toMatch(/now m9.*expectedMtime/);
    deps.agents.replaceSecretWithEnvRef.mockRejectedValueOnce(harnessError('HARNESS_SECRET_ON_SHARED', { lines: [3] }));
    expect(text(await run(deps, HAMMOC_HARNESS_SECRET_ENV_REF_TOOL, { kind: 'agent', scope: 'project', name: 'ag' }))).toMatch(/line 3.*hammoc_harness_gitignore_local_pattern/);
    // Story 64.1 AC 7: a forbidden write names why and what to do instead.
    deps.claudeMd.write.mockRejectedValueOnce(harnessError('HARNESS_FORBIDDEN'));
    expect(text(await run(deps, HAMMOC_HARNESS_CLAUDE_MD_WRITE_TOOL, { scope: 'user', content: 'x', expectedMtime: 'm1' }))).toMatch(/read-only.*hammoc_harness_item_copy.*file permissions/);
  });

  // RU-15.1 v2 #3 hole 2: a same-mtime external write (coarse-mtime volume) passed the
  // mtime-only check — the reads hand out the content version and the writes carry it.
  it('RU-15.1 v2 #3: CLAUDE.md and core-config reads return `version`; writes pass `expectedVersion`; STALE names both halves', async () => {
    const deps = makeDeps();
    const md = await run(deps, HAMMOC_HARNESS_CLAUDE_MD_READ_TOOL, { scope: 'project' });
    expect(md.structuredContent).toMatchObject({ mtime: 'm1', version: 'v1' });
    const saved = await run(deps, HAMMOC_HARNESS_CLAUDE_MD_WRITE_TOOL, { scope: 'project', content: 'x', expectedMtime: 'm1', expectedVersion: 'v1' });
    expect(saved.structuredContent).toMatchObject({ mtime: 'm2', version: 'v2' });
    expect(deps.claudeMd.write).toHaveBeenLastCalledWith({ scope: 'project', projectSlug: 'proj' }, { content: 'x', expectedMtime: 'm1', expectedVersion: 'v1' });

    const core = await run(deps, HAMMOC_HARNESS_BMAD_CONFIG_READ_TOOL, {});
    expect(core.structuredContent).toMatchObject({ mtime: 'mk', version: 'vk' });
    const patched = await run(deps, HAMMOC_HARNESS_BMAD_CONFIG_UPDATE_TOOL, { ops: [{ path: ['slashPrefix'], value: 'X' }], expectedMtime: 'mk', expectedVersion: 'vk' });
    expect(patched.structuredContent).toMatchObject({ mtime: 'mk2', version: 'vk2' });
    expect(deps.coreConfig.patchKey).toHaveBeenLastCalledWith('proj', [{ path: ['slashPrefix'], value: 'X' }], 'mk', 'vk');
    await run(deps, HAMMOC_HARNESS_BMAD_CONFIG_UPDATE_TOOL, { content: 'slashPrefix: Y\n', expectedMtime: 'mk', expectedVersion: 'vk' });
    expect(deps.coreConfig.writeRaw).toHaveBeenLastCalledWith('proj', 'slashPrefix: Y\n', 'mk', 'vk');

    deps.claudeMd.write.mockRejectedValueOnce(harnessError('HARNESS_STALE_WRITE', { currentMtime: 'm1', currentVersion: 'v9' }));
    expect(text(await run(deps, HAMMOC_HARNESS_CLAUDE_MD_WRITE_TOOL, { scope: 'user', content: 'x', expectedMtime: 'm1', expectedVersion: 'v1' })))
      .toMatch(/now m1.*`mtime` and `version`.*`expectedMtime` and `expectedVersion`/);
  });
});

describe('the other R2 tools (AC 8)', () => {
  it('.gitignore: only the screen pattern; idempotent result relayed', async () => {
    const deps = makeDeps();
    deps.shareScope.appendGitignore.mockResolvedValueOnce({ success: true, appended: false });
    const r = await run(deps, HAMMOC_HARNESS_GITIGNORE_LOCAL_PATTERN_TOOL, { pattern: '*' });
    expect(deps.shareScope.appendGitignore).toHaveBeenCalledWith('proj', HARNESS_REQUIRED_LOCAL_PATTERN);
    expect(r.structuredContent).toMatchObject({ appended: false, pattern: '**/.claude/**/*.local.*' });
  });

  it('output style: an unknown name is refused; a listed one / null applies', async () => {
    const deps = makeDeps();
    expect(text(await run(deps, HAMMOC_HARNESS_OUTPUT_STYLE_APPLY_TOOL, { target: 'local', style: 'Nope' }))).toMatch(/not an output style/);
    expect(deps.outputStyles.apply).not.toHaveBeenCalled();
    await run(deps, HAMMOC_HARNESS_OUTPUT_STYLE_APPLY_TOOL, { target: 'local', style: 'Explanatory' });
    expect(deps.outputStyles.apply).toHaveBeenCalledWith({ target: 'local', style: 'Explanatory', expectedMtime: undefined }, 'proj');
    const user = await run(deps, HAMMOC_HARNESS_OUTPUT_STYLE_APPLY_TOOL, { target: 'user', style: null }, codexWorkspace);
    expect(text(user)).toMatch(/danger-full-access/);
  });

  it('core-config takes exactly one of ops / content; lint rules merge onto the effective toggles', async () => {
    const deps = makeDeps();
    expect(text(await run(deps, HAMMOC_HARNESS_BMAD_CONFIG_UPDATE_TOOL, { ops: [{ path: ['a'], value: 1 }], content: 'x' }))).toMatch(/exactly one/);
    expect(text(await run(deps, HAMMOC_HARNESS_BMAD_CONFIG_UPDATE_TOOL, {}))).toMatch(/exactly one/);
    await run(deps, HAMMOC_HARNESS_BMAD_CONFIG_UPDATE_TOOL, { ops: [{ path: ['slashPrefix'], value: 'X' }], expectedMtime: 'mk' });
    expect(deps.coreConfig.patchKey).toHaveBeenCalledWith('proj', [{ path: ['slashPrefix'], value: 'X' }], 'mk', undefined);

    const r = await run(deps, HAMMOC_HARNESS_LINT_RULES_UPDATE_TOOL, { rules: { 'hook/env-var-undefined': false } });
    const saved = (deps.applyPreferencesPatch.mock.calls[0][0] as { harnessLintRules: Record<string, boolean> }).harnessLintRules;
    expect(saved['hook/env-var-undefined']).toBe(false);
    expect(saved['mcp/url-invalid']).toBe(false); // the stored value kept
    expect(Object.keys(saved)).toHaveLength(7); // every rule stored explicitly (the screen's merge)
    expect(r.isError).toBeFalsy();
    // An unknown rule id is a schema refusal (the SDK parses the input before the handler).
    const rulesSchema = capture(makeDeps()).get(HAMMOC_HARNESS_LINT_RULES_UPDATE_TOOL)!.config.inputSchema!.rules as { safeParse(v: unknown): { success: boolean } };
    expect(rulesSchema.safeParse({ 'no/such-rule': true }).success).toBe(false);
    expect(rulesSchema.safeParse({ 'mcp/url-invalid': true }).success).toBe(true);
  });
});

// ── R3 ───────────────────────────────────────────────────────────────────────────────────

describe('permission rules — R3 (AC 6)', () => {
  it('narrowing an existing permissions.defaultMode passes from Auto; widening, an empty slot, lists, null need Bypass', async () => {
    const deps = makeDeps();
    const call = (permissions: Record<string, unknown>, ceiling: McpCallCeiling) =>
      run(deps, HAMMOC_HARNESS_PERMISSIONS_UPDATE_TOOL, { scope: 'project', permissions }, ceiling);
    expect((await call({ defaultMode: 'plan' }, autoClaude)).isError).toBeFalsy();
    expect(deps.permissions.patch).toHaveBeenCalledWith({ scope: 'project', projectSlug: 'proj', permissions: { defaultMode: 'plan' }, expectedMtime: 'mp' });
    for (const p of [{ defaultMode: 'bypassPermissions' }, { allow: ['Bash(*)'] }, { deny: ['Read'] }, { defaultMode: null }, { defaultMode: 'plan', ask: [] }]) {
      const r = await call(p, autoClaude);
      expect(r.isError, JSON.stringify(p)).toBe(true);
      expect(text(r)).toMatch(/Bypass/);
    }
    deps.permissions.readOne.mockResolvedValue({ scope: 'project', exists: true, mtime: 'm', permissions: {} } as never);
    expect((await call({ defaultMode: 'plan' }, autoClaude)).isError).toBe(true);
    expect((await call({ defaultMode: 'plan' }, bypass)).isError).toBeFalsy();
    expect(deps.permissions.patch).toHaveBeenCalledTimes(2);
  });

  it('RU-05.4 #3: the save is bound to the file version the narrowing was judged on', async () => {
    const deps = makeDeps();
    await run(deps, HAMMOC_HARNESS_PERMISSIONS_UPDATE_TOOL, { scope: 'local', permissions: { defaultMode: 'default' } }, autoClaude);
    // Judged on `mp` (acceptEdits → default narrows); a file saved meanwhile has another mtime, so the service refuses it as stale.
    expect(deps.permissions.patch).toHaveBeenCalledWith(expect.objectContaining({ expectedMtime: 'mp' }));
    // The caller's own read version still wins when given.
    await run(deps, HAMMOC_HARNESS_PERMISSIONS_UPDATE_TOOL, { scope: 'local', permissions: { defaultMode: 'default' }, expectedMtime: 'mine' }, autoClaude);
    expect(deps.permissions.patch).toHaveBeenLastCalledWith(expect.objectContaining({ expectedMtime: 'mine' }));
  });

  // RU-15.1 v2 #3: on a coarse-mtime volume a write in the same tick keeps the mtime — the
  // content version is the half that still tells the files apart.
  it('RU-15.1 v2 #3: harness item and settings tools pass `expectedVersion`; judged saves bind the judged content version', async () => {
    const deps = makeDeps({ ...CMD_WITH_FM, 'project:proj:agents/ag.md': '---\nname: ag\n---\nold' });
    const readFile = deps.readFile.getMockImplementation()!;
    deps.readFile.mockImplementation(async (ref: HarnessPathRef) => ({ ...((await readFile(ref)) as object), version: 'vf' }) as never);
    deps.permissions.readOne.mockResolvedValue({ scope: 'project', path: '.claude/settings.json', exists: true, mtime: 'mp', version: 'vp', permissions: { defaultMode: 'acceptEdits' } } as never);

    // Body update: bound to the judged mtime AND content version; the caller's own read wins when given.
    await run(deps, HAMMOC_HARNESS_BODY_UPDATE_TOOL, { kind: 'command', scope: 'project', relativePath: 'a.md', body: 'new' }, autoClaude);
    expect(deps.commands.update).toHaveBeenLastCalledWith(expect.anything(), { body: 'new', expectedMtime: 'mf', expectedVersion: 'vf' });
    await run(deps, HAMMOC_HARNESS_BODY_UPDATE_TOOL, { kind: 'command', scope: 'project', relativePath: 'a.md', body: 'new', expectedMtime: 'm1', expectedVersion: 'v1' }, autoClaude);
    expect(deps.commands.update).toHaveBeenLastCalledWith(expect.anything(), { body: 'new', expectedMtime: 'm1', expectedVersion: 'v1' });

    // Permissions: the same for the narrowing judgment.
    await run(deps, HAMMOC_HARNESS_PERMISSIONS_UPDATE_TOOL, { scope: 'local', permissions: { defaultMode: 'default' } }, autoClaude);
    expect(deps.permissions.patch).toHaveBeenLastCalledWith(expect.objectContaining({ expectedMtime: 'mp', expectedVersion: 'vp' }));

    // Every other save path passes the caller's version through.
    const guard = { expectedMtime: 'm1', expectedVersion: 'v1' };
    await run(deps, HAMMOC_HARNESS_ITEM_WRITE_TOOL, { kind: 'command', scope: 'project', form: 'raw', relativePath: 'a.md', raw: 'x', ...guard });
    expect(deps.commands.update).toHaveBeenLastCalledWith(expect.anything(), { raw: 'x', ...guard });
    await run(deps, HAMMOC_HARNESS_ITEM_WRITE_TOOL, { kind: 'skill', scope: 'project', form: 'frontmatter', name: 's', frontmatter: { description: 'd' }, ...guard });
    expect(deps.skills.updateSkill).toHaveBeenLastCalledWith(expect.anything(), { frontmatter: { description: 'd' }, ...guard });
    await run(deps, HAMMOC_HARNESS_SKILL_FILE_WRITE_TOOL, { scope: 'project', name: 's', file: 'scripts/run.sh', content: 'echo', ...guard });
    expect(deps.writeFile).toHaveBeenLastCalledWith(expect.anything(), { content: 'echo', ...guard });
    await run(deps, HAMMOC_HARNESS_SECRET_ENV_REF_TOOL, { kind: 'agent', scope: 'project', name: 'ag', ...guard });
    expect(deps.agents.replaceSecretWithEnvRef).toHaveBeenLastCalledWith(expect.objectContaining(guard));
    await run(deps, HAMMOC_HARNESS_ITEM_DELETE_TOOL, { kind: 'agent', scope: 'project', name: 'ag', confirm: 'ag', ...guard });
    expect(deps.agents.delete).toHaveBeenLastCalledWith(expect.objectContaining(guard));
    await run(deps, HAMMOC_HARNESS_OUTPUT_STYLE_APPLY_TOOL, { target: 'local', style: 'Explanatory', ...guard });
    expect(deps.outputStyles.apply).toHaveBeenLastCalledWith(expect.objectContaining(guard), 'proj');

    // The inputs are declared, and a stale refusal asks for both halves back.
    const tools = capture(deps);
    for (const name of [HAMMOC_HARNESS_ITEM_WRITE_TOOL, HAMMOC_HARNESS_BODY_UPDATE_TOOL, HAMMOC_HARNESS_ITEM_DELETE_TOOL, HAMMOC_HARNESS_PERMISSIONS_UPDATE_TOOL]) {
      expect((tools.get(name)!.config as { inputSchema: Record<string, unknown> }).inputSchema, name).toHaveProperty('expectedVersion');
    }
    deps.commands.update.mockRejectedValueOnce(harnessError('HARNESS_STALE_WRITE', { currentMtime: 'm1', currentVersion: 'v9' }));
    expect(text(await run(deps, HAMMOC_HARNESS_ITEM_WRITE_TOOL, { kind: 'command', scope: 'project', form: 'raw', relativePath: 'a.md', raw: 'x', ...guard })))
      .toMatch(/`mtime` and `version`.*`expectedMtime` and `expectedVersion`/);
  });

  it('permissionsChangeOf', () => {
    expect(permissionsChangeOf({ defaultMode: 'plan' }, { defaultMode: 'acceptEdits' })).toEqual({ kind: 'permission-mode', current: 'acceptEdits', next: 'plan' });
    expect(permissionsChangeOf({ defaultMode: 'plan' }, undefined)).toEqual({ kind: 'opaque' });
    expect(permissionsChangeOf({ defaultMode: 'plan' }, { defaultMode: 'bogus' })).toEqual({ kind: 'opaque' });
    expect(permissionsChangeOf({ allow: [] }, { defaultMode: 'plan' })).toEqual({ kind: 'opaque' });
  });

  it('a user-scope call is global (Codex workspace-write refused)', async () => {
    const deps = makeDeps();
    const r = await run(deps, HAMMOC_HARNESS_PERMISSIONS_UPDATE_TOOL, { scope: 'user', permissions: { allow: ['Read'] } }, codexWorkspace);
    expect(text(r)).toMatch(/danger-full-access/);
  });
});

describe('tool bundles — R3, Bypass only (AC 7)', () => {
  it('Auto is refused; Bypass saves through the project / global functions; null clears; a bad selection is refused', async () => {
    const deps = makeDeps();
    const auto = await run(deps, HAMMOC_HARNESS_TOOL_BUNDLES_UPDATE_TOOL, { scope: 'project', selection: { preset: 'off' } }, autoClaude);
    expect(text(auto)).toMatch(/Bypass/);
    expect(deps.toolBundles.saveProject).not.toHaveBeenCalled();
    await run(deps, HAMMOC_HARNESS_TOOL_BUNDLES_UPDATE_TOOL, { scope: 'project', selection: { preset: 'off' } });
    expect(deps.toolBundles.saveProject).toHaveBeenCalledWith('proj', { hammocToolsOverride: { preset: 'off' } });
    await run(deps, HAMMOC_HARNESS_TOOL_BUNDLES_UPDATE_TOOL, { scope: 'project', selection: null });
    expect(deps.toolBundles.saveProject).toHaveBeenLastCalledWith('proj', { hammocToolsOverride: null });
    await run(deps, HAMMOC_HARNESS_TOOL_BUNDLES_UPDATE_TOOL, { scope: 'global', selection: { preset: 'custom', bundles: ['board', 'board'], allowIrreversible: false } });
    expect(deps.applyPreferencesPatch).toHaveBeenLastCalledWith({ hammocToolsDefault: { preset: 'custom', bundles: ['board'], allowIrreversible: false } });
    await run(deps, HAMMOC_HARNESS_TOOL_BUNDLES_UPDATE_TOOL, { scope: 'global', selection: null });
    expect(deps.applyPreferencesPatch).toHaveBeenLastCalledWith({ hammocToolsDefault: null });
    const bad = await run(deps, HAMMOC_HARNESS_TOOL_BUNDLES_UPDATE_TOOL, { scope: 'global', selection: { preset: 'custom', bundles: 'x' } });
    expect(text(bad)).toMatch(/not a valid tool-bundle selection/);
    const codex = await run(deps, HAMMOC_HARNESS_TOOL_BUNDLES_UPDATE_TOOL, { scope: 'global', selection: null }, codexFullReview);
    expect(text(codex)).toMatch(/Bypass/);
  });
});

// ── R4 / R5 ──────────────────────────────────────────────────────────────────────────────

describe('frontmatter-capable writes — R4 (AC 4)', () => {
  const r4Calls: Array<[string, Record<string, unknown>]> = [
    [HAMMOC_HARNESS_ITEM_WRITE_TOOL, { kind: 'command', scope: 'project', form: 'create', relativePath: 'n.md', body: 'x' }],
    [HAMMOC_HARNESS_ITEM_WRITE_TOOL, { kind: 'agent', scope: 'project', form: 'frontmatter', name: 'helper', frontmatter: { name: 'helper', description: 'd', model: 'inherit', color: 'blue' } }],
    [HAMMOC_HARNESS_ITEM_COPY_TOOL, { kind: 'skill', source: { scope: 'user', name: 's' }, target: { scope: 'project' }, onConflict: 'rename' }],
    [HAMMOC_HARNESS_SKILL_FILE_WRITE_TOOL, { scope: 'project', name: 's', file: 'scripts/run.sh', content: 'echo' }],
  ];

  it.each([['Claude auto', autoClaude], ['Codex on-request × full access', codexFullReview]] as const)('%s is refused and nothing is called', async (_label, ceiling) => {
    const deps = makeDeps();
    for (const [name, args] of r4Calls) {
      const r = await run(deps, name, args, ceiling);
      expect(r.isError, name).toBe(true);
      expect(text(r), name).toMatch(/Bypass/);
    }
    expect(deps.commands.create).not.toHaveBeenCalled();
    expect(deps.agents.update).not.toHaveBeenCalled();
    expect(deps.skills.copySkill).not.toHaveBeenCalled();
    expect(deps.writeFile).not.toHaveBeenCalled();
  });

  it.each([['Claude bypass', bypass], ['Codex never × full access', codexBypass]] as const)('%s passes to the screen services', async (_label, ceiling) => {
    const deps = makeDeps();
    for (const [name, args] of r4Calls) expect((await run(deps, name, args, ceiling)).isError, name).toBeFalsy();
    expect(deps.commands.create).toHaveBeenCalledWith({ scope: 'project', projectSlug: 'proj', relativePath: 'n.md', frontmatter: undefined, body: 'x' });
    expect(deps.agents.update).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ frontmatter: expect.objectContaining({ name: 'helper' }) }));
    expect(deps.skills.copySkill).toHaveBeenCalledWith(expect.objectContaining({ sourceScope: 'user', sourceName: 's', targetScope: 'project', targetProjectSlug: 'proj', targetName: 's', onConflict: 'rename' }));
    expect(deps.writeFile).toHaveBeenCalledWith({ scope: 'project', projectSlug: 'proj', relativePath: 'skills/s/scripts/run.sh' }, { content: 'echo', expectedMtime: undefined });
  });

  it('no skill create; bad frontmatter refused by the screen schema; a folder copy takes the folder conflict modes', async () => {
    const deps = makeDeps();
    expect(text(await run(deps, HAMMOC_HARNESS_ITEM_WRITE_TOOL, { kind: 'skill', scope: 'user', form: 'create', name: 's' }))).toMatch(/skills are not created/);
    expect(text(await run(deps, HAMMOC_HARNESS_ITEM_WRITE_TOOL, { kind: 'command', scope: 'user', form: 'frontmatter', relativePath: 'a.md', frontmatter: { hooks: 'x' } }))).toMatch(/command frontmatter/);
    expect(deps.commands.update).not.toHaveBeenCalled();
    expect(text(await run(deps, HAMMOC_HARNESS_ITEM_COPY_TOOL, { kind: 'command', source: { scope: 'user', directoryPath: 'BMad' }, target: { scope: 'project' }, onConflict: 'overwrite' }))).toMatch(/folder copy/);
    await run(deps, HAMMOC_HARNESS_ITEM_COPY_TOOL, { kind: 'command', source: { scope: 'user', directoryPath: 'BMad' }, target: { scope: 'project' }, onConflict: 'skip-all' });
    expect(deps.commands.copyDirectory).toHaveBeenCalledWith(expect.objectContaining({ sourceDirectoryPath: 'BMad', onConflict: 'skip-all', targetProjectSlug: 'proj' }));
    // Copying INTO the user scope is global: a Codex workspace-write caller is refused there.
    expect(text(await run(deps, HAMMOC_HARNESS_ITEM_COPY_TOOL, { kind: 'agent', source: { scope: 'project', name: 'ag' }, target: { scope: 'user' }, onConflict: 'skip' }, codexWorkspace))).toMatch(/danger-full-access/);
  });
});

describe('delete — R5 (AC 5)', () => {
  it('confirm must restate the item; the result names the deleted file', async () => {
    const deps = makeDeps();
    for (const confirm of [undefined, 'b.md']) {
      const r = await run(deps, HAMMOC_HARNESS_ITEM_DELETE_TOOL, { kind: 'command', scope: 'project', relativePath: 'a.md', confirm }, autoClaude);
      expect(text(r)).toMatch(/confirm/);
    }
    expect(deps.commands.delete).not.toHaveBeenCalled();
    const ok = await run(deps, HAMMOC_HARNESS_ITEM_DELETE_TOOL, { kind: 'command', scope: 'project', relativePath: 'a.md', confirm: 'a.md' }, autoClaude);
    expect(ok.structuredContent).toMatchObject({ deleted: { scope: 'project', projectSlug: 'proj', path: '.claude/commands/a.md' } });
    const agent = await run(deps, HAMMOC_HARNESS_ITEM_DELETE_TOOL, { kind: 'agent', scope: 'user', name: 'ag', confirm: 'ag' });
    expect(agent.structuredContent).toMatchObject({ deleted: { scope: 'user', path: '~/.claude/agents/ag.md' } });
  });
});

// ── RU-10.2.2 v2 #28 — an unreadable marketplace registry is not "0 marketplaces" ────────

describe('RU-10.2.2 v2 #28 — marketplace catalog with an unreadable registry', () => {
  it('says the registry could not be read instead of counting 0 marketplaces, and passes the warning on', async () => {
    const deps = makeDeps();
    deps.marketplaceCatalog = vi.fn(async () => ({ marketplaces: [], entries: [], errors: [], registryWarning: { reason: 'parseError' as const } }));
    const res = await run(deps, HAMMOC_HARNESS_MARKETPLACE_CATALOG_TOOL, {});
    expect(text(res)).toContain('known_marketplaces.json could not be read (parseError)');
    expect(text(res)).not.toContain('0 marketplace(s)');
    expect(res.structuredContent).toMatchObject({ registryWarning: { reason: 'parseError' } });
  });

  it('a readable registry keeps the count summary', async () => {
    const res = await run(makeDeps(), HAMMOC_HARNESS_MARKETPLACE_CATALOG_TOOL, {});
    expect(text(res)).toContain('in 1 marketplace(s)');
  });
});
