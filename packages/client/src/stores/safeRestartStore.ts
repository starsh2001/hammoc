/**
 * Story BS-53: the app-wide safe-restart feed — the plan behind the safe-restart banner on the
 * home, project-tab, chat and settings screens.
 *
 * One subscription for the whole app (App.tsx): the server pushes the whole plan on
 * `server:safe-restart` to every socket, and a (re)connect reads it again over REST. When the
 * plan reaches `restarting`, every tab watches the server go down and come back, then reloads —
 * so each tab runs the new build, not only the one that started the restart.
 */

import { create } from 'zustand';
import type { SafeRestartStatus } from '@hammoc/shared';
import { safeRestartApi } from '../services/api/safeRestart';
import { getSocket } from '../services/socket';
import i18n from '../i18n';

interface SafeRestartState {
  status: SafeRestartStatus | null;
  fetch: () => Promise<void>;
  apply: (status: SafeRestartStatus) => void;
  /** Start the feed (first read + socket events). Returns the cleanup. */
  subscribe: () => () => void;
}

/** Only the newest status may land — a read finishing after a push is stale. */
let fetchSeq = 0;
/** This tab already watches the restart through. */
let watchingRestart = false;

function watchRestart(): void {
  if (watchingRestart) return;
  watchingRestart = true;
  // The poll lives with the settings screen's restart; loaded only when a restart happens.
  void import('../components/settings/AdvancedSettingsSection').then(({ pollServerHealth }) => {
    pollServerHealth({
      successMessage: i18n.t('common:safeRestart.restarted'),
      onFailed: () => { watchingRestart = false; },
      onTimedOut: () => { /* the poll goes on — a late comeback still reloads */ },
    });
  }).catch(() => { watchingRestart = false; });
}

export const useSafeRestartStore = create<SafeRestartState>((set, get) => ({
  status: null,

  fetch: async () => {
    const seq = ++fetchSeq;
    try {
      const status = await safeRestartApi.getStatus();
      if (seq !== fetchSeq) return;
      get().apply(status);
    } catch {
      // Keep the last status.
    }
  },

  apply: (status) => {
    set({ status });
    if (status.phase === 'restarting') watchRestart();
  },

  subscribe: () => {
    const socket = getSocket();
    const onChange = (status: SafeRestartStatus) => {
      fetchSeq++; // a push is newer than any read still in flight
      get().apply(status);
    };
    const onConnect = () => {
      void get().fetch();
    };
    socket.on('server:safe-restart', onChange);
    socket.on('connect', onConnect);
    void get().fetch();
    return () => {
      socket.off('server:safe-restart', onChange);
      socket.off('connect', onConnect);
    };
  },
}));
