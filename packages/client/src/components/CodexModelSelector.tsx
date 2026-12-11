/**
 * CodexModelSelector — Codex model picker for codex sessions (Epic 41, Story 41.4).
 *
 * A NEW sibling of ModelSelector, deliberately NOT a MODEL_GROUPS extension —
 * the two engines' model sets never mix (Epic AC3). Options come from the live
 * `/api/codex-models` catalog (server-side TTL cache over app-server
 * `model/list`); a fetch failure degrades to the "Default (Codex config)"
 * option only. No 1M toggle.
 *
 * Reasoning-level control (BS-13, lifts 41.3 SM decision 7's deferral): a
 * data-driven ladder inside the dropdown fed by the resolved entry's
 * `supportedReasoningEfforts` (catalog order, tokens rendered VERBATIM —
 * open vocabulary, never a hardcoded list, never translated). Conceptually
 * isomorphic to the Claude effort bar (muted default display, click-again to
 * clear, auto-clear when the resolved model excludes the level) but bound to
 * catalog data instead of capability predicates. Resolution: explicit model →
 * that entry; Default (config) → the default model (engine echo, else the
 * server-reported config model, else the catalog's default-flagged entry —
 * RU-08 v2 #32, so a new conversation shows the ladder before its first
 * turn); unresolvable ⇒ the control stays hidden (no picks the data can't
 * ground).
 *
 * Speed-tier control (BS-31): a second data-gated row under the level ladder,
 * bound to the SAME resolved entry's `serviceTiers` ("기본" + catalog tiers,
 * catalog names/descriptions verbatim). '' = 기본 = the Codex config tier
 * (field omitted on send — the engine's per-turn carrier is non-sticky, so
 * omission genuinely reverts). Unlike the level ladder, auto-clear is LOUD —
 * a toast names the dropped tier, because an unadvertised tier is silently
 * dropped upstream and a quota-costing mode must never change state unseen.
 * The trigger carries a small indicator while a tier is active.
 *
 * Account-awareness: the raw `model/list` response merges the bundled static
 * catalog with the account-fetched remote list, so the SERVER cross-filters it
 * against `~/.codex/models_cache.json` on ChatGPT auth (codexCliService
 * `filterToAccountModels`, fail-open) — bundled leftovers the account rejects
 * no longer reach this list. A Default-(config) pick can still hit an account
 * rejection at send time; that surfaces the upstream reason via the 41.3
 * double-decoded error path plus a how-to-fix hint.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Cpu, Check, Zap } from 'lucide-react';
import { toast } from 'sonner';
import type { CodexModelsResponse, CodexModelEntry } from '@hammoc/shared';
import { api } from '../services/api/client';
import { useClickOutside } from '../hooks/useClickOutside';
import { useOverlayEscape } from '../hooks/useOverlayEscape';

interface CodexModelSelectorProps {
  /** Selected codex model id ('' = Codex config default ⇒ omit from payload) */
  model: string;
  onModelChange: (model: string) => void;
  /**
   * Actual model echoed by the engine (session:created/resumed / usage) — the
   * Default's model only while the server-reported config is not known: a
   * Default turn runs the config default even on a thread an earlier pick
   * pinned (the engine re-asserts it — RU-08 v2 #48).
   */
  activeModel?: string | null;
  /** Selected reasoning level ('' = config default ⇒ omit from payload, BS-13) */
  effort?: string;
  onEffortChange?: (effort: string) => void;
  /** Selected service-tier catalog id ('' = 기본 = Codex config tier ⇒ omit from payload, BS-31) */
  serviceTier?: string;
  onServiceTierChange?: (serviceTier: string) => void;
  /**
   * The conversation's project (RU-08 v2 verify23 new-A): the server reads the config model
   * for that project's folder — where the engine opens the thread, and where a trusted
   * project's own Codex config may set another model than the home config.
   */
  projectSlug?: string;
  disabled?: boolean;
}

/**
 * Split a codex display name into the button's two lines: `GPT <version>` on top, the
 * variant below ("GPT-5.6-Sol" → "GPT 5.6" / "Sol"). Variant-less releases ("GPT-5.5") and
 * names outside the `GPT-<version>[-<variant>]` shape (gpt-oss-120b, Codex Auto Review)
 * stay one line; the latter keep the GPT prefix stripped.
 */
