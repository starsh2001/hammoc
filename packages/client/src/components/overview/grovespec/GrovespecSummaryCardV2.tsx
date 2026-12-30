/**
 * GrovespecSummaryCardV2 - progress summary of a format-2 (GroveSpec 1.0)
 * project, in the format-1 summary's chrome.
 *
 * What changed with format 2 is what the summary counts: a node's status is a
 * RECORD (`planned · in-progress · built`, `built` the finished one) the
 * runtime writes from the work packages, and the packages are the work — so
 * the card shows built over every node, the three records as a stacked bar,
 * where the packages stand, the tree gate the runtime reports (`treeGate`),
 * whether the milestone owes its retrospective, and the stage.
 *
 * Everything past the tree's own records is the runtime's answer. When the
 * runtime did not answer (`runtimeProblem`), the gate, milestone, package and
 * retro pills would read its empty defaults as facts ("approved", "0
 * packages") — they are left out; the overview's banner says why.
 */

import { useTranslation } from 'react-i18next';
import { AlertTriangle, GitBranch, GitCompareArrows, History, Layers, Package } from 'lucide-react';
import { GROVESPEC_RECORD_STATUSES, type GrovespecStatusResponseV2 } from '@hammoc/shared';

import { BackgroundRefreshIndicator } from '../../BackgroundRefreshIndicator.js';
import { getGrovespecStatusPresentation } from '../../../utils/grovespecPresentation.js';
import {
  GrovespecFieldPill,
  hasMappedNode,
  TREE_GATE_PILL,
  type GrovespecTreeGatePillState,
} from './GrovespecSummaryCard.js';

const PILL = 'text-[11px] px-2 py-0.5 rounded-full flex items-center gap-1';

/** Package statuses still being worked (the runtime's `live`): open, under review, being fixed. */
const IN_PROGRESS_PACKAGE = new Set(['open', 'review', 'fix']);

/** The stages a package file may name — `main` since 0.33.0; the rest read as history. */
const KNOWN_STAGES = new Set(['main', 'release', 'intent', 'prototype', 'quality']);

/**
 * The tree gate, read off the runtime: no pending gate is open — except on an
 * empty tree, where nothing has been laid to approve yet. A pending gate is
 * escalated, awaiting the person's approval (the cold verify passed), or still
 * being verified (its record is in progress) / not verified yet.
 */
function treeGateState(data: GrovespecStatusResponseV2): GrovespecTreeGatePillState {
  const gate = data.treeGate;
  if (gate === null) return data.tree.length === 0 ? 'pending' : 'passed';
  if (gate.escalated) return 'escalated';
  if (gate.awaitingHuman) return 'awaitingApproval';
  const record = data.reviews.find((r) => r.kind === 'tree-verify');
  return record?.status === 'in-progress' ? 'inProgress' : 'pending';
}

/** A package still in the runtime's queue — anything not closed or dropped. */
const isQueued = (status: string) => status !== 'closed' && status !== 'dropped';

/**
 * The milestone number, format 2's way: closed milestones are the retro
 * records; the newest one stays current only while nothing came after it (no
 * queued package, no work landed since its anchor).
 */
function milestoneOf(data: GrovespecStatusResponseV2, queued: boolean): { number: number; closed: boolean } {
  const records = data.retro.records;
  const last = records.length > 0 ? records[records.length - 1].n : 0;
  const closed = last > 0 && !queued && !data.retro.owed && data.retro.broken === null;
  return closed ? { number: last, closed } : { number: last + 1, closed };
}

interface GrovespecSummaryCardV2Props {
  data: GrovespecStatusResponseV2;
  isRefreshing: boolean;
}

