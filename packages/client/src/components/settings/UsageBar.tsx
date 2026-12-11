import { formatDateTime } from '../../utils/formatters';
/**
 * UsageBar — labeled utilization bar with threshold colors + reset timestamp.
 *
 * Extracted verbatim from AccountSettingsSection (Story 44.5 Task 4.2) so the
 * Codex account card renders usage with the SAME visual grammar as the Claude
 * card (AC2 "대칭 위치·문법" — one component is the proof). Thresholds match
 * UsageStatusBar's glow-dot colors (0.8 red / 0.5 yellow / green).
 */
export function UsageBar({
  label,
  utilization,
  reset,
  resetLabel,
  detail,
  labelClassName = 'text-gray-700 dark:text-gray-200 font-medium',
}: {
  label: string;
  utilization: number;
  reset: string | null;
  resetLabel: string;
  /** Extra line under the bar (e.g. credit money amounts). */
  detail?: string;
  /** Override for the label span (e.g. the credit row shows a currency AMOUNT as the label,
   *  which must match the sibling value rows' size and tabular alignment). */
  labelClassName?: string;
}) {
  const pct = Math.min(100, Math.max(0, utilization * 100));
  const barColor =
    utilization >= 0.8
      ? 'bg-red-500'
      : utilization >= 0.5
      ? 'bg-yellow-500'
      : 'bg-green-500';
  const resetText = reset ? formatDateTime(reset) : null;

  return (
    <div>
      <div className="flex justify-between items-baseline gap-2 text-xs mb-1">
        {/* min-w-0 + truncate: the label can be a raw currency amount (credit row) — a long
            localized rendering must ellipsize in the narrow mobile accordion, not wrap the
            percent onto the next line. */}
        <span className={`min-w-0 truncate ${labelClassName}`}>{label}</span>
        <span className="shrink-0 text-gray-500 dark:text-gray-400 tabular-nums">{pct.toFixed(0)}%</span>
      </div>
      <div className="h-2 rounded-full bg-gray-200 dark:bg-surface-raised overflow-hidden">
        <div
          className={`h-full ${barColor} transition-all duration-300`}
          style={{ width: `${pct}%` }}
        />
      </div>
      {detail && (
        <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400 tabular-nums">{detail}</p>
      )}
      {resetText && (
        <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
          {resetLabel}{resetText}
        </p>
      )}
    </div>
  );
}
