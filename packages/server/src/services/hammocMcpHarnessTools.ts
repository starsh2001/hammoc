/**
 * Story 61.10: Hammoc MCP harness-workbench tools — what a person does in the harness
 * workbench (CLAUDE.md, skills / commands / agents, output styles, permission rules, share
 * scope, lint, onboarding, BMad core-config, observability, the marketplace catalog) and the
 * Hammoc tool-bundle setting, as tools. This module holds the shared dependencies and helpers
 * and registers the fourteen R1 reads; `hammocMcpHarnessWriteTools.ts` registers the sixteen
 * changes on the same dependencies.
 *
 * Every tool registers through the grade gate (registerGradedTool — Story 61.1) and is in the
 * `harness` bundle (an admin bundle — not part of the standard features). A project-scope call
 * reaches only the projects hammoc_project_list shows; the user scope (`~/.claude`) is global.
 * Each tool calls the service function its screen route calls (hard constraint 4) — the
 * controller-only assembly was moved into services / utils for that. Hooks, MCP servers,
 * plugins, the context builder and Codex hook revocation are registered on these helpers by
 * `hammocMcpHarnessCodeTools.ts` (Story 61.14). Transcript retention (Story 61.15) is one read
 * here and one change in the write registrar.
 *
 * Contents the read tools return have the lines the secret heuristic flags replaced with one
 * fixed marker (HARNESS_SECRET_MASK); the write tools refuse content that still carries it, so
 * a masked read written back can never erase the real value.
 *
 * Deps are injectable so unit tests cover every handler judgment with fakes; production
 * defaults load the services only when a tool runs (dynamic import — the 61.9 lesson: the
 * harness controller / service graph must not join the websocket test import graph).
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  CLAUDE_TRANSCRIPT_RETENTION_DEFAULT_DAYS,
  HARNESS_ERRORS,
  type BmadCoreConfigReadResponse,
  type BmadCoreConfigWriteResponse,
  type ExactTokenCountRequest,
  type ExactTokenCountResponse,
  type HammocToolSelection,
  type HarnessAgentCopyRequest,
  type HarnessAgentCreateRequest,
  type HarnessAgentDeleteRequest,
  type HarnessAgentSourceLocation,
  type HarnessAgentUpdateRequest,
  type HarnessBundledSkillToggleRequest,
  type HarnessCommandCopyRequest,
  type HarnessCommandCreateRequest,
  type HarnessCommandDeleteRequest,
  type HarnessCommandDirectoryCopyRequest,
  type HarnessCommandSourceLocation,
  type HarnessCommandUpdateRequest,
  type HarnessLintResponse,
  type HarnessMarketplaceCatalogResponse,
  type HarnessOnboardingStatus,
  type HarnessOutputStyleApplyRequest,
  type HarnessOutputStyleListResponse,
  type HarnessPathRef,
  type HarnessReadResponse,
  type HarnessShareScopeResponse,
  type HarnessSkillCopyRequest,
  type HarnessSkillSourceLocation,
  type HarnessSkillSourceScope,
  type HarnessSkillUpdateRequest,
  type HarnessStructuredPatchOp,
  type HarnessTranscriptRetentionResponse,
  type HarnessTranscriptRetentionUpdateRequest,
  type HarnessTranscriptRetentionUpdateResponse,
  type HarnessWriteRequest,
  type HarnessWriteResponse,
  type LintRuleId,
  type ObservabilityMcpCallsResponse,
  type ObservabilityTokenizer,
  type ProjectInfo,
  type ProjectSettingsApiResponse,
  type TokenAttributionItem,
  type UpdateProjectSettingsRequest,
  type UserPreferences,
} from '@hammoc/shared';
import type { McpSessionContext } from '../utils/mcpSessionRegistry.js';
import { CROSS_PROJECT_NOTICE, isCrossProject, mcpToolError, toolResult } from '../utils/mcpToolPolicy.js';
import { detectSecretsInText } from '../utils/secretHeuristic.js';
import { GradeTargetError, registerGradedTool, type GradeGateDeps } from './hammocMcpGradeGate.js';
import { resolveTargetProject } from './hammocMcpSessionTools.js';
import { isListedProject } from './hammocMcpProjectTools.js';
import type { ClaudeMdRef } from './claudeMdService.js';
import type { PluginSkillBundleFile } from './harnessSkillLocation.js';
import type { PermissionSettingsFile, PermissionSettingsScope, PermissionSubKey } from './harnessPermissionsService.js';
import type { TokenizerPrefView } from './observabilityTokenizerPref.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('hammocMcpHarness');

export const HAMMOC_HARNESS_CLAUDE_MD_READ_TOOL = 'hammoc_harness_claude_md_read';
export const HAMMOC_HARNESS_ITEMS_LIST_TOOL = 'hammoc_harness_items_list';
export const HAMMOC_HARNESS_ITEM_READ_TOOL = 'hammoc_harness_item_read';
export const HAMMOC_HARNESS_OUTPUT_STYLES_LIST_TOOL = 'hammoc_harness_output_styles_list';
export const HAMMOC_HARNESS_PERMISSIONS_READ_TOOL = 'hammoc_harness_permissions_read';
export const HAMMOC_HARNESS_SHARE_SCOPE_TOOL = 'hammoc_harness_share_scope';
export const HAMMOC_HARNESS_LINT_TOOL = 'hammoc_harness_lint';
export const HAMMOC_HARNESS_ONBOARDING_STATUS_TOOL = 'hammoc_harness_onboarding_status';
export const HAMMOC_HARNESS_BMAD_CONFIG_READ_TOOL = 'hammoc_harness_bmad_config_read';
export const HAMMOC_HARNESS_OBSERVABILITY_TOOL = 'hammoc_harness_observability';
export const HAMMOC_HARNESS_TOKEN_COUNT_EXACT_TOOL = 'hammoc_harness_token_count_exact';
export const HAMMOC_HARNESS_MARKETPLACE_CATALOG_TOOL = 'hammoc_harness_marketplace_catalog';
export const HAMMOC_HARNESS_TOOL_BUNDLES_READ_TOOL = 'hammoc_harness_tool_bundles_read';
export const HAMMOC_HARNESS_TRANSCRIPT_RETENTION_READ_TOOL = 'hammoc_harness_transcript_retention_read';
// The changes (registered by hammocMcpHarnessWriteTools.ts) — named here so descriptions can point at them.
export const HAMMOC_HARNESS_CLAUDE_MD_WRITE_TOOL = 'hammoc_harness_claude_md_write';
export const HAMMOC_HARNESS_BODY_UPDATE_TOOL = 'hammoc_harness_body_update';
export const HAMMOC_HARNESS_SECRET_ENV_REF_TOOL = 'hammoc_harness_secret_env_ref';
export const HAMMOC_HARNESS_BUNDLED_SKILL_TOGGLE_TOOL = 'hammoc_harness_bundled_skill_toggle';
export const HAMMOC_HARNESS_OUTPUT_STYLE_APPLY_TOOL = 'hammoc_harness_output_style_apply';
export const HAMMOC_HARNESS_GITIGNORE_LOCAL_PATTERN_TOOL = 'hammoc_harness_gitignore_local_pattern';
export const HAMMOC_HARNESS_BMAD_CONFIG_UPDATE_TOOL = 'hammoc_harness_bmad_config_update';
export const HAMMOC_HARNESS_TOKENIZER_SET_TOOL = 'hammoc_harness_tokenizer_set';
export const HAMMOC_HARNESS_LINT_RULES_UPDATE_TOOL = 'hammoc_harness_lint_rules_update';
export const HAMMOC_HARNESS_PERMISSIONS_UPDATE_TOOL = 'hammoc_harness_permissions_update';
export const HAMMOC_HARNESS_TOOL_BUNDLES_UPDATE_TOOL = 'hammoc_harness_tool_bundles_update';
export const HAMMOC_HARNESS_ITEM_WRITE_TOOL = 'hammoc_harness_item_write';
export const HAMMOC_HARNESS_ITEM_COPY_TOOL = 'hammoc_harness_item_copy';
export const HAMMOC_HARNESS_SKILL_FILE_WRITE_TOOL = 'hammoc_harness_skill_file_write';
export const HAMMOC_HARNESS_ITEM_DELETE_TOOL = 'hammoc_harness_item_delete';
export const HAMMOC_HARNESS_TRANSCRIPT_RETENTION_SET_TOOL = 'hammoc_harness_transcript_retention_set';

/** Bounds of what the harness read tools return (hard constraint 8). */
export const HARNESS_TOOL_LIMITS = {
  /** Characters of one file's content (CLAUDE.md, SKILL.md / command / agent text, a skill-folder file, core-config). */
  fileChars: 100_000,
  /** Rows of a card / entry list (items, skill-folder entries, output styles, token attribution, MCP call aggregates). */
  listRows: 300,
  /** Lint issues. */
  lintIssues: 300,
  /** Rows of the MCP call timeline. */
  timelineRows: 100,
  /** Plugin catalog entries. */
  catalogRows: 200,
  /** Characters of a service error relayed to the model. */
  errorChars: 500,
} as const;

