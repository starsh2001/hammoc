/**
 * HamiNewsBar — the Hami news bar under the Hami screens' header (Story 63.3): the
 * news chips (HamiNewsChips — the project list's Hami card shows the same ones). One
 * row that scrolls sideways when the chips outgrow it (a phone), like the favorites
 * chip bar — it never wraps to a second line (owner request 2026-10-21).
 */

import { useTranslation } from 'react-i18next';
import { useRepresentativeName } from '../../hooks/useRepresentativeName';
import { HamiNewsChips } from './HamiNewsChips';

interface HamiNewsBarProps {
  /** The residence */
  projectSlug: string;
}

export function HamiNewsBar({ projectSlug }: HamiNewsBarProps) {
  const { t } = useTranslation('common');
  const name = useRepresentativeName();

  return (
    <nav
      aria-label={t('hami.newsBar.label', { name })}
      data-testid="hami-news-bar"
      className="flex-shrink-0 border-b border-gray-200 bg-white dark:border-surface-line dark:bg-surface-raised"
    >
      <div
        className="content-container flex min-w-0 items-center gap-2 overflow-x-auto px-4 py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        data-testid="hami-news-bar-chips"
      >
        <HamiNewsChips projectSlug={projectSlug} />
      </div>
    </nav>
  );
}
