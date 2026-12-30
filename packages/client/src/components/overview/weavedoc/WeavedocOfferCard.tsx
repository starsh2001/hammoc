/**
 * WeavedocOfferCard - "what you can do now" (Epic 45, Story 45.2)
 *
 * Mirrors the GrovespecNextStepCard idiom (card chrome, button structure,
 * refreshing row) with the violet accent. Clicking an offer starts
 * a fresh session and dispatches the bare WeaveDoc skill command at click time
 * (no `?task=` URL param — that coupled the send to the destination page's
 * lifetime, so pressing Back cancelled it). No artifact or state write ever
 * happens from the dashboard (Epic 45 hard constraint 1; the BMad boardApi
 * pre-transition is deliberately NOT mirrored).
 *
 * Every string here is offer-shaped, never an instruction: "you can now …",
 * not "run …". That is not a style preference — it is the visible surface of
 * the epic's machine-offers / human-decides boundary, which is also why
 * eyeballing full-text artifacts is NOT a button here but a row on the
 * human-turn card (SM Decision 2): no skill stands behind it, and the closest
 * one (`weavedoc-verify`) spawns a cold subagent — a machine lane wearing a
 * "check it yourself" label.
 *
 * Each offer records its action with the conversation it starts; while that
 * action has a conversation going the offer opens it instead (LaunchedWork).
 */

import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  ArrowRight,
  FilePenLine,
  Gavel,
  GitBranchPlus,
  Inbox,
  Loader2,
  PenLine,
  ScanEye,
  SearchCheck,
  ShieldCheck,
  Sparkles,
  Wrench,
} from 'lucide-react';
import { weavedocOfferActionId, type EngineProvider, type WeavedocStatus } from '@hammoc/shared';

import {
  computeWeavedocOffers,
  type WeavedocOffer,
  type WeavedocOfferKey,
  type WeavedocPhase,
} from '../../../utils/weavedocOffers.js';
import { startSessionWithPrompt } from '../../../utils/startSessionWithPrompt';
import { launchedSessionsFor } from '../../../utils/dashboardLaunches';
import type { DashboardLaunches } from '../../../hooks/useDashboardLaunches';
import { launchedSessions, LaunchedWorkNotes, useLaunchGuard } from '../LaunchedWork';

const OFFER_ICON: Record<WeavedocOfferKey, React.ComponentType<{ className?: string }>> = {
  init: Sparkles,
  // The gavel the open-items card already uses for conflicts — one concept, one icon.
  conflicts: Gavel,
  gather: Inbox,
  map: GitBranchPlus,
  plan: FilePenLine,
  write: PenLine,
  review: ShieldCheck,
  refine: Wrench,
  verify: ScanEye,
  gaps: SearchCheck,
};

const PHASE_LABEL_KEY: Record<WeavedocPhase, string> = {
  uninitialized: 'nextSteps.weavedocPhase.uninitialized',
  empty: 'nextSteps.weavedocPhase.empty',
  extracting: 'nextSteps.weavedocPhase.extracting',
  'mine-ready': 'nextSteps.weavedocPhase.mineReady',
  documenting: 'nextSteps.weavedocPhase.documenting',
};

