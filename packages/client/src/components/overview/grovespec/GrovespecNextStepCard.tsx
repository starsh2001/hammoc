/**
 * GrovespecNextStepCard - actionable next steps for GroveSpec projects
 * (Epic 42, Story 42.2)
 *
 * Mirrors the NextStepRecommender idiom (card chrome, button structure,
 * refreshing row) with the emerald accent. The collapsed
 * blocked/gate/escalate notice sits ABOVE the action buttons (SM Decision 1)
 * and is display-only (SM Decision 6). Clicking a recommendation starts a
 * fresh session, dispatching the GroveSpec skill command to the server at
 * click time (no `?task=` URL param) — no artifact/state writes ever happen
 * from the dashboard
 * (Epic 42 hard constraint 1; the BMad boardApi pre-transition is
 * deliberately NOT mirrored).
 *
 * Each button records its action with the conversation it starts. While that
 * action has a conversation going the button opens it instead of starting the
 * step again (LaunchedWork); a grovespec loop run that has not ended shows below
 * the buttons and a step started meanwhile asks first.
 */

import { OverviewNotice } from '../OverviewNotice';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  ArrowRight,
  AlertTriangle,
  CheckCircle,
  Code,
  GitMerge,
  History,
  Loader2,
  Package,
  PartyPopper,
  Play,
  Repeat,
  ShieldCheck,
  Sprout,
  Stamp,
  Wrench,
} from 'lucide-react';
import {
  grovespecRecommendationActionId,
  type EngineProvider,
  type GrovespecRecheckState,
  type GrovespecStatusResponse,
} from '@hammoc/shared';

import {
  computeGrovespecNextSteps,
  getGrovespecAlignPackageProblem,
  getGrovespecSchedulingProblem,
  type GrovespecRecommendation,
} from '../../../utils/grovespecRecommendations.js';
import { startSessionWithPrompt } from '../../../utils/startSessionWithPrompt';
import { useFileStore } from '../../../stores/fileStore.js';
import { activeLoopRuns, GROVESPEC_LOOP_LABEL_LIST, grovespecLaunchRound, launchedSessionsFor } from '../../../utils/dashboardLaunches';
import type { DashboardLaunches } from '../../../hooks/useDashboardLaunches';
import { launchedRuns, launchedSessions, LaunchedWorkNotes, useLaunchGuard } from '../LaunchedWork';

// ---------------------------------------------------------------------------
// Icon mapping (mockup STEP_ICON; init is PO-confirmed `play`)
// ---------------------------------------------------------------------------

const STEP_ICON: Record<string, React.ComponentType<{ className?: string }>> = {
  grow: Sprout,
  verify: ShieldCheck,
  implement: Code,
  review: CheckCircle,
  fix: Wrench,
  approve: Stamp,
  init: Play,
  plan: Sprout,
  'tree-gate': ShieldCheck,
  recheck: Repeat,
  'recheck-error': AlertTriangle,
  retro: History,
  'retro-error': AlertTriangle,
  'tree-error': AlertTriangle,
  align: GitMerge,
  'align-error': AlertTriangle,
  package: Package,
  'package-error': AlertTriangle,
};

/**
 * One reopened task usually names many done consumers with a single need, so
 * pairs sharing origin, need and state render as one row listing every target
 * (ledger order kept) — each (candidate, origin) pair and its reason stays
 * visible without repeating the same need per consumer.
 */
