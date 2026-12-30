/**
 * Hami tab store (Story 63.5) — what the sidebar Hami tab and the project screens'
 * Hami window share: the branch last picked (notifications / runs — the runs branch
 * joined on 2026-10-21; an open never picks it, a person does; decisions and unread
 * became one notifications branch on 2026-12-23), the message not
 * sent yet with its picked projects (SM 결정 9 — the panel unmounts its content when
 * it closes, and the same content shows in either frame), an input-focus request and
 * the "above the file editor" lift for an open from a small alert. Memory only — a
 * reload forgets it.
 *
 * Opening (Alt+H, a bubble, an alert's [Open]) goes through toggleHami / openHami:
 * the branch is picked from the counts (notifications waiting > the last pick) and, when
 * none wait, the input is asked for focus — the content takes that only in a frame
 * that does not cover the screen (SM 결정 11). The button's menu names the branch (or
 * the input) itself (owner request 2026-10-22).
 */

import { create } from 'zustand';
import { usePanelStore } from './panelStore';
import type { ProjectMention } from '../utils/projectMentions';

export type HamiBranch = 'notifications' | 'runs';

/** Where Hami's tab content opens: the chat page's quick panel tab, or the Hami window elsewhere. */
export type HamiSurface = 'panel' | 'window';

export interface HamiCounts {
  decisions: number;
  unread: number;
}

interface HamiTabState {
  branch: HamiBranch;
  draft: string;
  draftMentions: ProjectMention[];
  /**
   * The draft is being sent — kept with the draft, not in the input, so an input that
   * mounts while a closed one's send is in flight waits for it too (RU-03.2.2 v2 #4).
   */
  draftSending: boolean;
  /** The input should take focus when the content shows (both counts were 0 at the open). */
  focusPending: boolean;
  /** Opened from a small alert over the file editor — the frame shows above it. */
  raised: boolean;
  setBranch: (branch: HamiBranch) => void;
  setDraft: (text: string) => void;
  setDraftMentions: (mentions: ProjectMention[]) => void;
  setDraftSending: (sending: boolean) => void;
  clearFocusPending: () => void;
  clearRaised: () => void;
}

export const useHamiTabStore = create<HamiTabState>((set) => ({
  branch: 'notifications',
  draft: '',
  draftMentions: [],
  draftSending: false,
  focusPending: false,
  raised: false,
  setBranch: (branch) => set({ branch }),
  setDraft: (draft) => set({ draft }),
  setDraftMentions: (draftMentions) => set({ draftMentions }),
  setDraftSending: (draftSending) => set({ draftSending }),
  clearFocusPending: () => set({ focusPending: false }),
  clearRaised: () => set({ raised: false }),
}));

/** The branch an open shows (AC 6): notifications when any wait, else the last pick (and the input). */
export function pickHamiBranch(counts: HamiCounts, last: HamiBranch): { branch: HamiBranch; focusInput: boolean } {
  if (counts.decisions + counts.unread > 0) return { branch: 'notifications', focusInput: false };
  return { branch: last, focusInput: true };
}

export function isHamiOpen(surface: HamiSurface): boolean {
  const panel = usePanelStore.getState();
  return surface === 'panel' ? panel.activePanel === 'hami' : panel.hamiWindowOpen;
}

/**
 * Open Hami's tab content on that surface, picking the branch from the counts — or
 * showing `pick`: a branch, or the last branch with the input asked for focus.
 */
export function openHami(
  surface: HamiSurface,
  counts: HamiCounts,
  opts: { raised?: boolean; pick?: HamiBranch | 'input' } = {},
): void {
  const last = useHamiTabStore.getState().branch;
  const { branch, focusInput } = opts.pick === undefined ? pickHamiBranch(counts, last)
    : opts.pick === 'input' ? { branch: last, focusInput: true }
    : { branch: opts.pick, focusInput: false };
  // The frame first: the pages drop the lift while their Hami frame is not open, and a
  // render between the two updates must not see the lift without the frame.
  if (surface === 'panel') usePanelStore.getState().openPanel('hami');
  else usePanelStore.getState().openHamiWindow();
  useHamiTabStore.setState({ branch, focusPending: focusInput, raised: opts.raised === true });
}

/** Alt+H / a bubble: open, or close when it is open already. */
export function toggleHami(surface: HamiSurface, counts: HamiCounts): void {
  if (isHamiOpen(surface)) {
    if (surface === 'panel') usePanelStore.getState().closePanel();
    else usePanelStore.getState().closeHamiWindow();
    return;
  }
  openHami(surface, counts);
}
