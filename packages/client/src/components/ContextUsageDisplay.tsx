/**
 * ContextUsageDisplay Component
 * Displays context window usage with circular donut chart, color thresholds, and tooltip
 * [Source: Story 5.6 - Task 7]
 */

import { useTranslation } from 'react-i18next';
import {
  CONTEXT_USAGE_THRESHOLDS,
  CONTEXT_TOKEN_RESERVES,
  CODEX_BASELINE_TOKENS,
  getEffectiveContextLimit,
  getCodexEffectiveContextLimit,
  getContextRingPercent,
} from '@hammoc/shared';
import type { ChatUsage } from '@hammoc/shared';
import { useChatStore } from '../stores/chatStore';
import { formatNumber } from '../utils/formatters';

interface ContextUsageDisplayProps {
  contextUsage: ChatUsage | null;
  onNewSession?: () => void;
  /** Trigger manual context compaction */
  onCompact?: () => void;
  /** Disable click actions */
  disabled?: boolean;
}

function getStrokeColor(percent: number): string {
  if (percent > CONTEXT_USAGE_THRESHOLDS.DANGER) return '#ef4444';   // red-500
  if (percent >= CONTEXT_USAGE_THRESHOLDS.WARNING) return '#eab308'; // yellow-500
  return '#22c55e'; // green-500
}

// SVG donut chart constants
const SIZE = 28;
const STROKE_WIDTH = 3;
const RADIUS = (SIZE - STROKE_WIDTH) / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export function ContextUsageDisplay({ contextUsage, onNewSession, onCompact, disabled }: ContextUsageDisplayProps) {
  const { t } = useTranslation('common');
  // Provider decides the FORMULA: Claude divides input-side tokens by the
  // reserve-adjusted window (Claude Code's used_percentage); Codex mirrors its
  // own TUI math (last-call total incl. output, 12K baseline off both sides).
  const isCodex = useChatStore((s) => s.currentSessionProvider) === 'codex';
  const hasData = contextUsage && contextUsage.contextWindow > 0;

  // Don't render until we have actual usage data (prevents misleading 0% display)
  if (!hasData) {
    return null;
  }

  // Calculate total input tokens including cache (SDK's inputTokens only includes uncached tokens)
  const totalInputTokens = contextUsage.inputTokens + contextUsage.cacheCreationInputTokens + contextUsage.cacheReadInputTokens;
  const usagePercent = getContextRingPercent(contextUsage, isCodex ? 'codex' : 'claude');
  // Tooltip used/limit pair on the SAME basis as the percentage, so the ratio
  // the user reads matches the ring number.
  const effectiveLimit = isCodex
    ? getCodexEffectiveContextLimit(contextUsage.contextWindow)
    : getEffectiveContextLimit(contextUsage.contextWindow);
  const usedForDisplay = isCodex
    ? Math.max(0, totalInputTokens + contextUsage.outputTokens - CODEX_BASELINE_TOKENS)
    : totalInputTokens;

  const isCritical = usagePercent > CONTEXT_USAGE_THRESHOLDS.CRITICAL;
  const strokeColor = getStrokeColor(usagePercent);
  const dashOffset = CIRCUMFERENCE - (Math.min(usagePercent, 100) / 100) * CIRCUMFERENCE;

  const handleClick = () => {
    if (isCritical && onNewSession) {
      onNewSession();
    } else if (onCompact) {
      onCompact();
    }
  };

  // Mid-turn estimate state: the split buckets are unknown (folded into the
  // total), so show "estimating" instead of misleading 0s. The total stays real.
  const splitValue = (n: number) =>
    contextUsage.estimatedSplit ? t('contextUsage.estimating') : formatNumber(n);

  const tooltipText = [
    // Only promise a click action when the matching handler is actually wired.
    ...(isCritical
      ? [t('contextUsage.criticalWarning', { percent: usagePercent }), ...(onNewSession ? [t('contextUsage.clickNewSession')] : []), '---']
      : onCompact ? [t('contextUsage.clickCompaction')] : []),
    t('contextUsage.contextTokens', { used: formatNumber(usedForDisplay), limit: formatNumber(effectiveLimit), percent: usagePercent }),
    isCodex
      ? t('contextUsage.contextWindowCodex', { window: formatNumber(contextUsage.contextWindow), baseline: formatNumber(CODEX_BASELINE_TOKENS) })
      : t('contextUsage.contextWindow', { window: formatNumber(contextUsage.contextWindow), reserve: formatNumber(CONTEXT_TOKEN_RESERVES.OUTPUT_TOKEN_RESERVE), buffer: formatNumber(CONTEXT_TOKEN_RESERVES.SAFETY_BUFFER) }),
    t('contextUsage.newTokens', { value: splitValue(contextUsage.inputTokens) }),
    t('contextUsage.cacheCreation', { value: splitValue(contextUsage.cacheCreationInputTokens) }),
    t('contextUsage.cacheRead', { value: splitValue(contextUsage.cacheReadInputTokens) }),
    t('contextUsage.outputTokens', { value: splitValue(contextUsage.outputTokens) }),
    // A usage that does not know the cost (re-entry seed — the transcript records
    // none) says so instead of claiming $0 (RU-09.1.2 v2 #50).
    t('contextUsage.cost', { cost: contextUsage.costUnknown ? '—' : `$${contextUsage.totalCostUSD.toFixed(4)}` }),
    // The "values are estimated mid-tool" note only applies while the shown
    // usage IS a mid-turn estimate; an exact report clears the flag, so an
    // exact usage must not be labelled as possibly estimated (RU-03.2.1 v2 #48).
    ...(contextUsage.estimatedSplit ? ['---', t('contextUsage.estimateNote')] : []),
  ].join('\n');

  return (
    <button
      type="button"
      role="status"
      aria-label={t('contextUsage.ariaLabel', { percent: usagePercent })}
      title={tooltipText}
      disabled={disabled}
      className={`flex items-center gap-2 flex-shrink-0 transition-opacity ${disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:opacity-80'}`}
      onClick={disabled ? undefined : handleClick}
      data-testid="context-usage-display"
    >
      <svg
        width={SIZE}
        height={SIZE}
        viewBox={`0 0 ${SIZE} ${SIZE}`}
        className="flex-shrink-0"
        data-testid="context-usage-ring"
      >
        {/* Background ring */}
        <circle
          cx={SIZE / 2}
          cy={SIZE / 2}
          r={RADIUS}
          fill="none"
          stroke="currentColor"
          strokeWidth={STROKE_WIDTH}
          className="text-gray-200 dark:text-gray-600"
        />
        {/* Progress ring */}
        <circle
          cx={SIZE / 2}
          cy={SIZE / 2}
          r={RADIUS}
          fill="none"
          stroke={strokeColor}
          strokeWidth={STROKE_WIDTH}
          strokeLinecap="round"
          strokeDasharray={CIRCUMFERENCE}
          strokeDashoffset={dashOffset}
          transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
          className="transition-all duration-300"
          data-testid="context-usage-progress"
        />
        {/* Center percentage text */}
        <text
          x={SIZE / 2}
          y={SIZE / 2 - 1}
          textAnchor="middle"
          dominantBaseline="central"
          fontSize="8"
          fontWeight="600"
          className="fill-gray-600 dark:fill-gray-300"
        >
          {usagePercent}
        </text>
      </svg>
    </button>
  );
}
