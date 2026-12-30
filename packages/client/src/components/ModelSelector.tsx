/**
 * ModelSelector - Icon button with dropdown for selecting the AI model
 *
 * Features:
 * - CPU/chip icon button that opens a grouped model list
 * - Two-line trigger label: family name on top, version digits below
 *   (version comes from the same source as the family, so an alias
 *   selection like "Latest Opus" shows no number until it is concrete)
 * - Checkmark on currently selected model
 * - All supported Claude models grouped by generation
 * - Signal-strength bar control for thinking effort
 *   · 5 bars when XHigh+Max are available (Opus 4.7+, Claude 5, the aliases, and an unknown
 *     Default model — the pinned engine's own default is a Claude 5 model)
 *   · 4 bars when only Max is available (Opus 4.6, Sonnet 4.6)
 *   · 3 bars when neither XHigh nor Max is available (other models)
 * - Opens upward (input area is at bottom)
 * - Outside click / Escape to close
 * - Disabled during streaming
 */

import { useState, useRef, useEffect, useCallback } from 'react';
import { useOverlayEscape } from '../hooks/useOverlayEscape';
import { useTranslation } from 'react-i18next';
import { Cpu, Check } from 'lucide-react';
import type { ThinkingEffort } from '@hammoc/shared';
import { stripNative1MSuffix, isNative1MModel, isAutoNative1MModel, hasNative1MSuffix, isCreditOnlyModel, isMythosClassModel, modelBillsToCreditsNow } from '@hammoc/shared';
import { useChatStore } from '../stores/chatStore';
import { usePreferencesStore } from '../stores/preferencesStore';
import { useAccountStore } from '../stores/accountStore';

/**
 * Active account's subscription tier ("max" / "pro" / "team" …), or null when unknown.
 * Prefers the live credential's account info (present however the user authenticated) and
 * falls back to the stored-account list, which is only populated by logins done inside Hammoc.
 */
export function useActiveSubscriptionTier(): string | null {
  return useAccountStore(
    (s) => s.info?.subscriptionType ?? s.accounts.find((a) => a.active)?.tier ?? null,
  );
}

interface ModelSelectorProps {
  model: string;
  onModelChange: (model: string) => void;
  disabled?: boolean;
  /** Actual model reported by SDK (shown in Default option description) */
  activeModel?: string | null;
  /** Currently selected thinking effort */
  effort?: ThinkingEffort;
  /** Effort change callback */
  onEffortChange?: (effort: ThinkingEffort | undefined) => void;
}

interface ModelOption {
  value: string;
  label: string;
  /** Translated label (chat namespace) — wins over `label` when set. */
  labelKey?: string;
  /** Untranslated description (release dates). */
  description?: string;
  /** Translated description parts (chat namespace), joined with " · " — win over `description`. */
  descriptionKeys?: string[];
}

interface ModelGroup {
  label: string;
  labelKey?: string;
  models: ModelOption[];
}

