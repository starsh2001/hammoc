/**
 * GlobalSettingsSection - Global settings form for SettingsPage
 * Story 10.2: Theme, Default Model, Permission Mode, Chat Timeout
 * Epic 22: i18n support with useTranslation
 */

import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { usePanelStore } from '../../stores/panelStore';
import { useChatStore } from '../../stores/chatStore';
import { useTheme, type Theme } from '../../hooks/useTheme';
import { getVisibleModelGroups } from '../ModelSelector';
import { SettingsSyncNotice } from './SettingsSyncNotice';
import { DeviceLocalBadge } from '../DeviceLocalBadge';
import { EngineModeBadge } from './EngineModeBadge';
import { EngineModeDescription } from './EngineModeDescription';
import type { EngineMode, PermissionMode, PermissionSyncPolicy, SupportedLanguage, ThinkingEffort } from '@hammoc/shared';
import { SUPPORTED_LANGUAGES, isCreditOnlyModel } from '@hammoc/shared';

const EFFORT_OPTIONS: { value: ThinkingEffort; labelKey: string }[] = [
  { value: 'low', labelKey: 'advanced.effortOption.low' },
  { value: 'medium', labelKey: 'advanced.effortOption.medium' },
  { value: 'high', labelKey: 'advanced.effortOption.high' },
  { value: 'xhigh', labelKey: 'advanced.effortOption.xhigh' },
  { value: 'max', labelKey: 'advanced.effortOption.max' },
];

const LANGUAGE_LABELS: Record<SupportedLanguage, string> = {
  en: 'English',
  'zh-CN': '中文(简体)',
  ja: '日本語',
  ko: '한국어',
  es: 'Español',
  pt: 'Português',
};

