/**
 * GrovespecSummaryCard - GroveSpec progress summary (Epic 42, Story 42.2)
 *
 * Mirrors the BmadSummaryCard idiom with the emerald accent (mockup chrome
 * verbatim): GroveSpec badge + progress % + greenfield/brownfield pill + tree
 * gate pill + node/depth stats, with the solid progress bar replaced by a
 * 7-state distribution stacked bar and a dot mini-legend below it.
 * Deliberately NOT shared with BmadSummaryCard (SM Decision 11) — the BMad
 * files stay untouched as the structural regression guarantee.
 */

import { useTranslation } from 'react-i18next';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Circle,
  GitBranch,
  History,
  Landmark,
  Sprout,
  UserCheck,
} from 'lucide-react';
import {
  GROVESPEC_NODE_STATUSES,
  type GrovespecStatusResponse,
  type GrovespecTreeNode,
} from '@hammoc/shared';

import { BackgroundRefreshIndicator } from '../../BackgroundRefreshIndicator.js';
import { getGrovespecStatusPresentation } from '../../../utils/grovespecPresentation.js';
import {
  getGrovespecMilestone,
  getGrovespecSchedulingProblem,
  grovespecTreeSealed,
  treeGateOpen,
} from '../../../utils/grovespecRecommendations.js';

/** Any node surveyed from existing code — upstream hasMapped (`origin: mapped`). */
export const hasMappedNode = (nodes: GrovespecTreeNode[]): boolean =>
  nodes.some((n) => n.origin === 'mapped' || hasMappedNode(n.children));

/**
 * greenfield/brownfield — methodology terms, lowercase literals (not i18n). The
 * format-2 summary shows the same pill: `origin: mapped` is the discriminator in
 * both formats.
 */
export function GrovespecFieldPill({ brownfield }: { brownfield: boolean }) {
  return brownfield ? (
    <span className="text-[11px] px-2 py-0.5 rounded-full bg-teal-100 dark:bg-teal-900/40 text-teal-700 dark:text-teal-300 flex items-center gap-1">
      <Landmark className="w-3 h-3" aria-hidden="true" />
      brownfield
    </span>
  ) : (
    <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300 flex items-center gap-1">
      <Sprout className="w-3 h-3" aria-hidden="true" />
      greenfield
    </span>
  );
}

/**
 * Tree gate pill — 5-state. "Passed" alone is not "approved": upstream seals a
 * clean cycle as `approved_by: pending` first, and only a human decision opens
 * the tree gate — showing that state as approved would claim a decision nobody
 * made. `treeGateOpen` is the one spelling of the open/awaiting split, shared
 * with the phase detection.
 *
 * A `pending` record awaits approval only when the server's seal list carries
 * it (`grovespecTreeSealed` — the tree seal evidence, upstream
 * treeAwaitingHuman). Without that evidence the record is not sealed: the
 * runtime runs the tree verify again, so it reads as in progress — the same
 * judgment the next-step card and the loop make from the same response.
 */
function treeGateState(
  data: GrovespecStatusResponse,
): 'passed' | 'awaitingApproval' | 'inProgress' | 'escalated' | 'pending' {
  const cycle = data.reviews.find((r) => r.kind === 'tree-verify');
  if (treeGateOpen(cycle)) return 'passed';
  const status = cycle?.status;
  if (status === 'passed' && cycle?.approvedBy === 'pending' && !grovespecTreeSealed(data)) {
    return 'inProgress';
  }
  if (status === 'passed') return 'awaitingApproval';
  if (status === 'in-progress') return 'inProgress';
  if (status === 'escalated') return 'escalated';
  // Absent cycle — and any unknown verbatim value — reads as "not yet".
  return 'pending';
}

export type GrovespecTreeGatePillState = ReturnType<typeof treeGateState>;

/** Shared with the format-2 summary, which reads the same five states off the runtime's `treeGate`. */
export const TREE_GATE_PILL: Record<
  GrovespecTreeGatePillState,
  { icon: React.ComponentType<{ className?: string }>; classes: string }
> = {
  passed: {
    icon: CheckCircle2,
    classes: 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300',
  },
  // Amber, matching the "your turn" surfaces elsewhere: the machine is done,
  // a person has not decided yet.
  awaitingApproval: {
    icon: UserCheck,
    classes: 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300',
  },
  inProgress: {
    icon: Activity,
    classes: 'bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300',
  },
  escalated: {
    icon: AlertTriangle,
    classes: 'bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300',
  },
  pending: {
    icon: Circle,
    classes: 'bg-gray-100 dark:bg-surface-subtle text-gray-500 dark:text-gray-400',
  },
};

