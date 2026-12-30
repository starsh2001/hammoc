/**
 * Story 61.4: Hammoc MCP project-management tools — what a person does in the project list, the
 * New project dialog and the project settings screen, as tools: the new-project reads (path
 * check, host folder browse, installable methodologies), project settings read / change (general
 * fields and permission fields apart), the system-prompt / Codex-instructions preview, the
 * project's commands, methodology install / transition (with its preview), project delete, and
 * the relocation history with its backup delete.
 *
 * Every tool registers through the grade gate (registerGradedTool — Story 61.1). The settings
 * checks, the save → MCP re-match → broadcast step, the delete with its runner records and the
 * instructions assembly are the server functions the REST controller uses too
 * (utils/projectSettingsPatch, services/projectAdminService); the rest are the existing service
 * functions the REST routes call. A project-targeted tool reaches only the projects
 * hammoc_project_list shows (isListedProject — the one filter both use).
 *
 * Deps are injectable so unit tests cover every handler judgment with fakes; production defaults
 * dereference service bindings ONLY inside function bodies (request time) — the 40.3/40.4
 * cyclic-import discipline.
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  CODEX_APPROVAL_POLICIES,
  CODEX_SANDBOX_POLICIES,
  DEFAULT_METHODOLOGY_LOOP_MAX,
  ENGINE_PROVIDERS,
  THINKING_EFFORTS,
  type BrowseResponse,
  type CommandsResponse,
  type GrovespecUpgradeRefused,
  type GrovespecUpgradeResult,
  type WeavedocUpgradeRefused,
  type WeavedocUpgradeResult,
  type Methodology,
  type MethodologyBundle,
  type MethodologyTransitionPreview,
  type ProjectArchiveListResponse,
  type ProjectArchivePreview,
  type ProjectArchiveResponse,
  type ProjectArchiveRestoreResponse,
  type ProjectInfo,
  type ProjectSettingsApiResponse,
  type RelocationForgetResponse,
  type RelocationRecord,
  type RelocationRejection,
  type ThinkingEffort,
  type TransitionMethodologyResponse,
  type UpdateProjectSettingsRequest,
  type ValidatePathResponse,
} from '@hammoc/shared';
import type { McpSessionContext } from '../utils/mcpSessionRegistry.js';
import { CROSS_PROJECT_NOTICE, isCrossProject, mcpToolError, toolResult } from '../utils/mcpToolPolicy.js';
import type { GradeChange } from '../utils/mcpGradePolicy.js';
import {
  PROJECT_PERMISSION_MODES,
  checkArchivePaths,
  isInstallableMethodology,
  isTransitionTarget,
  validateProjectSettingsPatch,
} from '../utils/projectSettingsPatch.js';
import { resolveMethodologyArchiveRoot } from '../utils/harnessPaths.js';
import { GradeTargetError, registerGradedTool, type GradeGateDeps } from './hammocMcpGradeGate.js';
import { resolveTargetProject } from './hammocMcpSessionTools.js';
import { isListedProject } from './hammocMcpProjectTools.js';
import {
  applyProjectSettingsPatch,
  broadcastProjectSettings,
  buildInstructionsPreview,
  deleteProjectWithRecords,
  type ClaudeInstructionsPreview,
  type CodexInstructionsPreview,
  type DeleteProjectResult,
} from './projectAdminService.js';
import { PERMISSION_CHANGED_MEANWHILE, projectService, type ProjectPermissionValues } from './projectService.js';
import { PATH_REJECTION_I18N_KEY } from '../utils/pathRejection.js';
import { systemBrowseService } from './systemBrowseService.js';
import { commandService } from './commandService.js';
import { getProjectRelocationService } from './projectRelocationService.js';
import { grovespecUpgradeService } from './grovespecUpgradeService.js';
import { weavedocUpgradeService } from './weavedocUpgradeService.js';
import {
  archiveProject,
  deleteArchive,
  listArchives,
  previewArchive,
  ProjectArchiveError,
  restoreArchive,
} from './projectArchiveService.js';
import i18next from '../i18n.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('hammocMcpProjectAdmin');

export const HAMMOC_PROJECT_VALIDATE_PATH_TOOL = 'hammoc_project_validate_path';
export const HAMMOC_PROJECT_BROWSE_FOLDERS_TOOL = 'hammoc_project_browse_folders';
export const HAMMOC_PROJECT_METHODOLOGY_OPTIONS_TOOL = 'hammoc_project_methodology_options';
export const HAMMOC_PROJECT_SETTINGS_READ_TOOL = 'hammoc_project_settings_read';
export const HAMMOC_PROJECT_INSTRUCTIONS_PREVIEW_TOOL = 'hammoc_project_instructions_preview';
export const HAMMOC_PROJECT_COMMANDS_LIST_TOOL = 'hammoc_project_commands_list';
export const HAMMOC_PROJECT_TRANSITION_PREVIEW_TOOL = 'hammoc_project_methodology_transition_preview';
export const HAMMOC_PROJECT_RELOCATION_LIST_TOOL = 'hammoc_project_relocation_list';
export const HAMMOC_PROJECT_METHODOLOGY_INSTALL_TOOL = 'hammoc_project_methodology_install';
export const HAMMOC_GROVESPEC_UPGRADE_TOOL = 'hammoc_grovespec_upgrade';
export const HAMMOC_WEAVEDOC_UPGRADE_TOOL = 'hammoc_weavedoc_upgrade';
export const HAMMOC_PROJECT_SETTINGS_UPDATE_TOOL = 'hammoc_project_settings_update';
export const HAMMOC_PROJECT_PERMISSION_SETTINGS_UPDATE_TOOL = 'hammoc_project_permission_settings_update';
export const HAMMOC_PROJECT_TRANSITION_TOOL = 'hammoc_project_methodology_transition';
export const HAMMOC_PROJECT_DELETE_TOOL = 'hammoc_project_delete';
export const HAMMOC_PROJECT_RELOCATION_BACKUP_DELETE_TOOL = 'hammoc_project_relocation_backup_delete';
// ISSUE-195: project archive
export const HAMMOC_PROJECT_ARCHIVE_PREVIEW_TOOL = 'hammoc_project_archive_preview';
export const HAMMOC_PROJECT_ARCHIVE_LIST_TOOL = 'hammoc_project_archive_list';
export const HAMMOC_PROJECT_ARCHIVE_TOOL = 'hammoc_project_archive';
export const HAMMOC_PROJECT_ARCHIVE_RESTORE_TOOL = 'hammoc_project_archive_restore';
export const HAMMOC_PROJECT_ARCHIVE_DELETE_TOOL = 'hammoc_project_archive_delete';

/** Bounds of what the project-admin tools return (hard constraint 8). */
export const PROJECT_ADMIN_TOOL_LIMITS = {
  /** Rows of any list (folders, commands, star commands, transition entries, relocations, archived paths). */
  listRows: 200,
  /** Characters of one command / star-command description. */
  descriptionChars: 300,
  /** Characters of the instructions preview. */
  previewChars: 20_000,
} as const;

/** Injectable dependencies (production defaults = the real modules, resolved at call time). */
export interface ProjectAdminToolDeps {
  /** Slug → ProjectInfo (projectService.resolveProjectInfo — the list's own producer). */
  resolveProjectBySlug(projectSlug: string): Promise<ProjectInfo | null>;
  /** Canonical casing of a slug (the project folder name — RU-05 #10). */
  canonicalProjectSlug(projectSlug: string): Promise<string | null>;
  validatePath(path: string): Promise<ValidatePathResponse>;
  /** No path = the drive roots / filesystem root view. */
  browseFolders(path: string | undefined): Promise<BrowseResponse>;
  listInstallableMethodologies(): Promise<MethodologyBundle[]>;
  getSettings(projectSlug: string): Promise<ProjectSettingsApiResponse>;
  /** The permission values the R3 judgment reads — the global ones strictly (RU-05.3 v2 #1). */
  getPermissionValues(projectSlug: string): Promise<ProjectPermissionValues>;
  /**
   * projectAdminService.applyProjectSettingsPatch — save, re-match, broadcast. With
   * `expectPermissionValues`, saved only while they still hold (else PERMISSION_CHANGED_MEANWHILE).
   */
  applySettingsPatch(projectSlug: string, patch: UpdateProjectSettingsRequest, expectPermissionValues?: ProjectPermissionValues): Promise<ProjectSettingsApiResponse>;
  buildInstructionsPreview(projectSlug: string, engine: 'claude' | 'codex'): Promise<ClaudeInstructionsPreview | CodexInstructionsPreview | null>;
  getCommands(projectSlug: string): Promise<CommandsResponse>;
  buildTransitionPreview(projectSlug: string, target: Methodology): Promise<MethodologyTransitionPreview>;
  transitionMethodology(projectSlug: string, target: Methodology, version: string | undefined, archivePaths: string[]): Promise<TransitionMethodologyResponse>;
  installMethodology(
    projectSlug: string,
    methodology: Methodology,
    version: string | undefined,
    force: boolean,
  ): Promise<{ project: ProjectInfo; methodology: Methodology; installedVersion: string }>;
  /** Story BS-52: move a GroveSpec project onto a newer bundled GroveSpec (a refusal is an answer). */
  upgradeGrovespec(projectSlug: string, version: string | undefined): Promise<GrovespecUpgradeResult>;
  /** Story BS-54: move a WeaveDoc project onto a newer bundled WeaveDoc, a schema-3 mine onto schema 4 (a refusal is an answer). */
  upgradeWeavedoc(projectSlug: string, version: string | undefined): Promise<WeavedocUpgradeResult>;
  /** Multi-device sync after an install / transition (best-effort). */
  broadcastSettings(projectSlug: string): Promise<void>;
  deleteProject(projectSlug: string, deleteFiles: boolean): Promise<DeleteProjectResult>;
  listRelocations(query: { state?: 'unfinished'; projectSlug?: string }): Promise<RelocationRecord[]>;
  forgetRelocationBackup(journalId: string): Promise<RelocationForgetResponse | { rejected: RelocationRejection; details?: unknown }>;
  methodologyArchiveRoot(projectSlug: string): string;
  /** ISSUE-195: project archive (projectArchiveService — refusals throw ProjectArchiveError). */
  previewArchive(projectSlug: string): Promise<ProjectArchivePreview>;
  archiveProject(projectSlug: string): Promise<ProjectArchiveResponse>;
  listArchives(): Promise<ProjectArchiveListResponse>;
  restoreArchive(archiveId: string): Promise<ProjectArchiveRestoreResponse>;
  deleteArchive(archiveId: string): Promise<{ archiveId: string; freedBytes: number }>;
  /** The server's English text for an i18n key (the REST messages, in English). */
  englishText(key: string, params?: Record<string, unknown>): string;
}

