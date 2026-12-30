/**
 * GrovespecNextStepCardV2 - the next step of a format-2 (GroveSpec 1.0)
 * project, in the format-1 card's chrome.
 *
 * Format 2 carries the runtime's own routing answer (`next` — what `grovespec
 * next` prints), so this card derives nothing: the headline is that answer in
 * the reader's language (the step, its target, the package title), the
 * runtime's own lines sit verbatim behind a disclosure, and each launch button
 * is one offer of computeGrovespecNextStepsV2 — started exactly the way the
 * format-1 card starts a recommendation (a fresh session, the step dispatched
 * at click time, the action id recorded with it, a running conversation opened
 * instead of a second one). Around it: what waits on the person (rulings, the
 * tree's approval), the packages the machine approved that await their own
 * look, and the hotfixes an alignment closes. When the runtime did not answer,
 * the card says the step is unknown and offers the diagnosis; the overview's
 * banner carries the runtime's own message, once, above every card.
 * Observe/navigate only — nothing here writes.
 */

import { OverviewNotice } from '../OverviewNotice';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle,
  ChevronRight,
  Code,
  GitMerge,
  History,
  Loader2,
  Package,
  PartyPopper,
  Play,
  ShieldCheck,
  Sprout,
  Stamp,
  Terminal,
  Wrench,
} from 'lucide-react';
import {
  computeGrovespecNextStepsV2,
  type EngineProvider,
  type GrovespecDecisionV2,
  type GrovespecNextAnswer,
  type GrovespecOfferV2,
  type GrovespecStatusResponseV2,
} from '@hammoc/shared';

import { startSessionWithPrompt } from '../../../utils/startSessionWithPrompt';
import { activeLoopRuns, GROVESPEC_LOOP_LABEL_LIST, grovespecLaunchRound, launchedSessionsFor } from '../../../utils/dashboardLaunches';
import type { DashboardLaunches } from '../../../hooks/useDashboardLaunches';
import { launchedRuns, launchedSessions, LaunchedWorkNotes, useLaunchGuard } from '../LaunchedWork';

/** A package step's icon; the tree-wide kinds have their own. */
const STEP_ICON: Record<string, React.ComponentType<{ className?: string }>> = {
  start: Play,
  build: Code,
  review: CheckCircle,
  fix: Wrench,
  approve: Stamp,
};
const KIND_ICON: Record<string, React.ComponentType<{ className?: string }>> = {
  tree: ShieldCheck,
  align: GitMerge,
  package: Package,
  retro: History,
  plan: Sprout,
};

/** The phase pill — reuses the format-1 wording where the concept is the same. */
const PHASE_KEY: Record<string, string> = {
  tree: 'nextSteps.grovespecV2.phase.tree',
  align: 'nextSteps.grovespecAlign.phase',
  package: 'nextSteps.grovespecV2.phase.package',
  retro: 'nextSteps.grovespecRetro.phase',
  plan: 'nextSteps.grovespecPhase.plan',
  waiting: 'nextSteps.grovespecV2.phase.waiting',
  blocked: 'nextSteps.grovespecV2.phase.blocked',
  nothing: 'nextSteps.grovespecV2.phase.nothing',
  unreadable: 'nextSteps.grovespecV2.phase.unreadable',
};

const PACKAGE_STEPS = new Set(['start', 'build', 'review', 'fix', 'approve']);
/** What a non-runnable answer means for the person; the runtime's lines say the particulars. */
const STOPPED_KINDS = new Set(['waiting', 'blocked', 'nothing', 'unreadable']);
const DECISION_KINDS = new Set(['tree', 'start', 'escalation', 'ratify']);

const k = (key: string) => `nextSteps.grovespecV2.${key}`;

/** A package named the way the other cards name it: id, then its title. */
function packageLabel(data: GrovespecStatusResponseV2, id: string): string {
  const title = data.packages.find((p) => p.id === id)?.title;
  return title ? `${id} · ${title}` : id;
}