export const MODEL_GROUPS: ModelGroup[] = [
  {
    label: 'Default',
    labelKey: 'model.defaultLabel',
    models: [
      { value: '', label: 'Default', labelKey: 'model.defaultLabel' },
    ],
  },
  {
    label: 'Aliases (Latest)',
    labelKey: 'model.aliases',
    models: [
      { value: 'opus', label: 'Opus', descriptionKeys: ['model.latestOpus'] },
      { value: 'sonnet', label: 'Sonnet', descriptionKeys: ['model.latestSonnet'] },
      // The engine runs the `haiku` alias as Sonnet in Plan mode (2.1.310 — RU-01.1.2 v2 #14).
      { value: 'haiku', label: 'Haiku', descriptionKeys: ['model.latestHaiku'] },
    ],
  },
  {
    label: 'Mythos-class',
    labelKey: 'model.mythosClass',
    models: [
      // Mythos 5 is deliberately NOT listed: Project Glasswing is invitation-only with no
      // self-serve access, so it is unusable even with usage credits. The credit-only gate
      // below therefore has no target today and sits dormant until a usable credit-billed
      // model ships (see getVisibleModelGroups / isCreditOnlyModel).
      { value: 'claude-fable-5-2', label: 'Fable 5.2', descriptionKeys: ['model.mostCapable', 'model.oneMContext'] },
      { value: 'claude-fable-5-1', label: 'Fable 5.1', descriptionKeys: ['model.oneMContext'] },
      { value: 'claude-fable-5', label: 'Fable 5', descriptionKeys: ['model.oneMContext'] },
    ],
  },
  {
    label: 'Claude 5.x',
    models: [
      { value: 'claude-opus-5-6', label: 'Opus 5.6', descriptionKeys: ['model.codingAgentic', 'model.oneMContext'] },
      { value: 'claude-opus-5-5', label: 'Opus 5.5', descriptionKeys: ['model.oneMContext'] },
      { value: 'claude-opus-5', label: 'Opus 5', descriptionKeys: ['model.oneMContext'] },
      { value: 'claude-sonnet-5-6', label: 'Sonnet 5.6', descriptionKeys: ['model.speedIntelligence', 'model.oneMContext'] },
      { value: 'claude-sonnet-5-5', label: 'Sonnet 5.5', descriptionKeys: ['model.oneMContext'] },
      { value: 'claude-sonnet-5', label: 'Sonnet 5', descriptionKeys: ['model.oneMContext'] },
      { value: 'claude-haiku-5-5', label: 'Haiku 5.5', descriptionKeys: ['model.fastestLowestCost'] },
    ],
  },
  {
    label: 'Claude 4.x',
    labelKey: 'model.claude4x',
    models: [
      { value: 'claude-opus-4-8', label: 'Opus 4.8', descriptionKeys: ['model.oneMContext'] },
      { value: 'claude-opus-4-7', label: 'Opus 4.7', descriptionKeys: ['model.oneMContext'] },
      { value: 'claude-opus-4-6', label: 'Opus 4.6', descriptionKeys: ['model.oneMContext'] },
      { value: 'claude-sonnet-4-6', label: 'Sonnet 4.6', descriptionKeys: ['model.oneMOptIn'] },
      { value: 'claude-opus-4-5-20251101', label: 'Opus 4.5', description: '2025-11-01' },
      { value: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5', description: '2025-10-01' },
    ],
  },
];

/**
 * Model groups visible in pickers. Credit-billed models are hidden unless the
 * `allowCreditOnlyModels` preference is ON — except the currently selected value,
 * which stays visible so the selection state never dangles. Groups left empty by
 * the filter are dropped entirely.
 *
 * Which models count as credit-billed depends on `subscriptionType`: Fable 5 is part
 * of the plan on Max / Team Premium but costs usage credits on Pro / Team Standard.
 * An unknown tier fails closed (treated as credit-billed) so the cost is never hidden.
 */
export function getVisibleModelGroups(allowCreditOnly: boolean, selectedValue?: string, subscriptionType?: string | null): ModelGroup[] {
  if (allowCreditOnly) return MODEL_GROUPS;
  const selectedBase = selectedValue ? stripNative1MSuffix(selectedValue) : '';
  return MODEL_GROUPS
    .map((group) => ({
      ...group,
      models: group.models.filter((m) => !isCreditOnlyModel(m.value, subscriptionType) || m.value === selectedBase),
    }))
    .filter((group) => group.models.length > 0);
}

type Translate = (key: string) => string;

/** A group header in the app language (`labelKey` is a chat-namespace key). */
export function modelGroupLabel(group: ModelGroup, t: Translate): string {
  return group.labelKey ? t(`chat:${group.labelKey}`) : group.label;
}

/** A model option's name in the app language. */
export function modelOptionLabel(opt: ModelOption, t: Translate): string {
  return opt.labelKey ? t(`chat:${opt.labelKey}`) : opt.label;
}

/** A model option's description in the app language. */
export function modelOptionDescription(opt: ModelOption, t: Translate): string {
  return opt.descriptionKeys ? opt.descriptionKeys.map((key) => t(`chat:${key}`)).join(' · ') : opt.description ?? '';
}

/** Find display label for any model value (ignoring a trailing `[1m]` opt-in suffix) */
function getModelDisplayLabel(value: string, t: Translate): string {
  if (!value) return t('chat:model.defaultLabel');
  const base = stripNative1MSuffix(value);
  for (const group of MODEL_GROUPS) {
    const found = group.models.find((m) => m.value === base);
    if (found) return found.label;
  }
  // Show raw value for unknown/custom models
  return base;
}

/** Extract a short display name from a full model ID (e.g. "claude-opus-4-5-20251101" → "Opus 4.5") */
export function formatModelId(modelId: string): string {
  const base = stripNative1MSuffix(modelId);
  for (const group of MODEL_GROUPS) {
    const found = group.models.find((m) => m.value === base);
    if (found) return found.label;
  }
  // Fallback: strip "claude-" prefix and date suffix for readability
  return base
    .replace(/^claude-/, '')
    .replace(/-\d{8}$/, '')
    .replace(/-/g, ' ');
}

/** Get short family name for button label (e.g. "claude-opus-4-6" → "Opus") */
function getButtonLabel(model: string, activeModel: string | null | undefined, t: Translate): string {
  const effective = model || activeModel || '';
  if (!effective) return '';
  if (effective.includes('opus')) return 'Opus';
  if (effective.includes('sonnet')) return 'Sonnet';
  if (effective.includes('haiku')) return 'Haiku';
  if (effective.includes('fable')) return 'Fable';
  return getModelDisplayLabel(effective, t).split(' ')[0];
}

/**
 * Get version digits for the button's second line (e.g. "claude-opus-4-6" → "4.6").
 * Reads the same effective id as getButtonLabel so the two lines never mix sources:
 * a bare alias ("opus") has no version and renders as family-only, instead of
 * borrowing a stale activeModel version from a different family.
 */
function getButtonVersion(model: string, activeModel: string | null | undefined): string {
  const effective = model || activeModel || '';
  if (!effective) return '';
  // Known models yield "Opus 4.6"; unknown ids fall back to "opus 4 9" style
  const match = formatModelId(effective).match(/\d+(?:[ .]\d+)*$/);
  return match ? match[0].replace(/ /g, '.') : '';
}

/**
 * The model the capability checks read when neither a selection nor an active model names one:
 * no model is sent, and the pinned engine then runs its own default — a Claude 5 model on every
 * first-party plan (Opus 5.5 on Max / Team Premium, Sonnet 5.5 otherwise; 0.3.322 engine,
 * RU-03.3 v2 verify14 #33 — the 0.3.357 engine still picks Opus 5.5 on Max, not Opus 5.6). The engine names that pick `default`; it is judged like the bare
 * aliases. Capability checks only — the trigger label and the Default row keep showing "unknown".
 */
const ENGINE_DEFAULT_MODEL = 'default';

/**
 * Effective model for capability checks: user's selection wins; fall back to activeModel
 * (SDK-reported, or the server's reading of the engine default) only when selection is
 * Default (empty), and to the engine's own default when that is unknown too.
 */
function effectiveModelId(model: string | null | undefined, activeModel: string | null | undefined): string {
  const raw = (model && model.length > 0 ? model : activeModel) ?? '';
  return stripNative1MSuffix(raw) || ENGINE_DEFAULT_MODEL;
}

/** The engine's bare aliases (and its `default` pick), resolved by the pinned engine to the Claude 5 generation. */
function isEngineAlias(m: string): boolean {
  return m === ENGINE_DEFAULT_MODEL || m === 'opus' || m === 'sonnet' || m === 'haiku' || m === 'fable';
}

/** Check if model supports 'max' effort (Opus 4.6+, Sonnet 4.6, Sonnet 5, Haiku 5, aliases) */
function supportsMaxEffort(model: string | null | undefined, activeModel: string | null | undefined): boolean {
  const m = effectiveModelId(model, activeModel);
  return (
    isEngineAlias(m) ||
    m.includes('opus-5') || m.includes('opus-4-6') || m.includes('opus-4-7') || m.includes('opus-4-8') || m.includes('sonnet-4-6') ||
    m.includes('sonnet-5') || m.includes('haiku-5') || m.includes('fable')
  );
}

/**
 * Check if model supports 'xhigh' effort (Opus 4.7+, Opus 5, Sonnet 5, Haiku 5, Fable).
 * The bare aliases count: the pinned engine binary resolves them to the Claude 5
 * generation, which supports XHigh (`haiku` → Haiku 5.5 since the 0.3.310 engine).
 */
function supportsXHighEffort(model: string | null | undefined, activeModel: string | null | undefined): boolean {
  const m = effectiveModelId(model, activeModel);
  return (
    isEngineAlias(m) ||
    m.includes('opus-5') || m.includes('opus-4-7') || m.includes('opus-4-8') || m.includes('sonnet-5') || m.includes('haiku-5') || m.includes('fable')
  );
}

/**
 * What the engine runs at when no effort is sent, for XHigh-capable models.
 * Three tiers, as the engine's model table sets them (measured 2026-11-10 on the 0.3.322
 * engine — the effort a turn actually ran at, read from a Stop hook; 0.3.310 gave the same;
 * Opus 5.6 / Sonnet 5.6 measured 2026-12-23 on the 0.3.357 engine):
 *   · Medium — Opus 5.6 / 5.5, Sonnet 5.6 / 5.5, Haiku 5.5 and Fable 5.2.
 *   · XHigh — Opus 4.7 only.
 *   · High — everything else (Opus 5 / 4.8, Sonnet 5, Fable 5.1 / 5).
 *
 * The bare aliases inherit whatever the pinned engine binary resolves them to: as of
 * the 0.3.357 engine `opus`, `sonnet`, `haiku` and `fable` map to claude-opus-5-6,
 * claude-sonnet-5-6, claude-haiku-5-5 and claude-fable-5-2 — all Medium.
 */
function sdkDefaultEffort(model: string | null | undefined, activeModel: string | null | undefined): ThinkingEffort {
  const m = effectiveModelId(model, activeModel);
  if (
    isEngineAlias(m) ||
    m.includes('opus-5-6') || m.includes('opus-5-5') || m.includes('sonnet-5-6') || m.includes('sonnet-5-5') ||
    m.includes('haiku-5') || m.includes('fable-5-2')
  ) return 'medium';
  if (m.includes('opus-4-7')) return 'xhigh';
  return 'high';
}

/** Bar config: level + active/default gradient colors */
interface BarDef {
  level: ThinkingEffort;
  color: string;        // explicit selection
  defaultColor: string; // SDK default (muted)
}

// Gradient via lightness only — hue & saturation constant per palette
// Active:  hsl(217, 91%, L)  — blue
// Default: hsl(152, 68%, L)  — green/emerald
const BARS_3: BarDef[] = [
  { level: 'low', color: 'hsl(217,91%,62%)', defaultColor: 'hsl(152,68%,50%)' },
  { level: 'medium', color: 'hsl(217,91%,53%)', defaultColor: 'hsl(152,68%,42%)' },
  { level: 'high', color: 'hsl(217,91%,44%)', defaultColor: 'hsl(152,68%,34%)' },
];
const BARS_4: BarDef[] = [
  { level: 'low', color: 'hsl(217,91%,62%)', defaultColor: 'hsl(152,68%,50%)' },
  { level: 'medium', color: 'hsl(217,91%,56%)', defaultColor: 'hsl(152,68%,45%)' },
  { level: 'high', color: 'hsl(217,91%,50%)', defaultColor: 'hsl(152,68%,39%)' },
  { level: 'max', color: 'hsl(217,91%,44%)', defaultColor: 'hsl(152,68%,34%)' },
];
const BARS_5: BarDef[] = [
  { level: 'low', color: 'hsl(217,91%,62%)', defaultColor: 'hsl(152,68%,50%)' },
  { level: 'medium', color: 'hsl(217,91%,57%)', defaultColor: 'hsl(152,68%,46%)' },
  { level: 'high', color: 'hsl(217,91%,52%)', defaultColor: 'hsl(152,68%,41%)' },
  { level: 'xhigh', color: 'hsl(217,91%,47%)', defaultColor: 'hsl(152,68%,36%)' },
  { level: 'max', color: 'hsl(217,91%,42%)', defaultColor: 'hsl(152,68%,31%)' },
];

const BAR_HEIGHT = 14; // uniform height for all bars

/** Index lookup for determining "active up to" fill */
const LEVEL_INDEX: Record<ThinkingEffort, number> = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4 };

