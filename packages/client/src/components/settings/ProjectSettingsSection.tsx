/**
 * ProjectSettingsSection - Project-level settings with overrides
 * Story 10.3: Model override, Permission Mode override, Hidden toggle, Reset to global
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Loader2 } from 'lucide-react';
import { useProjectStore } from '../../stores/projectStore';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { useCodexStatus } from '../../hooks/useCodexStatus';
import { projectsApi } from '../../services/api/projects';
import { getSocket } from '../../services/socket';
import { SettingsSyncNotice } from './SettingsSyncNotice';
import { ExternalChangeNotice, GuardedRecordUnreadableNotice, settingsExternalChangeLines } from './ExternalChangeNotice';
import { useProjectSettingsExternalChange } from '../../hooks/useProjectSettingsExternalChange';
import { EngineModeBadge } from './EngineModeBadge';
import { EngineModeDescription } from './EngineModeDescription';
import {
  EngineConnectNotice,
  codexServiceTierLabel,
  codexServiceTierName,
  resolveCodexEffortSource,
  useCodexModelList,
} from './GlobalSettingsSection';
import { CODEX_MAX_AGENT_THREADS_OPTIONS } from './CodexGlobalSettingsSection';
import { MODEL_GROUPS, getVisibleModelGroups, modelGroupLabel, modelOptionDescription, modelOptionLabel, useActiveSubscriptionTier } from '../ModelSelector';
import { useChatStore } from '../../stores/chatStore';
import { PERMISSION_MODE_OPTIONS } from './permissionModeOptions';
import type {
  CodexApprovalPolicy,
  CodexSandboxPolicy,
  EngineMode,
  EngineProvider,
  PermissionMode,
  ProjectSettingsApiResponse,
  ProtectedProjectSettingsKey,
  UpdateProjectSettingsRequest,
} from '@hammoc/shared';
import { CLI_ENGINE_MODE_BLOCKED, CODEX_APPROVAL_POLICIES, CODEX_SANDBOX_POLICIES, DEFAULT_CODEX_APPROVAL_POLICY, DEFAULT_CODEX_SANDBOX_POLICY, DEFAULT_PERMISSION_MODE, modelBillsToCreditsNow, resolveCodexPolicyDefault } from '@hammoc/shared';

const PERMISSION_OPTIONS = PERMISSION_MODE_OPTIONS.filter((o) => o.value !== 'bypassPermissions');

/**
 * Not offered as a pick here, but a project CAN hold it (Hami's Bypass is stored
 * as the project override — BS-47). Listed while it is the stored value so the
 * screen shows that this project's sessions skip permission checks.
 */
const BYPASS_PERMISSION_OPTION = PERMISSION_MODE_OPTIONS.find((o) => o.value === 'bypassPermissions')!;

const ENGINE_OPTIONS: { value: EngineMode; labelKey: string; descKey: string; badgeTone: 'recommended' | 'beta' }[] = [
  { value: 'sdk', labelKey: 'global.engineModeOption.sdk', descKey: 'global.engineModeDesc.sdk', badgeTone: 'recommended' },
  { value: 'cli', labelKey: 'global.engineModeOption.cli', descKey: 'global.engineModeDesc.cli', badgeTone: 'beta' },
];

// Default engine PROVIDER for new sessions (Story 44.2). Alphabetical order,
// no badges — the engines are peers (Epic 44 Hard Constraint 1). Labels are
// brand names (locale-invariant); descriptions come from the settings namespace.
const PROVIDER_OPTIONS: { value: EngineProvider; label: string; descKey: string }[] = [
  { value: 'claude', label: 'Claude', descKey: 'global.defaultProviderDesc.claude' },
  { value: 'codex', label: 'Codex', descKey: 'global.defaultProviderDesc.codex' },
];

/**
 * Story 62.2: the protected fields this screen answers for — the permission cluster, plus
 * engine fallback (SM decision 8: an ordinary project's fallback has no other screen; the
 * notice offers apply / discard only, no new editing control). The tool-bundle field is the
 * Hammoc tools card's (Story 61.2).
 */
const PROJECT_SCREEN_PROTECTED_KEYS: readonly ProtectedProjectSettingsKey[] = [
  'permissionModeOverride',
  'codexApprovalPolicyOverride',
  'codexSandboxPolicyOverride',
  'engineFallback',
];

/** Sentinel value for "use global default" option */
const GLOBAL_SENTINEL = '__global__';

/** Find display label for a model value */
function getModelDisplayLabel(value: string, t: (key: string) => string): string {
  // Localized (the hardcoded English 'Default' showed through in every language).
  if (!value) return t('project.modelDefaultLabel');
  for (const group of MODEL_GROUPS) {
    const found = group.models.find((m) => m.value === value);
    if (found) return found.label;
  }
  return value;
}

/** Find display label for a permission mode */
function getPermissionLabel(mode: PermissionMode, t: (key: string) => string): string {
  const found = PERMISSION_OPTIONS.find((o) => o.value === mode);
  if (found) return t(found.labelKey);
  // Global-only modes not offered per-project ('latest', bypass) still appear
  // in the "use global default (current: X)" label — map them instead of
  // leaking the raw internal token.
  if (mode === ('latest' as PermissionMode)) return t('global.permissionModeLabel.latest');
  if (mode === 'bypassPermissions') return t('global.permissionModeLabel.bypass');
  return mode;
}

