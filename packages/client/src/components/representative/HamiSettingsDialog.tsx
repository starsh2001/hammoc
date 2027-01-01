/**
 * HamiSettingsDialog — the representative's own settings (BS-45 name, BS-46 engines).
 *
 * - Name: the `assistantName` preference (synced to the server and every device;
 *   the server rewrites the name file the next conversation reads). Blank = the
 *   default name.
 * - Engines: the residence's project settings — which engine new conversations
 *   start on (`providerOverride`), whether a limited or failing engine hands the
 *   message to the other one (`engineFallback`), and each engine's model and
 *   effort (`modelOverride`/`effortOverride`, `codexModelOverride`/`codexEffortOverride`).
 * - Permission (BS-47): Auto or Bypass for both engines, stored as each engine's own
 *   override (Claude permission mode, Codex approval × sandbox). Shown as Bypass only
 *   when both engines hold the Bypass pair; saving rewrites any key off the chosen pair.
 * - Hammoc tools (Story 61.2): the residence's tool bundles, the same card as the Harness
 *   Workbench's (presets, "Choose by bundle" for the bundles and switch). No "follow the
 *   global default" here — the residence always stores a person's pick.
 * - Bubbles (Story 63.5): which kinds of news pop a bubble or small alert — the
 *   `hamiBubbles` preference (synced, every device; absent = all on).
 * Saving writes only what changed: the name and the bubbles to the preferences, the rest
 * in one settings PATCH. The representative's conversations send these values — there are
 * no pickers in its input bar.
 */

import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { AlertTriangle, Loader2, X } from 'lucide-react';
import {
  ASSISTANT_NAME_MAX_LENGTH,
  DEFAULT_ASSISTANT_NAME,
  REPRESENTATIVE_PERMISSION_SETTINGS,
  THINKING_EFFORTS,
  resolveAssistantName,
  resolveRepresentativePermission,
  type EngineProvider,
  type RepresentativePermission,
  type ProjectSettingsApiResponse,
  type ThinkingEffort,
  type UpdateProjectSettingsRequest,
  type HammocToolSelection,
  type ProtectedProjectSettingsKey,
  modelBillsToCreditsNow,
} from '@hammoc/shared';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { HAMI_BUBBLE_KINDS, resolveHamiBubbles } from '../../utils/hamiBubbles';
import { projectsApi } from '../../services/api/projects';
import { useCodexStatus } from '../../hooks/useCodexStatus';
import { useCodexModelList, resolveCodexEffortSource } from '../settings/GlobalSettingsSection';
import { MODEL_GROUPS, getVisibleModelGroups, useActiveSubscriptionTier } from '../ModelSelector';
import { useChatStore } from '../../stores/chatStore';
import { HamiAvatar } from './HamiAvatar';
import { HammocToolsCard, HAMMOC_TOOLS_PROTECTED_KEYS } from '../settings/harness/HammocToolsCard';
import { ExternalChangeNotice, GuardedRecordUnreadableNotice, settingsExternalChangeLines } from '../settings/ExternalChangeNotice';
import { useProjectSettingsExternalChange } from '../../hooks/useProjectSettingsExternalChange';
import { useOverlayEscape } from '../../hooks/useOverlayEscape';

interface HamiSettingsDialogProps {
  isOpen: boolean;
  onClose: () => void;
  /** The residence — its project settings hold the engine choices */
  projectSlug: string;
  /** BS-47: the settings were written — the open conversation sends the new values. */
  onSaved?: () => void;
}

interface EngineDraft {
  provider: EngineProvider;
  fallback: boolean;
  /** '' = the engine's own default model */
  claudeModel: string;
  /** '' = default effort */
  claudeEffort: ThinkingEffort | '';
  /** '' = the global Codex default */
  codexModel: string;
  /** '' = the model's default effort */
  codexEffort: string;
  permission: RepresentativePermission;
  /** Story 61.2: the residence's Hammoc tool bundles. */
  tools: HammocToolSelection;
}