/** The runtime's answer as a headline and a line on what that step does. */
function describeNext(next: GrovespecNextAnswer, data: GrovespecStatusResponseV2, t: TFunction): { title: string; desc: string } {
  if (next.kind === 'package' && next.target) {
    const step = next.step ?? '';
    const known = PACKAGE_STEPS.has(step);
    const pkgTitle = data.packages.find((p) => p.id === next.target)?.title;
    const headline = known ? t(k(`step.${step}`), { id: next.target }) : t(k('step.other'), { id: next.target, step });
    const title = pkgTitle ? `${headline} · ${pkgTitle}` : headline;
    const desc = known ? t(k(`stepDesc.${step}`)) : '';
    return { title, desc: next.model ? [desc, t(k('model'), { model: next.model })].filter(Boolean).join(' · ') : desc };
  }
  if (next.kind === 'tree') {
    const fidelity = (data.treeGate?.kind ?? (next.skill === 'grovespec-init' ? 'fidelity' : 'decomposition')) === 'fidelity';
    return fidelity
      ? { title: t(k('headline.treeFidelity')), desc: t('nextSteps.grovespecTreeGateFidelityDesc') }
      : { title: t(k('headline.tree')), desc: t(k('headlineDesc.tree')) };
  }
  if (next.kind === 'align') {
    return { title: t(k('headline.align')), desc: t(k('headlineDesc.align'), { count: data.hotfixes.owed.length }) };
  }
  if (next.kind === 'retro') return { title: t(k('headline.retro')), desc: t(k('headlineDesc.retro')) };
  if (next.kind === 'plan') {
    return data.tree.length === 0
      ? { title: t(k('headline.planInitial')), desc: t(k('headlineDesc.planInitial')) }
      : { title: t(k('headline.planFollowup')), desc: t(k('headlineDesc.planFollowup')) };
  }
  // A runnable kind this reader does not know — the runtime's lines say what it is.
  return { title: t(k('headline.other'), { kind: next.kind }), desc: '' };
}

