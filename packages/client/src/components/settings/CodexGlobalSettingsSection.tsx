/**
 * CodexGlobalSettingsSection - Codex subpage of the Global Settings submenu.
 * Extracted from GlobalSettingsSection (Story 44.3 runtime defaults): the five
 * Codex axes — default model / reasoning effort / speed tier (BS-31) /
 * approval policy / sandbox policy — plus the concurrent sub-agent limit and
 * the question mode, which apply to every codex turn rather than seeding new
 * sessions. Values follow the chain absence semantics: the first option means
 * "unset" and deletes the preference field. When Codex is not connected the
 * whole cluster is replaced by the connect guide (saved values kept). The image
 * cleanup card (ISSUE-196) closes the page either way.
 */

import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { CodexImageCleanupCard } from './CodexImageCleanupCard';
import { useCodexStatus } from '../../hooks/useCodexStatus';
import {
  EngineConnectNotice,
  codexServiceTierLabel,
  codexServiceTierName,
  resolveCodexEffortSource,
  useCodexModelList,
} from './GlobalSettingsSection';
import type { CodexApprovalPolicy, CodexSandboxPolicy, CodexPolicyDefault } from '@hammoc/shared';
import {
  CODEX_APPROVAL_POLICIES,
  CODEX_SANDBOX_POLICIES,
  CODEX_POLICY_LATEST,
  CODEX_MAX_AGENT_THREADS_RANGE,
  resolveCodexPolicyDefault,
} from '@hammoc/shared';

/** Select options for the sub-agent limit (shared with the project override select). */
export const CODEX_MAX_AGENT_THREADS_OPTIONS = Array.from(
  { length: CODEX_MAX_AGENT_THREADS_RANGE.max - CODEX_MAX_AGENT_THREADS_RANGE.min + 1 },
  (_, i) => CODEX_MAX_AGENT_THREADS_RANGE.min + i,
);