export function ModelSelector({ model, onModelChange, disabled, activeModel, effort, onEffortChange }: ModelSelectorProps) {
  const { t } = useTranslation('chat');
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const allowCreditOnly = usePreferencesStore((s) => s.preferences.allowCreditOnlyModels ?? false);
  // Fable 5 bills to the plan on Max/Team Premium but to usage credits on Pro/Team
  // Standard — the visibility gate follows the active account's tier.
  const subscriptionTier = useActiveSubscriptionTier();
  const visibleGroups = getVisibleModelGroups(allowCreditOnly, model, subscriptionTier);
  // The badge is a stronger claim than the gate: even on a plan that includes Fable 5, its
  // own weekly allowance (50% of the limits) can run out, and further use then draws credits
  // while other models keep running inside the plan. Read that per-model cap here so the
  // cost signal follows reality instead of the plan alone.
  const scopedWeekly = useChatStore((s) => s.subscriptionRateLimit?.scopedWeekly);
  // RU-01.2.1 v2 #58: what a turn sent with no effort runs on — the server fills the Hammoc
  // default (project override → global default, BS-46) before the engine's own default.
  const projectDefaultEffort = useChatStore((s) => s.projectSettings?.effortOverride);
  const globalDefaultEffort = usePreferencesStore((s) => s.preferences.defaultEffort);
  const hammocDefaultEffort = projectDefaultEffort ?? globalDefaultEffort;

  const maxAvailable = supportsMaxEffort(model, activeModel);
  const xhighAvailable = supportsXHighEffort(model, activeModel);

  // Close on outside click
  useEffect(() => {
    if (!isOpen) return;

    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isOpen]);

  // Close on Escape
  const closeMenu = useCallback(() => setIsOpen(false), []);
  useOverlayEscape(isOpen, closeMenu);

  // Auto-clear effort when the selected level becomes unavailable (model change or subscriber detection).
  // An unknown model is judged as the engine's own default, which takes every level, so a saved
  // Max / XHigh survives until a model that refuses it is actually named (RU-03.3 v2 verify14 #33).
  useEffect(() => {
    if (!onEffortChange) return;
    if (effort === 'max' && !maxAvailable) onEffortChange(undefined);
    else if (effort === 'xhigh' && !xhighAvailable) onEffortChange(undefined);
  }, [effort, maxAvailable, xhighAvailable, onEffortChange]);

  const handleToggle = useCallback(() => {
    if (disabled) return;
    setIsOpen((prev) => !prev);
  }, [disabled]);

  const handleSelect = useCallback(
    (value: string) => {
      onModelChange(value);
      setIsOpen(false);
    },
    [onModelChange]
  );

  const handleEffortClick = useCallback(
    (level: ThinkingEffort) => {
      if (!onEffortChange) return;
      // Toggle off if clicking the already-selected effort
      onEffortChange(effort === level ? undefined : level);
      // Do NOT close dropdown
    },
    [effort, onEffortChange]
  );

  // Prevent focus from moving to button on both desktop and mobile.
  const handlePointerDown = useCallback((e: React.PointerEvent) => {
    e.preventDefault();
  }, []);

  const displayLabel = getModelDisplayLabel(model, t);
  const buttonLabel = getButtonLabel(model, activeModel, t);
  const buttonVersion = getButtonVersion(model, activeModel);
  // Clamp effort at render time: treat unsupported levels as undefined (fail-closed).
  const effectiveEffort = (effort === 'max' && !maxAvailable) || (effort === 'xhigh' && !xhighAvailable) ? undefined : effort;
  // What a turn sent with no effort runs on — shown as "Default (…)" so the hint matches
  // reality: the Hammoc default effort when one is set (clamped for the model as the server
  // clamps it), else the engine's own. Supporting XHigh is not the same thing as defaulting
  // to it: see sdkDefaultEffort for the per-generation defaults (Medium / High / XHigh).
  const defaultLevel: ThinkingEffort = hammocDefaultEffort
    ? ((hammocDefaultEffort === 'max' && !maxAvailable) || (hammocDefaultEffort === 'xhigh' && !xhighAvailable) ? 'high' : hammocDefaultEffort)
    : xhighAvailable ? sdkDefaultEffort(model, activeModel) : 'high';
  const isDefault = !effectiveEffort;
  const displayEffort = effectiveEffort ?? defaultLevel;
  const effortLabel = isDefault
    ? `${t('effort.default')} (${t(`effort.tooltipFull.${displayEffort}`)})`
    : t(`effort.tooltipFull.${displayEffort}`);
  const tooltip = t('effort.tooltip', { model: displayLabel, effort: effortLabel });
  const bars = xhighAvailable ? BARS_5 : maxAvailable ? BARS_4 : BARS_3;
  const selectedIdx = LEVEL_INDEX[displayEffort];

  // 1M context toggle state. Only meaningful for 1M-capable models. Opus auto-1M
  // is shown locked-ON (free on Max); Sonnet defaults OFF (its 1M needs credits)
  // and the user opts in by appending the `[1m]` suffix to the model value.
  // Mythos-class models (Fable/Mythos) get no toggle at all: the engine always
  // runs them at 1M, so the window isn't user-toggleable.
  const oneMBase = stripNative1MSuffix(model);
  const show1MToggle = !!model && isNative1MModel(oneMBase) && !isMythosClassModel(oneMBase);
  const oneMLocked = isAutoNative1MModel(oneMBase);
  const oneMOn = hasNative1MSuffix(model) || oneMLocked;
  // Always show the caveat for capable models so the cost is visible *before*
  // opting in: Opus = "included with Max", Sonnet = "requires usage credits".
  const oneMHint = oneMLocked
    ? t('model.oneMIncludedMax')
    : t('model.oneMCreditsWarning');
  // Amber only when the paid 1M is actually engaged (Sonnet opted in); muted otherwise.
  const oneMHintWarn = oneMOn && !oneMLocked;
  const handleToggle1M = () => {
    if (oneMLocked) return;
    onModelChange(oneMOn ? oneMBase : `${oneMBase}[1m]`);
    // Do NOT close dropdown (same as effort bar)
  };

  return (
    <div ref={containerRef} className="relative flex-shrink-0">
      {/* Icon trigger button */}
      <button
        type="button"
        tabIndex={-1}
        onClick={handleToggle}
        onPointerDown={handlePointerDown}
        disabled={disabled}
        title={tooltip}
        aria-label={t('model.selectorAria', { label: displayLabel })}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        className={`
          w-[44px] h-[28px] rounded-md transition-all
          flex items-center justify-center gap-1 px-1
          border border-gray-300 dark:border-surface-line-strong
          bg-white dark:bg-surface-raised
          text-gray-600 dark:text-gray-200
          focus:outline-none focus:ring-2 focus:ring-offset-1 focus:ring-gray-400
          disabled:opacity-50 disabled:cursor-not-allowed
          hover:bg-gray-100 dark:hover:bg-surface-subtle
          active:bg-gray-200 dark:active:bg-gray-600
          select-none
          ${isOpen ? 'bg-gray-100 dark:bg-surface-subtle ring-2 ring-gray-400 ring-offset-1' : ''}
        `}
      >
        {buttonLabel
          ? (
            <span className="flex flex-col items-center leading-none min-w-0">
              <span className="text-[10px] font-semibold leading-none truncate max-w-full">{buttonLabel}</span>
              {buttonVersion && (
                <span className="mt-[2px] text-[9px] font-medium leading-none text-gray-500 dark:text-gray-400 truncate max-w-full">
                  {buttonVersion}
                </span>
              )}
            </span>
          )
          : <Cpu className="w-4 h-4" aria-hidden="true" />
        }
      </button>

      {/* Dropdown menu (opens upward) */}
      {isOpen && (
        <div
          role="listbox"
          aria-label={t('model.selectAria')}
          className="absolute bottom-full left-0 mb-1 w-64 max-h-96 overflow-y-auto bg-white dark:bg-surface-raised border border-gray-300 dark:border-surface-line rounded-lg shadow-lg z-50"
        >
          {/* Effort intensity bar */}
          {onEffortChange && (
            <div
              className="border-b border-gray-300 dark:border-surface-line"
              aria-label={t('effort.selectorAria', { level: effortLabel ?? '' })}
            >
              {/* Group header — same style as model group headers */}
              <div className="px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                {t('effort.label')}
              </div>

              {/* Bar + level label row — indented to align with model item labels */}
              <div className="px-3 py-2.5 flex items-center gap-2">
                {/* Spacer matching checkmark column (w-4) in model items */}
                <span className="w-4 shrink-0" />
                <div className="flex items-center gap-[3px]" role="radiogroup" aria-label={t('effort.groupAria')}>
                  {bars.map((bar, i) => {
                    const isActive = selectedIdx >= 0 && i <= selectedIdx;
                    return (
                      <button
                        key={bar.level}
                        type="button"
                        role="radio"
                        aria-checked={effectiveEffort === bar.level}
                        onClick={() => handleEffortClick(bar.level)}
                        title={t(`effort.tooltipFull.${bar.level}`)}
                        className={`w-[7px] rounded-[1.5px] transition-all cursor-pointer
                          ${!isActive ? 'bg-gray-300 dark:bg-gray-600 hover:bg-gray-400 dark:hover:bg-gray-500' : ''}
                        `}
                        style={{
                          height: `${BAR_HEIGHT}px`,
                          ...(isActive ? { backgroundColor: isDefault ? bar.defaultColor : bar.color } : {}),
                        }}
                      />
                    );
                  })}
                </div>
                <span className="text-xs text-gray-500 dark:text-gray-400 select-none">
                  {effortLabel}
                </span>
              </div>
            </div>
          )}

          {/* 1M context toggle — only rendered for 1M-capable models */}
          {show1MToggle && (
            <div className="border-b border-gray-300 dark:border-surface-line">
              <div className="px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                {t('model.oneMContext')}
              </div>
              <div className="px-3 py-2.5 flex items-center gap-2">
                {/* Spacer matching checkmark column (w-4) in model items */}
                <span className="w-4 shrink-0" />
                <button
                  type="button"
                  role="switch"
                  aria-checked={oneMOn}
                  aria-label={t('model.oneMAria')}
                  disabled={oneMLocked}
                  onClick={handleToggle1M}
                  onPointerDown={handlePointerDown}
                  title={oneMHint}
                  className={`relative inline-flex h-[18px] w-[32px] flex-shrink-0 items-center rounded-full transition-colors
                    ${oneMOn ? 'bg-blue-500' : 'bg-gray-300 dark:bg-gray-600'}
                    ${oneMLocked ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'}
                  `}
                >
                  <span
                    className={`inline-block h-[14px] w-[14px] transform rounded-full bg-white shadow transition-transform
                      ${oneMOn ? 'translate-x-[16px]' : 'translate-x-[2px]'}
                    `}
                  />
                </button>
                <span className={`text-xs select-none ${oneMHintWarn ? 'text-amber-600 dark:text-amber-400' : 'text-gray-500 dark:text-gray-400'}`}>
                  {oneMHint}
                </span>
              </div>
            </div>
          )}

          {visibleGroups.map((group, gi) => {
            const groupLabel = modelGroupLabel(group, t);
            return (
            <div key={group.label}>
              {/* Group divider (not on first group) */}
              {gi > 0 && <div className="border-t border-gray-300 dark:border-surface-line" />}

              {/* Group header */}
              <div className="px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                {groupLabel}
              </div>

              {/* Model items */}
              {group.models.map((opt) => {
                const isSelected = opt.value === stripNative1MSuffix(model);
                const creditOnly = modelBillsToCreditsNow(opt.value, subscriptionTier, scopedWeekly);
                const labelColor = creditOnly
                  ? (isSelected ? 'font-semibold text-amber-600 dark:text-amber-400' : 'text-amber-700 dark:text-amber-400')
                  : (isSelected ? 'font-semibold text-blue-700 dark:text-blue-300' : 'text-gray-900 dark:text-gray-100');
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onClick={() => handleSelect(opt.value)}
                    className={`w-full text-left px-3 py-1.5 flex items-center gap-2 transition-colors
                      hover:bg-gray-100 dark:hover:bg-surface-subtle
                      ${isSelected ? 'bg-blue-50 dark:bg-blue-900/20' : ''}
                    `}
                  >
                    {/* Checkmark column */}
                    <span className="w-4 flex-shrink-0">
                      {isSelected && <Check className="w-4 h-4 text-blue-500" />}
                    </span>

                    {/* Label + description */}
                    <span className="flex-1 min-w-0">
                      <span className={`text-sm ${labelColor}`}>
                        {modelOptionLabel(opt, t)}
                      </span>
                      {creditOnly && (
                        <span className="ml-1.5 inline-flex items-center rounded border border-amber-400/60 dark:border-amber-500/40 bg-amber-100 dark:bg-amber-500/15 px-1 py-px text-[9px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-400 align-[1px]">
                          {t('model.creditBadge')}
                        </span>
                      )}
                      <span className="ml-2 text-xs text-gray-500 dark:text-gray-400">
                        {opt.value === '' && activeModel
                          ? formatModelId(activeModel)
                          : modelOptionDescription(opt, t)}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          );
          })}
        </div>
      )}
    </div>
  );
}
