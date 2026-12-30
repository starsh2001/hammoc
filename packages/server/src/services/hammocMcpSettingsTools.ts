/**
 * Story 61.9: Hammoc MCP global-settings tools — what a person does in the settings screen's
 * global sections, as tools: read the global preferences (with the Telegram / Web Push
 * views), read the global system-prompt / Codex-instructions templates, change the ordinary
 * fields, change the permission-bearing fields, set the Claude CLI executable path, switch
 * notifications on / off, and send a test notification.
 *
 * Every tool registers through the grade gate (registerGradedTool — Story 61.1) and acts on a
 * global target (no project): R2 and above need a Codex caller's danger-full-access sandbox.
 * The preference fields split by grade (SM decision 3) — the ordinary fields (R2), the
 * permission fields (R3, judged against the global effective value now) and the CLI path
 * (R4) — and each tool's input schema holds only its own allow-listed fields: the REST PATCH
 * merges any key, and no tool inherits that. Saving goes through the route's own function
 * (preferencesApplyService.applyPreferencesPatch) so every after-step and the broadcast run.
 * Where alerts go (bot token, chat ID, link base URL) is not here — the person's (decision 3).
 *
 * Deps are injectable so unit tests cover every handler judgment with fakes; production defaults
 * dereference service bindings ONLY inside function bodies (40.3/40.4 cyclic-import discipline).
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  CLI_ENGINE_MODE_BLOCKED,
  CODEX_APPROVAL_POLICIES,
  CODEX_MAX_AGENT_THREADS_RANGE,
  CODEX_POLICY_LATEST,
  CODEX_SANDBOX_POLICIES,
  CHAIN_MAX_ITEMS_MAX,
  CHAIN_MAX_ITEMS_MIN,
  CLAUDE_TURN_LIMITS,
  DISK_SPACE_GB_MAX,
  LARGE_FILE_THRESHOLD_MB_MAX,
  ENGINE_PROVIDERS,
  SUPPORTED_LANGUAGES,
  ASSISTANT_NAME_MAX_LENGTH,
  THEME_PRESETS,
  THINKING_EFFORTS,
  resolveChainMaxItems,
  resolveSessionPermissionMemory,
  type PermissionMode,
  type TelegramSettingsApiResponse,
  type HamiBubbleKind,
  type HammocScreenPlace,
  type ThinkingEffort,
  type UpdateTelegramSettingsRequest,
  type UserPreferences,
  type WebPushSettingsApiResponse,
} from '@hammoc/shared';
import { mcpToolError, toolResult } from '../utils/mcpToolPolicy.js';
import type { GradeChange } from '../utils/mcpGradePolicy.js';
import { GradeTargetError, registerGradedTool, type GradeGateDeps } from './hammocMcpGradeGate.js';
import {
  applyPreferencesPatch,
  applyTelegramSettingsUpdate,
  buildGlobalInstructionsTemplate,
  preferencesOverrides,
  readPreferencesView,
  readWebPushSettings,
  setWebPushEnabled,
  type ClaudeInstructionsTemplate,
  type CodexInstructionsTemplate,
} from './preferencesApplyService.js';
import { preferencesService } from './preferencesService.js';
import { resolveGlobalCodexPolicy, resolveGlobalPermissionMode } from './projectService.js';
import { notificationService } from './notificationService.js';
import { webPushService } from './webPushService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('hammocMcpSettings');

export const HAMMOC_SETTINGS_READ_TOOL = 'hammoc_settings_read';
export const HAMMOC_SETTINGS_INSTRUCTIONS_TEMPLATE_TOOL = 'hammoc_settings_instructions_template';
export const HAMMOC_SETTINGS_UPDATE_TOOL = 'hammoc_settings_update';
export const HAMMOC_SETTINGS_PERMISSION_UPDATE_TOOL = 'hammoc_settings_permission_update';
export const HAMMOC_SETTINGS_CLI_PATH_TOOL = 'hammoc_settings_cli_path';
export const HAMMOC_NOTIFICATION_SETTINGS_UPDATE_TOOL = 'hammoc_notification_settings_update';
export const HAMMOC_NOTIFICATION_TEST_TOOL = 'hammoc_notification_test';

/** Bounds of what the settings tools return (hard constraint 8). */
export const SETTINGS_TOOL_LIMITS = {
  /** Characters of one long text field (a user prompt area, one fixed template section). */
  textChars: 20_000,
  /** Characters of a service error relayed to the model. */
  errorChars: 500,
} as const;

