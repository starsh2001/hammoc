/**
 * StreamingIndicator - Visual indicator for active streaming
 * [Source: Story 4.5 - Task 5]
 *
 * Features:
 * - Typing-wave dots in the accent gradient
 * - Screen reader accessible
 * - Dark/light mode support
 */

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAssistantName } from '../hooks/useAssistantName';

/**
 * Sparkle spinner frames — the Claude Code CLI "working" star, twinkling small→large→small.
 * The interactive `claude` TUI marks generation with a tear/eight-spoked asterisk that grows
 * then shrinks (`· ✢ ✳ ✻ ✽`); the CLI engine's own PTY scrape captured exactly these glyphs
 * (see the `✢ … ✻` spinner examples in cliChatEngine's progress-parser doc), so mirroring them
 * keeps Hammoc's CLI spinner consistent with the real tool the user sees in a terminal. The
 * sequence ping-pongs (…✽ ✻ ✳ ✢ back to ·) so the twinkle eases in and out instead of snapping
 * from the largest glyph straight back to the dot. A single glyph reads as a clearer "working"
 * cue than the three dots — wanted here because the spinner sits beside the
 * "↓ N tokens · Ns" counter. Cycled in JS because an animated character cannot be a CSS keyframe;
 * the interval self-gates on variant + visibility so it only runs while actually on screen.
 */
export const SPARKLE_FRAMES = ['·', '✢', '✳', '✻', '✽', '✻', '✳', '✢'] as const;
const SPARKLE_INTERVAL_MS = 200;

/**
 * Per-glyph optical vertical nudge (em, positive = down). Root cause: the sparkle glyphs are
 * absent from the monospace stack, so the browser falls back to a symbol font that draws its
 * asterisks high in the em-box. Under the surrounding flex `items-center`, box centers align but
 * the glyph ink then floats ABOVE the adjacent Hangul label's optical center — the "spinner sits
 * a bit too high" the eye picks up. Box height is NOT the cause: measured ink offset is identical
 * whether the cell is 16/20/24px tall, because items-center pins the box center regardless of size.
 * The only lever is moving the glyph itself. Values are the measured offset of each glyph's ink
 * center from the label's, taken from canvas ink-pixel ground-truth (Windows / Segoe UI Symbol
 * fallback) and confirmed independently by font-metric derivation: larger/heavier stars sit higher
 * and need more nudge; the mid-dot already centers (≈0). em units so it scales with font-size.
 */
const SPARKLE_NUDGE_EM: Record<string, number> = {
  '·': 0,
  '✢': 0.045,
  '✳': 0.045,
  '✻': 0.045,
  '✽': 0.075,
};

interface StreamingIndicatorProps {
  /** Whether the indicator is visible */
  visible?: boolean;
  /** Visual variant: default (accent typing wave), compact (amber bounce), sparkle (twinkling star — CLI) */
  variant?: 'default' | 'compact' | 'sparkle';
  /**
   * sparkle variant only: an externally-driven frame index. MessageArea passes this so the star
   * stays in lockstep with the animated "생성 중…" dots — one shared timer drives both, so the dot
   * count advances together with the star. When omitted, an internal timer drives the rotation.
   */
  frame?: number;
}

export function StreamingIndicator({ visible = true, variant = 'default', frame }: StreamingIndicatorProps) {
  const { t } = useTranslation('chat');
  const assistantName = useAssistantName();

  // Hooks must run unconditionally (before any early return), so the sparkle frame timer
  // self-gates on variant + visible. It is also skipped when a caller drives the frame
  // externally (typeof frame === 'number'), so the two never double-advance the rotation.
  const isSparkle = variant === 'sparkle';
  const externalFrame = isSparkle && typeof frame === 'number';
  const [internalFrame, setInternalFrame] = useState(0);
  useEffect(() => {
    if (!isSparkle || externalFrame || !visible) return;
    const id = setInterval(() => {
      setInternalFrame((f) => (f + 1) % SPARKLE_FRAMES.length);
    }, SPARKLE_INTERVAL_MS);
    return () => clearInterval(id);
  }, [isSparkle, externalFrame, visible]);

  if (!visible) return null;

  if (isSparkle) {
    const glyph = SPARKLE_FRAMES[(frame ?? internalFrame) % SPARKLE_FRAMES.length];
    const nudgeEm = SPARKLE_NUDGE_EM[glyph] ?? 0;
    return (
      <span
        className="inline-flex items-center font-mono text-sm text-gray-500 dark:text-gray-300"
        aria-live="polite"
        aria-label={t('streaming.ariaLabel', { assistantName })}
      >
        <span className="sr-only">{t('streaming.srText', { assistantName })}</span>
        {/* Fixed-width centered cell: sparkle glyphs vary in advance width (· is narrow, ✽ wide),
            so pin a 1-char box and center each frame to keep the adjacent counter text from jittering.
            translateY nudges the symbol-font glyph down onto the label's optical center (see SPARKLE_NUDGE_EM). */}
        <span
          aria-hidden="true"
          className="inline-block w-[1ch] text-center"
          style={nudgeEm ? { transform: `translateY(${nudgeEm}em)` } : undefined}
        >
          {glyph}
        </span>
      </span>
    );
  }

  // default: a typing wave — one dot at a time lifts and brightens, left → right — tinted with the
  // accent gradient stops (blue → accent-mid → accent-alt, preset-driven as in EmptyStateIcon).
  // Not an opacity pulse: with a stagger far shorter than the cycle the three dots dim almost in
  // unison and read as a shifting gradient, not progress. compact keeps its amber bounce.
  // Reduced motion drops only the lift and scale and keeps the brightness wave: a waiting
  // indicator that stands still reads as a hang. Browsers on Windows report reduced motion
  // whenever the OS animation effects are off, a common performance tweak.
  const isCompact = variant === 'compact';
  const dotClass = isCompact
    ? 'w-2 h-2 bg-current animate-bounce-dot'
    : 'w-[7px] h-[7px] animate-typing-dot motion-reduce:animate-typing-dot-fade';
  const tints = isCompact ? ['', '', ''] : ['bg-blue-500', 'bg-accent-mid', 'bg-accent-alt'];

  return (
    <div
      className={`flex items-center gap-1 ${isCompact ? 'text-amber-500 dark:text-amber-400' : ''}`}
      aria-live="polite"
      aria-label={t('streaming.ariaLabel', { assistantName })}
    >
      <span className="sr-only">{t('streaming.srText', { assistantName })}</span>
      <span
        className={`${dotClass} ${tints[0]} rounded-full`}
        aria-hidden="true"
      />
      <span
        className={`${dotClass} ${tints[1]} rounded-full`}
        style={{ animationDelay: '150ms' }}
        aria-hidden="true"
      />
      <span
        className={`${dotClass} ${tints[2]} rounded-full`}
        style={{ animationDelay: '300ms' }}
        aria-hidden="true"
      />
    </div>
  );
}
