/**
 * ModelSelector - Icon button with dropdown for selecting the AI model
 *
 * Features:
 * - CPU/chip icon button that opens a grouped model list
 * - Checkmark on currently selected model
 * - All supported Claude models grouped by generation
 * - Signal-strength bar control for thinking effort
 *   · 5 bars when XHigh+Max are available (Opus 4.7+)
 *   · 4 bars when only Max is available (Opus 4.6, Sonnet 4.6)
 *   · 3 bars when neither XHigh nor Max is available (other models)
 * - Opens upward (input area is at bottom)
 * - Outside click / Escape to close
 * - Disabled during streaming
 */

import { useState, useRef, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Cpu, Check } from 'lucide-react';
import type { ThinkingEffort } from '@hammoc/shared';
import { stripNative1MSuffix, isNative1MModel, isAutoNative1MModel, hasNative1MSuffix, isCreditOnlyModel } from '@hammoc/shared';
import { usePreferencesStore } from '../stores/preferencesStore';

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
  description: string;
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
      { value: '', label: 'Default', description: '' },
    ],
  },
  {
    label: 'Aliases (Latest)',
    labelKey: 'model.aliases',
    models: [
      { value: 'opus', label: 'Opus', description: 'Latest Opus' },
      { value: 'sonnet', label: 'Sonnet', description: 'Latest Sonnet' },
      { value: 'haiku', label: 'Haiku', description: 'Latest Haiku' },
    ],
  },
  {
    label: 'Mythos-class',
    models: [
      { value: 'claude-fable-5', label: 'Fable 5', description: 'Mythos-class · 1M' },
    ],
  },
  {
    label: 'Claude 5',
    models: [
      { value: 'claude-sonnet-5', label: 'Sonnet 5', description: 'Speed + intelligence · 1M ctx' },
    ],
  },
  {
    label: 'Claude 4.x',
    labelKey: 'model.claude4x',
    models: [
      { value: 'claude-opus-4-8', label: 'Opus 4.8', description: 'Most capable · 1M ctx' },
      { value: 'claude-opus-4-7', label: 'Opus 4.7', description: '1M ctx' },
      { value: 'claude-opus-4-6', label: 'Opus 4.6', description: '1M ctx' },
      { value: 'claude-sonnet-4-6', label: 'Sonnet 4.6', description: '200K · 1M opt-in' },
      { value: 'claude-opus-4-5-20251101', label: 'Opus 4.5', description: '2025-11-01' },
      { value: 'claude-sonnet-4-5-20250929', label: 'Sonnet 4.5', description: '2025-09-29' },
      { value: 'claude-sonnet-4-20250514', label: 'Sonnet 4', description: '2025-05-14' },
      { value: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5', description: '2025-10-01' },
    ],
  },
];

/**
 * Model groups visible in pickers. Credit-only (Mythos-class) models are hidden
 * unless the `allowCreditOnlyModels` preference is ON — except the currently
 * selected value, which stays visible so the selection state never dangles.
 * Groups left empty by the filter are dropped entirely.
 */
export function getVisibleModelGroups(allowCreditOnly: boolean, selectedValue?: string): ModelGroup[] {
  if (allowCreditOnly) return MODEL_GROUPS;
  const selectedBase = selectedValue ? stripNative1MSuffix(selectedValue) : '';
  return MODEL_GROUPS
    .map((group) => ({
      ...group,
      models: group.models.filter((m) => !isCreditOnlyModel(m.value) || m.value === selectedBase),
    }))
    .filter((group) => group.models.length > 0);
}

/** Find display label for any model value (ignoring a trailing `[1m]` opt-in suffix) */
function getModelDisplayLabel(value: string): string {
  if (!value) return 'Default';
  const base = stripNative1MSuffix(value);
  for (const group of MODEL_GROUPS) {
    const found = group.models.find((m) => m.value === base);
    if (found) return found.label;
  }
  // Show raw value for unknown/custom models
  return base;
}

