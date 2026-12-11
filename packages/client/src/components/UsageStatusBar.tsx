/**
 * UsageStatusBar Component
 * Displays the subscription rate limit glow dots (5h/7d ONLY) in the ChatInput button row.
 * Data comes from OAuth usage API polling (every 2 minutes).
 *
 * Deliberately NO per-model weekly-cap dots here: on mobile this bar shares its row with the
 * context indicator, and any extra dot pushes the Send button. Per-model caps are shown in the
 * settings account section instead (do not "re-add" them here).
 *
 * When a subscription window is exhausted while extra-usage credits are actively covering
 * overage, the bar alternates IN PLACE (no added width) between the subscription dots and the
 * credit standing — a maxed percentage alone would read as "blocked" when work is in fact
 * continuing on credits.
 *
 * Every face also says when its numbers were last checked, and while the Claude usage API is
 * stood down (or the value is older than the freshness bound) the whole bar fades — the numbers
 * stay, marked as possibly stale (RU-06.2 v2 #26, owner answer Q62 ⓑ: same size and placement).
 * Hover shows it as the native tooltip; a tap opens the same lines in a small bubble, since
 * touch screens have no hover.
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { isCreditDepleted } from '@hammoc/shared';
import type { SubscriptionRateLimit, CodexRateLimitSnapshot, CodexRateLimitWindow } from '@hammoc/shared';
import { formatMinorCurrency, formatDate, formatTime } from '../utils/formatters';
import { useChatStore } from '../stores/chatStore';
import { useClaudeUsageFreshness } from '../hooks/useClaudeUsageFreshness';

type Translate = (key: string, opts?: Record<string, unknown>) => string;

interface UsageStatusBarProps {
  rateLimit?: SubscriptionRateLimit | null;
}

/** How long each face (subscription ↔ credit) stays visible while alternating. */
const ALTERNATE_INTERVAL_MS = 4000;

/**
 * "Exhausted" must match what the user reads: the dots render percent with toFixed(0), so a
 * window counts as exhausted exactly when it DISPLAYS as 100% — expressed as the same rounding,
 * not a separate threshold constant that could drift from the display rule.
 */
const displaysAsExhausted = (utilization: number): boolean => Math.round(utilization * 100) >= 100;

function getGlowDotClasses(utilization: number): string {
  if (utilization >= 0.8) return 'bg-red-500 shadow-[0_0_6px_rgba(239,68,68,0.53)] animate-pulse';
  if (utilization >= 0.5) return 'bg-yellow-500 shadow-[0_0_6px_rgba(234,179,8,0.53)]';
  return 'bg-green-500 shadow-[0_0_6px_rgba(34,197,94,0.53)]';
}

/**
 * Single presentational leaf for both faces. The subscription and credit faces swap in-place
 * every few seconds, so they must share one markup skeleton — a styling tweak applied to one
 * copy would make the bar visibly jump on each flip.
 */
function GlowFace({
  dotUtilization,
  label,
  text,
  tooltip,
  testId,
}: {
  dotUtilization: number;
  label: string;
  text: string;
  tooltip: string;
  testId?: string;
}) {
  return (
    <span className="inline-flex items-center gap-1" title={tooltip} data-testid={testId}>
      <span className={`w-2 h-2 rounded-full flex-shrink-0 ${getGlowDotClasses(dotUtilization)}`} />
      {/* Desktop: single line "5h 89%" / Mobile: stacked label over value */}
      <span className="hidden sm:inline! text-[11px] text-gray-500 dark:text-gray-300">{label} {text}</span>
      <span className="flex flex-col leading-none sm:hidden">
        <span className="text-[9px] font-medium text-gray-500 dark:text-gray-300">{label}</span>
        <span className="text-[9px] text-gray-500 dark:text-gray-400">{text}</span>
      </span>
    </span>
  );
}

/** One window's tooltip line ("5h: 40% (resets …)"). */
function windowLine(t: Translate, w: { label: string; utilization: number; reset: string | null }): string {
  const pct = (w.utilization * 100).toFixed(0);
  return w.reset
    ? t('usage.resetTooltip', { label: w.label, pct, reset: formatDate(w.reset, { month: 'short', day: 'numeric', weekday: 'short' }) + ' ' + formatTime(w.reset) })
    : t('usage.tooltip', { label: w.label, pct });
}

function GlowDot({ utilization, label, reset, freshnessLines }: {
  utilization: number;
  label: string;
  reset: string | null;
  freshnessLines: string[];
}) {
  const { t } = useTranslation('common');
  const pct = (utilization * 100).toFixed(0);
  const tooltip = [windowLine(t, { label, utilization, reset }), ...freshnessLines].join('\n');
  return <GlowFace dotUtilization={utilization} label={label} text={`${pct}%`} tooltip={tooltip} />;
}

/** "Last checked HH:MM" — and, when stale, why and until when (both engines' bars). */
function freshnessLinesOf(t: Translate, checkedAt: number | null, stale: boolean, retryMinutes: number | null): string[] {
  const lines: string[] = [];
  if (checkedAt !== null) {
    lines.push(t('usage.checkedAt', { time: formatTime(checkedAt, { hour: '2-digit', minute: '2-digit' }) }));
  }
  if (stale) lines.push(retryMinutes !== null ? t('usage.staleRetry', { minutes: retryMinutes }) : t('usage.stale'));
  return lines;
}

