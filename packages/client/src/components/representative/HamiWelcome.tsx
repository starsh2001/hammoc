/**
 * HamiWelcome — a new Hami conversation before its first message (BS-47), in
 * place of the generic "new session" engine cards: the avatar, "what shall I
 * take on?", what is going on now (only when something is), and four example
 * requests. Picking an example fills the input — it is never sent from here.
 * The engine follows the Hami settings' order; nothing is chosen on this screen.
 * When the order's first engine cannot be used and the conversation starts on
 * the other, the reason shows under the description — the engine card's
 * no-silent-fallback notice (Story 44.2 AC3), which this screen replaces
 * (RU-03.2.1 v2 verify33 #41).
 */

import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { AlarmClock, ClipboardCheck, LayoutDashboard, Send, type LucideIcon } from 'lucide-react';
import { useRepresentativeSummary } from '../../hooks/useRepresentativeSummary';
import { useDashboardStore } from '../../stores/dashboardStore';
import { useChatStore } from '../../stores/chatStore';
import { HamiAvatar } from './HamiAvatar';
import { HamiSummaryChips } from './HamiSummaryChips';

const EXAMPLES: ReadonlyArray<{ key: string; icon: LucideIcon }> = [
  { key: 'overview', icon: LayoutDashboard },
  { key: 'decisions', icon: ClipboardCheck },
  { key: 'delegate', icon: Send },
  { key: 'schedule', icon: AlarmClock },
];

export function HamiWelcome() {
  const { t } = useTranslation('common');
  const { t: tChat } = useTranslation('chat');
  const providerSeedNotice = useChatStore((s) => s.providerSeedNotice);
  const summary = useRepresentativeSummary();
  const busy = (summary?.decisions ?? 0) + (summary?.inProgress ?? 0) + (summary?.unread ?? 0) > 0;

  // The summary's live updates go to the dashboard room — join it while this shows.
  useEffect(() => {
    const { subscribe, unsubscribe } = useDashboardStore.getState();
    subscribe();
    return unsubscribe;
  }, []);

  return (
    <div className="m-auto w-full max-w-2xl px-4 sm:px-6 pt-8 sm:pt-12 pb-6 flex flex-col items-center text-center" data-testid="hami-welcome">
      <div className="relative">
        <div aria-hidden="true" className="absolute inset-0 rounded-3xl blur-2xl bg-sky-400/25" />
        <HamiAvatar size="xl" className="relative sm:w-20! sm:h-20! sm:rounded-3xl!" />
      </div>
      <p className="mt-4 sm:mt-5 text-lg sm:text-2xl font-semibold text-gray-900 dark:text-white">{t('hami.welcome.title')}</p>
      <p className="mt-1 sm:mt-2 text-xs sm:text-sm text-gray-500 dark:text-gray-400 leading-relaxed">{t('hami.welcome.description')}</p>
      {/* Polite live region: the seed decides after first paint. */}
      {providerSeedNotice && (
        <p aria-live="polite" data-testid="hami-welcome-seed-notice" className="mt-2 text-xs text-amber-600 dark:text-amber-400">
          {tChat(`engineSelector.seedNotice.${providerSeedNotice.reason}`)}
        </p>
      )}

      {busy && (
        <div
          className="w-full mt-5 sm:mt-6 rounded-xl border px-4 py-3 text-left border-sky-200 bg-gradient-to-r from-sky-50 to-white dark:border-sky-400/25 dark:from-sky-500/10 dark:to-surface-raised"
          data-testid="hami-welcome-now"
        >
          <p className="text-xs text-sky-700 dark:text-sky-300/80 mb-2">{t('hami.welcome.now')}</p>
          <HamiSummaryChips summary={summary} />
          {summary?.latest?.title && (
            <p className="mt-2 text-sm text-gray-500 dark:text-gray-400 truncate">{t('hami.latest', { title: summary.latest.title })}</p>
          )}
        </div>
      )}

      <div className="w-full mt-5 sm:mt-6 grid grid-cols-1 sm:grid-cols-2 gap-2 sm:gap-3 text-left">
        {EXAMPLES.map(({ key, icon: Icon }) => (
          <button
            key={key}
            type="button"
            onClick={() => useChatStore.getState().fillInput(t(`hami.welcome.examples.${key}.prompt`))}
            data-testid={`hami-example-${key}`}
            className="min-w-0 rounded-xl border px-3 sm:px-4 py-2.5 sm:py-3 transition-colors
                       border-gray-200 bg-white hover:border-sky-400
                       dark:border-surface-line-strong dark:bg-surface-raised dark:hover:border-sky-400/50"
          >
            <span className="flex items-center gap-2 text-sm font-medium text-gray-900 dark:text-white">
              <Icon className="w-4 h-4 shrink-0 text-sky-600 dark:text-sky-300" aria-hidden="true" />
              <span className="truncate">{t(`hami.welcome.examples.${key}.title`)}</span>
            </span>
            <span className="hidden sm:block! mt-1 text-xs text-gray-500 dark:text-gray-400 truncate">
              “{t(`hami.welcome.examples.${key}.prompt`)}”
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
