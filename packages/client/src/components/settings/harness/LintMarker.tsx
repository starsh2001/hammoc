/**
 * Story 30.2 (Task 5.2): per-card inline lint marker.
 *
 * Sits on the card header next to `<CardShareBadge />` (Story 30.1's slot).
 * Renders nothing when the card has 0 issues. When 1+ errors are present the
 * marker is red; warn-only cards get amber. Hover or keyboard focus surfaces
 * an accessible tooltip (`role="tooltip"` + `aria-describedby`) with the
 * first issue's rule + message — and, for the environment-sensitive
 * `mcp/command-not-on-path` rule, the server-PATH caveat (AC3.a).
 *
 * Click invokes `onActivate(issue)` so the panel can open the corresponding
 * editor — the marker itself does not own that state (AC2.b).
 */

import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LINT_RULE_I18N_KEY, type LintIssue } from '@hammoc/shared';
import { lintIssueMessage } from './lintIssueMessage';

interface Props {
  issues: LintIssue[];
  onActivate: (issue: LintIssue) => void;
  className?: string;
}

/** Gap kept between the tooltip and the viewport edge when it is pulled back in. */
const VIEWPORT_MARGIN = 8;
/** Gap between the marker and the tooltip (`mt-1` / `mb-1`). */
const TOOLTIP_GAP = 4;

/**
 * Vertical band in which the tooltip is actually visible: the viewport intersected
 * with every ancestor that clips its overflow (e.g. the project tab's scrolling body).
 * The window alone is not enough — a tooltip flipped up inside the window can still
 * slide under the tab bar above the scroll pane.
 */
function visibleBand(el: HTMLElement): { top: number; bottom: number } {
  let top = 0;
  let bottom = window.innerHeight;
  for (let node = el.parentElement; node; node = node.parentElement) {
    if (!/auto|scroll|hidden|clip|overlay/.test(getComputedStyle(node).overflowY)) continue;
    const r = node.getBoundingClientRect();
    top = Math.max(top, r.top);
    bottom = Math.min(bottom, r.bottom);
  }
  return { top, bottom };
}