function draftFrom(settings: ProjectSettingsApiResponse): EngineDraft {
  return {
    provider: settings.providerOverride ?? settings.effectiveProvider,
    fallback: settings.engineFallback === true,
    claudeModel: settings.modelOverride ?? settings.effectiveModel ?? '',
    claudeEffort: settings.effortOverride ?? '',
    codexModel: settings.codexModelOverride ?? '',
    codexEffort: settings.codexEffortOverride ?? '',
    permission: resolveRepresentativePermission(settings),
    tools: settings.hammocToolsOverride ?? storedToolsFrom(settings),
  };
}

/** A residence with no stored value shows what it resolves to, as an explicit pick. */
function storedToolsFrom(settings: ProjectSettingsApiResponse): HammocToolSelection {
  const e = settings.effectiveHammocTools;
  if (!e) return { preset: 'standard' };
  return e.preset === 'custom' ? { preset: 'custom', bundles: [...e.bundles], allowIrreversible: e.allowIrreversible } : { preset: e.preset };
}

/**
 * Only the fields that changed — an untouched engine setting stays as it was stored.
 * The permission compares against the STORED values: any key off the chosen pair is
 * rewritten, so a mixed or hand-edited pair is put right on save.
 */
function patchFrom(initial: EngineDraft, draft: EngineDraft, stored: ProjectSettingsApiResponse): UpdateProjectSettingsRequest {
  const patch: UpdateProjectSettingsRequest = {};
  const pair = REPRESENTATIVE_PERMISSION_SETTINGS[draft.permission];
  for (const key of Object.keys(pair) as Array<keyof typeof pair>) {
    if (stored[key] !== pair[key]) Object.assign(patch, { [key]: pair[key] });
  }
  if (draft.provider !== initial.provider) patch.providerOverride = draft.provider;
  if (draft.fallback !== initial.fallback) patch.engineFallback = draft.fallback;
  if (draft.claudeModel !== initial.claudeModel) patch.modelOverride = draft.claudeModel;
  if (draft.claudeEffort !== initial.claudeEffort) patch.effortOverride = draft.claudeEffort || null;
  if (draft.codexModel !== initial.codexModel) patch.codexModelOverride = draft.codexModel || null;
  if (draft.codexEffort !== initial.codexEffort) patch.codexEffortOverride = draft.codexEffort || null;
  if (JSON.stringify(draft.tools) !== JSON.stringify(initial.tools)) patch.hammocToolsOverride = draft.tools;
  return patch;
}

/**
 * Story 62.2: the protected fields this dialog answers for — fallback and the permission
 * pair. The engine order, models and efforts are boundary fields (not protected); the
 * tool-bundle field answers on the Hammoc tools card (Story 61.2 AC 14).
 */
const HAMI_PROTECTED_KEYS: readonly ProtectedProjectSettingsKey[] = [
  'engineFallback',
  'permissionModeOverride',
  'codexApprovalPolicyOverride',
  'codexSandboxPolicyOverride',
];

const selectClass = 'w-full px-3 py-2 text-sm rounded-lg border border-gray-300 dark:border-surface-line-strong bg-white dark:bg-surface-field text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-50';

