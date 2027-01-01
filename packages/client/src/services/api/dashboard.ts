/**
 * Dashboard API - Dashboard status endpoints
 * [Source: Story 20.3 - Task 1]
 */

import type { DashboardStatusResponse } from '@hammoc/shared';
import { api, type SourcedRead } from './client';

export const dashboardApi = {
  /**
   * Get aggregated dashboard status for all projects. `read` (Story 66.4): the answer's source —
   * a stored copy confirms no card. No copy fallback: a copy could confirm nothing anyway.
   */
  getStatus: (read?: Pick<SourcedRead<DashboardStatusResponse>, 'onSource'>) =>
    read
      ? api.getWithSource<DashboardStatusResponse>('/dashboard/status', { onSource: read.onSource })
      : api.get<DashboardStatusResponse>('/dashboard/status'),
};
