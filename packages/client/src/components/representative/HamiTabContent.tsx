/**
 * HamiTabContent (Story 63.5) — Hami's tab: the sidebar's fifth quick-panel tab on the
 * chat page and the Hami window on other screens hold this same piece (SM 결정 3).
 *
 * Top to bottom: the branches (notifications · runs — the counts from the summary, one
 * number in one place; the runs branch, every project's runs, joined on 2026-10-21; to
 * decide and unread became one notifications branch on 2026-12-23), the chosen branch's
 * list as the Hami pages show it (the same pieces — a tap goes to the conversation,
 * details open in place: answering, reading, mark all read),
 * a link to Hami's screen, and the input that hands Hami a new job (HamiJobInput,
 * shared with the project list's Hami card — Story 63.6). Sending starts a Hami
 * conversation in the background — the person stays where they are, and the answer
 * comes back as unread news here.
 *
 * Having the tab on screen reads nothing (Epic 63 hard constraint 3). The text not
 * sent yet and its chips live in the tab store, so closing the panel or moving between
 * the chat page and a project screen keeps them (SM 결정 9). [Hand to Hami] on an
 * unread item fills this input — the person sends it (Epic 63 hard constraint 2).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowUpRight } from 'lucide-react';
import type { RepresentativeStartConversationResponse } from '@hammoc/shared';
import { useDashboardStore } from '../../stores/dashboardStore';
import { useHamiTabStore, type HamiBranch } from '../../stores/hamiTabStore';
import { useHamiWorking, useRepresentativeSummary } from '../../hooks/useRepresentativeSummary';
import { useRepresentativeName } from '../../hooks/useRepresentativeName';
import { useOpenHami } from '../../hooks/useOpenHami';
import { HamiNotificationsList, type HamiHandOffSeed } from './HamiNotificationsList';
import { HamiRunsList } from './HamiRunsList';
import { hamiRunsCount } from './HamiNewsChips';
import { HamiJobInput, goToStartedConversation, type HamiJobInputHandle } from './HamiJobInput';
import { HamiWorkingDots } from './HamiAvatar';

interface HamiTabContentProps {
  /** The frame covers the screen (phone) — no input focus on open (SM 결정 11). */
  overlay: boolean;
  /** Runs after a button inside moves elsewhere — a covering frame closes. */
  onNavigate?: () => void;
}

const BRANCHES: HamiBranch[] = ['notifications', 'runs'];

const BRANCH_TITLE: Record<HamiBranch, string> = {
  notifications: 'hami.notifications.title',
  runs: 'hami.runs.title',
};

export function HamiTabContent({ overlay, onNavigate }: HamiTabContentProps) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const name = useRepresentativeName();
  const summary = useRepresentativeSummary();
  const { open: openHamiScreen } = useOpenHami();
  const branch = useHamiTabStore((s) => s.branch);
  const inputRef = useRef<HamiJobInputHandle>(null);
  const [sent, setSent] = useState<RepresentativeStartConversationResponse | null>(null);

  // The summary's live updates arrive on the dashboard room.
  useEffect(() => {
    const { subscribe, unsubscribe } = useDashboardStore.getState();
    subscribe();
    return unsubscribe;
  }, []);

  // An open with nothing waiting asks for the input — taken where the frame does not cover the screen.
  const focusPending = useHamiTabStore((s) => s.focusPending);
  useEffect(() => {
    if (!focusPending) return;
    useHamiTabStore.getState().clearFocusPending();
    if (!overlay) inputRef.current?.focus();
  }, [focusPending, overlay]);

  // Story 63.4 / AC 5: the item fills THIS input (text replaced, its chip added); the person sends it.
  const handOff = useCallback((seed: HamiHandOffSeed) => {
    inputRef.current?.fill(seed);
  }, []);

  const viewSent = async () => {
    if (!sent) return;
    await goToStartedConversation(sent, navigate);
    onNavigate?.();
  };

  const openScreen = async () => {
    await openHamiScreen();
    onNavigate?.();
  };

  const working = useHamiWorking(summary);
  const counts: Record<HamiBranch, number> = {
    notifications: (summary?.decisions ?? 0) + (summary?.unread ?? 0),
    runs: hamiRunsCount(summary),
  };

  return (
    <div className="flex h-full min-w-0 flex-col" data-testid="hami-tab">
      <div className="flex min-w-0 gap-1 px-3 pt-3" role="tablist" aria-label={t('hami.tab.branches', { name })}>
        {BRANCHES.map((b) => (
          <button
            key={b}
            type="button"
            role="tab"
            aria-selected={branch === b}
            onClick={() => useHamiTabStore.getState().setBranch(b)}
            data-testid={`hami-tab-branch-${b}`}
            className={`inline-flex min-w-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
              branch === b
                ? 'bg-sky-500/15 text-sky-800 dark:text-sky-200'
                : 'text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-surface-subtle'
            }`}
          >
            <span className="truncate">{t(BRANCH_TITLE[b])}</span>
            <span className="shrink-0 tabular-nums" data-testid={`hami-tab-count-${b}`}>{counts[b]}</span>
          </button>
        ))}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 pt-3" role="tabpanel" data-testid={`hami-tab-list-${branch}`}>
        {branch === 'notifications'
          ? <HamiNotificationsList onNavigate={onNavigate} onHandOff={handOff} />
          : <HamiRunsList onNavigate={onNavigate} />}
      </div>

      <div className="border-t border-gray-200 px-3 pb-3 pt-2 dark:border-surface-line">
        <div className="mb-2 flex min-w-0 items-center justify-between gap-2">
          {sent || working ? (
            <p className="flex min-w-0 items-center gap-2 text-xs text-sky-800 dark:text-sky-200" role="status" data-testid={sent ? 'hami-tab-sent' : undefined}>
              {/* While Hami works, that is what the line says — the job just handed over included. */}
              {working ? (
                <span className="flex min-w-0 items-center gap-1.5" data-testid="hami-tab-working">
                  <span className="min-w-0 truncate">{t('hami.working', { name })}</span>
                  <HamiWorkingDots />
                </span>
              ) : (
                <span className="min-w-0 truncate">{t('hami.tab.sent', { name })}</span>
              )}
              {sent && (
                <button type="button" onClick={() => void viewSent()} className="shrink-0 font-medium underline" data-testid="hami-tab-view-sent">
                  {t('hami.tab.viewSent')}
                </button>
              )}
            </p>
          ) : <span />}
          <button
            type="button"
            onClick={() => void openScreen()}
            className="inline-flex shrink-0 items-center gap-1 text-xs text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-200"
            data-testid="hami-tab-open-screen"
          >
            {t('hami.tab.openScreen', { name })}
            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
        <HamiJobInput ref={inputRef} testIdPrefix="hami-tab" onSent={setSent} />
      </div>
    </div>
  );
}
