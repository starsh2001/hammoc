/**
 * WeavedocJudgment - how the bundled runtime judges one card now (WeaveDoc 0.12.0, schema 4)
 *
 * Whether a fact may be used is decided by the runtime's one model (V
 * verification · S grounding · C currentness · W write) and nowhere else
 * (handoff §1). This module only SHOWS that verdict: the category as a badge,
 * the blockers in the runtime's own words, and the four axes in a compact
 * secondary line. Nothing here re-derives a category from the axes or from the
 * card files — a card the runtime did not judge reads "not judged", never usable.
 */

import { useTranslation } from 'react-i18next';
import { WEAVEDOC_TRUTH_CATEGORIES, type WeavedocTruthJudgment } from '@hammoc/shared';

const GRAY = 'bg-gray-100 dark:bg-surface-subtle text-gray-600 dark:text-gray-300';
const GREEN = 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300';
const AMBER = 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300';
const RED = 'bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300';
const VIOLET = 'bg-violet-100 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300';
const SKY = 'bg-sky-100 dark:bg-sky-900/30 text-sky-700 dark:text-sky-300';

/** Tone per runtime category; a word outside the set keeps the neutral tone. */
export const CATEGORY_TONE: Record<string, string> = {
  eligible: GREEN,
  pending: RED,
  review: AMBER,
  unknown: GRAY,
  inflight: SKY,
  blocked: RED,
  uncurated: AMBER,
  unverified: VIOLET,
};

/** Dot colours for the summary bar and legend — inline Tailwind classes, one per category. */
export const CATEGORY_DOT: Record<string, string> = {
  eligible: 'bg-emerald-500 dark:bg-emerald-400',
  pending: 'bg-rose-500 dark:bg-rose-400',
  review: 'bg-amber-500 dark:bg-amber-400',
  unknown: 'bg-slate-400 dark:bg-slate-500',
  inflight: 'bg-sky-500 dark:bg-sky-400',
  blocked: 'bg-red-700 dark:bg-red-500',
  uncurated: 'bg-orange-400 dark:bg-orange-300',
  unverified: 'bg-violet-400 dark:bg-violet-400',
};

const isKnownCategory = (category: string): boolean =>
  (WEAVEDOC_TRUTH_CATEGORIES as readonly string[]).includes(category);

/** The translated label of a runtime category; a word outside the set is shown verbatim. */
export function useCategoryLabel(): (category: string) => string {
  const { t } = useTranslation('common');
  return (category) => (isKnownCategory(category) ? t(`overview.weavedocCategory.${category}`) : category);
}

/**
 * The category badge. `judgment` undefined is the runtime not having judged the
 * card (its list was unreadable) — shown as such, never as usable.
 */
export function WeavedocCategoryBadge({
  judgment,
  testId,
}: {
  judgment: Pick<WeavedocTruthJudgment, 'category'> | undefined;
  testId?: string;
}) {
  const { t } = useTranslation('common');
  const label = useCategoryLabel();
  if (judgment === undefined) {
    return (
      <span
        data-testid={testId}
        title={t('overview.weavedocCategoryHint.unjudged')}
        className={`text-[10px] px-1.5 py-0.5 rounded ${GRAY}`}
      >
        {t('overview.weavedocCategory.unjudged')}
      </span>
    );
  }
  const { category } = judgment;
  return (
    <span
      data-testid={testId}
      title={isKnownCategory(category) ? `${category} — ${t(`overview.weavedocCategoryHint.${category}`)}` : category}
      className={`text-[10px] px-1.5 py-0.5 rounded ${CATEGORY_TONE[category] ?? GRAY}`}
    >
      {label(category)}
    </span>
  );
}

/** `V verified · S ok · C settled · W clean` — the runtime's state words, verbatim. */
export function axesLine(axes: WeavedocTruthJudgment['axes']): string {
  return `V ${axes.V} · S ${axes.S} · C ${axes.C} · W ${axes.W}`;
}

/** The blockers in the runtime's words (`C:review`, `S:check` …), or nothing for a usable card. */
export function WeavedocBlockers({ blockers, testId }: { blockers: readonly string[]; testId?: string }) {
  if (blockers.length === 0) return null;
  return (
    <span data-testid={testId} className="text-[10px] font-mono text-gray-500 dark:text-gray-400 break-all">
      {blockers.join(' · ')}
    </span>
  );
}
