/**
 * Story BS-27: Output style panel (inside "Harness Workbench").
 *
 * Top: the style the engine runs, the settings file that set it, and the
 * warnings that explain why a choice would not take effect (forced plugin
 * style, unknown value, higher-priority file). Then the save-target picker
 * and one card per style (built-in / user / project / plugin). Apply / Clear
 * patch only the `outputStyle` key of the chosen settings file.
 */

import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import {
  HARNESS_OUTPUT_STYLE_DEFAULT,
  HARNESS_OUTPUT_STYLE_TARGETS,
  type HarnessOutputStyleCard,
  type HarnessOutputStyleTarget,
} from '@hammoc/shared';
import { useHarnessOutputStyleStore } from '../../../stores/harnessOutputStyleStore';
import { useSecretOnSharedDialogStore } from '../../../stores/secretOnSharedDialogStore';
import { getSocket } from '../../../services/socket';
import { EngineSkippedNotice } from './EngineSkippedNotice';

interface Props {
  projectSlug: string;
}

const TARGET_PATH: Record<HarnessOutputStyleTarget, string> = {
  local: '.claude/settings.local.json',
  project: '.claude/settings.json',
  user: '~/.claude/settings.json',
};

const SOURCE_BADGE_CLASS: Record<HarnessOutputStyleCard['source'], string> = {
  builtin: 'bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-200',
  user: 'bg-blue-100 dark:bg-blue-900/40 text-blue-800 dark:text-blue-200',
  project: 'bg-orange-100 dark:bg-orange-900/50 text-orange-800 dark:text-orange-200',
  plugin: 'bg-purple-100 dark:bg-purple-900/40 text-purple-800 dark:text-purple-200',
};

const WARN_CLASS =
  'rounded-md border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-900/30 px-3 py-2 text-sm text-amber-900 dark:text-amber-100';
const SMALL_BUTTON_CLASS =
  'inline-flex items-center rounded-md border border-current px-2 py-0.5 text-xs font-medium hover:opacity-80 disabled:opacity-50';

