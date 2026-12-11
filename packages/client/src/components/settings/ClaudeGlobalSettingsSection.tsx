/**
 * ClaudeGlobalSettingsSection - Claude subpage of the Global Settings submenu.
 * Extracted from GlobalSettingsSection: every control here applies to Claude
 * sessions only — the transmission mode (sdk/cli), the default model/effort
 * pair behind the connect gate (Story 44.3), the credit-only model gate, the
 * resident-engine bounds (Epic 38 SDK process residency), the permission-mode
 * axis (default mode / bypass safety-check auto-approve / cross-browser sync —
 * codex sessions store the mode inertly and run on their own approval/sandbox
 * axes), the chat inactivity timeout (SDK-turn safeguard; codex/CLI turns run
 * no inactivity timer), and the background-wait pair (codex has no background
 * tasks).
 */

import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { useCliStatus } from '../../hooks/useCliStatus';
import { getVisibleModelGroups, useActiveSubscriptionTier } from '../ModelSelector';
import { EngineModeBadge } from './EngineModeBadge';
import { EngineModeDescription } from './EngineModeDescription';
import { EngineConnectNotice } from './GlobalSettingsSection';
import { debugLogger } from '../../utils/debugLogger';
import type { EngineMode, PermissionMode, ThinkingEffort } from '@hammoc/shared';
import { DEFAULT_PERMISSION_MODE, resolveSessionPermissionMemory } from '@hammoc/shared';
import { CLI_ENGINE_MODE_BLOCKED, isClaudeAvailable, modelBillsToCreditsNow } from '@hammoc/shared';
import {
  resolveBackgroundStaleNoticeMinutes,
  resolveBackgroundWatchdogMinutes,
  resolveChatTimeoutMs,
  resolveSdkIdleTimeoutMs,
  resolveSdkMaxResidentEngines,
} from '@hammoc/shared';
import { useChatStore } from '../../stores/chatStore';
import { PERMISSION_MODE_OPTIONS } from './permissionModeOptions';

const EFFORT_OPTIONS: { value: ThinkingEffort; labelKey: string }[] = [
  { value: 'low', labelKey: 'advanced.effortOption.low' },
  { value: 'medium', labelKey: 'advanced.effortOption.medium' },
  { value: 'high', labelKey: 'advanced.effortOption.high' },
  { value: 'xhigh', labelKey: 'advanced.effortOption.xhigh' },
  { value: 'max', labelKey: 'advanced.effortOption.max' },
];

const RESIDENT_MAX_OPTIONS = [
  { value: 4, labelKey: 'global.residentMaxOption.n4' },
  { value: 8, labelKey: 'global.residentMaxOption.n8' },
  { value: 16, labelKey: 'global.residentMaxOption.n16' },
  { value: 32, labelKey: 'global.residentMaxOption.n32' },
  { value: 64, labelKey: 'global.residentMaxOption.n64' },
] as const;

const RESIDENT_IDLE_OPTIONS = [
  { value: 300000, labelKey: 'global.residentIdleOption.5m' },
  { value: 600000, labelKey: 'global.residentIdleOption.10m' },
  { value: 900000, labelKey: 'global.residentIdleOption.15mDefault' },
  { value: 1800000, labelKey: 'global.residentIdleOption.30m' },
  { value: 3600000, labelKey: 'global.residentIdleOption.60m' },
] as const;

const CHAT_TIMEOUT_OPTIONS = [
  { value: 60000, labelKey: 'global.timeoutOption.1m' },
  { value: 180000, labelKey: 'global.timeoutOption.3m' },
  { value: 300000, labelKey: 'global.timeoutOption.5mDefault' },
  { value: 600000, labelKey: 'global.timeoutOption.10m' },
  { value: 1800000, labelKey: 'global.timeoutOption.30m' },
] as const;

const STALE_NOTICE_MINUTES: readonly number[] = [3, 5, 10, 15, 30];
const WATCHDOG_MINUTES: readonly number[] = [10, 20, 30, 60, 120, 240];