export function GlobalSettingsSection() {
  const { t, i18n } = useTranslation('settings');
  const { preferences, overrides, updatePreference, setLanguage } = usePreferencesStore();
  const { theme, setTheme } = useTheme();
  const permissionModePref = preferences.permissionMode ?? 'default';
  const engineModePref = preferences.engineMode ?? 'sdk';
  const setPermissionMode = useChatStore((s) => s.setPermissionMode);
  const isOverridden = useCallback((field: string) => overrides.includes(field), [overrides]);

  const handleThemeChange = useCallback((newTheme: Theme) => {
    setTheme(newTheme);
    toast.success(t('toast.themeChanged'));
  }, [setTheme, t]);

  const handleModelChange = useCallback((value: string) => {
    updatePreference('defaultModel', value);
    toast.success(t('toast.modelChanged'));
  }, [updatePreference, t]);

  const handlePermissionChange = useCallback((value: PermissionMode | 'latest') => {
    updatePreference('permissionMode', value);
    // When a fixed mode is selected, also update the current session
    if (value !== 'latest') {
      setPermissionMode(value);
    }
    toast.success(t('toast.permissionChanged'));
  }, [updatePreference, setPermissionMode, t]);

  const handleEngineModeChange = useCallback((value: EngineMode) => {
    updatePreference('engineMode', value);
    toast.success(t('toast.engineModeChanged'));
  }, [updatePreference, t]);

  const handleTimeoutChange = useCallback((value: number) => {
    updatePreference('chatTimeoutMs', value);
    toast.success(t('toast.timeoutChanged'));
  }, [updatePreference, t]);

  const handleResidentMaxChange = useCallback((value: number) => {
    updatePreference('sdkMaxResidentEngines', value);
    toast.success(t('toast.residentMaxChanged'));
  }, [updatePreference, t]);

  const handleResidentIdleChange = useCallback((value: number) => {
    updatePreference('sdkIdleTimeoutMs', value);
    toast.success(t('toast.residentIdleChanged'));
  }, [updatePreference, t]);

  const handleLanguageChange = useCallback((value: string) => {
    if (!(SUPPORTED_LANGUAGES as readonly string[]).includes(value)) return;
    setLanguage(value as SupportedLanguage);
    toast.success(t('toast.languageChanged'));
  }, [setLanguage, t]);

  const currentTimeout = preferences.chatTimeoutMs ?? 300000;
  const currentResidentMax = preferences.sdkMaxResidentEngines ?? 8;
  const currentResidentIdle = preferences.sdkIdleTimeoutMs ?? 600000;

  return (
    <div className="space-y-8">
      <SettingsSyncNotice />

      {/* Engine Mode Setting (Epic 33 — conversation engine: SDK or CLI). Top of Global: the primary,
          highest-impact choice — it gates which engine every chat below runs on. */}
      <fieldset>
        <legend className="text-sm font-medium text-gray-900 dark:text-white mb-3">
          {t('global.engineMode')}
        </legend>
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
                  : 'border-gray-300 dark:border-[#455568] hover:bg-gray-50 dark:hover:bg-[#263240]'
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

      {/* Theme Setting */}
      <fieldset>
        <legend className="text-sm font-medium text-gray-900 dark:text-white mb-3">
          {t('global.theme')}
          <DeviceLocalBadge className="ml-2" />
        </legend>
        <div className="flex flex-wrap gap-3">
          {([
            { value: 'dark' as const, labelKey: 'global.themeOption.dark' },
            { value: 'light' as const, labelKey: 'global.themeOption.light' },
            { value: 'system' as const, labelKey: 'global.themeOption.system' },
          ]).map((opt) => (
            <label
              key={opt.value}
              className={`
                relative flex items-center gap-2 px-4 py-2 rounded-lg border cursor-pointer transition-colors
                ${theme === opt.value
                  ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-300'
                  : 'border-gray-300 dark:border-[#455568] text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-[#263240]'
                }
              `}
            >
              <input
                type="radio"
                id={`theme-${opt.value}`}
                name="theme"
                value={opt.value}
                checked={theme === opt.value}
                onChange={() => handleThemeChange(opt.value)}
                className="sr-only"
              />
              {t(opt.labelKey)}
            </label>
          ))}
        </div>
        {theme === 'system' && /SamsungBrowser/i.test(navigator.userAgent) && (
          <p className="mt-2 text-xs text-amber-600 dark:text-amber-400">
            {t('global.themeSystemUnsupported')}
          </p>
        )}
      </fieldset>

      {/* Default Model Setting */}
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
          className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-[#455568]
                     bg-white dark:bg-[#263240] text-gray-900 dark:text-white
                     focus:outline-none focus:ring-2 focus:ring-blue-500"
        >
          {getVisibleModelGroups(preferences.allowCreditOnlyModels ?? false, preferences.defaultModel).map((group) => (
            <optgroup key={group.label} label={group.labelKey ? t(group.labelKey) : group.label}>
              {group.models.map((model) => (
                <option key={model.value} value={model.value}>
                  {model.label}{model.description ? ` — ${model.description}` : ''}{isCreditOnlyModel(model.value) ? ' · Credit' : ''}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </div>

      {/* Credit-only model gate — expose Mythos-class (Fable/Mythos) models in pickers */}
      <div>
        <label className="flex items-center gap-3 cursor-pointer">
          <input
            type="checkbox"
            checked={preferences.allowCreditOnlyModels ?? false}
            onChange={(e) => {
              updatePreference('allowCreditOnlyModels', e.target.checked);
              toast.success(t('toast.settingChanged', { label: t('global.allowCreditOnlyModels') }));
            }}
            className="w-4 h-4 rounded border-gray-300 dark:border-[#455568] text-blue-600 focus:ring-blue-500"
          />
          <div>
            <span className="text-sm text-gray-900 dark:text-white">{t('global.allowCreditOnlyModels')}</span>
            <p className="text-xs text-gray-500 dark:text-gray-300">{t('global.allowCreditOnlyModelsDesc')}</p>
          </div>
        </label>
      </div>

      {/* Default Thinking Effort */}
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
          className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-[#455568]
                     bg-white dark:bg-[#263240] text-gray-900 dark:text-white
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

      {/* Language Setting (Epic 22) */}
      <div>
        <label
          htmlFor="language"
          className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
        >
          {t('global.language')}
        </label>
        <select
          id="language"
          value={preferences.language ?? i18n.language ?? 'en'}
          onChange={(e) => handleLanguageChange(e.target.value)}
          className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-[#455568]
                     bg-white dark:bg-[#263240] text-gray-900 dark:text-white
                     focus:outline-none focus:ring-2 focus:ring-blue-500"
        >
          {SUPPORTED_LANGUAGES.map((lang) => (
            <option key={lang} value={lang}>
              {LANGUAGE_LABELS[lang]}
            </option>
          ))}
        </select>
      </div>

      {/* Display Name Setting */}
      <div>
        <label
          htmlFor="display-name"
          className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
        >
          {t('global.displayName')}
        </label>
        <input
          type="text"
          id="display-name"
          value={preferences.displayName ?? ''}
          onChange={(e) => {
            updatePreference('displayName', e.target.value || undefined);
          }}
          onBlur={() => {
            toast.success(t('toast.settingSaved'));
          }}
          placeholder={t('global.displayNamePlaceholder')}
          className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-[#455568]
                     bg-white dark:bg-[#263240] text-gray-900 dark:text-white
                     placeholder:text-gray-400 dark:placeholder:text-gray-500
                     focus:outline-none focus:ring-2 focus:ring-blue-500"
        />
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('global.displayNameDesc')}
        </p>
      </div>

      {/* Permission Mode Setting */}
      <fieldset>
        <legend className="text-sm font-medium text-gray-900 dark:text-white mb-3">
          {t('global.permissionMode')}
        </legend>
        <div className="space-y-2">
          {([
            { value: 'latest' as const, labelKey: 'global.permissionModeLabel.latest', descKey: 'global.permissionDesc.latest' },
            { value: 'plan' as const, labelKey: 'global.permissionModeLabel.plan', descKey: 'global.permissionDesc.plan' },
            { value: 'default' as const, labelKey: 'global.permissionModeLabel.default', descKey: 'global.permissionDesc.default' },
            { value: 'acceptEdits' as const, labelKey: 'global.permissionModeLabel.acceptEdits', descKey: 'global.permissionDesc.acceptEdits' },
            { value: 'bypassPermissions' as const, labelKey: 'global.permissionModeLabel.bypass', descKey: 'global.permissionDesc.bypass' },
          ]).map((opt) => (
            <label
              key={opt.value}
              className={`
                relative flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors
                ${permissionModePref === opt.value
                  ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20'
                  : 'border-gray-300 dark:border-[#455568] hover:bg-gray-50 dark:hover:bg-[#263240]'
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

      {/* Auto-approve safety checks in Bypass mode */}
      <div className="flex items-start gap-3">
        <input
          type="checkbox"
          id="autoApproveSafetyChecks"
          checked={preferences.autoApproveSafetyChecks ?? true}
          onChange={() => {
            updatePreference('autoApproveSafetyChecks', !(preferences.autoApproveSafetyChecks ?? true));
            toast.success(t('toast.settingSaved'));
          }}
          className="mt-1 w-4 h-4 rounded border-gray-300 dark:border-[#455568] text-blue-600 focus:ring-blue-500"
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

      {/* Permission Sync Policy */}
      <fieldset>
        <legend className="text-sm font-medium text-gray-900 dark:text-white mb-3">
          {t('global.permissionSync')}
        </legend>
        <div className="flex flex-wrap gap-3">
          {([
            { value: 'streaming' as const, labelKey: 'global.permissionSyncOption.streaming', descKey: 'global.permissionSyncDesc.streaming' },
            { value: 'always' as const, labelKey: 'global.permissionSyncOption.always', descKey: 'global.permissionSyncDesc.always' },
          ]).map((opt) => (
            <label
              key={opt.value}
              title={t(opt.descKey)}
              className={`
                relative flex items-center gap-2 px-4 py-2 rounded-lg border cursor-pointer transition-colors
                ${(preferences.permissionSyncPolicy === 'streaming' ? 'streaming' : 'always') === opt.value
                  ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-300'
                  : 'border-gray-300 dark:border-[#455568] text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-[#263240]'
                }
              `}
            >
              <input
                type="radio"
                name="permissionSyncPolicy"
                value={opt.value}
                checked={(preferences.permissionSyncPolicy === 'streaming' ? 'streaming' : 'always') === opt.value}
                onChange={() => {
                  updatePreference('permissionSyncPolicy', opt.value as PermissionSyncPolicy);
                  toast.success(t('toast.settingSaved'));
                }}
                className="sr-only"
              />
              {t(opt.labelKey)}
            </label>
          ))}
        </div>
      </fieldset>

      {/* Markdown Default Mode */}
      <fieldset>
        <legend className="text-sm font-medium text-gray-900 dark:text-white mb-3">
          {t('global.markdownMode')}
        </legend>
        <div className="flex flex-wrap gap-3">
          {([
            { value: 'edit' as const, labelKey: 'global.markdownOption.edit' },
            { value: 'preview' as const, labelKey: 'global.markdownOption.preview' },
          ]).map((opt) => (
            <label
              key={opt.value}
              className={`
                relative flex items-center gap-2 px-4 py-2 rounded-lg border cursor-pointer transition-colors
                ${(preferences.markdownDefaultMode ?? 'edit') === opt.value
                  ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-300'
                  : 'border-gray-300 dark:border-[#455568] text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-[#263240]'
                }
              `}
            >
              <input
                type="radio"
                id={`md-mode-${opt.value}`}
                name="markdownDefaultMode"
                value={opt.value}
                checked={(preferences.markdownDefaultMode ?? 'edit') === opt.value}
                onChange={() => {
                  updatePreference('markdownDefaultMode', opt.value);
                  toast.success(t('toast.markdownModeChanged'));
                }}
                className="sr-only"
              />
              {t(opt.labelKey)}
            </label>
          ))}
        </div>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('global.markdownDesc')}
        </p>
      </fieldset>

      {/* File Explorer Default View Mode */}
      <fieldset>
        <legend className="text-sm font-medium text-gray-900 dark:text-white mb-3">
          {t('global.fileExplorerView')}
        </legend>
        <div className="flex flex-wrap gap-3">
          {([
            { value: 'grid' as const, labelKey: 'global.fileExplorerOption.grid' },
            { value: 'list' as const, labelKey: 'global.fileExplorerOption.list' },
          ]).map((opt) => (
            <label
              key={opt.value}
              className={`
                relative flex items-center gap-2 px-4 py-2 rounded-lg border cursor-pointer transition-colors
                ${(preferences.fileExplorerViewMode ?? 'grid') === opt.value
                  ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-300'
                  : 'border-gray-300 dark:border-[#455568] text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-[#263240]'
                }
              `}
            >
              <input
                type="radio"
                id={`explorer-view-${opt.value}`}
                name="fileExplorerViewMode"
                value={opt.value}
                checked={(preferences.fileExplorerViewMode ?? 'grid') === opt.value}
                onChange={() => {
                  updatePreference('fileExplorerViewMode', opt.value);
                  toast.success(t('toast.fileExplorerViewChanged'));
                }}
                className="sr-only"
              />
              {t(opt.labelKey)}
            </label>
          ))}
        </div>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('global.fileExplorerDesc')}
        </p>
      </fieldset>

      {/* Quick Panel Default Open */}
      <fieldset>
        <legend className="text-sm font-medium text-gray-900 dark:text-white mb-3">
          {t('global.panelDefaultOpen')}
        </legend>
        <div className="flex flex-wrap gap-3">
          {([
            { value: true, labelKey: 'global.panelOpenOption.on' },
            { value: false, labelKey: 'global.panelOpenOption.off' },
          ]).map((opt) => (
            <label
              key={String(opt.value)}
              className={`
                relative flex items-center gap-2 px-4 py-2 rounded-lg border cursor-pointer transition-colors
                ${(preferences.panelDefaultOpen !== false) === opt.value
                  ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-300'
                  : 'border-gray-300 dark:border-[#455568] text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-[#263240]'
                }
              `}
            >
              <input
                type="radio"
                name="panelDefaultOpen"
                value={String(opt.value)}
                checked={(preferences.panelDefaultOpen !== false) === opt.value}
                onChange={() => {
                  updatePreference('panelDefaultOpen', opt.value);
                  toast.success(t('toast.settingSaved'));
                }}
                className="sr-only"
              />
              {t(opt.labelKey)}
            </label>
          ))}
        </div>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('global.panelDefaultOpenDesc')}
        </p>
      </fieldset>

      {/* Quick Panel Default Side */}
      <fieldset>
        <legend className="text-sm font-medium text-gray-900 dark:text-white mb-3">
          {t('global.panelDefaultSide')}
        </legend>
        <div className="flex flex-wrap gap-3">
          {([
            { value: 'left' as const, labelKey: 'global.panelSideOption.left' },
            { value: 'right' as const, labelKey: 'global.panelSideOption.right' },
            { value: 'last' as const, labelKey: 'global.panelSideOption.last' },
          ]).map((opt) => (
            <label
              key={opt.value}
              className={`
                relative flex items-center gap-2 px-4 py-2 rounded-lg border cursor-pointer transition-colors
                ${(preferences.panelDefaultSide ?? 'right') === opt.value
                  ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-300'
                  : 'border-gray-300 dark:border-[#455568] text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-[#263240]'
                }
              `}
            >
              <input
                type="radio"
                name="panelDefaultSide"
                value={opt.value}
                checked={(preferences.panelDefaultSide ?? 'right') === opt.value}
                onChange={() => {
                  updatePreference('panelDefaultSide', opt.value);
                  if (opt.value !== 'last') {
                    usePanelStore.getState().setPanelSide(opt.value);
                  }
                  toast.success(t('toast.settingSaved'));
                }}
                className="sr-only"
              />
              {t(opt.labelKey)}
            </label>
          ))}
        </div>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('global.panelDefaultSideDesc')}
        </p>
      </fieldset>

      {/* Chat Timeout Setting */}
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
          className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-[#455568]
                     bg-white dark:bg-[#263240] text-gray-900 dark:text-white
                     focus:outline-none focus:ring-2 focus:ring-blue-500
                     disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {([
            { value: 60000, labelKey: 'global.timeoutOption.1m' },
            { value: 180000, labelKey: 'global.timeoutOption.3m' },
            { value: 300000, labelKey: 'global.timeoutOption.5mDefault' },
            { value: 600000, labelKey: 'global.timeoutOption.10m' },
            { value: 1800000, labelKey: 'global.timeoutOption.30m' },
          ]).map((opt) => (
            <option key={opt.value} value={opt.value}>
              {t(opt.labelKey)}
            </option>
          ))}
        </select>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('global.chatTimeoutDesc')}
        </p>
      </div>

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
          className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-[#455568]
                     bg-white dark:bg-[#263240] text-gray-900 dark:text-white
                     focus:outline-none focus:ring-2 focus:ring-blue-500"
        >
          {([
            { value: 4, labelKey: 'global.residentMaxOption.n4' },
            { value: 8, labelKey: 'global.residentMaxOption.n8' },
            { value: 16, labelKey: 'global.residentMaxOption.n16' },
            { value: 32, labelKey: 'global.residentMaxOption.n32' },
            { value: 64, labelKey: 'global.residentMaxOption.n64' },
          ]).map((opt) => (
            <option key={opt.value} value={opt.value}>
              {t(opt.labelKey)}
            </option>
          ))}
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
          className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-[#455568]
                     bg-white dark:bg-[#263240] text-gray-900 dark:text-white
                     focus:outline-none focus:ring-2 focus:ring-blue-500"
        >
          {([
            { value: 300000, labelKey: 'global.residentIdleOption.5m' },
            { value: 600000, labelKey: 'global.residentIdleOption.10mDefault' },
            { value: 1800000, labelKey: 'global.residentIdleOption.30m' },
            { value: 3600000, labelKey: 'global.residentIdleOption.60m' },
          ]).map((opt) => (
            <option key={opt.value} value={opt.value}>
              {t(opt.labelKey)}
            </option>
          ))}
        </select>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('global.residentIdleDesc')}
        </p>
      </div>

    </div>
  );
}
