/**
 * Story 31.3 (Task C.2): MCP call timeline — recent calls in time order with
 * session / server / tool / duration / success labels. Presentational.
 */

import { useTranslation } from 'react-i18next';
import { Clock, Check, X, CircleDashed } from 'lucide-react';
import type { McpCallRecord } from '@hammoc/shared';
import { formatDateTime, formatTime } from '../../../../utils/formatters';

interface McpCallTimelineProps {
  timeline: McpCallRecord[];
  /** The call log read failed — no "no calls" state is claimed (RU-11.3 v2 #17). */
  error?: string;
  /** A server / tool filter is on — an empty list says the filter matched nothing (RU-11.3 v2 #27). */
  filtered?: boolean;
}

function shortSession(id: string): string {
  return id ? id.slice(0, 8) : '—';
}

/**
 * The period runs up to 90 days, so a call from another day shows its date too —
 * a bare time read as today's (RU-11.3 v2 #28).
 */
function callTime(startedAt: number): string {
  const sameDay = new Date(startedAt).toDateString() === new Date().toDateString();
  return sameDay ? formatTime(startedAt) : formatDateTime(startedAt, { dateStyle: 'short', timeStyle: 'medium' });
}

export function McpCallTimeline({ timeline, error, filtered }: McpCallTimelineProps) {
  const { t } = useTranslation('settings');

  return (
    <section data-testid="observability-mcp-timeline">
      <div className="mb-2 flex items-center gap-2">
        <Clock size={15} className="text-gray-500 dark:text-gray-400" />
        <h4 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('harness.observability.timeline.title')}</h4>
      </div>

      {error ? (
        <p role="alert" className="rounded border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-900/20 px-3 py-4 text-center text-xs text-red-800 dark:text-red-300 break-words" data-testid="observability-timeline-error">
          {t('harness.observability.common.loadFailed', { message: error })}
        </p>
      ) : timeline.length === 0 ? (
        <p className="rounded border border-dashed border-gray-300 dark:border-gray-700 px-3 py-4 text-center text-xs text-gray-500 dark:text-gray-400" data-testid="observability-timeline-empty">
          {filtered ? t('harness.observability.timeline.emptyFiltered') : t('harness.observability.timeline.empty')}
        </p>
      ) : (
        <ul className="max-h-80 space-y-1 overflow-y-auto" data-testid="observability-timeline-rows">
          {timeline.map((r) => {
            const orphan = r.success === null;
            return (
              <li
                key={`${r.id}-${r.startedAt}`}
                className="flex items-center gap-2 rounded border border-gray-200 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/40 px-2 py-1 text-xs"
                data-testid="observability-timeline-row"
              >
                {orphan ? (
                  <CircleDashed size={13} className="shrink-0 text-amber-600 dark:text-amber-400" aria-label={t('harness.observability.timeline.orphan')} />
                ) : r.success ? (
                  <Check size={13} className="shrink-0 text-green-600 dark:text-green-400" aria-label={t('harness.observability.timeline.success')} />
                ) : (
                  <X size={13} className="shrink-0 text-red-600 dark:text-red-400" aria-label={t('harness.observability.timeline.failure')} />
                )}
                <span
                  className="shrink-0 tabular-nums text-gray-500 dark:text-gray-400"
                  title={formatDateTime(r.startedAt)}
                  data-testid="observability-timeline-time"
                >
                  {callTime(r.startedAt)}
                </span>
                {r.serverName && (
                  <span className="min-w-0 max-w-[40%] truncate rounded bg-indigo-100 dark:bg-indigo-900/60 px-1 py-0.5 text-[10px] text-indigo-800 dark:text-indigo-300">{r.serverName}</span>
                )}
                <span className="min-w-0 flex-1 truncate text-gray-800 dark:text-gray-200" title={r.toolName}>{r.toolName}</span>
                <span className="shrink-0 tabular-nums text-gray-500 dark:text-gray-400">
                  {r.durationMs === null ? t('harness.observability.timeline.noDuration') : t('harness.observability.timeline.durationMs', { ms: r.durationMs })}
                </span>
                <span className="shrink-0 font-mono text-[10px] text-gray-600 dark:text-gray-400" title={r.sessionId}>{shortSession(r.sessionId)}</span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
