/**
 * WeavedocSummaryCard - WeaveDoc mine summary (Epic 45, Story 45.2; WeaveDoc
 * 0.11.0 material-centric rework)
 *
 * A violet summary card led by the two populations — materials and truths —
 * then what the materials answer with and how far their conversion is
 * verified, then the truth verification distribution. This describes
 * composition, not progress: since 0.11.0 a material may answer from its own
 * lines, so zero truths is a normal state for such a mine, and the truth bar
 * says that instead of reading empty as unfinished.
 *
 * The gate pill is THREE states, not two. "Zero open conflicts" is an active
 * claim that the mine may ship, so an unreadable `.weavedoc-state/conflicts.json`
 * has to read as UNKNOWN: folding `null` into `0` with a `??` would turn a
 * state the machine never established into a positive shipping clearance. The
 * entire reason Story 45.1 carries `conflicts: number | null` alongside
 * `machineState.conflictsState` rests on this one branch. And the zero itself
 * is worded as what it is — RECORDED open conflicts, zero — never "no
 * conflicts": a disagreement nobody has found yet is in no ledger, and a search
 * that answers from fragments finds new ones as it reads.
 */

import { useTranslation } from 'react-i18next';
import { AlertTriangle, ArrowUpRight, HelpCircle, ShieldCheck } from 'lucide-react';
import type { WeavedocStatus, WeavedocVerification } from '@hammoc/shared';

import { BackgroundRefreshIndicator } from '../../BackgroundRefreshIndicator.js';

type WeavedocGateState = 'passed' | 'blocked' | 'unknown';

/**
 * null is UNKNOWN and never zero — see the file header. The open count rides
 * along inside the blocked variant so the render never has to coalesce a
 * possibly-null number back into a displayable one.
 */
type WeavedocGate =
  | { state: 'passed' }
  | { state: 'blocked'; count: number }
  | { state: 'unknown' };

function readGate(conflicts: number | null): WeavedocGate {
  if (conflicts === null) return { state: 'unknown' };
  return conflicts > 0 ? { state: 'blocked', count: conflicts } : { state: 'passed' };
}

const GATE_PILL: Record<
  WeavedocGateState,
  { icon: React.ComponentType<{ className?: string }>; classes: string }
> = {
  passed: {
    icon: ShieldCheck,
    classes: 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300',
  },
  blocked: {
    icon: AlertTriangle,
    classes: 'bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300',
  },
  unknown: {
    icon: HelpCircle,
    classes: 'bg-gray-100 dark:bg-surface-subtle text-gray-500 dark:text-gray-400',
  },
};

const VERIFICATION_STATES: { id: WeavedocVerification; color: string }[] = [
  { id: 'verified', color: 'bg-emerald-500 dark:bg-emerald-400' },
  { id: 'stale', color: 'bg-amber-500 dark:bg-amber-400' },
  { id: 'legacy-unbound', color: 'bg-violet-400 dark:bg-violet-400' },
  { id: 'failed', color: 'bg-rose-500 dark:bg-rose-400' },
  { id: 'unrecorded', color: 'bg-slate-300 dark:bg-slate-500' },
];

/** Conversion verification, in the order the materials table reads it: done, not yet, failed, changed, legacy. */
const CONVERSION_ORDER: readonly WeavedocVerification[] = ['verified', 'unrecorded', 'failed', 'stale', 'legacy-unbound'];

/**
 * A cell becomes a button only when the page hands down somewhere for it to go —
 * the same optional-handler idiom the human-turn card's rows use, so a caller
 * that wires nothing gets the plain statistic it always had.
 */
function StatCell({
  id,
  label,
  value,
  valueClass = 'text-gray-700 dark:text-gray-200',
  onClick,
  title,
}: {
  id: string;
  label: string;
  value: string;
  valueClass?: string;
  onClick?: () => void;
  title?: string;
}) {
  const body = (
    <>
      <span className={`font-medium tabular-nums ${valueClass}`}>{value}</span>
      <span className="text-gray-500 dark:text-gray-400">
        {label}
      </span>
      {onClick && <ArrowUpRight className="w-3 h-3 shrink-0 text-violet-500 dark:text-violet-400" aria-hidden="true" />}
    </>
  );
  const chrome =
    'min-w-0 flex flex-wrap items-center gap-x-1.5 py-1 text-left text-xs';

  return onClick ? (
    <button
      data-testid={`weavedoc-stat-${id}`}
      onClick={onClick}
      title={title}
      className={`${chrome} cursor-pointer rounded hover:bg-violet-100/60 dark:hover:bg-violet-500/10 focus-visible:outline-2 focus-visible:outline-violet-500 focus-visible:outline-offset-4 transition-colors`}
    >
      {body}
    </button>
  ) : (
    <div data-testid={`weavedoc-stat-${id}`} className={chrome}>
      {body}
    </div>
  );
}