export function HamiSettingsDialog({ isOpen, onClose, projectSlug, onSaved }: HamiSettingsDialogProps) {
  const { t } = useTranslation('common');
  const { t: tSettings } = useTranslation('settings');
  const storedName = usePreferencesStore((s) => s.preferences.assistantName);
  const storedBubbles = usePreferencesStore((s) => s.preferences.hamiBubbles);
  const updatePreference = usePreferencesStore((s) => s.updatePreference);
  const { codexStatus } = useCodexStatus({ skip: !isOpen });
  const codexConnected = codexStatus?.cliInstalled === true && codexStatus?.authenticated === true;
  const { models: codexModels } = useCodexModelList();

  const storedCodexModel = usePreferencesStore((s) => s.preferences.codexDefaultModel);
  // Same credit-model rules as the global default picker (hidden unless allowed, "· Credit").
  const allowCreditOnly = usePreferencesStore((s) => s.preferences.allowCreditOnlyModels ?? false);
  const subscriptionTier = useActiveSubscriptionTier();
  const scopedWeekly = useChatStore((s) => s.subscriptionRateLimit?.scopedWeekly);
  const [nameDraft, setNameDraft] = useState('');
  const [bubblesDraft, setBubblesDraft] = useState(() => resolveHamiBubbles({}));
  // The name and bubbles as the dialog opened: saving writes only what was changed here, so a
  // change another device made meanwhile is not put back (RU-03.2.2 v2 #6 — patchFrom's rule).
  const [nameInitial, setNameInitial] = useState('');
  const [bubblesInitial, setBubblesInitial] = useState(() => resolveHamiBubbles({}));
  const [stored, setStored] = useState<ProjectSettingsApiResponse | null>(null);
  const [initial, setInitial] = useState<EngineDraft | null>(null);
  const [draft, setDraft] = useState<EngineDraft | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const name = resolveAssistantName({ assistantName: storedName });
    const bubbles = resolveHamiBubbles({ hamiBubbles: storedBubbles });
    setNameDraft(name);
    setNameInitial(name);
    setBubblesDraft(bubbles);
    setBubblesInitial(bubbles);
    requestAnimationFrame(() => inputRef.current?.select());
    // Seeded on open only — a live rename from another device must not wipe what
    // is being typed.
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setInitial(null);
    setDraft(null);
    setLoadFailed(false);
    projectsApi.getSettings(projectSlug)
      .then((settings) => {
        if (cancelled) return;
        const seeded = draftFrom(settings);
        setStored(settings);
        setInitial(seeded);
        setDraft(seeded);
      })
      .catch(() => { if (!cancelled) setLoadFailed(true); });
    return () => { cancelled = true; };
  }, [isOpen, projectSlug]);

  useOverlayEscape(isOpen, onClose);

  // Story 62.2: the residence's protected fields edited outside Hammoc wait for an answer here.
  const externalChange = useProjectSettingsExternalChange(
    projectSlug,
    stored,
    (next, reason) => {
      setStored(next);
      if (reason !== 'answer') return;
      // The accepted fallback / permission changed: show them; other unsaved edits stay.
      const seeded = draftFrom(next);
      const answered = { fallback: seeded.fallback, permission: seeded.permission };
      setInitial((i) => (i ? { ...i, ...answered } : i));
      setDraft((d) => (d ? { ...d, ...answered } : d));
    },
    HAMI_PROTECTED_KEYS,
    isOpen,
  );

  // Story 61.2 (AC 14): the tool-bundle field answers on the tools card, like the workbench.
  // It reads nothing itself: the watch above re-reads the same settings for both (Story 66.1).
  const toolsExternalChange = useProjectSettingsExternalChange(
    projectSlug,
    stored,
    (next, reason) => {
      setStored(next);
      if (reason !== 'answer') return;
      // The accepted tool bundles changed: show them; other unsaved edits stay.
      const { tools } = draftFrom(next);
      setInitial((i) => (i ? { ...i, tools } : i));
      setDraft((d) => (d ? { ...d, tools } : d));
    },
    HAMMOC_TOOLS_PROTECTED_KEYS,
    false,
  );

  // "Global default" runs the global Codex default model — its efforts, not the catalog
  // default's (RU-03.2.2 v2 #7 — the project settings' rule).
  const codexEffortsFor = useCallback(
    (codexModel: string) => resolveCodexEffortSource(codexModels, codexModel || (storedCodexModel ?? ''))?.supportedReasoningEfforts ?? [],
    [codexModels, storedCodexModel],
  );
  const codexEffortLevels = useMemo(() => codexEffortsFor(draft?.codexModel ?? ''), [codexEffortsFor, draft?.codexModel]);

  const preview = resolveAssistantName({ assistantName: nameDraft });
  const nameLength = Array.from(nameDraft).length;

  const update = (change: Partial<EngineDraft>) => setDraft((d) => (d ? { ...d, ...change } : d));

  const handleSave = useCallback(async () => {
    const name = resolveAssistantName({ assistantName: nameDraft });
    if (name !== nameInitial) {
      updatePreference('assistantName', name === DEFAULT_ASSISTANT_NAME ? undefined : name);
    }
    // Only the kinds toggled here, over the bubbles stored now.
    const changedKinds = HAMI_BUBBLE_KINDS.filter((kind) => bubblesDraft[kind] !== bubblesInitial[kind]);
    if (changedKinds.length > 0) {
      const bubbles = resolveHamiBubbles({ hamiBubbles: storedBubbles });
      for (const kind of changedKinds) bubbles[kind] = bubblesDraft[kind];
      updatePreference('hamiBubbles', bubbles);
    }
    const patch = initial && draft && stored ? patchFrom(initial, draft, stored) : {};
    if (Object.keys(patch).length > 0) {
      setSaving(true);
      try {
        await projectsApi.updateSettings(projectSlug, patch);
      } catch {
        toast.error(t('hami.settings.saveFailed'));
        setSaving(false);
        return;
      }
      setSaving(false);
      onSaved?.();
    }
    onClose();
  }, [nameDraft, nameInitial, bubblesDraft, bubblesInitial, storedBubbles, updatePreference, initial, draft, stored, projectSlug, onClose, onSaved, t]);

  if (!isOpen) return null;

  const sectionTitle = 'text-xs font-semibold text-gray-500 dark:text-gray-400 mb-2';
  const label = 'block text-xs text-gray-600 dark:text-gray-400 mb-1';

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 backdrop-blur-sm"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="hami-settings-title"
      data-testid="hami-settings-dialog"
    >
      <form
        className="relative flex w-full min-w-0 max-w-md max-h-[90dvh] mx-4 flex-col bg-white dark:bg-surface-raised rounded-xl shadow-xl"
        onSubmit={(e) => { e.preventDefault(); void handleSave(); }}
      >
        <div className="flex items-start gap-3 p-5 pb-3">
          <HamiAvatar size="lg" />
          <div className="min-w-0 flex-1">
            <h2 id="hami-settings-title" className="font-semibold text-gray-900 dark:text-gray-100 truncate">
              {t('hami.settings.title', { name: preview })}
            </h2>
            <p className="text-xs text-gray-500 dark:text-gray-400">{t('hami.tagline')}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-lg text-gray-500 hover:text-gray-700 dark:text-gray-300 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle focus:outline-none focus:ring-2 focus:ring-gray-500"
            aria-label={t('button.close')}
          >
            <X size={20} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-5 pb-2 space-y-5">
          {/* Name */}
          <section>
            <label htmlFor="assistant-name-input" className={label}>
              {t('hami.rename.label')}
            </label>
            <div className="relative">
              <input
                ref={inputRef}
                id="assistant-name-input"
                type="text"
                value={nameDraft}
                maxLength={ASSISTANT_NAME_MAX_LENGTH * 2}
                onChange={(e) => setNameDraft(Array.from(e.target.value).slice(0, ASSISTANT_NAME_MAX_LENGTH).join(''))}
                placeholder={DEFAULT_ASSISTANT_NAME}
                className="w-full pl-3 pr-12 py-2 text-sm rounded-lg border border-gray-300 dark:border-surface-line-strong bg-white dark:bg-surface-field text-gray-900 dark:text-white placeholder:text-gray-400 dark:placeholder:text-gray-500 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
              <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-gray-400 dark:text-gray-500 tabular-nums">
                {nameLength}/{ASSISTANT_NAME_MAX_LENGTH}
              </span>
            </div>
            <div className="mt-1.5 flex items-center justify-between gap-2">
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {t('hami.rename.emptyHint', { name: DEFAULT_ASSISTANT_NAME })}
              </p>
              <button
                type="button"
                onClick={() => setNameDraft(DEFAULT_ASSISTANT_NAME)}
                className="shrink-0 text-xs text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-200"
              >
                {t('hami.rename.resetDefault')}
              </button>
            </div>
            <div className="mt-2 rounded-lg bg-gray-50 dark:bg-surface-sunken px-3 py-2 text-xs text-gray-700 dark:text-gray-300" data-testid="assistant-name-preview">
              <span className="text-gray-500 mr-1">{t('hami.rename.preview')}</span>
              {t('hami.talk', { name: preview })} · {t('hami.note', { name: preview })}
            </div>
          </section>

          {/* Bubbles (Story 63.5) — a global preference, shown before the residence's settings load */}
          <section data-testid="hami-settings-bubbles">
            <p className={sectionTitle}>{t('hami.settings.bubbles.title')}</p>
            <div className="space-y-1.5">
              {HAMI_BUBBLE_KINDS.map((kind) => (
                <label key={kind} className="flex items-center gap-2.5 cursor-pointer text-sm text-gray-800 dark:text-gray-200">
                  <input
                    type="checkbox"
                    checked={bubblesDraft[kind]}
                    onChange={(e) => setBubblesDraft((d) => ({ ...d, [kind]: e.target.checked }))}
                    className="w-4 h-4 rounded border-gray-300 dark:border-surface-line-strong text-sky-600 focus:ring-sky-500"
                    data-testid={`hami-bubble-toggle-${kind}`}
                  />
                  {t(`hami.bubble.kind.${kind}`, { name: preview })}
                </label>
              ))}
            </div>
            <p className="mt-1.5 text-xs text-gray-500 dark:text-gray-400">{t('hami.settings.bubbles.hint', { name: preview })}</p>
          </section>

          {loadFailed && (
            <p className="text-sm text-red-600 dark:text-red-400" data-testid="hami-settings-load-failed">
              {t('hami.settings.loadFailed')}
            </p>
          )}
          {!loadFailed && !draft && (
            <div className="flex justify-center py-4"><Loader2 className="w-5 h-5 animate-spin text-gray-400" aria-hidden="true" /></div>
          )}

          {draft && stored?.guardedRecordUnreadable && <GuardedRecordUnreadableNotice testId="hami-settings-guarded-unreadable" heldByMove={stored.guardedRecordHeldByMove === true} />}
          {draft && stored && externalChange.pendingKeys.length > 0 && (
            <ExternalChangeNotice
              lines={settingsExternalChangeLines(stored.externalChanges, HAMI_PROTECTED_KEYS, tSettings)}
              busy={externalChange.busy}
              onAccept={() => void externalChange.accept()}
              onDiscard={() => void externalChange.discard()}
              testId="hami-settings-external-change"
            />
          )}

          {draft && (
            <>
              {/* Engine order */}
              <section>
                <p className={sectionTitle}>{t('hami.settings.order')}</p>
                <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label={t('hami.settings.order')}>
                  {(['claude', 'codex'] as const).map((provider) => (
                    <button
                      key={provider}
                      type="button"
                      role="radio"
                      aria-checked={draft.provider === provider}
                      onClick={() => update({ provider })}
                      data-testid={`hami-order-${provider}`}
                      className={`px-3 py-2 rounded-lg border text-sm font-medium transition-colors ${
                        draft.provider === provider
                          ? 'border-sky-500 bg-sky-50 text-sky-800 dark:border-sky-400/60 dark:bg-sky-500/15 dark:text-sky-200'
                          : 'border-gray-300 text-gray-700 hover:bg-gray-50 dark:border-surface-line-strong dark:text-gray-200 dark:hover:bg-surface-subtle'
                      }`}
                    >
                      {t(provider === 'claude' ? 'hami.settings.claudeFirst' : 'hami.settings.codexFirst')}
                    </button>
                  ))}
                </div>
                <p className="mt-1.5 text-xs text-gray-500 dark:text-gray-400">{t('hami.settings.orderHint')}</p>
              </section>

              {/* Permission (BS-47) — one choice for both engines */}
              <section>
                <p className={sectionTitle}>{t('hami.settings.permission')}</p>
                <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label={t('hami.settings.permission')}>
                  {(['auto', 'bypass'] as const).map((permission) => {
                    const checked = draft.permission === permission;
                    return (
                      <button
                        key={permission}
                        type="button"
                        role="radio"
                        aria-checked={checked}
                        onClick={() => update({ permission })}
                        data-testid={`hami-permission-${permission}`}
                        className={`px-3 py-2 rounded-lg border text-left transition-colors ${
                          checked
                            ? 'border-sky-500 bg-sky-50 dark:border-sky-400/60 dark:bg-sky-500/15'
                            : 'border-gray-300 hover:bg-gray-50 dark:border-surface-line-strong dark:hover:bg-surface-subtle'
                        }`}
                      >
                        <span className="flex items-center gap-1.5 text-sm font-medium text-gray-900 dark:text-white">
                          <span
                            aria-hidden="true"
                            className={`w-3 h-3 shrink-0 rounded-full ${checked ? 'border-4 border-sky-500 dark:border-sky-400' : 'border border-gray-400 dark:border-gray-500'}`}
                          />
                          {permission === 'auto' ? 'Auto' : 'Bypass'}
                        </span>
                        <span className="block mt-1 text-xs text-gray-500 dark:text-gray-400">
                          {t(permission === 'auto' ? 'hami.settings.permissionAutoHint' : 'hami.settings.permissionBypassHint')}
                        </span>
                      </button>
                    );
                  })}
                </div>
                {draft.permission === 'bypass' && (
                  <p className="mt-1.5 flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-300" data-testid="hami-permission-bypass-warning">
                    <AlertTriangle className="w-3.5 h-3.5 mt-px shrink-0" aria-hidden="true" />
                    {t('hami.settings.permissionBypassWarning')}
                  </p>
                )}
              </section>

              {/* Fallback */}
              <section>
                <label className="flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={draft.fallback}
                    onChange={(e) => update({ fallback: e.target.checked })}
                    className="mt-0.5 w-4 h-4 rounded border-gray-300 dark:border-surface-line-strong text-sky-600 focus:ring-sky-500"
                    data-testid="hami-fallback-toggle"
                  />
                  <span>
                    <span className="block text-sm font-medium text-gray-900 dark:text-white">
                      {t('hami.settings.fallback', { other: draft.provider === 'claude' ? 'Codex' : 'Claude' })}
                    </span>
                    <span className="block text-xs text-gray-500 dark:text-gray-400 mt-0.5">{t('hami.settings.fallbackHint')}</span>
                  </span>
                </label>
              </section>

              {/* Claude */}
              <section>
                <p className={sectionTitle}>Claude</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="hami-claude-model" className={label}>{t('hami.settings.model')}</label>
                    <select
                      id="hami-claude-model"
                      value={draft.claudeModel}
                      onChange={(e) => update({ claudeModel: e.target.value })}
                      className={selectClass}
                    >
                      {getVisibleModelGroups(allowCreditOnly, draft.claudeModel, subscriptionTier).map((group) => (
                        <optgroup key={group.label} label={group.labelKey ? t(`chat:${group.labelKey}`) : group.label}>
                          {group.models.map((model) => (
                            <option key={model.value || 'default'} value={model.value}>
                              {model.value === '' ? t('hami.settings.engineDefault') : model.label}
                              {modelBillsToCreditsNow(model.value, subscriptionTier, scopedWeekly) ? ' · Credit' : ''}
                            </option>
                          ))}
                        </optgroup>
                      ))}
                      {!MODEL_GROUPS.some((group) => group.models.some((model) => model.value === draft.claudeModel)) && (
                        <option value={draft.claudeModel}>{draft.claudeModel}</option>
                      )}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="hami-claude-effort" className={label}>{t('hami.settings.effort')}</label>
                    <select
                      id="hami-claude-effort"
                      value={draft.claudeEffort}
                      onChange={(e) => update({ claudeEffort: e.target.value as ThinkingEffort | '' })}
                      className={selectClass}
                    >
                      <option value="">{t('hami.settings.effortDefault')}</option>
                      {THINKING_EFFORTS.map((level) => (
                        <option key={level} value={level}>{t(`settings:advanced.effortOption.${level}`)}</option>
                      ))}
                    </select>
                  </div>
                </div>
              </section>

              {/* Codex */}
              <section>
                <p className={sectionTitle}>Codex</p>
                {codexStatus && !codexConnected ? (
                  <p className="text-xs text-amber-700 dark:text-amber-300" data-testid="hami-codex-not-connected">
                    {t('hami.settings.codexNotConnected')}
                  </p>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="hami-codex-model" className={label}>{t('hami.settings.model')}</label>
                      <select
                        id="hami-codex-model"
                        value={draft.codexModel}
                        onChange={(e) => {
                          const codexModel = e.target.value;
                          const levels = codexEffortsFor(codexModel);
                          // An effort the new model does not offer falls back to its default.
                          update({ codexModel, ...(draft.codexEffort && !levels.includes(draft.codexEffort) ? { codexEffort: '' } : {}) });
                        }}
                        className={selectClass}
                      >
                        <option value="">{t('hami.settings.codexGlobalDefault')}</option>
                        {(codexModels ?? []).map((m) => (
                          <option key={m.id} value={m.id}>{m.displayName}</option>
                        ))}
                        {draft.codexModel && !(codexModels ?? []).some((m) => m.id === draft.codexModel) && (
                          <option value={draft.codexModel}>{draft.codexModel}</option>
                        )}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="hami-codex-effort" className={label}>{t('hami.settings.effort')}</label>
                      <select
                        id="hami-codex-effort"
                        value={draft.codexEffort}
                        onChange={(e) => update({ codexEffort: e.target.value })}
                        className={selectClass}
                      >
                        <option value="">{t('hami.settings.effortDefault')}</option>
                        {codexEffortLevels.map((level) => (
                          <option key={level} value={level}>{level}</option>
                        ))}
                        {draft.codexEffort && !codexEffortLevels.includes(draft.codexEffort) && (
                          <option value={draft.codexEffort}>{draft.codexEffort}</option>
                        )}
                      </select>
                    </div>
                  </div>
                )}
              </section>

              {/* Hammoc tools (Story 61.2) — the workbench card's Hami variant */}
              {stored && toolsExternalChange.pendingKeys.length > 0 && (
                <ExternalChangeNotice
                  lines={settingsExternalChangeLines(stored.externalChanges, HAMMOC_TOOLS_PROTECTED_KEYS, tSettings)}
                  busy={toolsExternalChange.busy}
                  onAccept={() => void toolsExternalChange.accept()}
                  onDiscard={() => void toolsExternalChange.discard()}
                  testId="hami-tools-external-change"
                />
              )}
              <HammocToolsCard
                variant="hami"
                value={draft.tools}
                catalog={stored?.hammocToolCatalog}
                onChange={(tools) => { if (tools) update({ tools }); }}
              />
            </>
          )}
        </div>

        <div className="flex justify-end gap-2 p-5 pt-3 border-t border-gray-200 dark:border-surface-line">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 bg-gray-100 dark:bg-surface-subtle hover:bg-gray-200 dark:hover:bg-surface-hover rounded-lg transition-colors"
          >
            {t('button.cancel')}
          </button>
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600 rounded-lg transition-colors disabled:opacity-60"
          >
            {saving && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
            {t('button.save')}
          </button>
        </div>
      </form>
    </div>
  );
}
