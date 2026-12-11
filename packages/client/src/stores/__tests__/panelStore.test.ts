/**
 * panelStore Unit Tests
 * [Source: Story 19.1 - Task 9.1, Story 19.3 - Task 6]
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { usePanelStore, DEFAULT_PANEL_WIDTH } from '../panelStore';

describe('panelStore', () => {
  beforeEach(() => {
    localStorage.clear();
    usePanelStore.setState({
      activePanel: null,
      lastActivePanel: 'sessions',
      panelWidth: DEFAULT_PANEL_WIDTH,
      isDragging: false,
    });
  });

  it('should have null activePanel initially', () => {
    expect(usePanelStore.getState().activePanel).toBeNull();
  });

  it('should open a panel', () => {
    usePanelStore.getState().openPanel('sessions');
    expect(usePanelStore.getState().activePanel).toBe('sessions');
  });

  it('should ensure mutual exclusion (opening a new panel closes the previous)', () => {
    usePanelStore.getState().openPanel('git');
    usePanelStore.getState().openPanel('files');
    expect(usePanelStore.getState().activePanel).toBe('files');
  });

  it('should close the panel', () => {
    usePanelStore.getState().openPanel('sessions');
    usePanelStore.getState().closePanel();
    expect(usePanelStore.getState().activePanel).toBeNull();
  });

  it('should toggle panel open when closed', () => {
    usePanelStore.getState().togglePanel('sessions');
    expect(usePanelStore.getState().activePanel).toBe('sessions');
  });

  it('should toggle panel closed when same type is open', () => {
    usePanelStore.getState().openPanel('sessions');
    usePanelStore.getState().togglePanel('sessions');
    expect(usePanelStore.getState().activePanel).toBeNull();
  });

  it('should toggle to different panel type (switch)', () => {
    usePanelStore.getState().openPanel('sessions');
    usePanelStore.getState().togglePanel('git');
    expect(usePanelStore.getState().activePanel).toBe('git');
  });

  // lastActivePanel — remembers last tab for reopen
  describe('lastActivePanel', () => {
    it('should default to sessions', () => {
      expect(usePanelStore.getState().lastActivePanel).toBe('sessions');
    });

    it('should update when opening a panel', () => {
      usePanelStore.getState().openPanel('git');
      expect(usePanelStore.getState().lastActivePanel).toBe('git');
    });

    it('should update when toggling to a panel', () => {
      usePanelStore.getState().togglePanel('terminal');
      expect(usePanelStore.getState().lastActivePanel).toBe('terminal');
    });

    it('should preserve lastActivePanel when closing', () => {
      usePanelStore.getState().openPanel('files');
      usePanelStore.getState().closePanel();
      expect(usePanelStore.getState().lastActivePanel).toBe('files');
    });

    it('should preserve lastActivePanel when toggling closed', () => {
      usePanelStore.getState().togglePanel('git');
      usePanelStore.getState().togglePanel('git');
      expect(usePanelStore.getState().activePanel).toBeNull();
      expect(usePanelStore.getState().lastActivePanel).toBe('git');
    });
  });

  // Story 19.3 — panelWidth tests (unified single width)
  describe('panelWidth', () => {
    it('should initialize with default width', () => {
      expect(usePanelStore.getState().panelWidth).toBe(320);
    });

    it('should set panel width', () => {
      usePanelStore.getState().setPanelWidth(400);
      expect(usePanelStore.getState().panelWidth).toBe(400);
    });

    it('should persist panel width to localStorage', () => {
      usePanelStore.getState().setPanelWidth(400);
      expect(localStorage.getItem('bmad-panel-width')).toBe('400');
    });

    // The store reads the saved width once, at module load — re-import it to take that path
    const loadFreshStore = async () => {
      vi.resetModules();
      return import('../panelStore');
    };

    it('should restore panel width from localStorage', async () => {
      localStorage.setItem('bmad-panel-width', '450');
      const fresh = await loadFreshStore();
      expect(fresh.usePanelStore.getState().panelWidth).toBe(450);
    });

    it('should fallback to default when localStorage has invalid value', async () => {
      localStorage.setItem('bmad-panel-width', 'invalid');
      const fresh = await loadFreshStore();
      expect(fresh.usePanelStore.getState().panelWidth).toBe(DEFAULT_PANEL_WIDTH);
    });

    // RU-12.2 v2 #30: a width saved under the old four-tab floor (280) clips the header's close button
    it('raises a width saved under the old 280 floor to the header-fitting minimum', async () => {
      localStorage.setItem('bmad-panel-width', '280');
      const fresh = await loadFreshStore();
      expect(fresh.QUICK_PANEL_MIN_WIDTH).toBe(320);
      expect(fresh.usePanelStore.getState().panelWidth).toBe(320);
    });
  });

  // Story 19.3 — isDragging tests
  describe('isDragging', () => {
    it('should initialize isDragging as false', () => {
      expect(usePanelStore.getState().isDragging).toBe(false);
    });

    it('should set isDragging state', () => {
      usePanelStore.getState().setIsDragging(true);
      expect(usePanelStore.getState().isDragging).toBe(true);

      usePanelStore.getState().setIsDragging(false);
      expect(usePanelStore.getState().isDragging).toBe(false);
    });
  });
});

// Story 63.5 — Hami's tab and the project screens' Hami window
describe('Hami tab and window (Story 63.5)', () => {
  beforeEach(() => {
    usePanelStore.setState({ activePanel: null, lastActivePanel: 'sessions', hamiWindowOpen: false, _defaultApplied: false });
  });

  it("opens, toggles and swipe-opens Hami's tab like any tab, and remembers it as the last one", () => {
    usePanelStore.getState().openPanel('hami');
    expect(usePanelStore.getState()).toMatchObject({ activePanel: 'hami', lastActivePanel: 'hami' });
    usePanelStore.getState().togglePanel('hami');
    expect(usePanelStore.getState().activePanel).toBeNull();
    usePanelStore.getState().openPanelWithSwipe('hami', 'right');
    expect(usePanelStore.getState()).toMatchObject({ activePanel: 'hami', swipeFrom: 'right' });
  });

  it('a computer opens the last tab — Hami included — by default', () => {
    usePanelStore.setState({ lastActivePanel: 'hami' });
    usePanelStore.getState().applyDefaults({ panelDefaultOpen: true });
    expect(usePanelStore.getState().activePanel).toBe('hami');
  });

  it("the window's open flag moves apart from the panel's tab", () => {
    usePanelStore.getState().openPanel('files');
    usePanelStore.getState().openHamiWindow();
    expect(usePanelStore.getState()).toMatchObject({ activePanel: 'files', hamiWindowOpen: true });
    usePanelStore.getState().closePanel();
    expect(usePanelStore.getState().hamiWindowOpen).toBe(true);
    usePanelStore.getState().closeHamiWindow();
    expect(usePanelStore.getState().hamiWindowOpen).toBe(false);
  });
});
