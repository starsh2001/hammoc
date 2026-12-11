/**
 * The residence's news pages (Story 63.3) — `/project/<residence>/decisions`
 * and `/project/<residence>/unread`, and the runs page `/project/<residence>/runs`
 * (2026-10-21), under the Hami header and news bar. Each is only a frame (title,
 * back, the layout's Narrow / Wide width like any project page — 2026-10-21) around
 * its list, which the sidebar's Hami tab can hold as it is (Epic 63 decision 7).
 *
 * Back returns to the previous screen when the page was reached inside the app,
 * and to the Hami conversation list when opened by address (SM 결정 2).
 */

import type { ReactNode } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft } from 'lucide-react';
import { HamiDecisionsList } from '../components/representative/HamiDecisionsList';
import { HamiUnreadList, type HamiHandOffSeed } from '../components/representative/HamiUnreadList';
import { HamiRunsList } from '../components/representative/HamiRunsList';
import type { HamiNewsPageState } from '../components/representative/HamiNewsChips';
import { useChatStore } from '../stores/chatStore';
import { generateUUID } from '../utils/uuid';

function HamiPageFrame({ title, testId, children }: { title: string; testId: string; children: ReactNode }) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const location = useLocation();
  const { projectSlug } = useParams<{ projectSlug: string }>();

  // React Router gives the first entry of a page load the key "default"; a chip
  // swap between news pages replaces that entry and carries the fact in its state.
  const openedByAddress = location.key === 'default' || (location.state as HamiNewsPageState | null)?.openedByAddress === true;
  const back = () => (openedByAddress ? navigate(`/project/${projectSlug}/sessions`) : navigate(-1));

  return (
    <div className="w-full px-4 pt-4 pb-8" data-testid={testId}>
      <div className="mb-4 flex min-w-0 items-center gap-2">
        <button
          type="button"
          onClick={back}
          aria-label={t('hami.page.back')}
          data-testid="hami-page-back"
          className="-ml-2 shrink-0 rounded-lg p-2 text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-surface-subtle"
        >
          <ArrowLeft className="h-5 w-5" aria-hidden="true" />
        </button>
        <h2 className="min-w-0 truncate text-lg font-semibold text-gray-900 dark:text-white">{title}</h2>
      </div>
      {children}
    </div>
  );
}

export function HamiDecisionsPage() {
  const { t } = useTranslation('common');
  return (
    <HamiPageFrame title={t('hami.decisions.title')} testId="hami-decisions-page">
      <HamiDecisionsList />
    </HamiPageFrame>
  );
}

export function HamiUnreadPage() {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const { projectSlug } = useParams<{ projectSlug: string }>();

  // Story 63.4: a finished item goes on in a new Hami conversation — its input is
  // filled through the input-fill channel, and the person sends it.
  const handOff = (seed: HamiHandOffSeed) => {
    useChatStore.getState().fillInput(seed.text, seed.mentions);
    navigate(`/project/${projectSlug}/session/${generateUUID()}`);
  };

  return (
    <HamiPageFrame title={t('hami.unread.title')} testId="hami-unread-page">
      <HamiUnreadList onHandOff={handOff} />
    </HamiPageFrame>
  );
}

export function HamiRunsPage() {
  const { t } = useTranslation('common');
  return (
    <HamiPageFrame title={t('hami.runs.title')} testId="hami-runs-page">
      <HamiRunsList />
    </HamiPageFrame>
  );
}