/**
 * The one marker a flagged secret line is replaced with in read results. A write tool refuses
 * content that carries it (writing a masked read back would erase the real value).
 */
export const HARNESS_SECRET_MASK = '[Hammoc: line hidden — it looks like a secret]';

export const HARNESS_KINDS = ['skill', 'command', 'agent'] as const;
export type HarnessKind = (typeof HARNESS_KINDS)[number];

// ── dependencies ─────────────────────────────────────────────────────────────────────────

type ListResponse = { cards: unknown[]; malformed: unknown[] } & Record<string, unknown>;

/** Injectable dependencies (production defaults = the real modules, loaded at call time). */
export interface HarnessToolDeps {
  /** Slug → ProjectInfo (projectService.resolveProjectInfo — the list's own producer). */
  resolveProjectBySlug(projectSlug: string): Promise<ProjectInfo | null>;
  /** Canonical casing of a slug (the project folder name — RU-05 #10). */
  canonicalProjectSlug(projectSlug: string): Promise<string | null>;
  /** The project is being relocated now (relocationGate.blocksSlug — the routes' write guard). */
  isRelocating(projectSlug: string): Promise<boolean>;
  claudeMd: {
    read(ref: ClaudeMdRef): Promise<HarnessReadResponse>;
    write(ref: ClaudeMdRef, body: HarnessWriteRequest): Promise<HarnessWriteResponse>;
    create(ref: ClaudeMdRef): Promise<HarnessWriteResponse>;
  };
  /** A harness file by ref (harnessService.read / write — the skill-folder file routes). */
  readFile(ref: HarnessPathRef): Promise<HarnessReadResponse>;
  writeFile(ref: HarnessPathRef, body: HarnessWriteRequest): Promise<HarnessWriteResponse>;
  skills: {
    listCards(projectSlug: string): Promise<ListResponse>;
    resolveSource(input: { scope: HarnessSkillSourceScope; name: string; projectSlug?: string; pluginKey?: string }): Promise<HarnessSkillSourceLocation>;
    bundleRef(source: HarnessSkillSourceLocation, resourcePath: string): Promise<{ ref: HarnessPathRef }>;
    readPluginFile(source: HarnessSkillSourceLocation, resourcePath: string): Promise<PluginSkillBundleFile>;
    readSkill(source: HarnessSkillSourceLocation): Promise<Record<string, unknown>>;
    updateSkill(source: HarnessSkillSourceLocation, body: HarnessSkillUpdateRequest): Promise<{ success: true; mtime: string; version?: string }>;
    copySkill(req: HarnessSkillCopyRequest): Promise<Record<string, unknown>>;
    toggleBundled(req: HarnessBundledSkillToggleRequest): Promise<Record<string, unknown>>;
  };
  commands: {
    listCards(projectSlug: string): Promise<ListResponse>;
    resolveSource(input: { scope: 'project' | 'user' | 'plugin'; relativePath: string; projectSlug?: string; pluginKey?: string }): Promise<HarnessCommandSourceLocation>;
    read(source: HarnessCommandSourceLocation): Promise<Record<string, unknown>>;
    create(req: HarnessCommandCreateRequest): Promise<Record<string, unknown>>;
    update(source: HarnessCommandSourceLocation, body: HarnessCommandUpdateRequest): Promise<Record<string, unknown>>;
    copy(req: HarnessCommandCopyRequest): Promise<Record<string, unknown>>;
    copyDirectory(req: HarnessCommandDirectoryCopyRequest): Promise<Record<string, unknown>>;
    delete(req: HarnessCommandDeleteRequest): Promise<{ success: true }>;
    replaceSecretWithEnvRef(input: { scope: 'project' | 'user'; projectSlug?: string; relativePath: string; expectedMtime?: string; expectedVersion?: string }): Promise<Record<string, unknown>>;
  };
  agents: {
    listCards(projectSlug: string): Promise<ListResponse>;
    resolveSource(input: { scope: 'project' | 'user' | 'plugin'; name: string; projectSlug?: string; pluginKey?: string }): Promise<HarnessAgentSourceLocation>;
    read(source: HarnessAgentSourceLocation): Promise<Record<string, unknown>>;
    create(req: HarnessAgentCreateRequest): Promise<Record<string, unknown>>;
    update(source: HarnessAgentSourceLocation, body: HarnessAgentUpdateRequest): Promise<Record<string, unknown>>;
    copy(req: HarnessAgentCopyRequest): Promise<Record<string, unknown>>;
    delete(req: HarnessAgentDeleteRequest): Promise<Record<string, unknown>>;
    replaceSecretWithEnvRef(input: { scope: 'project' | 'user'; projectSlug?: string; name: string; expectedMtime?: string; expectedVersion?: string }): Promise<Record<string, unknown>>;
  };
  outputStyles: {
    list(projectSlug: string): Promise<HarnessOutputStyleListResponse>;
    apply(req: HarnessOutputStyleApplyRequest, projectSlug: string): Promise<Record<string, unknown>>;
  };
  permissions: {
    readAll(projectSlug: string): Promise<PermissionSettingsFile[]>;
    readOne(scope: PermissionSettingsScope, projectSlug?: string): Promise<PermissionSettingsFile>;
    patch(req: { scope: PermissionSettingsScope; projectSlug?: string; permissions: Partial<Record<PermissionSubKey, unknown>>; expectedMtime?: string; expectedVersion?: string }): Promise<Record<string, unknown>>;
  };
  shareScope: {
    evaluate(req: { projectSlug: string; relativePaths: string[] }): Promise<HarnessShareScopeResponse>;
    appendGitignore(projectSlug: string, pattern: string): Promise<{ success: true; appended: boolean }>;
  };
  lint: {
    evaluate(req: { scope: 'user' | 'project'; projectSlug?: string }): Promise<HarnessLintResponse>;
    mergeRules(stored: Partial<Record<LintRuleId, boolean>> | undefined, changes: Partial<Record<LintRuleId, boolean>>): Promise<Record<LintRuleId, boolean>>;
  };
  onboardingStatus(projectSlug: string, engine?: 'claude' | 'codex'): Promise<HarnessOnboardingStatus>;
  coreConfig: {
    readView(projectSlug: string): Promise<BmadCoreConfigReadResponse>;
    patchKey(projectSlug: string, ops: HarnessStructuredPatchOp[], expectedMtime?: string, expectedVersion?: string): Promise<BmadCoreConfigWriteResponse>;
    writeRaw(projectSlug: string, content: string, expectedMtime?: string, expectedVersion?: string): Promise<BmadCoreConfigWriteResponse>;
  };
  observability: {
    mcpCalls(projectSlug: string, filter: { server?: string; tool?: string; sessionId?: string; sinceDays?: number }): Promise<ObservabilityMcpCallsResponse>;
    tokenAttribution(projectSlug: string): Promise<TokenAttributionItem[]>;
    exactCount(projectSlug: string, req: ExactTokenCountRequest): Promise<ExactTokenCountResponse>;
    readTokenizer(): Promise<TokenizerPrefView>;
    saveTokenizer(tokenizer: ObservabilityTokenizer): Promise<TokenizerPrefView>;
  };
  marketplaceCatalog(projectSlug: string): Promise<HarnessMarketplaceCatalogResponse>;
  /** Claude Code's `cleanupPeriodDays` (harnessTranscriptRetentionService — the panel's routes). */
  transcriptRetention: {
    get(projectSlug: string): Promise<HarnessTranscriptRetentionResponse>;
    update(req: HarnessTranscriptRetentionUpdateRequest, projectSlug: string): Promise<HarnessTranscriptRetentionUpdateResponse>;
  };
  toolBundles: {
    /** The project settings GET (projectService.getProjectSettingsWithEffective). */
    readProject(projectSlug: string): Promise<ProjectSettingsApiResponse>;
    /** projectAdminService.applyProjectSettingsPatch — save, re-match, broadcast. */
    saveProject(projectSlug: string, patch: UpdateProjectSettingsRequest): Promise<ProjectSettingsApiResponse>;
  };
  /** The stored global preferences. */
  readPreferences(): Promise<UserPreferences>;
  /** preferencesApplyService.applyPreferencesPatch — save, after-steps, broadcast. */
  applyPreferencesPatch(patch: Partial<UserPreferences>): Promise<UserPreferences>;
}