/**
 * RU-05.3 v2 #10 (verify5): while theme sync is off (the default) each browser keeps its own theme
 * and ignores the server's, so the server cannot know what any screen shows. Both the read and the
 * update tool say so whenever they return or save the server's theme values.
 */
const THEME_SYNC_OFF_NOTICE =
  "Theme sync is off, so each device keeps its own theme and the server cannot tell which theme any screen shows; the saved theme, themePresetLight and themePresetDark apply only once themeSyncEnabled is on.";

/**
 * Story 64.3 (SM decision 7): the field shows only while CLI-mode conversations can be reached
 * (ISSUE-132 hides it) — no screen place is named while it is hidden, so neither a card nor a
 * refusal points at it. The value is still read (the login PTY), so a card's approval sets it.
 */
const CLI_SCREEN: HammocScreenPlace | undefined = CLI_ENGINE_MODE_BLOCKED ? undefined : 'cli-path';

/** Injectable dependencies (production defaults = the real modules, resolved at call time). */
export interface SettingsToolDeps {
  /** The screen's preferences view (GET /api/preferences — no bot token, `_overrides`). */
  readPreferencesView(): Promise<UserPreferences & { _overrides: string[] }>;
  /**
   * The stored preferences the R3 judgment reads the global value from — a strict read: a
   * transient read failure throws (the call is refused) instead of answering the defaults
   * (RU-05.3 v2 #1).
   */
  readPreferences(): Promise<UserPreferences>;
  /** Fields an environment variable overrides now. */
  overrides(): string[];
  /** `expect` runs under the save's lock on the values it merges into; a throw saves nothing. */
  applyPatch(patch: Partial<UserPreferences>, expect?: (existing: UserPreferences) => void): Promise<UserPreferences>;
  readTelegram(): Promise<TelegramSettingsApiResponse>;
  updateTelegram(update: UpdateTelegramSettingsRequest): Promise<TelegramSettingsApiResponse>;
  readWebPush(): Promise<WebPushSettingsApiResponse>;
  setWebPushEnabled(enabled: boolean): Promise<WebPushSettingsApiResponse>;
  instructionsTemplate(engine: 'claude' | 'codex'): Promise<ClaudeInstructionsTemplate | CodexInstructionsTemplate>;
  sendTelegramTest(): Promise<{ success: boolean; error?: string }>;
  sendWebPushTest(): Promise<{ success: boolean; error?: string }>;
}

function defaultDeps(): SettingsToolDeps {
  // Cyclic-import discipline: dereference bindings only when invoked.
  return {
    readPreferencesView: () => readPreferencesView(),
    readPreferences: () => preferencesService.readPreferencesStrict(),
    overrides: () => preferencesOverrides(),
    applyPatch: (patch, expect) => applyPreferencesPatch(patch, { expect }),
    readTelegram: () => preferencesService.getTelegramSettings(),
    updateTelegram: (update) => applyTelegramSettingsUpdate(update),
    readWebPush: () => readWebPushSettings(),
    setWebPushEnabled: (enabled) => setWebPushEnabled(enabled),
    instructionsTemplate: (engine) => (engine === 'claude' ? buildGlobalInstructionsTemplate('claude') : buildGlobalInstructionsTemplate('codex')),
    // The saved destination only — never the screen's unsaved-value overrides (SM decision 4).
    sendTelegramTest: () => notificationService.sendTest(),
    sendWebPushTest: () => webPushService.sendTest(),
  };
}

// ── helpers ──────────────────────────────────────────────────────────────────────────────

function cut(text: string, max: number): { text: string; truncated: boolean } {
  return text.length <= max ? { text, truncated: false } : { text: `${text.slice(0, max)}…`, truncated: true };
}

function errText(err: unknown): string {
  return cut(err instanceof Error ? err.message : String(err), SETTINGS_TOOL_LIMITS.errorChars).text;
}

const presetIds = (mode: 'light' | 'dark') => THEME_PRESETS.filter((p) => p.baseMode === mode).map((p) => p.id) as [string, ...string[]];

// ── preference fields (SM decision 3; the values each settings control offers — AC 7) ─────

