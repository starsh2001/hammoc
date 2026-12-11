/**
 * Panel Store - Unified quick panel state management
 * [Source: Story 19.1 - Task 1, Story 19.3 - Task 1]
 *
 * Story 63.5: `hami` is the quick panel's fifth tab (shown while the assistant is
 * on — the chat page reads a remembered `hami` as sessions otherwise). The
 * project screens' Hami window has its own open flag (memory only): it shares the
 * panel's width and side, never its tab — a tab left open on the chat page must
 * not open a window elsewhere.
 */

import { create } from 'zustand';

export type QuickPanelType = 'sessions' | 'files' | 'git' | 'terminal' | 'hami';
export type PanelSide = 'left' | 'right';

const PANEL_WIDTH_KEY = 'bmad-panel-width';
const PANEL_SIDE_KEY = 'bmad-panel-side';

export const DEFAULT_PANEL_WIDTH = 320; // 20rem = 320px

/**
 * Narrowest PC quick panel (resize handle floor and stored-width floor). The header row
 * cannot shrink — five tabs (36px each + 4px gaps = 196), open-in-tab / move-side / close
 * (24 + 24 + 28 + 4px gaps = 84), px-4 padding (32) and the 1px border make 313px — so a
 * narrower panel pushes the close button out of the panel. Raise this when the header
 * gains a button (RU-12.2 v2 #30: 280 dated from four tabs and clipped close once Hami
 * became the fifth).
 */
export const QUICK_PANEL_MIN_WIDTH = 320;

function readPanelWidth(): number {
  try {
    const raw = localStorage.getItem(PANEL_WIDTH_KEY);
    if (!raw) return DEFAULT_PANEL_WIDTH;
    const parsed = Number(raw);
    // A width saved under an older, lower floor is raised to the current one
    return Number.isFinite(parsed) ? Math.max(parsed, QUICK_PANEL_MIN_WIDTH) : DEFAULT_PANEL_WIDTH;
  } catch {
    return DEFAULT_PANEL_WIDTH;
  }
}

function writePanelWidth(width: number): void {
  try {
    localStorage.setItem(PANEL_WIDTH_KEY, String(width));
  } catch {
    // quota exceeded — in-memory state is still updated
  }
}

function readPanelSide(): PanelSide {
  try {
    const raw = localStorage.getItem(PANEL_SIDE_KEY);
    return raw === 'left' ? 'left' : 'right';
  } catch {
    return 'right';
  }
}

function writePanelSide(side: PanelSide): void {
  try {
    localStorage.setItem(PANEL_SIDE_KEY, side);
  } catch {
    // quota exceeded — in-memory state is still updated
  }
}

interface PanelStore {
  activePanel: QuickPanelType | null;
  /** Last active panel type — used to restore panel tab on reopen */
  lastActivePanel: QuickPanelType;
  openPanel: (type: QuickPanelType) => void;
  closePanel: () => void;
  togglePanel: (type: QuickPanelType) => void;
  panelWidth: number;
  setPanelWidth: (width: number) => void;
  isDragging: boolean;
  setIsDragging: (dragging: boolean) => void;
  panelSide: PanelSide;
  setPanelSide: (side: PanelSide) => void;
  togglePanelSide: () => void;
  /** Direction of swipe gesture for mobile slide animation (null = no swipe) */
  swipeFrom: 'left' | 'right' | null;
  openPanelWithSwipe: (type: QuickPanelType, from: 'left' | 'right') => void;
  closePanelWithSwipe: (toward: 'left' | 'right') => void;
  /** Whether default-open has already been applied this session */
  _defaultApplied: boolean;
  /** Apply preferences-based defaults (called once after preferences load) */
  applyDefaults: (opts: { panelDefaultOpen?: boolean; panelDefaultSide?: 'left' | 'right' | 'last' }) => void;
  /** Story 63.5: the project screens' Hami window (the quick panel's frame, opened outside the chat page). */
  hamiWindowOpen: boolean;
  openHamiWindow: () => void;
  closeHamiWindow: () => void;
}

export const usePanelStore = create<PanelStore>((set) => ({
  activePanel: null,
  lastActivePanel: 'sessions',

  openPanel: (type) => set({ activePanel: type, lastActivePanel: type, swipeFrom: null }),

  closePanel: () => set({ activePanel: null, swipeFrom: null }),

  togglePanel: (type) => set((state) => {
    if (state.activePanel === type) {
      return { activePanel: null };
    }
    return { activePanel: type, lastActivePanel: type };
  }),

  panelWidth: readPanelWidth(),

  setPanelWidth: (width) => {
    set({ panelWidth: width });
    writePanelWidth(width);
  },

  isDragging: false,
  setIsDragging: (dragging) => set({ isDragging: dragging }),

  panelSide: readPanelSide(),
  setPanelSide: (side) => {
    set({ panelSide: side });
    writePanelSide(side);
  },
  swipeFrom: null,
  openPanelWithSwipe: (type, from) => set({ activePanel: type, lastActivePanel: type, swipeFrom: from }),
  closePanelWithSwipe: (toward) => set({ activePanel: null, swipeFrom: toward }),

  togglePanelSide: () => set((state) => {
    const newSide = state.panelSide === 'right' ? 'left' : 'right';
    writePanelSide(newSide);
    return { panelSide: newSide };
  }),

  _defaultApplied: false,
  applyDefaults: ({ panelDefaultOpen, panelDefaultSide }) => set((state) => {
    if (state._defaultApplied) return state;

    const updates: Partial<PanelStore> = { _defaultApplied: true };

    // Apply default side from preferences ('last' = keep localStorage value)
    if (panelDefaultSide && panelDefaultSide !== 'last') {
      updates.panelSide = panelDefaultSide;
      writePanelSide(panelDefaultSide);
    }

    // Auto-open on desktop if preference is enabled (default: true)
    const shouldAutoOpen = panelDefaultOpen !== false;
    const isMobileScreen = typeof window !== 'undefined' && window.innerWidth < 768;
    if (shouldAutoOpen && !isMobileScreen && state.activePanel === null) {
      updates.activePanel = state.lastActivePanel;
    }

    return updates;
  }),

  hamiWindowOpen: false,
  openHamiWindow: () => set({ hamiWindowOpen: true }),
  closeHamiWindow: () => set({ hamiWindowOpen: false }),
}));
