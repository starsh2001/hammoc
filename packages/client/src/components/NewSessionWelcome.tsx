/**
 * NewSessionWelcome — the unborn-session hero surface.
 *
 * Replaces the generic EmptyState composition on ChatPage: a branded icon
 * tile (Hammoc blue→violet) over a breathing glow, provider-aware subtitle,
 * and the birth-time EngineSelector. The whole block self-centers with
 * `m-auto` inside MessageArea's scroll container so tall content (stacked
 * engine cards on phones) scrolls instead of clipping at the top.
 */

import type { CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { MessageSquarePlus } from 'lucide-react';
import { useChatStore } from '../stores/chatStore';
import { EngineSelector } from './EngineSelector';
import { EmptyStateIcon } from './EmptyStateIcon';

const rise = (ms: number): CSSProperties =>
  ({ '--welcome-rise-delay': `${ms}ms` }) as CSSProperties;

export function NewSessionWelcome() {
  const { t } = useTranslation('chat');
  const provider = useChatStore((s) => s.currentSessionProvider);
  const engineName = provider === 'codex' ? 'Codex' : 'Claude';

  return (
    <div className="m-auto w-full max-w-2xl px-6 py-10 md:py-14" data-testid="new-session-welcome">
      <div className="text-center" role="status" aria-label={t('chatPage.empty.title')}>
        {/* Layered hero icon: breathing glow → orbit ring → gradient tile → status dot */}
        <div className="welcome-rise mx-auto mb-6 w-fit" style={rise(0)}>
          <EmptyStateIcon icon={MessageSquarePlus} size="lg" hero />
        </div>

        <p
          className="welcome-rise text-xl font-semibold tracking-tight text-gray-900 dark:text-white md:text-2xl"
          style={rise(70)}
        >
          {t('chatPage.empty.title')}
        </p>
        <p
          className="welcome-rise mx-auto mt-2 max-w-xs text-sm text-gray-500 dark:text-gray-400 md:text-[15px]"
          style={rise(130)}
        >
          {t('chatPage.empty.description', { engine: engineName })}
        </p>
      </div>

      <EngineSelector />
    </div>
  );
}