/** Find display label for an engine mode */
function getEngineLabel(mode: EngineMode, t: (key: string) => string): string {
  const found = ENGINE_OPTIONS.find((o) => o.value === mode);
  return found ? t(found.labelKey) : mode;
}

/** Find display label for an engine provider */
function getProviderLabel(provider: EngineProvider): string {
  const found = PROVIDER_OPTIONS.find((o) => o.value === provider);
  return found ? found.label : provider;
}

interface ProjectSettingsSectionProps {
  projectSlug: string;
}

export function ProjectSettingsSection({ projectSlug }: ProjectSettingsSectionProps) {
  const { t } = useTranslation('settings');
  // Current slug as a ref — in-flight responses compare against it so a
  // project switch mid-request can't paint the old project's settings.
  const projectSlugRef = useRef(projectSlug);
  projectSlugRef.current = projectSlug;
  const fetchProjects = useProjectStore((s) => s.fetchProjects);
  const globalPrefs = usePreferencesStore((s) => s.preferences);
  // Same credit-model rules as the global default picker: credit-billed models are hidden unless
  // the person allowed them (the saved override stays listed), and a visible one says "· Credit".
  const subscriptionTier = useActiveSubscriptionTier();
  const scopedWeekly = useChatStore((s) => s.subscriptionRateLimit?.scopedWeekly);
  // Story 44.3: Codex connect gate for the codex override cluster only — the
  // existing Claude modelOverride select is deliberately NOT gated (SM Decision
  // 4: no retroactive gating of pre-existing surfaces). Local hook consumption.
  const { codexStatus } = useCodexStatus();
  const codexConnected = codexStatus?.cliInstalled === true && codexStatus?.authenticated === true;
  // Same live catalog as the global section / CodexModelSelector (AC5).
  const { models: codexModels, fetchFailed: codexModelsFetchFailed } = useCodexModelList();

  const [settings, setSettings] = useState<ProjectSettingsApiResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fetchKey, setFetchKey] = useState(0);
  /** Bumped by every newer copy of the settings (another device's broadcast). */
  const settingsRevisionRef = useRef(0);

  // Fetch settings when project changes
  useEffect(() => {
    if (!projectSlug) return;

    let cancelled = false;
    setLoading(true);
    setError(null);
    const revisionAtRequest = settingsRevisionRef.current;

    projectsApi.getSettings(projectSlug)
      .then((data) => {
        if (!cancelled) {
          // A broadcast that landed while this GET was out is newer than its
          // snapshot — the late response must not paint over it.
          if (settingsRevisionRef.current === revisionAtRequest) setSettings(data);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setError(t('project.loadError'));
          setSettings(null);
          setLoading(false);
        }
      });

    return () => { cancelled = true; };
  }, [projectSlug, fetchKey, t]);

  // Multi-device sync: apply settings changes made on another browser. The server
  // broadcasts to every browser except the origin; we apply only the payload that
  // matches the project currently shown here. All controls here are radio/select/
  // toggle (no text input), so a live replace can't clobber in-progress typing.
  useEffect(() => {
    if (!projectSlug) return;
    const socket = getSocket();
    const handler = (data: { projectSlug: string; settings: ProjectSettingsApiResponse }) => {
      if (data.projectSlug === projectSlug) {
        settingsRevisionRef.current += 1;
        setSettings(data.settings);
      }
    };
    socket.on('project:settings-changed', handler);
    return () => {
      socket.off('project:settings-changed', handler);
    };
  }, [projectSlug]);

  // Story 62.2: protected fields edited outside Hammoc wait for an answer here. The hook
  // drops a response for a project this screen no longer shows.
  const externalChange = useProjectSettingsExternalChange(
    projectSlug,
    settings,
    setSettings,
    PROJECT_SCREEN_PROTECTED_KEYS,
  );

  const handleUpdateSetting = useCallback(async (update: UpdateProjectSettingsRequest, toastMessage?: string) => {
    if (!projectSlug) return;
    try {
      setUpdating(true);
      const requestSlug = projectSlug;
      const updated = await projectsApi.updateSettings(projectSlug, update);
      // Project may have switched while the PATCH was in flight — applying
      // the stale response would show (and base the next toggle on) the OLD
      // project's settings.
      if (projectSlugRef.current !== requestSlug) return;
      settingsRevisionRef.current += 1;
      setSettings(updated);
      toast.success(toastMessage ?? t('toast.settingSaved'));

      // Sync sidebar if hidden changed
      if (update.hidden !== undefined) {
        fetchProjects();
      }
    } catch {
      toast.error(t('toast.settingSavedFailed'));
    } finally {
      setUpdating(false);
    }
  }, [projectSlug, fetchProjects, t]);

  const handleModelChange = useCallback((value: string) => {
    handleUpdateSetting({
      modelOverride: value === GLOBAL_SENTINEL ? null : value,
    });
  }, [handleUpdateSetting]);

  const handlePermissionChange = useCallback((value: string) => {
    handleUpdateSetting({
      permissionModeOverride: value === GLOBAL_SENTINEL ? null : value as PermissionMode,
    });
  }, [handleUpdateSetting]);

  const handleEngineModeChange = useCallback((value: string) => {
    handleUpdateSetting({
      engineModeOverride: value === GLOBAL_SENTINEL ? null : value as EngineMode,
    });
  }, [handleUpdateSetting]);

  const handleProviderChange = useCallback((value: string) => {
    handleUpdateSetting({
      providerOverride: value === GLOBAL_SENTINEL ? null : value as EngineProvider,
    });
  }, [handleUpdateSetting]);

  const handleHiddenChange = useCallback(() => {
    if (!settings) return;
    handleUpdateSetting({ hidden: !settings.hidden });
  }, [settings, handleUpdateSetting]);

  // ── Story 44.3: codex override handlers. GLOBAL_SENTINEL → null (clear);
  // a picked value PATCHes verbatim. '' is NEVER sent — the API boundary
  // rejects it with 400 (absence is the only "unset"; SM Decision 7: no
  // "force config default" project state — clear the global instead).
  const handleCodexModelOverrideChange = useCallback((value: string) => {
    const model = value === GLOBAL_SENTINEL ? null : value;
    // Stale cross-combo prevention (global handler mirror): when the new
    // effective model entry resolves and excludes the saved effort override,
    // clear it in the SAME PATCH. Unresolved entry (fetch failed) never clears.
    const effortOverride = settings?.codexEffortOverride;
    const effectiveModelId = model ?? globalPrefs.codexDefaultModel ?? '';
    const entry = resolveCodexEffortSource(codexModels, effectiveModelId);
    const clearEffort = !!effortOverride && !!entry
      && !(entry.supportedReasoningEfforts ?? []).includes(effortOverride);
    // BS-31: same-PATCH clear for a stale speed-tier override, with a notice
    // naming the dropped tier (louder than the effort precedent by design).
    const tierOverride = settings?.codexServiceTierOverride;
    const clearTier = !!tierOverride && !!entry
      && !(entry.serviceTiers ?? []).some((tier) => tier.id === tierOverride);
    handleUpdateSetting({
      codexModelOverride: model,
      ...(clearEffort ? { codexEffortOverride: null } : {}),
      ...(clearTier ? { codexServiceTierOverride: null } : {}),
    });
    if (clearTier) toast.info(t('global.codexServiceTierCleared', { tier: codexServiceTierName(codexModels, tierOverride) }));
  }, [handleUpdateSetting, settings, globalPrefs.codexDefaultModel, codexModels, t]);

  const handleCodexEffortOverrideChange = useCallback((value: string) => {
    handleUpdateSetting({
      codexEffortOverride: value === GLOBAL_SENTINEL ? null : value,
    });
  }, [handleUpdateSetting]);

  const handleCodexServiceTierOverrideChange = useCallback((value: string) => {
    handleUpdateSetting({
      codexServiceTierOverride: value === GLOBAL_SENTINEL ? null : value,
    });
  }, [handleUpdateSetting]);

  const handleCodexApprovalOverrideChange = useCallback((value: string) => {
    handleUpdateSetting({
      codexApprovalPolicyOverride: value === GLOBAL_SENTINEL ? null : value as CodexApprovalPolicy,
    });
  }, [handleUpdateSetting]);

  const handleCodexSandboxOverrideChange = useCallback((value: string) => {
    if (value === 'danger-full-access' && !window.confirm(t('confirm.codexDangerSandbox'))) {
      return;
    }
    handleUpdateSetting({
      codexSandboxPolicyOverride: value === GLOBAL_SENTINEL ? null : value as CodexSandboxPolicy,
    });
  }, [handleUpdateSetting, t]);

  const handleCodexMaxAgentThreadsOverrideChange = useCallback((value: string) => {
    handleUpdateSetting({
      codexMaxAgentThreadsOverride: value === GLOBAL_SENTINEL ? null : Number(value),
    });
  }, [handleUpdateSetting]);

  const handleResetAll = useCallback(() => {
    const confirmed = window.confirm(t('confirm.resetAllSettings'));
    if (!confirmed) return;

    handleUpdateSetting({
      modelOverride: null,
      permissionModeOverride: null,
      engineModeOverride: null,
      providerOverride: null,
      codexModelOverride: null,
      codexEffortOverride: null,
      codexServiceTierOverride: null,
      codexApprovalPolicyOverride: null,
      codexSandboxPolicyOverride: null,
      codexMaxAgentThreadsOverride: null,
      hidden: false,
    }, t('toast.resetToGlobal'));
  }, [handleUpdateSetting, t]);

  const overrides = settings?._overrides ?? [];
  const hasOverrides = overrides.length > 0 || settings?.hidden === true;
  const globalModel = globalPrefs.defaultModel ?? '';
  const globalPermission = globalPrefs.permissionMode ?? DEFAULT_PERMISSION_MODE;
  const globalEngine = globalPrefs.engineMode ?? 'sdk';
  const globalProvider: EngineProvider = globalPrefs.defaultProvider ?? 'claude';

  // Current model value for select
  const modelSelectValue = settings?.modelOverride !== undefined
    ? (settings.modelOverride ?? '')
    : GLOBAL_SENTINEL;

  // Current permission value for radio
  const permissionValue = settings?.permissionModeOverride !== undefined
    ? settings.permissionModeOverride
    : GLOBAL_SENTINEL;
  const permissionOptions = permissionValue === BYPASS_PERMISSION_OPTION.value
    ? [...PERMISSION_OPTIONS, BYPASS_PERMISSION_OPTION]
    : PERMISSION_OPTIONS;

  // Current engine value for radio
  const engineValue = settings?.engineModeOverride !== undefined
    ? settings.engineModeOverride
    : GLOBAL_SENTINEL;

  // Current provider value for radio (Story 44.2)
  const providerValue = settings?.providerOverride !== undefined
    ? settings.providerOverride
    : GLOBAL_SENTINEL;

  // ── Story 44.3: codex override select values. The override fields are never
  // '' (API-rejected), so defined = a real pick, undefined = follow global.
  const codexModelValue = settings?.codexModelOverride !== undefined
    ? settings.codexModelOverride
    : GLOBAL_SENTINEL;
  const codexEffortValue = settings?.codexEffortOverride !== undefined
    ? settings.codexEffortOverride
    : GLOBAL_SENTINEL;
  const codexServiceTierValue = settings?.codexServiceTierOverride !== undefined
    ? settings.codexServiceTierOverride
    : GLOBAL_SENTINEL;
  const codexApprovalValue = settings?.codexApprovalPolicyOverride !== undefined
    ? settings.codexApprovalPolicyOverride
    : GLOBAL_SENTINEL;
  const codexSandboxValue = settings?.codexSandboxPolicyOverride !== undefined
    ? settings.codexSandboxPolicyOverride
    : GLOBAL_SENTINEL;
  const codexMaxAgentThreadsValue = settings?.codexMaxAgentThreadsOverride !== undefined
    ? String(settings.codexMaxAgentThreadsOverride)
    : GLOBAL_SENTINEL;
  // Effort options bind to the project's EFFECTIVE codex model (override >
  // global > catalog config-default entry) — Task 3.1's resolution, project-scoped.
  const codexEffectiveModelId = (settings?.codexModelOverride ?? globalPrefs.codexDefaultModel) ?? '';
  const codexEffortLevels = resolveCodexEffortSource(codexModels, codexEffectiveModelId)?.supportedReasoningEfforts ?? [];
  const codexServiceTiers = resolveCodexEffortSource(codexModels, codexEffectiveModelId)?.serviceTiers ?? [];
  // "Use global default (current: X)" labels — global value or the floor label.
  const globalCodexModelLabel = globalPrefs.codexDefaultModel
    ? ((codexModels ?? []).find((m) => m.id === globalPrefs.codexDefaultModel)?.displayName ?? globalPrefs.codexDefaultModel)
    : t('global.codexModelConfigDefault');
  const globalCodexEffortLabel = globalPrefs.codexDefaultEffort || t('global.codexEffortConfigDefault');
  const globalCodexServiceTierLabel = globalPrefs.codexDefaultServiceTier
    ? codexServiceTierName(codexModels, globalPrefs.codexDefaultServiceTier)
    : t('global.codexServiceTierConfigDefault');
  // "current: X" must name the policy a session would ACTUALLY get, so the
  // 'latest' sentinel is resolved to its remembered pick before labelling.
  const globalCodexApprovalLabel =
    resolveCodexPolicyDefault(globalPrefs.codexDefaultApprovalPolicy, globalPrefs.lastCodexApprovalPolicy)
    ?? DEFAULT_CODEX_APPROVAL_POLICY;
  const globalCodexSandboxLabel =
    resolveCodexPolicyDefault(globalPrefs.codexDefaultSandboxPolicy, globalPrefs.lastCodexSandboxPolicy)
    ?? DEFAULT_CODEX_SANDBOX_POLICY;
  const globalCodexMaxAgentThreadsLabel = globalPrefs.codexMaxAgentThreads !== undefined
    ? String(globalPrefs.codexMaxAgentThreads)
    : t('global.codexMaxAgentThreadsConfigDefault');

  return (
    <div className="space-y-8">
      <SettingsSyncNotice />

      {/* Loading State */}
      {loading && (
        <div className="flex items-center gap-2 text-gray-500 dark:text-gray-300">
          <Loader2 className="w-4 h-4 animate-spin" />
          <span className="text-sm">{t('project.loading')}</span>
        </div>
      )}

      {/* Error State */}
      {error && !loading && (
        <div className="text-sm text-red-600 dark:text-red-400">
          {error}
          <button
            type="button"
            onClick={() => setFetchKey((k) => k + 1)}
            className="ml-2 underline hover:no-underline"
          >
            {t('project.retry')}
          </button>
        </div>
      )}

      {/* Settings Form */}
      {settings && !loading && !error && (
        <>
          {settings.guardedRecordUnreadable && <GuardedRecordUnreadableNotice testId="project-settings-guarded-unreadable" heldByMove={settings.guardedRecordHeldByMove === true} />}
          {externalChange.pendingKeys.length > 0 && (
            <ExternalChangeNotice
              lines={settingsExternalChangeLines(settings.externalChanges, PROJECT_SCREEN_PROTECTED_KEYS, t)}
              busy={externalChange.busy}
              onAccept={() => void externalChange.accept()}
              onDiscard={() => void externalChange.discard()}
              testId="project-settings-external-change"
            />
          )}

          {/* Model Override */}
          <div>
            <label
              htmlFor="project-model"
              className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
            >
              {t('project.modelOverride')}
              {overrides.includes('modelOverride') && (
                <span className="ml-2 text-xs text-blue-600 dark:text-blue-400 font-normal">
                  {t('project.projectOverride')}
                </span>
              )}
            </label>
            <select
              id="project-model"
              value={modelSelectValue}
              onChange={(e) => handleModelChange(e.target.value)}
              disabled={updating}
              className="w-full sm:w-auto sm:min-w-[20rem] max-w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                         bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                         focus:outline-none focus:ring-2 focus:ring-blue-500
                         disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <option value={GLOBAL_SENTINEL}>
                {t('project.useGlobalDefault', { value: getModelDisplayLabel(globalModel, t) })}
              </option>
              {getVisibleModelGroups(globalPrefs.allowCreditOnlyModels ?? false, modelSelectValue, subscriptionTier).map((group) => (
                <optgroup key={group.label} label={modelGroupLabel(group, t)}>
                  {group.models.map((model) => {
                    const description = modelOptionDescription(model, t);
                    return (
                      <option key={model.value} value={model.value}>
                        {modelOptionLabel(model, t)}{description ? ` \u2014 ${description}` : ''}
                        {modelBillsToCreditsNow(model.value, subscriptionTier, scopedWeekly) ? ' · Credit' : ''}
                      </option>
                    );
                  })}
                </optgroup>
              ))}
            </select>
          </div>

          {/* Permission Mode Override */}
          <fieldset>
            <legend className="text-sm font-medium text-gray-900 dark:text-white mb-3">
              {t('project.permissionOverride')}
              {overrides.includes('permissionModeOverride') && (
                <span className="ml-2 text-xs text-blue-600 dark:text-blue-400 font-normal">
                  {t('project.projectOverride')}
                </span>
              )}
            </legend>
            <div className="space-y-2">
              {/* Global default option */}
              <label
                className={`
                  relative flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors
                  ${permissionValue === GLOBAL_SENTINEL
                    ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20'
                    : 'border-gray-300 dark:border-surface-line-strong hover:bg-gray-50 dark:hover:bg-surface-raised'
                  }
                `}
              >
                <input
                  type="radio"
                  name="projectPermissionMode"
                  value={GLOBAL_SENTINEL}
                  checked={permissionValue === GLOBAL_SENTINEL}
                  onChange={() => handlePermissionChange(GLOBAL_SENTINEL)}
                  disabled={updating}
                  className="sr-only"
                />
                <div className={`w-4 h-4 mt-0.5 rounded-full border-2 flex-shrink-0 flex items-center justify-center ${
                  permissionValue === GLOBAL_SENTINEL
                    ? 'border-blue-500'
                    : 'border-gray-400 dark:border-gray-500'
                } ${updating ? 'opacity-50' : ''}`}>
                  {permissionValue === GLOBAL_SENTINEL && (
                    <div className="w-2 h-2 rounded-full bg-blue-500" />
                  )}
                </div>
                <div>
                  <span className={`text-sm font-medium ${permissionValue === GLOBAL_SENTINEL ? 'text-blue-700 dark:text-blue-300' : 'text-gray-900 dark:text-white'}`}>
                    {t('project.useGlobalDefault', { value: getPermissionLabel(globalPermission as PermissionMode, t) })}
                  </span>
                </div>
              </label>

              {/* Permission options */}
              {permissionOptions.map((opt) => (
                <label
                  key={opt.value}
                  className={`
                    relative flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors
                    ${permissionValue === opt.value
                      ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20'
                      : 'border-gray-300 dark:border-surface-line-strong hover:bg-gray-50 dark:hover:bg-surface-raised'
                    }
                  `}
                >
                  <input
                    type="radio"
                    name="projectPermissionMode"
                    value={opt.value}
                    checked={permissionValue === opt.value}
                    onChange={() => handlePermissionChange(opt.value)}
                    disabled={updating}
                    className="sr-only"
                    aria-describedby={`project-perm-desc-${opt.value}`}
                  />
                  <div className={`w-4 h-4 mt-0.5 rounded-full border-2 flex-shrink-0 flex items-center justify-center ${
                    permissionValue === opt.value
                      ? 'border-blue-500'
                      : 'border-gray-400 dark:border-gray-500'
                  } ${updating ? 'opacity-50' : ''}`}>
                    {permissionValue === opt.value && (
                      <div className="w-2 h-2 rounded-full bg-blue-500" />
                    )}
                  </div>
                  <div>
                    <span className={`text-sm font-medium ${permissionValue === opt.value ? 'text-blue-700 dark:text-blue-300' : 'text-gray-900 dark:text-white'}`}>
                      {t(opt.labelKey)}
                    </span>
                    <p
                      id={`project-perm-desc-${opt.value}`}
                      className="text-xs text-gray-500 dark:text-gray-300 mt-0.5"
                    >
                      {t(opt.descKey)}
                    </p>
                  </div>
                </label>
              ))}
            </div>
          </fieldset>

          {/* Default engine PROVIDER Override (Story 44.2 — per-project birth engine
              for new sessions). Sits above the transmission override, mirroring the
              global section's ordering (which engine > how we talk to Claude). */}
          <fieldset>
            <legend className="text-sm font-medium text-gray-900 dark:text-white mb-3">
              {t('project.providerOverride')}
              {overrides.includes('providerOverride') && (
                <span className="ml-2 text-xs text-blue-600 dark:text-blue-400 font-normal">
                  {t('project.projectOverride')}
                </span>
              )}
            </legend>
            <div className="space-y-2">
              {/* Global default option */}
              <label
                className={`
                  relative flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors
                  ${providerValue === GLOBAL_SENTINEL
                    ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20'
                    : 'border-gray-300 dark:border-surface-line-strong hover:bg-gray-50 dark:hover:bg-surface-raised'
                  }
                `}
              >
                <input
                  type="radio"
                  name="projectProvider"
                  value={GLOBAL_SENTINEL}
                  checked={providerValue === GLOBAL_SENTINEL}
                  onChange={() => handleProviderChange(GLOBAL_SENTINEL)}
                  disabled={updating}
                  className="sr-only"
                />
                <div className={`w-4 h-4 mt-0.5 rounded-full border-2 flex-shrink-0 flex items-center justify-center ${
                  providerValue === GLOBAL_SENTINEL
                    ? 'border-blue-500'
                    : 'border-gray-400 dark:border-gray-500'
                } ${updating ? 'opacity-50' : ''}`}>
                  {providerValue === GLOBAL_SENTINEL && (
                    <div className="w-2 h-2 rounded-full bg-blue-500" />
                  )}
                </div>
                <div>
                  <span className={`text-sm font-medium ${providerValue === GLOBAL_SENTINEL ? 'text-blue-700 dark:text-blue-300' : 'text-gray-900 dark:text-white'}`}>
                    {t('project.useGlobalDefault', { value: getProviderLabel(globalProvider) })}
                  </span>
                </div>
              </label>

              {/* Provider options */}
              {PROVIDER_OPTIONS.map((opt) => (
                <label
                  key={opt.value}
                  className={`
                    relative flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors
                    ${providerValue === opt.value
                      ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20'
                      : 'border-gray-300 dark:border-surface-line-strong hover:bg-gray-50 dark:hover:bg-surface-raised'
                    }
                  `}
                >
                  <input
                    type="radio"
                    name="projectProvider"
                    value={opt.value}
                    checked={providerValue === opt.value}
                    onChange={() => handleProviderChange(opt.value)}
                    disabled={updating}
                    className="sr-only"
                    aria-describedby={`project-provider-desc-${opt.value}`}
                  />
                  <div className={`w-4 h-4 mt-0.5 rounded-full border-2 flex-shrink-0 flex items-center justify-center ${
                    providerValue === opt.value
                      ? 'border-blue-500'
                      : 'border-gray-400 dark:border-gray-500'
                  } ${updating ? 'opacity-50' : ''}`}>
                    {providerValue === opt.value && (
                      <div className="w-2 h-2 rounded-full bg-blue-500" />
                    )}
                  </div>
                  <div>
                    <span className={`text-sm font-medium ${providerValue === opt.value ? 'text-blue-700 dark:text-blue-300' : 'text-gray-900 dark:text-white'}`}>
                      {opt.label}
                    </span>
                    <p
                      id={`project-provider-desc-${opt.value}`}
                      className="text-xs text-gray-500 dark:text-gray-300 mt-0.5"
                    >
                      {t(opt.descKey)}
                    </p>
                  </div>
                </label>
              ))}
            </div>
          </fieldset>

          {/* Engine Mode Override (Epic 33 — per-project Claude transmission choice)

              ISSUE-132: hidden while CLI mode is blocked. The global picker is gone
              for the same reason, and with only SDK reachable this fieldset would
              offer a per-project choice between "global (SDK)" and "SDK". A saved
              `engineModeOverride: 'cli'` stays on disk and simply reads back as SDK. */}
          {!CLI_ENGINE_MODE_BLOCKED && (
          <fieldset>
            <legend className="text-sm font-medium text-gray-900 dark:text-white mb-3">
              {t('project.engineModeOverride')}
              {overrides.includes('engineModeOverride') && (
                <span className="ml-2 text-xs text-blue-600 dark:text-blue-400 font-normal">
                  {t('project.projectOverride')}
                </span>
              )}
            </legend>
            <div className="space-y-2">
              {/* Global default option */}
              <label
                className={`
                  relative flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors
                  ${engineValue === GLOBAL_SENTINEL
                    ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20'
                    : 'border-gray-300 dark:border-surface-line-strong hover:bg-gray-50 dark:hover:bg-surface-raised'
                  }
                `}
              >
                <input
                  type="radio"
                  name="projectEngineMode"
                  value={GLOBAL_SENTINEL}
                  checked={engineValue === GLOBAL_SENTINEL}
                  onChange={() => handleEngineModeChange(GLOBAL_SENTINEL)}
                  disabled={updating}
                  className="sr-only"
                />
                <div className={`w-4 h-4 mt-0.5 rounded-full border-2 flex-shrink-0 flex items-center justify-center ${
                  engineValue === GLOBAL_SENTINEL
                    ? 'border-blue-500'
                    : 'border-gray-400 dark:border-gray-500'
                } ${updating ? 'opacity-50' : ''}`}>
                  {engineValue === GLOBAL_SENTINEL && (
                    <div className="w-2 h-2 rounded-full bg-blue-500" />
                  )}
                </div>
                <div>
                  <span className={`text-sm font-medium ${engineValue === GLOBAL_SENTINEL ? 'text-blue-700 dark:text-blue-300' : 'text-gray-900 dark:text-white'}`}>
                    {t('project.useGlobalDefault', { value: getEngineLabel(globalEngine, t) })}
                  </span>
                </div>
              </label>

              {/* Engine options */}
              {ENGINE_OPTIONS.map((opt) => (
                <label
                  key={opt.value}
                  className={`
                    relative flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors
                    ${engineValue === opt.value
                      ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20'
                      : 'border-gray-300 dark:border-surface-line-strong hover:bg-gray-50 dark:hover:bg-surface-raised'
                    }
                  `}
                >
                  <input
                    type="radio"
                    name="projectEngineMode"
                    value={opt.value}
                    checked={engineValue === opt.value}
                    onChange={() => handleEngineModeChange(opt.value)}
                    disabled={updating}
                    className="sr-only"
                    aria-describedby={`project-engine-desc-${opt.value}`}
                  />
                  <div className={`w-4 h-4 mt-0.5 rounded-full border-2 flex-shrink-0 flex items-center justify-center ${
                    engineValue === opt.value
                      ? 'border-blue-500'
                      : 'border-gray-400 dark:border-gray-500'
                  } ${updating ? 'opacity-50' : ''}`}>
                    {engineValue === opt.value && (
                      <div className="w-2 h-2 rounded-full bg-blue-500" />
                    )}
                  </div>
                  <div>
                    <span className="flex items-center gap-1.5 flex-wrap">
                      <span className={`text-sm font-medium ${engineValue === opt.value ? 'text-blue-700 dark:text-blue-300' : 'text-gray-900 dark:text-white'}`}>
                        {t(opt.labelKey)}
                      </span>
                      <EngineModeBadge tone={opt.badgeTone} />
                    </span>
                    <EngineModeDescription
                      descKey={opt.descKey}
                      id={`project-engine-desc-${opt.value}`}
                      className="mt-1"
                    />
                  </div>
                </label>
              ))}
            </div>
          </fieldset>
          )}

          {/* ── Story 44.3: Codex defaults override cluster — 4 selects in the
              modelOverride select idiom (radio-card ×4 would be oversized).
              First option = follow global; picked values PATCH per-field; ''
              is never sent (the API rejects it). Codex not connected ⇒ the
              whole cluster becomes the connect guide (saved values kept). */}
          {codexStatus && !codexConnected ? (
            <EngineConnectNotice message={t('global.codexNotConnected')} testId="project-codex-connect-notice" to="/settings/account/codex" />
          ) : (
            <>
              {/* Codex model override */}
              <div>
                <label
                  htmlFor="project-codex-model"
                  className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
                >
                  {t('project.codexModelOverride')}
                  {overrides.includes('codexModelOverride') && (
                    <span className="ml-2 text-xs text-blue-600 dark:text-blue-400 font-normal">
                      {t('project.projectOverride')}
                    </span>
                  )}
                </label>
                <select
                  id="project-codex-model"
                  data-testid="project-codex-model"
                  value={codexModelValue}
                  onChange={(e) => handleCodexModelOverrideChange(e.target.value)}
                  disabled={updating}
                  className="w-full sm:w-auto sm:min-w-[20rem] max-w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                             bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                             focus:outline-none focus:ring-2 focus:ring-blue-500
                             disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <option value={GLOBAL_SENTINEL}>
                    {t('project.useGlobalDefault', { value: globalCodexModelLabel })}
                  </option>
                  {(codexModels ?? []).map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.displayName}
                    </option>
                  ))}
                  {typeof codexModelValue === 'string' && codexModelValue !== GLOBAL_SENTINEL
                    && !(codexModels ?? []).some((m) => m.id === codexModelValue) && (
                    <option value={codexModelValue}>{codexModelValue}</option>
                  )}
                </select>
                {codexModelsFetchFailed && (
                  <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
                    {t('global.codexModelListError')}
                  </p>
                )}
              </div>

              {/* Codex reasoning-effort override — tokens verbatim (BS-13) */}
              <div>
                <label
                  htmlFor="project-codex-effort"
                  className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
                >
                  {t('project.codexEffortOverride')}
                  {overrides.includes('codexEffortOverride') && (
                    <span className="ml-2 text-xs text-blue-600 dark:text-blue-400 font-normal">
                      {t('project.projectOverride')}
                    </span>
                  )}
                </label>
                <select
                  id="project-codex-effort"
                  data-testid="project-codex-effort"
                  value={codexEffortValue}
                  onChange={(e) => handleCodexEffortOverrideChange(e.target.value)}
                  disabled={updating}
                  className="w-full sm:w-auto sm:min-w-[20rem] max-w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                             bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                             focus:outline-none focus:ring-2 focus:ring-blue-500
                             disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <option value={GLOBAL_SENTINEL}>
                    {t('project.useGlobalDefault', { value: globalCodexEffortLabel })}
                  </option>
                  {codexEffortLevels.map((level) => (
                    <option key={level} value={level}>
                      {level}
                    </option>
                  ))}
                  {typeof codexEffortValue === 'string' && codexEffortValue !== GLOBAL_SENTINEL
                    && !codexEffortLevels.includes(codexEffortValue) && (
                    <option value={codexEffortValue}>{codexEffortValue}</option>
                  )}
                </select>
              </div>

              {/* Codex speed-tier override (BS-31) — catalog tiers of the effective model */}
              <div>
                <label
                  htmlFor="project-codex-service-tier"
                  className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
                >
                  {t('project.codexServiceTierOverride')}
                  {overrides.includes('codexServiceTierOverride') && (
                    <span className="ml-2 text-xs text-blue-600 dark:text-blue-400 font-normal">
                      {t('project.projectOverride')}
                    </span>
                  )}
                </label>
                <select
                  id="project-codex-service-tier"
                  data-testid="project-codex-service-tier"
                  value={codexServiceTierValue}
                  onChange={(e) => handleCodexServiceTierOverrideChange(e.target.value)}
                  disabled={updating}
                  className="w-full sm:w-auto sm:min-w-[20rem] max-w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                             bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                             focus:outline-none focus:ring-2 focus:ring-blue-500
                             disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <option value={GLOBAL_SENTINEL}>
                    {t('project.useGlobalDefault', { value: globalCodexServiceTierLabel })}
                  </option>
                  {codexServiceTiers.map((tier) => (
                    <option key={tier.id} value={tier.id}>
                      {codexServiceTierLabel(tier)}
                    </option>
                  ))}
                  {typeof codexServiceTierValue === 'string' && codexServiceTierValue !== GLOBAL_SENTINEL
                    && !codexServiceTiers.some((tier) => tier.id === codexServiceTierValue) && (
                    <option value={codexServiceTierValue}>{codexServiceTierValue}</option>
                  )}
                </select>
              </div>

              {/* Codex approval-policy override */}
              <div>
                <label
                  htmlFor="project-codex-approval"
                  className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
                >
                  {t('project.codexApprovalPolicyOverride')}
                  {overrides.includes('codexApprovalPolicyOverride') && (
                    <span className="ml-2 text-xs text-blue-600 dark:text-blue-400 font-normal">
                      {t('project.projectOverride')}
                    </span>
                  )}
                </label>
                <select
                  id="project-codex-approval"
                  data-testid="project-codex-approval"
                  value={codexApprovalValue}
                  onChange={(e) => handleCodexApprovalOverrideChange(e.target.value)}
                  disabled={updating}
                  className="w-full sm:w-auto sm:min-w-[20rem] max-w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                             bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                             focus:outline-none focus:ring-2 focus:ring-blue-500
                             disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <option value={GLOBAL_SENTINEL}>
                    {t('project.useGlobalDefault', { value: globalCodexApprovalLabel })}
                  </option>
                  {CODEX_APPROVAL_POLICIES.map((policy) => (
                    <option key={policy} value={policy}>
                      {policy}
                    </option>
                  ))}
                </select>
                {codexApprovalValue === 'auto' && (
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
                    {t('global.codexApprovalAutoDesc')}
                  </p>
                )}
                {codexApprovalValue === 'never' && (
                  <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
                    {t('global.codexApprovalNeverCaution')}
                  </p>
                )}
              </div>

              {/* Codex sandbox-policy override — danger confirm mirror */}
              <div>
                <label
                  htmlFor="project-codex-sandbox"
                  className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
                >
                  {t('project.codexSandboxPolicyOverride')}
                  {overrides.includes('codexSandboxPolicyOverride') && (
                    <span className="ml-2 text-xs text-blue-600 dark:text-blue-400 font-normal">
                      {t('project.projectOverride')}
                    </span>
                  )}
                </label>
                <select
                  id="project-codex-sandbox"
                  data-testid="project-codex-sandbox"
                  value={codexSandboxValue}
                  onChange={(e) => handleCodexSandboxOverrideChange(e.target.value)}
                  disabled={updating}
                  className="w-full sm:w-auto sm:min-w-[20rem] max-w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                             bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                             focus:outline-none focus:ring-2 focus:ring-blue-500
                             disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <option value={GLOBAL_SENTINEL}>
                    {t('project.useGlobalDefault', { value: globalCodexSandboxLabel })}
                  </option>
                  {CODEX_SANDBOX_POLICIES.map((policy) => (
                    <option key={policy} value={policy}>
                      {policy}
                    </option>
                  ))}
                </select>
                {codexSandboxValue === 'danger-full-access' && (
                  <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                    {t('global.codexSandboxDangerCaution')}
                  </p>
                )}
              </div>

              {/* Codex concurrent sub-agent limit override */}
              <div>
                <label
                  htmlFor="project-codex-max-agent-threads"
                  className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
                >
                  {t('project.codexMaxAgentThreadsOverride')}
                  {overrides.includes('codexMaxAgentThreadsOverride') && (
                    <span className="ml-2 text-xs text-blue-600 dark:text-blue-400 font-normal">
                      {t('project.projectOverride')}
                    </span>
                  )}
                </label>
                <select
                  id="project-codex-max-agent-threads"
                  data-testid="project-codex-max-agent-threads"
                  value={codexMaxAgentThreadsValue}
                  onChange={(e) => handleCodexMaxAgentThreadsOverrideChange(e.target.value)}
                  disabled={updating}
                  className="w-full sm:w-auto sm:min-w-[20rem] max-w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                             bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                             focus:outline-none focus:ring-2 focus:ring-blue-500
                             disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <option value={GLOBAL_SENTINEL}>
                    {t('project.useGlobalDefault', { value: globalCodexMaxAgentThreadsLabel })}
                  </option>
                  {CODEX_MAX_AGENT_THREADS_OPTIONS.map((n) => (
                    <option key={n} value={String(n)}>
                      {n}
                    </option>
                  ))}
                </select>
              </div>
            </>
          )}

          {/* Hidden Toggle */}
          <div>
            <label
              className="flex items-center gap-3 cursor-pointer"
            >
              <input
                type="checkbox"
                checked={settings.hidden ?? false}
                onChange={handleHiddenChange}
                disabled={updating}
                className="w-4 h-4 rounded border-gray-300 dark:border-surface-line-strong
                           text-blue-600 focus:ring-blue-500"
              />
              <span className="text-sm text-gray-900 dark:text-white">
                {t('project.hideInSidebar')}
              </span>
            </label>
          </div>

          {/* Reset to Global Defaults */}
          <div className="pt-4 border-t border-gray-300 dark:border-surface-line">
            <button
              type="button"
              onClick={handleResetAll}
              disabled={!hasOverrides || updating}
              aria-disabled={!hasOverrides || updating}
              className="px-4 py-2 text-sm font-medium rounded-lg transition-colors
                         text-red-700 dark:text-red-400 border border-red-300 dark:border-red-700
                         hover:bg-red-50 dark:hover:bg-red-900/20
                         disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {t('project.resetToGlobal')}
            </button>
            {!hasOverrides && (
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
                {t('project.noOverrides')}
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}
