/**
 * Story 61.4: the project-settings PATCH checks and the methodology input checks, as pure
 * functions — moved out of projectController so the REST routes and the Hammoc MCP project
 * tools judge the same values the same way (hard constraint 4). A failure carries the code,
 * the i18n key (+ params) the controller already answered with, or a ready text for the board
 * validators that never had a key; the controller renders it with `req.t`, a tool in English.
 */

import type {
  CodexApprovalPolicy,
  CodexSandboxPolicy,
  EngineProvider,
  Methodology,
  PermissionMode,
  ThinkingEffort,
  UpdateProjectSettingsRequest,
} from '@hammoc/shared';
import {
  CODEX_APPROVAL_POLICIES,
  CODEX_MAX_AGENT_THREADS_RANGE,
  CODEX_SANDBOX_POLICIES,
  ENGINE_PROVIDERS,
  METHODOLOGY_LOOP_MAX_KEYS,
  METHODOLOGY_LOOP_MAX_RANGE,
  THINKING_EFFORTS,
  normalizeHammocToolSelection,
  validateBoardCardOrder,
  validateBoardConfig,
} from '@hammoc/shared';
import { getMethodologyBundleDir } from '../services/methodologyRegistry.js';

/**
 * Permission modes a project override may hold. Bypass is one, like the Codex Bypass pair
 * (`never` × `danger-full-access`) always was — Hami's Bypass is stored here (BS-47). An MCP
 * call widening to it still needs a Bypass session (the grade gate).
 */
export const PROJECT_PERMISSION_MODES = ['plan', 'default', 'acceptEdits', 'auto', 'bypassPermissions'] as const satisfies readonly PermissionMode[];

/** A refused input: the REST code plus either an i18n key (server namespace) or a ready text. */
export interface ProjectInputIssue {
  code: string;
  i18nKey?: string;
  params?: Record<string, unknown>;
  /** Used instead of `i18nKey` (the board validators' own messages). */
  text?: string;
}

export type SettingsPatchCheck =
  | { ok: true; patch: UpdateProjectSettingsRequest }
  | ({ ok: false } & ProjectInputIssue);

const set = <T>(v: T | null | undefined): v is T => v !== undefined && v !== null;

function fail(code: string, i18nKey: string, params?: Record<string, unknown>): SettingsPatchCheck {
  return { ok: false, code, i18nKey, ...(params ? { params } : {}) };
}

/**
 * Every field a settings PATCH may carry — the request type's keys, held to it by `satisfies`
 * so a field added there and not here fails the type check instead of every save of it
 * (RU-09.1.1 v2 #32).
 */
const SETTINGS_PATCH_KEYS = {
  hidden: true,
  pinned: true,
  modelOverride: true,
  effortOverride: true,
  engineFallback: true,
  permissionModeOverride: true,
  engineModeOverride: true,
  providerOverride: true,
  codexModelOverride: true,
  codexEffortOverride: true,
  codexServiceTierOverride: true,
  codexApprovalPolicyOverride: true,
  codexSandboxPolicyOverride: true,
  codexMaxAgentThreadsOverride: true,
  methodologyOverride: true,
  bmadLoopMax: true,
  grovespecLoopMax: true,
  boardConfig: true,
  boardCardOrder: true,
  harnessOnboardingDismissed: true,
  codexHookNoticeDismissed: true,
  hammocToolsOverride: true,
} as const satisfies Record<keyof UpdateProjectSettingsRequest, true>;

/**
 * Check a settings PATCH body field by field (null = clear the override; undefined = no
 * change). The first refused field answers. On success the returned patch is what gets
 * saved — the same object, with `hammocToolsOverride` replaced by its clean copy. A body
 * that is not a plain object, or carries a field the request type does not have, is refused:
 * every key of it would otherwise land in settings.json (RU-09.1.1 v2 #32).
 * `engineModeOverride` is deliberately not checked here (pre-existing REST semantics).
 */
