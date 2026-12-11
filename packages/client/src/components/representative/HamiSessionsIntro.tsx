/**
 * HamiSessionsIntro — the head of the Hami conversation list (BS-45): a large
 * "new conversation" card, in place of the session toolbar's new-session button.
 * (What is going on shows in the Hami news bar above — Story 63.3.)
 */

import { useTranslation } from 'react-i18next';
import { ChevronRight, MessageCirclePlus } from 'lucide-react';

interface HamiSessionsIntroProps {
  onNewConversation: () => void;
}

export function HamiSessionsIntro({ onNewConversation }: HamiSessionsIntroProps) {
  const { t } = useTranslation('common');

  return (
    <div className="px-4 pt-5 pb-2" data-testid="hami-sessions-intro">
      <button
        type="button"
        onClick={onNewConversation}
        data-testid="hami-new-conversation"
        className="w-full flex items-center gap-3 rounded-xl border px-4 py-3.5 text-left transition-colors
                   border-sky-200 bg-gradient-to-r from-sky-50 to-white hover:border-sky-300
                   dark:border-sky-400/30 dark:from-sky-500/10 dark:to-surface-raised dark:hover:border-sky-300/50"
      >
        <span className="inline-flex shrink-0 items-center justify-center w-9 h-9 rounded-xl bg-gradient-to-br from-sky-400 to-violet-500 text-white" aria-hidden="true">
          <MessageCirclePlus className="w-5 h-5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block font-medium text-gray-900 dark:text-white">{t('hami.newConversation')}</span>
          <span className="block text-xs text-gray-500 dark:text-gray-400">{t('hami.newConversationHint')}</span>
        </span>
        <ChevronRight className="w-4 h-4 shrink-0 text-gray-400" aria-hidden="true" />
      </button>
    </div>
  );
}
