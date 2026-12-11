/**
 * Hami alert store (Story 63.5) — the news a bubble (or, on a screen without Hami's
 * button, a small alert) is telling right now, and whether this screen shows the
 * button. Fed by useHamiAlerts; the button draws the bubble from it.
 *
 * News arriving while one is showing joins it ("N new" — one bubble), and the
 * showing restarts its time. Nothing here reads anything (Epic 63 hard constraint 3).
 */

import { create } from 'zustand';
import type { HamiAlert } from '../utils/hamiBubbles';

/** How long a bubble or small alert stays. */
export const HAMI_BUBBLE_MS = 6000;

export type HamiAlertTarget = 'bubble' | 'toast';

export interface HamiAlertGroup {
  alerts: HamiAlert[];
  target: HamiAlertTarget;
  /** Changes on every arrival — a toast or a bubble redraws on it. */
  seq: number;
}

interface HamiAlertState {
  current: HamiAlertGroup | null;
  /** Hami buttons on screen (one per page that shows it). */
  buttons: number;
  /** Show these, joining what is showing on the same target. */
  push: (alerts: HamiAlert[], target: HamiAlertTarget) => void;
  dismiss: () => void;
  /** The button tells the store it is on screen; the returned function takes it off. */
  registerButton: () => () => void;
}

let hideTimer: ReturnType<typeof setTimeout> | null = null;

export const useHamiAlertStore = create<HamiAlertState>((set, get) => ({
  current: null,
  buttons: 0,
  push: (alerts, target) => {
    if (alerts.length === 0) return;
    const prev = get().current;
    const joined = prev && prev.target === target ? [...prev.alerts, ...alerts] : alerts;
    set({ current: { alerts: joined, target, seq: (prev?.seq ?? 0) + 1 } });
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      hideTimer = null;
      set({ current: null });
    }, HAMI_BUBBLE_MS);
  },
  dismiss: () => {
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = null;
    set({ current: null });
  },
  registerButton: () => {
    set((s) => ({ buttons: s.buttons + 1 }));
    return () => set((s) => ({ buttons: Math.max(0, s.buttons - 1) }));
  },
}));
