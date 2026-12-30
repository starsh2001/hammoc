/**
 * HamiCard — the project list's entry into the representative, named "Hami" by
 * default (BS-45; its content replaced in Story 63.6, Epic 63 decision 10).
 *
 * Top to bottom: the name (avatar + name — opens Hami's screen, creating the
 * residence on that click; the avatar badges Hami's unread replies apart from the
 * other notifications — 2026-12-23), Hami's news chips (notifications · runs — the
 * same chips as the Hami news bar) or, before there is a residence, a short introduction, and
 * the input that hands Hami a new job (shared with Hami's tab). A send starts a Hami
 * conversation on the server — making the residence on the first one (Epic 60 hard
 * constraint 6) — and moves to it. Rendering the card creates and reads nothing.
 */

import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { useProjectStore } from '../../stores/projectStore';
import { useOpenHami } from '../../hooks/useOpenHami';
import { useRepresentativeName } from '../../hooks/useRepresentativeName';
import { useHamiWorking, useRepresentativeSummary } from '../../hooks/useRepresentativeSummary';
import { HamiAvatar, HamiWorkingDots, HamiWorkingRing } from '../representative/HamiAvatar';
import { HamiNewsChips } from '../representative/HamiNewsChips';
import { HamiJobInput, goToStartedConversation } from '../representative/HamiJobInput';

export function HamiCard() {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const name = useRepresentativeName();
  const residenceSlug = useProjectStore((s) => s.projects.find((p) => p.isRepresentativeResidence)?.projectSlug);
  const { open, opening } = useOpenHami();
  const summary = useRepresentativeSummary();
  const replies = summary?.hamiReplies ?? 0;
  const working = useHamiWorking(summary);

  return (
    <section
      data-testid="hami-card"
      aria-label={t('hami.cardAriaLabel', { name })}
      className="w-full mb-4 rounded-2xl border p-4 sm:p-5
                 border-sky-200 bg-gradient-to-r from-sky-50 via-white to-white
                 dark:border-sky-400/30 dark:from-sky-500/10 dark:via-surface-raised dark:to-surface-raised"
    >
      <div className="flex flex-col gap-4">
        <div className="min-w-0">
          <button
            type="button"
            onClick={() => void open()}
            disabled={opening}
            aria-label={t('hami.tab.openScreen', { name })}
            data-testid="hami-card-name"
            className="flex max-w-full items-center gap-3 rounded-xl text-left transition-colors hover:bg-sky-500/5
                       focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 disabled:opacity-60"
          >
            <span className="relative shrink-0">
              <HamiWorkingRing working={working}>
                <HamiAvatar size="xl" />
              </HamiWorkingRing>
              {/* Hami's own finished replies, told apart from the other notifications (2026-12-23). */}
              {replies > 0 && (
                <span
                  className="absolute -top-1.5 -right-1.5 min-w-[20px] h-5 px-1 rounded-full bg-sky-500 text-white text-[11px] font-bold flex items-center justify-center border-2 border-white dark:border-surface-raised"
                  data-testid="hami-card-replies"
                  aria-label={t('hami.repliesBadge', { name, count: replies })}
                  title={t('hami.repliesBadge', { name, count: replies })}
                >
                  {replies > 99 ? '99+' : replies}
                </span>
              )}
            </span>
            <span className="flex min-w-0 items-baseline gap-2">
              <span className="text-lg font-semibold text-gray-900 dark:text-white truncate">{name}</span>
              {working ? (
                <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-sky-700 dark:text-sky-300" data-testid="hami-card-working">
                  {t('hami.workingShort')}
                  <HamiWorkingDots />
                </span>
              ) : (
                <span className="shrink-0 text-xs text-sky-700 dark:text-sky-300/80">{t('hami.tagline')}</span>
              )}
            </span>
            {opening && <Loader2 className="h-4 w-4 shrink-0 animate-spin text-sky-600" aria-hidden="true" />}
          </button>
          {residenceSlug ? (
            <div
              className="-mx-1 mt-2 flex min-w-0 items-center gap-2 overflow-x-auto px-1 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              data-testid="hami-card-news"
            >
              <HamiNewsChips projectSlug={residenceSlug} />
            </div>
          ) : (
            <p className="mt-2 text-sm text-gray-600 dark:text-gray-300 leading-relaxed" data-testid="hami-card-intro">
              {t('hami.meetDescription')}
            </p>
          )}
        </div>
        <div className="w-full min-w-0">
          <HamiJobInput
            testIdPrefix="hami-card"
            palettePlacement="below"
            onSent={(result) => goToStartedConversation(result, navigate)}
          />
        </div>
      </div>
    </section>
  );
}
