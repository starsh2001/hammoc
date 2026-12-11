/**
 * EmptyStateIcon — the canonical Hammoc empty-state icon treatment.
 *
 * One accent gradient tile (blue → --color-accent-mid → --color-accent-alt,
 * all preset-driven) over a soft glow, shared by every
 * page-level empty state (new-session welcome, project list, sessions list,
 * overview recent-sessions, terminal). The welcome hero adds
 * a breathing glow, orbit ring, and emerald status dot via `hero`.
 *
 * Sizing: `md` (56px) for tab/list empties, `lg` (64px) for hero surfaces.
 */

import type { LucideIcon } from 'lucide-react';

interface EmptyStateIconProps {
  icon: LucideIcon;
  /** md = tab/list empties (56px), lg = hero surfaces (64px) */
  size?: 'md' | 'lg';
  /** Full hero treatment: breathing glow + orbit ring + emerald status dot */
  hero?: boolean;
  /** Soft glow behind the tile (on by default; disable in tight containers) */
  glow?: boolean;
  /** Extra classes on the wrapper (margins, centering) */
  className?: string;
}

export function EmptyStateIcon({
  icon: Icon,
  size = 'md',
  hero = false,
  glow = true,
  className = '',
}: EmptyStateIconProps) {
  const box = size === 'lg' ? 'h-16 w-16' : 'h-14 w-14';
  const iconSize = size === 'lg' ? 'h-7 w-7' : 'h-6 w-6';

  return (
    <div className={`relative ${box} ${className}`}>
      {glow && (
        <div
          aria-hidden="true"
          className={`absolute rounded-full bg-gradient-to-br from-blue-500/25 to-accent-alt/25 ${
            hero ? 'welcome-glow -inset-5 blur-2xl' : '-inset-4 blur-xl opacity-70'
          }`}
        />
      )}
      {hero && (
        <div
          aria-hidden="true"
          className="absolute -inset-[11px] rounded-[calc(var(--radius-2xl)+8px)] border border-blue-500/10 dark:border-white/[0.06]"
        />
      )}
      <div
        className={`relative flex ${box} items-center justify-center rounded-2xl border border-blue-500/25 bg-gradient-to-br from-blue-500/15 via-accent-mid/10 to-accent-alt/20 dark:border-blue-300/20`}
      >
        <Icon
          className={`${iconSize} text-blue-500 dark:text-blue-400`}
          strokeWidth={1.75}
          aria-hidden="true"
        />
      </div>
      {hero && (
        <span
          aria-hidden="true"
          className="absolute -right-1 -top-1 h-2.5 w-2.5 rounded-full bg-emerald-400 ring-4 ring-white dark:ring-surface-page"
        />
      )}
    </div>
  );
}