function groupRecheckCandidates(recheck: GrovespecRecheckState) {
  const groups = new Map<string, { key: string; nodes: string[]; from: string; need: string; armed: boolean }>();
  for (const candidate of recheck.open) {
    const armed = recheck.armed.some((a) => a.node === candidate.node && a.from === candidate.from);
    const key = JSON.stringify([candidate.from, candidate.need, armed]);
    const group = groups.get(key);
    if (group) group.nodes.push(candidate.node);
    else groups.set(key, { key, nodes: [candidate.node], from: candidate.from, need: candidate.need, armed });
  }
  return [...groups.values()];
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function RecommendationButton({
  rec,
  isPrimary,
  onClick,
  disabled,
}: {
  rec: GrovespecRecommendation;
  isPrimary: boolean;
  onClick: () => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation('common');
  const Icon = (rec.kind === 'node' ? STEP_ICON[rec.step] : STEP_ICON[rec.kind]) ?? ArrowRight;

  // Node titles are composed literals (methodology terms + TASK id + verbatim
  // name); init/plan/tree-gate replacements carry i18n titles + descriptions.
  const title =
    rec.kind === 'node'
      ? `grovespec ${rec.step} → ${rec.nodeId} · ${rec.name}`
      : rec.kind === 'package'
        ? `grovespec package → ${rec.packageId}`
      : rec.kind === 'align'
        ? t('nextSteps.grovespecAlign.actionTitle')
      : rec.kind === 'align-error' || rec.kind === 'package-error'
        ? t('nextSteps.grovespecRecheck.errorActionTitle')
      : rec.kind === 'init'
        ? t('nextSteps.grovespecInitTitle')
        : rec.kind === 'plan'
          ? t('nextSteps.grovespecPlanTitle')
          : rec.kind === 'recheck'
            ? t('nextSteps.grovespecRecheck.actionTitle')
            : rec.kind === 'recheck-error'
              ? t('nextSteps.grovespecRecheck.errorActionTitle')
              : rec.kind === 'retro'
                ? t('nextSteps.grovespecRetro.actionTitle')
                : rec.kind === 'retro-error'
                  ? t('nextSteps.grovespecRetro.errorActionTitle')
                  : rec.kind === 'tree-error'
                    ? t('nextSteps.grovespecTreeErrorTitle')
                    : t('nextSteps.grovespecTreeGateTitle');
  const subline =
    rec.kind === 'node'
      ? rec.breadcrumb
      : rec.kind === 'package'
        ? t('nextSteps.grovespecPackage.actionDesc', { nodes: rec.nodeIds.join(' · '), model: rec.model })
      : rec.kind === 'align'
        ? t('nextSteps.grovespecAlign.actionDesc', { count: rec.hotfixes?.length ?? 0 })
      : rec.kind === 'align-error' || rec.kind === 'package-error'
        ? t('nextSteps.grovespecRecheck.errorActionDesc')
      : rec.kind === 'init'
        ? t('nextSteps.grovespecInitDesc')
        : rec.kind === 'plan'
          ? rec.planKind === 'followup'
            ? t('nextSteps.grovespecPlanFollowupDesc', { count: rec.backlogCount ?? 0 })
            : t('nextSteps.grovespecPlanDesc')
          : rec.kind === 'recheck'
            ? t('nextSteps.grovespecRecheck.actionDesc', { count: rec.candidateCount ?? 0 })
            : rec.kind === 'recheck-error'
              ? t('nextSteps.grovespecRecheck.errorActionDesc')
          : rec.kind === 'retro'
            ? t('nextSteps.grovespecRetro.actionDesc')
          : rec.kind === 'retro-error' || rec.kind === 'tree-error'
            ? t('nextSteps.grovespecRecheck.errorActionDesc')
          : rec.gateKind === 'fidelity'
            ? t('nextSteps.grovespecTreeGateFidelityDesc')
            : t('nextSteps.grovespecTreeGateDesc');

  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`w-full flex items-center gap-3 px-4 py-3 rounded-lg transition-colors text-left ${
        disabled
          ? 'opacity-50 cursor-not-allowed'
          : `cursor-pointer ${
              isPrimary
                ? 'hover:bg-emerald-100 dark:hover:bg-emerald-900/30'
                : 'hover:bg-gray-100 dark:hover:bg-surface-subtle'
            }`
      } ${
        isPrimary
          ? 'bg-emerald-50 dark:bg-emerald-900/20 text-emerald-700 dark:text-emerald-300'
          : 'bg-gray-100/80 dark:bg-surface-subtle/50 text-gray-700 dark:text-gray-200'
      }`}
    >
      <Icon
        className={`w-4 h-4 flex-shrink-0 ${isPrimary ? 'text-emerald-600 dark:text-emerald-400' : 'text-gray-500 dark:text-gray-400'}`}
      />
      <div className="min-w-0 flex-1">
        <span className="text-sm font-medium block">{title}</span>
        <span
          className={`text-xs block break-words ${rec.kind === 'node' || rec.kind === 'package' ? 'font-mono' : ''} ${
            isPrimary
              ? 'text-emerald-600/70 dark:text-emerald-400/70'
              : 'text-gray-500 dark:text-gray-300'
          }`}
        >
          {subline}
        </span>
      </div>
      <ArrowRight
        className={`w-3.5 h-3.5 flex-shrink-0 ${isPrimary ? 'text-emerald-400 dark:text-emerald-500' : 'text-gray-400 dark:text-gray-500'}`}
      />
    </button>
  );
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

interface GrovespecNextStepCardProps {
  data: GrovespecStatusResponse;
  projectSlug: string;
  isRefreshing?: boolean;
  /** A failed refresh leaves a readable snapshot, never an executable one. */
  isStale?: boolean;
  /** Dashboard engine override (MethodologyEngineSelect) — omitted = server chain. */
  engine?: EngineProvider;
  /** What the overview's launch buttons already have going (useDashboardLaunches). */
  launches?: DashboardLaunches;
}

export function GrovespecNextStepCard({
  data,
  projectSlug,
  isRefreshing,
  isStale,
  engine,
  launches,
}: GrovespecNextStepCardProps) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const openFile = useFileStore((s) => s.requestFileNavigation);
  const loopWork = launchedRuns(launches ? activeLoopRuns(launches.runs, GROVESPEC_LOOP_LABEL_LIST) : []);
  const { phase, recommendations, blocked, stuckGates, escalated, treeAwaitingHuman } =
    computeGrovespecNextSteps(data);
  // The ledgers `next` reads first, else what it stops on after the recheck
  // (an unreadable hotfix history, a work-package ledger problem).
  const schedulingProblem = getGrovespecSchedulingProblem(data) ?? getGrovespecAlignPackageProblem(data);
  const executionBlocked = isRefreshing || isStale;
  // Confirming the overlap dialog starts what this card offers then (a failed
  // refresh meanwhile blocks it), not what it offered when asked.
  const { launch, dialog: launchedDialog } = useLaunchGuard(projectSlug, (id) => {
    const rec = recommendations.find((r) => grovespecRecommendationActionId(r) === id);
    return rec && !executionBlocked ? () => handleAction(rec) : null;
  });

  const handleAction = (rec: GrovespecRecommendation) => {
    if (executionBlocked) return;
    // Observe/navigate only: dispatch the skill command to the server NOW so the
    // send can't be cancelled by pressing Back during navigation. The engine
    // rides only when the dashboard selector pinned one — otherwise the server
    // applies the default-provider chain.
    const sessionId = startSessionWithPrompt({
      projectSlug,
      prompt: rec.skillCommand,
      engine,
      origin: grovespecRecommendationActionId(rec),
      originRound: grovespecLaunchRound(data, grovespecRecommendationActionId(rec)) ?? undefined,
    });
    navigate(`/project/${projectSlug}/session/${encodeURIComponent(sessionId)}`);
  };

  const isCompleted = phase === 'completed';
  const phaseLabelKey: Record<typeof phase, string> = {
    init: 'nextSteps.grovespecPhase.init',
    plan: 'nextSteps.grovespecPhase.plan',
    'tree-gate': 'nextSteps.grovespecPhase.treeGate',
    build: 'nextSteps.grovespecPhase.build',
    completed: 'nextSteps.grovespecPhase.completed',
    recheck: 'nextSteps.grovespecRecheck.phaseArmed',
    'recheck-wait': 'nextSteps.grovespecRecheck.phaseWaiting',
    'recheck-error': 'nextSteps.grovespecRecheck.phaseError',
    retro: 'nextSteps.grovespecRetro.phase',
    'retro-error': 'nextSteps.grovespecRetro.phaseError',
    'tree-error': 'nextSteps.grovespecPhase.treeError',
    align: 'nextSteps.grovespecAlign.phase',
    'align-error': 'nextSteps.grovespecRecheck.phaseError',
    'package-error': 'nextSteps.grovespecRecheck.phaseError',
  };
  const isDiagnosis =
    phase === 'recheck-error' || phase === 'retro-error' || phase === 'tree-error' ||
    phase === 'align-error' || phase === 'package-error';
  const attentionCount = blocked.length + stuckGates.length + escalated.length + (treeAwaitingHuman ? 1 : 0);
  const hasAttention = attentionCount > 0;

  return (
    <div className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
        <h2 className="font-semibold text-gray-900 dark:text-white">
          {isCompleted ? t('nextSteps.title') : t('nextSteps.tasks')}
        </h2>
        <span
          className={`text-xs px-2 py-0.5 rounded-full ${
            isCompleted
              ? 'bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400'
              : 'bg-emerald-100 dark:bg-emerald-900/30 text-emerald-600 dark:text-emerald-400'
          }`}
        >
          {isCompleted && <PartyPopper className="w-3 h-3 inline-block mr-1 -mt-0.5" />}
          <span>
            {t(phaseLabelKey[phase]) +
              (!isCompleted && !isDiagnosis
                ? ` · ${t('nextSteps.grovespecReadyCount', { count: recommendations.length })}`
                : '')}
          </span>
        </span>
        {/* Unreadable scheduling / milestone state — the guidance stays visible,
            the raw diagnosis and ledger link sit behind the disclosure. */}
        {schedulingProblem && (
          <OverviewNotice role="alert" title={t('nextSteps.grovespecRecheck.errorDesc')} testId="grovespec-scheduling-problem">
            <p className="whitespace-pre-wrap">{schedulingProblem.message}</p>
            {schedulingProblem.filePath !== undefined && (
              <button type="button" className="font-mono break-all underline cursor-pointer" onClick={() => openFile(projectSlug, schedulingProblem.filePath!)}>
                {schedulingProblem.filePath}
              </button>
            )}
          </OverviewNotice>
        )}
        {/* Hotfixes owing their alignment (GroveSpec 0.29.0) — which commits, on demand. */}
        {(data.hotfixes?.owed.length ?? 0) > 0 && (
          <OverviewNotice title={t('nextSteps.grovespecAlign.hotfixesTitle')} count={data.hotfixes!.owed.length} testId="grovespec-hotfixes-owed">
            <p>{t('nextSteps.grovespecAlign.hotfixesDesc')}</p>
            <ul className="space-y-1 text-gray-700 dark:text-gray-200">
              {data.hotfixes!.owed.map((h) => (
                <li key={h.commit} className="break-words">
                  <span className="font-mono font-semibold">{h.commit.slice(0, 7)}</span>
                  {' · '}{h.subject.replace(/^hotfix: /, '')}
                </li>
              ))}
            </ul>
          </OverviewNotice>
        )}
        {phase === 'retro-error' && (
          <OverviewNotice role="alert" title={t('nextSteps.grovespecRetro.errorDesc')} testId="grovespec-retro-problem">
            <p className="whitespace-pre-wrap">{data.milestone?.broken}</p>
          </OverviewNotice>
        )}
        {/* Blocked / confirm-gate / escalation box — shown above the actions
            (SM Decision 1), display-only (SM Decision 6). */}
        {hasAttention && (
          <OverviewNotice title={t('nextSteps.grovespecAttentionTitle')} count={attentionCount} testId="grovespec-attention-notice">
            <ul className="space-y-1 text-xs text-gray-700 dark:text-gray-200">
              {treeAwaitingHuman && (
                <li key="tree-approval" data-testid="grovespec-tree-awaiting-human">
                  <span className="font-semibold">{t('nextSteps.grovespecTreeVerifyLabel')}</span>
                  {' · '}
                  {t('nextSteps.grovespecLoop.waitingTree')}
                </li>
              )}
              {blocked.map((b) => (
                <li key={`blocked-${b.nodeId}`}>
                  <span className="font-semibold">
                    {b.nodeId} {b.name}
                  </span>
                  {' · '}
                  <span className="font-mono">
                    {t('nextSteps.grovespecBlockedLine', { ids: b.unresolvedIds.join(',') })}
                  </span>
                </li>
              ))}
              {stuckGates.map((g) => (
                <li key={`stuck-${g.nodeId}`}>
                  <span className="font-semibold">
                    {g.nodeId} {g.name}
                  </span>
                  {' · '}
                  {t(g.kind === 'verify' ? 'nextSteps.grovespecLoop.waitingSpec' : 'nextSteps.grovespecConfirmLine')}
                </li>
              ))}
              {escalated.map((e) => (
                <li key={`escalated-${e.kind}-${e.nodeId}`}>
                  <span className="font-semibold text-red-600 dark:text-red-400">
                    {'⚠ '}
                    {e.nodeId === 'tree'
                      ? t('nextSteps.grovespecTreeVerifyLabel')
                      : `${e.nodeId} ${e.name ?? ''}`.trim()}
                  </span>
                  {' · '}
                  {e.round !== undefined && e.maxRounds !== undefined
                    ? t('nextSteps.grovespecEscalatedLine', { round: e.round, max: e.maxRounds })
                    : t('nextSteps.grovespecEscalatedNoRounds')}
                </li>
              ))}
            </ul>
          </OverviewNotice>
        )}
        {/* Recheck obligations — the count stays visible, the per-origin rows
            and the ledger link open on demand. */}
        {(data.recheck?.open.length ?? 0) > 0 && (
          <OverviewNotice title={t('nextSteps.grovespecRecheck.candidatesTitle')} count={data.recheck!.open.length} testId="grovespec-recheck-candidates">
            <p>{t('nextSteps.grovespecRecheck.candidatesDesc')}</p>
            <ul className="space-y-2 text-gray-700 dark:text-gray-200">
              {groupRecheckCandidates(data.recheck!).map((group) => (
                <li key={group.key}>
                  <span className="font-semibold">{group.nodes.join(', ')}</span>
                  {' · '}{t('nextSteps.grovespecRecheck.origin', { node: group.from })}
                  {' · '}{t(group.armed ? 'nextSteps.grovespecRecheck.armed' : 'nextSteps.grovespecRecheck.waiting')}
                  {group.need && <p className="mt-0.5 whitespace-pre-wrap">{group.need}</p>}
                </li>
              ))}
            </ul>
            {data.recheck!.waiting.length > 0 && <p>{t('nextSteps.grovespecRecheck.waitingDesc')}</p>}
            <button type="button" className="font-mono break-all underline cursor-pointer" onClick={() => openFile(projectSlug, data.recheck!.path)}>
              {data.recheck!.path}
            </button>
          </OverviewNotice>
        )}
      </div>

      {/* Recommendation buttons */}
      <div className="space-y-2">
        {isRefreshing && (
          <div className="flex items-center gap-2 px-3 py-2 text-xs text-emerald-600 dark:text-emerald-400">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>{t('nextSteps.refreshing')}</span>
          </div>
        )}
        {isStale && <p role="status" className="px-3 py-2 text-xs text-amber-700 dark:text-amber-300">{t('nextSteps.grovespecRecheck.stale')}</p>}
        {recommendations.map((rec, i) => {
          const actionId = grovespecRecommendationActionId(rec);
          const sessionWork = launchedSessions(
            launches ? launchedSessionsFor(launches.sessions, actionId, Date.now(), grovespecLaunchRound(data, actionId)) : []
          );
          return (
            <div key={rec.kind === 'node' ? `${rec.step}-${rec.nodeId}` : rec.kind === 'package' ? `package-${rec.packageId}` : rec.kind}>
              <RecommendationButton
                rec={rec}
                isPrimary={i === 0}
                onClick={() => launch(sessionWork, loopWork, () => handleAction(rec), actionId)}
                disabled={executionBlocked}
              />
              <LaunchedWorkNotes projectSlug={projectSlug} work={sessionWork} opens onForget={launches?.forgetSession} />
            </div>
          );
        })}
        {/* A loop going sits under the buttons it may overlap, like every launch box. */}
        {loopWork && loopWork.length > 0 && (
          <div data-testid="grovespec-next-loop-active">
            <LaunchedWorkNotes projectSlug={projectSlug} work={loopWork} overlap />
          </div>
        )}
      </div>
      {launchedDialog}
    </div>
  );
}