export function CodexGlobalSettingsSection() {
  const { t } = useTranslation('settings');
  const { preferences, updatePreference } = usePreferencesStore();
  const { codexStatus } = useCodexStatus();
  const codexConnected = codexStatus?.cliInstalled === true && codexStatus?.authenticated === true;
  // Story 44.3: live codex model catalog for the defaults selects (AC5 source).
  const { models: codexModels, fetchFailed: codexModelsFetchFailed } = useCodexModelList();

  // ── Story 44.3: Codex defaults handlers. '' (the "config default" / "Hammoc
  // default" first option) saves as undefined → the debounced PATCH sends null
  // → the server merge DELETES the field. Absence is the only "unset" state —
  // '' is never persisted (AC2's Claude-'' trap sealed at the source).
  const handleCodexModelChange = useCallback((value: string) => {
    updatePreference('codexDefaultModel', value === '' ? undefined : value);
    // Stale cross-combo prevention: clear the saved effort when the NEW
    // model's entry resolves and excludes it. Never fires while unresolved
    // (fetch failed / catalog loading) — CodexModelSelector's auto-clear
    // precedent: no clears without data ground.
    const savedEffort = usePreferencesStore.getState().preferences.codexDefaultEffort;
    const entry = resolveCodexEffortSource(codexModels, value);
    if (savedEffort && entry && !(entry.supportedReasoningEfforts ?? []).includes(savedEffort)) {
      updatePreference('codexDefaultEffort', undefined);
    }
    toast.success(t('toast.settingChanged', { label: t('global.codexDefaultModel') }));
    // BS-31: same stale-combo clear for the speed tier, but LOUD — the notice
    // names the dropped tier (an unadvertised tier is silently dropped upstream).
    const savedTier = usePreferencesStore.getState().preferences.codexDefaultServiceTier;
    if (savedTier && entry && !(entry.serviceTiers ?? []).some((tier) => tier.id === savedTier)) {
      updatePreference('codexDefaultServiceTier', undefined);
      toast.info(t('global.codexServiceTierCleared', { tier: codexServiceTierName(codexModels, savedTier) }));
    }
  }, [updatePreference, codexModels, t]);

  const handleCodexEffortChange = useCallback((value: string) => {
    updatePreference('codexDefaultEffort', value === '' ? undefined : value);
    toast.success(t('toast.settingChanged', { label: t('global.codexDefaultEffort') }));
  }, [updatePreference, t]);

  const handleCodexServiceTierChange = useCallback((value: string) => {
    updatePreference('codexDefaultServiceTier', value === '' ? undefined : value);
    toast.success(t('toast.settingChanged', { label: t('global.codexDefaultServiceTier') }));
  }, [updatePreference, t]);

  const handleCodexApprovalChange = useCallback((value: string) => {
    updatePreference(
      'codexDefaultApprovalPolicy',
      value === '' ? undefined : value as CodexPolicyDefault<CodexApprovalPolicy>,
    );
    toast.success(t('toast.settingChanged', { label: t('global.codexDefaultApprovalPolicy') }));
  }, [updatePreference, t]);

  const handleCodexSandboxChange = useCallback((value: string) => {
    // danger-full-access lifts sandboxing for every future codex session by
    // default — explicit confirm before persisting (ProjectSettingsSection
    // resetAll confirm idiom + CodexControls danger-confirm spirit).
    if (value === 'danger-full-access' && !window.confirm(t('confirm.codexDangerSandbox'))) {
      return;
    }
    updatePreference(
      'codexDefaultSandboxPolicy',
      value === '' ? undefined : value as CodexPolicyDefault<CodexSandboxPolicy>,
    );
    toast.success(t('toast.settingChanged', { label: t('global.codexDefaultSandboxPolicy') }));
  }, [updatePreference, t]);

  const handleCodexMaxAgentThreadsChange = useCallback((value: string) => {
    updatePreference('codexMaxAgentThreads', value === '' ? undefined : Number(value));
    toast.success(t('toast.settingChanged', { label: t('global.codexMaxAgentThreads') }));
  }, [updatePreference, t]);

  const handleCodexQuestionModeChange = useCallback((value: string) => {
    updatePreference('codexAsyncQuestions', value === 'async' ? true : undefined);
    toast.success(t('toast.settingChanged', { label: t('global.codexQuestionMode') }));
  }, [updatePreference, t]);

  // What the two policy selects will ACTUALLY hand a new session — 'latest'
  // resolved through the remembered pick. The caution notes below key off this
  // rather than the raw preference, so choosing "Last Used" while `never` /
  // `danger-full-access` is remembered still warns instead of going quiet.
  const effectiveApproval = resolveCodexPolicyDefault(
    preferences.codexDefaultApprovalPolicy,
    preferences.lastCodexApprovalPolicy,
  );
  const effectiveSandbox = resolveCodexPolicyDefault(
    preferences.codexDefaultSandboxPolicy,
    preferences.lastCodexSandboxPolicy,
  );
  const defaultModelTiers = resolveCodexEffortSource(codexModels, preferences.codexDefaultModel ?? '')?.serviceTiers ?? [];

  return (
    <div className="space-y-8">
      {codexStatus && !codexConnected ? (
        <EngineConnectNotice message={t('global.codexNotConnected')} testId="codex-defaults-connect-notice" to="/settings/account/codex" />
      ) : (
        <>
          {/* Codex default model — live catalog, config-default first option */}
          <div>
            <label
              htmlFor="codex-default-model"
              className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
            >
              {t('global.codexDefaultModel')}
            </label>
            <select
              id="codex-default-model"
              data-testid="codex-default-model"
              value={preferences.codexDefaultModel ?? ''}
              onChange={(e) => handleCodexModelChange(e.target.value)}
              className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                         bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                         focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              <option value="">{t('global.codexModelConfigDefault')}</option>
              {(codexModels ?? []).map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName}
                </option>
              ))}
              {/* Saved model missing from the (account-filtered) live list —
                  keep the select truthful with a verbatim extra option */}
              {preferences.codexDefaultModel && !(codexModels ?? []).some((m) => m.id === preferences.codexDefaultModel) && (
                <option value={preferences.codexDefaultModel}>{preferences.codexDefaultModel}</option>
              )}
            </select>
            {codexModelsFetchFailed && (
              <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
                {t('global.codexModelListError')}
              </p>
            )}
          </div>

          {/* Codex default reasoning effort — options from the resolved model
              entry's catalog levels, tokens VERBATIM (BS-13 open vocabulary) */}
          <div>
            <label
              htmlFor="codex-default-effort"
              className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
            >
              {t('global.codexDefaultEffort')}
            </label>
            <select
              id="codex-default-effort"
              data-testid="codex-default-effort"
              value={preferences.codexDefaultEffort ?? ''}
              onChange={(e) => handleCodexEffortChange(e.target.value)}
              className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                         bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                         focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              <option value="">{t('global.codexEffortConfigDefault')}</option>
              {(resolveCodexEffortSource(codexModels, preferences.codexDefaultModel ?? '')?.supportedReasoningEfforts ?? []).map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
              {preferences.codexDefaultEffort
                && !(resolveCodexEffortSource(codexModels, preferences.codexDefaultModel ?? '')?.supportedReasoningEfforts ?? []).includes(preferences.codexDefaultEffort) && (
                <option value={preferences.codexDefaultEffort}>{preferences.codexDefaultEffort}</option>
              )}
            </select>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
              {t('global.codexDefaultEffortDesc')}
            </p>
          </div>

          {/* Codex default speed tier (BS-31) — options from the resolved model
              entry's catalog tiers; names/descriptions upstream text, untranslated */}
          <div>
            <label
              htmlFor="codex-default-service-tier"
              className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
            >
              {t('global.codexDefaultServiceTier')}
            </label>
            <select
              id="codex-default-service-tier"
              data-testid="codex-default-service-tier"
              value={preferences.codexDefaultServiceTier ?? ''}
              onChange={(e) => handleCodexServiceTierChange(e.target.value)}
              className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                         bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                         focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              <option value="">{t('global.codexServiceTierConfigDefault')}</option>
              {defaultModelTiers.map((tier) => (
                <option key={tier.id} value={tier.id}>
                  {codexServiceTierLabel(tier)}
                </option>
              ))}
              {preferences.codexDefaultServiceTier
                && !defaultModelTiers.some((tier) => tier.id === preferences.codexDefaultServiceTier) && (
                <option value={preferences.codexDefaultServiceTier}>{preferences.codexDefaultServiceTier}</option>
              )}
            </select>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
              {t('global.codexDefaultServiceTierDesc')}
            </p>
          </div>

          {/* Codex default approval policy — closed vocabulary, tokens verbatim */}
          <div>
            <label
              htmlFor="codex-default-approval"
              className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
            >
              {t('global.codexDefaultApprovalPolicy')}
            </label>
            <select
              id="codex-default-approval"
              data-testid="codex-default-approval"
              value={preferences.codexDefaultApprovalPolicy ?? ''}
              onChange={(e) => handleCodexApprovalChange(e.target.value)}
              className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                         bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                         focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              <option value="">{t('global.codexApprovalHammocDefault')}</option>
              <option value={CODEX_POLICY_LATEST}>{t('global.codexPolicyLatest')}</option>
              {CODEX_APPROVAL_POLICIES.map((policy) => (
                <option key={policy} value={policy}>
                  {policy}
                </option>
              ))}
            </select>
            {preferences.codexDefaultApprovalPolicy === CODEX_POLICY_LATEST && (
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
                {t('global.codexPolicyLatestDesc')}
              </p>
            )}
            {effectiveApproval === 'auto' && (
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
                {t('global.codexApprovalAutoDesc')}
              </p>
            )}
            {effectiveApproval === 'never' && (
              <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
                {t('global.codexApprovalNeverCaution')}
              </p>
            )}
          </div>

          {/* Codex default sandbox policy — danger-full-access needs a confirm */}
          <div>
            <label
              htmlFor="codex-default-sandbox"
              className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
            >
              {t('global.codexDefaultSandboxPolicy')}
            </label>
            <select
              id="codex-default-sandbox"
              data-testid="codex-default-sandbox"
              value={preferences.codexDefaultSandboxPolicy ?? ''}
              onChange={(e) => handleCodexSandboxChange(e.target.value)}
              className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                         bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                         focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              <option value="">{t('global.codexSandboxHammocDefault')}</option>
              <option value={CODEX_POLICY_LATEST}>{t('global.codexPolicyLatest')}</option>
              {CODEX_SANDBOX_POLICIES.map((policy) => (
                <option key={policy} value={policy}>
                  {policy}
                </option>
              ))}
            </select>
            {preferences.codexDefaultSandboxPolicy === CODEX_POLICY_LATEST && (
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
                {t('global.codexPolicyLatestDesc')}
              </p>
            )}
            {effectiveSandbox === 'danger-full-access' && (
              <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                {t('global.codexSandboxDangerCaution')}
              </p>
            )}
          </div>

          {/* Codex concurrent sub-agent limit — passed to every app-server spawn */}
          <div>
            <label
              htmlFor="codex-max-agent-threads"
              className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
            >
              {t('global.codexMaxAgentThreads')}
            </label>
            <select
              id="codex-max-agent-threads"
              data-testid="codex-max-agent-threads"
              value={preferences.codexMaxAgentThreads ?? ''}
              onChange={(e) => handleCodexMaxAgentThreadsChange(e.target.value)}
              className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                         bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                         focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              <option value="">{t('global.codexMaxAgentThreadsConfigDefault')}</option>
              {CODEX_MAX_AGENT_THREADS_OPTIONS.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
              {t('global.codexMaxAgentThreadsDesc')}
            </p>
          </div>

          {/* Codex question mode — wait for the answer (default) or ask and keep working */}
          <div>
            <label
              htmlFor="codex-question-mode"
              className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
            >
              {t('global.codexQuestionMode')}
            </label>
            <select
              id="codex-question-mode"
              data-testid="codex-question-mode"
              value={preferences.codexAsyncQuestions ? 'async' : ''}
              onChange={(e) => handleCodexQuestionModeChange(e.target.value)}
              className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                         bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                         focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              <option value="">{t('global.codexQuestionModeWait')}</option>
              <option value="async">{t('global.codexQuestionModeAsync')}</option>
            </select>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
              {t('global.codexQuestionModeDesc')}
            </p>
          </div>
        </>
      )}
      {/* ISSUE-196: works without a signed-in Codex — it only touches the records on disk */}
      <CodexImageCleanupCard />
    </div>
  );
}