interface WeavedocSummaryCardProps {
  data: WeavedocStatus;
  isRefreshing: boolean;
  /**
   * Optional: show only full-text cards in the mine browser. The full-text count
   * is a STATISTIC — nothing is pending on it — so browsing is the only thing it
   * can lead to, and this cell is where that number lives (ISSUE-131 moved it off
   * the human-turn card, which is for what a person must rule on).
   */
  onFullTextJump?: () => void;
}

export function WeavedocSummaryCard({
  data,
  isRefreshing,
  onFullTextJump,
}: WeavedocSummaryCardProps) {
  const { t, i18n } = useTranslation('common');
  const { counts, openItems, verification } = data.derived;
  // Absent from an older (pre-0.11.0) server: every material reads truths,
  // nothing was extracted selectively, no inbox list.
  const fragmentsBasis = counts.fragmentsBasis ?? 0;
  const selected = data.derived.coverage?.selected ?? 0;
  const inbox = data.inbox ?? [];
  const conversion = CONVERSION_ORDER.filter((state) => verification.materials[state] > 0).map((state) => ({
    state,
    count: verification.materials[state],
  }));

  const gate = readGate(openItems.conflicts);
  const GateIcon = GATE_PILL[gate.state].icon;
  const states = VERIFICATION_STATES.map((state) => ({
    ...state, count: verification.truths[state.id],
  }));
  // Census includes files that could not be parsed. Keep that share explicit
  // instead of silently treating it as unrecorded or excluding it from the total.
  const unclassified = Math.max(0, counts.truths - states.reduce((sum, state) => sum + state.count, 0));
  const percentFormat = new Intl.NumberFormat(i18n.resolvedLanguage ?? i18n.language, {
    style: 'percent', maximumFractionDigits: 1,
  });
  const distribution = [
    ...states,
    ...(unclassified > 0 ? [{ id: 'unclassified', color: 'bg-gray-500 dark:bg-gray-400', count: unclassified }] : []),
  ].map((state) => {
    const share = counts.truths > 0 ? state.count / counts.truths : 0;
    return {
      ...state,
      share,
      label: t(`overview.weavedocDistribution.${state.id}`),
      percent: share > 0 && share < 0.001 ? `<${percentFormat.format(0.001)}` : percentFormat.format(share),
    };
  });

  return (
    <div className="bg-gradient-to-r from-violet-50 to-indigo-50 dark:from-violet-950/30 dark:to-indigo-950/30 rounded-xl border border-violet-200 dark:border-violet-800/50 p-5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
        <div className="flex items-center gap-3 flex-wrap">
          <span className="text-sm font-semibold px-3 py-1 bg-violet-600 dark:bg-violet-500 text-white rounded-md">
            {t('overview.weavedocLabel')}
          </span>
          <BackgroundRefreshIndicator isRefreshing={isRefreshing} />
          <span
            title={t(
              gate.state === 'unknown'
                ? 'overview.weavedocGate.unknownHint'
                : 'overview.weavedocGate.hint',
            )}
            className={`text-[11px] px-2 py-0.5 rounded-full flex items-center gap-1 ${GATE_PILL[gate.state].classes}`}
          >
            <GateIcon className="w-3 h-3" aria-hidden="true" />
            {gate.state === 'blocked'
              ? t('overview.weavedocGate.blocked', { count: gate.count })
              : t(`overview.weavedocGate.${gate.state}`)}
          </span>
        </div>
        <div className="flex items-baseline gap-4">
          <div data-testid="weavedoc-stat-materials" className="flex items-baseline gap-2">
            <span className="text-2xl font-bold tabular-nums text-gray-900 dark:text-white">{counts.materials}</span>
            <span className="text-sm text-gray-500 dark:text-gray-300">{t('overview.weavedocStats.materials')}</span>
          </div>
          <div data-testid="weavedoc-stat-truths" className="flex items-baseline gap-2">
            <span className="text-2xl font-bold tabular-nums text-gray-900 dark:text-white">{counts.truths}</span>
            <span className="text-sm text-gray-500 dark:text-gray-300">{t('overview.weavedocStats.truths')}</span>
          </div>
        </div>
      </div>

      {/* What the materials answer with, and how far their conversion is
          verified — four verification states kept apart (verified · not yet ·
          failed · changed since verified), never one "unverified" lump. */}
      {(counts.materials > 0 || inbox.length > 0) && (
        <div data-testid="weavedoc-summary-materials" className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-600 dark:text-gray-300">
          {counts.materials > 0 && (
            <span data-testid="weavedoc-summary-basis">
              {t('overview.weavedocSummary.basis', {
                fragments: fragmentsBasis,
                truths: counts.materials - fragmentsBasis,
              })}
            </span>
          )}
          {conversion.length > 0 && (
            <span data-testid="weavedoc-summary-conversion">
              {t('overview.weavedocSummary.conversionTitle')}{' '}
              {conversion.map(({ state, count }) => `${t(`overview.weavedocMaterials.conversion.${state}`)} ${count}`).join(' · ')}
            </span>
          )}
          {inbox.length > 0 && (
            <span data-testid="weavedoc-summary-inbox" className="text-amber-700 dark:text-amber-300">
              {t('overview.weavedocSummary.inbox', { count: inbox.length })}
            </span>
          )}
        </div>
      )}

      <p className="mt-3 text-[11px] text-gray-500 dark:text-gray-400">{t('overview.weavedocDistribution.label')}</p>
      <div
        role="img"
        aria-label={`${t('overview.weavedocDistribution.label')}: ${counts.truths > 0
          ? distribution.map((state) => `${state.label} ${state.count} (${state.percent})`).join(', ')
          : t('overview.weavedocDistribution.empty')}`}
        data-testid="weavedoc-distribution"
        className="mt-1 h-2.5 bg-violet-100 dark:bg-violet-900/40 rounded-full overflow-hidden flex"
      >
        {distribution.filter((state) => state.count > 0).map((state) => (
          <div
            key={state.id}
            data-testid={`weavedoc-stack-${state.id}`}
            className={`h-full ${state.color} transition-all`}
            style={{ width: `${state.share * 100}%` }}
            title={`${state.label} ${state.count} (${state.percent})`}
          />
        ))}
      </div>

      {counts.truths > 0 ? (
        <ul className="mt-3 flex flex-wrap gap-x-5 gap-y-2">
          {distribution.map((state) => (
            <li
              key={state.id}
              data-testid={`weavedoc-legend-${state.id}`}
              className="flex items-center gap-1.5 text-xs text-gray-600 dark:text-gray-300"
            >
              <span className={`w-2 h-2 shrink-0 rounded-full ${state.color}`} aria-hidden="true" />
              <span>{state.label}</span>
              <span className="font-semibold tabular-nums text-gray-800 dark:text-gray-100">{state.count}</span>
              <span className="tabular-nums text-gray-500 dark:text-gray-400">({state.percent})</span>
            </li>
          ))}
        </ul>
      ) : (
        <p data-testid="weavedoc-distribution-empty" className="mt-3 text-xs text-gray-500 dark:text-gray-400">
          {/* Zero cards is complete for a mine whose materials answer from their own lines. */}
          {t(fragmentsBasis > 0 ? 'overview.weavedocDistribution.emptyFragments' : 'overview.weavedocDistribution.empty')}
        </p>
      )}

      <div className="mt-3 pt-2 border-t border-violet-200/60 dark:border-violet-800/40 flex flex-wrap gap-x-6 gap-y-1">
        <StatCell id="tags" label={t('overview.weavedocStats.tags')} value={`${counts.tags}`} />
        {selected > 0 && (
          <StatCell id="selected" label={t('overview.weavedocStats.selected')} value={`${selected}`} />
        )}
        <StatCell
          id="fullText"
          label={t('overview.weavedocStats.fullText')}
          value={`${counts.fullText}`}
          valueClass="text-violet-600 dark:text-violet-400"
          onClick={counts.fullText > 0 ? onFullTextJump : undefined}
          title={t('overview.weavedocStats.fullTextJump')}
        />
      </div>
    </div>
  );
}
