/**
 * Story 31.3 (Task C.1): MCP call aggregate chart — per server/tool call count
 * + average response time, with server / tool / session / period filters.
 *
 * Presentational: data + filter come from props (the panel wires the store).
 * Bars are Tailwind/CSS (no chart dependency — AC-B1.b constraint). Selectors
 * are namespaced `observability-mcp-*` for integration tests.
 */

import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { BarChart3 } from 'lucide-react';
import {
  OBSERVABILITY_DEFAULT_SINCE_DAYS,
  type McpCallAggregate,
  type McpCallFacet,
  type McpCallSession,
  type ObservabilityQuery,
} from '@hammoc/shared';
import { formatDateTime } from '../../../../utils/formatters';

interface McpCallChartProps {
  aggregates: McpCallAggregate[];
  /** The period's (server, tool) pairs before the server / tool filters — the choices. */
  facets: McpCallFacet[];
  /** The period's sessions before the session / server / tool filters, newest first — the session choices. */
  sessions?: McpCallSession[];
  filter: ObservabilityQuery;
  onFilterChange: (patch: Partial<ObservabilityQuery>) => void;
  loading?: boolean;
  /** The call log read failed — shown instead of the "no calls" state (RU-11.3 v2 #17). */
  error?: string;
}

const SINCE_OPTIONS = [7, 30, 90];
/** "Recent N conversations" choices (Story 31.3 AC-A2.a — RU-11.3 v2 #30). */
const RECENT_SESSION_OPTIONS = [5, 10, 20];

/**
 * A server, tool or single-session filter is on — an empty answer then says so,
 * not "nothing recorded". "Recent N" alone cannot empty a period that has calls.
 */
export function isMcpFilterActive(filter: ObservabilityQuery): boolean {
  return filter.server !== undefined || filter.tool !== undefined || filter.sessionId !== undefined;
}

/** One select carries both session filters: '' = all, `recent:N`, `session:<id>`. */
function sessionValue(filter: ObservabilityQuery): string {
  if (filter.sessionId !== undefined) return `session:${filter.sessionId}`;
  if (filter.recentSessions !== undefined) return `recent:${filter.recentSessions}`;
  return '';
}

/**
 * The "All …" choice of every filter that is on, in filter-row order — the
 * filtered empty state names exactly what to reset (RU-11.3 v2 verify9 신규-A).
 */
export function activeFilterResetKeys(filter: ObservabilityQuery): string[] {
  const keys: string[] = [];
  if (filter.server !== undefined) keys.push('harness.observability.mcp.filter.allServers');
  if (filter.tool !== undefined) keys.push('harness.observability.mcp.filter.allTools');
  if (filter.sessionId !== undefined) keys.push('harness.observability.mcp.filter.allSessions');
  return keys;
}

function sessionPatch(value: string): Partial<ObservabilityQuery> {
  if (value.startsWith('session:')) return { sessionId: value.slice('session:'.length), recentSessions: undefined };
  if (value.startsWith('recent:')) return { sessionId: undefined, recentSessions: Number(value.slice('recent:'.length)) };
  return { sessionId: undefined, recentSessions: undefined };
}