/** Ordinary fields (R2) — display, language, the assistant, models, engine life, prompt areas. */
const GENERAL_SCHEMA = {
  theme: z.enum(['light', 'dark', 'system']),
  themeSyncEnabled: z.boolean(),
  themePresetLight: z.enum(presetIds('light')),
  themePresetDark: z.enum(presetIds('dark')),
  layoutMode: z.enum(['narrow', 'wide']),
  markdownDefaultMode: z.enum(['edit', 'preview']),
  fileExplorerViewMode: z.enum(['list', 'grid']),
  panelDefaultOpen: z.boolean(),
  panelDefaultSide: z.enum(['left', 'right', 'last']),
  showThinkingBlocks: z.boolean(),
  cardEntranceAnimation: z.boolean(),
  commandFavorites: z.array(z.object({ command: z.string().min(1), scope: z.enum(['project', 'global']).optional() })).max(20),
  starFavorites: z.record(z.string(), z.array(z.string().min(1)).max(10)),
  backgroundStaleNoticeMinutes: z.literal([3, 5, 10, 15, 30]),
  language: z.enum(SUPPORTED_LANGUAGES),
  displayName: z.string(),
  assistantName: z.string().max(ASSISTANT_NAME_MAX_LENGTH),
  assistantEnabled: z.boolean(),
  // Story 63.5: Hami's bubble switches (absent kind = on)
  hamiBubbles: z.object({
    decision: z.boolean(),
    conversationEnded: z.boolean(),
    errorStopped: z.boolean(),
    runEnded: z.boolean(),
    hamiReply: z.boolean(),
  } satisfies Record<HamiBubbleKind, z.ZodBoolean>).partial(),
  defaultModel: z.string(),
  defaultEffort: z.enum(THINKING_EFFORTS as unknown as [ThinkingEffort, ...ThinkingEffort[]]),
  maxThinkingTokens: z.number().int().min(CLAUDE_TURN_LIMITS.maxThinkingTokens.min).max(CLAUDE_TURN_LIMITS.maxThinkingTokens.max),
  codexDefaultModel: z.string(),
  codexDefaultEffort: z.string(),
  codexDefaultServiceTier: z.string(),
  codexAsyncQuestions: z.boolean(),
  allowCreditOnlyModels: z.boolean(),
  engineMode: z.enum(['sdk', 'cli']),
  cliShowThinkingSummaries: z.boolean(),
  cliShowGenerationProgress: z.boolean(),
  cliResumeChoice: z.enum(['ask', 'summary', 'full']),
  cliPtyMirror: z.boolean(),
  cliMirrorThrottleMs: z.number().int().min(50).max(2000),
  cliScreenStallMs: z.number().int().min(0).max(600_000),
  chatTimeoutMs: z.literal([60_000, 180_000, 300_000, 600_000, 1_800_000]),
  autoCompactEnabled: z.boolean(),
  sdkIdleTimeoutMs: z.literal([300_000, 600_000, 900_000, 1_800_000, 3_600_000]),
  sdkMaxResidentEngines: z.literal([4, 8, 16, 32, 64]),
  backgroundProcessSurvival: z.boolean(),
  backgroundWatchdogMinutes: z.literal([10, 20, 30, 60, 120, 240]),
  diskSpaceWarnGb: z.number().min(0).max(DISK_SPACE_GB_MAX),
  largeFileThresholdMb: z.number().min(0).max(LARGE_FILE_THRESHOLD_MB_MAX),
  customSystemPrompt: z.string(),
  codexCustomInstructions: z.string(),
} as const;

/** Permission-bearing fields (R3) — permission axes, default engine, caps, switches, safety nets. */
const PERMISSION_SCHEMA = {
  permissionMode: z.enum([CODEX_POLICY_LATEST, 'plan', 'default', 'acceptEdits', 'auto', 'bypassPermissions']),
  codexDefaultApprovalPolicy: z.enum([CODEX_POLICY_LATEST, ...CODEX_APPROVAL_POLICIES]),
  codexDefaultSandboxPolicy: z.enum([CODEX_POLICY_LATEST, ...CODEX_SANDBOX_POLICIES]),
  defaultProvider: z.enum(ENGINE_PROVIDERS),
  codexMaxAgentThreads: z.number().int().min(CODEX_MAX_AGENT_THREADS_RANGE.min).max(CODEX_MAX_AGENT_THREADS_RANGE.max),
  chainMaxItems: z.number().int().min(CHAIN_MAX_ITEMS_MIN).max(CHAIN_MAX_ITEMS_MAX),
  maxTurns: z.number().int().min(CLAUDE_TURN_LIMITS.maxTurns.min).max(CLAUDE_TURN_LIMITS.maxTurns.max),
  maxBudgetUsd: z.number().min(CLAUDE_TURN_LIMITS.maxBudgetUsd.min).max(CLAUDE_TURN_LIMITS.maxBudgetUsd.max),
  transientAutoRetryLimit: z.number().int().min(0),
  autoApproveSafetyChecks: z.boolean(),
  sessionPermissionMemory: z.boolean(),
  enableChatCheckpointing: z.boolean(),
  debugTestEndpoints: z.boolean(),
  diskSpaceCriticalGb: z.number().min(0).max(DISK_SPACE_GB_MAX),
  limitAutoResumeEnabled: z.boolean(),
  transientAutoRetryEnabled: z.boolean(),
  runnerUserSpawn: z.enum(['child', 'separate']),
} as const;