function OfferButton({
  offer,
  onClick,
  disabled,
}: {
  offer: WeavedocOffer;
  onClick: () => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation('common');
  const Icon = OFFER_ICON[offer.key] ?? ArrowRight;
  const isPrimary = offer.primary === true;

  // A conditional offer states the work waiting behind it ("N materials with no
  // truth extracted yet") instead of the generic "you can now …"; the primary
  // and the always-available gaps audit keep their plain description. Map can
  // carry two reasons at once (unmined materials · owed propagation), and verify
  // counts cards, re-judgments and material conversions apart — or says the
  // runtime's judgment could not be read, so its work cannot be counted.
  const reasons: string[] = [];
  if (offer.key === 'verify') {
    if (offer.judgmentUnknown) reasons.push(t('nextSteps.weavedocOffer.verify.reasonUnknown'));
    if ((offer.reasonCount ?? 0) > 0) reasons.push(t('nextSteps.weavedocOffer.verify.reason', { count: offer.reasonCount }));
    if ((offer.reasonReview ?? 0) > 0) reasons.push(t('nextSteps.weavedocOffer.verify.reasonReview', { count: offer.reasonReview }));
    if ((offer.reasonMaterials ?? 0) > 0) {
      reasons.push(t('nextSteps.weavedocOffer.verify.reasonMaterials', { count: offer.reasonMaterials }));
    }
  } else if (offer.reasonCount !== undefined) {
    reasons.push(t(`nextSteps.weavedocOffer.${offer.key}.reason`, { count: offer.reasonCount }));
  }
  if (offer.propagationDocuments !== undefined) {
    reasons.push(t('nextSteps.weavedocOffer.map.propagation', { count: offer.propagationDocuments }));
  }
  const description = reasons.length > 0 ? reasons.join(' · ') : t(`nextSteps.weavedocOffer.${offer.key}.desc`);
  // A map offer standing for owed propagation alone is map's propagation-only
  // action — it extracts nothing, so it is not titled as extraction.
  const propagationOnly = offer.key === 'map' && offer.propagationDocuments !== undefined && offer.reasonCount === undefined && !isPrimary;
  const title = t(propagationOnly ? 'nextSteps.weavedocOffer.map.propagationTitle' : `nextSteps.weavedocOffer.${offer.key}.title`);

  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`w-full flex items-center gap-3 px-4 py-3 rounded-lg transition-colors text-left ${
        disabled
          ? 'opacity-50 cursor-not-allowed'
          : `cursor-pointer ${
              isPrimary
                ? 'hover:bg-violet-100 dark:hover:bg-violet-900/30'
                : 'hover:bg-gray-100 dark:hover:bg-surface-subtle'
            }`
      } ${
        isPrimary
          ? 'bg-violet-50 dark:bg-violet-900/20 text-violet-700 dark:text-violet-300'
          : 'bg-gray-100/80 dark:bg-surface-subtle/50 text-gray-700 dark:text-gray-200'
      }`}
    >
      <Icon
        className={`w-4 h-4 flex-shrink-0 ${isPrimary ? 'text-violet-600 dark:text-violet-400' : 'text-gray-500 dark:text-gray-400'}`}
      />
      <div className="min-w-0 flex-1">
        <span className="text-sm font-medium block">{title}</span>
        <span
          className={`text-xs block ${
            isPrimary
              ? 'text-violet-600/70 dark:text-violet-400/70'
              : 'text-gray-500 dark:text-gray-300'
          }`}
        >
          {description}
        </span>
      </div>
      <ArrowRight
        className={`w-3.5 h-3.5 flex-shrink-0 ${isPrimary ? 'text-violet-400 dark:text-violet-500' : 'text-gray-400 dark:text-gray-500'}`}
      />
    </button>
  );
}

interface WeavedocOfferCardProps {
  data: WeavedocStatus;
  projectSlug: string;
  isRefreshing?: boolean;
  /** Dashboard engine override (MethodologyEngineSelect) — omitted = server chain. */
  engine?: EngineProvider;
  /** What the overview's launch buttons already have going (useDashboardLaunches). */
  launches?: DashboardLaunches;
}

export function WeavedocOfferCard({ data, projectSlug, isRefreshing, engine, launches }: WeavedocOfferCardProps) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const { phase, offers } = computeWeavedocOffers(data);
  const { launch, dialog: launchedDialog } = useLaunchGuard(projectSlug);

  const handleOffer = (offer: WeavedocOffer) => {
    // Observe / navigate only: dispatch the bare skill command NOW so the send
    // survives a Back press during the page transition. The engine rides only
    // when the dashboard selector pinned one — otherwise the server applies
    // the default-provider chain.
    const sessionId = startSessionWithPrompt({
      projectSlug,
      prompt: offer.skillCommand,
      engine,
      origin: weavedocOfferActionId(offer),
    });
    navigate(`/project/${projectSlug}/session/${encodeURIComponent(sessionId)}`);
  };

  return (
    <div className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
        <h2 className="font-semibold text-gray-900 dark:text-white">
          {t('nextSteps.weavedocOfferTitle')}
        </h2>
        <span className="text-xs px-2 py-0.5 rounded-full bg-violet-100 dark:bg-violet-900/30 text-violet-600 dark:text-violet-400">
          {t(PHASE_LABEL_KEY[phase])}
        </span>
      </div>

      <div className="space-y-2">
        {isRefreshing && (
          <div className="flex items-center gap-2 px-3 py-2 text-xs text-violet-600 dark:text-violet-400">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>{t('nextSteps.refreshing')}</span>
          </div>
        )}
        {offers.map((offer) => {
          const work = launchedSessions(launches ? launchedSessionsFor(launches.sessions, weavedocOfferActionId(offer)) : []);
          return (
            <div key={offer.key}>
              <OfferButton
                offer={offer}
                onClick={() => launch(work, [], () => handleOffer(offer))}
                disabled={isRefreshing}
              />
              <LaunchedWorkNotes projectSlug={projectSlug} work={work} opens onForget={launches?.forgetSession} />
            </div>
          );
        })}
      </div>
      {launchedDialog}

    </div>
  );
}
