/**
 * HamiBubble (Story 63.5) — new Hami news, told next to Hami's button for a few
 * seconds: one item as "project · title" with its kind, several as one "N new"
 * bubble. Pressing it is pressing the button; × closes it. Neither reads anything
 * (Epic 63 hard constraint 3). useHamiAlertText is the same wording the small alert
 * uses on screens without the button.
 */

import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import type { HamiAlert } from '../../utils/hamiBubbles';
import { useProjectLabel } from '../../hooks/useProjectLabel';
import { useRepresentativeName } from '../../hooks/useRepresentativeName';

export interface HamiAlertText {
  /** The kind (one item) or "N new" (several). */
  head: string;
  /** "project · title" (one item) or "first project and N more" (several). */
  line: string;
}

export function useHamiAlertText(): (alerts: HamiAlert[]) => HamiAlertText {
  const { t } = useTranslation(['common', 'chat']);
  const projectLabel = useProjectLabel();
  const name = useRepresentativeName();
  return useCallback((alerts: HamiAlert[]) => {
    const first = alerts[0];
    const project = first.kind === 'hamiReply' ? name : projectLabel(first.projectSlug, first.projectName);
    if (alerts.length > 1) {
      return {
        head: t('common:hami.bubble.many', { count: alerts.length }),
        line: t('common:hami.bubble.andMore', { project, count: alerts.length - 1 }),
      };
    }
    const detail = first.kind === 'decision'
      ? t('common:hami.bubble.decisions', { count: first.count ?? 1 })
      : first.title || t('chat:decisions.untitled');
    // A run someone stopped is not an error: the unread list's own "Run stopped" (RU-03.2.2 v2 #21).
    const head = first.held ? t('common:hami.unread.kind.runStopped') : t(`common:hami.bubble.kind.${first.kind}`, { name });
    return { head, line: `${project} · ${detail}` };
  }, [t, projectLabel, name]);
}

interface HamiBubbleProps {
  alerts: HamiAlert[];
  onOpen: () => void;
  onClose: () => void;
}

export function HamiBubble({ alerts, onOpen, onClose }: HamiBubbleProps) {
  const { t } = useTranslation('common');
  const text = useHamiAlertText()(alerts);
  return (
    <div
      className="absolute right-full bottom-0 mr-2 flex w-max max-w-[min(18rem,calc(100vw-5.5rem))] min-w-0 items-start gap-1 rounded-xl border px-3 py-2 shadow-xl
                 bg-white border-sky-300/70 text-gray-800 dark:bg-surface-raised dark:border-sky-400/40 dark:text-gray-100"
      role="status"
      data-testid="hami-bubble"
    >
      <button type="button" onClick={onOpen} className="min-w-0 flex-1 text-left" data-testid="hami-bubble-open">
        <span className="block truncate text-[11px] font-semibold text-sky-700 dark:text-sky-300">{text.head}</span>
        <span className="block truncate text-sm">{text.line}</span>
      </button>
      <button
        type="button"
        onClick={onClose}
        aria-label={t('hami.bubble.close')}
        className="-mr-1 shrink-0 rounded p-0.5 text-gray-400 hover:text-gray-700 dark:hover:text-gray-200"
        data-testid="hami-bubble-close"
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
