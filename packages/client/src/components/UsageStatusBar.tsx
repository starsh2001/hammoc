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
 */

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isCreditDepleted } from '@hammoc/shared';
import type { SubscriptionRateLimit } from '@hammoc/shared';
import { formatMinorCurrency } from '../utils/formatters';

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
      <span className="hidden sm:inline text-[11px] text-gray-500 dark:text-gray-300">{label} {text}</span>
      <span className="flex flex-col leading-none sm:hidden">
        <span className="text-[9px] font-medium text-gray-500 dark:text-gray-300">{label}</span>
        <span className="text-[9px] text-gray-500 dark:text-gray-400">{text}</span>
      </span>
    </span>
  );
}

function GlowDot({ utilization, label, reset }: { utilization: number; label: string; reset?: string | null }) {
  const { t } = useTranslation('common');
  const pct = (utilization * 100).toFixed(0);
  const tooltip = reset
    ? t('usage.resetTooltip', { label, pct, reset: new Date(reset).toLocaleDateString(undefined, { month: 'short', day: 'numeric', weekday: 'short' }) + ' ' + new Date(reset).toLocaleTimeString() })
    : t('usage.tooltip', { label, pct });
  return <GlowFace dotUtilization={utilization} label={label} text={`${pct}%`} tooltip={tooltip} />;
}

/**
 * Credit face of the alternating bar. The remaining balance is the figure that matters
 * ("how much runway is left?"), so it leads whenever the balance lookup succeeded; the
 * monthly cap percentage is only the fallback when no balance is available.
 */
function CreditGlow({ credit }: { credit: NonNullable<SubscriptionRateLimit['credit']> }) {
  const { t } = useTranslation('common');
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

  return <GlowFace dotUtilization={dotUtilization} label={label} text={text} tooltip={tooltip} testId="usage-credit-glow" />;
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

  if (windows.length === 0) return null;

  return (
    <div
      className="flex items-center gap-2 flex-shrink-0 select-none"
      role="status"
      aria-label={t('usage.ariaLabel')}
      data-testid="usage-status-bar"
    >
      {alternating && showCredit && credit ? (
        <CreditGlow credit={credit} />
      ) : (
        windows.map((w) => (
          <GlowDot key={w.label} utilization={w.utilization} label={w.label} reset={w.reset} />
        ))
      )}
    </div>
  );
}