export function defaultHarnessDeps(): HarnessToolDeps {
  // Loaded on call (dynamic import) — the harness service graph stays out of the MCP module graph.
  const skillSvc = async () => (await import('./harnessSkillService.js')).harnessSkillService;
  const skillLoc = () => import('./harnessSkillLocation.js');
  const commandMod = () => import('./harnessCommandService.js');
  const agentMod = () => import('./harnessAgentService.js');
  const outputSvc = async () => (await import('./harnessOutputStyleService.js')).harnessOutputStyleService;
  const permMod = () => import('./harnessPermissionsService.js');
  const shareSvc = async () => (await import('./harnessShareScopeService.js')).harnessShareScopeService;
  const lintMod = () => import('./harnessLintService.js');
  const coreSvc = async () => (await import('./bmadCoreConfigService.js')).bmadCoreConfigService;
  const tokenSvc = async () => (await import('./tokenCountService.js')).tokenCountService;
  const tokenizerMod = () => import('./observabilityTokenizerPref.js');
  const claudeMdSvc = async () => (await import('./claudeMdService.js')).claudeMdService;
  const harnessSvc = async () => (await import('./harnessService.js')).harnessService;
  const projectSvc = async () => (await import('./projectService.js')).projectService;
  const retentionSvc = async () => (await import('./harnessTranscriptRetentionService.js')).harnessTranscriptRetentionService;
  return {
    resolveProjectBySlug: async (slug) => (await projectSvc()).resolveProjectInfo(slug),
    canonicalProjectSlug: async (slug) => (await projectSvc()).canonicalProjectSlug(slug),
    isRelocating: async (slug) => (await import('./projectRelocationGate.js')).relocationGate.blocksSlug(slug),
    claudeMd: {
      read: async (ref) => (await claudeMdSvc()).read(ref),
      write: async (ref, body) => (await claudeMdSvc()).write(ref, body),
      create: async (ref) => (await claudeMdSvc()).create(ref),
    },
    readFile: async (ref) => (await harnessSvc()).read(ref),
    writeFile: async (ref, body) => (await harnessSvc()).write(ref, body),
    skills: {
      listCards: async (slug) => (await skillSvc()).listCards(slug) as unknown as Promise<ListResponse>,
      resolveSource: async (input) => (await skillLoc()).resolveSkillSourceLocation(input),
      bundleRef: async (source, resourcePath) => (await skillLoc()).resolveSkillBundleRef(source, resourcePath),
      readPluginFile: async (source, p) => (await skillLoc()).readPluginSkillBundleFile(source, p),
      readSkill: async (source) => (await skillSvc()).readSkill(source) as unknown as Record<string, unknown>,
      updateSkill: async (source, body) => (await skillSvc()).updateSkill(source, body),
      copySkill: async (req) => (await skillSvc()).copySkill(req) as unknown as Record<string, unknown>,
      toggleBundled: async (req) => (await skillSvc()).toggleBundledSkill(req) as unknown as Record<string, unknown>,
    },
    commands: {
      listCards: async (slug) => (await commandMod()).harnessCommandService.listCards(slug) as unknown as Promise<ListResponse>,
      resolveSource: async (input) => (await commandMod()).resolveCommandSourceLocation(input),
      read: async (source) => (await commandMod()).harnessCommandService.readCommand(source) as unknown as Record<string, unknown>,
      create: async (req) => (await commandMod()).harnessCommandService.createCommand(req) as unknown as Record<string, unknown>,
      update: async (source, body) => (await commandMod()).harnessCommandService.updateCommand(source, body) as unknown as Record<string, unknown>,
      copy: async (req) => (await commandMod()).harnessCommandService.copyCommand(req) as unknown as Record<string, unknown>,
      copyDirectory: async (req) => (await commandMod()).harnessCommandService.copyDirectory(req) as unknown as Record<string, unknown>,
      delete: async (req) => (await commandMod()).harnessCommandService.deleteCommand(req),
      replaceSecretWithEnvRef: async (input) => (await commandMod()).harnessCommandService.replaceSecretWithEnvRef(input),
    },
    agents: {
      listCards: async (slug) => (await agentMod()).harnessAgentService.listCards(slug) as unknown as Promise<ListResponse>,
      resolveSource: async (input) => (await agentMod()).resolveAgentSourceLocation(input),
      read: async (source) => (await agentMod()).harnessAgentService.readAgent(source) as unknown as Record<string, unknown>,
      create: async (req) => (await agentMod()).harnessAgentService.createAgent(req) as unknown as Record<string, unknown>,
      update: async (source, body) => (await agentMod()).harnessAgentService.updateAgent(source, body) as unknown as Record<string, unknown>,
      copy: async (req) => (await agentMod()).harnessAgentService.copyAgent(req) as unknown as Record<string, unknown>,
      delete: async (req) => (await agentMod()).harnessAgentService.deleteAgent(req) as unknown as Record<string, unknown>,
      replaceSecretWithEnvRef: async (input) => (await agentMod()).harnessAgentService.replaceSecretWithEnvRef(input) as unknown as Record<string, unknown>,
    },
    outputStyles: {
      list: async (slug) => (await outputSvc()).list(slug),
      apply: async (req, slug) => (await outputSvc()).apply(req, slug) as unknown as Record<string, unknown>,
    },
    permissions: {
      readAll: async (slug) => (await permMod()).readAllPermissionSettings(slug),
      readOne: async (scope, slug) => (await permMod()).readPermissionSettings(scope, slug),
      patch: async (req) => (await permMod()).patchPermissionSettings(req),
    },
    shareScope: {
      evaluate: async (req) => (await shareSvc()).evaluate(req),
      appendGitignore: async (slug, pattern) => (await shareSvc()).appendGitignorePattern(slug, pattern),
    },
    lint: {
      evaluate: async (req) => (await lintMod()).evaluateHarnessLint(req),
      mergeRules: async (stored, changes) => (await lintMod()).mergeLintRulePreferences(stored, changes),
    },
    onboardingStatus: async (slug, engine) => (await import('./harnessOnboardingService.js')).harnessOnboardingService.getStatus(slug, engine),
    coreConfig: {
      readView: async (slug) => (await coreSvc()).readView(slug),
      patchKey: async (slug, ops, mtime, version) => (await coreSvc()).patchKey(slug, ops, mtime, version),
      writeRaw: async (slug, content, mtime, version) => (await coreSvc()).writeRaw(slug, content, mtime, version),
    },
    observability: {
      mcpCalls: async (slug, filter) => (await import('./observabilityService.js')).observabilityService.query(slug, filter),
      tokenAttribution: async (slug) => (await tokenSvc()).listTokenAttribution(slug),
      exactCount: async (slug, req) => (await tokenSvc()).exactCount(slug, req),
      readTokenizer: async () => (await tokenizerMod()).readTokenizerPref(),
      saveTokenizer: async (t) => (await tokenizerMod()).saveTokenizerPref(t),
    },
    marketplaceCatalog: async (slug) => (await import('./marketplaceService.js')).marketplaceService.listCatalog(slug),
    transcriptRetention: {
      get: async (slug) => (await retentionSvc()).get(slug),
      update: async (req, slug) => (await retentionSvc()).update(req, slug),
    },
    toolBundles: {
      readProject: async (slug) => (await projectSvc()).getProjectSettingsWithEffective(slug),
      saveProject: async (slug, patch) => (await import('./projectAdminService.js')).applyProjectSettingsPatch(slug, patch),
    },
    readPreferences: async () => (await import('./preferencesService.js')).preferencesService.readPreferences(),
    applyPreferencesPatch: async (patch) => (await import('./preferencesApplyService.js')).applyPreferencesPatch(patch),
  };
}

// ── helpers ──────────────────────────────────────────────────────────────────────────────

export function cut(text: string, max: number): { text: string; truncated: boolean } {
  return text.length <= max ? { text, truncated: false } : { text: `${text.slice(0, max)}…`, truncated: true };
}

export function errText(err: unknown): string {
  return cut(err instanceof Error ? err.message : String(err), HARNESS_TOOL_LIMITS.errorChars).text;
}

export function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

/** The secret-flagged lines of a text replaced with HARNESS_SECRET_MASK (`${ENV}` references stay). */
export function maskSecrets(text: string): { text: string; lines: number[]; whole: boolean } {
  const found = detectSecretsInText(text);
  if (!found.matched) return { text, lines: [], whole: false };
  const flagged = new Set(found.lines);
  const masked = text
    .split(/(\r?\n)/)
    .map((part, i) => (i % 2 === 0 && flagged.has(i / 2 + 1) ? HARNESS_SECRET_MASK : part))
    .join('');
  // A match the line pass cannot place (a pattern spanning lines) hides the whole text — judged
  // on what is left after the flagged lines are hidden, so a one-line secret elsewhere in the
  // text does not let a multi-line one through (RU-05.4 #5).
  if (detectSecretsInText(masked).matched) return { text: HARNESS_SECRET_MASK, lines: [], whole: true };
  return { text: masked, lines: found.lines, whole: false };
}

