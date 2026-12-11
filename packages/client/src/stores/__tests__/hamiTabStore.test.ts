/**
 * Story 63.5 — opening Hami's tab: the branch from the counts (decisions > unread >
 * the last pick, with the input asked for when both are 0), on the panel or the window,
 * and a press while open closes it.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { usePanelStore } from '../panelStore';
import { useHamiTabStore, pickHamiBranch, openHami, toggleHami } from '../hamiTabStore';

describe('pickHamiBranch', () => {
  it('decisions waiting → decisions; unread only → unread; neither → the last pick and the input', () => {
    expect(pickHamiBranch({ decisions: 2, unread: 5 }, 'unread')).toEqual({ branch: 'decisions', focusInput: false });
    expect(pickHamiBranch({ decisions: 0, unread: 1 }, 'decisions')).toEqual({ branch: 'unread', focusInput: false });
    expect(pickHamiBranch({ decisions: 0, unread: 0 }, 'unread')).toEqual({ branch: 'unread', focusInput: true });
  });
});

describe('openHami / toggleHami', () => {
  beforeEach(() => {
    usePanelStore.setState({ activePanel: null, lastActivePanel: 'sessions', hamiWindowOpen: false });
    useHamiTabStore.setState({ branch: 'decisions', focusPending: false, raised: false });
  });

  it("the panel surface opens the quick panel's Hami tab with the picked branch, and closes it on the next press", () => {
    toggleHami('panel', { decisions: 0, unread: 3 });
    expect(usePanelStore.getState().activePanel).toBe('hami');
    expect(useHamiTabStore.getState()).toMatchObject({ branch: 'unread', focusPending: false });
    toggleHami('panel', { decisions: 0, unread: 3 });
    expect(usePanelStore.getState().activePanel).toBeNull();
    expect(usePanelStore.getState().hamiWindowOpen).toBe(false);
  });

  it('the window surface opens the Hami window, never the panel tab', () => {
    toggleHami('window', { decisions: 0, unread: 0 });
    expect(usePanelStore.getState()).toMatchObject({ hamiWindowOpen: true, activePanel: null });
    expect(useHamiTabStore.getState()).toMatchObject({ branch: 'decisions', focusPending: true });
    toggleHami('window', { decisions: 0, unread: 0 });
    expect(usePanelStore.getState().hamiWindowOpen).toBe(false);
  });

  it('another tab open on the panel: a press switches to Hami (not a close)', () => {
    usePanelStore.getState().openPanel('git');
    toggleHami('panel', { decisions: 1, unread: 0 });
    expect(usePanelStore.getState().activePanel).toBe('hami');
  });

  it("the button menu's pick names the branch, or the last branch with the input focused", () => {
    openHami('panel', { decisions: 3, unread: 0 }, { pick: 'runs' });
    expect(useHamiTabStore.getState()).toMatchObject({ branch: 'runs', focusPending: false });
    openHami('panel', { decisions: 3, unread: 0 }, { pick: 'input' });
    expect(useHamiTabStore.getState()).toMatchObject({ branch: 'runs', focusPending: true });
  });

  it('an open from a small alert over the editor lifts the frame', () => {
    openHami('window', { decisions: 0, unread: 0 }, { raised: true });
    expect(useHamiTabStore.getState().raised).toBe(true);
    openHami('panel', { decisions: 0, unread: 0 });
    expect(useHamiTabStore.getState().raised).toBe(false);
  });
});