export function GrovespecSummaryCardV2({ data, isRefreshing }: GrovespecSummaryCardV2Props) {
  const { t } = useTranslation('common');
  const { recordCounts, progress, nodeCount, driftIds } = data.derived;
  const pct = progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;
  const answered = data.runtimeProblem === undefined;
  const gate = treeGateState(data);
  const GateIcon = TREE_GATE_PILL[gate].icon;
  const queued = data.packages.some((p) => isQueued(p.status));
  const milestone = milestoneOf(data, queued);
  // The runtime's `owed` only says work landed since the last retro; the look
  // falls due once no package is left in the queue (next's terminal rule) —
  // mid-milestone it is not news.
  const retroDue = data.retro.owed && !queued;
  const k = (key: string) => `overview.grovespecV2.${key}`;

  const packages = {
    inProgress: data.packages.filter((p) => IN_PROGRESS_PACKAGE.has(p.status)).length,
    planned: data.packages.filter((p) => p.status === 'planned').length,
    closed: data.packages.filter((p) => p.status === 'closed').length,
  };

  return (
    <div className="bg-gradient-to-r from-emerald-50 to-teal-50 dark:from-emerald-950/30 dark:to-teal-950/30 rounded-xl border border-emerald-200 dark:border-emerald-800/50 p-5">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        {/* Left: GroveSpec badge + progress + pills */}
        <div className="flex items-center gap-4 min-w-0 flex-wrap">
          <span className="text-sm font-semibold px-3 py-1 bg-emerald-600 dark:bg-emerald-500 text-white rounded-md">
            {t('overview.grovespecLabel')}
          </span>
          <BackgroundRefreshIndicator isRefreshing={isRefreshing} />
          <div className="flex items-center gap-1 min-w-0">
            <span className="text-2xl font-bold text-gray-900 dark:text-white">{pct}%</span>
            <span className="text-sm text-gray-500 dark:text-gray-300 ml-1">{t(k('builtLabel'))}</span>
          </div>
          <GrovespecFieldPill brownfield={hasMappedNode(data.tree)} />
          {answered && (
            <span
              data-testid="grovespec-v2-tree-gate"
              title={t('overview.grovespecTreeGate.hint')}
              className={`${PILL} ${TREE_GATE_PILL[gate].classes}`}
            >
              <GateIcon className="w-3 h-3" aria-hidden="true" />
              {t(`overview.grovespecTreeGate.${gate}`)}
            </span>
          )}
          {answered && (
            <span
              data-testid="grovespec-milestone-pill"
              title={t(k('milestoneHint'))}
              className={`${PILL} bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300`}
            >
              <History className="w-3 h-3" aria-hidden="true" />
              {t(milestone.closed ? 'overview.grovespecMilestone.closed' : 'overview.grovespecMilestone.current', { n: milestone.number })}
            </span>
          )}
          {answered && retroDue && (
            <span
              data-testid="grovespec-v2-retro-owed"
              title={t(k('retroOwedHint'))}
              className={`${PILL} bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300`}
            >
              <History className="w-3 h-3" aria-hidden="true" />
              {t(k('retroOwed'))}
            </span>
          )}
          {answered && data.retro.broken !== null && (
            <span
              data-testid="grovespec-v2-retro-broken"
              title={data.retro.broken}
              className={`${PILL} bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300`}
            >
              <AlertTriangle className="w-3 h-3" aria-hidden="true" />
              {t(k('retroBroken'))}
            </span>
          )}
          {data.stage !== null && (
            <span
              data-testid="grovespec-v2-stage"
              title={t(k('stageHint'))}
              className={`${PILL} bg-gray-100 dark:bg-surface-subtle text-gray-600 dark:text-gray-300`}
            >
              <Layers className="w-3 h-3" aria-hidden="true" />
              {t(k('stageLabel'), {
                stage: KNOWN_STAGES.has(data.stage) ? t(k(`stage.${data.stage}`)) : data.stage,
              })}
            </span>
          )}
        </div>

        {/* Right: built nodes and where the packages stand. */}
        <div className="flex items-center gap-6 flex-wrap">
          <div className="flex items-center gap-1.5">
            <GitBranch className="w-4 h-4 text-emerald-500 dark:text-emerald-400" />
            <span className="text-sm text-gray-600 dark:text-gray-200">
              <span className="font-semibold text-gray-900 dark:text-white">
                {progress.done}/{nodeCount}
              </span>{' '}
              {t('overview.grovespecNodesLabel')}
            </span>
          </div>
          {answered && (
            <div className="flex items-center gap-1.5" data-testid="grovespec-v2-package-counts">
              <Package className="w-4 h-4 text-emerald-500 dark:text-emerald-400" />
              <span className="text-sm text-gray-600 dark:text-gray-200">
                {t(k('packageCounts'), packages)}
              </span>
            </div>
          )}
        </div>
      </div>

      {driftIds.length > 0 && (
        <p data-testid="grovespec-v2-drift" role="status" className="mt-3 flex items-start gap-2 text-xs text-amber-800 dark:text-amber-200">
          <GitCompareArrows className="w-4 h-4 flex-shrink-0" aria-hidden="true" />
          {t(k('driftSummary'), { count: driftIds.length })}
        </p>
      )}

      {/* Record distribution — widths over nodeCount, so an out-of-enum record
          (absent from recordCounts by contract) leaves a visible gap. */}
      <div className="mt-3 h-2.5 bg-emerald-100 dark:bg-emerald-900/40 rounded-full overflow-hidden flex">
        {nodeCount > 0 &&
          GROVESPEC_RECORD_STATUSES.map((status) => {
            const count = recordCounts[status];
            if (!count) return null;
            return (
              <div
                key={status}
                data-testid={`grovespec-stack-${status}`}
                className={`h-full ${getGrovespecStatusPresentation(status, '2').bar} transition-all`}
                style={{ width: `${(count / nodeCount) * 100}%` }}
              />
            );
          })}
      </div>

      <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1">
        {GROVESPEC_RECORD_STATUSES.map((status) => {
          const count = recordCounts[status];
          if (!count) return null;
          const presentation = getGrovespecStatusPresentation(status, '2');
          return (
            <span
              key={status}
              data-testid={`grovespec-legend-${status}`}
              className="flex items-center gap-1.5 text-[11px] text-gray-600 dark:text-gray-300"
            >
              <span className={`w-2 h-2 rounded-full ${presentation.dot}`} />
              {t(presentation.labelKey)}{' '}
              <b className="text-gray-800 dark:text-gray-100">{count}</b>
            </span>
          );
        })}
      </div>
    </div>
  );
}