/** Widest the tap bubble grows, and the gap it keeps from the screen's left edge. */
const BUBBLE_MAX_PX = 256;
const BUBBLE_EDGE_PX = 8;

/**
 * The bar's frame for both engines: a tap toggles a small bubble repeating the tooltip lines
 * (touch screens show no `title`). The bubble floats above the row (absolute), so the row's
 * width and height never change; a tap elsewhere or Escape closes it.
 *
 * The fade is applied to the dots only, never to the frame: opacity flattens an element and all
 * its descendants into one translucent layer, so a bubble inside a faded frame would itself be
 * see-through exactly when it explains why the bar is faded (RU-06.2 v2 verify16 new-A). The
 * bar sits at the right end of the input row, so the bubble is pinned to the bar's right edge
 * and opens leftward, and on open its width is capped to the room left of that edge — on a
 * phone the row's right-hand buttons leave too little room for a bubble opening rightward.
 */
function UsageBarShell({
  testId,
  ariaLabel,
  dimmed,
  details,
  children,
}: {
  testId: string;
  ariaLabel: string;
  dimmed: boolean;
  details: string[];
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [bubbleMaxWidth, setBubbleMaxWidth] = useState(BUBBLE_MAX_PX);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div
      ref={rootRef}
      className="relative flex-shrink-0 select-none"
      role="status"
      aria-label={ariaLabel}
      data-testid={testId}
      data-stale={dimmed ? 'true' : undefined}
      onClick={() => {
        if (!open && rootRef.current) {
          // Room between the screen's left edge and the bar's right edge (0 = not laid out).
          const room = rootRef.current.getBoundingClientRect().right - BUBBLE_EDGE_PX;
          setBubbleMaxWidth(room > 0 ? Math.min(BUBBLE_MAX_PX, room) : BUBBLE_MAX_PX);
        }
        setOpen((v) => !v);
      }}
    >
      <div
        data-testid={`${testId}-faces`}
        className={`flex items-center gap-2 transition-opacity ${dimmed ? 'opacity-50' : ''}`}
      >
        {children}
      </div>
      {open && (
        <div
          role="tooltip"
          data-testid={`${testId}-details`}
          style={{ maxWidth: bubbleMaxWidth }}
          className="absolute bottom-full right-0 mb-2 z-50 w-max rounded-md border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-800 px-2.5 py-1.5 text-[11px] leading-snug text-gray-700 dark:text-gray-200 shadow-lg whitespace-pre-line wrap-anywhere"
        >
          {details.join('\n')}
        </div>
      )}
    </div>
  );
}

/**
 * Credit face of the alternating bar. The remaining balance is the figure that matters
 * ("how much runway is left?"), so it leads whenever the balance lookup succeeded; the
 * monthly cap percentage is only the fallback when no balance is available.
 */
function creditFace(
  t: Translate,
  credit: NonNullable<SubscriptionRateLimit['credit']>,
): { label: string; text: string; tooltip: string; dotUtilization: number } {
  const used = formatMinorCurrency(credit.usedMinor, credit.currency, credit.exponent);
  const label = t('usage.creditLabel');

  const utilization = credit.utilization ?? 0;
  const pct = (utilization * 100).toFixed(0);
  const hasCap = credit.limitMinor !== null;
  const limit = hasCap ? formatMinorCurrency(credit.limitMinor as number, credit.currency, credit.exponent) : null;

  let text: string;
  let tooltip: string;
  let dotUtilization: number;
  if (credit.balanceMinor !== undefined) {
    const balance = formatMinorCurrency(credit.balanceMinor, credit.currency, credit.exponent);
    text = balance;
    tooltip = t('usage.creditBalanceTooltip', { balance, used });
    // Dot semantics: depleted balance = red alarm; otherwise color by monthly-cap pressure.
    dotUtilization = isCreditDepleted(credit) ? 1 : utilization;
  } else if (hasCap) {
    text = `${pct}%`;
    tooltip = t('usage.creditTooltip', { used, limit, pct });
    dotUtilization = utilization;
  } else {
    text = used;
    tooltip = t('usage.creditTooltipNoLimit', { used });
    dotUtilization = utilization;
  }

  return { label, text, tooltip, dotUtilization };
}

function CreditGlow({ credit, freshnessLines }: {
  credit: NonNullable<SubscriptionRateLimit['credit']>;
  freshnessLines: string[];
}) {
  const { t } = useTranslation('common');
  const face = creditFace(t, credit);
  return (
    <GlowFace
      dotUtilization={face.dotUtilization}
      label={face.label}
      text={face.text}
      tooltip={[face.tooltip, ...freshnessLines].join('\n')}
      testId="usage-credit-glow"
    />
  );
}