/** Every string value of a (frontmatter) object with a flagged value replaced by the marker. */
function maskValues(value: unknown): { value: unknown; masked: boolean } {
  if (typeof value === 'string') {
    const m = maskSecrets(value);
    return { value: m.text, masked: m.text !== value };
  }
  if (Array.isArray(value)) {
    let masked = false;
    const out = value.map((v) => {
      const r = maskValues(v);
      masked ||= r.masked;
      return r.value;
    });
    return { value: out, masked };
  }
  if (value && typeof value === 'object') {
    let masked = false;
    const out = Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => {
        const r = maskValues(v);
        masked ||= r.masked;
        return [k, r.value];
      }),
    );
    return { value: out, masked };
  }
  return { value, masked: false };
}

/** The fields of a list card that locate an item (what item_read takes) — everything else is item content. */
const LIST_LOCATOR_KEYS = new Set([
  'scope',
  'activeScope',
  'name',
  'relativePath',
  'slashName',
  'absoluteFile',
  'absoluteRoot',
  'projectSlug',
  'pluginKey',
  'mtime',
  'skillMdMtime',
  'settingsVersion',
]);

/**
 * RU-05.4 #4: a list card carries the item's frontmatter values (the command frontmatter, a
 * skill's description / version and each source's frontmatter, an agent's description and tools,
 * a malformed entry's detail) — masked as item_read masks them, so the list never shows what the
 * single read hides. Only the locating fields stay as they are.
 */
function maskListed(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskListed);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, LIST_LOCATOR_KEYS.has(k) ? v : maskListed(v)]));
  }
  return maskValues(value).value;
}

/** Bounded, masked file text for a read result. */
function shownText(text: string | null | undefined, serviceTruncated = false) {
  if (text === null || text === undefined) return { content: null, truncated: serviceTruncated, secretLinesMasked: [] as number[] };
  const masked = maskSecrets(text);
  const c = cut(masked.text, HARNESS_TOOL_LIMITS.fileChars);
  return {
    content: c.text,
    truncated: serviceTruncated || c.truncated,
    secretLinesMasked: masked.lines,
    ...(masked.whole ? { secretMaskedWhole: true } : {}),
  };
}

/** Write tools: refuse content that carries the read tools' mask marker (AC 9). */
export function assertNoMask(...contents: Array<string | undefined>): void {
  if (contents.some((c) => typeof c === 'string' && c.includes(HARNESS_SECRET_MASK))) {
    throw new GradeTargetError(
      `Refused: the content still carries "${HARNESS_SECRET_MASK}" — a line a read tool hid because it looks like a secret. ` +
        'Writing it back would erase the real value. A person edits that line in the harness workbench; for a command / agent, ' +
        `replace the secret with an environment reference first (${HAMMOC_HARNESS_SECRET_ENV_REF_TOOL}), read it again and edit that. Nothing was changed.`,
    );
  }
}

/**
 * A harness error (HARNESS_ERRORS code) as one English line with the next step (AC 10). Other
 * errors are relayed bounded.
 */
export function harnessErrorText(err: unknown): string {
  const e = err as NodeJS.ErrnoException & { currentMtime?: string; cause?: unknown; details?: Record<string, unknown>; lines?: number[]; relativePath?: string };
  const code = errCode(err);
  const E = HARNESS_ERRORS;
  switch (code) {
    case E.HARNESS_STALE_WRITE.code:
      // RU-15.1 v2 #3: a version-aware save names the content version on disk too — the retry
      // must carry both halves, or a same-mtime write would slip past the mtime alone.
      return `the file changed on disk since it was read${e.currentMtime ? ` (now ${e.currentMtime})` : ' (or it is gone)'}. ${
        (e as { currentVersion?: string }).currentVersion !== undefined
          ? 'Read it again and call with its `mtime` and `version` as `expectedMtime` and `expectedVersion`.'
          : 'Read it again and call with that `expectedMtime`.'
      }`;
    case E.HARNESS_SECRET_ON_SHARED.code:
      return (
        `the new text holds what looks like a secret${e.lines?.length ? ` (line ${e.lines.join(', ')})` : ''} and the file is shared through git. ` +
        `Move the value to an environment variable — for a command / agent with ${HAMMOC_HARNESS_SECRET_ENV_REF_TOOL} — or make the project's *.local.* harness files local with ${HAMMOC_HARNESS_GITIGNORE_LOCAL_PATTERN_TOOL}.`
      );
    case E.HARNESS_FORBIDDEN.code:
      if (e.cause === 'secret-not-acknowledged') {
        const lines = (e.details?.secretLines as number[] | undefined) ?? [];
        return `the source holds what looks like a secret${lines.length ? ` (line ${lines.join(', ')})` : ''}. Call again with \`acknowledgedSecret: true\` to copy it as it is, or replace it with an environment reference first.`;
      }
      if (e.cause === 'name-rename-not-allowed') return "an agent's name cannot change by an edit — copy it under the new name, then delete the old one.";
      return (
        `not allowed here — plugin items are read-only (copy it to the project or user scope with ${HAMMOC_HARNESS_ITEM_COPY_TOOL} and change the copy), ` +
        'or the operating system denied access to the file (a person checks its file permissions on disk).'
      );
    case E.HARNESS_PLUGIN_SCOPE_DENIED.code:
      return 'plugin items are read-only — copy it to the project or user scope to change it.';
    case E.HARNESS_PATH_DENIED.code:
      return 'that name or path is not allowed (reserved characters, `..`, an absolute path, or outside the harness folder).';
    case E.HARNESS_FILE_NOT_FOUND.code:
    case E.HARNESS_NOT_A_FILE.code:
      return 'the file does not exist (or is not a file).';
    case E.HARNESS_SKILL_NOT_FOUND.code:
    case E.HARNESS_COMMAND_NOT_FOUND.code:
    case E.HARNESS_AGENT_NOT_FOUND.code:
      return `no such item — list them with ${HAMMOC_HARNESS_ITEMS_LIST_TOOL}.`;
    case E.HARNESS_PLUGIN_NOT_FOUND.code:
      return `that plugin is not installed — see the plugin keys in ${HAMMOC_HARNESS_ITEMS_LIST_TOOL}.`;
    case E.HARNESS_ROOT_MISSING.code:
    case 'PROJECT_NOT_FOUND':
      return 'the project folder could not be resolved (removed or moved meanwhile) — list projects with hammoc_project_list.';
    case E.HARNESS_PARENT_NOT_FOUND.code:
      return 'the folder it goes in does not exist.';
    case E.HARNESS_FILE_EXISTS.code:
      return 'the file already exists — write it without `create`.';
    case E.HARNESS_SKILL_NAME_CONFLICT.code:
    case E.HARNESS_COMMAND_NAME_CONFLICT.code:
    case E.HARNESS_AGENT_NAME_CONFLICT.code:
      return 'an item with that name already exists at the target — choose `onConflict` (overwrite / skip / rename) or another name.';
    case E.HARNESS_PARSE_ERROR.code:
      return `the text could not be parsed or checked: ${errText(err)}.`;
    case E.HARNESS_ENGINE_UNREADABLE.code:
      return (
        `nothing was changed: ${errText(err)}, so the engine skips that file whole and a change kept there would not take ` +
        'effect. A person rewrites it in the engine\'s format first — the harness workbench panel shows the file with ' +
        '"Rewrite in the engine\'s format".'
      );
    case 'INVALID_REQUEST':
      return `the request is incomplete: ${errText(err)}.`;
    default:
      return errText(err);
  }
}

export function isNotFound(err: unknown): boolean {
  return errCode(err) === HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code;
}

/** What the project resolution below needs — every harness registrar's deps carry it. */
export type HarnessProjectDeps = Pick<HarnessToolDeps, 'resolveProjectBySlug' | 'canonicalProjectSlug' | 'isRelocating'>;

export type HarnessScope = { ok: true; projectSlug: string; projectPath: string; cross: boolean } | { ok: false; message: string };

/**
 * The project a call targets: `projectSlug` when given, else the calling session's project —
 * resolveTargetProject's convention. Services get the canonical slug (RU-05 #10). Only a
 * project hammoc_project_list shows is a target (the representative's residence is not).
 */
export async function resolveHarnessProject(
  caller: McpSessionContext | undefined,
  deps: HarnessProjectDeps,
  argSlug: string | undefined,
  purpose: string,
): Promise<HarnessScope> {
  const scope = await resolveTargetProject(caller, deps, argSlug, purpose);
  if (!scope.ok) return { ok: false, message: scope.error.content[0].text };
  const slug = argSlug !== undefined ? scope.projectSlug : ((await deps.canonicalProjectSlug(scope.projectSlug)) ?? scope.projectSlug);
  const info = await deps.resolveProjectBySlug(slug);
  if (!info || !isListedProject(info)) {
    return {
      ok: false,
      message: `Project "${argSlug ?? slug}" is not a registered project in this Hammoc server — ${purpose} needs one that hammoc_project_list shows. Use hammoc_project_list to enumerate slugs.`,
    };
  }
  return { ok: true, projectSlug: slug, projectPath: info.originalPath, cross: isCrossProject(caller?.projectSlug, slug) };
}

