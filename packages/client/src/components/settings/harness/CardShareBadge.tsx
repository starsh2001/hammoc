/**
 * Story 30.1 (Task 5): wrapper that renders `ShareBadge` for a single
 * harness card on the workbench panels.
 *
 * - User-scope cards are skipped (`.gitignore` does not apply)
 * - Plugin-scope cards are skipped (AC5 — plugin assets are read-only and
 *   sit on the marketplace axis, not the share-vs-local axis)
 * - Until the verdict is resolved (initial load + new-card lazy fetch), the
 *   component renders nothing — better than flashing an empty pill
 * - AC4.e: a `local` / `ignored` file (or a "local (this PC)" card) may keep a
 *   secret — the save is allowed, and a lock with a tooltip says so
 */

import { useTranslation } from 'react-i18next';
import { Lock } from 'lucide-react';
import type { HarnessScope, ShareScope } from '@hammoc/shared';
import { useShareBadge } from '../../../hooks/useShareBadge';
import { ShareBadge } from './ShareBadge';

interface Props {
  projectSlug: string;
  /** Card's source scope. The badge only renders for `'project'`; the lock also for `'local'`. */
  scope: HarnessScope | 'local' | 'plugin';
  /** Project-relative POSIX path. Pass empty / undefined to suppress rendering. */
  relativePath: string | null | undefined;
  /**
   * Override resolution. Used by tests + by panels that already have the
   * verdict in hand and want to avoid an extra subscription.
   */
  forcedScope?: ShareScope;
  /** The server's secret heuristic matched this card's entry (list `hasSecret`). */
  hasSecret?: boolean;
  className?: string;
}

export function CardShareBadge({
  projectSlug,
  scope,
  relativePath,
  forcedScope,
  hasSecret,
  className,
}: Props) {
  const { t } = useTranslation('settings');
  // Hook order must be unconditional — call it always, then narrow.
  const lookedUp = useShareBadge(projectSlug, relativePath);

  const verdict = scope === 'project' && relativePath ? forcedScope ?? lookedUp : undefined;
  const badge = verdict && verdict !== 'shared' ? <ShareBadge scope={verdict} className={className} /> : null;
  // The lock rides on a file git leaves out — a local card, or a project file whose
  // verdict is local / ignored. A shared file's secret is blocked at save
  // (RU-11.3 v2 #21).
  const locked = !!hasSecret && (scope === 'local' || badge !== null);

  if (!locked) return badge;
  const tooltip = t('harness.tools.secretOnShared.localBadgeLockTooltip');
  return (
    <>
      {badge}
      <span
        role="img"
        tabIndex={0}
        aria-label={tooltip}
        title={tooltip}
        data-testid="card-secret-lock"
        className="inline-flex items-center text-amber-600 dark:text-amber-400"
      >
        <Lock className="w-3 h-3" aria-hidden="true" />
      </span>
    </>
  );
}
