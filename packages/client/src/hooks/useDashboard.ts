/**
 * useDashboard - WebSocket integration hook for dashboard status
 * [Source: Story 20.3 - Task 4]
 */

import { useEffect, useMemo, useCallback } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { DashboardProjectStatus, DashboardStatusChangeEvent } from '@hammoc/shared';
import { getSocket } from '../services/socket';
import { useDashboardStore } from '../stores/dashboardStore';

export interface UseDashboardReturn {
  projectStatuses: Map<string, DashboardProjectStatus>;
  totals: { totalSessions: number; activeSessions: number; runnersRunning: number; terminals: number };
  isLoading: boolean;
  getProjectStatus: (projectSlug: string) => DashboardProjectStatus | undefined;
  /** The row is being read and the one held (if any) may be stale — show loading, not it. */
  isProjectStatusLoading: (projectSlug: string) => boolean;
}

export function useDashboard(): UseDashboardReturn {
  const { projectStatuses, confirmedSlugs, isLoading } = useDashboardStore(
    useShallow((s) => ({
      projectStatuses: s.projectStatuses,
      confirmedSlugs: s.confirmedSlugs,
      isLoading: s.isLoading,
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

  const isProjectStatusLoading = useCallback(
    (projectSlug: string) => isLoading && !confirmedSlugs.has(projectSlug),
    [isLoading, confirmedSlugs]
  );

  return {
    projectStatuses,
    totals,
    isLoading,
    getProjectStatus,
    isProjectStatusLoading,
  };
}