/**
 * The project a plugin-scope source is found again for (RU-10.1.2 v2 verify21). One plugin key
 * may hold a user install and project / local installs, and a plugin component is read or copied
 * from the install the project loads — the install the list tool (which lists for the calling
 * session's project, or `projectSlug`) showed it from. So a plugin source resolves the project as
 * the list does; a call that names no project from a session without one gets undefined — the
 * user install, as the workbench does — while a named project that does not resolve is refused.
 */
export async function resolvePluginSourceProject(
  caller: McpSessionContext | undefined,
  deps: HarnessProjectDeps,
  argSlug: string | undefined,
  purpose: string,
): Promise<HarnessScope | undefined> {
  const scope = await resolveHarnessProject(caller, deps, argSlug, purpose);
  return scope.ok || argSlug !== undefined ? scope : undefined;
}

/** For a write tool's gate `target`: the project, refused before the judgment if missing or being moved. */
export async function requireWritableProject(
  caller: McpSessionContext | undefined,
  deps: HarnessProjectDeps,
  argSlug: string | undefined,
  purpose: string,
) {
  const scope = await resolveHarnessProject(caller, deps, argSlug, purpose);
  if (!scope.ok) throw new GradeTargetError(scope.message);
  if (await deps.isRelocating(scope.projectSlug)) {
    throw new GradeTargetError(`Refused: project "${scope.projectSlug}" is being relocated right now, so nothing can be written into it. Try again once the move is done.`);
  }
  return scope;
}

export const projectSlugArg = z
  .string()
  .optional()
  .describe("Target project (default: the calling session's project). See hammoc_project_list.");

export const noticeOf = (cross: boolean) => (cross ? { notice: CROSS_PROJECT_NOTICE } : {});

/**
 * The retention an engine started in the project uses — Claude Code's settings precedence (local >
 * project > user > default; the service lists `overrides` local first). A user file that cannot
 * be parsed makes the engine skip cleanup (`null`) unless a project value applies.
 */
export function effectiveRetention(res: HarnessTranscriptRetentionResponse): {
  effectiveDays: number | null;
  effectiveSource: 'local' | 'project' | 'user' | 'default' | 'user-file-invalid';
} {
  const override = res.overrides.find((o) => o.target === 'local') ?? res.overrides.find((o) => o.target === 'project');
  if (override) return { effectiveDays: override.days, effectiveSource: override.target };
  if (res.userFileInvalid) return { effectiveDays: null, effectiveSource: 'user-file-invalid' };
  if (res.userDays !== undefined) return { effectiveDays: res.userDays, effectiveSource: 'user' };
  return { effectiveDays: CLAUDE_TRANSCRIPT_RETENTION_DEFAULT_DAYS, effectiveSource: 'default' };
}

function rows<T>(list: readonly T[] | undefined, max: number): { rows: T[]; total: number; truncated: boolean } {
  const all = list ?? [];
  return { rows: all.slice(0, max), total: all.length, truncated: all.length > max };
}

/** Each kind's identifier argument. */
export function identifierOf(kind: HarnessKind, args: { name?: string; relativePath?: string }): string {
  const id = kind === 'command' ? args.relativePath : args.name;
  if (!id) {
    throw new GradeTargetError(
      kind === 'command'
        ? 'A command is named by `relativePath` (e.g. "BMad/agents/sm.md" — see hammoc_harness_items_list).'
        : `A ${kind} is named by \`name\` (see ${HAMMOC_HARNESS_ITEMS_LIST_TOOL}).`,
    );
  }
  return id;
}

// ── Registrar ────────────────────────────────────────────────────────────────────────────

/**
 * Register the Story 61.10 harness read tools on an McpServer. Called per MCP session by
 * `hammocMcpService.buildServer()` (the bundle-guarded server — all fourteen are the `harness`
 * bundle's). `gateDeps` overrides the grade gate's deps in unit tests.
 */
