/**
 * BMad `%bmad-auto` runner-loop derivation (loop card) — the BMad sibling of
 * grovespecLoop.ts.
 *
 * Coarse branch judgment over the bmad-status response — deliberately NOT a
 * replica of the %bmad-auto snippet's step pick: routing authority stays with
 * each iteration's prompt (the snippet itself), this derivation only decides
 * which controls the dashboard shows. Coarseness is the design: a wrong branch
 * costs one no-op loop iteration (the loop exits on NOTHING_TO_WORK), and a
 * coarse read survives snippet rule changes. Pure display-side derivation —
 * never writes anything back. Lives in shared since ISSUE-193: the G2 accessory
 * module offers the same loop button on the glasses.
 */

import type { BmadStatusResponse } from '../types/bmadStatus.js';
import {
  bmadHasUndraftedPlannedStory,
  computeBmadNextSteps,
  type BmadBlockedStory,
} from './bmadNextSteps.js';
import { buildPromptLoopSource } from './hammocScriptSource.js';
import { statusMatches } from './statusMatch.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * 4-branch card state:
 *  - loop       — actionable story work exists → the runner is live
 *  - doc        — PRD/architecture still missing → runner disabled with a
 *                 "finish the documents first" notice; the document CTAs
 *                 themselves live on the next-step / document cards (those
 *                 phases are elicitation with the human — looping them is
 *                 meaningless, and %bmad-auto refuses them anyway)
 *  - human-wait — only parked stories (unrecognized statuses) remain
 *  - none       — everything planned is done, nothing to drive
 */
export type BmadLoopBranch = 'loop' | 'doc' | 'human-wait' | 'none';

export interface BmadLoopState {
  branch: BmadLoopBranch;
  /** Parked stories (shown as the human-decision list when they gate the loop). */
  blockedStories: BmadBlockedStory[];
}

// ---------------------------------------------------------------------------
// Runner loop source (bmad-auto snippet "final line" contract)
// ---------------------------------------------------------------------------

/**
 * The hm.js source the run button spawns as an ad-hoc runner instance
 * (Story 55.2 — the queue-script era's `@loop / @new / %bmad-auto` shape,
 * translated). A blank new session per iteration is the blank-slate premise
 * the snippet's Draft validation gate requires (a story is approved only when
 * a cold first pass finds zero Critical/Should-Fix) — never remove it. The
 * loop exits early when a response carries `NOTHING_TO_WORK` (the queue's
 * substring `until` semantics).
 *
 * `max` is the project's iteration cap (project settings › BMad). `prompts`
 * is the SERVER-side expansion of `%bmad-auto` (`resolveSnippet` via the
 * resolve endpoint — expansion happens at GENERATION time, so the expanded
 * text is physically part of the instance's source; the runner itself never
 * expands snippets). `engine` is the loop's resolved engine (useLoopEngine —
 * the selector's pick, else the project's effective default; BS-38), pinned
 * explicitly in the source; absent = the runner contract's Claude default.
 */
export function buildBmadAutoLoopScript(
  max: number,
  prompts: readonly string[],
  engine?: 'claude' | 'codex',
): string {
  return buildPromptLoopSource(max, prompts, engine);
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export function computeBmadLoopState(data: BmadStatusResponse): BmadLoopState {
  const { phase, blockedStories } = computeBmadNextSteps(data);

  let branch: BmadLoopBranch;
  if (phase === 'completed') {
    branch = 'none';
  } else if (phase !== 'implementation') {
    branch = 'doc';
  } else {
    // Judged from the story partition: the loop's own step 8 only drafts while
    // the PRD still has planned-but-undrafted stories — the same boundary the
    // recommender's "create next story" uses.
    const stories = data.epics.flatMap((e) => e.stories);
    const blockedFiles = new Set(blockedStories.map((b) => b.file));
    const actionableNonDone = stories.filter(
      (s) => !statusMatches(s.status, 'Done') && !blockedFiles.has(s.file),
    );

    if (actionableNonDone.length > 0 || bmadHasUndraftedPlannedStory(data)) {
      branch = 'loop';
    } else if (blockedStories.length > 0) {
      branch = 'human-wait';
    } else {
      branch = 'none';
    }
  }

  return { branch, blockedStories };
}
