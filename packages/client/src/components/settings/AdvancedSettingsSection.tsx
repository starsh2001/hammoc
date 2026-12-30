/**
 * AdvancedSettingsSection - Advanced settings for system prompt and SDK options
 * Shows the system prompt template with {variable} placeholders.
 * Variables like {gitBranch} are resolved at runtime by the server.
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { toast } from 'sonner';
import { CLAUDE_TURN_LIMITS, CLI_ENGINE_MODE_BLOCKED, isValidClaudeTurnLimit, type ClaudeTurnLimitKey } from '@hammoc/shared';
import { RotateCcw, RefreshCw, Download, ChevronRight, X, Copy } from 'lucide-react';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { useSessionStore } from '../../stores/sessionStore';
import { preferencesApi } from '../../services/api/preferences';
import { projectsApi } from '../../services/api/projects';
import { api } from '../../services/api/client.js';
import { SettingsSyncNotice } from './SettingsSyncNotice';
import { CommittedNumberInput } from './CommittedNumberInput';
import { CliModeSettingsPanel } from './CliModeSettingsPanel';
import { DebugSettingsPanel, type DebugDefaults } from './DebugSettingsPanel';
import { SafeRestartBanner } from '../SafeRestartBanner';
import { useSafeRestartStore } from '../../stores/safeRestartStore';
import { safeRestartApi } from '../../services/api/safeRestart';
import type { SafeRestartKind, SafeRestartMode } from '@hammoc/shared';

/**
 * A system variable's description in the screen language. The server's sentence is English (it
 * also feeds the MCP/project tools); a name the locales do not know yet shows it as is.
 */
function templateVariableDescription(t: TFunction<'settings'>, v: { name: string; description: string }): string {
  return t(`advanced.templateVariableDesc.${v.name}`, { defaultValue: v.description });
}

/**
 * Poll server health after restart/update.
 * Runs outside React lifecycle so it survives component unmounts
 * (e.g. when auth redirect unmounts the settings page).
 * Uses /health (not /api/*) to bypass service worker NetworkFirst cache.
 */
interface PollServerHealthHandlers {
  successMessage: string;
  onServerDown?: () => void;
  /** The server accepted the request but failed to prepare it and kept running. */
  onFailed: () => void;
  /** No answer for ~3 minutes. Polling continues so a late comeback still reloads. */
  onTimedOut: () => void;
}

/** The accepting server's build state; null when it cannot be read. */
async function readBuildState(): Promise<string | null> {
  try {
    const res = await fetch(`/api/server/build-status?_=${Date.now()}`, { credentials: 'include', cache: 'no-store' });
    if (!res.ok) return null;
    const data = await res.json() as { status?: unknown };
    return typeof data.status === 'string' ? data.status : null;
  } catch {
    return null;
  }
}

export function pollServerHealth({ successMessage, onServerDown, onFailed, onTimedOut }: PollServerHealthHandlers): () => void {
  let consecutiveErrors = 0;
  let serverWentDown = false;
  let healthyPollsWithoutDown = 0;
  let timedOut = false;

  const poll = setInterval(async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(`/health?_=${Date.now()}`, { signal: controller.signal });
      clearTimeout(timeout);
      if (!res.ok) throw new Error('not ok');
      if (!serverWentDown) {
        // The server may restart FASTER than the 3s poll interval
        // (launcher-managed respawn) — downtime is then never observed. Its
        // build state tells the cases apart: `failed` = the restart never
        // happened (the old server is still up), `idle` = a fresh process.
        const state = await readBuildState();
        if (state === 'failed') {
          clearInterval(poll);
          onFailed();
          return;
        }
        if (state === 'idle') {
          clearInterval(poll);
          window.location.reload();
          return;
        }
        // Still preparing (Story BS-53): the build or the staged install runs while this server
        // stays up — progress, not silence. It ends in a restart or in `failed` (the server
        // bounds both with its own timeout).
        if (state === 'building' || state === 'updating') return;
        // State unreadable: after a minute of uninterrupted health, reload —
        // against a healthy server a reload is correct either way.
        healthyPollsWithoutDown++;
        if (state === null && healthyPollsWithoutDown >= 20) {
          clearInterval(poll);
          window.location.reload();
        } else if (healthyPollsWithoutDown > 60 && !timedOut) {
          timedOut = true;
          onTimedOut();
        }
        return;
      }
      clearInterval(poll);
      toast.success(successMessage);
      setTimeout(() => window.location.reload(), 1500);
    } catch {
      clearTimeout(timeout);
      if (!serverWentDown) {
        serverWentDown = true;
        onServerDown?.();
      }
      consecutiveErrors++;
      if (consecutiveErrors > 60 && !timedOut) {
        timedOut = true;
        onTimedOut();
      }
    }
  }, 3000);

  return () => clearInterval(poll);
}

interface TemplateVariable {
  name: string;
  description: string;
}

/**
 * Codex instructions editor (Story 44.6) — mirrors the Claude system-prompt
 * editor's grammar (fixed-sections accordion / debounced user area / template
 * variables / resolved preview) against the codex-instructions endpoints.
 * Engine-separated storage: `codexCustomInstructions` only — the copy button
 * is an explicit one-way SNAPSHOT of the Claude user area, never a live link.
 * Deliberately NOT gated on Codex connectivity: preferences are declarations,
 * independent of runtime engine availability.
 */