function OfferButton({
  offer,
  next,
  data,
  isPrimary,
  onClick,
  disabled,
}: {
  offer: GrovespecOfferV2;
  next: GrovespecNextAnswer | null;
  data: GrovespecStatusResponseV2;
  isPrimary: boolean;
  onClick: () => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation('common');
  const Icon =
    offer.role === 'diagnose'
      ? AlertTriangle
      : offer.role === 'plan'
        ? Sprout
        : (next?.kind === 'package' ? STEP_ICON[next.step ?? ''] : KIND_ICON[next?.kind ?? '']) ?? ArrowRight;
  const { title, desc } =
    offer.role === 'diagnose'
      ? { title: t(k('diagnoseTitle')), desc: t('nextSteps.grovespecRecheck.errorActionDesc') }
      : offer.role === 'plan'
        ? { title: t(k('planIssuesTitle')), desc: t(k('planIssuesDesc'), { count: data.backlog.issues }) }
        : next !== null
          ? describeNext(next, data, t)
          : { title: offer.prompt, desc: '' };

  return (
    <button
      onClick={onClick}
      disabled={disabled}
      data-testid="grovespec-v2-offer"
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
        <span className="text-sm font-medium block break-words">{title}</span>
        {desc && (
          <span
            className={`text-xs block break-words ${
              isPrimary ? 'text-emerald-600/70 dark:text-emerald-400/70' : 'text-gray-500 dark:text-gray-300'
            }`}
          >
            {desc}
          </span>
        )}
        {/* What the session receives as its first message — the step's own command. */}
        {offer.role !== 'diagnose' && (
          <span className="text-[11px] block font-mono break-words text-gray-500 dark:text-gray-400">{offer.prompt}</span>
        )}
      </div>
      <ArrowRight
        className={`w-3.5 h-3.5 flex-shrink-0 ${isPrimary ? 'text-emerald-400 dark:text-emerald-500' : 'text-gray-400 dark:text-gray-500'}`}
      />
    </button>
  );
}

/** One thing only the person can move — its kind in their language, the runtime's sentence as written. */
function DecisionLine({ decision, data }: { decision: GrovespecDecisionV2; data: GrovespecStatusResponseV2 }) {
  const { t } = useTranslation('common');
  const target = decision.id === 'tree' ? t('nextSteps.grovespecTreeVerifyLabel') : packageLabel(data, decision.id);
  return (
    <li data-testid="grovespec-v2-decision" className="break-words">
      <span className={`font-semibold ${decision.kind === 'escalation' ? 'text-red-600 dark:text-red-400' : ''}`}>
        {decision.kind === 'escalation' ? '⚠ ' : ''}
        {DECISION_KINDS.has(decision.kind) ? t(k(`decision.${decision.kind}`)) : decision.kind}
      </span>
      {' · '}
      <span className="font-semibold">{target}</span>
      <p className="mt-0.5 whitespace-pre-wrap">{decision.text}</p>
    </li>
  );
}

interface GrovespecNextStepCardV2Props {
  data: GrovespecStatusResponseV2;
  projectSlug: string;
  isRefreshing?: boolean;
  /** A failed refresh leaves a readable snapshot, never an executable one. */
  isStale?: boolean;
  /** Dashboard engine override (MethodologyEngineSelect) — omitted = server chain. */
  engine?: EngineProvider;
  /** What the overview's launch buttons already have going (useDashboardLaunches). */
  launches?: DashboardLaunches;
}

export function GrovespecNextStepCardV2({
  data,
  projectSlug,
  isRefreshing,
  isStale,
  engine,
  launches,
}: GrovespecNextStepCardV2Props) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const loopWork = launchedRuns(launches ? activeLoopRuns(launches.runs, GROVESPEC_LOOP_LABEL_LIST) : []);
  const { next, offers, waiting, ratify } = computeGrovespecNextStepsV2(data);
  const executionBlocked = isRefreshing || isStale;
  // Confirming the overlap dialog starts what this card offers then (a failed
  // refresh meanwhile blocks it), not what it offered when asked.
  const { launch, dialog: launchedDialog } = useLaunchGuard(projectSlug, (id) => {
    const offer = offers.find((o) => o.actionId === id);
    return offer && !executionBlocked ? () => handleAction(offer) : null;
  });

  const handleAction = (offer: GrovespecOfferV2) => {
    if (executionBlocked) return;
    // Observe/navigate only: dispatch the step to the server NOW so the send
    // can't be cancelled by pressing Back during navigation. The engine rides
    // only when the dashboard selector pinned one.
    const sessionId = startSessionWithPrompt({
      projectSlug,
      prompt: offer.prompt,
      engine,
      origin: offer.actionId,
      originRound: grovespecLaunchRound(data, offer.actionId) ?? undefined,
    });
    navigate(`/project/${projectSlug}/session/${encodeURIComponent(sessionId)}`);
  };

  const isCompleted = next?.kind === 'nothing';
  const phaseLabel =
    next === null
      ? t(k('phase.unanswered'))
      : PHASE_KEY[next.kind] !== undefined
        ? t(PHASE_KEY[next.kind])
        : next.kind;
  const hasNextOffer = offers.some((o) => o.role === 'next');
  // Owed hotfixes are named only where the answer is their alignment — elsewhere
  // the runtime routed something else first, and the list would read as the step.
  const owedHotfixes = next?.kind === 'align' ? data.hotfixes.owed : [];
  const ratifyIds = ratify;

  return (
    <div className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5" data-testid="grovespec-next-v2">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
        <h2 className="font-semibold text-gray-900 dark:text-white">
          {isCompleted ? t('nextSteps.title') : t('nextSteps.tasks')}
        </h2>
        <span
          data-testid="grovespec-v2-phase"
          className={`text-xs px-2 py-0.5 rounded-full ${
            isCompleted
              ? 'bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400'
              : 'bg-emerald-100 dark:bg-emerald-900/30 text-emerald-600 dark:text-emerald-400'
          }`}
        >
          {isCompleted && <PartyPopper className="w-3 h-3 inline-block mr-1 -mt-0.5" />}
          <span>{phaseLabel}</span>
        </span>

        {owedHotfixes.length > 0 && (
          <OverviewNotice title={t('nextSteps.grovespecAlign.hotfixesTitle')} count={owedHotfixes.length} testId="grovespec-hotfixes-owed">
            <p>{t(k('hotfixesDesc'))}</p>
            <ul className="space-y-1 text-gray-700 dark:text-gray-200">
              {owedHotfixes.map((h) => (
                <li key={h.commit} className="break-words">
                  <span className="font-mono font-semibold">{h.commit.slice(0, 7)}</span>
                  {' · '}{h.subject.replace(/^hotfix: /, '')}
                </li>
              ))}
            </ul>
          </OverviewNotice>
        )}
        {waiting.length > 0 && (
          <OverviewNotice title={t(k('waitingTitle'))} count={waiting.length} testId="grovespec-v2-waiting">
            <ul className="space-y-2 text-gray-700 dark:text-gray-200">
              {waiting.map((d, i) => (
                <DecisionLine key={`${d.kind}-${d.id}-${i}`} decision={d} data={data} />
              ))}
            </ul>
          </OverviewNotice>
        )}
        {/* Never blocking: a clean gate the machine took on the record, open to the person's own look. */}
        {ratifyIds.length > 0 && (
          <OverviewNotice title={t(k('ratifyTitle'))} count={ratifyIds.length} testId="grovespec-v2-ratify">
            <p>{t(k('ratifyDesc'))}</p>
            <ul className="space-y-1 text-gray-700 dark:text-gray-200">
              {ratifyIds.map((id) => (
                <li key={id} className="break-words font-semibold">{packageLabel(data, id)}</li>
              ))}
            </ul>
          </OverviewNotice>
        )}
      </div>

      <div className="space-y-2">
        {isRefreshing && (
          <div className="flex items-center gap-2 px-3 py-2 text-xs text-emerald-600 dark:text-emerald-400">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>{t('nextSteps.refreshing')}</span>
          </div>
        )}
        {isStale && <p role="status" className="px-3 py-2 text-xs text-amber-700 dark:text-amber-300">{t('nextSteps.grovespecRecheck.stale')}</p>}
        {/* Nothing for the person to start — say why in their words; the runtime's lines say on what. */}
        {!hasNextOffer && (
          <p data-testid="grovespec-v2-next-status" className="px-1 text-sm text-gray-600 dark:text-gray-300">
            {next === null
              ? t(k('status.unanswered'))
              : STOPPED_KINDS.has(next.kind)
                ? t(k(`status.${next.kind}`))
                : t(k('status.other'))}
          </p>
        )}
        {offers.map((offer, i) => {
          const sessionWork = launchedSessions(
            launches ? launchedSessionsFor(launches.sessions, offer.actionId, Date.now(), grovespecLaunchRound(data, offer.actionId)) : []
          );
          return (
            <div key={offer.actionId}>
              <OfferButton
                offer={offer}
                next={next}
                data={data}
                isPrimary={i === 0}
                onClick={() => launch(sessionWork, loopWork, () => handleAction(offer), offer.actionId)}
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
        {/* What `grovespec next` printed, as printed — open when nothing can run, since it says why. */}
        {next !== null && next.lines.length > 0 && (
          <details open={!next.runnable} className="group/lines min-w-0" data-testid="grovespec-v2-next-lines">
            <summary className="inline-flex min-h-8 items-center gap-2 py-1 list-none cursor-pointer text-xs text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white [&::-webkit-details-marker]:hidden focus-visible:outline-2 focus-visible:outline-blue-500 focus-visible:outline-offset-2">
              <Terminal className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="font-medium">{t(k('linesTitle'))}</span>
              <ChevronRight className="h-4 w-4 shrink-0 text-gray-400 transition-transform group-open/lines:rotate-90" aria-hidden="true" />
            </summary>
            <pre className="mt-1 px-3 py-2 rounded-lg bg-gray-100 dark:bg-surface-subtle text-[11px] leading-relaxed font-mono whitespace-pre-wrap break-words text-gray-700 dark:text-gray-200">
              {next.lines.join('\n')}
            </pre>
          </details>
        )}
      </div>
      {launchedDialog}
    </div>
  );
}