export function UsageStatusBar({ rateLimit }: UsageStatusBarProps) {
  const { t } = useTranslation('common');

  // The bottom bar is width-constrained on mobile (the context indicator sits right beside it),
  // so it shows ONLY the subscription windows (5h/7d) — per-model weekly caps live in the
  // roomier settings account section, not here, where an extra dot would push the Send button.
  // This one list drives visibility, the subscription face, and the exhaustion trigger together.
  const windows: Array<{ label: string; utilization: number; reset: string | null }> = [];
  if (rateLimit?.fiveHour) windows.push({ label: '5h', utilization: rateLimit.fiveHour.utilization, reset: rateLimit.fiveHour.reset });
  if (rateLimit?.sevenDay) windows.push({ label: '7d', utilization: rateLimit.sevenDay.utilization, reset: rateLimit.sevenDay.reset });

  // Alternate only when the exhausted window is what users would otherwise misread as a hard
  // stop: some window displaying 100% AND extra usage actively enabled (disabled/out-of-credits
  // means nothing is covering overage — the plain maxed dots are then the honest display).
  const exhausted = windows.some((w) => displaysAsExhausted(w.utilization));
  const credit = rateLimit?.credit;
  const alternating = exhausted && credit?.enabled === true;

  const [showCredit, setShowCredit] = useState(false);
  useEffect(() => {
    if (!alternating) {
      setShowCredit(false);
      return;
    }
    const timer = setInterval(() => setShowCredit((v) => !v), ALTERNATE_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [alternating]);

  const { checkedAt, stale, retryMinutes } = useClaudeUsageFreshness();

  if (windows.length === 0) return null;

  const freshnessLines = freshnessLinesOf(t, checkedAt, stale, retryMinutes);
  // The bubble lists every window plus the credit standing when it is part of the bar, so a tap
  // tells the whole story whichever face happens to be showing.
  const details = [
    ...windows.map((w) => windowLine(t, w)),
    ...(alternating && credit ? [creditFace(t, credit).tooltip] : []),
    ...freshnessLines,
  ];

  return (
    <UsageBarShell
      testId="usage-status-bar"
      ariaLabel={stale ? t('usage.ariaLabelStale') : t('usage.ariaLabel')}
      dimmed={stale}
      details={details}
    >
      {alternating && showCredit && credit ? (
        <CreditGlow credit={credit} freshnessLines={freshnessLines} />
      ) : (
        windows.map((w) => (
          <GlowDot key={w.label} utilization={w.utilization} label={w.label} reset={w.reset} freshnessLines={freshnessLines} />
        ))
      )}
    </UsageBarShell>
  );
}

/**
 * Codex face of the always-on usage surface (Story 44.5) — the engine-symmetric
 * sibling of UsageStatusBar, reusing the SAME GlowDot grammar (dot colors,
 * desktop/mobile layout, tooltip keys). Labels derive from windowMinutes
 * (300→"5h", 10080→"7d", any other duration shows its minutes — slot layout
 * varies by account state, so position never implies duration).
 *
 * Deliberately NO credit-alternation port: the codex subscription account
 * measures credits as `{hasCredits:false}` — the credit signal is a
 * Claude-only concept on this bar (SM Decision 4).
 *
 * Data: per-turn `codexRateLimit:update` pushes + the settings card's live
 * read, through one store slice. Renders nothing until data exists — the same
 * grammar as the Claude bar's empty-windows null (no auto-read on session
 * entry; the first turn is the natural seed).
 *
 * Says when its numbers arrived (a Codex value is a live read, so arrival is the check) but never
 * fades: Codex has no usage poller and so no stand-down — a long gap between turns is no sign the
 * numbers are wrong (RU-06.2 v2 #26).
 */
export function CodexUsageStatusBar({ rateLimit }: { rateLimit?: CodexRateLimitSnapshot | null }) {
  const { t } = useTranslation('common');

  const windows: Array<{ label: string; utilization: number; reset: string | null }> = [];
  const pushWindow = (w: CodexRateLimitWindow | undefined) => {
    if (!w) return;
    const label =
      w.windowMinutes === 300
        ? '5h'
        : w.windowMinutes === 10080
        ? '7d'
        : typeof w.windowMinutes === 'number'
        ? `${w.windowMinutes}m`
        : '?';
    windows.push({
      label,
      utilization: w.usedPercent / 100,
      reset: typeof w.resetsAt === 'number' ? new Date(w.resetsAt * 1000).toISOString() : null,
    });
  };
  pushWindow(rateLimit?.primary);
  pushWindow(rateLimit?.secondary);

  const receivedAt = useChatStore((s) => s.codexRateLimitReceivedAt);

  if (windows.length === 0) return null;

  const freshnessLines = freshnessLinesOf(t, receivedAt, false, null);

  return (
    <UsageBarShell
      testId="codex-usage-status-bar"
      ariaLabel={t('usage.ariaLabel')}
      dimmed={false}
      details={[...windows.map((w) => windowLine(t, w)), ...freshnessLines]}
    >
      {windows.map((w, i) => (
        <GlowDot key={`${w.label}-${i}`} utilization={w.utilization} label={w.label} reset={w.reset} freshnessLines={freshnessLines} />
      ))}
    </UsageBarShell>
  );
}
