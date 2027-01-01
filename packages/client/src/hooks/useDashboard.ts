/**
 * useDashboard - WebSocket integration hook for dashboard status
 * [Source: Story 20.3 - Task 4]
 */

import { useEffect, useMemo, useCallback } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { DashboardProjectStatus, DashboardStatusChangeEvent } from '@hammoc/shared';
import { getSocket } from '../services/socket';
import { useDashboardStore } from '../stores/dashboardStore';

/**
 * Story 66.4 (AC 3, SM decision 3): what a project card's status line says.
 * `confirmed` — its numbers (read, or changed live, since the list started listening).
 * Not confirmed: `checking` — a read is out or coming (on opening, on every reconnect);
 * `failed` — the last read failed (or answered with a stored copy) and none comes by itself;
 * `unknown` — the last read answered without this project (its line shows nothing).
 */
export type ProjectStatusCheck = 'confirmed' | 'checking' | 'failed' | 'unknown';

export interface UseDashboardReturn {
  projectStatuses: Map<string, DashboardProjectStatus>;
  totals: { totalSessions: number; activeSessions: number; runnersRunning: number; terminals: number };
  isLoading: boolean;
  getProjectStatus: (projectSlug: string) => DashboardProjectStatus | undefined;
  /** Whether the card's numbers are confirmed — and if not, why not. Held numbers show only when confirmed. */
  projectStatusCheck: (projectSlug: string) => ProjectStatusCheck;
}

export function useDashboard(): UseDashboardReturn {
  const { projectStatuses, confirmedSlugs, isLoading, readState } = useDashboardStore(
    useShallow((s) => ({
      projectStatuses: s.projectStatuses,
      confirmedSlugs: s.confirmedSlugs,
      isLoading: s.isLoading,
      readState: s.readState,
    }))
  );

  useEffect(() => {
    const socket = getSocket();
    const { subscribe, unsubscribe, fetchStatus, updateProjectStatus, markUnconfirmed } =
      useDashboardStore.getState();

    const onStatusChange = (event: DashboardStatusChangeEvent) => {
      updateProjectStatus(event);
    };

    // Live changes are applied only while this hook listens, so rows held from an
    // earlier visit — or from before a disconnect — are unconfirmed until re-read.
    markUnconfirmed();

    // The store joins (and re-joins on reconnect) the room; a reconnect also refetches.
    subscribe();
    if (socket.connected) fetchStatus();
    socket.on('connect', fetchStatus);
    socket.on('disconnect', markUnconfirmed);
    socket.on('dashboard:status-change', onStatusChange);

    return () => {
      unsubscribe();
      socket.off('dashboard:status-change', onStatusChange);
      socket.off('connect', fetchStatus);
      socket.off('disconnect', markUnconfirmed);
    };
  }, []);

  // Reactive totals — recomputed only when projectStatuses changes
  const totals = useMemo(() => {
    let totalSessions = 0;
    let activeSessions = 0;
    let runnersRunning = 0;
    let terminals = 0;
    for (const status of projectStatuses.values()) {
      totalSessions += status.totalSessionCount;
      activeSessions += status.activeSessionCount;
      runnersRunning += status.runnerRunningCount ?? 0;
      terminals += status.terminalCount;
    }
    return { totalSessions, activeSessions, runnersRunning, terminals };
  }, [projectStatuses]);

  const getProjectStatus = useCallback(
    (projectSlug: string) => projectStatuses.get(projectSlug),
    [projectStatuses]
  );

  const projectStatusCheck = useCallback(
    (projectSlug: string): ProjectStatusCheck => {
      if (confirmedSlugs.has(projectSlug)) return 'confirmed';
      if (readState === 'reading' || readState === 'due') return 'checking';
      return readState === 'failed' ? 'failed' : 'unknown';
    },
    [readState, confirmedSlugs]
  );

  return {
    projectStatuses,
    totals,
    isLoading,
    getProjectStatus,
    projectStatusCheck,
  };
}