type FieldSchema = Readonly<Record<string, z.ZodType>>;

/** Every field optional; `null` clears it (the stored key goes — the default applies again). */
function inputShape<S extends FieldSchema>(schema: S): { [K in keyof S]: z.ZodOptional<z.ZodNullable<S[K]>> } {
  return Object.fromEntries(Object.entries(schema).map(([k, v]) => [k, v.nullable().optional()])) as never;
}

/** Text fields the screen deletes when emptied — '' is stored as nothing (never an '' sentinel). */
const EMPTY_CLEARS = new Set(['displayName', 'codexDefaultModel', 'codexDefaultEffort', 'codexDefaultServiceTier', 'customSystemPrompt', 'codexCustomInstructions']);

/** The patch a call's given fields make (undefined = not given). */
function patchOf(args: Record<string, unknown>, schema: FieldSchema): { patch: Partial<UserPreferences>; given: string[] } {
  const patch: Record<string, unknown> = {};
  const given: string[] = [];
  for (const key of Object.keys(schema)) {
    const value = args[key];
    if (value === undefined) continue;
    patch[key] = value === '' && EMPTY_CLEARS.has(key) ? null : value;
    given.push(key);
  }
  return { patch: patch as Partial<UserPreferences>, given };
}

/** The effective value a changed permission field now has (the resolver the engines read). */
const PERMISSION_EFFECTIVE_OF: Record<string, (p: UserPreferences) => unknown> = {
  permissionMode: (p) => resolveGlobalPermissionMode(p),
  codexDefaultApprovalPolicy: (p) => resolveGlobalCodexPolicy(p).approvalPolicy,
  codexDefaultSandboxPolicy: (p) => resolveGlobalCodexPolicy(p).sandboxPolicy,
  chainMaxItems: (p) => resolveChainMaxItems(p),
  sessionPermissionMemory: (p) => resolveSessionPermissionMemory(p),
  autoApproveSafetyChecks: (p) => p.autoApproveSafetyChecks ?? true,
  enableChatCheckpointing: (p) => p.enableChatCheckpointing ?? true,
  transientAutoRetryLimit: (p) => ((p.transientAutoRetryLimit ?? 0) >= 1 ? p.transientAutoRetryLimit : 'unlimited'),
};

export interface GlobalPermissionArgs {
  permissionMode?: PermissionMode | typeof CODEX_POLICY_LATEST | null;
  codexDefaultApprovalPolicy?: string | null;
  codexDefaultSandboxPolicy?: string | null;
  [field: string]: unknown;
}

/**
 * What a global permission-fields call changes, for the gate's R3 judgment (the 61.4
 * permissionChangeOf rule): the permission mode alone, or the Codex approval / sandbox alone
 * (one or both), each a real value, against the global effective value now; anything else —
 * `'latest'`, null (clear), the switches, caps, safety nets, the default engine, axes mixed in
 * one call — is `opaque` (Bypass only).
 */
export function globalPermissionChangeOf(args: GlobalPermissionArgs, prefs: UserPreferences): GradeChange {
  const given = Object.keys(PERMISSION_SCHEMA).filter((k) => args[k] !== undefined);
  const real = (v: unknown) => v !== null && v !== CODEX_POLICY_LATEST;
  if (given.length === 1 && given[0] === 'permissionMode' && real(args.permissionMode)) {
    return { kind: 'permission-mode', current: resolveGlobalPermissionMode(prefs), next: args.permissionMode as PermissionMode };
  }
  const codexOnly = given.length > 0 && given.every((k) => k === 'codexDefaultApprovalPolicy' || k === 'codexDefaultSandboxPolicy');
  if (codexOnly && given.every((k) => real(args[k]))) {
    const current = resolveGlobalCodexPolicy(prefs);
    return {
      kind: 'codex-policy',
      current,
      next: {
        approvalPolicy: (args.codexDefaultApprovalPolicy as typeof current.approvalPolicy | undefined) ?? current.approvalPolicy,
        sandboxPolicy: (args.codexDefaultSandboxPolicy as typeof current.sandboxPolicy | undefined) ?? current.sandboxPolicy,
      },
    };
  }
  return { kind: 'opaque' };
}

