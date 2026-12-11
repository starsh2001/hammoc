/**
 * Execution position (2026-10) — the instance's current source with the
 * statement whose api call went out last highlighted (one per live path:
 * main and each running parallel branch), and every loop around it showing
 * its iteration on its header line — `2/5` when the loop's length is known,
 * `#2` otherwise. Follows the highlighted line as it moves.
 */

import { useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Pause, Play, Repeat } from 'lucide-react';
import type { RunnerExecSite, RunnerInstanceState } from '@hammoc/shared';
import { runnerStateTone } from './runnerUi';

const ACTIVE_ROW: Partial<Record<RunnerInstanceState, string>> = {
  running: 'bg-blue-100 dark:bg-blue-900/40',
  'awaiting-children': 'bg-indigo-100 dark:bg-indigo-900/40',
  paused: 'bg-amber-100 dark:bg-amber-900/40',
  'error-paused': 'bg-red-100 dark:bg-red-900/40',
};

interface Props {
  source: string;
  sites: RunnerExecSite[];
  state: RunnerInstanceState;
  /** The instance's `stateReason` — a stop its conversation made is
   * highlighted as a hold, not as an error (RU-15.2 v2). */
  reason?: string;
}

export function RunnerExecutionView({ source, sites, state, reason }: Props) {
  const { t } = useTranslation('common');
  const lines = useMemo(() => source.split(/\r?\n/), [source]);
  const containerRef = useRef<HTMLDivElement>(null);

  const { active, heads, loops } = useMemo(() => {
    const activeLines = new Set<number>();
    const headLines = new Set<number>();
    // Header line → the distinct iterations shown there (parallel branches
    // running the same loop can be on different ones).
    const loopBadges = new Map<number, string[]>();
    for (const site of sites) {
      headLines.add(site.line);
      for (let n = site.line; n <= site.endLine; n++) activeLines.add(n);
      for (const loop of site.loops) {
        const label = loop.total !== undefined ? `${loop.count}/${loop.total}` : `#${loop.count}`;
        const list = loopBadges.get(loop.line) ?? [];
        if (!list.includes(label)) list.push(label);
        loopBadges.set(loop.line, list);
      }
    }
    return { active: activeLines, heads: headLines, loops: loopBadges };
  }, [sites]);

  // Scroll the box (never the page) to the first highlighted line whenever it
  // moves — a refetch that finds the script on the same line leaves the
  // user's own scrolling alone.
  const focusLine = sites[0]?.line;
  useEffect(() => {
    const box = containerRef.current;
    if (!box || focusLine === undefined) return;
    const row = box.querySelector<HTMLElement>(`[data-line="${focusLine}"]`);
    if (row) box.scrollTop = Math.max(0, row.offsetTop - box.clientHeight / 3);
  }, [focusLine]);

  const activeRow = ACTIVE_ROW[runnerStateTone(state, reason)] ?? 'bg-gray-100 dark:bg-surface-subtle';
  const stopped = state === 'paused' || state === 'error-paused';
  const PositionIcon = stopped ? Pause : Play;

  return (
    <div
      ref={containerRef}
      className="relative max-h-80 overflow-auto rounded border border-gray-300 dark:border-surface-line bg-white dark:bg-surface-page font-mono text-xs"
      data-testid="runner-exec-view"
    >
      <div className="min-w-max py-1">
        {lines.map((text, i) => {
          const n = i + 1;
          const isActive = active.has(n);
          const badges = loops.get(n);
          return (
            <div
              key={n}
              data-line={n}
              data-active={isActive || undefined}
              className={`flex items-center pr-3 ${isActive ? activeRow : ''}`}
            >
              <span className="w-4 flex-shrink-0 flex justify-center text-blue-600 dark:text-blue-300">
                {heads.has(n) && (
                  <PositionIcon
                    className="w-2.5 h-2.5 fill-current"
                    aria-label={t(stopped ? 'runnerHub.exec.paused' : 'runnerHub.exec.current')}
                  />
                )}
              </span>
              <span className="w-8 flex-shrink-0 pr-2 text-right text-gray-400 dark:text-gray-500 select-none">
                {n}
              </span>
              <span className="whitespace-pre text-gray-800 dark:text-gray-200">{text || ' '}</span>
              {badges && (
                // Pinned to the box's visible right edge when the header line
                // runs past it (a phone) — an iteration must never need a
                // sideways scroll to be seen.
                <span className="sticky right-0 ml-3 flex gap-1 pl-1 rounded bg-white dark:bg-surface-page">
                  {badges.map((label) => (
                    <span
                      key={label}
                      className="inline-flex items-center gap-1 px-1.5 rounded bg-blue-500/15 text-blue-700 dark:text-blue-300 font-sans font-medium"
                      aria-label={t('runnerHub.exec.iteration', { label })}
                      data-testid="runner-exec-loop"
                    >
                      <Repeat className="w-3 h-3" aria-hidden="true" />
                      {label}
                    </span>
                  ))}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