export function OutputStylePanel({ projectSlug }: Props) {
  const { t } = useTranslation('settings');

  const data = useHarnessOutputStyleStore((s) => s.data);
  const isLoading = useHarnessOutputStyleStore((s) => s.isLoading);
  const error = useHarnessOutputStyleStore((s) => s.error);
  const target = useHarnessOutputStyleStore((s) => s.target);
  const pending = useHarnessOutputStyleStore((s) => s.pending);
  const appliedBannerVisible = useHarnessOutputStyleStore((s) => s.appliedBannerVisible);
  const notApplied = useHarnessOutputStyleStore((s) => s.notApplied);
  const load = useHarnessOutputStyleStore((s) => s.load);
  const setTarget = useHarnessOutputStyleStore((s) => s.setTarget);
  const apply = useHarnessOutputStyleStore((s) => s.apply);
  const dismissAppliedBanner = useHarnessOutputStyleStore((s) => s.dismissAppliedBanner);
  const handleExternalChange = useHarnessOutputStyleStore((s) => s.handleExternalChange);

  useEffect(() => {
    void load(projectSlug);
  }, [load, projectSlug]);

  useEffect(() => {
    // Project-scope events arrive through the workbench's project
    // subscription; the user scope (~/.claude) is subscribed here.
    const socket = getSocket();
    socket.emit('harness:subscribe', { scope: 'user' });
    socket.on('harness:external-change', handleExternalChange);
    return () => {
      socket.off('harness:external-change', handleExternalChange);
      socket.emit('harness:unsubscribe', { scope: 'user' });
    };
  }, [handleExternalChange]);

  const targetLabel = (tg: HarnessOutputStyleTarget) => t(`harness.outputStyle.target.${tg}`);
  const styleLabel = (name: string) =>
    name === HARNESS_OUTPUT_STYLE_DEFAULT ? t('harness.outputStyle.defaultName') : name;

  const runApply = async (style: string | null, tg?: HarnessOutputStyleTarget) => {
    const result = await apply(projectSlug, style, tg);
    if (result.ok || result.code !== 'HARNESS_SECRET_ON_SHARED') return;
    // A secret elsewhere in the shared settings file blocks the write — the
    // same guidance dialog as the other panels, routed to the local file.
    const details = (result.details ?? {}) as { relativePath?: string; lines?: number[]; localSiblingExists?: boolean };
    useSecretOnSharedDialogStore.getState().open({
      origin: 'outputStyle',
      targetPath: details.relativePath || TARGET_PATH.project,
      secretLocations: (details.lines ?? []).map((n) => `L${n}`),
      ...(details.localSiblingExists !== undefined ? { localSiblingExists: details.localSiblingExists } : {}),
      onMoveToLocal: () => {
        setTarget('local');
        void apply(projectSlug, style, 'local');
      },
      onMarkNotSecret: () => {
        useSecretOnSharedDialogStore.getState().close();
      },
    });
  };

  const settings = data?.settings ?? [];
  const targetIndex = HARNESS_OUTPUT_STYLE_TARGETS.indexOf(target);
  const targetValue = settings.find((s) => s.target === target)?.value;
  // A higher-priority file that already carries a value wins over the target (AC 11).
  const overriding = settings.find(
    (s) => HARNESS_OUTPUT_STYLE_TARGETS.indexOf(s.target) < targetIndex && s.value !== undefined,
  );
  const userAndProjectEmpty = !!data && !data.cards.some((c) => c.source === 'user' || c.source === 'project');
  const busy = pending !== null;
  // Names that exist in more than one source — the non-shadowed card is the one the engine picks (AC 5).
  const shadowedNames = new Set((data?.cards ?? []).filter((c) => c.shadowed).map((c) => c.name));

  return (
    <div className="flex flex-col gap-4" data-testid="output-style-panel">
      {/* Current state */}
      {data && (
        <div
          className="rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 p-3 flex flex-col gap-1.5 text-sm min-w-0"
          data-testid="output-style-status"
        >
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="text-gray-500 dark:text-gray-400">{t('harness.outputStyle.status.current')}</span>
            <span className="font-semibold text-gray-900 dark:text-gray-100 [overflow-wrap:anywhere]" data-testid="output-style-effective">
              {styleLabel(data.effective)}
            </span>
          </div>
          <div className="text-xs text-gray-600 dark:text-gray-400 break-words">
            {data.configured.target
              ? t('harness.outputStyle.status.setBy', {
                  file: targetLabel(data.configured.target),
                  path: TARGET_PATH[data.configured.target],
                })
              : t('harness.outputStyle.status.setByNone')}
          </div>
          {!data.engine.ok && (
            <div className="text-xs text-amber-700 dark:text-amber-300" data-testid="output-style-engine-unavailable">
              {t('harness.outputStyle.status.engineUnavailable')}
            </div>
          )}
        </div>
      )}

      {/* A settings file the engine skips sets no style (RU-10.1.2 v2 #18). */}
      <EngineSkippedNotice files={data?.engineSkipped} onNormalized={() => load(projectSlug)} />

      {data?.forced && (
        <div role="status" className={WARN_CLASS} data-testid="output-style-forced-banner">
          {t('harness.outputStyle.warning.forced', { plugin: data.forced.pluginName, style: data.forced.name })}
        </div>
      )}

      {data?.unknownConfigured && (
        <div role="status" className={`${WARN_CLASS} flex flex-wrap items-center gap-2`} data-testid="output-style-unknown-warning">
          <span className="flex-1 min-w-0 break-words">
            {t('harness.outputStyle.warning.unknown', { style: data.configured.value })}
          </span>
          {data.configured.target && (
            <button
              type="button"
              className={SMALL_BUTTON_CLASS}
              disabled={busy}
              onClick={() => void runApply(null, data.configured.target!)}
            >
              {t('harness.outputStyle.action.clear')}
            </button>
          )}
        </div>
      )}

      {notApplied && (
        <div role="status" className={WARN_CLASS} data-testid="output-style-not-applied">
          {t('harness.outputStyle.warning.notApplied', {
            requested: styleLabel(notApplied.requested),
            effective: styleLabel(notApplied.effective),
          })}
        </div>
      )}

      {appliedBannerVisible && (
        <div
          role="status"
          className="flex items-start justify-between gap-3 rounded-md border border-emerald-300 bg-emerald-50 dark:border-emerald-700 dark:bg-emerald-900/30 px-3 py-2 text-sm text-emerald-900 dark:text-emerald-100"
          data-testid="output-style-applied-banner"
        >
          <p className="flex-1">{t('harness.outputStyle.banner.applied')}</p>
          <button
            type="button"
            aria-label={t('harness.outputStyle.banner.dismiss')}
            onClick={dismissAppliedBanner}
            className="text-emerald-700 dark:text-emerald-200 hover:text-emerald-900"
          >
            ×
          </button>
        </div>
      )}

      {error?.code === 'HARNESS_STALE_WRITE' && (
        <div className={WARN_CLASS} data-testid="output-style-stale-banner">
          {t('harness.outputStyle.staleWrite')}
        </div>
      )}
      {error && error.code !== 'HARNESS_STALE_WRITE' && error.code !== 'HARNESS_SECRET_ON_SHARED' && (
        <div className="rounded-md border border-red-300 bg-red-50 dark:border-red-700 dark:bg-red-900/30 px-3 py-2 text-sm text-red-900 dark:text-red-100">
          {error.message}
        </div>
      )}

      {/* Save target */}
      {data && (
        <div className="flex flex-col gap-1.5 min-w-0">
          <label className="flex flex-col sm:flex-row sm:items-center gap-1.5 text-sm">
            <span className="text-gray-700 dark:text-gray-300 shrink-0">{t('harness.outputStyle.target.label')}</span>
            <select
              value={target}
              onChange={(e) => setTarget(e.target.value as HarnessOutputStyleTarget)}
              className="w-full sm:w-auto min-w-0 rounded-md border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 px-2 py-1 text-sm text-gray-900 dark:text-gray-100"
              data-testid="output-style-target"
            >
              {HARNESS_OUTPUT_STYLE_TARGETS.map((tg) => (
                <option key={tg} value={tg}>{targetLabel(tg)}</option>
              ))}
            </select>
          </label>
          <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
            <code className="break-all">{TARGET_PATH[target]}</code>
            <span>
              {targetValue !== undefined
                ? t('harness.outputStyle.target.currentValue', { style: targetValue })
                : t('harness.outputStyle.target.noValue')}
            </span>
            {targetValue !== undefined && (
              <button
                type="button"
                className={SMALL_BUTTON_CLASS}
                disabled={busy}
                onClick={() => void runApply(null)}
                data-testid="output-style-clear-target"
              >
                {t('harness.outputStyle.action.clear')}
              </button>
            )}
          </div>
          {overriding && (
            <div className={`${WARN_CLASS} flex flex-wrap items-center gap-2`} data-testid="output-style-override-warning">
              <span className="flex-1 min-w-0 break-words">
                {t('harness.outputStyle.warning.override', {
                  file: targetLabel(overriding.target),
                  style: overriding.value,
                })}
              </span>
              <button
                type="button"
                className={SMALL_BUTTON_CLASS}
                disabled={busy}
                onClick={() => void runApply(null, overriding.target)}
              >
                {t('harness.outputStyle.action.clearHigher', { file: targetLabel(overriding.target) })}
              </button>
            </div>
          )}
        </div>
      )}

      {isLoading && !data && (
        <div className="flex flex-col gap-2">
          {[0, 1, 2].map((n) => (
            <div key={n} className="h-20 animate-pulse rounded-md bg-gray-100 dark:bg-gray-800" />
          ))}
        </div>
      )}

      {userAndProjectEmpty && (
        <p className="text-xs text-gray-500 dark:text-gray-400" data-testid="output-style-empty-hint">
          {t('harness.outputStyle.emptyHint')}
        </p>
      )}

      {data && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          {data.cards.map((card) => (
            <StyleCard
              key={`${card.source}:${card.pluginKey ?? ''}:${card.absoluteFile ?? card.name}`}
              card={card}
              isActive={card.name === data.effective && !card.shadowed && card.pluginEnabled !== false}
              isWinner={!card.shadowed && shadowedNames.has(card.name)}
              isInTarget={card.name === HARNESS_OUTPUT_STYLE_DEFAULT ? targetValue === undefined : card.name === targetValue}
              busy={busy}
              onApply={() => void runApply(card.name === HARNESS_OUTPUT_STYLE_DEFAULT ? null : card.name)}
              styleLabel={styleLabel}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function StyleCard({
  card,
  isActive,
  isWinner,
  isInTarget,
  busy,
  onApply,
  styleLabel,
}: {
  card: HarnessOutputStyleCard;
  isActive: boolean;
  isWinner: boolean;
  isInTarget: boolean;
  busy: boolean;
  onApply: () => void;
  styleLabel: (name: string) => string;
}) {
  const { t } = useTranslation('settings');
  const isDefault = card.name === HARNESS_OUTPUT_STYLE_DEFAULT;
  const pluginDisabled = card.source === 'plugin' && card.pluginEnabled === false;
  const description = isDefault ? t('harness.outputStyle.defaultDescription') : card.description;

  return (
    <div
      className={
        'rounded-md border bg-white dark:bg-gray-900 p-3 flex flex-col gap-2 min-w-0 '
        + (isActive ? 'border-emerald-400 dark:border-emerald-600' : 'border-gray-200 dark:border-gray-700')
        + (card.shadowed || pluginDisabled ? ' opacity-75' : '')
      }
      data-testid={`output-style-card-${card.source}-${card.name}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="font-semibold text-gray-900 dark:text-gray-100 [overflow-wrap:anywhere]">{styleLabel(card.name)}</div>
          {description && (
            <div className="text-xs text-gray-500 dark:text-gray-400 break-words">{description}</div>
          )}
        </div>
        <button
          type="button"
          onClick={onApply}
          disabled={busy || pluginDisabled || isInTarget}
          className="shrink-0 inline-flex items-center rounded-md bg-blue-600 hover:bg-blue-700 disabled:bg-gray-300 dark:disabled:bg-gray-700 disabled:cursor-not-allowed px-2.5 py-1 text-white text-xs font-medium"
          data-testid="output-style-apply"
        >
          {t('harness.outputStyle.action.apply')}
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <span className={`inline-flex rounded px-1.5 py-0.5 font-medium ${SOURCE_BADGE_CLASS[card.source]}`}>
          {t(`harness.outputStyle.source.${card.source}`)}
        </span>
        {card.pluginName && <span className="text-gray-500 dark:text-gray-400">{card.pluginName}</span>}
        {isActive && (
          <span className="inline-flex rounded px-1.5 py-0.5 font-medium bg-emerald-100 dark:bg-emerald-900/40 text-emerald-800 dark:text-emerald-200">
            {t('harness.outputStyle.badge.active')}
          </span>
        )}
        {isWinner && (
          <span className="inline-flex rounded px-1.5 py-0.5 bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-200">
            {t('harness.outputStyle.badge.winner')}
          </span>
        )}
        {card.forceForPlugin && (
          <span className="inline-flex rounded px-1.5 py-0.5 font-medium bg-red-100 dark:bg-red-900/40 text-red-800 dark:text-red-200">
            {t('harness.outputStyle.badge.forced')}
          </span>
        )}
        {card.shadowed && (
          <span
            className="inline-flex rounded px-1.5 py-0.5 bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300"
            title={t('harness.outputStyle.badge.shadowedHint')}
          >
            {t('harness.outputStyle.badge.shadowed')}
          </span>
        )}
        {pluginDisabled && (
          <span className="inline-flex rounded px-1.5 py-0.5 bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300">
            {t('harness.outputStyle.badge.pluginDisabled')}
          </span>
        )}
        {card.keepCodingInstructions !== undefined && !card.parseFailed && (
          <span className="inline-flex rounded px-1.5 py-0.5 bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300">
            {t(card.keepCodingInstructions
              ? 'harness.outputStyle.badge.keepCoding'
              : 'harness.outputStyle.badge.dropCoding')}
          </span>
        )}
        {card.parseFailed && (
          <span className="inline-flex rounded px-1.5 py-0.5 bg-yellow-100 dark:bg-yellow-900/40 text-yellow-800 dark:text-yellow-200">
            {t('harness.outputStyle.badge.parseFailed')}
          </span>
        )}
      </div>
      {pluginDisabled && (
        <p className="text-xs text-gray-500 dark:text-gray-400">{t('harness.outputStyle.pluginDisabledHint')}</p>
      )}
    </div>
  );
}