/** The global permission values a narrowing judgment compares against, as one comparable key. */
function globalPermissionKey(prefs: UserPreferences): string {
  const { approvalPolicy, sandboxPolicy } = resolveGlobalCodexPolicy(prefs);
  return JSON.stringify([resolveGlobalPermissionMode(prefs), approvalPolicy, sandboxPolicy]);
}

/**
 * RU-05.3 v2 #5: the global permission values a narrowing judgment read, by call input (the
 * gate hands the same input object to the target and the handler — a confirmed card re-reads
 * first). The save is bound to them: when they moved between the judgment and the save, the
 * change was judged against values that are gone, so nothing is saved.
 */
const judgedGlobalPermission = new WeakMap<object, string>();

class PermissionChangedMeanwhile extends Error {}

/** The preferences view the tools show: the screen's, minus internal markers and the tool bundles (61.10). */
function settingsView(view: UserPreferences & { _overrides: string[] }) {
  const {
    _systemPromptMigrated: _m,
    _systemPromptMigrationDone: _d,
    permissionSyncPolicy: _p,
    hammocToolsDefault: _t,
    telegram: _tg,
    webPush: _wp,
    _overrides,
    ...rest
  } = view as UserPreferences & { _overrides: string[] };
  const truncated: string[] = [];
  const prefs: Record<string, unknown> = { ...rest };
  for (const key of ['customSystemPrompt', 'codexCustomInstructions'] as const) {
    const v = rest[key];
    if (typeof v !== 'string') continue;
    const c = cut(v, SETTINGS_TOOL_LIMITS.textChars);
    prefs[key] = c.text;
    if (c.truncated) truncated.push(key);
  }
  return { preferences: prefs, overrides: _overrides, truncated };
}

// ── Registrar ────────────────────────────────────────────────────────────────────────────

/**
 * Register the Story 61.9 global-settings tools on an McpServer. Called per MCP session by
 * `hammocMcpService.buildServer()` (the bundle-guarded server — all seven are the `settings`
 * bundle's). `gateDeps` overrides the grade gate's deps in unit tests.
 */
