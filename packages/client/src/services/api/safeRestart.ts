/**
 * Story BS-53: the safe restart — GET reads the plan, POST starts one; cancel / now / stop-turn
 * steer it; activity counts what an immediate restart would cut. Every change also arrives as the `server:safe-restart` socket push.
 */

import { api } from './client.js';
import type { SafeRestartActivity, SafeRestartStartRequest, SafeRestartStatus } from '@hammoc/shared';

export const safeRestartApi = {
  getStatus: () => api.get<SafeRestartStatus>('/server/safe-restart'),
  /** What an immediate restart would cut now — for its confirmation. */
  activity: () => api.get<SafeRestartActivity>('/server/safe-restart/activity'),
  start: (body: SafeRestartStartRequest) => api.post<SafeRestartStatus>('/server/safe-restart', body),
  cancel: () => api.post<SafeRestartStatus>('/server/safe-restart/cancel'),
  restartNow: () => api.post<SafeRestartStatus>('/server/safe-restart/now'),
  stopTurn: (sessionId: string) => api.post<SafeRestartStatus>('/server/safe-restart/stop-turn', { sessionId }),
};