function splitCodexButtonLabel(label: string): { top: string; bottom: string } {
  const m = label.match(/^gpt-(\d+(?:\.\d+)*)(?:-(.+))?$/i);
  if (!m) return { top: label.replace(/^gpt-/i, ''), bottom: '' };
  return { top: `GPT ${m[1]}`, bottom: m[2] ?? '' };
}

export function CodexModelSelector({ model, onModelChange, activeModel, effort = '', onEffortChange, serviceTier = '', onServiceTierChange, projectSlug, disabled }: CodexModelSelectorProps) {
  const { t } = useTranslation('chat');
  const [isOpen, setIsOpen] = useState(false);
  // `models` = the menu (hidden models left out); `catalog` = menu + hidden models — the set
  // the engine judges a turn's tier against. The running model is resolved against
  // `catalog`: a Codex config `model` may name a hidden model (RU-08 v2 verify20 new-A).
  // The answer is tagged with the project it was asked for (RU-08 v2 verify23 new-A): the
  // config model is per project, so after a project switch the previous answer reads as
  // "not known yet" — in the very render the switch lands in, before any effect runs —
  // and never judges (auto-clears) the new project's saved picks.
  const scope = projectSlug ?? '';
  const [loaded, setLoaded] = useState<{
    scope: string;
    models: CodexModelEntry[];
    catalog: CodexModelEntry[];
    // Codex config `model` as the server read it (RU-08 v2 #32) — what a model-less turn
    // runs, even when it is outside the catalog (then no entry carries `isDefault`).
    configModel?: string;
    // Codex config `model_reasoning_effort` (RU-08 v2 #48) — what a level-less turn runs.
    configEffort?: string;
  } | null>(null);
  const current = loaded?.scope === scope ? loaded : null;
  const models = current?.models ?? null;
  const catalog = current?.catalog ?? null;
  const configModel = current?.configModel;
  const configEffort = current?.configEffort;
  const containerRef = useRef<HTMLDivElement>(null);

  useClickOutside(containerRef, () => setIsOpen(false));
  // Escape closes the open dropdown through the shared overlay stack (like the Claude model
  // selector) — the key is then the menu's, so a streaming response is not stopped by it.
  const closeMenu = useCallback(() => setIsOpen(false), []);
  useOverlayEscape(isOpen, closeMenu);

  // Fetch once per mount (and per project) — the component only renders on codex sessions
  // and the server holds a TTL cache, so this stays cheap.
  useEffect(() => {
    let cancelled = false;
    api
      .get<CodexModelsResponse>(scope ? `/codex-models?projectSlug=${encodeURIComponent(scope)}` : '/codex-models')
      .then((res) => {
        if (cancelled) return;
        setLoaded({
          scope,
          models: res.models,
          catalog: [...res.models, ...(res.hiddenModels ?? [])],
          ...(res.configModel ? { configModel: res.configModel } : {}),
          ...(res.configEffort ? { configEffort: res.configEffort } : {}),
        });
      })
      .catch(() => {
        if (cancelled) return;
        setLoaded({ scope, models: [], catalog: [] }); // graceful: default-only fallback
      });
    return () => {
      cancelled = true;
    };
  }, [scope]);

  const handleToggle = useCallback(() => {
    if (disabled) return;
    setIsOpen((prev) => !prev);
  }, [disabled]);

  const handleSelect = useCallback(
    (value: string) => {
      onModelChange(value);
      setIsOpen(false);
    },
    [onModelChange],
  );

  const handlePointerDown = useCallback((e: React.PointerEvent) => {
    e.preventDefault();
  }, []);

  const selectedEntry = model ? catalog?.find((m) => m.id === model) : undefined;

  // The model a "Default (Codex config)" turn runs (RU-08 v2 #32), one value for the level
  // ladder, the speed row and the button label: the server-reported config model, else the
  // catalog's default-flagged entry (config `model` unset ⇒ Codex runs that), else — only
  // when neither is known — the engine echo. A Default turn runs the config default even on
  // a thread an earlier pick pinned (the engine re-asserts it — RU-08 v2 #48), so the echo
  // of that earlier pick must not stand in for the default.
  const defaultModelId = configModel || catalog?.find((m) => m.isDefault)?.id || activeModel || '';
  const runModelId = model || defaultModelId;

  // BS-13 level-control data binding: the entry of the model the turn runs; no such entry
  // (catalog not here yet, model outside it, nothing knowable) ⇒ unresolved — control hidden.
  const effortEntry = runModelId ? catalog?.find((m) => m.id === runModelId) : undefined;
  const effortLevels = effortEntry?.supportedReasoningEfforts ?? [];
  // The level a level-less turn runs (RU-08 v2 #48 — the engine's rule): the config level
  // when the turn's model lists it, else that model's catalog default.
  const defaultEffortLevel = configEffort && effortLevels.includes(configEffort)
    ? configEffort
    : effortEntry?.defaultReasoningEffort;

  // Auto-clear when the RESOLVED entry excludes the current level (model
  // switch / no level data) — ModelSelector precedent. Never fires while the
  // entry is unresolved (catalog still fetching or failed), so a re-seeded
  // saved selection survives the first render; once the catalog is here a
  // Default selection is judged against the default model even before the
  // first turn (RU-08 v2 #32).
  useEffect(() => {
    if (!onEffortChange || !effort) return;
    if (!effortEntry) return;
    if (!(effortEntry.supportedReasoningEfforts ?? []).includes(effort)) onEffortChange('');
  }, [effort, effortEntry, onEffortChange]);

  // BS-31 speed-tier data binding — same resolved entry as the level ladder.
  const serviceTiers = effortEntry?.serviceTiers ?? [];
  // Display name for a tier id from ANY catalog entry: the auto-clear notice
  // and the trigger indicator must name a tier the current entry may not list.
  const tierName = useCallback(
    (id: string) => catalog?.flatMap((m) => m.serviceTiers ?? []).find((tier) => tier.id === id)?.name ?? id,
    [catalog],
  );

  // An unresolved entry is either "not known yet" (catalog still fetching) or
  // "known to be absent": the catalog arrived and the model the turn runs is
  // not in it (a custom provider's model — RU-08 v2 #31; before the first turn
  // the server-reported config model names it — #32). The latter never
  // resolves, and a model outside the catalog advertises no tier, so it
  // auto-clears like one that excludes the tier. A failed fetch (empty list)
  // stays "not known".
  const entryKnownAbsent = !effortEntry && !!runModelId && !!catalog && catalog.length > 0;

  // Auto-clear with a visible notice (BS-31 AC9) — same unresolved-entry guard
  // as the level ladder, so a re-seeded tier survives until its entry resolves.
  useEffect(() => {
    if (!onServiceTierChange || !serviceTier) return;
    if (!effortEntry && !entryKnownAbsent) return;
    if ((effortEntry?.serviceTiers ?? []).some((tier) => tier.id === serviceTier)) return;
    onServiceTierChange('');
    toast.info(t('codexModel.speedAutoCleared', { tier: tierName(serviceTier) }));
  }, [serviceTier, effortEntry, entryKnownAbsent, onServiceTierChange, tierName, t]);

  const handleEffortClick = useCallback(
    (level: string) => {
      if (!onEffortChange) return;
      // Click-again clears back to the config default (toggle-off idiom)
      onEffortChange(effort === level ? '' : level);
      // Do NOT close the dropdown (Claude effort-bar idiom)
    },
    [effort, onEffortChange],
  );
  // Default selection resolves to a REAL model name whenever one is knowable —
  // the same default model the level/speed data binds to (a model outside the
  // catalog shows its id). Only a failed catalog fetch with nothing echoed
  // leaves the icon fallback — unlike claude, the codex default is a concrete
  // config value, so naming it beats a mystery icon.
  const defaultResolvedLabel = !model && defaultModelId
    ? (catalog?.find((m) => m.id === defaultModelId)?.displayName ?? defaultModelId)
    : '';
  const buttonLabel = model ? (selectedEntry?.displayName ?? model) : defaultResolvedLabel;
  // Button-only compaction into two lines (ModelSelector idiom): "GPT 5.6" on top,
  // the variant below. The dropdown and title/aria keep full names.
  const { top: buttonTop, bottom: buttonBottom } = splitCodexButtonLabel(buttonLabel);
  const defaultDescription = defaultModelId
    ? t('codexModel.defaultWithActive', { model: catalog?.find((m) => m.id === defaultModelId)?.displayName ?? defaultModelId })
    : t('codexModel.defaultDescription');
  const activeTierName = serviceTier ? tierName(serviceTier) : '';
  const titleBase = model ? buttonLabel : defaultDescription;

  return (
    <div ref={containerRef} className="relative flex-shrink-0">
      <button
        type="button"
        tabIndex={-1}
        onClick={handleToggle}
        onPointerDown={handlePointerDown}
        disabled={disabled}
        title={activeTierName ? t('codexModel.speedActiveTitle', { label: titleBase, tier: activeTierName }) : titleBase}
        aria-label={
          activeTierName
            ? t('codexModel.speedActiveTitle', {
                label: t('codexModel.selectorAria', { label: model ? buttonLabel : t('codexModel.defaultOption') }),
                tier: activeTierName,
              })
            : t('codexModel.selectorAria', { label: model ? buttonLabel : t('codexModel.defaultOption') })
        }
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        data-testid="codex-model-selector"
        className={`
          relative min-w-[44px] max-w-[96px] h-[28px] rounded-md transition-all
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
        {buttonLabel ? (
          // Default-following labels render muted italic — the name is real but
          // it tracks the config/engine default rather than an explicit pick.
          <span className="flex flex-col items-center leading-none min-w-0">
            <span
              className={`text-[10px] leading-none truncate max-w-full ${
                model ? 'font-semibold' : 'italic font-medium text-gray-500 dark:text-gray-400'
              }`}
            >
              {buttonTop}
            </span>
            {buttonBottom && (
              <span className="mt-[2px] text-[9px] font-medium leading-none text-gray-500 dark:text-gray-400 truncate max-w-full">
                {buttonBottom}
              </span>
            )}
          </span>
        ) : (
          <Cpu className="w-4 h-4" aria-hidden="true" />
        )}
        {/* BS-31: a quota-costing tier is never invisible with the dropdown closed */}
        {serviceTier && (
          <span
            data-testid="codex-speed-indicator"
            className="absolute -top-1 -right-1 flex items-center justify-center w-2.5 h-2.5 rounded-full bg-amber-500 text-white"
            aria-hidden="true"
          >
            <Zap className="w-[7px] h-[7px]" fill="currentColor" />
          </span>
        )}
      </button>

      {/* Dropdown menu (opens upward, ModelSelector idiom) */}
      {isOpen && (
        <div
          role="listbox"
          aria-label={t('codexModel.selectAria')}
          className="absolute bottom-full left-0 mb-1 w-64 max-h-96 overflow-y-auto bg-white dark:bg-surface-raised border border-gray-300 dark:border-surface-line rounded-lg shadow-lg z-50"
        >
          <div className="px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
            {t('codexModel.groupLabel')}
          </div>

          {/* Default (Codex config) — '' omits the model from the payload */}
          <button
            type="button"
            role="option"
            aria-selected={!model}
            onClick={() => handleSelect('')}
            className="w-full px-3 py-2 flex items-start gap-2 text-left hover:bg-gray-100 dark:hover:bg-surface-subtle transition-colors"
          >
            <span className="w-4 shrink-0 pt-0.5">
              {!model && <Check className="w-4 h-4 text-blue-500" aria-hidden="true" />}
            </span>
            <span className="min-w-0">
              <span className="block text-sm text-gray-900 dark:text-white">{t('codexModel.defaultOption')}</span>
              <span className="block text-xs text-gray-500 dark:text-gray-400 truncate">{defaultDescription}</span>
            </span>
          </button>

          {(models ?? []).map((m) => (
            <button
              key={m.id}
              type="button"
              role="option"
              aria-selected={model === m.id}
              onClick={() => handleSelect(m.id)}
              className="w-full px-3 py-2 flex items-start gap-2 text-left hover:bg-gray-100 dark:hover:bg-surface-subtle transition-colors"
            >
              <span className="w-4 shrink-0 pt-0.5">
                {model === m.id && <Check className="w-4 h-4 text-blue-500" aria-hidden="true" />}
              </span>
              <span className="min-w-0">
                <span className="block text-sm text-gray-900 dark:text-white truncate">
                  {m.displayName}
                  {m.isDefault && (
                    <span className="ml-1.5 text-[10px] text-gray-400 dark:text-gray-500">{t('codexModel.configDefaultTag')}</span>
                  )}
                </span>
                {m.description && (
                  <span className="block text-xs text-gray-500 dark:text-gray-400 truncate">{m.description}</span>
                )}
              </span>
            </button>
          ))}

          {/* BS-13: reasoning-level control — rendered only when the resolved
              entry advertises levels; tokens verbatim (open Codex vocabulary) */}
          {onEffortChange && effortEntry && effortLevels.length > 0 && (
            <div
              data-testid="codex-effort-control"
              className="border-t border-gray-200 dark:border-surface-line px-3 py-2"
            >
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                  {t('codexModel.effortLabel')}
                </span>
                {/* No explicit pick: the level a Default turn runs (config, else
                    the model's default) — the engine releases an earlier pick's
                    pin, so the last turn's echo is not it (RU-08 v2 #48) */}
                <span className="text-xs text-gray-500 dark:text-gray-400 truncate" data-testid="codex-effort-status">
                  {effort
                    || (defaultEffortLevel ? t('codexModel.effortDefaultHint', { level: defaultEffortLevel }) : t('codexModel.effortDefaultOption'))}
                </span>
              </div>
              <div className="flex flex-wrap gap-1" role="radiogroup" aria-label={t('codexModel.effortGroupAria')}>
                {effortLevels.map((level) => {
                  const isSelected = effort === level;
                  const isMutedDefault = !effort && level === defaultEffortLevel;
                  return (
                    <button
                      key={level}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      title={level === defaultEffortLevel ? t('codexModel.effortDefaultHint', { level }) : level}
                      aria-label={t('codexModel.effortLevelAria', { level })}
                      onClick={() => handleEffortClick(level)}
                      className={`
                        px-2 py-0.5 rounded text-[11px] font-medium transition-colors border
                        ${isSelected
                          ? 'bg-blue-500 border-blue-500 text-white'
                          : isMutedDefault
                            ? 'border-gray-400 dark:border-gray-500 text-gray-600 dark:text-gray-300 bg-gray-100 dark:bg-surface-hover'
                            : 'border-gray-300 dark:border-surface-line-strong text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-surface-subtle'}
                      `}
                    >
                      {level}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* BS-31: speed-tier control — rendered only when the resolved entry
              advertises tiers; catalog names/descriptions verbatim */}
          {onServiceTierChange && effortEntry && serviceTiers.length > 0 && (
            <div
              data-testid="codex-speed-control"
              className="border-t border-gray-200 dark:border-surface-line px-3 py-2"
            >
              <div className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-1">
                {t('codexModel.speedLabel')}
              </div>
              <div role="radiogroup" aria-label={t('codexModel.speedGroupAria')}>
                {[{ id: '', name: t('codexModel.speedDefaultOption'), description: t('codexModel.speedDefaultDescription') }, ...serviceTiers].map((tier) => {
                  const isSelected = serviceTier === tier.id;
                  return (
                    <button
                      key={tier.id || 'default'}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      onClick={() => onServiceTierChange(tier.id)}
                      className="w-full px-1 py-1 flex items-start gap-2 text-left rounded hover:bg-gray-100 dark:hover:bg-surface-subtle transition-colors"
                    >
                      <span className="w-4 shrink-0 pt-0.5">
                        {isSelected && <Check className="w-4 h-4 text-blue-500" aria-hidden="true" />}
                      </span>
                      <span className="min-w-0">
                        <span className="block text-sm text-gray-900 dark:text-white">{tier.name}</span>
                        {tier.description && (
                          <span className="block text-xs text-gray-500 dark:text-gray-400">{tier.description}</span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
              <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-400" data-testid="codex-speed-usage-notice">
                {t('codexModel.speedUsageNotice')}
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