export function registerSettingsTools(server: McpServer, deps: SettingsToolDeps = defaultDeps(), gateDeps?: GradeGateDeps): void {
  const L = SETTINGS_TOOL_LIMITS;

  // ── R1: hammoc_settings_read ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_SETTINGS_READ_TOOL,
      grade: 'R1',
      title: "Read Hammoc's global settings",
      description:
        "Read Hammoc's global settings as the settings screen shows them: every global preference (theme, language, " +
        'default models and effort, default permission mode and Codex approval / sandbox, caps, switches, the prompt ' +
        'areas …), `overrides` (fields an environment variable sets — the screen locks them), and the Telegram and Web ' +
        'Push notification views (the bot token is masked). These defaults apply to every project without its own ' +
        `value. Change ordinary fields with ${HAMMOC_SETTINGS_UPDATE_TOOL}, permission fields with ` +
        `${HAMMOC_SETTINGS_PERMISSION_UPDATE_TOOL}, notifications with ${HAMMOC_NOTIFICATION_SETTINGS_UPDATE_TOOL}. ` +
        'While themeSyncEnabled is off (the default) the theme fields are the saved values, not what any device shows — ' +
        'each device keeps its own theme — and the result carries a `notice` saying so.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async () => {
      let view: UserPreferences & { _overrides: string[] };
      let telegram: TelegramSettingsApiResponse;
      let webPush: WebPushSettingsApiResponse;
      try {
        [view, telegram, webPush] = await Promise.all([deps.readPreferencesView(), deps.readTelegram(), deps.readWebPush()]);
      } catch (err) {
        return mcpToolError(`Could not read the settings: ${errText(err)}`);
      }
      const { preferences, overrides, truncated } = settingsView(view);
      return toolResult('Hammoc global settings.', {
        preferences,
        overrides,
        telegram,
        webPush,
        ...(truncated.length > 0 ? { truncated: true, truncatedFields: truncated } : {}),
        ...(view.themeSyncEnabled !== true ? { notice: THEME_SYNC_OFF_NOTICE } : {}),
      });
    },
    gateDeps,
  );

  // ── R1: hammoc_settings_instructions_template ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_SETTINGS_INSTRUCTIONS_TEMPLATE_TOOL,
      grade: 'R1',
      title: "Read Hammoc's global system-prompt / Codex-instructions template",
      description:
        "Read the global instructions template the settings screen's editor shows: the fixed sections Hammoc always " +
        'sends, the user area (the part a person edits — `customSystemPrompt` / `codexCustomInstructions` in ' +
        `${HAMMOC_SETTINGS_READ_TOOL}) and the template variables it may use. \`engine: 'claude'\` = the Claude system ` +
        "prompt sections; `engine: 'codex'` = the Codex developer-instructions sections. To see one project's filled-in " +
        'result use hammoc_project_instructions_preview.',
      inputSchema: { engine: z.enum(['claude', 'codex']) },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args) => {
      let template: ClaudeInstructionsTemplate | CodexInstructionsTemplate;
      try {
        template = await deps.instructionsTemplate(args.engine);
      } catch (err) {
        return mcpToolError(`Could not read the ${args.engine} template: ${errText(err)}`);
      }
      const truncated: string[] = [];
      const sections: Record<string, string> = {};
      for (const [name, text] of Object.entries(template.sections)) {
        const c = cut(text, L.textChars);
        sections[name] = c.text;
        if (c.truncated) truncated.push(`sections.${name}`);
      }
      const area = template.userArea === undefined ? undefined : cut(template.userArea, L.textChars);
      if (area?.truncated) truncated.push('userArea');
      return toolResult(`The global ${args.engine === 'claude' ? 'Claude system-prompt' : 'Codex instructions'} template.`, {
        engine: args.engine,
        sections,
        ...(area ? { userArea: area.text } : {}),
        variables: template.variables,
        ...(truncated.length > 0 ? { truncated: true, truncatedFields: truncated } : {}),
      });
    },
    gateDeps,
  );

  /** Shared body of the two preference-field tools: build → save (route function) → report. */
  const updateFields = async (
    tool: string,
    schema: FieldSchema,
    args: Record<string, unknown>,
    effectiveOf: Record<string, (p: UserPreferences) => unknown>,
    judged?: string,
  ) => {
    const { patch, given } = patchOf(args, schema);
    if (given.length === 0) return mcpToolError(`Nothing to change — give at least one of ${Object.keys(schema).join(', ')}.`);
    if ('chatTimeoutMs' in patch && deps.overrides().includes('chatTimeoutMs')) {
      return mcpToolError(
        'Nothing was changed: chatTimeoutMs is set by the CHAT_TIMEOUT_MS environment variable on this server, so a saved value would have no effect (the screen locks it too). ' +
          'To change it, a person changes CHAT_TIMEOUT_MS where the server is started (it applies after a restart); the other fields can be sent without it.',
      );
    }
    let updated: UserPreferences;
    try {
      updated =
        judged === undefined
          ? await deps.applyPatch(patch)
          : await deps.applyPatch(patch, (existing) => {
              if (globalPermissionKey(existing) !== judged) throw new PermissionChangedMeanwhile();
            });
    } catch (err) {
      if (err instanceof PermissionChangedMeanwhile) {
        return mcpToolError(
          `Nothing was changed: the global permission settings changed after this call was checked, so the change was judged against values that are gone. Read them again with ${HAMMOC_SETTINGS_READ_TOOL} and decide again.`,
        );
      }
      return mcpToolError(`Could not save the settings: ${errText(err)}`);
    }
    log.info(`MCP ${tool.replace(/^hammoc_/, '')}: fields=${given.join(',')}`);
    const changed = given.map((field) => {
      const value = (patch as Record<string, unknown>)[field];
      const shown = value === null ? { cleared: true } : typeof value === 'string' && value.length > 200 ? { length: value.length } : { value };
      return { field, ...shown, ...(effectiveOf[field] ? { effective: effectiveOf[field](updated) } : {}) };
    });
    const themeFields = ['theme', 'themePresetLight', 'themePresetDark'].filter((f) => given.includes(f));
    return toolResult(`Updated ${given.join(', ')} in the global settings — open screens are told at once.`, {
      changed,
      ...(themeFields.length > 0 && updated.themeSyncEnabled !== true
        ? { notice: THEME_SYNC_OFF_NOTICE }
        : {}),
    });
  };

  // ── R2: hammoc_settings_update ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_SETTINGS_UPDATE_TOOL,
      grade: 'R2',
      title: "Change Hammoc's ordinary global settings",
      description:
        "Change Hammoc's ordinary global settings as the settings screen does: display (theme and its sync, presets, " +
        'layout, markdown / file-explorer defaults, the quick panel, thinking blocks, card animation), command / star ' +
        'favorites, language, how the agent addresses the person (`displayName`), the assistant (name, on / off), ' +
        'default Claude / Codex model, effort and service tier, credit-only models, the Claude transmission mode and ' +
        'CLI-mode screen options, chat timeout, auto-compaction, resident-engine limits and background-work timers, ' +
        'the disk-space warning (GB), and the user areas of the global system prompt / Codex instructions (sent to every ' +
        "project's next new conversation). Values are the screen's own choices and ranges. Only the fields given " +
        'change; `null` clears one (the default applies again). Permission fields (permission mode, Codex approval / ' +
        `sandbox, default engine, caps, safety switches) change with ${HAMMOC_SETTINGS_PERMISSION_UPDATE_TOOL}; the ` +
        `Claude CLI path with ${HAMMOC_SETTINGS_CLI_PATH_TOOL}. A Codex session needs the danger-full-access sandbox.`,
      inputSchema: inputShape(GENERAL_SCHEMA),
      annotations: { openWorldHint: false },
      target: () => ({ global: true }),
      screen: 'global-settings',
    },
    (args) => updateFields(HAMMOC_SETTINGS_UPDATE_TOOL, GENERAL_SCHEMA, args, {}),
    gateDeps,
  );

  // ── R3: hammoc_settings_permission_update ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_SETTINGS_PERMISSION_UPDATE_TOOL,
      grade: 'R3',
      title: "Change Hammoc's global permission settings",
      description:
        "Change Hammoc's permission-bearing global settings — the defaults every project without its own value uses: " +
        "the permission mode of new conversations (`'latest'` = the last one picked in chat), the Codex approval policy " +
        'and sandbox, the default engine, the caps (Codex sub-agents, prompt-chain queue, turns, budget per query, ' +
        'transient retries — 0 = unlimited), the permission switches (auto-approve CLI safety checks in Bypass, restore ' +
        "a re-entered conversation's last permission mode), the safety nets (file checkpoints, test endpoints, the " +
        'disk-space level below which script runs hold — 0 turns it off), the unattended re-run consents (usage-limit ' +
        'auto-resume, transient-error auto-retry) and what a run started from a held conversation becomes. A change ' +
        'that NARROWS the permission mode, or the Codex approval / sandbox, against the global value now is allowed ' +
        "from any non-read-only session; anything else (widening, `'latest'`, `null`, the other fields, or several " +
        'axes in one call) only from a Bypass session — a confirmation card asks a person from any other session — do not send it again while that card is open. A Codex ' +
        'session needs the danger-full-access sandbox. Returns each changed field with its effective value.',
      inputSchema: inputShape(PERMISSION_SCHEMA),
      annotations: { openWorldHint: false },
      target: async (input) => {
        if (Object.keys(PERMISSION_SCHEMA).every((k) => (input as Record<string, unknown>)[k] === undefined)) {
          throw new GradeTargetError(`Nothing to change — give one of ${Object.keys(PERMISSION_SCHEMA).join(', ')}.`);
        }
        const prefs = await deps.readPreferences();
        const change = globalPermissionChangeOf(input as GlobalPermissionArgs, prefs);
        if (change.kind === 'opaque') judgedGlobalPermission.delete(input);
        else judgedGlobalPermission.set(input, globalPermissionKey(prefs));
        return { global: true, change };
      },
      screen: 'global-permissions',
    },
    (args) => updateFields(HAMMOC_SETTINGS_PERMISSION_UPDATE_TOOL, PERMISSION_SCHEMA, args, PERMISSION_EFFECTIVE_OF, judgedGlobalPermission.get(args)),
    gateDeps,
  );

  // ── R4: hammoc_settings_cli_path ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_SETTINGS_CLI_PATH_TOOL,
      grade: 'R4',
      title: 'Set the Claude CLI executable Hammoc runs',
      description:
        'Set the path of the Claude CLI executable Hammoc runs for CLI-mode conversations, as the advanced settings do ' +
        '— or clear it (`null` or "") to go back to finding it automatically. Hammoc then runs that file, so setting ' +
        'or clearing it is allowed only from a Bypass session; a confirmation card asks a person from any other session — do not send it again while that card is open. (The settings screen shows this field only while ' +
        'CLI-mode conversations are available.) Nothing is read from or written to the file itself.',
      inputSchema: { path: z.string().nullable().describe('Absolute path to the claude executable; null or "" = automatic.') },
      annotations: { openWorldHint: false },
      target: () => ({ global: true }),
      screen: CLI_SCREEN,
    },
    async (args) => {
      const value = args.path && args.path.length > 0 ? args.path : null;
      let updated: UserPreferences;
      try {
        updated = await deps.applyPatch({ cliBinaryPath: value as string | undefined });
      } catch (err) {
        return mcpToolError(`Could not save the CLI path: ${errText(err)}`);
      }
      log.info(`MCP settings_cli_path: ${value === null ? 'cleared' : 'set'}`);
      return toolResult(value === null ? 'Cleared the Claude CLI path — Hammoc finds the executable automatically.' : 'Saved the Claude CLI path.', {
        cliBinaryPath: updated.cliBinaryPath ?? null,
      });
    },
    gateDeps,
  );

  // ── R2: hammoc_notification_settings_update ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_NOTIFICATION_SETTINGS_UPDATE_TOOL,
      grade: 'R2',
      title: "Switch Hammoc's notifications on or off",
      description:
        'Switch notifications as Settings › Notifications does: Telegram on / off and which events notify ' +
        '(`notifyPermission` — a tool waits for approval, `notifyComplete`, `notifyError`, `notifyBackup`, ' +
        '`alwaysNotify` — also while a screen is open), and Web Push on / off. The four event switches and ' +
        '`alwaysNotify` apply to Web Push too. Where alerts go (bot token, chat ID, link base URL) is not changed here — ' +
        'a person sets that in Settings › Notifications. A Codex session needs the danger-full-access sandbox. Returns ' +
        'both views after the change.',
      inputSchema: {
        telegram: z
          .object({
            enabled: z.boolean().optional(),
            notifyPermission: z.boolean().optional(),
            notifyComplete: z.boolean().optional(),
            notifyError: z.boolean().optional(),
            notifyBackup: z.boolean().optional(),
            alwaysNotify: z.boolean().optional(),
          })
          .strict()
          .optional(),
        webPush: z.object({ enabled: z.boolean() }).strict().optional(),
      },
      annotations: { openWorldHint: false },
      target: () => ({ global: true }),
      screen: 'notifications',
    },
    async (args) => {
      const telegramGiven = args.telegram ? Object.entries(args.telegram).filter(([, v]) => v !== undefined) : [];
      if (telegramGiven.length === 0 && !args.webPush) {
        return mcpToolError('Nothing to change — give `telegram` (enabled / notify… switches) and / or `webPush.enabled`.');
      }
      let telegram: TelegramSettingsApiResponse;
      let webPush: WebPushSettingsApiResponse;
      try {
        telegram = telegramGiven.length > 0 ? await deps.updateTelegram(Object.fromEntries(telegramGiven) as UpdateTelegramSettingsRequest) : await deps.readTelegram();
        webPush = args.webPush ? await deps.setWebPushEnabled(args.webPush.enabled) : await deps.readWebPush();
      } catch (err) {
        return mcpToolError(`Could not save the notification settings: ${errText(err)}`);
      }
      log.info(`MCP notification_settings_update: telegram=${telegramGiven.map(([k]) => k).join(',') || '-'}, webPush=${args.webPush ? 'enabled' : '-'}`);
      const wantedTelegram = args.telegram?.enabled === true;
      return toolResult('Updated the notification settings.', {
        telegram,
        webPush,
        ...(wantedTelegram && !telegram.enabled
          ? { notice: 'Telegram stays off until a person sets the bot token and chat ID in Settings › Notifications.' }
          : {}),
      });
    },
    gateDeps,
  );

  // ── R2: hammoc_notification_test ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_NOTIFICATION_TEST_TOOL,
      grade: 'R2',
      title: 'Send a Hammoc test notification',
      description:
        "Send a test notification as the settings screen's test buttons do — to the SAVED destination only: " +
        "`channel: 'telegram'` = the saved bot and chat, `channel: 'webpush'` = this server's registered browsers (Web " +
        'Push must be on). Returns whether it was sent and, if not, why. A Codex session needs the danger-full-access ' +
        'sandbox.',
      inputSchema: { channel: z.enum(['telegram', 'webpush']) },
      annotations: { openWorldHint: true },
      target: () => ({ global: true }),
      screen: 'notifications',
    },
    async (args) => {
      let result: { success: boolean; error?: string };
      try {
        result = args.channel === 'telegram' ? await deps.sendTelegramTest() : await deps.sendWebPushTest();
      } catch (err) {
        return mcpToolError(`The test notification could not be sent: ${errText(err)}`);
      }
      return toolResult(result.success ? `Sent a ${args.channel} test notification.` : `The ${args.channel} test notification was not sent.`, {
        channel: args.channel,
        success: result.success,
        ...(result.error ? { error: cut(result.error, L.errorChars).text } : {}),
      });
    },
    gateDeps,
  );
}