export function ClaudeGlobalSettingsSection() {
  const { t } = useTranslation('settings');
  const { preferences, overrides, updatePreference } = usePreferencesStore();
  const engineModePref = preferences.engineMode ?? 'sdk';
  const permissionModePref = preferences.permissionMode ?? DEFAULT_PERMISSION_MODE;
  const setPermissionMode = useChatStore((s) => s.setPermissionMode);
  const isOverridden = useCallback((field: string) => overrides.includes(field), [overrides]);
  // Story 44.3 (AC5 bidirectional): Claude connection gates the defaults group —
  // derived from the shared `isClaudeAvailable` single source (Story 44.4).
  const { cliStatus } = useCliStatus();
  const claudeConnected = cliStatus != null && isClaudeAvailable(cliStatus);
  // Plan-gated models (Fable 5) are included on Max/Team Premium but credit-billed on
  // Pro/Team Standard — the gate follows the active tier. The "· Credit" marker goes
  // further and also fires once Fable's own weekly allowance is spent on an including plan.
  const subscriptionTier = useActiveSubscriptionTier();
  const scopedWeekly = useChatStore((s) => s.subscriptionRateLimit?.scopedWeekly);

  const handleModelChange = useCallback((value: string) => {
    updatePreference('defaultModel', value);
    toast.success(t('toast.modelChanged'));
  }, [updatePreference, t]);

  const handleEngineModeChange = useCallback((value: EngineMode) => {
    updatePreference('engineMode', value);
    toast.success(t('toast.engineModeChanged'));
  }, [updatePreference, t]);

  const handleResidentMaxChange = useCallback((value: number) => {
    updatePreference('sdkMaxResidentEngines', value);
    toast.success(t('toast.residentMaxChanged'));
  }, [updatePreference, t]);

  const handleResidentIdleChange = useCallback((value: number) => {
    updatePreference('sdkIdleTimeoutMs', value);
    toast.success(t('toast.residentIdleChanged'));
  }, [updatePreference, t]);

  const handleBackgroundSurvivalChange = useCallback((value: boolean) => {
    updatePreference('backgroundProcessSurvival', value);
    toast.success(t('toast.settingChanged', { label: t('global.backgroundSurvival') }));
  }, [updatePreference, t]);

  const handlePermissionChange = useCallback((value: PermissionMode | 'latest') => {
    debugLogger.info('PERM-TRACE settings-apply (global default changed)', { value });
    updatePreference('permissionMode', value);
    // When a fixed mode is selected, also update the current session
    if (value !== 'latest') {
      setPermissionMode(value, 'global-settings');
    }
    toast.success(t('toast.permissionChanged'));
  }, [updatePreference, setPermissionMode, t]);

  const handleTimeoutChange = useCallback((value: number) => {
    updatePreference('chatTimeoutMs', value);
    toast.success(t('toast.timeoutChanged'));
  }, [updatePreference, t]);

  const handleStaleNoticeChange = useCallback((value: number) => {
    updatePreference('backgroundStaleNoticeMinutes', value);
    toast.success(t('toast.backgroundWaitChanged'));
  }, [updatePreference, t]);

  const handleWatchdogChange = useCallback((value: number) => {
    updatePreference('backgroundWatchdogMinutes', value);
    toast.success(t('toast.backgroundWaitChanged'));
  }, [updatePreference, t]);

  // Each select shows the value the server RUNS with — the stored value read
  // through the shared resolver the server reads it with (RU-13.1 v2 verify16
  // new-A): a stored value outside the range (an older save, a restored backup,
  // a hand edit, CHAT_TIMEOUT_MS) shows as the clamped or default value in
  // effect, not as itself.
  const currentResidentMax = resolveSdkMaxResidentEngines(preferences.sdkMaxResidentEngines);
  const currentResidentIdle = resolveSdkIdleTimeoutMs(preferences.sdkIdleTimeoutMs);
  const backgroundSurvival = preferences.backgroundProcessSurvival ?? true;
  const currentTimeout = resolveChatTimeoutMs(preferences.chatTimeoutMs);
  const currentStaleNotice = resolveBackgroundStaleNoticeMinutes(preferences.backgroundStaleNoticeMinutes);
  const currentWatchdog = resolveBackgroundWatchdogMinutes(preferences.backgroundWatchdogMinutes);

  // A fixed-list <select> whose value matches no <option> renders the FIRST
  // option as selected, so an in-range value outside the list (45 min, 7
  // engines) would show a value the server is not using. Each list below
  // appends the value in effect as its own option when it is missing — the
  // same rule the default-model select follows — so the select always names
  // the value in effect. 0 on the resident bounds means "off" and says so.
  const formatMs = (ms: number) => (ms % 60000 === 0
    ? t('global.minutesOption', { count: ms / 60000 })
    : t('global.secondsOption', { count: ms / 1000 }));
  const storedOption = (options: readonly number[], stored: number, label: string) => (
    options.includes(stored) ? null : <option key={`stored-${stored}`} value={stored}>{label}</option>
  );

  return (
    <div className="space-y-8">
      {/* Claude TRANSMISSION mode (Epic 33 — sdk/cli). The provider picker on the
          common Global page decides WHICH engine a session is born on; this decides
          HOW Hammoc talks to Claude, and applies to Claude sessions only.

          ISSUE-132: hidden while CLI mode is blocked — a picker with one reachable
          choice is noise, and offering CLI here would let a user pick an engine the
          server refuses to spawn. The markup is kept verbatim behind the flag so
          re-opening the mode is a flag flip, not a rewrite. */}
      {!CLI_ENGINE_MODE_BLOCKED && (
      <fieldset>
        <legend className="text-sm font-medium text-gray-900 dark:text-white mb-1">
          {t('global.engineMode')}
        </legend>
        <p className="text-xs text-gray-500 dark:text-gray-300 mb-3">
          {t('global.engineModeAxisDesc')}
        </p>
        {/* Side-by-side cards (two prominent choices read better than a tall stack of wide buttons). */}
        <div className="grid grid-cols-2 gap-3">
          {([
            { value: 'sdk' as const, labelKey: 'global.engineModeOption.sdk', descKey: 'global.engineModeDesc.sdk', badgeTone: 'recommended' as const },
            { value: 'cli' as const, labelKey: 'global.engineModeOption.cli', descKey: 'global.engineModeDesc.cli', badgeTone: 'beta' as const },
          ]).map((opt) => (
            <label
              key={opt.value}
              className={`
                relative flex flex-col gap-2 p-4 rounded-lg border cursor-pointer transition-colors
                ${engineModePref === opt.value
                  ? 'border-blue-500 ring-1 ring-blue-500 bg-blue-50 dark:bg-blue-900/20'
                  : 'border-gray-300 dark:border-surface-line-strong hover:bg-gray-50 dark:hover:bg-surface-raised'
                }
              `}
            >
              <input
                type="radio"
                name="engineMode"
                value={opt.value}
                checked={engineModePref === opt.value}
                onChange={() => handleEngineModeChange(opt.value)}
                className="sr-only"
                aria-describedby={`engine-desc-${opt.value}`}
              />
              <div className="flex items-center gap-2 flex-wrap">
                <div className={`w-4 h-4 rounded-full border-2 flex-shrink-0 flex items-center justify-center ${
                  engineModePref === opt.value
                    ? 'border-blue-500'
                    : 'border-gray-400 dark:border-gray-500'
                }`}>
                  {engineModePref === opt.value && (
                    <div className="w-2 h-2 rounded-full bg-blue-500" />
                  )}
                </div>
                <span className={`text-base font-semibold ${engineModePref === opt.value ? 'text-blue-700 dark:text-blue-300' : 'text-gray-900 dark:text-white'}`}>
                  {t(opt.labelKey)}
                </span>
                <EngineModeBadge tone={opt.badgeTone} />
              </div>
              <EngineModeDescription descKey={opt.descKey} id={`engine-desc-${opt.value}`} />
            </label>
          ))}
        </div>
      </fieldset>
      )}

      {/* Permission mode (moved from the common Global page — Claude control axis).
          Codex sessions store the mode inertly (Epic 41 two-axis guard) and are
          governed by the approval/sandbox axes on the Codex subpage instead. */}
      <fieldset>
        <legend className="text-sm font-medium text-gray-900 dark:text-white mb-3">
          {t('global.permissionMode')}
        </legend>
        <div className="space-y-2">
          {([
            { value: 'latest' as const, labelKey: 'global.permissionModeLabel.latest', descKey: 'global.permissionDesc.latest' },
            ...PERMISSION_MODE_OPTIONS,
          ]).map((opt) => (
            <label
              key={opt.value}
              className={`
                relative flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors
                ${permissionModePref === opt.value
                  ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20'
                  : 'border-gray-300 dark:border-surface-line-strong hover:bg-gray-50 dark:hover:bg-surface-raised'
                }
              `}
            >
              <input
                type="radio"
                name="permissionMode"
                value={opt.value}
                checked={permissionModePref === opt.value}
                onChange={() => handlePermissionChange(opt.value)}
                className="sr-only"
                aria-describedby={`permission-desc-${opt.value}`}
              />
              <div className={`w-4 h-4 mt-0.5 rounded-full border-2 flex-shrink-0 flex items-center justify-center ${
                permissionModePref === opt.value
                  ? 'border-blue-500'
                  : 'border-gray-400 dark:border-gray-500'
              }`}>
                {permissionModePref === opt.value && (
                  <div className="w-2 h-2 rounded-full bg-blue-500" />
                )}
              </div>
              <div>
                <span className={`text-sm font-medium ${permissionModePref === opt.value ? 'text-blue-700 dark:text-blue-300' : 'text-gray-900 dark:text-white'}`}>
                  {t(opt.labelKey)}
                </span>
                <p
                  id={`permission-desc-${opt.value}`}
                  className="text-xs text-gray-500 dark:text-gray-300 mt-0.5"
                >
                  {t(opt.descKey)}
                </p>
              </div>
            </label>
          ))}
        </div>
      </fieldset>

      {/* Auto-approve safety checks in Bypass mode (Claude only — the server
          consumes this behind a provider !== 'codex' guard) */}
      <div className="flex items-start gap-3">
        <input
          type="checkbox"
          id="autoApproveSafetyChecks"
          checked={preferences.autoApproveSafetyChecks ?? true}
          onChange={() => {
            updatePreference('autoApproveSafetyChecks', !(preferences.autoApproveSafetyChecks ?? true));
            toast.success(t('toast.settingSaved'));
          }}
          className="mt-1 w-4 h-4 rounded border-gray-300 dark:border-surface-line-strong text-blue-600 focus:ring-blue-500"
        />
        <div>
          <label
            htmlFor="autoApproveSafetyChecks"
            className="text-sm font-medium text-gray-900 dark:text-white cursor-pointer"
          >
            {t('global.autoApproveSafetyChecks')}
          </label>
          <p className="text-xs text-gray-500 dark:text-gray-300 mt-0.5">
            {t('global.autoApproveSafetyChecksDesc')}
          </p>
        </div>
      </div>

      {/* Per-session permission memory — restore each session's last permission
          mode on re-entry (cross-browser mode broadcast is unconditional now) */}
      <div className="flex items-start gap-3">
        <input
          type="checkbox"
          id="sessionPermissionMemory"
          checked={resolveSessionPermissionMemory(preferences)}
          onChange={() => {
            updatePreference('sessionPermissionMemory', !resolveSessionPermissionMemory(preferences));
            toast.success(t('toast.settingSaved'));
          }}
          className="mt-1 w-4 h-4 rounded border-gray-300 dark:border-surface-line-strong text-blue-600 focus:ring-blue-500"
        />
        <div>
          <label
            htmlFor="sessionPermissionMemory"
            className="text-sm font-medium text-gray-900 dark:text-white cursor-pointer"
          >
            {t('global.sessionPermissionMemory')}
          </label>
          <p className="text-xs text-gray-500 dark:text-gray-300 mt-0.5">
            {t('global.sessionPermissionMemoryDesc')}
          </p>
        </div>
      </div>

      {/* Claude default model + thinking effort. Bidirectional connect gate (AC5):
          when Claude is NOT connected these two controls are replaced by ONE
          connect-guide panel (saved values kept); the credit-gate checkbox between
          them is engine-picker plumbing and stays. `cliStatus &&` keeps the panel
          from flashing while the status is still loading (44.2 hint idiom). */}
      {cliStatus && !claudeConnected ? (
        <EngineConnectNotice message={t('global.claudeNotConnected')} testId="claude-defaults-connect-notice" to="/settings/account/claude" />
      ) : (
        <div>
          <label
            htmlFor="default-model"
            className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
          >
            {t('global.defaultModel')}
          </label>
          <select
            id="default-model"
            value={preferences.defaultModel ?? ''}
            onChange={(e) => handleModelChange(e.target.value)}
            className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                       bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                       focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            {getVisibleModelGroups(preferences.allowCreditOnlyModels ?? false, preferences.defaultModel, subscriptionTier).map((group) => (
              <optgroup key={group.label} label={group.labelKey ? t(group.labelKey) : group.label}>
                {group.models.map((model) => (
                  <option key={model.value} value={model.value}>
                    {model.label}{model.description ? ` — ${model.description}` : ''}{modelBillsToCreditsNow(model.value, subscriptionTier, scopedWeekly) ? ' · Credit' : ''}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>
      )}

      {/* Credit-only model gate — expose Mythos-class (Fable/Mythos) models in pickers */}
      <div>
        <label className="flex items-start gap-3 cursor-pointer">
          <input
            type="checkbox"
            checked={preferences.allowCreditOnlyModels ?? false}
            onChange={(e) => {
              updatePreference('allowCreditOnlyModels', e.target.checked);
              toast.success(t('toast.settingChanged', { label: t('global.allowCreditOnlyModels') }));
            }}
            className="mt-1 w-4 h-4 rounded border-gray-300 dark:border-surface-line-strong text-blue-600 focus:ring-blue-500"
          />
          <div>
            <span className="text-sm text-gray-900 dark:text-white">{t('global.allowCreditOnlyModels')}</span>
            <p className="text-xs text-gray-500 dark:text-gray-300">{t('global.allowCreditOnlyModelsDesc')}</p>
          </div>
        </label>
      </div>

      {/* Claude default thinking effort (see the connect-gate note above) */}
      {cliStatus && !claudeConnected ? null : (
        <div>
          <label
            htmlFor="default-effort"
            className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
          >
            {t('advanced.defaultEffort')}
          </label>
          <select
            id="default-effort"
            value={preferences.defaultEffort ?? ''}
            onChange={(e) => {
              const val = e.target.value;
              updatePreference('defaultEffort', val === '' ? undefined : val as ThinkingEffort);
              toast.success(t('toast.settingChanged', { label: t('advanced.defaultEffort') }));
            }}
            className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                       bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                       focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            <option value="">{t('advanced.sdkDefault')}</option>
            {EFFORT_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {t(opt.labelKey)}
              </option>
            ))}
          </select>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
            {t('advanced.defaultEffortDesc')}
          </p>
        </div>
      )}

      {/* Resident Engine bounds (Epic 38 — SDK-only process residency). Both settings govern
          how many / how long warm engine processes are kept BETWEEN turns; they never affect a
          turn in progress (a live turn is never retired). Ignored in CLI mode. */}
      <div>
        <label
          htmlFor="resident-max"
          className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
        >
          {t('global.residentMax')}
        </label>
        <select
          id="resident-max"
          value={currentResidentMax}
          onChange={(e) => handleResidentMaxChange(Number(e.target.value))}
          className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                     bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                     focus:outline-none focus:ring-2 focus:ring-blue-500"
        >
          {RESIDENT_MAX_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {t(opt.labelKey)}
            </option>
          ))}
          {storedOption(
            RESIDENT_MAX_OPTIONS.map((o) => o.value),
            currentResidentMax,
            currentResidentMax === 0 ? t('global.residentMaxOption.off') : String(currentResidentMax),
          )}
        </select>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('global.residentMaxDesc')}
        </p>
      </div>

      {/* Resident Engine Idle Timeout */}
      <div>
        <label
          htmlFor="resident-idle"
          className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
        >
          {t('global.residentIdle')}
        </label>
        <select
          id="resident-idle"
          value={currentResidentIdle}
          onChange={(e) => handleResidentIdleChange(Number(e.target.value))}
          className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                     bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                     focus:outline-none focus:ring-2 focus:ring-blue-500"
        >
          {RESIDENT_IDLE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {t(opt.labelKey)}
            </option>
          ))}
          {storedOption(
            RESIDENT_IDLE_OPTIONS.map((o) => o.value),
            currentResidentIdle,
            currentResidentIdle === 0 ? t('global.residentIdleOption.off') : formatMs(currentResidentIdle),
          )}
        </select>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('global.residentIdleDesc')}
        </p>
      </div>

      {/* Background process survival — what an engine teardown (idle retirement, LRU,
          watchdog expiry, shutdown) does to the session's still-running background
          processes. ON (default): they keep running, stay listed in the background-task
          bar via a process-table re-check, and remain stoppable per task. OFF: the whole
          engine process tree is killed with the engine — the Claude Desktop behavior. */}
      <div>
        <label className="flex items-start gap-3 cursor-pointer">
          <input
            id="background-survival"
            type="checkbox"
            checked={backgroundSurvival}
            onChange={(e) => handleBackgroundSurvivalChange(e.target.checked)}
            className="mt-1 w-4 h-4 rounded border-gray-300 dark:border-surface-line-strong text-blue-600 focus:ring-blue-500"
          />
          <div>
            <span className="text-sm text-gray-900 dark:text-white">{t('global.backgroundSurvival')}</span>
            <p className="text-xs text-gray-500 dark:text-gray-300">{t('global.backgroundSurvivalDesc')}</p>
          </div>
        </label>
      </div>

      {/* Chat inactivity timeout (moved from the common Global page): an SDK-turn
          safeguard against a silently stalled query — codex and CLI turns run no
          inactivity timer at all, so this knob only ever affects Claude SDK turns. */}
      <div>
        <label
          htmlFor="chat-timeout"
          className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
        >
          {t('global.chatTimeout')}
          {isOverridden('chatTimeoutMs') && (
            <span className="ml-2 text-xs text-amber-600 dark:text-amber-400 font-normal">
              {t('global.chatTimeoutOverride')}
            </span>
          )}
        </label>
        <select
          id="chat-timeout"
          value={currentTimeout}
          onChange={(e) => handleTimeoutChange(Number(e.target.value))}
          disabled={isOverridden('chatTimeoutMs')}
          aria-disabled={isOverridden('chatTimeoutMs')}
          className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                     bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                     focus:outline-none focus:ring-2 focus:ring-blue-500
                     disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {CHAT_TIMEOUT_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {t(opt.labelKey)}
            </option>
          ))}
          {storedOption(CHAT_TIMEOUT_OPTIONS.map((o) => o.value), currentTimeout, formatMs(currentTimeout))}
        </select>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('global.chatTimeoutDesc')}
        </p>
      </div>

      {/* Background-wait card stale warning: minutes of NO background sign-of-life
          before the amber card escalates to the red "may be stuck" state.
          Background tasks exist on the Claude SDK engine only. */}
      <div>
        <label
          htmlFor="background-stale-notice"
          className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
        >
          {t('global.backgroundStaleNotice')}
        </label>
        <select
          id="background-stale-notice"
          value={currentStaleNotice}
          onChange={(e) => handleStaleNoticeChange(Number(e.target.value))}
          className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                     bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                     focus:outline-none focus:ring-2 focus:ring-blue-500"
        >
          {STALE_NOTICE_MINUTES.map((m) => (
            <option key={m} value={m}>
              {m === 10 ? t('global.minutesOptionDefault', { count: m }) : t('global.minutesOption', { count: m })}
            </option>
          ))}
          {storedOption(STALE_NOTICE_MINUTES, currentStaleNotice, t('global.minutesOption', { count: currentStaleNotice }))}
        </select>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('global.backgroundStaleNoticeDesc')}
        </p>
      </div>

      {/* Background watchdog: how long a turn stays held open for background work
          with no sign of life before the server ends it (rolling window — activity
          re-arms; long healthy work is unaffected). SDK engine only. */}
      <div>
        <label
          htmlFor="background-watchdog"
          className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
        >
          {t('global.backgroundWatchdog')}
        </label>
        <select
          id="background-watchdog"
          value={currentWatchdog}
          onChange={(e) => handleWatchdogChange(Number(e.target.value))}
          className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                     bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                     focus:outline-none focus:ring-2 focus:ring-blue-500"
        >
          {WATCHDOG_MINUTES.map((m) => (
            <option key={m} value={m}>
              {m === 120 ? t('global.minutesOptionDefault', { count: m }) : t('global.minutesOption', { count: m })}
            </option>
          ))}
          {storedOption(WATCHDOG_MINUTES, currentWatchdog, t('global.minutesOption', { count: currentWatchdog }))}
        </select>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('global.backgroundWatchdogDesc')}
        </p>
      </div>
    </div>
  );
}