export function registerHarnessReadTools(server: McpServer, deps: HarnessToolDeps = defaultHarnessDeps(), gateDeps?: GradeGateDeps): void {
  const L = HARNESS_TOOL_LIMITS;
  const kindArg = z.enum(HARNESS_KINDS).describe("'skill' (a .claude/skills/<name>/ folder), 'command' (.claude/commands/**.md) or 'agent' (.claude/agents/<name>.md).");

  /** Read-tool failure: a defined line, never a throw. */
  const readFailure = (what: string, err: unknown) => mcpToolError(`Could not read ${what}: ${harnessErrorText(err)}`);

  // ── R1: hammoc_harness_claude_md_read ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_CLAUDE_MD_READ_TOOL,
      grade: 'R1',
      title: 'Read a CLAUDE.md (project or global)',
      description:
        "Read one of the two CLAUDE.md files the harness workbench edits: `scope: 'project'` = the project root's " +
        "CLAUDE.md, `scope: 'user'` = the global ~/.claude/CLAUDE.md. Returns the text with `mtime` and `version` (pass them as " +
        `\`expectedMtime\` and \`expectedVersion\` to ${HAMMOC_HARNESS_CLAUDE_MD_WRITE_TOOL}); lines that look like a secret are hidden ` +
        '(`secretLinesMasked`). A missing file reads as `exists: false`.',
      inputSchema: { scope: z.enum(['project', 'user']), projectSlug: projectSlugArg },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      let ref: ClaudeMdRef = { scope: 'user' };
      let cross = false;
      if (args.scope === 'project') {
        const scope = await resolveHarnessProject(caller, deps, args.projectSlug, 'reading CLAUDE.md');
        if (!scope.ok) return mcpToolError(scope.message);
        ref = { scope: 'project', projectSlug: scope.projectSlug };
        cross = scope.cross;
      }
      let file: HarnessReadResponse;
      try {
        file = await deps.claudeMd.read(ref);
      } catch (err) {
        if (isNotFound(err)) {
          return toolResult(`There is no ${args.scope === 'user' ? 'global' : 'project'} CLAUDE.md yet — create it with ${HAMMOC_HARNESS_CLAUDE_MD_WRITE_TOOL} (create: true).`, {
            scope: args.scope,
            ...(ref.projectSlug ? { projectSlug: ref.projectSlug } : {}),
            exists: false,
          });
        }
        return readFailure('CLAUDE.md', err);
      }
      return toolResult(`${args.scope === 'user' ? 'The global' : `Project "${ref.projectSlug}"'s`} CLAUDE.md.`, {
        scope: args.scope,
        ...(ref.projectSlug ? { projectSlug: ref.projectSlug } : {}),
        exists: true,
        mtime: file.mtime,
        ...(file.version !== undefined ? { version: file.version } : {}),
        size: file.size,
        ...shownText(file.content, file.isTruncated),
        ...noticeOf(cross),
      });
    },
    gateDeps,
  );

  // ── R1: hammoc_harness_items_list ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_ITEMS_LIST_TOOL,
      grade: 'R1',
      title: 'List the skills, commands or agents of a project',
      description:
        "List one kind of harness item as the harness workbench shows its cards: the project's own (.claude/), the " +
        "user's (~/.claude/) and the installed plugins' (`scope: 'plugin'` with its `pluginKey`, read-only). Skills " +
        'also list the Hammoc bundled skills that are turned off (`bundledDisabled`). Each card names what ' +
        `${HAMMOC_HARNESS_ITEM_READ_TOOL} needs (scope, name / relativePath, pluginKey).`,
      inputSchema: { kind: kindArg, projectSlug: projectSlugArg },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveHarnessProject(caller, deps, args.projectSlug, `listing ${args.kind}s`);
      if (!scope.ok) return mcpToolError(scope.message);
      const service = args.kind === 'skill' ? deps.skills : args.kind === 'command' ? deps.commands : deps.agents;
      let list: ListResponse;
      try {
        list = await service.listCards(scope.projectSlug);
      } catch (err) {
        return readFailure(`the ${args.kind}s`, err);
      }
      const { cards: _c, malformed: _m, ...rest } = list;
      const cards = rows(list.cards, L.listRows);
      const malformed = rows(list.malformed, L.listRows);
      return toolResult(`${cards.rows.length} of ${cards.total} ${args.kind}(s) for project "${scope.projectSlug}"${cards.truncated ? ' (cut)' : ''}.`, {
        kind: args.kind,
        projectSlug: scope.projectSlug,
        cards: maskListed(cards.rows),
        total: cards.total,
        truncated: cards.truncated,
        malformed: maskListed(malformed.rows),
        ...(maskListed(rest) as typeof rest),
        ...noticeOf(scope.cross),
      });
    },
    gateDeps,
  );

  // ── R1: hammoc_harness_item_read ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_ITEM_READ_TOOL,
      grade: 'R1',
      title: 'Read one skill, command or agent',
      description:
        'Read one harness item as its editor shows it: frontmatter, body, the raw text, `mtime` and content `version` ' +
        '(a skill: `skillMdMtime` / `skillMdVersion`) — pass them as `expectedMtime` and `expectedVersion` when changing it. A skill and an agent are named by `name`, a command by `relativePath` ' +
        "(under .claude/commands/). `scope`: 'project' | 'user' | 'plugin' (with `pluginKey`). For a skill, `file` reads " +
        'one file of its folder instead (e.g. "scripts/run.sh"; the skill read lists them in `bundleEntries`). Lines that ' +
        'look like a secret are hidden (`secretLinesMasked`).',
      inputSchema: {
        kind: kindArg,
        scope: z.enum(['project', 'user', 'plugin']),
        name: z.string().optional().describe('Skill / agent name.'),
        relativePath: z.string().optional().describe('Command path under .claude/commands/ (e.g. "BMad/agents/sm.md").'),
        pluginKey: z.string().optional().describe("The plugin's key (scope 'plugin')."),
        file: z.string().optional().describe("A file inside the skill's folder (skills only)."),
        projectSlug: projectSlugArg,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      let id: string;
      try {
        id = identifierOf(args.kind, args);
        if (args.file !== undefined && args.kind !== 'skill') throw new GradeTargetError('`file` reads a file of a skill folder — skills only.');
      } catch (err) {
        return mcpToolError(errText(err));
      }
      let projectSlug: string | undefined;
      let cross = false;
      if (args.scope !== 'user') {
        // A plugin item is found in the install the list showed it from (verify21).
        const scope =
          args.scope === 'plugin'
            ? await resolvePluginSourceProject(caller, deps, args.projectSlug, `reading a ${args.kind}`)
            : await resolveHarnessProject(caller, deps, args.projectSlug, `reading a ${args.kind}`);
        if (scope && !scope.ok) return mcpToolError(scope.message);
        projectSlug = scope?.projectSlug;
        cross = scope?.cross ?? false;
      }
      const head = { kind: args.kind, scope: args.scope, ...(projectSlug ? { projectSlug } : {}) };
      try {
        if (args.kind === 'skill') {
          const source = await deps.skills.resolveSource({ scope: args.scope, name: id, projectSlug, pluginKey: args.pluginKey });
          if (args.file !== undefined) {
            const file =
              source.scope === 'plugin' ? await deps.skills.readPluginFile(source, args.file) : await deps.readFile((await deps.skills.bundleRef(source, args.file)).ref);
            return toolResult(`File "${args.file}" of skill "${id}".`, {
              ...head,
              name: id,
              file: args.file,
              mtime: file.mtime,
              // Content version (RU-15.1 v2 #3) — editable folders only; plugin files are read-only.
              ...('version' in file && file.version !== undefined ? { version: file.version } : {}),
              size: file.size,
              isBinary: file.isBinary,
              ...shownText(file.content, file.isTruncated),
              ...noticeOf(cross),
            });
          }
          const r = await deps.skills.readSkill(source);
          const fm = maskValues(r.frontmatter);
          const entries = rows(r.bundleEntries as unknown[] | undefined, L.listRows);
          const raw = shownText(r.raw as string);
          return toolResult(`Skill "${id}".`, {
            ...head,
            name: id,
            source: r.source,
            frontmatter: fm.value,
            body: shownText(r.body as string).content,
            raw: raw.content,
            truncated: raw.truncated,
            secretLinesMasked: raw.secretLinesMasked,
            skillMdMtime: r.skillMdMtime,
            skillMdVersion: r.skillMdVersion,
            bundleCounts: r.bundleCounts,
            bundleEntries: entries.rows,
            bundleEntriesTotal: entries.total,
            bundleEntriesTruncated: entries.truncated || r.truncatedAtDepth === true,
            ...noticeOf(cross),
          });
        }
        const r =
          args.kind === 'command'
            ? await deps.commands.read(await deps.commands.resolveSource({ scope: args.scope, relativePath: id, projectSlug, pluginKey: args.pluginKey }))
            : await deps.agents.read(await deps.agents.resolveSource({ scope: args.scope, name: id, projectSlug, pluginKey: args.pluginKey }));
        const { frontmatter, body, raw: rawText, ...rest } = r;
        const raw = shownText(rawText as string);
        return toolResult(`${args.kind === 'command' ? 'Command' : 'Agent'} "${id}".`, {
          ...head,
          ...(args.kind === 'command' ? { relativePath: id } : { name: id }),
          ...rest,
          frontmatter: maskValues(frontmatter).value,
          body: shownText(body as string).content,
          raw: raw.content,
          truncated: raw.truncated,
          secretLinesMasked: raw.secretLinesMasked,
          ...noticeOf(cross),
        });
      } catch (err) {
        return readFailure(`${args.kind} "${id}"`, err);
      }
    },
    gateDeps,
  );

  // ── R2: hammoc_harness_output_styles_list ──
  // R2, not R1 (RU-05.4 #10, owner decision): asking the engine boots it in the project, which
  // runs that project's start routine (context builder preparation, SessionStart hooks) — code
  // execution a read-only ceiling must not reach.
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_OUTPUT_STYLES_LIST_TOOL,
      grade: 'R2',
      title: 'List the output styles and which one is applied',
      description:
        'List the output styles the engine can run for a project (built-in, user, project and plugin styles) and the ' +
        "`outputStyle` value of each settings file (local / project / user) with the effective one — the harness " +
        `workbench's output style panel. Starts the engine without a prompt to ask (up to ~10 s), which runs the ` +
        "project's start routine (its context builder and SessionStart hooks), so a read-only session cannot call it. " +
        `Apply one with ${HAMMOC_HARNESS_OUTPUT_STYLE_APPLY_TOOL}.`,
      inputSchema: { projectSlug: projectSlugArg },
      annotations: { openWorldHint: false },
      target: async (input, caller) => {
        const p = await requireWritableProject(caller, deps, input.projectSlug, 'listing output styles');
        return { projectSlugs: [p.projectSlug] };
      },
    },
    async (args, caller) => {
      const scope = await resolveHarnessProject(caller, deps, args.projectSlug, 'listing output styles');
      if (!scope.ok) return mcpToolError(scope.message);
      let res: HarnessOutputStyleListResponse;
      try {
        res = await deps.outputStyles.list(scope.projectSlug);
      } catch (err) {
        return readFailure('the output styles', err);
      }
      const cards = rows(res.cards, L.listRows);
      return toolResult(`Output styles of project "${scope.projectSlug}" — effective: "${res.effective}".`, {
        projectSlug: scope.projectSlug,
        ...res,
        cards: cards.rows,
        total: cards.total,
        truncated: cards.truncated,
        ...noticeOf(scope.cross),
      });
    },
    gateDeps,
  );

  // ── R1: hammoc_harness_permissions_read ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_PERMISSIONS_READ_TOOL,
      grade: 'R1',
      title: 'Read the permission rules of the Claude Code settings files',
      description:
        'Read the `permissions` object — `defaultMode` (the default permission mode), `allow` / `deny` / `ask` rule ' +
        'lists, `additionalDirectories`, `disableBypassPermissionsMode` — of each Claude Code settings file: the user ' +
        '~/.claude/settings.json and the project .claude/settings.json / .claude/settings.local.json (a missing file ' +
        `reads \`exists: false\`). Each file's \`mtime\` and \`version\` go with ${HAMMOC_HARNESS_PERMISSIONS_UPDATE_TOOL}. A rule that ` +
        'looks like it holds a secret (an approved command line with a token) is shown as a fixed marker.',
      inputSchema: { projectSlug: projectSlugArg },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveHarnessProject(caller, deps, args.projectSlug, 'reading permission rules');
      if (!scope.ok) return mcpToolError(scope.message);
      let files: PermissionSettingsFile[];
      try {
        files = await deps.permissions.readAll(scope.projectSlug);
      } catch (err) {
        return readFailure('the settings files', err);
      }
      return toolResult(`Permission rules of the user and project "${scope.projectSlug}" settings files.`, {
        projectSlug: scope.projectSlug,
        // RU-05.4 #4: a rule the engine wrote for an approved command carries the whole command line, a token included.
        files: files.map((f) => (f.permissions ? { ...f, permissions: maskValues(f.permissions).value } : f)),
        ...noticeOf(scope.cross),
      });
    },
    gateDeps,
  );

  // ── R1: hammoc_harness_share_scope ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_SHARE_SCOPE_TOOL,
      grade: 'R1',
      title: "Check which harness files a project shares through git",
      description:
        "Judge from the project's .gitignore whether harness files are shared through git: `mode` 'A' (the project's " +
        ".claude/settings.json is shared) or 'B' (ignored), and for each given project-relative path (e.g. " +
        "\".claude/commands/x.md\") `shared`, `local` or `fullyIgnored`. A secret in a shared file is refused on save. " +
        "`sharedReasons` marks shared paths no .gitignore pattern can make local — `tracked` (git tracks the file; " +
        "`git rm --cached` it) or `negated` (the named `!` rule re-includes it).",
      inputSchema: {
        paths: z.array(z.string().min(1)).max(L.listRows).optional().describe('Project-relative POSIX paths to judge.'),
        projectSlug: projectSlugArg,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveHarnessProject(caller, deps, args.projectSlug, 'judging share scope');
      if (!scope.ok) return mcpToolError(scope.message);
      let res: HarnessShareScopeResponse;
      try {
        res = await deps.shareScope.evaluate({ projectSlug: scope.projectSlug, relativePaths: (args.paths ?? []).map((p) => p.trim()).filter((p) => p.length > 0) });
      } catch (err) {
        return readFailure('the share scope', err);
      }
      return toolResult(`Share scope of project "${scope.projectSlug}" — mode ${res.mode}.`, { projectSlug: scope.projectSlug, ...res, ...noticeOf(scope.cross) });
    },
    gateDeps,
  );

  // ── R1: hammoc_harness_lint ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_LINT_TOOL,
      grade: 'R1',
      title: 'Run the harness static lint',
      description:
        "Run the harness workbench's static lint over skills, MCP servers, hooks, commands and agents (duplicate names, " +
        "invalid hook matchers, parse errors, MCP commands / URLs, non-standard agent tools, undefined hook env vars): " +
        "`scope: 'project'` = the project's and the user's items, `scope: 'user'` = the user's only. Returns the issues " +
        `and the effective rule toggles (turn rules on / off with ${HAMMOC_HARNESS_LINT_RULES_UPDATE_TOOL}).`,
      inputSchema: { scope: z.enum(['project', 'user']), projectSlug: projectSlugArg },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      let projectSlug: string | undefined;
      let cross = false;
      if (args.scope === 'project') {
        const scope = await resolveHarnessProject(caller, deps, args.projectSlug, 'running the harness lint');
        if (!scope.ok) return mcpToolError(scope.message);
        projectSlug = scope.projectSlug;
        cross = scope.cross;
      }
      let res: HarnessLintResponse;
      try {
        res = await deps.lint.evaluate({ scope: args.scope, projectSlug });
      } catch (err) {
        return readFailure('the lint result', err);
      }
      const issues = rows(res.issues, L.lintIssues);
      return toolResult(`${issues.total} lint issue(s)${issues.truncated ? ` (first ${issues.rows.length} shown)` : ''}.`, {
        scope: args.scope,
        ...(projectSlug ? { projectSlug } : {}),
        issues: issues.rows,
        total: issues.total,
        truncated: issues.truncated,
        rulePreferences: res.rulePreferences,
        evaluatedAt: res.evaluatedAt,
        ...noticeOf(cross),
      });
    },
    gateDeps,
  );

  // ── R1: hammoc_harness_onboarding_status ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_ONBOARDING_STATUS_TOOL,
      grade: 'R1',
      title: "Check a project's harness onboarding",
      description:
        "Check the four axes behind the overview's harness onboarding banner: the project is in a git repository, has a " +
        "root .gitignore, has the engine's rules file (CLAUDE.md for Claude, AGENTS.md for Codex) and has project hooks. " +
        "`engine` defaults to the project's default engine. To run the onboarding conversation, start one with " +
        'hammoc_session_start and the prompt "%harness-onboarding".',
      inputSchema: { engine: z.enum(['claude', 'codex']).optional(), projectSlug: projectSlugArg },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveHarnessProject(caller, deps, args.projectSlug, 'checking harness onboarding');
      if (!scope.ok) return mcpToolError(scope.message);
      let res: HarnessOnboardingStatus;
      try {
        res = await deps.onboardingStatus(scope.projectSlug, args.engine);
      } catch (err) {
        return readFailure('the onboarding status', err);
      }
      return toolResult(`Harness onboarding of project "${scope.projectSlug}" (${res.engine}).`, { projectSlug: scope.projectSlug, ...res, ...noticeOf(scope.cross) });
    },
    gateDeps,
  );

  // ── R1: hammoc_harness_bmad_config_read ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_BMAD_CONFIG_READ_TOOL,
      grade: 'R1',
      title: "Read a BMad project's core-config.yaml",
      description:
        "Read a BMad project's .bmad-core/core-config.yaml as the core-config editor does: the raw text with `mtime` and `version`, " +
        'the known top-level keys and the other keys. A file that cannot be read as a config (malformed YAML, or a top ' +
        'level that is not a `key: value` mapping) still returns its text, with empty key lists and `parseError` ' +
        '({ message, line? }) saying why — the key lists are empty because the file is broken, not because it has no ' +
        'keys; an `ops` update is refused until the text is fixed (rewrite it with `content`). Lines and values that ' +
        `look like a secret are hidden (\`secretLinesMasked\`). Change it with ${HAMMOC_HARNESS_BMAD_CONFIG_UPDATE_TOOL}.`,
      inputSchema: { projectSlug: projectSlugArg },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveHarnessProject(caller, deps, args.projectSlug, 'reading the BMad core-config');
      if (!scope.ok) return mcpToolError(scope.message);
      let res: BmadCoreConfigReadResponse;
      try {
        res = await deps.coreConfig.readView(scope.projectSlug);
      } catch (err) {
        if (isNotFound(err)) return mcpToolError(`Project "${scope.projectSlug}" has no .bmad-core/core-config.yaml — it is not a BMad project (see hammoc_project_list).`);
        return readFailure('the core-config', err);
      }
      const broken = res.parseError ? ` It cannot be read as a config (${res.parseError.message}) — fix the text.` : '';
      return toolResult(`core-config.yaml of project "${scope.projectSlug}".${broken}`, {
        projectSlug: scope.projectSlug,
        ...shownText(res.content),
        mtime: res.mtime,
        version: res.version,
        knownKeys: maskValues(res.knownKeys).value,
        unknownKeys: maskValues(res.unknownKeys).value,
        ...(res.parseError ? { parseError: res.parseError } : {}),
        ...noticeOf(scope.cross),
      });
    },
    gateDeps,
  );

  // ── R1: hammoc_harness_observability ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_OBSERVABILITY_TOOL,
      grade: 'R1',
      title: "Read a project's harness observability",
      description:
        "Read the harness workbench's observability panel: `view: 'mcp-calls'` = MCP tool-call aggregates and the recent " +
        "timeline of the project's conversations (filter by `server`, `tool`, `sessionId`, `sinceDays`) — an aggregate's " +
        '`avgDurationMs` averages answered calls only; `orphanCount` counts calls that started and never returned (when it ' +
        'equals `count` there is no measured duration, not a 0ms one); ' +
        "`view: 'token-attribution'` = the measured size of each harness element (CLAUDE.md files, skills, the context " +
        'builder) with an approximate token count. Both include the global approximation `tokenizer` (set it with ' +
        `${HAMMOC_HARNESS_TOKENIZER_SET_TOOL}). For an official count of one element use ${HAMMOC_HARNESS_TOKEN_COUNT_EXACT_TOOL}.`,
      inputSchema: {
        view: z.enum(['mcp-calls', 'token-attribution']),
        server: z.string().optional(),
        tool: z.string().optional(),
        sessionId: z.string().optional(),
        sinceDays: z.number().int().positive().optional(),
        projectSlug: projectSlugArg,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveHarnessProject(caller, deps, args.projectSlug, 'reading observability');
      if (!scope.ok) return mcpToolError(scope.message);
      try {
        const tokenizer = (await deps.observability.readTokenizer()).tokenizer;
        if (args.view === 'mcp-calls') {
          const res = await deps.observability.mcpCalls(scope.projectSlug, { server: args.server, tool: args.tool, sessionId: args.sessionId, sinceDays: args.sinceDays });
          const aggregates = rows(res.aggregates, L.listRows);
          const timeline = rows(res.timeline, L.timelineRows);
          return toolResult(`MCP calls of project "${scope.projectSlug}".`, {
            projectSlug: scope.projectSlug,
            view: args.view,
            aggregates: aggregates.rows,
            aggregatesTruncated: aggregates.truncated,
            timeline: timeline.rows,
            timelineTotal: timeline.total,
            timelineTruncated: timeline.truncated,
            tokenizer,
            ...noticeOf(scope.cross),
          });
        }
        const items = rows(await deps.observability.tokenAttribution(scope.projectSlug), L.listRows);
        return toolResult(`Token attribution of project "${scope.projectSlug}".`, {
          projectSlug: scope.projectSlug,
          view: args.view,
          items: items.rows,
          total: items.total,
          truncated: items.truncated,
          tokenizer,
          ...noticeOf(scope.cross),
        });
      } catch (err) {
        return readFailure('the observability data', err);
      }
    },
    gateDeps,
  );

  // ── R1: hammoc_harness_token_count_exact ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_TOKEN_COUNT_EXACT_TOOL,
      grade: 'R1',
      title: 'Count the exact tokens of one harness element',
      description:
        'Count the official tokens of one harness element (as the observability panel\'s exact-count button does): ' +
        "`kind` 'claudeMd-project' | 'claudeMd-global' | 'skill' (with its `path`) | 'contextBuilder', and the " +
        `\`contentHash\` from ${HAMMOC_HARNESS_OBSERVABILITY_TOOL} (token-attribution). Calls the Anthropic API once with ` +
        "this server's API key or sign-in (not when the same text was counted before — cached). `failed: true` = it could " +
        'not be counted; the approximation stands.',
      inputSchema: {
        kind: z.enum(['claudeMd-project', 'claudeMd-global', 'skill', 'contextBuilder']),
        path: z.string().optional(),
        contentHash: z.string(),
        projectSlug: projectSlugArg,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveHarnessProject(caller, deps, args.projectSlug, 'counting tokens');
      if (!scope.ok) return mcpToolError(scope.message);
      let res: ExactTokenCountResponse;
      try {
        res = await deps.observability.exactCount(scope.projectSlug, { kind: args.kind, path: args.path, contentHash: args.contentHash });
      } catch (err) {
        return readFailure('the token count', err);
      }
      return toolResult(
        res.failed ? 'The exact count could not be made — the approximation stands.' : `${res.tokens} token(s)${res.cached ? ' (cached — no API call)' : ''}.`,
        {
          projectSlug: scope.projectSlug,
          kind: args.kind,
          ...(args.path ? { path: args.path } : {}),
          ...res,
          externalCall: 'Calls the Anthropic count_tokens API once (not when the result is cached).',
        },
      );
    },
    gateDeps,
  );

  // ── R1: hammoc_harness_marketplace_catalog ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_MARKETPLACE_CATALOG_TOOL,
      grade: 'R1',
      title: 'List the plugin marketplace catalog',
      description:
        'List the plugins of the registered Claude Code plugin marketplaces (read-only — the harness workbench catalog): ' +
        'each entry with its marketplace, description and whether it is installed, plus per-market read errors. ' +
        'A `registryWarning` means known_marketplaces.json itself could not be read, so the registered marketplaces are unknown (not none). ' +
        'Installing is a command a person runs (the catalog shows it); nothing is installed here.',
      inputSchema: { projectSlug: projectSlugArg },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveHarnessProject(caller, deps, args.projectSlug, 'reading the marketplace catalog');
      if (!scope.ok) return mcpToolError(scope.message);
      let res: HarnessMarketplaceCatalogResponse;
      try {
        res = await deps.marketplaceCatalog(scope.projectSlug);
      } catch (err) {
        return readFailure('the marketplace catalog', err);
      }
      const entries = rows(res.entries, L.catalogRows);
      // RU-10.2.2 v2 #28: an unreadable registry is not "0 marketplaces".
      const summary = res.registryWarning
        ? `known_marketplaces.json could not be read (${res.registryWarning.reason}) — the registered marketplaces are unknown; fix or restore the file.`
        : `${entries.rows.length} of ${entries.total} plugin(s) in ${res.marketplaces.length} marketplace(s)${entries.truncated ? ' (cut)' : ''}.`;
      return toolResult(summary, {
        projectSlug: scope.projectSlug,
        ...res,
        entries: entries.rows,
        total: entries.total,
        truncated: entries.truncated,
        ...noticeOf(scope.cross),
      });
    },
    gateDeps,
  );

  // ── R1: hammoc_harness_tool_bundles_read ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_TOOL_BUNDLES_READ_TOOL,
      grade: 'R1',
      title: "Read a project's Hammoc tool bundles",
      description:
        'Read which Hammoc tool bundles a project turns on, as the harness workbench card shows: the project value ' +
        '(`override` — null = it follows the global default), the effective selection (bundles that are on, the ' +
        'irreversible-changes switch and where it came from), the bundle catalog with tool counts, and the global ' +
        `default. Change it with ${HAMMOC_HARNESS_TOOL_BUNDLES_UPDATE_TOOL}.`,
      inputSchema: { projectSlug: projectSlugArg },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveHarnessProject(caller, deps, args.projectSlug, 'reading tool bundles');
      if (!scope.ok) return mcpToolError(scope.message);
      let settings: ProjectSettingsApiResponse;
      let prefs: UserPreferences;
      try {
        [settings, prefs] = await Promise.all([deps.toolBundles.readProject(scope.projectSlug), deps.readPreferences()]);
      } catch (err) {
        return readFailure('the tool bundles', err);
      }
      return toolResult(`Hammoc tool bundles of project "${scope.projectSlug}" — ${settings.effectiveHammocTools.preset}.`, {
        projectSlug: scope.projectSlug,
        project: {
          override: settings.hammocToolsOverride ?? null,
          effective: settings.effectiveHammocTools,
          catalog: settings.hammocToolCatalog,
        },
        globalDefault: (prefs.hammocToolsDefault as HammocToolSelection | undefined) ?? null,
        ...noticeOf(scope.cross),
      });
    },
    gateDeps,
  );

  // ── R1: hammoc_harness_transcript_retention_read (Story 61.15) ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_HARNESS_TRANSCRIPT_RETENTION_READ_TOOL,
      grade: 'R1',
      title: 'Read how long Claude conversation transcripts are kept',
      description:
        "Read Claude Code's transcript retention — the user-scope `cleanupPeriodDays` of ~/.claude/settings.json " +
        `(unset = the engine default, ${CLAUDE_TRANSCRIPT_RETENTION_DEFAULT_DAYS} days), as the harness workbench's transcript retention panel shows it. ` +
        'When an engine starts, Claude Code deletes transcripts whose last activity is older than that, and they ' +
        "disappear from Hammoc's conversation list. Also returns the values the project's .claude/settings.json / " +
        'settings.local.json set (`overrides` — they win for engines started in that project) and `effectiveDays`, what ' +
        'an engine started there uses (null when ~/.claude/settings.json cannot be parsed and no project / local value applies: ' +
        'the engine then skips cleanup). ' +
        "Cleanup is not limited to one project's transcripts, so an engine started in another project with a shorter " +
        'value can delete these too. Codex keeps its sessions until they are deleted another way — it has no such ' +
        'setting. From the representative\'s residence, name a project hammoc_project_list shows as `projectSlug`. ' +
        `Change it with ${HAMMOC_HARNESS_TRANSCRIPT_RETENTION_SET_TOOL}.`,
      inputSchema: { projectSlug: projectSlugArg },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveHarnessProject(caller, deps, args.projectSlug, 'reading the transcript retention');
      if (!scope.ok) return mcpToolError(scope.message);
      let res: HarnessTranscriptRetentionResponse;
      try {
        res = await deps.transcriptRetention.get(scope.projectSlug);
      } catch (err) {
        return readFailure('the transcript retention', err);
      }
      const effective = effectiveRetention(res);
      const overridden = effective.effectiveSource === 'local' || effective.effectiveSource === 'project';
      const note =
        effective.effectiveDays === null
          ? res.engineSkipped?.some((f) => f.target === 'user-settings')
            ? "Transcripts are not cleaned up now: ~/.claude/settings.json has comments or trailing commas, so the engine skips it and cleanup — a person rewrites it in the engine's format from the harness workbench first."
            : 'Transcripts are not cleaned up now: ~/.claude/settings.json cannot be parsed, so the engine skips cleanup and Hammoc does not rewrite that file — a person fixes it first.'
          : `Engines started in project "${scope.projectSlug}" keep Claude transcripts for ${effective.effectiveDays} days (${effective.effectiveSource === 'default' ? 'the engine default' : `the ${effective.effectiveSource} settings file`}).` +
            (overridden && res.userFileInvalid
              ? ' ~/.claude/settings.json cannot be parsed; whether the engine still cleans up by the project value meanwhile is not verified.'
              : '');
      return toolResult(note, {
        projectSlug: scope.projectSlug,
        ...res,
        defaultDays: CLAUDE_TRANSCRIPT_RETENTION_DEFAULT_DAYS,
        ...effective,
        ...noticeOf(scope.cross),
      });
    },
    gateDeps,
  );

  log.debug('harness read tools registered');
}
