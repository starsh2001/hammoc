/**
 * GlobalSettingsSection - Global settings form for SettingsPage
 * Story 10.2: Theme, Default Model, Permission Mode, Chat Timeout
 * Epic 22: i18n support with useTranslation
 *
 * Engine-scoped controls moved to the Global submenu subpages:
 * ClaudeGlobalSettingsSection (transmission / model / effort / residency /
 * permission-mode axis / chat timeout / background wait) and
 * CodexGlobalSettingsSection (the four Codex axes). This page keeps the
 * engine-neutral settings only, plus the default-provider picker (choosing
 * BETWEEN engines is itself engine-neutral). The codex catalog / connect
 * helpers stay exported from here for those subpages + ProjectSettingsSection.
 * Story 56.4: the theme fieldset gains the per-mode preset picker and the
 * cross-device theme sync toggle.
 */

import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { RefreshCw } from 'lucide-react';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { usePanelStore } from '../../stores/panelStore';
import { useThemeStore } from '../../stores/themeStore';
import { useTheme, type Theme } from '../../hooks/useTheme';
import { useCodexStatus } from '../../hooks/useCodexStatus';
import { SettingsSyncNotice } from './SettingsSyncNotice';
import { CommittedNumberInput } from './CommittedNumberInput';
import { DeviceLocalBadge } from '../DeviceLocalBadge';
import { api } from '../../services/api/client';
import type { CodexModelEntry, CodexModelsResponse, CodexServiceTierOption, EngineProvider, SupportedLanguage, ThemePresetMode } from '@hammoc/shared';
import { SUPPORTED_LANGUAGES, CHAIN_MAX_ITEMS, CHAIN_MAX_ITEMS_MIN, CHAIN_MAX_ITEMS_MAX, THEME_PRESETS, DISK_SPACE_CRITICAL_GB, DISK_SPACE_GB_MAX, DISK_SPACE_WARN_GB, ASSISTANT_NAME_MAX_LENGTH, DEFAULT_ASSISTANT_NAME, resolveAssistantEnabled, resolveAssistantName } from '@hammoc/shared';
import { isValidNumericPreference, resolveChainMaxItems, resolveDiskSpaceGb, resolveLargeFileThresholdMb, LARGE_FILE_THRESHOLD_MB_DEFAULT, LARGE_FILE_THRESHOLD_MB_MAX } from '@hammoc/shared';

/** The two disk-space thresholds (2026-10-11), in GB. */
const DISK_SPACE_FIELDS = [
  { key: 'diskSpaceWarnGb', id: 'disk-space-warn', setting: 'warn', fallback: DISK_SPACE_WARN_GB },
  { key: 'diskSpaceCriticalGb', id: 'disk-space-critical', setting: 'critical', fallback: DISK_SPACE_CRITICAL_GB },
] as const;

const LANGUAGE_LABELS: Record<SupportedLanguage, string> = {
  en: 'English',
  'zh-CN': '中文(简体)',
  ja: '日本語',
  ko: '한국어',
  es: 'Español',
  pt: 'Português',
};

/**
 * Story 44.3: live codex model catalog for the settings selects — the SAME
 * `/api/codex-models` source as the in-session CodexModelSelector (AC5: no
 * hardcoded duplicate list; the server's TTL cache absorbs the cost). A fetch
 * failure degrades to the config-default-only option plus a one-line notice
 * (CodexModelSelector's graceful fallback, mirrored). Exported for
 * ProjectSettingsSection (same catalog, same rules).
 */