function defaultDeps(): ProjectAdminToolDeps {
  // Cyclic-import discipline: dereference bindings only when invoked.
  return {
    resolveProjectBySlug: (slug) => projectService.resolveProjectInfo(slug),
    canonicalProjectSlug: (slug) => projectService.canonicalProjectSlug(slug),
    validatePath: (p) => projectService.validatePath(p),
    browseFolders: (p) => (p === undefined ? systemBrowseService.listDriveRoots() : systemBrowseService.listDirectory(p)),
    listInstallableMethodologies: () => projectService.listInstallableMethodologies(),
    getSettings: (slug) => projectService.getProjectSettingsWithEffective(slug),
    getPermissionValues: (slug) => projectService.getProjectPermissionValues(slug),
    applySettingsPatch: (slug, patch, expectPermissionValues) => applyProjectSettingsPatch(slug, patch, { expectPermissionValues }),
    buildInstructionsPreview: (slug, engine) =>
      engine === 'claude' ? buildInstructionsPreview(slug, 'claude') : buildInstructionsPreview(slug, 'codex'),
    getCommands: (slug) => commandService.getCommandsWithStarCommands(slug),
    buildTransitionPreview: (slug, target) => projectService.buildTransitionPreview(slug, target),
    transitionMethodology: (slug, target, version, archivePaths) => projectService.transitionMethodology(slug, target, version, archivePaths),
    installMethodology: (slug, m, version, force) => projectService.installMethodologyForProject(slug, m, version, force),
    upgradeGrovespec: (slug, version) => grovespecUpgradeService.upgrade(slug, version),
    upgradeWeavedoc: (slug, version) => weavedocUpgradeService.upgrade(slug, version),
    broadcastSettings: (slug) => broadcastProjectSettings(slug),
    deleteProject: (slug, deleteFiles) => deleteProjectWithRecords(slug, deleteFiles),
    listRelocations: async (query) => (await getProjectRelocationService()).list(query),
    forgetRelocationBackup: async (journalId) => (await getProjectRelocationService()).forgetBackup(journalId),
    methodologyArchiveRoot: (slug) => resolveMethodologyArchiveRoot(slug),
    previewArchive: (slug) => previewArchive(slug),
    archiveProject: (slug) => archiveProject(slug),
    listArchives: () => listArchives(),
    restoreArchive: (id) => restoreArchive(id),
    deleteArchive: (id) => deleteArchive(id),
    englishText: (key, params) => i18next.getFixedT('en')(key, params),
  };
}

// ── helpers ──────────────────────────────────────────────────────────────────────────────

/** Why a GroveSpec upgrade changed nothing (or was undone), for an agent to act on. */
const UPGRADE_REFUSAL: Record<GrovespecUpgradeRefused['reason'], string> = {
  'not-installed': 'the project carries no readable .grovespec/VERSION',
  'up-to-date': 'no newer GroveSpec is bundled with this server',
  busy: 'something is live in the project — let it finish, then upgrade',
  'not-a-repository': 'the project folder is not in a git repository (each upgrade step is a commit)',
  'no-commit': 'the repository has no commit yet',
  staged: 'the index holds staged changes, which would ride along in the upgrade commits — commit or unstage them first',
  'dirty-runtime': 'the GroveSpec runtime or skills have uncommitted changes the upgrade would replace — commit or discard them first',
  files: 'the new runtime could not be put in place',
  migration: "GroveSpec's own migration refused — settle what it names with the installed runtime, then upgrade again",
  'dirty-records':
    "GroveSpec's own migration refused over uncommitted changes to files it moves — commit them or set them aside (git stash), then upgrade again",
  git: 'a git step failed',
};

function upgradeRefusalText(projectSlug: string, r: GrovespecUpgradeRefused): string {
  const at = r.step ? ` (grovespec migrate ${r.step})` : '';
  const head =
    r.rollback === 'failed'
      ? `The GroveSpec upgrade of project "${projectSlug}" stopped${at}: ${UPGRADE_REFUSAL[r.reason]}. Undoing what it had done FAILED — the upgrade started at ${r.start}; check the branch before anything else.`
      : `Nothing changed in project "${projectSlug}"${at}: ${UPGRADE_REFUSAL[r.reason]}.` +
        (r.rollback === 'done' ? ` The commits made before it were undone — the branch is back at ${r.start}${r.from ? ` and the project on GroveSpec ${r.from}` : ''}.` : '');
  return [head, ...r.lines.map((l) => `  ${l}`)].join('\n');
}

const WEAVEDOC_UPGRADE_REFUSAL: Record<WeavedocUpgradeRefused['reason'], string> = {
  'not-installed': 'it carries no readable .weavedoc/VERSION',
  'up-to-date': 'no newer WeaveDoc is bundled and the mine needs no move',
  'needs-bridge': 'the mine is schema 1 or 2 — it reaches schema 3 only through the pinned bridge runtimes, which this server does not carry',
  busy: 'something is live in it',
  'not-a-repository': 'the project folder is not in a git repository',
  'no-commit': 'the repository has no commit yet',
  staged: 'the index holds staged changes (they would ride along in the upgrade commits)',
  'dirty-runtime': 'the runtime or the skills it replaces have uncommitted changes',
  'dirty-mine': 'mine files migrate v4 rewrites have uncommitted changes',
  files: 'the new runtime could not be put in place (the old one was put back)',
  migration: "WeaveDoc's own migrate v4 refused — settle what it names with the installed runtime, then upgrade again",
  git: 'a git step failed',
};

function weavedocRefusalText(projectSlug: string, r: WeavedocUpgradeRefused): string {
  const head =
    r.rollback === 'failed'
      ? `The WeaveDoc upgrade of project "${projectSlug}" stopped: ${WEAVEDOC_UPGRADE_REFUSAL[r.reason]}. Undoing what it had done FAILED — the upgrade started at ${r.start}; check the branch before anything else.`
      : `Nothing changed in project "${projectSlug}": ${WEAVEDOC_UPGRADE_REFUSAL[r.reason]}.` +
        (r.rollback === 'done' ? ` The commits made before it were undone — the branch is back at ${r.start}${r.from ? ` and the project on WeaveDoc ${r.from}` : ''}.` : '');
  return [head, ...r.lines.map((l) => `  ${l}`)].join('\n');
}

function cut(text: string, max: number): { text: string; truncated: boolean } {
  return text.length <= max ? { text, truncated: false } : { text: `${text.slice(0, max)}…`, truncated: true };
}

function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type AdminScope =
  | { ok: true; projectSlug: string; projectPath: string; cross: boolean }
  | { ok: false; message: string };

/**
 * The project a call targets: `projectSlug` when given, else the calling session's project —
 * resolveTargetProject's convention. Services, broadcasts and the in-progress check get the
 * canonical slug (RU-05 #10 — the binding slug can differ in case from the project folder).
 * Only a project hammoc_project_list shows is a target (the representative's residence is not).
 */
