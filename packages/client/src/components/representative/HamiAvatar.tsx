/**
 * HamiAvatar — the representative's face (BS-45; redrawn 2026-10-21): a glassy
 * glowing orb with two eyes on a dark navy tile — the logo's dot come alive, the
 * small light that keeps watch while you rest. The same tile everywhere the
 * assistant appears (project list card, Hami header, Hami button, rename dialog);
 * only the size differs. HamiGlyph is the orb alone, for the icon slots where the
 * other entries draw a line icon (the side panel tab, the Hami window title).
 */

import type { ReactNode } from 'react';
import hamiAvatarUrl from '../../assets/hami-avatar.webp';

const SIZES = {
  sm: 'w-7 h-7 rounded-lg',
  md: 'w-8 h-8 rounded-[10px]',
  lg: 'w-10 h-10 rounded-xl',
  xl: 'w-14 h-14 rounded-2xl',
  '2xl': 'w-20 h-20 rounded-3xl',
} as const;

interface HamiAvatarProps {
  size?: keyof typeof SIZES;
  className?: string;
}

export function HamiAvatar({ size = 'md', className = '' }: HamiAvatarProps) {
  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 overflow-hidden ${SIZES[size]} bg-[#070b1d] shadow-sm shadow-sky-500/25 ring-1 ring-sky-300/25 ${className}`}
    >
      <img src={hamiAvatarUrl} alt="" draggable={false} className="h-full w-full" />
    </span>
  );
}

/** The orb alone, round — sized by `className` like a line icon (`w-5 h-5`). */
export function HamiGlyph({ className = '' }: { className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }) {
  return (
    <span aria-hidden="true" className={`inline-flex shrink-0 overflow-hidden rounded-full ${className}`}>
      <img src={hamiAvatarUrl} alt="" draggable={false} className="h-full w-full scale-[1.55]" />
    </span>
  );
}

/**
 * Hami at work (owner request 2026-12-24): a sky light running round the avatar while
 * one of Hami's conversations has a turn in progress. It draws just outside the avatar
 * — the box it takes stays the same. `radius` follows the avatar's corner; a reduced-
 * motion setting keeps the ring still.
 */
export function HamiWorkingRing({ working, radius = 'rounded-2xl', className = '', children }: {
  working: boolean;
  radius?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span className={`relative inline-flex shrink-0 ${className}`}>
      {working && (
        <span aria-hidden="true" data-testid="hami-working-ring" className={`pointer-events-none absolute -inset-[3px] overflow-hidden ${radius}`}>
          <span
            className="absolute left-1/2 top-1/2 aspect-square w-[200%] -translate-x-1/2 -translate-y-1/2 animate-spin motion-reduce:animate-none"
            style={{
              animationDuration: '1.6s',
              background: 'conic-gradient(from 0deg, transparent 0deg 190deg, rgb(56 189 248 / 0.25) 230deg, rgb(56 189 248) 320deg, rgb(224 242 254) 352deg, transparent 360deg)',
            }}
          />
        </span>
      )}
      <span className="relative inline-flex h-full w-full">{children}</span>
    </span>
  );
}

/** Three dots taking turns — "working" said beside a word. */
export function HamiWorkingDots({ className = '' }: { className?: string }) {
  return (
    <span aria-hidden="true" className={`inline-flex items-center gap-0.5 ${className}`}>
      {[0, 150, 300].map((delay) => (
        <span
          key={delay}
          className="h-1 w-1 rounded-full bg-current animate-bounce motion-reduce:animate-none"
          style={{ animationDelay: `${delay}ms` }}
        />
      ))}
    </span>
  );
}

/** The thin sky line the Hami screens draw where a project's tab bar would be. */
export function HamiLine() {
  return (
    <div
      aria-hidden="true"
      data-testid="hami-line"
      className="h-0.5 bg-gradient-to-r from-transparent via-sky-400/60 to-transparent"
    />
  );
}
