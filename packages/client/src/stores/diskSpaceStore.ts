/**
 * App-wide disk-space feed (2026-10-11) — the volumes below the warning
 * threshold, behind the disk-space banner on the home, project and chat
 * screens. A full disk silently drops conversation records, so this is how
 * the person hears about it before work starts failing.
 *
 * One subscription for the whole app (App.tsx): the server pushes the whole
 * status on `disk:space-change` to every socket, and a (re)connect reads it
 * again over REST — a push missed while disconnected is healed by that read.
 *
 * Closing the banner hides that one warning. Its key carries the volume, the
 * level and when the volume reached it, so a warning that gets worse (low →
 * critical) or comes back after clearing shows again. Closed keys live in
 * localStorage (shared by the tabs) and are dropped once their warning is gone.
 */

import { create } from 'zustand';
import type { DiskSpaceStatus, DiskSpaceVolume } from '@hammoc/shared';
import { diskSpaceApi } from '../services/api/diskSpace';
import { getSocket } from '../services/socket';

const DISMISSED_KEY = 'hammoc.diskSpaceDismissed';

/** One warning's identity: the volume, its level and when it got there. */
export function diskWarningKey(volume: DiskSpaceVolume): string {
  return `${volume.mount}@${volume.level}@${volume.since}`;
}

function readDismissed(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((key): key is string => typeof key === 'string') : [];
  } catch {
    return [];
  }
}

function writeDismissed(keys: string[]): void {
  try {
    localStorage.setItem(DISMISSED_KEY, JSON.stringify(keys));
  } catch {
    // Unsaved, the warning still stays closed in this tab until the next reload.
  }
}

interface DiskSpaceState {
  status: DiskSpaceStatus | null;
  dismissed: string[];
  fetch: () => Promise<void>;
  /** Take a status — a read's or a push's. */
  apply: (status: DiskSpaceStatus) => void;
  /** Close these warnings. */
  dismiss: (volumes: DiskSpaceVolume[]) => void;
  /** Start the feed (first read + socket events). Returns the cleanup. */
  subscribe: () => () => void;
}

/** Only the newest status may land — a read finishing after a push is stale. */
let fetchSeq = 0;

export const useDiskSpaceStore = create<DiskSpaceState>((set, get) => ({
  status: null,
  dismissed: readDismissed(),

  fetch: async () => {
    const seq = ++fetchSeq;
    try {
      const status = await diskSpaceApi.getStatus();
      if (seq !== fetchSeq) return;
      get().apply(status);
    } catch {
      // Keep the last status — a failed read must not make a real warning vanish.
    }
  },

  apply: (status) => {
    // Read the closed keys from storage, not memory: another tab may have
    // closed a warning since this one last looked.
    const live = new Set(status.volumes.map(diskWarningKey));
    const stored = readDismissed();
    const dismissed = stored.filter((key) => live.has(key));
    if (dismissed.length !== stored.length) writeDismissed(dismissed);
    set({ status, dismissed });
  },

  dismiss: (volumes) => {
    const dismissed = [...new Set([...readDismissed(), ...volumes.map(diskWarningKey)])];
    writeDismissed(dismissed);
    set({ dismissed });
  },

  subscribe: () => {
    const socket = getSocket();
    const onChange = (status: DiskSpaceStatus) => {
      fetchSeq++; // a push is newer than any read still in flight
      get().apply(status);
    };
    const onConnect = () => {
      void get().fetch();
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === DISMISSED_KEY) set({ dismissed: readDismissed() });
    };
    socket.on('disk:space-change', onChange);
    socket.on('connect', onConnect);
    window.addEventListener('storage', onStorage);
    void get().fetch();
    return () => {
      socket.off('disk:space-change', onChange);
      socket.off('connect', onConnect);
      window.removeEventListener('storage', onStorage);
    };
  },
}));