async function resolveAdminProject(
  caller: McpSessionContext | undefined,
  deps: ProjectAdminToolDeps,
  argSlug: string | undefined,
  purpose: string,
): Promise<AdminScope> {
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

/** For a gate `target`: the project, or a defined refusal before the judgment. */
async function requireAdminProject(
  caller: McpSessionContext | undefined,
  deps: ProjectAdminToolDeps,
  argSlug: string | undefined,
  purpose: string,
) {
  const scope = await resolveAdminProject(caller, deps, argSlug, purpose);
  if (!scope.ok) throw new GradeTargetError(scope.message);
  return scope;
}

const projectSlugArg = z
  .string()
  .optional()
  .describe("Target project (default: the calling session's project). See hammoc_project_list.");

// ── settings fields ──────────────────────────────────────────────────────────────────────

/** General fields (R2): tool argument → PATCH key. null clears the override (the global value applies). */
const GENERAL_FIELDS = {
  hidden: 'hidden',
  pinned: 'pinned',
  model: 'modelOverride',
  effort: 'effortOverride',
  engineFallback: 'engineFallback',
  engineMode: 'engineModeOverride',
  codexModel: 'codexModelOverride',
  codexEffort: 'codexEffortOverride',
  codexServiceTier: 'codexServiceTierOverride',
  methodology: 'methodologyOverride',
  boardConfig: 'boardConfig',
  boardCardOrder: 'boardCardOrder',
  harnessOnboardingDismissed: 'harnessOnboardingDismissed',
} as const satisfies Record<string, keyof UpdateProjectSettingsRequest>;

/** Permission fields (R3): tool argument → PATCH key. */
const PERMISSION_FIELDS = {
  permissionMode: 'permissionModeOverride',
  codexApprovalPolicy: 'codexApprovalPolicyOverride',
  codexSandboxPolicy: 'codexSandboxPolicyOverride',
  defaultEngine: 'providerOverride',
  codexMaxAgentThreads: 'codexMaxAgentThreadsOverride',
  bmadLoopMax: 'bmadLoopMax',
  grovespecLoopMax: 'grovespecLoopMax',
} as const satisfies Record<string, keyof UpdateProjectSettingsRequest>;

type FieldMap = Readonly<Record<string, keyof UpdateProjectSettingsRequest>>;

function cardOrderCounts(order: Record<string, string[]> | undefined): Record<string, number> | null {
  return order ? Object.fromEntries(Object.entries(order).map(([column, ids]) => [column, ids.length])) : null;
}

/** The effective value a changed field now has (null = the engine's / Codex's own default). */
const EFFECTIVE_OF: Partial<Record<keyof UpdateProjectSettingsRequest, (s: ProjectSettingsApiResponse) => unknown>> = {
  hidden: (s) => s.hidden ?? false,
  pinned: (s) => s.pinned ?? false,
  modelOverride: (s) => s.effectiveModel,
  effortOverride: (s) => s.effectiveEffort ?? null,
  engineFallback: (s) => s.engineFallback ?? false,
  engineModeOverride: (s) => s.effectiveEngineMode,
  codexModelOverride: (s) => s.effectiveCodexModel ?? null,
  codexEffortOverride: (s) => s.effectiveCodexEffort ?? null,
  codexServiceTierOverride: (s) => s.effectiveCodexServiceTier ?? null,
  methodologyOverride: (s) => s.effectiveMethodology,
  boardConfig: (s) => s.boardConfig ?? null,
  boardCardOrder: (s) => cardOrderCounts(s.boardCardOrder),
  harnessOnboardingDismissed: (s) => s.harnessOnboardingDismissed ?? false,
  permissionModeOverride: (s) => s.effectivePermissionMode,
  codexApprovalPolicyOverride: (s) => s.effectiveCodexApprovalPolicy,
  codexSandboxPolicyOverride: (s) => s.effectiveCodexSandboxPolicy,
  providerOverride: (s) => s.effectiveProvider,
  codexMaxAgentThreadsOverride: (s) => s.effectiveCodexMaxAgentThreads ?? null,
  bmadLoopMax: (s) => s.bmadLoopMax ?? DEFAULT_METHODOLOGY_LOOP_MAX,
  grovespecLoopMax: (s) => s.grovespecLoopMax ?? DEFAULT_METHODOLOGY_LOOP_MAX,
};

/** The PATCH body a call's given fields make (undefined = not given). */
function patchOf(args: Record<string, unknown>, fields: FieldMap): { patch: UpdateProjectSettingsRequest; given: string[] } {
  const patch: Record<string, unknown> = {};
  const given: string[] = [];
  for (const [arg, key] of Object.entries(fields)) {
    if (args[arg] === undefined) continue;
    patch[key] = args[arg];
    given.push(arg);
  }
  return { patch: patch as UpdateProjectSettingsRequest, given };
}

export interface PermissionFieldArgs {
  permissionMode?: (typeof PROJECT_PERMISSION_MODES)[number] | null;
  codexApprovalPolicy?: (typeof CODEX_APPROVAL_POLICIES)[number] | null;
  codexSandboxPolicy?: (typeof CODEX_SANDBOX_POLICIES)[number] | null;
  defaultEngine?: (typeof ENGINE_PROVIDERS)[number] | null;
  codexMaxAgentThreads?: number | null;
  bmadLoopMax?: number | null;
  grovespecLoopMax?: number | null;
}

/**
 * What a permission-fields call changes, for the gate's R3 judgment: the permission mode alone
 * or the Codex approval / sandbox alone (one or both) against the project's effective values
 * now; anything else — the default engine, the numeric caps, null (clear the override), axes
 * mixed in one call — is `opaque` (Bypass only). No new judgment rule (SM decision 5).
 * Pinning, on an axis the project inherits now, the very value it inherits is `opaque` too
 * (RU-05.3 v2 #4): it narrows nothing today but stops the project following the global
 * setting — the mirror of `null`, which unpins.
 */
export function permissionChangeOf(args: PermissionFieldArgs, effective: ProjectPermissionValues): GradeChange {
  const given = (Object.keys(PERMISSION_FIELDS) as Array<keyof PermissionFieldArgs>).filter((k) => args[k] !== undefined);
  const has = (k: keyof PermissionFieldArgs) => given.includes(k);
  if (given.length === 1 && has('permissionMode') && args.permissionMode !== null) {
    if (!effective.permissionModeOverride && args.permissionMode === effective.effectivePermissionMode) return { kind: 'opaque' };
    return { kind: 'permission-mode', current: effective.effectivePermissionMode, next: args.permissionMode! };
  }
  const codexOnly = given.length > 0 && given.every((k) => k === 'codexApprovalPolicy' || k === 'codexSandboxPolicy');
  if (codexOnly && args.codexApprovalPolicy !== null && args.codexSandboxPolicy !== null) {
    const current = { approvalPolicy: effective.effectiveCodexApprovalPolicy, sandboxPolicy: effective.effectiveCodexSandboxPolicy };
    const pinsInherited =
      (effective.codexApprovalPolicyOverride === undefined && args.codexApprovalPolicy === current.approvalPolicy) ||
      (effective.codexSandboxPolicyOverride === undefined && args.codexSandboxPolicy === current.sandboxPolicy);
    if (pinsInherited) return { kind: 'opaque' };
    return {
      kind: 'codex-policy',
      current,
      next: {
        approvalPolicy: args.codexApprovalPolicy ?? current.approvalPolicy,
        sandboxPolicy: args.codexSandboxPolicy ?? current.sandboxPolicy,
      },
    };
  }
  return { kind: 'opaque' };
}

/**
 * RU-05.3 v2 #5: the permission values a narrowing judgment read, by call input (the gate hands
 * the same input object to the target and the handler — a confirmed card re-reads first). The
 * save is bound to them, so a change judged against values that moved meanwhile saves nothing.
 */
const judgedPermissionValues = new WeakMap<object, ProjectPermissionValues>();

function isProjectNotFound(err: unknown): boolean {
  return errCode(err) === 'PROJECT_NOT_FOUND';
}

const NOT_FOUND_AFTER = (slug: string) =>
  `Project "${slug}" could not be found any more (removed or moved meanwhile). List projects with hammoc_project_list.`;

// ── Registrar ────────────────────────────────────────────────────────────────────────────

/**
 * Register the Story 61.4 project-admin tools on an McpServer. Called per MCP session by
 * `hammocMcpService.buildServer()` (the bundle-guarded server — all fourteen are the
 * `project-admin` bundle's). `gateDeps` overrides the grade gate's deps in unit tests.
 */
export function registerProjectAdminTools(server: McpServer, deps: ProjectAdminToolDeps = defaultDeps(), gateDeps?: GradeGateDeps): void {
  const L = PROJECT_ADMIN_TOOL_LIMITS;

  // ── R1: hammoc_project_validate_path ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_PROJECT_VALIDATE_PATH_TOOL,
      grade: 'R1',
      title: 'Check a path for a new Hammoc project',
      description:
        'Check an absolute folder path as the New project dialog does before registering it: whether it exists, is a ' +
        'directory, is already a registered project (with its slug) and which methodology the folder already follows. ' +
        'A path that does not exist yet is fine — hammoc_project_register creates it. Reads folder state only.',
      inputSchema: { path: z.string().describe('Absolute folder path.') },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args) => {
      if (!args.path.trim()) return mcpToolError('`path` is empty — give an absolute folder path.');
      let result: ValidatePathResponse;
      try {
        result = await deps.validatePath(args.path);
      } catch (err) {
        return mcpToolError(`Could not check the path: ${errText(err)}`);
      }
      // The service carries the refusal as a reason code; told in English, each reason in its own
      // words as the screen tells it in the user's language (RU-09.1.1 v2 #79).
      const shown = result.errorCode ? { ...result, error: deps.englishText(PATH_REJECTION_I18N_KEY[result.errorCode], result.errorParams) } : result;
      return toolResult(
        result.isProject
          ? `"${args.path}" is already registered as project "${result.projectSlug}".`
          : result.valid
            ? `"${args.path}" can be registered with hammoc_project_register.`
            : `"${args.path}" cannot be registered as it is.`,
        { ...shown },
      );
    },
    gateDeps,
  );

  // ── R1: hammoc_project_browse_folders ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_PROJECT_BROWSE_FOLDERS_TOOL,
      grade: 'R1',
      title: 'Browse host folders for a new Hammoc project',
      description:
        "List the sub-folders of an absolute folder on the Hammoc host, as the New project dialog's folder picker does — " +
        'folder names only, never files or file contents. Omit `path` for the drive roots (Windows) or the filesystem ' +
        'root, and the home folder. Use it to find where a new project should live, then hammoc_project_validate_path / ' +
        'hammoc_project_register.',
      inputSchema: { path: z.string().optional().describe('Absolute folder to list (omit for the drive roots).') },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args) => {
      let res: BrowseResponse;
      try {
        res = await deps.browseFolders(args.path?.trim() ? args.path : undefined);
      } catch (err) {
        const code = errCode(err);
        const why =
          code === 'NOT_FOUND' ? 'the folder does not exist'
          : code === 'NOT_A_DIRECTORY' ? 'that path is not a folder'
          : code === 'PERMISSION_DENIED' ? 'permission denied'
          : code === 'INVALID_PATH' ? 'not a normalized absolute path'
          : errText(err);
        return mcpToolError(`Could not list "${args.path}": ${why}.`);
      }
      const entries = res.entries.slice(0, L.listRows);
      const truncated = res.entries.length > entries.length;
      return toolResult(
        `${entries.length} of ${res.entries.length} folder(s) in ${res.isDriveRoots ? 'the drive roots' : `"${res.path}"`}${truncated ? ' (cut)' : ''}.`,
        { path: res.path, parent: res.parent, home: res.home, isDriveRoots: res.isDriveRoots, entries, total: res.entries.length, truncated },
      );
    },
    gateDeps,
  );

  // ── R1: hammoc_project_methodology_options ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_PROJECT_METHODOLOGY_OPTIONS_TOOL,
      grade: 'R1',
      title: 'List methodologies Hammoc can install',
      description:
        'List every methodology this Hammoc server can install into a project (BMad, GroveSpec, WeaveDoc …) with its ' +
        'bundle versions, latest first — the choices of the New project dialog and the install / switch dialogs. Use the ' +
        'values with hammoc_project_register, hammoc_project_methodology_install and hammoc_project_methodology_transition.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async () => {
      let bundles: MethodologyBundle[];
      try {
        bundles = await deps.listInstallableMethodologies();
      } catch (err) {
        return mcpToolError(`Could not list the methodology bundles: ${errText(err)}`);
      }
      return toolResult(`${bundles.length} installable methodolog${bundles.length === 1 ? 'y' : 'ies'}.`, {
        methodologies: bundles.map((b) => ({ methodology: b.methodology, versions: b.versions, latest: b.versions[0] ?? null })),
      });
    },
    gateDeps,
  );

  // ── R1: hammoc_project_settings_read ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_PROJECT_SETTINGS_READ_TOOL,
      grade: 'R1',
      title: "Read a Hammoc project's settings",
      description:
        "Read a project's settings as the project settings screen shows them: the project's own override values " +
        '(…Override fields, hidden, pinned, board layout, loop caps), the effective values after the global defaults ' +
        '(effective… fields) and `_overrides` (which fields the project sets itself). Change general fields with ' +
        `${HAMMOC_PROJECT_SETTINGS_UPDATE_TOOL} and permission fields with ${HAMMOC_PROJECT_PERMISSION_SETTINGS_UPDATE_TOOL}.`,
      inputSchema: { projectSlug: projectSlugArg },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveAdminProject(caller, deps, args.projectSlug, 'reading project settings');
      if (!scope.ok) return mcpToolError(scope.message);
      let s: ProjectSettingsApiResponse;
      try {
        s = await deps.getSettings(scope.projectSlug);
      } catch (err) {
        return mcpToolError(isProjectNotFound(err) ? NOT_FOUND_AFTER(scope.projectSlug) : `Could not read the settings: ${errText(err)}`);
      }
      // Tool bundles are read by the 61.10 tool (ledger gap); the card order is shown as counts.
      const { effectiveHammocTools: _t, hammocToolCatalog: _c, hammocToolsOverride: _o, boardCardOrder, _overrides, ...rest } = s;
      return toolResult(`Settings of project "${scope.projectSlug}".`, {
        projectSlug: scope.projectSlug,
        settings: { ...rest, ...(boardCardOrder ? { boardCardOrder: cardOrderCounts(boardCardOrder) } : {}) },
        _overrides: _overrides.filter((f) => f !== 'hammocToolsOverride'),
        ...(scope.cross ? { notice: CROSS_PROJECT_NOTICE } : {}),
      });
    },
    gateDeps,
  );

  // ── R1: hammoc_project_instructions_preview ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_PROJECT_INSTRUCTIONS_PREVIEW_TOOL,
      grade: 'R1',
      title: "Preview a Hammoc project's system prompt / Codex instructions",
      description:
        "Show what a new conversation of a project is told, as the project settings screen's preview does: " +
        "`engine: 'claude'` = the Claude system prompt (with its engine mode), `engine: 'codex'` = the Codex developer " +
        'instructions — template variables filled in.',
      inputSchema: {
        engine: z.enum(['claude', 'codex']),
        projectSlug: projectSlugArg,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveAdminProject(caller, deps, args.projectSlug, 'previewing instructions');
      if (!scope.ok) return mcpToolError(scope.message);
      let preview: ClaudeInstructionsPreview | CodexInstructionsPreview | null;
      try {
        preview = await deps.buildInstructionsPreview(scope.projectSlug, args.engine);
      } catch (err) {
        return mcpToolError(`Could not assemble the ${args.engine} instructions: ${errText(err)}`);
      }
      if (!preview) return mcpToolError(NOT_FOUND_AFTER(scope.projectSlug));
      const text = cut(preview.resolved, L.previewChars);
      return toolResult(`${args.engine === 'claude' ? 'Claude system prompt' : 'Codex instructions'} of project "${scope.projectSlug}".`, {
        projectSlug: scope.projectSlug,
        engine: args.engine,
        ...('engineType' in preview ? { engineType: preview.engineType } : {}),
        isBmadProject: preview.isBmadProject,
        instructions: text.text,
        length: preview.resolved.length,
        truncated: text.truncated,
        ...(scope.cross ? { notice: CROSS_PROJECT_NOTICE } : {}),
      });
    },
    gateDeps,
  );

  // ── R1: hammoc_project_commands_list ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_PROJECT_COMMANDS_LIST_TOOL,
      grade: 'R1',
      title: "List a Hammoc project's slash commands and agents",
      description:
        "List the slash commands, agents and skills a conversation of a project can use — the chat input's command " +
        "palette — and, in a BMad project, each agent's `*` commands.",
      inputSchema: { projectSlug: projectSlugArg },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveAdminProject(caller, deps, args.projectSlug, 'listing commands');
      if (!scope.ok) return mcpToolError(scope.message);
      let res: CommandsResponse;
      try {
        res = await deps.getCommands(scope.projectSlug);
      } catch (err) {
        return mcpToolError(`Could not list the commands: ${errText(err)}`);
      }
      const commands = res.commands.slice(0, L.listRows).map((c) => {
        const d = c.description ? cut(c.description, L.descriptionChars).text : undefined;
        return { command: c.command, name: c.name, category: c.category, ...(c.scope ? { scope: c.scope } : {}), ...(d ? { description: d } : {}) };
      });
      let starBudget = L.listRows;
      let starTotal = 0;
      const starCommands: Record<string, Array<{ command: string; description: string }>> = {};
      for (const [agentId, list] of Object.entries(res.starCommands)) {
        starTotal += list.length;
        const shown = list.slice(0, Math.max(0, starBudget));
        starBudget -= shown.length;
        if (shown.length > 0) starCommands[agentId] = shown.map((s) => ({ command: s.command, description: cut(s.description, L.descriptionChars).text }));
      }
      const starShown = L.listRows - Math.max(0, starBudget);
      return toolResult(`${commands.length} of ${res.commands.length} command(s) in project "${scope.projectSlug}".`, {
        projectSlug: scope.projectSlug,
        commands,
        total: res.commands.length,
        truncated: res.commands.length > commands.length,
        starCommands,
        ...(starTotal > starShown ? { starCommandsTruncated: true, starCommandTotal: starTotal } : {}),
        ...(res.warnings?.length ? { warnings: res.warnings } : {}),
        ...(scope.cross ? { notice: CROSS_PROJECT_NOTICE } : {}),
      });
    },
    gateDeps,
  );

  // ── R1: hammoc_project_methodology_transition_preview ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_PROJECT_TRANSITION_PREVIEW_TOOL,
      grade: 'R1',
      title: "Preview switching a Hammoc project's methodology",
      description:
        "Preview a methodology switch as the switch dialog does: the project's active methodology, and every top-level " +
        "entry with whether the outgoing methodology owns it and its default — `archive` (moved out to the project's " +
        `methodology archive) or \`keep\`. \`target\` is "none" (archive only) or an installable methodology. Run the switch ` +
        `with ${HAMMOC_PROJECT_TRANSITION_TOOL}.`,
      inputSchema: {
        target: z.string().describe(`"none" or a methodology from ${HAMMOC_PROJECT_METHODOLOGY_OPTIONS_TOOL}.`),
        projectSlug: projectSlugArg,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      if (!isTransitionTarget(args.target)) {
        return mcpToolError(`"${args.target}" is not a methodology to switch to — use "none" or one from ${HAMMOC_PROJECT_METHODOLOGY_OPTIONS_TOOL}.`);
      }
      const scope = await resolveAdminProject(caller, deps, args.projectSlug, 'previewing a methodology switch');
      if (!scope.ok) return mcpToolError(scope.message);
      let preview: MethodologyTransitionPreview;
      try {
        preview = await deps.buildTransitionPreview(scope.projectSlug, args.target);
      } catch (err) {
        return transitionError(err, scope.projectSlug, args.target);
      }
      const entries = preview.entries.slice(0, L.listRows);
      return toolResult(
        `Switching project "${scope.projectSlug}" from ${preview.activeMethodology} to ${preview.targetMethodology}: ` +
          `${preview.entries.filter((e) => e.defaultAction === 'archive').length} entr(ies) archived by default.`,
        {
          projectSlug: scope.projectSlug,
          ...preview,
          entries,
          total: preview.entries.length,
          truncated: preview.entries.length > entries.length,
          ...(scope.cross ? { notice: CROSS_PROJECT_NOTICE } : {}),
        },
      );
    },
    gateDeps,
  );

  // ── R1: hammoc_project_relocation_list ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_PROJECT_RELOCATION_LIST_TOOL,
      grade: 'R1',
      title: 'List Hammoc project relocations',
      description:
        "List this server's project relocations (moves of a project folder by hammoc_project_relocate or the screen), " +
        'newest first, as the relocation history shows them: from / to paths, status, whether it can still be undone, and ' +
        "the size of its undo backup. `state: 'unfinished'` = only moves that did not finish; `projectSlug` = only that " +
        `project's last finished move. Free a finished move's backup with ${HAMMOC_PROJECT_RELOCATION_BACKUP_DELETE_TOOL}.`,
      inputSchema: {
        state: z.enum(['unfinished']).optional(),
        projectSlug: z.string().optional().describe("Only this project's last finished move."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args) => {
      let records: RelocationRecord[];
      try {
        records = await deps.listRelocations({
          ...(args.state ? { state: args.state } : {}),
          ...(args.projectSlug ? { projectSlug: args.projectSlug } : {}),
        });
      } catch (err) {
        return mcpToolError(`Could not read the relocation history: ${errText(err)}`);
      }
      const rows = records.slice(0, L.listRows);
      return toolResult(`${rows.length} of ${records.length} relocation(s).`, {
        relocations: rows,
        total: records.length,
        truncated: records.length > rows.length,
      });
    },
    gateDeps,
  );

  // ── R2: hammoc_project_methodology_install ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_PROJECT_METHODOLOGY_INSTALL_TOOL,
      grade: 'R2',
      title: 'Install a methodology into a Hammoc project',
      description:
        "Install a methodology bundle into an existing project, as the project card's install does: its files are " +
        'copied in (an existing file is never overwritten). A project that already follows a methodology is refused ' +
        `unless \`force: true\`; to switch from one methodology to another use ${HAMMOC_PROJECT_TRANSITION_TOOL}. ` +
        `\`version\` defaults to the latest (${HAMMOC_PROJECT_METHODOLOGY_OPTIONS_TOOL}).`,
      inputSchema: {
        methodology: z.string().describe(`A methodology from ${HAMMOC_PROJECT_METHODOLOGY_OPTIONS_TOOL} (e.g. "bmad").`),
        version: z.string().optional(),
        force: z.boolean().optional().describe('Install even if the project already follows a methodology.'),
        projectSlug: projectSlugArg,
      },
      annotations: { openWorldHint: false },
      target: async (input, caller) => ({
        projectSlugs: [(await requireAdminProject(caller, deps, input.projectSlug, 'installing a methodology')).projectSlug],
      }),
      screen: 'methodology-install',
    },
    async (args, caller) => {
      if (!isInstallableMethodology(args.methodology)) {
        return mcpToolError(`"${args.methodology}" is not an installable methodology — see ${HAMMOC_PROJECT_METHODOLOGY_OPTIONS_TOOL}.`);
      }
      const scope = await resolveAdminProject(caller, deps, args.projectSlug, 'installing a methodology');
      if (!scope.ok) return mcpToolError(scope.message);
      let result: Awaited<ReturnType<ProjectAdminToolDeps['installMethodology']>>;
      try {
        result = await deps.installMethodology(scope.projectSlug, args.methodology, args.version, args.force === true);
      } catch (err) {
        const code = errCode(err);
        if (code === 'ALREADY_INSTALLED') {
          return mcpToolError(
            `Nothing was installed: project "${scope.projectSlug}" already follows a methodology. Pass \`force: true\` to install ` +
              `on top (existing files are kept), or switch with ${HAMMOC_PROJECT_TRANSITION_TOOL}.`,
          );
        }
        if (code === 'METHODOLOGY_VERSION_CONFLICT') {
          return mcpToolError(
            `Nothing was installed: project "${scope.projectSlug}" already carries another ${args.methodology === 'weavedoc' ? 'WeaveDoc' : 'GroveSpec'} version. Existing files are ` +
              `never overwritten, so installing on top would leave a runtime made of two versions — upgrade it with ${args.methodology === 'weavedoc' ? HAMMOC_WEAVEDOC_UPGRADE_TOOL : HAMMOC_GROVESPEC_UPGRADE_TOOL} instead.`,
          );
        }
        if (code === 'NO_METHODOLOGY_VERSION') {
          return mcpToolError(
            `Nothing was installed: ${args.version ? `version "${args.version}" of ${args.methodology} is not available` : `no ${args.methodology} bundle is available on this server`} — see ${HAMMOC_PROJECT_METHODOLOGY_OPTIONS_TOOL}.`,
          );
        }
        if (code === 'METHODOLOGY_HOME_REFUSED') {
          return mcpToolError(
            `Nothing was installed: the project folder of "${scope.projectSlug}" is the user's home folder — a methodology there would put its commands and skills in the user scope every project of both engines reads. Register a folder inside the home instead.`,
          );
        }
        if (isProjectNotFound(err)) return mcpToolError(NOT_FOUND_AFTER(scope.projectSlug));
        return mcpToolError(`Methodology install failed${code ? ` (${code})` : ''}: ${errText(err)}`);
      }
      await deps.broadcastSettings(scope.projectSlug);
      log.info(`MCP project_methodology_install: project="${scope.projectSlug}", methodology=${result.methodology}@${result.installedVersion}`);
      return toolResult(`Installed ${result.methodology} ${result.installedVersion} into project "${scope.projectSlug}".`, {
        projectSlug: scope.projectSlug,
        methodology: result.methodology,
        installedVersion: result.installedVersion,
        projectMethodology: result.project.methodology,
      });
    },
    gateDeps,
  );

  // ── R2: hammoc_grovespec_upgrade (Story BS-52) ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_GROVESPEC_UPGRADE_TOOL,
      grade: 'R2',
      title: "Upgrade a project's GroveSpec",
      description:
        "Move a GroveSpec project onto a newer GroveSpec bundled with this server, as the dashboard's upgrade button does: " +
        'the runtime and the skills are replaced in one commit, and when the move crosses a format (0.x to 1.0) the bundled ' +
        "runtime's own `grovespec migrate changelog`, `issues`, `packages` and `specs` move the records, each in a commit of its own. " +
        'Nothing changes while something is in the way (a turn, queued chain item or script runner live in the project; staged ' +
        'changes; uncommitted edits to the runtime or skills), and a migration GroveSpec refuses (work of the old model still in ' +
        'flight, or uncommitted edits to files it moves) takes the branch back to where it started — the answer says why and what ' +
        'to settle first. ' +
        `\`version\` defaults to the newest bundled GroveSpec (${HAMMOC_PROJECT_METHODOLOGY_OPTIONS_TOOL}).`,
      inputSchema: {
        version: z.string().optional().describe('A bundled GroveSpec version newer than the installed one.'),
        projectSlug: projectSlugArg,
      },
      annotations: { openWorldHint: false },
      target: async (input, caller) => ({
        projectSlugs: [(await requireAdminProject(caller, deps, input.projectSlug, 'upgrading GroveSpec')).projectSlug],
      }),
      screen: 'grovespec-upgrade',
    },
    async (args, caller) => {
      const scope = await resolveAdminProject(caller, deps, args.projectSlug, 'upgrading GroveSpec');
      if (!scope.ok) return mcpToolError(scope.message);
      let result: GrovespecUpgradeResult;
      try {
        result = await deps.upgradeGrovespec(scope.projectSlug, args.version);
      } catch (err) {
        const code = errCode(err);
        if (code === 'NOT_GROVESPEC') return mcpToolError(`Nothing changed: project "${scope.projectSlug}" does not follow GroveSpec.`);
        if (code === 'NO_METHODOLOGY_VERSION') {
          return mcpToolError(`Nothing changed: GroveSpec ${args.version} is not bundled with this server — see ${HAMMOC_PROJECT_METHODOLOGY_OPTIONS_TOOL}.`);
        }
        if (isProjectNotFound(err)) return mcpToolError(NOT_FOUND_AFTER(scope.projectSlug));
        return mcpToolError(`GroveSpec upgrade failed${code ? ` (${code})` : ''}: ${errText(err)}`);
      }
      if (!result.upgraded) return mcpToolError(upgradeRefusalText(scope.projectSlug, result));
      log.info(`MCP grovespec_upgrade: project="${scope.projectSlug}", ${result.from} -> ${result.to}, ${result.commits.length} commit(s)`);
      return toolResult(
        `Upgraded GroveSpec ${result.from} -> ${result.to} in project "${scope.projectSlug}" — ${result.commits.length} commit(s), nothing pushed.`,
        { projectSlug: scope.projectSlug, from: result.from, to: result.to, commits: result.commits },
      );
    },
    gateDeps,
  );

  // ── R2: hammoc_weavedoc_upgrade (Story BS-54) ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_WEAVEDOC_UPGRADE_TOOL,
      grade: 'R2',
      title: "Upgrade a project's WeaveDoc",
      description:
        "Move a WeaveDoc project onto a newer WeaveDoc bundled with this server, as the dashboard's upgrade button does: " +
        'the runtime and the skills are replaced in one commit (the mine\'s config and contents are not touched), and when the ' +
        "mine is still schema 3 the bundled runtime's own `weavedoc migrate v4` moves it to schema 4 in a commit of its own " +
        '(structure only — its clean-up worklist then waits for weavedoc map). Nothing changes while something is in the way ' +
        '(a turn, queued chain item or script runner live in the project; staged changes; uncommitted edits to the runtime, the ' +
        'skills or the mine files the move rewrites), a blocker migrate v4 names (an unfinished truth apply or consecration, an ' +
        'open verify run) is answered before anything is written, and a move that fails after the swap takes the branch back ' +
        'to where it started — the answer says why and what to settle first. A schema-1/2 mine is refused: it needs the pinned ' +
        `bridge runtimes first. \`version\` defaults to the newest bundled WeaveDoc (${HAMMOC_PROJECT_METHODOLOGY_OPTIONS_TOOL}).`,
      inputSchema: {
        version: z.string().optional().describe('A bundled WeaveDoc version (newer than the installed one, or the same when the mine still needs migrate v4).'),
        projectSlug: projectSlugArg,
      },
      annotations: { openWorldHint: false },
      target: async (input, caller) => ({
        projectSlugs: [(await requireAdminProject(caller, deps, input.projectSlug, 'upgrading WeaveDoc')).projectSlug],
      }),
      screen: 'weavedoc-upgrade',
    },
    async (args, caller) => {
      const scope = await resolveAdminProject(caller, deps, args.projectSlug, 'upgrading WeaveDoc');
      if (!scope.ok) return mcpToolError(scope.message);
      let result: WeavedocUpgradeResult;
      try {
        result = await deps.upgradeWeavedoc(scope.projectSlug, args.version);
      } catch (err) {
        const code = errCode(err);
        if (code === 'NOT_WEAVEDOC') return mcpToolError(`Nothing changed: project "${scope.projectSlug}" does not follow WeaveDoc.`);
        if (code === 'NO_METHODOLOGY_VERSION') {
          return mcpToolError(`Nothing changed: WeaveDoc ${args.version} is not bundled with this server — see ${HAMMOC_PROJECT_METHODOLOGY_OPTIONS_TOOL}.`);
        }
        if (isProjectNotFound(err)) return mcpToolError(NOT_FOUND_AFTER(scope.projectSlug));
        return mcpToolError(`WeaveDoc upgrade failed${code ? ` (${code})` : ''}: ${errText(err)}`);
      }
      if (!result.upgraded) return mcpToolError(weavedocRefusalText(scope.projectSlug, result));
      log.info(`MCP weavedoc_upgrade: project="${scope.projectSlug}", ${result.from} -> ${result.to}${result.migrated ? ' (migrated)' : ''}, ${result.commits.length} commit(s)`);
      return toolResult(
        `Upgraded WeaveDoc ${result.from} -> ${result.to} in project "${scope.projectSlug}"${result.migrated ? ' and moved the mine to schema 4 (its clean-up worklist waits for weavedoc map)' : ''} — ${result.commits.length} commit(s), nothing pushed.`,
        { projectSlug: scope.projectSlug, from: result.from, to: result.to, migrated: result.migrated, commits: result.commits },
      );
    },
    gateDeps,
  );

  /** Shared body of the two settings tools: build → check (the REST check) → save + broadcast. */
  const updateSettings = async (
    tool: string,
    fields: FieldMap,
    args: Record<string, unknown> & { projectSlug?: string },
    caller: McpSessionContext | undefined,
    judged?: ProjectPermissionValues,
  ) => {
    const { patch, given } = patchOf(args, fields);
    if (given.length === 0) return mcpToolError(`Nothing to change — give at least one of ${Object.keys(fields).join(', ')}.`);
    const scope = await resolveAdminProject(caller, deps, args.projectSlug, 'changing project settings');
    if (!scope.ok) return mcpToolError(scope.message);
    const checked = validateProjectSettingsPatch(patch);
    if (!checked.ok) {
      return mcpToolError(`Nothing was changed: ${checked.text ?? deps.englishText(checked.i18nKey!, checked.params)}`);
    }
    let updated: ProjectSettingsApiResponse;
    try {
      updated = judged ? await deps.applySettingsPatch(scope.projectSlug, checked.patch, judged) : await deps.applySettingsPatch(scope.projectSlug, checked.patch);
    } catch (err) {
      if (errCode(err) === PERMISSION_CHANGED_MEANWHILE) {
        return mcpToolError(
          `Nothing was changed: the permission settings of project "${scope.projectSlug}" (or the global ones it follows) changed after this call was checked, so the change was judged against values that are gone. Read them again with ${HAMMOC_PROJECT_SETTINGS_READ_TOOL} and decide again.`,
        );
      }
      return mcpToolError(isProjectNotFound(err) ? NOT_FOUND_AFTER(scope.projectSlug) : `Could not save the settings: ${errText(err)}`);
    }
    log.info(`MCP ${tool.replace(/^hammoc_/, '')}: project="${scope.projectSlug}", fields=${given.join(',')}`);
    const changed = given.map((arg) => {
      const key = fields[arg];
      const value = args[arg];
      return {
        field: arg,
        ...(value === null ? { cleared: true } : typeof value === 'object' ? {} : { value }),
        effective: EFFECTIVE_OF[key]?.(updated) ?? null,
      };
    });
    return toolResult(`Updated ${given.join(', ')} of project "${scope.projectSlug}".`, { projectSlug: scope.projectSlug, changed });
  };

  // ── R2: hammoc_project_settings_update ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_PROJECT_SETTINGS_UPDATE_TOOL,
      grade: 'R2',
      title: "Change a Hammoc project's general settings",
      description:
        "Change a project's general settings as the project list and the project settings screen do: hide / pin it, the " +
        'Claude model and effort, the engine fallback switch, the Claude engine mode, the Codex model / effort / service ' +
        'tier, the forced methodology, the board layout and card order, the onboarding banner. Only the fields given ' +
        'change; `null` clears the project value (the global default applies again). Permission fields (permission mode, ' +
        `Codex approval / sandbox, default engine, caps) change with ${HAMMOC_PROJECT_PERMISSION_SETTINGS_UPDATE_TOOL}. ` +
        'Returns each changed field with its new effective value.',
      inputSchema: {
        hidden: z.boolean().optional().describe('Hide the project from the project list.'),
        pinned: z.boolean().optional().describe('Pin the project to the top of the project list.'),
        model: z.string().nullable().optional().describe('Claude model for new conversations ("" = the CLI default).'),
        effort: z.enum(THINKING_EFFORTS as unknown as [ThinkingEffort, ...ThinkingEffort[]]).nullable().optional().describe('Claude effort.'),
        engineFallback: z.boolean().nullable().optional().describe("Retry a person's failed turn on the other engine."),
        engineMode: z.enum(['sdk', 'cli']).nullable().optional().describe('Claude transmission mode.'),
        codexModel: z.string().nullable().optional(),
        codexEffort: z.string().nullable().optional(),
        codexServiceTier: z.string().nullable().optional(),
        methodology: z.string().nullable().optional().describe('Force the methodology the dashboard and board read ("none" allowed) — moves no file.'),
        boardConfig: z.record(z.string(), z.unknown()).nullable().optional().describe('Board columns ({ columns, badgeToColumn }).'),
        boardCardOrder: z.record(z.string(), z.array(z.string())).nullable().optional().describe('Card order per column id — merged per column (columns left out keep their order, [] clears one column, null clears all).'),
        harnessOnboardingDismissed: z.boolean().nullable().optional(),
        projectSlug: projectSlugArg,
      },
      annotations: { openWorldHint: false },
      target: async (input, caller) => ({
        projectSlugs: [(await requireAdminProject(caller, deps, input.projectSlug, 'changing project settings')).projectSlug],
      }),
      screen: 'project-settings',
    },
    (args, caller) => updateSettings(HAMMOC_PROJECT_SETTINGS_UPDATE_TOOL, GENERAL_FIELDS, args, caller),
    gateDeps,
  );

  // ── R3: hammoc_project_permission_settings_update ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_PROJECT_PERMISSION_SETTINGS_UPDATE_TOOL,
      grade: 'R3',
      title: "Change a Hammoc project's permission settings",
      description:
        "Change a project's permission-bearing settings: the permission mode of new conversations, the Codex approval " +
        'policy and sandbox, the default engine of new conversations, the Codex concurrent sub-agent limit and the ' +
        'dashboard loop caps. A change that NARROWS the permission mode, or the Codex approval / sandbox, against the ' +
        "project's effective value now is allowed from any non-read-only session; anything else (widening, pinning the " +
        'value the project now follows from the global setting, the default engine, the caps, `null` to clear, or several ' +
        'of these in one call) only from a Bypass session — a confirmation card asks a person from any other session — do not send it again while that card is open. ' +
        'Change one axis per call. Returns each changed field with its ' +
        'new effective value.',
      inputSchema: {
        permissionMode: z.enum(PROJECT_PERMISSION_MODES).nullable().optional(),
        codexApprovalPolicy: z.enum(CODEX_APPROVAL_POLICIES).nullable().optional(),
        codexSandboxPolicy: z.enum(CODEX_SANDBOX_POLICIES).nullable().optional(),
        defaultEngine: z.enum(ENGINE_PROVIDERS).nullable().optional().describe('Engine of new conversations.'),
        codexMaxAgentThreads: z.number().int().nullable().optional(),
        bmadLoopMax: z.number().int().nullable().optional(),
        grovespecLoopMax: z.number().int().nullable().optional(),
        projectSlug: projectSlugArg,
      },
      annotations: { openWorldHint: false },
      target: async (input, caller) => {
        const scope = await requireAdminProject(caller, deps, input.projectSlug, 'changing project permission settings');
        if (Object.keys(PERMISSION_FIELDS).every((k) => (input as Record<string, unknown>)[k] === undefined)) {
          throw new GradeTargetError(`Nothing to change — give one of ${Object.keys(PERMISSION_FIELDS).join(', ')}.`);
        }
        const values = await deps.getPermissionValues(scope.projectSlug);
        const change = permissionChangeOf(input, values);
        if (change.kind === 'opaque') judgedPermissionValues.delete(input);
        else judgedPermissionValues.set(input, values);
        return { projectSlugs: [scope.projectSlug], change };
      },
      screen: 'project-settings',
    },
    (args, caller) => updateSettings(HAMMOC_PROJECT_PERMISSION_SETTINGS_UPDATE_TOOL, PERMISSION_FIELDS, args, caller, judgedPermissionValues.get(args)),
    gateDeps,
  );

  // ── R5 · working tree: hammoc_project_methodology_transition ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_PROJECT_TRANSITION_TOOL,
      grade: 'R5',
      title: "Switch a Hammoc project's methodology",
      description:
        "Switch a project's methodology as the switch dialog does: the outgoing methodology's files move out of the " +
        "project into its methodology archive, then the target is restored from that archive or freshly installed " +
        '(`targetMethodology: "none"` = archive only). `archivePaths` = the project-relative paths to move — default: ' +
        `the entries ${HAMMOC_PROJECT_TRANSITION_PREVIEW_TOOL} marks \`archive\`. While another conversation or a ` +
        'script run is working in that project, a confirmation card asks a person — do not send it again while that card is open. `confirm` must restate the project slug exactly (the calling ' +
        "session's own project when `projectSlug` is omitted). Returns what moved and what was installed.",
      inputSchema: {
        targetMethodology: z.string().describe(`"none" or a methodology from ${HAMMOC_PROJECT_METHODOLOGY_OPTIONS_TOOL}.`),
        version: z.string().optional().describe('Version for a fresh install (default: the latest).'),
        archivePaths: z.array(z.string()).optional(),
        confirm: z.string().describe('The target project slug, exactly — confirms the switch.'),
        projectSlug: projectSlugArg,
      },
      annotations: { destructiveHint: true, openWorldHint: false },
      target: async (input, caller) => {
        const scope = await requireAdminProject(caller, deps, input.projectSlug, 'switching a methodology');
        return { projectSlugs: [scope.projectSlug], confirm: scope.projectSlug };
      },
      worktreeDestructive: true,
    },
    async (args, caller) => {
      if (!isTransitionTarget(args.targetMethodology)) {
        return mcpToolError(`"${args.targetMethodology}" is not a methodology to switch to — use "none" or one from ${HAMMOC_PROJECT_METHODOLOGY_OPTIONS_TOOL}.`);
      }
      const given = checkArchivePaths(args.archivePaths);
      if (!given) {
        return mcpToolError(
          'Nothing was moved: `archivePaths` must be project-relative paths — no absolute path, no `..`, not the project root itself.',
        );
      }
      const scope = await resolveAdminProject(caller, deps, args.projectSlug, 'switching a methodology');
      if (!scope.ok) return mcpToolError(scope.message);
      let archivePaths = given;
      if (args.archivePaths === undefined) {
        // The switch dialog's default selection: every entry the preview marks `archive`.
        try {
          const preview = await deps.buildTransitionPreview(scope.projectSlug, args.targetMethodology);
          archivePaths = preview.entries.filter((e) => e.defaultAction === 'archive').map((e) => e.relativePath);
        } catch (err) {
          return transitionError(err, scope.projectSlug, args.targetMethodology);
        }
      }
      let result: TransitionMethodologyResponse;
      try {
        result = await deps.transitionMethodology(scope.projectSlug, args.targetMethodology, args.version, archivePaths);
      } catch (err) {
        return transitionError(err, scope.projectSlug, args.targetMethodology, args.version);
      }
      await deps.broadcastSettings(scope.projectSlug);
      log.info(
        `MCP project_methodology_transition: project="${scope.projectSlug}", ${result.fromMethodology} → ${result.toMethodology}, archived=${result.archivedPaths.length}`,
      );
      const archived = result.archivedPaths.slice(0, L.listRows);
      return toolResult(
        `Switched project "${scope.projectSlug}" from ${result.fromMethodology} to ${result.toMethodology}: ` +
          `${result.archivedPaths.length} path(s) moved to the archive; ` +
          (result.toMethodology === 'none'
            ? 'nothing installed.'
            : result.restoredFromArchive
              ? `${result.toMethodology} restored from the archive.`
              : `${result.toMethodology} ${result.installedVersion ?? ''} installed.`),
        {
          projectSlug: scope.projectSlug,
          fromMethodology: result.fromMethodology,
          toMethodology: result.toMethodology,
          archiveDir: deps.methodologyArchiveRoot(scope.projectSlug),
          archivedPaths: archived,
          ...(result.archivedPaths.length > archived.length ? { archivedPathsTruncated: true, archivedPathCount: result.archivedPaths.length } : {}),
          restoredFromArchive: result.restoredFromArchive,
          installedVersion: result.installedVersion,
          projectMethodology: result.project.methodology,
        },
      );
    },
    gateDeps,
  );

  // ── R5 · working tree: hammoc_project_delete ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_PROJECT_DELETE_TOOL,
      grade: 'R5',
      title: 'Delete a Hammoc project',
      description:
        "Delete a project as the project list's delete does: its conversation records go, and with `deleteFiles: true` " +
        'its folder on disk too (then also its methodology archive). Its script-runner records go with it, its open ' +
        'terminals are closed and its conversations still answering are stopped. Cannot be ' +
        "undone. Refused for the calling session's own project (and a folder containing it or inside it). While another " +
        'conversation or a script run is working there, a confirmation card asks a person — do not send it again while that card is open (a live ' +
        'script run must still be stopped first). `confirm` must restate `projectSlug` exactly.',
      inputSchema: {
        projectSlug: z.string().describe('The project to delete (see hammoc_project_list).'),
        deleteFiles: z.boolean().optional().describe('Also delete the project folder on disk (default false).'),
        confirm: z.string().describe('The project slug again, exactly — confirms the deletion.'),
      },
      annotations: { destructiveHint: true, openWorldHint: false },
      target: async (input, caller) => {
        const scope = await requireAdminProject(caller, deps, input.projectSlug, 'deleting a project');
        // Not-your-own-project is judged on the real folder (fail-closed when it is unknown).
        if (!scope.projectPath) {
          throw new GradeTargetError(
            `Refused: the folder of project "${scope.projectSlug}" could not be found, so Hammoc cannot check that it is not the calling session's own project — nothing was deleted. ` +
              `Check the project with hammoc_project_list (a moved folder shows in ${HAMMOC_PROJECT_RELOCATION_LIST_TOOL}), or ask a person to delete it from the project card's ⋮ menu (Delete) in the project list.`,
          );
        }
        return { projectSlugs: [scope.projectSlug], projectPaths: [scope.projectPath], confirm: scope.projectSlug };
      },
      worktreeDestructive: true,
      refusedWhileRunsLive: true,
    },
    async (args, caller) => {
      const scope = await resolveAdminProject(caller, deps, args.projectSlug, 'deleting a project');
      if (!scope.ok) return mcpToolError(scope.message);
      const deleteFiles = args.deleteFiles === true;
      let result: DeleteProjectResult;
      try {
        result = await deps.deleteProject(scope.projectSlug, deleteFiles);
      } catch (err) {
        return mcpToolError(`Project delete failed: ${errText(err)}`);
      }
      if (!result.ok) {
        return mcpToolError(
          result.reason === 'runner-active'
            ? `Nothing was deleted: a script run is still live in project "${scope.projectSlug}". Stop it (hammoc_runner_stop) or wait for it, then call again.`
            : result.reason === 'self-protected'
              ? `Nothing was deleted: the folder of project "${scope.projectSlug}" holds ${result.protectedPath}, which Hammoc runs from or keeps its data in, so its files cannot be deleted from Hammoc. Delete with deleteFiles false to only remove it from the list, or tell the person.`
              : NOT_FOUND_AFTER(scope.projectSlug),
        );
      }
      const r = result.removed;
      log.info(`MCP project_delete: project="${scope.projectSlug}", deleteFiles=${deleteFiles}, filesDeleted=${r.projectFilesDeleted}`);
      const remaining: string[] = [];
      if (deleteFiles && !r.projectFilesDeleted) remaining.push(`the project folder (${r.projectFilesError ?? 'not deleted'})`);
      if (deleteFiles && r.projectFilesDeleted && !r.methodologyArchiveRemoved) remaining.push('the methodology archive');
      if (result.runnerRecords !== 'deleted') remaining.push(`the script-runner records (${result.runnerRecords})`);
      const ended: string[] = [];
      if (result.stoppedTurns > 0) ended.push(`stopped ${result.stoppedTurns} conversation turn(s) still answering`);
      if (result.closedTerminals > 0) ended.push(`closed ${result.closedTerminals} open terminal(s)`);
      return toolResult(
        `Deleted project "${scope.projectSlug}": its conversation records${r.projectFilesDeleted ? ', its folder' : ''}` +
          `${r.methodologyArchiveRemoved ? ', its methodology archive' : ''}${result.runnerRecords === 'deleted' ? ' and its script-runner records' : ''}.` +
          (ended.length > 0 ? ` First ${ended.join(' and ')}.` : '') +
          (remaining.length > 0 ? ` Left in place: ${remaining.join('; ')}.` : ''),
        {
          projectSlug: scope.projectSlug,
          deleted: {
            sessionDataDir: r.sessionDataDir,
            ...(r.projectFilesDeleted ? { projectFolder: r.projectPath } : {}),
            methodologyArchive: r.methodologyArchiveRemoved,
            runnerRecords: result.runnerRecords === 'deleted',
          },
          ...(result.stoppedTurns > 0 ? { stoppedTurns: result.stoppedTurns } : {}),
          ...(result.closedTerminals > 0 ? { closedTerminals: result.closedTerminals } : {}),
          ...(remaining.length > 0 ? { remaining } : {}),
        },
      );
    },
    gateDeps,
  );

  // ── R5: hammoc_project_relocation_backup_delete ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_PROJECT_RELOCATION_BACKUP_DELETE_TOOL,
      grade: 'R5',
      title: "Delete a Hammoc project relocation's undo backup",
      description:
        "Delete the undo backup of a FINISHED project relocation (it lives in the relocation tool's journal in the home " +
        'folder, not in any project) to free its space, as the relocation history does — after this the move can no ' +
        `longer be undone. \`journalId\` comes from ${HAMMOC_PROJECT_RELOCATION_LIST_TOOL}. A Codex session needs the ` +
        'danger-full-access sandbox. `confirm` must restate `journalId` exactly.',
      inputSchema: {
        journalId: z.string().describe(`Relocation journal id (${HAMMOC_PROJECT_RELOCATION_LIST_TOOL}).`),
        confirm: z.string().describe('The journal id again, exactly — confirms the deletion.'),
      },
      annotations: { destructiveHint: true, openWorldHint: false },
      target: (input) => ({ global: true, confirm: input.journalId }),
      screen: 'relocation-backup',
    },
    async (args) => {
      let result: Awaited<ReturnType<ProjectAdminToolDeps['forgetRelocationBackup']>>;
      try {
        result = await deps.forgetRelocationBackup(args.journalId);
      } catch (err) {
        return mcpToolError(`Could not delete the backup: ${errText(err)}`);
      }
      if ('rejected' in result) {
        const why =
          result.rejected === 'not-found' ? `there is no relocation "${args.journalId}" (see ${HAMMOC_PROJECT_RELOCATION_LIST_TOOL})`
          : result.rejected === 'blocked' ? 'that relocation is still running — wait for it to finish'
          : result.rejected === 'not-undoable'
            ? `that move has no undo backup left to delete (it was already deleted, or the move did not finish) — check it with ${HAMMOC_PROJECT_RELOCATION_LIST_TOOL}`
            : `the relocation tool refused (${result.rejected}) — check the move with ${HAMMOC_PROJECT_RELOCATION_LIST_TOOL}`;
        return mcpToolError(`Nothing was deleted: ${why}.`);
      }
      log.info(`MCP project_relocation_backup_delete: journal=${args.journalId}, freed=${result.freedBytes}`);
      return toolResult(`Deleted the undo backup of relocation ${result.journalId} — freed ${result.freedBytes} byte(s); it can no longer be undone.`, {
        journalId: result.journalId,
        freedBytes: result.freedBytes,
      });
    },
    gateDeps,
  );
  // ── ISSUE-195: project archive ──
  const archiveErrorText = (err: unknown): string =>
    err instanceof ProjectArchiveError ? deps.englishText(`projectArchive.error.${err.code}`, { path: err.path ?? '' }) : errText(err);
  const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

  // ── R1: hammoc_project_archive_preview ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_PROJECT_ARCHIVE_PREVIEW_TOOL,
      grade: 'R1',
      title: 'Preview archiving a Hammoc project',
      description:
        `What ${HAMMOC_PROJECT_ARCHIVE_TOOL} would take, as the project card's Archive dialog shows it: the bytes and files of the ` +
        'project folder that go in, the rebuildable folders left out (dependency installs, build output, caches), the Claude / ' +
        'Codex conversations and runner records that go in, the reservations that end, the conversations still answering ' +
        '(stopped first), and why it cannot be archived now if so. Reads only.',
      inputSchema: { projectSlug: projectSlugArg },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args, caller) => {
      const scope = await resolveAdminProject(caller, deps, args.projectSlug, 'previewing an archive');
      if (!scope.ok) return mcpToolError(scope.message);
      let p: ProjectArchivePreview;
      try {
        p = await deps.previewArchive(scope.projectSlug);
      } catch (err) {
        return mcpToolError(`Could not check the project: ${archiveErrorText(err)}`);
      }
      const blocked = p.blocked ? ` It cannot be archived now: ${deps.englishText(`projectArchive.error.${p.blocked.code}`, { path: p.blocked.path ?? '' })}` : '';
      return toolResult(
        `Archiving "${p.projectSlug}" (${p.projectPath}) would pack ${p.projectFiles} file(s) of the folder (${mb(p.projectBytes)}), ` +
          `${p.claudeSessions} Claude and ${p.codexSessions} Codex conversation(s) (${mb(p.recordBytes)}) and the runner records (${mb(p.runnerRecordBytes)}) ` +
          `into one file in Hammoc's data folder, then remove the originals; left out (rebuildable): ${p.excluded.length} folder(s), ${mb(p.excludedBytes)}.` +
          (p.activeSchedules > 0 ? ` ${p.activeSchedules} reservation(s) end with it.` : '') +
          (p.answeringConversations > 0 ? ` ${p.answeringConversations} conversation(s) still answering are stopped first.` : '') +
          blocked,
        { ...p, excluded: p.excluded.slice(0, L.listRows) },
      );
    },
    gateDeps,
  );

  // ── R1: hammoc_project_archive_list ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_PROJECT_ARCHIVE_LIST_TOOL,
      grade: 'R1',
      title: 'List archived Hammoc projects',
      description:
        "The archived projects, newest first, as the project list's Archived projects dialog shows them: archive id, name, the folder it " +
        `goes back to, when it was archived, its compressed and original size and its conversations. Restore one with ${HAMMOC_PROJECT_ARCHIVE_RESTORE_TOOL}.`,
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async () => {
      let r: ProjectArchiveListResponse;
      try {
        r = await deps.listArchives();
      } catch (err) {
        return mcpToolError(`Could not read the archive list: ${archiveErrorText(err)}`);
      }
      const shown = r.archives.slice(0, L.listRows);
      return toolResult(
        r.archives.length === 0 ? 'No archived projects.' : `${r.archives.length} archived project(s), newest first.`,
        { archiveDir: r.archiveDir, archives: shown, ...(r.archives.length > shown.length ? { truncated: true, total: r.archives.length } : {}) },
      );
    },
    gateDeps,
  );

  // ── R5 · working tree: hammoc_project_archive ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_PROJECT_ARCHIVE_TOOL,
      grade: 'R5',
      title: 'Archive a Hammoc project',
      description:
        "Archive a project as the project card's Archive does: its folder (minus rebuildable folders), its Claude and Codex " +
        "conversation records and its runner records go into one compressed file in Hammoc's data folder; once that file has " +
        'been read back and matches, the originals are removed and the project leaves the list. Its reservations end, its ' +
        `terminals are closed and its conversations still answering are stopped. ${HAMMOC_PROJECT_ARCHIVE_RESTORE_TOOL} puts it back. ` +
        `Check it first with ${HAMMOC_PROJECT_ARCHIVE_PREVIEW_TOOL}. Refused for the calling session's own project (and a folder ` +
        'containing it or inside it). While another conversation or a script run is working there, a confirmation card asks a ' +
        'person — do not send it again while that card is open (a live script run must still be stopped first). `confirm` must ' +
        'restate `projectSlug` exactly.',
      inputSchema: {
        projectSlug: z.string().describe('The project to archive (see hammoc_project_list).'),
        confirm: z.string().describe('The project slug again, exactly — confirms the archive.'),
      },
      annotations: { destructiveHint: true, openWorldHint: false },
      target: async (input, caller) => {
        const scope = await requireAdminProject(caller, deps, input.projectSlug, 'archiving a project');
        return { projectSlugs: [scope.projectSlug], projectPaths: [scope.projectPath], confirm: scope.projectSlug };
      },
      worktreeDestructive: true,
      refusedWhileRunsLive: true,
    },
    async (args, caller) => {
      const scope = await resolveAdminProject(caller, deps, args.projectSlug, 'archiving a project');
      if (!scope.ok) return mcpToolError(scope.message);
      let r: ProjectArchiveResponse;
      try {
        r = await deps.archiveProject(scope.projectSlug);
      } catch (err) {
        return mcpToolError(`The project was not archived: ${archiveErrorText(err)}`);
      }
      log.info(`MCP project_archive: project="${scope.projectSlug}", archive=${r.archive.archiveId}`);
      const ended: string[] = [];
      if (r.stoppedTurns > 0) ended.push(`stopped ${r.stoppedTurns} conversation turn(s) still answering`);
      if (r.closedTerminals > 0) ended.push(`closed ${r.closedTerminals} open terminal(s)`);
      if (r.cancelledSchedules > 0) ended.push(`ended ${r.cancelledSchedules} reservation(s)`);
      return toolResult(
        `Archived project "${scope.projectSlug}" as ${r.archive.archiveId} (${mb(r.archive.originalBytes)} → ${mb(r.archive.archiveBytes)}); ` +
          'the originals were removed and the project left the list.' +
          (ended.length > 0 ? ` First ${ended.join(', ')}.` : '') +
          (r.left ? ` Left on disk (it is in the archive, removal failed): ${r.left.join('; ')}.` : ''),
        { ...r },
      );
    },
    gateDeps,
  );

  // ── R2: hammoc_project_archive_restore ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_PROJECT_ARCHIVE_RESTORE_TOOL,
      grade: 'R2',
      title: 'Restore an archived Hammoc project',
      description:
        "Restore an archived project as the Archived projects dialog's Restore does: every file goes back where it was (the project folder, " +
        'its conversation records, its runner records), the project is on the list again and the archive file is removed. ' +
        'Nothing is written over — refused when anything is already at one of those places. Writes into the engines\' ' +
        `record folders, so a Codex session needs the danger-full-access sandbox. \`archiveId\` comes from ${HAMMOC_PROJECT_ARCHIVE_LIST_TOOL}.`,
      inputSchema: { archiveId: z.string().describe(`Archive id (${HAMMOC_PROJECT_ARCHIVE_LIST_TOOL}).`) },
      annotations: { destructiveHint: false, openWorldHint: false },
      target: () => ({ global: true }),
      screen: 'project-archives',
    },
    async (args) => {
      let r: ProjectArchiveRestoreResponse;
      try {
        r = await deps.restoreArchive(args.archiveId);
      } catch (err) {
        return mcpToolError(`The archive was not restored: ${archiveErrorText(err)}`);
      }
      log.info(`MCP project_archive_restore: archive=${args.archiveId}, project="${r.projectSlug}"`);
      return toolResult(`Restored project "${r.projectSlug}" to ${r.projectPath} (${r.restoredFiles} file(s)); the archive was removed.`, { ...r });
    },
    gateDeps,
  );

  // ── R5: hammoc_project_archive_delete ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_PROJECT_ARCHIVE_DELETE_TOOL,
      grade: 'R5',
      title: 'Delete a Hammoc project archive',
      description:
        "Delete an archive for good, as the Archived projects dialog's Delete does, to free its space — the project it holds can no longer be " +
        `restored. \`archiveId\` comes from ${HAMMOC_PROJECT_ARCHIVE_LIST_TOOL}. A Codex session needs the danger-full-access sandbox. ` +
        '`confirm` must restate `archiveId` exactly.',
      inputSchema: {
        archiveId: z.string().describe(`Archive id (${HAMMOC_PROJECT_ARCHIVE_LIST_TOOL}).`),
        confirm: z.string().describe('The archive id again, exactly — confirms the deletion.'),
      },
      annotations: { destructiveHint: true, openWorldHint: false },
      target: (input) => ({ global: true, confirm: input.archiveId }),
      screen: 'project-archives',
    },
    async (args) => {
      let r: { archiveId: string; freedBytes: number };
      try {
        r = await deps.deleteArchive(args.archiveId);
      } catch (err) {
        return mcpToolError(`Nothing was deleted: ${archiveErrorText(err)}`);
      }
      log.info(`MCP project_archive_delete: archive=${r.archiveId}, freed=${r.freedBytes}`);
      return toolResult(`Deleted archive ${r.archiveId} — freed ${mb(r.freedBytes)}; it can no longer be restored.`, { ...r });
    },
    gateDeps,
  );

}

