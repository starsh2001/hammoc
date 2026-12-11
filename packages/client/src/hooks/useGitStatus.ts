/**
 * useGitStatus - Git status auto-polling hook
 * [Source: Story 16.3 - Task 3]
 */

import { useEffect, useCallback, useMemo } from 'react';
import type { GitStatusResponse } from '@hammoc/shared';
import { useGitStore } from '../stores/gitStore';

const POLL_INTERVAL = 30_000; // 30 seconds

interface UseGitStatusReturn {
  status: GitStatusResponse | null;
  isLoading: boolean;
  refresh: () => Promise<void>;
  changedFileCount: number;
}

export function useGitStatus(projectSlug: string | undefined): UseGitStatusReturn {
  const status = useGitStore((s) => s.status);
  const isLoading = useGitStore((s) => s.isLoading);
  const fetchStatus = useGitStore((s) => s.fetchStatus);

  const refresh = useCallback(async () => {
    if (projectSlug) {
      await fetchStatus(projectSlug);
    }
  }, [projectSlug, fetchStatus]);

  // Fetch on mount and auto-poll; clear stale data on project switch
  useEffect(() => {
    if (!projectSlug) return;

    // Clears the previous project's data (and drops its in-flight responses) only when the
    // project actually changed — the store is shared by the Git tab, the quick Git panel and
    // the chat badge, so one of them mounting must not wipe another's state or a running write.
    useGitStore.getState().setProject(projectSlug);

    fetchStatus(projectSlug);
    const intervalId = setInterval(() => {
      fetchStatus(projectSlug);
    }, POLL_INTERVAL);

    return () => clearInterval(intervalId);
  }, [projectSlug, fetchStatus]);

  const changedFileCount = useMemo(() => {
    if (!status) return 0;
    return (
      (status.staged?.length ?? 0) +
      (status.unstaged?.length ?? 0) +
      (status.untracked?.length ?? 0)
    );
  }, [status]);

  return { status, isLoading, refresh, changedFileCount };
}