export function LintMarker({ issues, onActivate, className }: Props) {
  const { t } = useTranslation('settings');
  const tooltipId = useId();
  // Hover and keyboard focus are independent triggers (AC3.b): the tooltip shows while
  // either one is active, and ending one leaves the other in charge.
  const [hovered, setHovered] = useState(false);
  const [keyboardFocused, setKeyboardFocused] = useState(false);
  const tooltipVisible = hovered || keyboardFocused;
  // The tooltip hangs off the marker's left edge, so a marker in mid-row pushes a wide
  // tooltip past the right side of a phone screen and widens the page. Measure it once
  // shown and slide it back inside the viewport. Vertically it opens below the marker;
  // on a card at the bottom of a scrolled pane that cuts off its tail, so it flips above
  // the marker when the space there fits it (and stays below when neither side does).
  const tooltipRef = useRef<HTMLSpanElement>(null);
  const [tooltipShift, setTooltipShift] = useState(0);
  const [tooltipAbove, setTooltipAbove] = useState(false);
  useLayoutEffect(() => {
    const el = tooltipRef.current;
    // Drop the shift and the flip once hidden so the next show measures the
    // untransformed, downward box.
    if (!tooltipVisible) {
      setTooltipShift(0);
      setTooltipAbove(false);
      return;
    }
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const overflow = rect.right - (window.innerWidth - VIEWPORT_MARGIN);
    setTooltipShift(overflow > 0 ? -Math.min(overflow, rect.left - VIEWPORT_MARGIN) : 0);
    const band = visibleBand(el);
    if (rect.bottom > band.bottom - VIEWPORT_MARGIN && el.parentElement) {
      const anchorTop = el.parentElement.getBoundingClientRect().top;
      setTooltipAbove(anchorTop - TOOLTIP_GAP - rect.height >= band.top + VIEWPORT_MARGIN);
    }
  }, [tooltipVisible]);

  if (!issues || issues.length === 0) return null;

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warnCount = issues.length - errorCount;
  const variant = errorCount > 0 ? 'error' : 'warn';

  // Prefer the first error if any, otherwise the first warn — that's the
  // issue the marker tooltip describes and the click handler activates.
  const first = issues.find((i) => i.severity === 'error') ?? issues[0];

  const colorClass =
    variant === 'error'
      ? 'bg-red-100 dark:bg-red-900/40 text-red-800 dark:text-red-200 border-red-200 dark:border-red-800'
      : 'bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200 border-amber-200 dark:border-amber-800';

  const dotClass = variant === 'error' ? 'bg-red-600' : 'bg-amber-500';
  const total = issues.length;

  // Translate the rule body + carry interpolation vars so the tooltip uses
  // the same i18n message the detail list does.
  const ruleI18nKey = LINT_RULE_I18N_KEY[first.ruleId];
  const ruleTitle = t(`harness.tools.lint.rule.${ruleI18nKey}.title`, {
    defaultValue: first.ruleId,
  });
  const message = lintIssueMessage(t, first, ruleTitle);
  const baseTooltip = `${ruleTitle} — ${message}`;
  // AC3.a: append the server-PATH caveat for the MCP-on-path rule. The notice
  // already includes the "open Lint rules" CTA pointer; the panel's detail
  // list also renders an explicit clickable CTA next to the row.
  const isPathRule = first.ruleId === 'mcp/command-not-on-path';
  const pathNotice = isPathRule
    ? t('harness.tools.lint.rule.mcpCommandNotOnPath.serverPathNotice', {
        defaultValue: '',
      })
    : '';
  const tooltip = pathNotice ? `${baseTooltip}\n\n${pathNotice}` : baseTooltip;

  // Only keyboard focus counts as the focus trigger: a mouse click also focuses the
  // button, and the editor it opens does not take focus, so a click focus would keep
  // the tooltip up long after the pointer left. Matches the `focus-visible` outline.
  const isKeyboardFocus = (el: HTMLElement) => {
    try {
      return el.matches(':focus-visible');
    } catch {
      return true; // no `:focus-visible` support — treat every focus as keyboard focus
    }
  };

  return (
    <span className={'relative inline-flex' + (className ? ` ${className}` : '')}>
      <button
        type="button"
        onClick={() => onActivate(first)}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={(e) => setKeyboardFocused(isKeyboardFocus(e.currentTarget))}
        onBlur={() => setKeyboardFocused(false)}
        data-testid={`lint-marker-${variant}`}
        data-error-count={errorCount}
        data-warn-count={warnCount}
        aria-label={baseTooltip}
        aria-describedby={tooltipId}
        className={
          'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium border ' +
          colorClass +
          ' cursor-pointer hover:brightness-95 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1'
        }
      >
        <span aria-hidden="true" className={'inline-block h-1.5 w-1.5 rounded-full ' + dotClass} />
        <span>{total}</span>
      </button>
      <span
        ref={tooltipRef}
        id={tooltipId}
        role="tooltip"
        data-testid={`lint-marker-tooltip-${variant}`}
        style={tooltipVisible && tooltipShift !== 0 ? { transform: `translateX(${tooltipShift}px)` } : undefined}
        // The tooltip stays in the DOM at all times so screen readers can
        // resolve `aria-describedby` on focus regardless of the visibility
        // state. Hidden visually via Tailwind's `sr-only` when not active.
        className={
          (tooltipVisible
            ? 'absolute z-30 ' +
              (tooltipAbove ? 'bottom-full mb-1' : 'top-full mt-1') +
              ' left-0 w-max max-w-[min(20rem,calc(100vw-1rem))] rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 py-1 text-xs text-gray-800 dark:text-gray-100 shadow-md whitespace-pre-line'
            : 'sr-only')
        }
      >
        {tooltip}
      </span>
    </span>
  );
}