/** A methodology preview / transition service failure as a defined tool error. */
function transitionError(err: unknown, slug: string, target: string, version?: string) {
  const code = errCode(err);
  if (code === 'NO_ACTIVE_METHODOLOGY') return mcpToolError(`Project "${slug}" follows no methodology now, and the target is "none" — nothing to switch.`);
  if (code === 'INVALID_TRANSITION_TARGET') return mcpToolError(`Project "${slug}" already follows ${target} — pick another target.`);
  if (code === 'NO_METHODOLOGY_VERSION') {
    return mcpToolError(
      `Nothing was changed: ${version ? `version "${version}" of ${target} is not available` : `no ${target} bundle is available on this server`} — see ${HAMMOC_PROJECT_METHODOLOGY_OPTIONS_TOOL}.`,
    );
  }
  if (code === 'METHODOLOGY_HOME_REFUSED') {
    return mcpToolError(
      `Nothing was changed: the project folder of "${slug}" is the user's home folder — a methodology there would put its commands and skills in the user scope every project of both engines reads. Only a switch to "none" (archiving the current one away) is allowed there.`,
    );
  }
  if (code === 'PROJECT_NOT_FOUND') return mcpToolError(NOT_FOUND_AFTER(slug));
  if (code === 'ARCHIVE_MOVE_FAILED') {
    return mcpToolError(`The switch stopped while moving files to the archive (${errText(err)}). Files already moved stay in the archive; check with ${HAMMOC_PROJECT_TRANSITION_PREVIEW_TOOL}.`);
  }
  return mcpToolError(`Methodology switch failed${code ? ` (${code})` : ''}: ${errText(err)}`);
}