/** Extract a short display name from a full model ID (e.g. "claude-sonnet-4-5-20250929" → "Sonnet 4.5") */
function formatModelId(modelId: string): string {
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
function getButtonLabel(model: string, activeModel: string | null | undefined): string {
  const effective = model || activeModel || '';
  if (!effective) return '';
  if (effective.includes('opus')) return 'Opus';
  if (effective.includes('sonnet')) return 'Sonnet';
  if (effective.includes('haiku')) return 'Haiku';
  if (effective.includes('fable')) return 'Fable';
  return getModelDisplayLabel(effective).split(' ')[0];
}

/**
 * Effective model for capability checks: user's selection wins; fall back to activeModel
 * (SDK-reported) only when selection is Default (empty).
 */
function effectiveModelId(model: string | null | undefined, activeModel: string | null | undefined): string {
  const raw = (model && model.length > 0 ? model : activeModel) ?? '';
  return stripNative1MSuffix(raw);
}

/** Check if model supports 'max' effort (Opus 4.6+, Sonnet 4.6, Sonnet 5, aliases) */
function supportsMaxEffort(model: string | null | undefined, activeModel: string | null | undefined): boolean {
  const m = effectiveModelId(model, activeModel);
  if (!m) return false;
  return (
    m === 'opus' || m === 'sonnet' ||
    m.includes('opus-4-6') || m.includes('opus-4-7') || m.includes('opus-4-8') || m.includes('sonnet-4-6') ||
    m.includes('sonnet-5') || m.includes('fable')
  );
}

/** Check if model supports 'xhigh' effort (Opus 4.7+, Sonnet 5, Fable) */
function supportsXHighEffort(model: string | null | undefined, activeModel: string | null | undefined): boolean {
  const m = effectiveModelId(model, activeModel);
  if (!m) return false;
  return m === 'opus' || m.includes('opus-4-7') || m.includes('opus-4-8') || m.includes('sonnet-5') || m.includes('fable');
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
  const visibleGroups = getVisibleModelGroups(allowCreditOnly, model);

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
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsOpen(false);
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen]);

  // Auto-clear effort when the selected level becomes unavailable (model change or subscriber detection).
  // Skip while the model is still unknown (Default selection + activeModel not yet reported by the SDK):
  // otherwise the user's saved preference (e.g. Max) would be wiped on first render and the UI would
  // fall back to the SDK default for whichever model eventually arrives.
  useEffect(() => {
    if (!onEffortChange) return;
    if (!effectiveModelId(model, activeModel)) return;
    if (effort === 'max' && !maxAvailable) onEffortChange(undefined);
    else if (effort === 'xhigh' && !xhighAvailable) onEffortChange(undefined);
  }, [effort, maxAvailable, xhighAvailable, onEffortChange, model, activeModel]);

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

  const displayLabel = getModelDisplayLabel(model);
  const buttonLabel = getButtonLabel(model, activeModel);
  // Clamp effort at render time: treat unsupported levels as undefined (fail-closed),
  // but only when the model is concrete - otherwise keep the user's selection visible
  // until activeModel arrives so we don't briefly flash the SDK default.
  const knownModel = !!effectiveModelId(model, activeModel);
  const effectiveEffort = knownModel
    ? ((effort === 'max' && !maxAvailable) || (effort === 'xhigh' && !xhighAvailable) ? undefined : effort)
    : effort;
  // SDK default is 'xhigh' on Opus 4.7+, 'high' on other effort-capable models
  const defaultLevel: ThinkingEffort = xhighAvailable ? 'xhigh' : 'high';
  const isDefault = !effectiveEffort;
  const displayEffort = effectiveEffort ?? defaultLevel;
  const effortLabel = isDefault
    ? `Default (${t(`effort.tooltipFull.${displayEffort}`)})`
    : t(`effort.tooltipFull.${displayEffort}`);
  const tooltip = t('effort.tooltip', { model: displayLabel, effort: effortLabel });
  const bars = xhighAvailable ? BARS_5 : maxAvailable ? BARS_4 : BARS_3;
  const selectedIdx = LEVEL_INDEX[displayEffort];

  // 1M context toggle state. Only meaningful for 1M-capable models. Opus auto-1M
  // is shown locked-ON (free on Max); Sonnet defaults OFF (its 1M needs credits)
  // and the user opts in by appending the `[1m]` suffix to the model value.
  // Credit-only (Mythos-class) models get no toggle at all: the engine always
  // runs them at 1M and their credit billing is model-level, not window-level.
  const oneMBase = stripNative1MSuffix(model);
  const show1MToggle = !!model && isNative1MModel(oneMBase) && !isCreditOnlyModel(oneMBase);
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
          border border-gray-300 dark:border-[#455568]
          bg-white dark:bg-[#263240]
          text-gray-600 dark:text-gray-200
          focus:outline-none focus:ring-2 focus:ring-offset-1 focus:ring-gray-400
          disabled:opacity-50 disabled:cursor-not-allowed
          hover:bg-gray-100 dark:hover:bg-[#253040]
          active:bg-gray-200 dark:active:bg-gray-600
          select-none
          ${isOpen ? 'bg-gray-100 dark:bg-[#253040] ring-2 ring-gray-400 ring-offset-1' : ''}
        `}
      >
        {buttonLabel
          ? <span className="text-[10px] font-semibold truncate">{buttonLabel}</span>
          : <Cpu className="w-4 h-4" aria-hidden="true" />
        }
      </button>

      {/* Dropdown menu (opens upward) */}
      {isOpen && (
        <div
          role="listbox"
          aria-label={t('model.selectAria')}
          className="absolute bottom-full left-0 mb-1 w-64 max-h-96 overflow-y-auto bg-white dark:bg-[#263240] border border-gray-300 dark:border-[#3a4d5e] rounded-lg shadow-lg z-50"
        >
          {/* Effort intensity bar */}
          {onEffortChange && (
            <div
              className="border-b border-gray-300 dark:border-[#3a4d5e]"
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
            <div className="border-b border-gray-300 dark:border-[#3a4d5e]">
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
            const groupLabel = group.labelKey ? t(group.labelKey) : group.label;
            return (
            <div key={group.label}>
              {/* Group divider (not on first group) */}
              {gi > 0 && <div className="border-t border-gray-300 dark:border-[#3a4d5e]" />}

              {/* Group header */}
              <div className="px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                {groupLabel}
              </div>

              {/* Model items */}
              {group.models.map((opt) => {
                const isSelected = opt.value === stripNative1MSuffix(model);
                const creditOnly = isCreditOnlyModel(opt.value);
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
                      hover:bg-gray-100 dark:hover:bg-[#253040]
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
                        {opt.label}
                      </span>
                      {creditOnly && (
                        <span className="ml-1.5 inline-flex items-center rounded border border-amber-400/60 dark:border-amber-500/40 bg-amber-100 dark:bg-amber-500/15 px-1 py-px text-[9px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-400 align-[1px]">
                          {t('model.creditBadge')}
                        </span>
                      )}
                      <span className="ml-2 text-xs text-gray-500 dark:text-gray-400">
                        {opt.value === '' && activeModel
                          ? formatModelId(activeModel)
                          : opt.description}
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