export function validateProjectSettingsPatch(settings: UpdateProjectSettingsRequest): SettingsPatchCheck {
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
    return fail('INVALID_REQUEST', 'project.validation.invalidSettingsBody');
  }
  const unknownKey = Object.keys(settings).find((key) => !Object.hasOwn(SETTINGS_PATCH_KEYS, key));
  if (unknownKey !== undefined) {
    return fail('INVALID_REQUEST', 'project.validation.unknownSettingsKey', { key: unknownKey });
  }
  for (const key of ['hidden', 'pinned'] as const) {
    if (set(settings[key]) && typeof settings[key] !== 'boolean') {
      return fail('INVALID_REQUEST', 'project.validation.invalidProjectFlag', { key });
    }
  }
  if (set(settings.permissionModeOverride) && !(PROJECT_PERMISSION_MODES as readonly string[]).includes(settings.permissionModeOverride)) {
    return fail('INVALID_PERMISSION_MODE', 'project.validation.invalidPermissionMode', { value: settings.permissionModeOverride });
  }
  if (set(settings.providerOverride) && !ENGINE_PROVIDERS.includes(settings.providerOverride as EngineProvider)) {
    return fail('INVALID_PROVIDER', 'project.validation.invalidProvider', { value: settings.providerOverride });
  }
  // BS-46: Claude effort override — closed vocabulary.
  if (set(settings.effortOverride) && !THINKING_EFFORTS.includes(settings.effortOverride as ThinkingEffort)) {
    return fail('INVALID_EFFORT', 'project.validation.invalidEffort', { value: String(settings.effortOverride) });
  }
  // BS-46: engine fallback switch — boolean or null.
  if (set(settings.engineFallback) && typeof settings.engineFallback !== 'boolean') {
    return fail('INVALID_ENGINE_FALLBACK', 'project.validation.invalidEngineFallback');
  }
  // Claude model: '' is allowed (= CLI default).
  if (set(settings.modelOverride) && typeof settings.modelOverride !== 'string') {
    return fail('INVALID_MODEL', 'project.validation.invalidModelId');
  }
  // Story 44.3: Codex policies — closed vocabularies.
  if (set(settings.codexApprovalPolicyOverride) && !CODEX_APPROVAL_POLICIES.includes(settings.codexApprovalPolicyOverride as CodexApprovalPolicy)) {
    return fail('INVALID_CODEX_APPROVAL_POLICY', 'project.validation.invalidCodexApprovalPolicy', { value: settings.codexApprovalPolicyOverride });
  }
  if (set(settings.codexSandboxPolicyOverride) && !CODEX_SANDBOX_POLICIES.includes(settings.codexSandboxPolicyOverride as CodexSandboxPolicy)) {
    return fail('INVALID_CODEX_SANDBOX_POLICY', 'project.validation.invalidCodexSandboxPolicy', { value: settings.codexSandboxPolicyOverride });
  }
  // Story 44.3: Codex model / effort — '' rejected (absence is the only "unset" on these axes,
  // unlike Claude's modelOverride where '' is a real choice).
  for (const key of ['codexModelOverride', 'codexEffortOverride'] as const) {
    const value = settings[key];
    if (set(value) && (typeof value !== 'string' || value === '')) {
      return fail('INVALID_CODEX_MODEL_OR_EFFORT', 'project.validation.invalidCodexModelOrEffort');
    }
  }
  // BS-31: the service tier follows the same open-axis rule.
  {
    const value = settings.codexServiceTierOverride;
    if (set(value) && (typeof value !== 'string' || value === '')) {
      return fail('INVALID_CODEX_SERVICE_TIER', 'project.validation.invalidCodexServiceTier');
    }
  }
  {
    const n = settings.codexMaxAgentThreadsOverride;
    if (set(n) && (!Number.isInteger(n) || n < CODEX_MAX_AGENT_THREADS_RANGE.min || n > CODEX_MAX_AGENT_THREADS_RANGE.max)) {
      return fail('INVALID_CODEX_MAX_AGENT_THREADS', 'project.validation.invalidCodexMaxAgentThreads', { ...CODEX_MAX_AGENT_THREADS_RANGE });
    }
  }
  // Methodology override: 'none' is a valid FORCED value (Story 43.1); else a registered one.
  if (set(settings.methodologyOverride) && settings.methodologyOverride !== 'none' && !getMethodologyBundleDir(settings.methodologyOverride)) {
    return fail('INVALID_REQUEST', 'project.validation.invalidMethodology');
  }
  for (const key of METHODOLOGY_LOOP_MAX_KEYS) {
    const n = settings[key];
    if (set(n) && (!Number.isInteger(n) || n < METHODOLOGY_LOOP_MAX_RANGE.min || n > METHODOLOGY_LOOP_MAX_RANGE.max)) {
      return fail('INVALID_LOOP_MAX', 'project.validation.invalidLoopMax', { ...METHODOLOGY_LOOP_MAX_RANGE });
    }
  }
  if (set(settings.boardConfig)) {
    const errors = validateBoardConfig(settings.boardConfig);
    if (errors.length > 0) return { ok: false, code: 'INVALID_BOARD_CONFIG', text: errors.join(', ') };
  }
  if (set(settings.boardCardOrder)) {
    const errors = validateBoardCardOrder(settings.boardCardOrder);
    if (errors.length > 0) return { ok: false, code: 'INVALID_BOARD_CARD_ORDER', text: errors.join(', ') };
  }
  // Story BS-29: explicit boolean — a truthy string must not land as a "dismissed" marker.
  if (set(settings.harnessOnboardingDismissed) && typeof settings.harnessOnboardingDismissed !== 'boolean') {
    return fail('INVALID_REQUEST', 'project.validation.invalidOnboardingDismissed');
  }
  // Story BS-40: the pending-set signature the notice was hidden at — a short string only.
  if (
    set(settings.codexHookNoticeDismissed) &&
    (typeof settings.codexHookNoticeDismissed !== 'string' || settings.codexHookNoticeDismissed.length > 128)
  ) {
    return fail('INVALID_REQUEST', 'project.validation.invalidCodexHookNoticeDismissed');
  }
  // Story 61.2: stored as the clean copy so stray keys never land in settings.json.
  if (set(settings.hammocToolsOverride)) {
    const selection = normalizeHammocToolSelection(settings.hammocToolsOverride);
    if (!selection) return fail('INVALID_HAMMOC_TOOLS', 'project.validation.invalidHammocTools');
    settings.hammocToolsOverride = selection;
  }
  return { ok: true, patch: settings };
}