export function McpCallChart({ aggregates, facets, sessions = [], filter, onFilterChange, loading, error }: McpCallChartProps) {
  const { t, i18n } = useTranslation('settings');
  // No period chosen yet = the server's default period, so the select names what the list shows.
  const sinceDays = filter.sinceDays ?? OBSERVABILITY_DEFAULT_SINCE_DAYS;

  // Choices come from the unfiltered pairs, not the filtered answer — picking one
  // server must still offer the others (RU-11.3 v2 #27). Tools narrow to the
  // chosen server.
  const servers = useMemo(() => {
    const set = new Set<string>();
    for (const f of facets) if (f.serverName) set.add(f.serverName);
    if (filter.server) set.add(filter.server);
    return [...set].sort();
  }, [facets, filter.server]);

  const tools = useMemo(() => {
    const set = new Set<string>();
    for (const f of facets) if (!filter.server || f.serverName === filter.server) set.add(f.toolName);
    if (filter.tool) set.add(filter.tool);
    return [...set].sort();
  }, [facets, filter.server, filter.tool]);

  // A picked session stays a choice even when the new period has no calls from it.
  const sessionChoices = useMemo(() => {
    if (!filter.sessionId || sessions.some((s) => s.sessionId === filter.sessionId)) return sessions;
    return [...sessions, { sessionId: filter.sessionId, lastCallAt: 0, callCount: 0 }];
  }, [sessions, filter.sessionId]);

  const recentChoices = useMemo(() => {
    const set = new Set(RECENT_SESSION_OPTIONS);
    if (filter.recentSessions !== undefined) set.add(filter.recentSessions);
    return [...set].sort((a, b) => a - b);
  }, [filter.recentSessions]);

  const maxCount = useMemo(
    () => aggregates.reduce((m, a) => Math.max(m, a.count), 0) || 1,
    [aggregates],
  );

  return (
    <section data-testid="observability-mcp-chart">
      <div className="mb-2 flex items-center gap-2">
        <BarChart3 size={15} className="text-gray-500 dark:text-gray-400" />
        <h4 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('harness.observability.mcp.title')}</h4>
      </div>

      {/* Filters */}
      <div className="mb-3 flex flex-wrap items-center gap-2" data-testid="observability-mcp-filters">
        <select
          className="min-w-0 max-w-full rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 px-2 py-1 text-xs text-gray-800 dark:text-gray-200"
          value={filter.server ?? ''}
          onChange={(e) => onFilterChange({ server: e.target.value || undefined })}
          aria-label={t('harness.observability.mcp.filter.server')}
          data-testid="observability-mcp-filter-server"
        >
          <option value="">{t('harness.observability.mcp.filter.allServers')}</option>
          {servers.map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>

        <select
          className="min-w-0 max-w-full rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 px-2 py-1 text-xs text-gray-800 dark:text-gray-200"
          value={filter.tool ?? ''}
          onChange={(e) => onFilterChange({ tool: e.target.value || undefined })}
          aria-label={t('harness.observability.mcp.filter.tool')}
          data-testid="observability-mcp-filter-tool"
        >
          <option value="">{t('harness.observability.mcp.filter.allTools')}</option>
          {tools.map((tn) => (
            <option key={tn} value={tn}>{tn}</option>
          ))}
        </select>

        <select
          className="min-w-0 max-w-full rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 px-2 py-1 text-xs text-gray-800 dark:text-gray-200"
          value={sessionValue(filter)}
          onChange={(e) => onFilterChange(sessionPatch(e.target.value))}
          aria-label={t('harness.observability.mcp.filter.session')}
          data-testid="observability-mcp-filter-session"
        >
          <option value="">{t('harness.observability.mcp.filter.allSessions')}</option>
          {recentChoices.map((n) => (
            <option key={n} value={`recent:${n}`}>{t('harness.observability.mcp.filter.recentSessions', { count: n })}</option>
          ))}
          {sessionChoices.map((s) => (
            <option key={s.sessionId} value={`session:${s.sessionId}`} title={s.sessionId}>
              {[s.name ?? s.sessionId.slice(0, 8), s.lastCallAt ? formatDateTime(s.lastCallAt, { dateStyle: 'short', timeStyle: 'short' }) : '']
                .filter(Boolean)
                .join(' · ')}
            </option>
          ))}
        </select>

        <select
          className="min-w-0 max-w-full rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 px-2 py-1 text-xs text-gray-800 dark:text-gray-200"
          value={sinceDays}
          onChange={(e) => onFilterChange({ sinceDays: Number(e.target.value) })}
          aria-label={t('harness.observability.mcp.filter.sinceDays')}
          data-testid="observability-mcp-filter-since"
        >
          {SINCE_OPTIONS.map((d) => (
            <option key={d} value={d}>{t('harness.observability.mcp.filter.lastNDays', { days: d })}</option>
          ))}
        </select>
      </div>

      {loading ? (
        <p className="px-3 py-4 text-center text-xs text-gray-500 dark:text-gray-400">{t('harness.observability.common.loading')}</p>
      ) : error ? (
        <p role="alert" className="rounded border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-900/20 px-3 py-4 text-center text-xs text-red-800 dark:text-red-300 break-words" data-testid="observability-mcp-error">
          {t('harness.observability.common.loadFailed', { message: error })}
        </p>
      ) : aggregates.length === 0 ? (
        <p className="rounded border border-dashed border-gray-300 dark:border-gray-700 px-3 py-4 text-center text-xs text-gray-500 dark:text-gray-400" data-testid="observability-mcp-empty">
          {isMcpFilterActive(filter)
            ? t('harness.observability.mcp.emptyFiltered', {
                choices: new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(
                  activeFilterResetKeys(filter).map((key) => t('harness.observability.mcp.emptyFilteredChoice', { label: t(key) })),
                ),
              })
            : t('harness.observability.mcp.empty', { days: sinceDays })}
        </p>
      ) : (
        <ul className="space-y-1.5" data-testid="observability-mcp-rows">
          {aggregates.map((a) => (
            <li key={`${a.serverName ?? ''}/${a.toolName}`} className="text-xs" data-testid="observability-mcp-row">
              <div className="mb-0.5 flex items-center justify-between gap-2">
                <span className="min-w-0 flex-1 truncate text-gray-800 dark:text-gray-200" title={a.toolName}>
                  {a.serverName && (
                    <span className="mr-1 rounded bg-indigo-100 dark:bg-indigo-900/60 px-1 py-0.5 text-[10px] text-indigo-800 dark:text-indigo-300">{a.serverName}</span>
                  )}
                  <span>{a.toolName}</span>
                </span>
                <span className="shrink-0 tabular-nums text-gray-500 dark:text-gray-400">
                  {t('harness.observability.mcp.callCount', { count: a.count })} ·{' '}
                  {/* No measured duration (every call started, never returned) — not a 0ms average (RU-10.2.2 v2 #29). */}
                  {(a.orphanCount ?? 0) >= a.count
                    ? <span data-testid="observability-mcp-no-response">{t('harness.observability.mcp.noResponse')}</span>
                    : t('harness.observability.mcp.avgMs', { ms: a.avgDurationMs })}
                  {(a.orphanCount ?? 0) > 0 && (a.orphanCount ?? 0) < a.count && (
                    <span className="ml-1" data-testid="observability-mcp-orphan-count">
                      · {t('harness.observability.mcp.orphanCount', { count: a.orphanCount })}
                    </span>
                  )}
                  {a.errorCount > 0 && (
                    <span className="ml-1 text-red-600 dark:text-red-400" title={t('harness.observability.mcp.col.errors')}>
                      · {t('harness.observability.mcp.errorCount', { count: a.errorCount })}
                    </span>
                  )}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded bg-gray-200 dark:bg-gray-800">
                <div
                  className="h-full rounded bg-indigo-500"
                  style={{ width: `${Math.max(2, (a.count / maxCount) * 100)}%` }}
                  data-testid="observability-mcp-bar"
                />
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