function CodexInstructionsEditor() {
  const { t } = useTranslation('settings');
  const { preferences, updatePreference } = usePreferencesStore();
  const currentProjectSlug = useSessionStore((s) => s.currentProjectSlug);

  const [fixedSectionsText, setFixedSectionsText] = useState<string>('');
  const [resolvedPreview, setResolvedPreview] = useState<string | null>(null);
  const [variables, setVariables] = useState<TemplateVariable[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [sectionsExpanded, setSectionsExpanded] = useState(false);

  const [text, setText] = useState('');
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Value awaiting the debounced save — flushed (not dropped) on unmount. */
  const pendingSaveRef = useRef<string | null>(null);
  const isFocusedRef = useRef(false);
  /** The box holds the user's own typing, not the last value synced from the store. */
  const editedSinceSyncRef = useRef(false);
  const isCustomized = preferences.codexCustomInstructions != null;
  const claudeUserArea = preferences.customSystemPrompt;
  const asyncQuestions = preferences.codexAsyncQuestions === true;

  // Fetch fixed sections (+ resolved preview when a project is selected). Same assembly as the
  // server's buildCodexInstructions: identity, the waiting-question section unless async
  // questions are chosen, then bmad for a BMad project.
  useEffect(() => {
    setIsLoading(true);
    const fixedParts = (sections: { identity: string; questions: string; bmad: string }, isBmadProject: boolean) => [
      sections.identity,
      ...(asyncQuestions ? [] : [sections.questions]),
      ...(isBmadProject ? [sections.bmad] : []),
    ].join('\n');
    if (currentProjectSlug) {
      Promise.all([
        preferencesApi.getCodexInstructions(),
        projectsApi.getCodexInstructions(currentProjectSlug),
      ])
        .then(([tpl, preview]) => {
          setFixedSectionsText(fixedParts(tpl.sections, preview.isBmadProject));
          setResolvedPreview(preview.resolved);
          setVariables(tpl.variables as TemplateVariable[]);
        })
        .catch(() => {})
        .finally(() => setIsLoading(false));
    } else {
      preferencesApi.getCodexInstructions()
        .then((tpl) => {
          setFixedSectionsText(fixedParts(tpl.sections, false));
          setVariables(tpl.variables as TemplateVariable[]);
        })
        .catch(() => {})
        .finally(() => setIsLoading(false));
    }
  }, [currentProjectSlug, asyncQuestions]);

  // Sync local state when preferences change (multi-device sync). Only text the
  // user is editing is protected; a focused but untouched box follows the store.
  useEffect(() => {
    if (isFocusedRef.current && editedSinceSyncRef.current) return;
    editedSinceSyncRef.current = false;
    setText(preferences.codexCustomInstructions ?? '');
  }, [preferences.codexCustomInstructions]);

  // Leaving the box with nothing left to save re-syncs it: a change from
  // another device skipped while typing must not stay hidden under old text.
  const handleBlur = useCallback(() => {
    isFocusedRef.current = false;
    if (pendingSaveRef.current !== null) return;
    editedSinceSyncRef.current = false;
    setText(usePreferencesStore.getState().preferences.codexCustomInstructions ?? '');
  }, []);

  const handleChange = useCallback((value: string) => {
    setText(value);
    editedSinceSyncRef.current = true;
    pendingSaveRef.current = value;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      pendingSaveRef.current = null;
      updatePreference('codexCustomInstructions', value || undefined);
      toast.success(t('toast.codexInstructionsSaved'));
    }, 1000);
  }, [updatePreference]);

  const handleRestore = useCallback(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    pendingSaveRef.current = null;
    updatePreference('codexCustomInstructions', undefined);
    setText('');
    toast.success(t('toast.codexInstructionsRestored'));
  }, [updatePreference]);

  const handleCopyFromClaude = useCallback(() => {
    // Click-time snapshot of the Claude user area; the two fields stay
    // independent afterwards (no live link — SM Decision 5).
    const snapshot = claudeUserArea ?? '';
    if (!snapshot) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    // The copy replaces any unsaved typing — left behind, the unmount flush
    // would save that older draft over the copy.
    pendingSaveRef.current = null;
    setText(snapshot);
    updatePreference('codexCustomInstructions', snapshot);
    toast.success(t('toast.codexInstructionsCopied'));
  }, [claudeUserArea, updatePreference]);

  // FLUSH (not discard) the pending save on unmount — same rule as the
  // Claude system-prompt editor above.
  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      if (pendingSaveRef.current !== null) {
        const value = pendingSaveRef.current;
        pendingSaveRef.current = null;
        updatePreference('codexCustomInstructions', value || undefined);
      }
    };
  }, [updatePreference]);

  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <label className="block text-sm font-medium text-gray-900 dark:text-white">
          {t('advanced.codexInstructions')}
        </label>
        <div className="flex items-center gap-2">
          {isCustomized && (
            <button
              type="button"
              onClick={handleRestore}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium
                         text-blue-600 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-300
                         bg-blue-50 dark:bg-blue-900/30 hover:bg-blue-100 dark:hover:bg-blue-900/50
                         border border-blue-200 dark:border-blue-700 rounded-md transition-colors"
            >
              <RotateCcw className="w-3 h-3" />
              {t('advanced.restoreDefault')}
            </button>
          )}
        </div>
      </div>
      <p className="mb-2 text-xs text-gray-500 dark:text-gray-300">
        {t('advanced.codexInstructionsDesc')}
      </p>

      {isLoading ? (
        <div className="w-full h-[260px] rounded-lg border border-gray-300 dark:border-surface-line-strong bg-gray-50 dark:bg-surface-raised flex items-center justify-center">
          <span className="text-sm text-gray-400">{t('advanced.promptLoading')}</span>
        </div>
      ) : (
        <>
          {/* Read-only fixed sections accordion */}
          <div className="mb-3 border border-gray-300 dark:border-surface-line-strong rounded-lg overflow-hidden">
            <button
              type="button"
              onClick={() => setSectionsExpanded(!sectionsExpanded)}
              aria-expanded={sectionsExpanded}
              className="w-full flex items-center gap-2 px-3 py-2 text-xs font-medium
                         text-gray-600 dark:text-gray-300
                         bg-gray-50 dark:bg-surface-inset hover:bg-gray-100 dark:hover:bg-surface-subtle
                         transition-colors"
            >
              <ChevronRight className={`w-3.5 h-3.5 transition-transform ${sectionsExpanded ? 'rotate-90' : ''}`} />
              {t('advanced.fixedSectionsLabel')}
              <span className="ml-auto text-[10px] text-gray-400 dark:text-gray-500">
                {t('advanced.fixedSectionsNote')}
              </span>
            </button>
            {sectionsExpanded && (
              <pre
                aria-readonly="true"
                className="px-3 py-2 text-xs font-mono bg-gray-50 dark:bg-surface-inset
                           text-gray-500 dark:text-gray-400 whitespace-pre-wrap
                           max-h-60 overflow-y-auto border-t border-gray-200 dark:border-surface-line"
              >
                {fixedSectionsText}
              </pre>
            )}
          </div>

          {/* User area separator + explicit one-way copy action */}
          <div className="flex items-center gap-2 mb-2">
            <span className="text-xs font-medium text-gray-600 dark:text-gray-300">
              {t('advanced.userAreaLabel')}
            </span>
            {isCustomized && (
              <span className="px-1.5 py-0.5 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-700 rounded text-[10px] text-blue-600 dark:text-blue-400">
                {t('advanced.customPromptActive')}
              </span>
            )}
            <button
              type="button"
              onClick={handleCopyFromClaude}
              disabled={!claudeUserArea}
              title={t('advanced.codexCopyFromClaude')}
              className="ml-auto inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md transition-colors
                         border border-gray-300 dark:border-surface-line-strong
                         text-gray-600 dark:text-gray-300
                         enabled:hover:bg-gray-100 enabled:dark:hover:bg-surface-subtle
                         disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Copy className="w-3 h-3" />
              {t('advanced.codexCopyFromClaude')}
            </button>
          </div>

          {/* User-editable textarea */}
          <textarea
            id="codex-custom-instructions"
            value={text}
            onChange={(e) => handleChange(e.target.value)}
            onFocus={() => { isFocusedRef.current = true; }}
            onBlur={handleBlur}
            placeholder={t('advanced.userAreaPlaceholder')}
            rows={8}
            className="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                       bg-white dark:bg-surface-raised text-gray-900 dark:text-white font-mono text-sm
                       focus:outline-none focus:ring-2 focus:ring-blue-500 resize-y"
          />
        </>
      )}
      <div className="mt-1 flex items-center justify-between gap-2">
        {!currentProjectSlug ? (
          <p className="min-w-0 text-xs text-gray-500 dark:text-gray-400">
            {t('advanced.promptNoProject')}
          </p>
        ) : (
          <span />
        )}
        <p
          className="shrink-0 whitespace-nowrap text-xs text-gray-500 dark:text-gray-300 cursor-default"
          title={t('advanced.charCountBreakdown', {
            system: fixedSectionsText.length,
            user: text.length,
          })}
        >
          {t('advanced.charCount', { count: fixedSectionsText.length + text.length })}
        </p>
      </div>

      {/* Available template variables */}
      {variables.length > 0 && (
        <div className="mt-3 p-3 bg-gray-50 dark:bg-surface-raised/50 border border-gray-300 dark:border-surface-line rounded-lg">
          <p className="text-xs font-medium text-gray-700 dark:text-gray-200 mb-2">
            {t('advanced.templateVariables')}
          </p>
          <div className="space-y-1">
            {variables.map((v) => (
              <div key={v.name} className="flex items-start gap-2 text-xs">
                <code className="px-1.5 py-0.5 bg-gray-200 dark:bg-surface-subtle rounded text-blue-600 dark:text-blue-400 font-mono shrink-0">
                  {`{${v.name}}`}
                </code>
                <span className="text-gray-500 dark:text-gray-300">{templateVariableDescription(t, v)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Preview assembled instructions */}
      {currentProjectSlug && (
        <div className="mt-3">
          <button
            type="button"
            onClick={() => {
              if (!showPreview) {
                projectsApi.getCodexInstructions(currentProjectSlug)
                  .then((data) => setResolvedPreview(data.resolved))
                  .catch(() => {});
              }
              setShowPreview(!showPreview);
            }}
            className="text-xs text-gray-500 dark:text-gray-300 hover:text-gray-700 dark:hover:text-gray-300 underline"
          >
            {t(showPreview ? 'advanced.previewClose' : 'advanced.previewOpen')}
          </button>
          {showPreview && resolvedPreview && (
            <pre className="mt-2 p-3 text-xs font-mono bg-gray-100 dark:bg-surface-page border border-gray-300 dark:border-surface-line rounded-lg overflow-x-auto whitespace-pre-wrap text-gray-600 dark:text-gray-300 max-h-60 overflow-y-auto">
              {resolvedPreview}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

export function AdvancedSettingsSection() {
  const { t, i18n } = useTranslation('settings');
  const { preferences, updatePreference } = usePreferencesStore();
  const currentProjectSlug = useSessionStore((s) => s.currentProjectSlug);

  // Fixed sections text from server
  const [fixedSectionsText, setFixedSectionsText] = useState<string>('');
  const [resolvedPreview, setResolvedPreview] = useState<string | null>(null);
  const [variables, setVariables] = useState<TemplateVariable[]>([]);
  const [isLoadingPrompt, setIsLoadingPrompt] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [sectionsExpanded, setSectionsExpanded] = useState(false);

  // Local state for user area with debounced save
  const [promptText, setPromptText] = useState('');
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Value awaiting the debounced save — flushed (not dropped) on unmount. */
  const pendingPromptSaveRef = useRef<string | null>(null);
  const isPromptFocusedRef = useRef(false);
  const promptEditedSinceSyncRef = useRef(false);
  const isCustomized = preferences.customSystemPrompt != null;
  const showMigrationBanner = (preferences as Record<string, unknown>)._systemPromptMigrated === true;

  // Fetch fixed sections from server
  useEffect(() => {
    setIsLoadingPrompt(true);
    if (currentProjectSlug) {
      projectsApi.getSystemPrompt(currentProjectSlug)
        .then((data) => {
          const parts = [data.sections.common, data.sections.engineSpecific];
          if (data.sections.bmad) parts.push(data.sections.bmad);
          setFixedSectionsText(parts.join('\n'));
          setResolvedPreview(data.resolved);
          setVariables(data.variables as TemplateVariable[]);
        })
        .catch(() => {})
        .finally(() => setIsLoadingPrompt(false));
    } else {
      preferencesApi.getSystemPromptTemplate()
        .then((data) => {
          const parts = [data.sections.common, data.sections.sdk];
          setFixedSectionsText(parts.join('\n'));
          setVariables(data.variables as TemplateVariable[]);
        })
        .catch(() => {})
        .finally(() => setIsLoadingPrompt(false));
    }
  }, [currentProjectSlug]);

  // Fetch resolved preview when project changes or user area changes
  useEffect(() => {
    if (!currentProjectSlug) return;
    projectsApi.getSystemPrompt(currentProjectSlug)
      .then((data) => {
        setResolvedPreview(data.resolved);
      })
      .catch(() => {});
  }, [currentProjectSlug, preferences.customSystemPrompt]);

  // Sync local state when preferences change (multi-device sync). Only text the
  // user is editing is protected; a focused but untouched box follows the store.
  useEffect(() => {
    if (isPromptFocusedRef.current && promptEditedSinceSyncRef.current) return;
    promptEditedSinceSyncRef.current = false;
    setPromptText(preferences.customSystemPrompt ?? '');
  }, [preferences.customSystemPrompt]);

  // Leaving the box with nothing left to save re-syncs it (same rule as the
  // Codex instructions editor).
  const handlePromptBlur = useCallback(() => {
    isPromptFocusedRef.current = false;
    if (pendingPromptSaveRef.current !== null) return;
    promptEditedSinceSyncRef.current = false;
    setPromptText(usePreferencesStore.getState().preferences.customSystemPrompt ?? '');
  }, []);

  const handlePromptChange = useCallback((value: string) => {
    setPromptText(value);
    promptEditedSinceSyncRef.current = true;
    pendingPromptSaveRef.current = value;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      pendingPromptSaveRef.current = null;
      updatePreference('customSystemPrompt', value || undefined);
      toast.success(t('toast.systemPromptSaved'));
    }, 1000);
  }, [updatePreference]);

  const handleRestoreDefault = useCallback(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    pendingPromptSaveRef.current = null;
    updatePreference('customSystemPrompt', undefined);
    updatePreference('_systemPromptMigrated' as keyof typeof preferences, undefined);
    setPromptText('');
    toast.success(t('toast.systemPromptRestored'));
  }, [updatePreference]);

  const handleDismissMigration = useCallback(() => {
    updatePreference('_systemPromptMigrated' as keyof typeof preferences, undefined);
  }, [updatePreference]);

  // FLUSH (not discard) the pending save on unmount: typing and then leaving
  // the section within the 1s debounce used to drop the edit entirely.
  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      if (pendingPromptSaveRef.current !== null) {
        const value = pendingPromptSaveRef.current;
        pendingPromptSaveRef.current = null;
        updatePreference('customSystemPrompt', value || undefined);
      }
    };
  }, [updatePreference]);

  // A Claude turn limit outside its range is refused (the box reverts, nothing is
  // saved) — the same range the server PATCH and the MCP settings tools enforce.
  const [rejectedLimits, setRejectedLimits] = useState<Partial<Record<ClaudeTurnLimitKey, boolean>>>({});
  const handleNumberCommit = useCallback((
    key: ClaudeTurnLimitKey,
    value: number | undefined,
    label: string,
  ) => {
    const accepted = value === undefined || isValidClaudeTurnLimit(key, value);
    setRejectedLimits((prev) => ({ ...prev, [key]: !accepted }));
    if (!accepted) return false;
    updatePreference(key, value);
    toast.success(t('toast.settingChanged', { label }));
    return true;
  }, [updatePreference]);
  const limitRange = (key: ClaudeTurnLimitKey) => ({
    min: CLAUDE_TURN_LIMITS[key].min.toLocaleString(i18n.language),
    max: CLAUDE_TURN_LIMITS[key].max.toLocaleString(i18n.language),
  });
  /** The range error under a box: just refused, or a stored value (older save, restored backup) the turns ignore. */
  const limitError = (key: ClaudeTurnLimitKey) => {
    const stored = preferences[key];
    if (!rejectedLimits[key] && (stored === undefined || isValidClaudeTurnLimit(key, stored))) return null;
    return t(CLAUDE_TURN_LIMITS[key].integer ? 'advanced.limitOutOfRangeInteger' : 'advanced.limitOutOfRange', limitRange(key));
  };

  // Server info
  const [isDevMode, setIsDevMode] = useState<boolean | null>(null);
  const [isDebugMode, setIsDebugMode] = useState<boolean>(false);
  const [debugDefaults, setDebugDefaults] = useState<DebugDefaults | undefined>(undefined);
  const [serverVersion, setServerVersion] = useState('');

  useEffect(() => {
    api.get<{ isDevMode: boolean; isDebugMode?: boolean; debugDefaults?: DebugDefaults; version: string }>('/server/info')
      .then((data) => {
        setIsDevMode(data.isDevMode);
        setIsDebugMode(data.isDebugMode ?? false);
        setDebugDefaults(data.debugDefaults);
        setServerVersion(data.version);
      })
      .catch(() => { /* ignore */ });
  }, []);

  // Debug mode toggle — controls whether the restarted server has HAMMOC_DEBUG=1
  const [debugModeToggle, setDebugModeToggle] = useState(false);
  useEffect(() => { setDebugModeToggle(isDebugMode); }, [isDebugMode]);

  // Build/update progress state
  const [isProcessing, setIsProcessing] = useState(false);
  const [processPhase, setProcessPhase] = useState<'building' | 'restarting'>('building');
  const [buildElapsed, setBuildElapsed] = useState(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Update check state
  const [isCheckingUpdate, setIsCheckingUpdate] = useState(false);
  const [latestVersion, setLatestVersion] = useState<string | null>(null);
  const [updateAvailable, setUpdateAvailable] = useState(false);

  // Cleanup elapsed timer on unmount
  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, []);

  const stopProcessing = useCallback(() => {
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = null;
    setIsProcessing(false);
  }, []);

  /** Poll the restart/update to its end; every end state releases the spinner. */
  const startHealthPoll = useCallback((successMessage: string) => pollServerHealth({
    successMessage,
    onServerDown: () => setProcessPhase('restarting'),
    onFailed: () => {
      stopProcessing();
      toast.error(t('toast.serverRestartPrepFailed'));
    },
    onTimedOut: () => {
      stopProcessing();
      toast.error(t('toast.serverRestartTimedOut'));
    },
  }), [stopProcessing, t]);

  // Story BS-53: the restart / update asks how to apply first — when the running work is
  // done, now with the running conversations asked to stop, or at once (cutting them).
  const [chooser, setChooser] = useState<SafeRestartKind | null>(null);
  const planPhase = useSafeRestartStore((s) => s.status?.phase ?? 'idle');
  const planActive = planPhase !== 'idle' && planPhase !== 'failed';

  const startSafeRestart = useCallback((kind: SafeRestartKind, mode: SafeRestartMode) => {
    setChooser(null);
    safeRestartApi.start(kind === 'update'
      ? { kind, mode, version: latestVersion ?? '' }
      : { kind, mode, debugMode: debugModeToggle })
      .then((status) => useSafeRestartStore.getState().apply(status))
      .catch((err: unknown) => toast.error(err instanceof Error ? err.message : t('toast.serverRestartFailed')));
  }, [debugModeToggle, latestVersion, t]);

  /**
   * The confirmation of an immediate restart, with what it would cut now (Story BS-53). The
   * counts are left out when they cannot be read — the warning in the question still stands.
   */
  const confirmImmediate = useCallback(async (question: string): Promise<boolean> => {
    let cuts = '';
    try {
      const { conversations, runners, jobs = [] } = await safeRestartApi.activity();
      if (conversations > 0 || runners > 0) cuts = `\n\n${t('advanced.safeRestart.immediateCuts', { conversations, runners })}`;
      // ISSUE-197: background work (backup, move…) an immediate restart cuts, by name.
      if (jobs.length > 0) {
        const list = jobs.map((kind) => t(`common:safeRestart.job.${kind}`)).join(', ');
        cuts += `\n\n${t('advanced.safeRestart.immediateCutsJobs', { list })}`;
      }
    } catch { /* counts unknown */ }
    return window.confirm(question + cuts);
  }, [t]);

  const handleServerRestart = useCallback(async () => {
    if (!(await confirmImmediate(t('confirm.serverRestart')))) return;
    setIsProcessing(true);
    setProcessPhase('building');
    setBuildElapsed(0);
    timerRef.current = setInterval(() => setBuildElapsed((prev) => prev + 1), 1000);
    const cancelPoll = startHealthPoll(t('toast.buildComplete'));
    api.post('/server/restart', { debugMode: debugModeToggle }).catch(() => {
      // Refused (403 remote / 409 in-progress / spawn failure) — the server
      // never goes down, so stop the spinner and the poll instead of letting
      // both run forever.
      cancelPoll();
      stopProcessing();
      toast.error(t('toast.serverRestartFailed'));
    });
  }, [confirmImmediate, debugModeToggle, startHealthPoll, stopProcessing]);

  const handleCheckUpdate = useCallback(async () => {
    setIsCheckingUpdate(true);
    try {
      const result = await api.get<{ currentVersion: string; latestVersion: string; updateAvailable: boolean }>('/server/check-update');
      setLatestVersion(result.latestVersion);
      setUpdateAvailable(result.updateAvailable);
      if (!result.updateAvailable) {
        toast.success(t('toast.alreadyLatest'));
      }
    } catch {
      toast.error(t('toast.updateCheckFailed'));
    } finally {
      setIsCheckingUpdate(false);
    }
  }, []);

  const handleUpdate = useCallback(async () => {
    if (!(await confirmImmediate(t('confirm.updateVersion', { version: latestVersion })))) return;
    setIsProcessing(true);
    setProcessPhase('building');
    setBuildElapsed(0);
    timerRef.current = setInterval(() => setBuildElapsed((prev) => prev + 1), 1000);
    const cancelPoll = startHealthPoll(t('toast.updateComplete'));
    api.post('/server/update', latestVersion ? { version: latestVersion } : {}).catch(() => {
      cancelPoll();
      stopProcessing();
      toast.error(t('toast.serverRestartFailed'));
    });
  }, [confirmImmediate, latestVersion, startHealthPoll, stopProcessing]);

  return (
    <div className="space-y-8">
      <SettingsSyncNotice />

      {/* Server Management - conditional on dev/user mode */}
      {isDevMode !== null && (
        <div>
          <div className="flex items-center gap-3 mb-2">
            {isDevMode
              ? <RefreshCw className="w-5 h-5 text-gray-500 dark:text-gray-300" aria-hidden="true" />
              : <Download className="w-5 h-5 text-gray-500 dark:text-gray-300" aria-hidden="true" />
            }
            <div>
              <p className="text-sm font-medium text-gray-900 dark:text-white">
                {t(isDevMode ? 'advanced.serverRestart' : 'advanced.softwareUpdate')}
              </p>
              <p className="text-xs text-gray-500 dark:text-gray-300">
                {t(isDevMode ? 'advanced.serverRestartDesc' : 'advanced.currentVersion', isDevMode ? undefined : { version: serverVersion })}
              </p>
            </div>
          </div>

          {isDevMode ? (
            /* Dev mode: rebuild & restart + debug toggle */
            <div className="space-y-2">
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setChooser((c) => (c === 'rebuild' ? null : 'rebuild'))}
                  disabled={isProcessing || planActive}
                  className={`inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg transition-colors
                    ${isProcessing
                      ? 'bg-gray-300 dark:bg-gray-600 text-gray-500 dark:text-gray-300 cursor-not-allowed'
                      : 'bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-700 hover:bg-red-100 dark:hover:bg-red-900/40'
                    }`}
                >
                  <RefreshCw className={`w-4 h-4 ${isProcessing ? 'animate-spin' : ''}`} />
                  {isProcessing ? t(`advanced.${processPhase}`, { elapsed: buildElapsed }) : t('advanced.serverRebuild')}
                </button>
                {isDebugMode && (
                  <span className="text-xs px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300">
                    DEBUG
                  </span>
                )}
              </div>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={debugModeToggle}
                  onChange={(e) => setDebugModeToggle(e.target.checked)}
                  disabled={isProcessing}
                  className="w-3.5 h-3.5 rounded border-gray-300 dark:border-surface-line-strong text-blue-600 focus:ring-blue-500"
                />
                <span className="text-xs text-gray-600 dark:text-gray-300">
                  {t('advanced.debugModeToggle')}
                </span>
              </label>
            </div>
          ) : (
            /* User mode: check update & apply */
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={handleCheckUpdate}
                disabled={isProcessing || isCheckingUpdate}
                className={`inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg transition-colors
                  border border-gray-300 dark:border-surface-line-strong
                  ${isCheckingUpdate
                    ? 'bg-gray-300 dark:bg-gray-600 text-gray-500 dark:text-gray-300 cursor-not-allowed'
                    : 'bg-white dark:bg-surface-raised text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-surface-subtle'
                  }`}
              >
                <RefreshCw className={`w-4 h-4 ${isCheckingUpdate ? 'animate-spin' : ''}`} />
                {isCheckingUpdate ? t('advanced.checking') : t('advanced.checkUpdate')}
              </button>

              {updateAvailable && latestVersion && (
                <button
                  type="button"
                  onClick={() => setChooser((c) => (c === 'update' ? null : 'update'))}
                  disabled={isProcessing || planActive}
                  className={`inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg transition-colors
                    ${isProcessing
                      ? 'bg-gray-300 dark:bg-gray-600 text-gray-500 dark:text-gray-300 cursor-not-allowed'
                      : 'bg-blue-50 dark:bg-blue-900/20 text-blue-600 dark:text-blue-400 border border-blue-200 dark:border-blue-700 hover:bg-blue-100 dark:hover:bg-blue-900/40'
                    }`}
                >
                  <Download className={`w-4 h-4 ${isProcessing ? 'animate-bounce' : ''}`} />
                  {isProcessing
                    ? t(`advanced.${processPhase === 'restarting' ? 'restarting' : 'updating'}`, { elapsed: buildElapsed })
                    : t('advanced.updateTo', { version: latestVersion })
                  }
                </button>
              )}

              {latestVersion && !updateAvailable && (
                <span className="text-xs text-green-600 dark:text-green-400">
                  {t('advanced.latestVersion')}
                </span>
              )}
            </div>
          )}

          {chooser && !planActive && (
            <div className="mt-3 space-y-2 rounded-lg border border-gray-200 dark:border-surface-line p-3" data-testid="safe-restart-chooser">
              <p className="text-xs text-gray-600 dark:text-gray-300">{t('advanced.safeRestart.question')}</p>
              {([
                ['when-idle', 'whenIdle'],
                ['now', 'now'],
              ] as const).map(([mode, key]) => (
                <button
                  key={mode}
                  type="button"
                  data-testid={`safe-restart-choose-${mode}`}
                  onClick={() => startSafeRestart(chooser, mode)}
                  className="block w-full text-left rounded-md border border-gray-300 dark:border-surface-line-strong px-3 py-2 hover:bg-gray-50 dark:hover:bg-surface-subtle"
                >
                  <span className="block text-sm font-medium text-gray-900 dark:text-white">{t(`advanced.safeRestart.${key}`)}</span>
                  <span className="block text-xs text-gray-500 dark:text-gray-300">{t(`advanced.safeRestart.${key}Desc`)}</span>
                </button>
              ))}
              <button
                type="button"
                data-testid="safe-restart-choose-immediate"
                onClick={() => {
                  const kind = chooser;
                  setChooser(null);
                  if (kind === 'update') void handleUpdate();
                  else void handleServerRestart();
                }}
                className="block w-full text-left rounded-md border border-red-200 dark:border-red-800 px-3 py-2 hover:bg-red-50 dark:hover:bg-red-900/20"
              >
                <span className="block text-sm font-medium text-red-600 dark:text-red-400">{t('advanced.safeRestart.immediate')}</span>
                <span className="block text-xs text-gray-500 dark:text-gray-300">{t('advanced.safeRestart.immediateDesc')}</span>
              </button>
            </div>
          )}

          {planPhase !== 'idle' && (
            <div className="mt-3 overflow-hidden rounded-lg">
              <SafeRestartBanner />
            </div>
          )}
        </div>
      )}

      {/* ===== Common group (both engines) ===== */}
      <div className="pt-2 border-t border-gray-200 dark:border-surface-line">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
          {t('advanced.groupCommon')}
        </h3>
        <p className="mt-0.5 text-xs text-gray-400 dark:text-gray-500">{t('advanced.groupCommonDesc')}</p>
      </div>

      {/* System Prompt */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <label className="block text-sm font-medium text-gray-900 dark:text-white">
            {t('advanced.systemPrompt')}
          </label>
          <div className="flex items-center gap-2">
            {isCustomized && (
              <button
                type="button"
                onClick={handleRestoreDefault}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium
                           text-blue-600 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-300
                           bg-blue-50 dark:bg-blue-900/30 hover:bg-blue-100 dark:hover:bg-blue-900/50
                           border border-blue-200 dark:border-blue-700 rounded-md transition-colors"
              >
                <RotateCcw className="w-3 h-3" />
                {t('advanced.restoreDefault')}
              </button>
            )}
          </div>
        </div>

        {/* Migration banner */}
        {showMigrationBanner && (
          <div className="mb-2 p-3 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 rounded-lg flex items-start gap-2">
            <p className="text-xs text-amber-700 dark:text-amber-300 flex-1">
              {t('advanced.migrationBanner')}
            </p>
            <button
              type="button"
              onClick={handleDismissMigration}
              className="shrink-0 p-0.5 text-amber-500 hover:text-amber-700 dark:hover:text-amber-300"
              aria-label={t('common:button.close')}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {isLoadingPrompt ? (
          <div className="w-full h-[260px] rounded-lg border border-gray-300 dark:border-surface-line-strong bg-gray-50 dark:bg-surface-raised flex items-center justify-center">
            <span className="text-sm text-gray-400">{t('advanced.promptLoading')}</span>
          </div>
        ) : (
          <>
            {/* Read-only fixed sections accordion */}
            <div className="mb-3 border border-gray-300 dark:border-surface-line-strong rounded-lg overflow-hidden">
              <button
                type="button"
                onClick={() => setSectionsExpanded(!sectionsExpanded)}
                aria-expanded={sectionsExpanded}
                className="w-full flex items-center gap-2 px-3 py-2 text-xs font-medium
                           text-gray-600 dark:text-gray-300
                           bg-gray-50 dark:bg-surface-inset hover:bg-gray-100 dark:hover:bg-surface-subtle
                           transition-colors"
              >
                <ChevronRight className={`w-3.5 h-3.5 transition-transform ${sectionsExpanded ? 'rotate-90' : ''}`} />
                {t('advanced.fixedSectionsLabel')}
                <span className="ml-auto text-[10px] text-gray-400 dark:text-gray-500">
                  {t('advanced.fixedSectionsNote')}
                </span>
              </button>
              {sectionsExpanded && (
                <pre
                  aria-readonly="true"
                  className="px-3 py-2 text-xs font-mono bg-gray-50 dark:bg-surface-inset
                             text-gray-500 dark:text-gray-400 whitespace-pre-wrap
                             max-h-60 overflow-y-auto border-t border-gray-200 dark:border-surface-line"
                >
                  {fixedSectionsText}
                </pre>
              )}
            </div>

            {/* User area separator */}
            <div className="flex items-center gap-2 mb-2">
              <span className="text-xs font-medium text-gray-600 dark:text-gray-300">
                {t('advanced.userAreaLabel')}
              </span>
              {isCustomized && (
                <span className="px-1.5 py-0.5 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-700 rounded text-[10px] text-blue-600 dark:text-blue-400">
                  {t('advanced.customPromptActive')}
                </span>
              )}
            </div>

            {/* User-editable textarea */}
            <textarea
              id="custom-system-prompt"
              value={promptText}
              onChange={(e) => handlePromptChange(e.target.value)}
              onFocus={() => { isPromptFocusedRef.current = true; }}
              onBlur={handlePromptBlur}
              placeholder={t('advanced.userAreaPlaceholder')}
              rows={8}
              className="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                         bg-white dark:bg-surface-raised text-gray-900 dark:text-white font-mono text-sm
                         focus:outline-none focus:ring-2 focus:ring-blue-500 resize-y"
            />
          </>
        )}
        <div className="mt-1 flex items-center justify-between gap-2">
          {!currentProjectSlug ? (
            <p className="min-w-0 text-xs text-gray-500 dark:text-gray-400">
              {t('advanced.promptNoProject')}
            </p>
          ) : (
            <span />
          )}
          <p
            className="shrink-0 whitespace-nowrap text-xs text-gray-500 dark:text-gray-300 cursor-default"
            title={t('advanced.charCountBreakdown', {
              system: fixedSectionsText.length,
              user: promptText.length,
            })}
          >
            {t('advanced.charCount', { count: fixedSectionsText.length + promptText.length })}
          </p>
        </div>

        {/* Available template variables */}
        {variables.length > 0 && (
          <div className="mt-3 p-3 bg-gray-50 dark:bg-surface-raised/50 border border-gray-300 dark:border-surface-line rounded-lg">
            <p className="text-xs font-medium text-gray-700 dark:text-gray-200 mb-2">
              {t('advanced.templateVariables')}
            </p>
            <div className="space-y-1">
              {variables.map((v) => (
                <div key={v.name} className="flex items-start gap-2 text-xs">
                  <code className="px-1.5 py-0.5 bg-gray-200 dark:bg-surface-subtle rounded text-blue-600 dark:text-blue-400 font-mono shrink-0">
                    {`{${v.name}}`}
                  </code>
                  <span className="text-gray-500 dark:text-gray-300">{templateVariableDescription(t, v)}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Preview Full Prompt */}
        {currentProjectSlug && (
          <div className="mt-3">
            <button
              type="button"
              onClick={() => {
                if (!showPreview) {
                  projectsApi.getSystemPrompt(currentProjectSlug)
                    .then((data) => setResolvedPreview(data.resolved))
                    .catch(() => {});
                }
                setShowPreview(!showPreview);
              }}
              className="text-xs text-gray-500 dark:text-gray-300 hover:text-gray-700 dark:hover:text-gray-300 underline"
            >
              {t(showPreview ? 'advanced.previewClose' : 'advanced.previewOpen')}
            </button>
            {showPreview && resolvedPreview && (
              <pre className="mt-2 p-3 text-xs font-mono bg-gray-100 dark:bg-surface-page border border-gray-300 dark:border-surface-line rounded-lg overflow-x-auto whitespace-pre-wrap text-gray-600 dark:text-gray-300 max-h-60 overflow-y-auto">
                {resolvedPreview}
              </pre>
            )}
          </div>
        )}
      </div>

      {/* Codex Instructions (Story 44.6) — sibling editor, engine-attributed */}
      <CodexInstructionsEditor />

      {/* Card entrance animation: streaming cards bubble in one by one (both engines) */}
      <div>
        <label className="flex items-start gap-3 cursor-pointer">
          <input
            type="checkbox"
            checked={preferences.cardEntranceAnimation ?? true}
            onChange={(e) => {
              updatePreference('cardEntranceAnimation', e.target.checked);
              toast.success(t('toast.settingChanged', { label: t('advanced.cardEntranceAnimation') }));
            }}
            className="mt-1 w-4 h-4 rounded border-gray-300 dark:border-surface-line-strong text-blue-600 focus:ring-blue-500"
          />
          <div>
            <span className="text-sm text-gray-900 dark:text-white">{t('advanced.cardEntranceAnimation')}</span>
            <p className="text-xs text-gray-500 dark:text-gray-300">{t('advanced.cardEntranceAnimationDesc')}</p>
          </div>
        </label>
      </div>

      {/* ===== Claude-only group (formerly "SDK-only" — post-Epic-44 the engine
           axis is Claude/Codex, and none of these knobs reach a codex session) ===== */}
      <div className="pt-2 border-t border-gray-200 dark:border-surface-line">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
          {t('advanced.groupSdk')}
        </h3>
        <p className="mt-0.5 text-xs text-gray-400 dark:text-gray-500">{t('advanced.groupSdkDesc')}</p>
      </div>

      {/* Max Thinking Tokens */}
      <div>
        <label
          htmlFor="max-thinking-tokens"
          className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
        >
          {t('advanced.maxThinkingTokens')}
        </label>
        <CommittedNumberInput
          id="max-thinking-tokens"
          min={CLAUDE_TURN_LIMITS.maxThinkingTokens.min}
          max={CLAUDE_TURN_LIMITS.maxThinkingTokens.max}
          aria-invalid={limitError('maxThinkingTokens') !== null}
          step={1024}
          value={preferences.maxThinkingTokens}
          onCommit={(v) => handleNumberCommit('maxThinkingTokens', v, t('advanced.maxThinkingTokens'))}
          placeholder={t('advanced.sdkDefault')}
          className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                     bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                     focus:outline-none focus:ring-2 focus:ring-blue-500"
        />
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('advanced.maxThinkingTokensDesc', limitRange('maxThinkingTokens'))}
        </p>
        {limitError('maxThinkingTokens') && (
          <p role="alert" data-testid="max-thinking-tokens-error" className="mt-1 text-xs text-red-600 dark:text-red-400">
            {limitError('maxThinkingTokens')}
          </p>
        )}
      </div>

      {/* Max Turns */}
      <div>
        <label
          htmlFor="max-turns"
          className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
        >
          {t('advanced.maxTurns')}
        </label>
        <CommittedNumberInput
          id="max-turns"
          min={CLAUDE_TURN_LIMITS.maxTurns.min}
          max={CLAUDE_TURN_LIMITS.maxTurns.max}
          aria-invalid={limitError('maxTurns') !== null}
          step={1}
          value={preferences.maxTurns}
          onCommit={(v) => handleNumberCommit('maxTurns', v, t('advanced.maxTurns'))}
          placeholder={t('advanced.unlimited')}
          className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                     bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                     focus:outline-none focus:ring-2 focus:ring-blue-500"
        />
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('advanced.maxTurnsDesc', limitRange('maxTurns'))}
        </p>
        {limitError('maxTurns') && (
          <p role="alert" data-testid="max-turns-error" className="mt-1 text-xs text-red-600 dark:text-red-400">
            {limitError('maxTurns')}
          </p>
        )}
      </div>

      {/* Max Budget (USD) */}
      <div>
        <label
          htmlFor="max-budget"
          className="block text-sm font-medium text-gray-900 dark:text-white mb-2"
        >
          {t('advanced.maxBudget')}
        </label>
        <CommittedNumberInput
          id="max-budget"
          min={CLAUDE_TURN_LIMITS.maxBudgetUsd.min}
          max={CLAUDE_TURN_LIMITS.maxBudgetUsd.max}
          aria-invalid={limitError('maxBudgetUsd') !== null}
          step={0.01}
          value={preferences.maxBudgetUsd}
          onCommit={(v) => handleNumberCommit('maxBudgetUsd', v, t('advanced.maxBudget'))}
          placeholder={t('advanced.unlimited')}
          className="w-full max-w-xs px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                     bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                     focus:outline-none focus:ring-2 focus:ring-blue-500"
        />
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-300">
          {t('advanced.maxBudgetDesc', limitRange('maxBudgetUsd'))}
        </p>
        {limitError('maxBudgetUsd') && (
          <p role="alert" data-testid="max-budget-error" className="mt-1 text-xs text-red-600 dark:text-red-400">
            {limitError('maxBudgetUsd')}
          </p>
        )}
      </div>

      {/* Thinking block visibility (Opus 4.7+ flipped API default to 'omitted'; same on 4.8) */}
      <div>
        <label className="flex items-start gap-3 cursor-pointer">
          <input
            type="checkbox"
            checked={preferences.showThinkingBlocks ?? true}
            onChange={(e) => {
              updatePreference('showThinkingBlocks', e.target.checked);
              toast.success(t('toast.settingChanged', { label: t('advanced.showThinkingBlocks') }));
            }}
            className="mt-1 w-4 h-4 rounded border-gray-300 dark:border-surface-line-strong text-blue-600 focus:ring-blue-500"
          />
          <div>
            <span className="text-sm text-gray-900 dark:text-white">{t('advanced.showThinkingBlocks')}</span>
            <p className="text-xs text-gray-500 dark:text-gray-300">{t('advanced.showThinkingBlocksDesc')}</p>
          </div>
        </label>
      </div>

      {/* Auto-compaction master switch — Claude only (SDK query settings + CLI
          --settings blob both honor it; codex never consumes the preference) */}
      <div>
        <label className="flex items-start gap-3 cursor-pointer">
          <input
            type="checkbox"
            checked={preferences.autoCompactEnabled ?? true}
            onChange={(e) => {
              updatePreference('autoCompactEnabled', e.target.checked);
              toast.success(t('toast.settingChanged', { label: t('advanced.autoCompactEnabled') }));
            }}
            className="mt-1 w-4 h-4 rounded border-gray-300 dark:border-surface-line-strong text-blue-600 focus:ring-blue-500"
          />
          <div>
            <span className="text-sm text-gray-900 dark:text-white">{t('advanced.autoCompactEnabled')}</span>
            <p className="text-xs text-gray-500 dark:text-gray-300">{t('advanced.autoCompactEnabledDesc')}</p>
          </div>
        </label>
      </div>

      {/* File Checkpointing — Claude SDK only (codex has no file-checkpoint
          mechanism at all: thread/rollback never reverts disk files) */}
      <div>
        <p className="text-sm font-medium text-gray-900 dark:text-white mb-3">
          {t('advanced.fileCheckpointing')}
        </p>
        <div className="space-y-3">
          {/* Chat checkpointing */}
          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={preferences.enableChatCheckpointing ?? true}
              onChange={(e) => {
                updatePreference('enableChatCheckpointing', e.target.checked);
                toast.success(t('toast.settingChanged', { label: t('advanced.chatCheckpointing') }));
              }}
              className="mt-1 w-4 h-4 rounded border-gray-300 dark:border-surface-line-strong text-blue-600 focus:ring-blue-500"
            />
            <div>
              <span className="text-sm text-gray-900 dark:text-white">{t('advanced.chatCheckpointing')}</span>
              <p className="text-xs text-gray-500 dark:text-gray-300">{t('advanced.chatCheckpointingDesc')}</p>
            </div>
          </label>
        </div>
      </div>

      {/* ===== CLI-only group (moved from Global settings) =====
           ISSUE-132: hidden while CLI transmission mode is blocked — these knobs
           only ever affect the CLI engine, which can no longer be reached. Kept
           behind the flag (not deleted) so re-opening the mode restores them. */}
      {!CLI_ENGINE_MODE_BLOCKED && (
        <>
          <div className="pt-2 border-t border-gray-200 dark:border-surface-line">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
              {t('advanced.groupCli')}
            </h3>
            <p className="mt-0.5 text-xs text-gray-400 dark:text-gray-500">{t('advanced.groupCliDesc')}</p>
          </div>
          <CliModeSettingsPanel />
        </>
      )}

      {/* ===== Debug / Diagnostics group (Story BS-6) — gated by HAMMOC_DEBUG ===== */}
      {/* Completely absent from the DOM unless the server reports isDebugMode. */}
      {isDebugMode && (
        <>
          <div className="pt-2 border-t border-gray-200 dark:border-surface-line">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
              {t('advanced.groupDebug')}
            </h3>
            <p className="mt-0.5 text-xs text-gray-400 dark:text-gray-500">{t('advanced.groupDebugDesc')}</p>
          </div>
          <DebugSettingsPanel defaults={debugDefaults} />
        </>
      )}
    </div>
  );
}