/** Install target (setup-methodology): a methodology with a bundle — 'none' and unknown values are refused. */
export function isInstallableMethodology(value: unknown): value is Methodology {
  return typeof value === 'string' && value !== '' && getMethodologyBundleDir(value as Methodology) !== undefined;
}

/** Transition target (preview + transition): 'none' (archive only) or a registered methodology. */
export function isTransitionTarget(value: unknown): value is Methodology {
  return value === 'none' || isInstallableMethodology(value);
}

/**
 * One `archivePaths` element is refused when it is not a non-empty string, is absolute, has a
 * `..` segment, or names the project root itself ('.', './', '.\', './.' …).
 */
export function isBadArchivePath(p: unknown): boolean {
  return (
    typeof p !== 'string' ||
    p.trim() === '' ||
    /^[/\\]/.test(p) ||
    /^[A-Za-z]:/.test(p) ||
    p.split(/[/\\]/).includes('..') ||
    p.split(/[/\\]/).filter(Boolean).every((s) => s === '.')
  );
}

/**
 * The `archivePaths` container + elements: omitted → []; not an array, or any bad element →
 * undefined (the caller refuses — never a silent "isolate nothing" degrade).
 */
export function checkArchivePaths(archivePaths: unknown): string[] | undefined {
  if (archivePaths === undefined) return [];
  if (!Array.isArray(archivePaths) || archivePaths.some(isBadArchivePath)) return undefined;
  return archivePaths as string[];
}