export function useCodexModelList(): { models: CodexModelEntry[] | null; fetchFailed: boolean } {
  const [models, setModels] = useState<CodexModelEntry[] | null>(null);
  const [fetchFailed, setFetchFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    api
      .get<CodexModelsResponse>('/codex-models')
      .then((res) => {
        if (cancelled) return;
        setModels(res.models);
        if (res.error) setFetchFailed(true);
      })
      .catch(() => {
        if (cancelled) return;
        setModels([]);
        setFetchFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return { models, fetchFailed };
}

/**
 * Story 44.3: which catalog entry feeds the effort options — the selected
 * default model's entry, or the catalog's config-default (`isDefault`) entry
 * when no default model is chosen. `undefined` (no isDefault after account
 * filtering, catalog still loading, fetch failed) degrades the effort select
 * to the config-default-only option — same spirit as the fetch-failure path.
 */
export function resolveCodexEffortSource(
  models: CodexModelEntry[] | null,
  selectedModelId: string,
): CodexModelEntry | undefined {
  if (!models) return undefined;
  return selectedModelId ? models.find((m) => m.id === selectedModelId) : models.find((m) => m.isDefault);
}

/** BS-31: settings option text for a catalog speed tier — upstream name + description, untranslated. */
export function codexServiceTierLabel(tier: CodexServiceTierOption): string {
  return tier.description ? `${tier.name} — ${tier.description}` : tier.name;
}

/** BS-31: display name for a tier id from ANY catalog entry (the stale-clear notice names a tier the new entry lacks). */
export function codexServiceTierName(models: CodexModelEntry[] | null, id: string): string {
  return models?.flatMap((m) => m.serviceTiers ?? []).find((tier) => tier.id === id)?.name ?? id;
}

/**
 * Story 44.3: connect-guide panel shown IN PLACE of an engine's defaults group
 * when that engine is not connected (AC5 — bidirectional: Claude and Codex get
 * the same treatment). Links to the Account tab instead of duplicating login
 * UI here (AC4 — placement dedup with the account cards). Saved values are
 * never cleared by disconnection — the panel only hides the controls.
 * `to` points at the engine's account subpage (the account menu is split per
 * engine now); the bare /settings/account default redirects to the Claude one.
 */
export function EngineConnectNotice({ message, testId, to = '/settings/account' }: { message: string; testId: string; to?: string }) {
  const { t } = useTranslation('settings');
  const navigate = useNavigate();
  return (
    <div
      data-testid={testId}
      className="p-4 rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/10"
    >
      <p className="text-sm text-amber-800 dark:text-amber-300">{message}</p>
      <button
        type="button"
        onClick={() => navigate(to)}
        className="mt-2 text-sm font-medium text-blue-600 dark:text-blue-400 underline hover:no-underline"
      >
        {t('global.goToAccountTab')}
      </button>
    </div>
  );
}

/**
 * Story 56.4: counterpart of DeviceLocalBadge for the theme fieldset while
 * cross-device theme sync is on (same chip, the sync notice's icon).
 */
function ThemeSyncedBadge({ className = '' }: { className?: string }) {
  const { t } = useTranslation('settings');
  return (
    <span
      data-testid="theme-badge-synced"
      title={t('theme.sync.badgeTooltip')}
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium align-middle
                  bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-300
                  border border-blue-200 dark:border-blue-700 ${className}`}
    >
      <RefreshCw className="w-3 h-3 shrink-0" aria-hidden="true" />
      <span className="whitespace-nowrap">{t('theme.sync.badge')}</span>
    </span>
  );
}

const THEME_PRESET_SLOTS: readonly ThemePresetMode[] = ['light', 'dark'];

export function GlobalSettingsSection() {
  const { t, i18n } = useTranslation('settings');
  const { preferences, updatePreference, setLanguage } = usePreferencesStore();
  const assistantEnabled = resolveAssistantEnabled(preferences);
  // BS-49: on unless turned off — each blocked opening asks on its own (owner 2026-12-23).
  const securityOverride = preferences.securityOverrideEnabled !== false;
  const { theme, setTheme, resolvedTheme, presets, setPreset } = useTheme();
  // Which mode slot's preset cards are shown — starts on the mode currently on
  // screen; the other slot stays editable (applies when that mode is active).
  const [presetSlot, setPresetSlot] = useState<ThemePresetMode>(resolvedTheme);
  const themeSyncEnabled = preferences.themeSyncEnabled === true;
  const defaultProviderPref = preferences.defaultProvider ?? 'claude';
  // Codex connection state for the default-provider hint — the provider picker
  // itself never disables (a preference is a declaration, not a live pick).
  const { codexStatus } = useCodexStatus();
  const codexConnected = codexStatus?.cliInstalled === true && codexStatus?.authenticated === true;

  const handleThemeChange = useCallback((newTheme: Theme) => {
    setTheme(newTheme);
    toast.success(t('toast.themeChanged'));
  }, [setTheme, t]);

  const handlePresetChange = useCallback((slot: ThemePresetMode, id: string) => {
    setPreset(slot, id);
    toast.success(t('toast.themeChanged'));
  }, [setPreset, t]);

  // The store action owns the sync semantics (OFF→ON sends the toggle and this
  // device's bundle in one PATCH) — never PATCH the toggle from here.
  const handleThemeSyncChange = useCallback(() => {
    const next = !themeSyncEnabled;
    useThemeStore.getState().setThemeSync(next);
    if (next) toast.info(t('theme.sync.overwriteNotice'));
    else toast.success(t('toast.settingSaved'));
  }, [themeSyncEnabled, t]);

  const handleDefaultProviderChange = useCallback((value: EngineProvider) => {
    updatePreference('defaultProvider', value);
    toast.success(t('toast.defaultProviderChanged'));
  }, [updatePreference, t]);

  const handleLanguageChange = useCallback((value: string) => {
    if (!(SUPPORTED_LANGUAGES as readonly string[]).includes(value)) return;
    // Toast once i18next has switched: `t` reads the current language at call time, and a
    // language picked for the first time becomes current only after its chunk has loaded
    // (RU-13.2 v2 verify29 #35). A failed load ends on the English fallback — so does the screen.
    void setLanguage(value as SupportedLanguage).then(() => {
      toast.success(t('toast.languageChanged'));
    });
  }, [setLanguage, t]);

  return (
    <div className="space-y-8">
      <SettingsSyncNotice />

      {/* Default engine PROVIDER for new sessions (Story 44.2) — top of Global: which
          engine (Claude or Codex) a new session is born on is the highest-level birth
          decision; per-engine HOW controls live on the Claude/Codex subpages.
          Card order is alphabetical, NOT primary/secondary — the engines are peers
          (Epic 44 Hard Constraint 1); "default" is whatever this setting declares.
          Selection stays enabled even when Codex is not connected: the preference is
          a declaration, not a live pick — the session seed handles availability
          fallback (with a visible reason) at runtime (AC3). */}
      <fieldset>
        <legend className="text-sm font-medium text-gray-900 dark:text-white mb-1">
          {t('global.defaultProvider')}
        </legend>
        <p className="text-xs text-gray-500 dark:text-gray-300 mb-3">
          {t('global.defaultProviderAxisDesc')}
        </p>
        <div className="grid grid-cols-2 gap-3">
          {([
            { value: 'claude' as const, label: 'Claude', descKey: 'global.defaultProviderDesc.claude' },
            { value: 'codex' as const, label: 'Codex', descKey: 'global.defaultProviderDesc.codex' },
          ]).map((opt) => (
            <label
              key={opt.value}
              className={`
                relative flex flex-col gap-2 p-4 rounded-lg border cursor-pointer transition-colors
                ${defaultProviderPref === opt.value
                  ? 'border-blue-500 ring-1 ring-blue-500 bg-blue-50 dark:bg-blue-900/20'
                  : 'border-gray-300 dark:border-surface-line-strong hover:bg-gray-50 dark:hover:bg-surface-raised'
                }
              `}
            >
              <input
                type="radio"
                name="defaultProvider"
                value={opt.value}
                checked={defaultProviderPref === opt.value}
                onChange={() => handleDefaultProviderChange(opt.value)}
                className="sr-only"
                aria-describedby={`default-provider-desc-${opt.value}`}
              />
              <div className="flex items-center gap-2 flex-wrap">
                <div className={`w-4 h-4 rounded-full border-2 flex-shrink-0 flex items-center justify-center ${
                  defaultProviderPref === opt.value
                    ? 'border-blue-500'
                    : 'border-gray-400 dark:border-gray-500'
                }`}>
                  {defaultProviderPref === opt.value && (
                    <div className="w-2 h-2 rounded-full bg-blue-500" />
                  )}
                </div>
                <span className={`text-base font-semibold ${defaultProviderPref === opt.value ? 'text-blue-700 dark:text-blue-300' : 'text-gray-900 dark:text-white'}`}>
                  {opt.label}
                </span>
              </div>
              <p id={`default-provider-desc-${opt.value}`} className="text-xs text-gray-500 dark:text-gray-300">
                {t(opt.descKey)}
              </p>
            </label>
          ))}
        </div>
        {codexStatus && !codexConnected && (
          <p className="mt-2 text-xs text-amber-600 dark:text-amber-400" data-testid="default-provider-codex-hint">
            {t('global.defaultProviderCodexHint')}
          </p>
        )}
      </fieldset>

      {/* Theme Setting */}
      <fieldset>
        <legend className="text-sm font-medium text-gray-900 dark:text-white mb-3">
          {t('global.theme')}
          {themeSyncEnabled ? (
            <ThemeSyncedBadge className="ml-2" />
          ) : (
            <span data-testid="theme-badge-device-local">
              <DeviceLocalBadge className="ml-2" />
            </span>
          )}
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
                  : 'border-gray-300 dark:border-surface-line-strong text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-surface-raised'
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

        {/* Preset picker (Story 56.4) — one mode slot at a time; cards come from
            the registry and swatches reference its CSS variables only. */}
        <div className="mt-5">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <span className="text-sm font-medium text-gray-900 dark:text-white">
              {t('theme.presetHeading')}
            </span>
            <div
              role="group"
              aria-label={t('theme.presetHeading')}
              className="inline-flex rounded-lg border border-gray-300 dark:border-surface-line-strong overflow-hidden"
            >
              {THEME_PRESET_SLOTS.map((slot) => (
                <button
                  key={slot}
                  type="button"
                  aria-pressed={presetSlot === slot}
                  onClick={() => setPresetSlot(slot)}
                  className={`px-4 py-2 text-sm transition-colors ${
                    presetSlot === slot
                      ? 'bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-300'
                      : 'text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-surface-raised'
                  }`}
                >
                  {t(`theme.slot.${slot}`)}
                </button>
              ))}
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {THEME_PRESETS.filter((preset) => preset.baseMode === presetSlot).map((preset) => {
              const selected = presets[presetSlot] === preset.id;
              const applied = selected && presetSlot === resolvedTheme;
              const [pageVar, surfaceVar, accentVar] = preset.swatchVars;
              return (
                <label
                  key={preset.id}
                  data-testid={`theme-preset-card-${preset.id}`}
                  className={`
                    relative flex sm:flex-col gap-3 p-3 rounded-lg border cursor-pointer transition-colors
                    ${selected
                      ? 'border-blue-500 ring-1 ring-blue-500 bg-blue-50 dark:bg-blue-900/20'
                      : 'border-gray-300 dark:border-surface-line-strong hover:bg-gray-50 dark:hover:bg-surface-raised'
                    }
                  `}
                >
                  <input
                    type="radio"
                    name={`themePreset-${presetSlot}`}
                    value={preset.id}
                    checked={selected}
                    onChange={() => handlePresetChange(presetSlot, preset.id)}
                    className="sr-only"
                    aria-describedby={`theme-preset-desc-${preset.id}`}
                  />
                  <div
                    data-testid="theme-preset-swatch"
                    aria-hidden="true"
                    className="relative w-20 sm:w-full h-14 shrink-0 rounded-md overflow-hidden border border-gray-200 dark:border-surface-line"
                    style={{ backgroundColor: `var(${pageVar})` }}
                  >
                    <div
                      className="absolute left-2 bottom-2 top-4 right-6 rounded-sm border border-black/10"
                      style={{ backgroundColor: `var(${surfaceVar})` }}
                    />
                    <div
                      className="absolute right-2 top-2 w-3 h-3 rounded-full"
                      style={{ backgroundColor: `var(${accentVar})` }}
                    />
                  </div>
                  <div className="min-w-0 flex flex-col gap-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className={`text-sm font-semibold ${selected ? 'text-blue-700 dark:text-blue-300' : 'text-gray-900 dark:text-white'}`}>
                        {t(preset.labelKey)}
                      </span>
                      {applied && (
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-blue-600 text-white">
                          {t('theme.applied')}
                        </span>
                      )}
                    </div>
                    <p id={`theme-preset-desc-${preset.id}`} className="text-xs text-gray-500 dark:text-gray-300">
                      {t(preset.descriptionKey)}
                    </p>
                  </div>
                </label>
              );
            })}
          </div>
          {presetSlot !== resolvedTheme && (
            <p className="mt-2 text-xs text-gray-500 dark:text-gray-300" data-testid="theme-slot-hint">
              {t(`theme.slotHint.${presetSlot}`)}
            </p>
          )}
        </div>

        {/* Cross-device theme sync (Story 56.4) — OFF by default (device-local). */}
        <div className="mt-5 flex items-start gap-3">
          <input
            type="checkbox"
            id="themeSyncEnabled"
            checked={themeSyncEnabled}
            onChange={handleThemeSyncChange}
            className="mt-1 w-4 h-4 rounded border-gray-300 dark:border-surface-line-strong text-blue-600 focus:ring-blue-500"
          />
          <div>
            <label
              htmlFor="themeSyncEnabled"
              className="text-sm font-medium text-gray-900 dark:text-white cursor-pointer"
            >
              {t('theme.sync.label')}
            </label>
            <p className="text-xs text-gray-500 dark:text-gray-300 mt-0.5">
              {t('theme.sync.desc')}
            </p>
            {!themeSyncEnabled && (
              <p className="text-xs text-amber-600 dark:text-amber-400 mt-0.5" data-testid="theme-sync-overwrite-notice">
                {t('theme.sync.overwriteNotice')}
              </p>
            )}
          </div>
        </div>
      </fieldset>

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
          className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                     bg-white dark:bg-surface-raised text-gray-900 dark:text-white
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
          className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                     bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                     placeholder:text-gray-400 dark:placeholder:text-gray-500
                     focus:outline-none focus:ring-2 focus:ring-blue-500"
        />
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('global.displayNameDesc')}
        </p>
      </div>

      {/* BS-47: the assistant as a whole — off hides its card, floating button and
          Alt+H, and closes its screens; nothing of it is deleted. Synced like the name. */}
      <div className="flex items-start gap-4">
        <div className="flex-1 min-w-0">
          <p id="assistant-enabled-label" className="text-sm font-medium text-gray-900 dark:text-white">
            {t('global.assistantEnabled', { name: resolveAssistantName(preferences) })}
          </p>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
            {t('global.assistantEnabledDesc')}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={assistantEnabled}
          aria-labelledby="assistant-enabled-label"
          onClick={() => {
            // On is the default — store only the off switch (null clears it).
            updatePreference('assistantEnabled', assistantEnabled ? false : undefined);
            toast.success(t('toast.settingSaved'));
          }}
          className={`relative mt-0.5 h-6 w-11 shrink-0 rounded-full transition-colors ${
            assistantEnabled ? 'bg-cyan-500' : 'bg-gray-300 dark:bg-gray-600'
          }`}
          data-testid="assistant-enabled-toggle"
        >
          <span
            className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white transition-transform ${
              assistantEnabled ? 'translate-x-5' : 'translate-x-0'
            }`}
          />
        </button>
      </div>

      {/* BS-45: the representative's name — empty means the default (Hami). */}
      <div className={assistantEnabled ? undefined : 'opacity-50'}>
        <label
          htmlFor="assistant-name"
          className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
        >
          {t('global.assistantName')}
        </label>
        <input
          type="text"
          id="assistant-name"
          disabled={!assistantEnabled}
          value={preferences.assistantName ?? ''}
          maxLength={ASSISTANT_NAME_MAX_LENGTH}
          onChange={(e) => {
            updatePreference('assistantName', e.target.value || undefined);
          }}
          onBlur={() => {
            toast.success(t('toast.settingSaved'));
          }}
          placeholder={DEFAULT_ASSISTANT_NAME}
          className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                     bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                     placeholder:text-gray-400 dark:placeholder:text-gray-500
                     focus:outline-none focus:ring-2 focus:ring-blue-500"
        />
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('global.assistantNameDesc', { name: DEFAULT_ASSISTANT_NAME })}
        </p>
      </div>

      {/* Prompt Chain Max Items — the box shows the cap in effect (resolveChainMaxItems,
          what the server enforces) and saves on blur / Enter only: a half-typed value
          outside the range would be refused by the server and take the rest of the
          debounced batch with it. Out of range reverts; empty clears back to the default. */}
      <div>
        <label
          htmlFor="chain-max-items"
          className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
        >
          {t('global.chainMaxItems')}
        </label>
        <CommittedNumberInput
          id="chain-max-items"
          min={CHAIN_MAX_ITEMS_MIN}
          max={CHAIN_MAX_ITEMS_MAX}
          step={1}
          value={typeof preferences.chainMaxItems === 'number' ? resolveChainMaxItems(preferences) : undefined}
          onCommit={(n) => {
            if (n !== undefined && !isValidNumericPreference('chainMaxItems', n)) return false;
            updatePreference('chainMaxItems', n);
            toast.success(t('toast.settingSaved'));
            return true;
          }}
          placeholder={String(CHAIN_MAX_ITEMS)}
          className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                     bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                     placeholder:text-gray-400 dark:placeholder:text-gray-500
                     focus:outline-none focus:ring-2 focus:ring-blue-500"
        />
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('global.chainMaxItemsDesc', { default: CHAIN_MAX_ITEMS, min: CHAIN_MAX_ITEMS_MIN, max: CHAIN_MAX_ITEMS_MAX })}
        </p>
      </div>

      {/* Disk-space thresholds (2026-10-11), in GB — each box shows the threshold in
          effect (resolveDiskSpaceGb, what the server judges with); out of range reverts,
          empty clears back to the default, 0 turns that one off. The server judges the
          disks again as soon as one changes. */}
      <fieldset data-testid="disk-space-settings">
        <legend className="text-sm font-medium text-gray-900 dark:text-white">
          {t('global.diskSpace.title')}
        </legend>
        <p className="mt-1 mb-3 text-xs text-gray-500 dark:text-gray-300">
          {t('global.diskSpace.description')}
        </p>
        <div className="space-y-4">
          {DISK_SPACE_FIELDS.map(({ key, id, setting, fallback }) => (
            <div key={key}>
              <label htmlFor={id} className="block text-sm text-gray-900 dark:text-white mb-2">
                {t(`global.diskSpace.${setting}`)}
              </label>
              <div className="flex items-center gap-2">
                <CommittedNumberInput
                  id={id}
                  min={0}
                  max={DISK_SPACE_GB_MAX}
                  step={0.1}
                  value={typeof preferences[key] === 'number' ? resolveDiskSpaceGb(preferences[key], fallback) : undefined}
                  onCommit={(n) => {
                    if (n !== undefined && !isValidNumericPreference(key, n)) return false;
                    updatePreference(key, n);
                    toast.success(t('toast.settingSaved'));
                    return true;
                  }}
                  placeholder={String(fallback)}
                  className="w-32 px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                             bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                             placeholder:text-gray-400 dark:placeholder:text-gray-500
                             focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
                <span className="text-sm text-gray-500 dark:text-gray-300">GB</span>
              </div>
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
                {t(`global.diskSpace.${setting}Desc`, { default: fallback })}
              </p>
            </div>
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
                  : 'border-gray-300 dark:border-surface-line-strong text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-surface-raised'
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

      {/* Large-file prompt threshold (MB) — a text file over it opens only after the editor
          asks; 0 = never ask. Empty clears back to the default; out of range reverts. The
          server reads it on every file read. */}
      <div>
        <label htmlFor="large-file-threshold" className="block text-sm font-medium text-gray-900 dark:text-white mb-2">
          {t('global.largeFileThreshold')}
        </label>
        <div className="flex items-center gap-2">
          <CommittedNumberInput
            id="large-file-threshold"
            min={0}
            max={LARGE_FILE_THRESHOLD_MB_MAX}
            step={1}
            value={typeof preferences.largeFileThresholdMb === 'number' ? resolveLargeFileThresholdMb(preferences.largeFileThresholdMb) : undefined}
            onCommit={(n) => {
              if (n !== undefined && !isValidNumericPreference('largeFileThresholdMb', n)) return false;
              updatePreference('largeFileThresholdMb', n);
              toast.success(t('toast.settingSaved'));
              return true;
            }}
            placeholder={String(LARGE_FILE_THRESHOLD_MB_DEFAULT)}
            className="w-32 px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                       bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                       placeholder:text-gray-400 dark:placeholder:text-gray-500
                       focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
          <span className="text-sm text-gray-500 dark:text-gray-300">MB</span>
        </div>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('global.largeFileThresholdDesc', { default: LARGE_FILE_THRESHOLD_MB_DEFAULT })}
        </p>
      </div>

      {/* BS-49: open past a security block after a warning — on by default (owner 2026-12-23:
          block by default, let the warning open it). Off = blocked with no dialog. The server
          reads the same switch before opening anything. */}
      <div className="flex items-start gap-4">
        <div className="flex-1 min-w-0">
          <p id="security-override-label" className="text-sm font-medium text-gray-900 dark:text-white">
            {t('global.securityOverride')}
          </p>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
            {t('global.securityOverrideDesc')}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={securityOverride}
          aria-labelledby="security-override-label"
          onClick={() => {
            // On is the default — store only the off switch (null clears it).
            updatePreference('securityOverrideEnabled', securityOverride ? false : undefined);
            toast.success(t('toast.settingSaved'));
          }}
          className={`relative mt-0.5 h-6 w-11 shrink-0 rounded-full transition-colors ${
            securityOverride ? 'bg-red-500' : 'bg-gray-300 dark:bg-gray-600'
          }`}
          data-testid="security-override-toggle"
        >
          <span
            className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white transition-transform ${
              securityOverride ? 'translate-x-5' : 'translate-x-0'
            }`}
          />
        </button>
      </div>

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
                  : 'border-gray-300 dark:border-surface-line-strong text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-surface-raised'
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
                  : 'border-gray-300 dark:border-surface-line-strong text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-surface-raised'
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
                  : 'border-gray-300 dark:border-surface-line-strong text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-surface-raised'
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

    </div>
  );
}