interface GrovespecSummaryCardProps {
  data: GrovespecStatusResponse;
  isRefreshing: boolean;
}

export function GrovespecSummaryCard({ data, isRefreshing }: GrovespecSummaryCardProps) {
  const { t } = useTranslation('common');
  const { statusCounts, progress, nodeCount } = data.derived;

  const pct = progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;

  // The official discriminator is the frontmatter `origin: mapped` marker
  // (upstream hasMapped) — the backlog documents are "created only when
  // non-empty", so a clean-code brownfield survey legitimately has neither.
  const isBrownfield = hasMappedNode(data.tree);

  const gate = treeGateState(data);
  const GateIcon = TREE_GATE_PILL[gate].icon;
  const schedulingProblem = getGrovespecSchedulingProblem(data);
  const pendingRechecks = data.recheck?.open.length ?? 0;
  const milestone = getGrovespecMilestone(data);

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
            <span className="text-sm text-gray-500 dark:text-gray-300 ml-1">{t('nextSteps.grovespecRecheck.taskCompletion')}</span>
          </div>
          <GrovespecFieldPill brownfield={isBrownfield} />
          <span
            title={t('overview.grovespecTreeGate.hint')}
            className={`text-[11px] px-2 py-0.5 rounded-full flex items-center gap-1 ${TREE_GATE_PILL[gate].classes}`}
          >
            <GateIcon className="w-3 h-3" aria-hidden="true" />
            {t(`overview.grovespecTreeGate.${gate}`)}
          </span>
          <span
            data-testid="grovespec-milestone-pill"
            title={t('overview.grovespecMilestone.hint')}
            className="text-[11px] px-2 py-0.5 rounded-full flex items-center gap-1 bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300"
          >
            <History className="w-3 h-3" aria-hidden="true" />
            {t(milestone.closed ? 'overview.grovespecMilestone.closed' : 'overview.grovespecMilestone.current', { n: milestone.number })}
          </span>
        </div>

        {/* Right: node progress stat (max-depth removed — an unstable structural
            metric with no action attached; node count already carries scale). */}
        <div className="flex items-center gap-6">
          <div className="flex items-center gap-1.5">
            <GitBranch className="w-4 h-4 text-emerald-500 dark:text-emerald-400" />
            <span className="text-sm text-gray-600 dark:text-gray-200">
              <span className="font-semibold text-gray-900 dark:text-white">
                {progress.done}/{nodeCount}
              </span>{' '}
              {t('overview.grovespecNodesLabel')}
            </span>
          </div>
        </div>
      </div>

      {(schedulingProblem || pendingRechecks > 0) && (
        <p data-testid="grovespec-recheck-summary" role="status" className="mt-3 flex items-start gap-2 text-xs text-amber-800 dark:text-amber-200">
          <AlertTriangle className="w-4 h-4 flex-shrink-0" aria-hidden="true" />
          {schedulingProblem
            ? t('nextSteps.grovespecRecheck.summaryError')
            : t('nextSteps.grovespecRecheck.summaryPending', { count: pendingRechecks })}
        </p>
      )}

      {/* 7-state distribution stacked bar. Segment widths are proportional to
          nodeCount, so out-of-enum verbatim statuses (absent from statusCounts
          by contract) leave a visible track gap — that gap is normal and the
          parseErrors banner surfaces the cause separately. */}
      <div className="mt-3 h-2.5 bg-emerald-100 dark:bg-emerald-900/40 rounded-full overflow-hidden flex">
        {nodeCount > 0 &&
          GROVESPEC_NODE_STATUSES.map((status) => {
            const count = statusCounts[status];
            if (!count) return null;
            return (
              <div
                key={status}
                data-testid={`grovespec-stack-${status}`}
                className={`h-full ${getGrovespecStatusPresentation(status).bar} transition-all`}
                style={{ width: `${(count / nodeCount) * 100}%` }}
              />
            );
          })}
      </div>

      {/* State mini-legend (dot + label + count, zero-count entries omitted) */}
      <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1">
        {GROVESPEC_NODE_STATUSES.map((status) => {
          const count = statusCounts[status];
          if (!count) return null;
          const presentation = getGrovespecStatusPresentation(status);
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
