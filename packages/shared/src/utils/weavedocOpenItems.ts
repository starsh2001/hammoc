/**
 * WeaveDoc open-item partitions (Epic 45, Story 45.4; moved to @hammoc/shared in Story 61.13 —
 * the Hammoc methodology tools act on exactly the items the open-items card shows buttons for)
 *
 * A partition rule that stops mirroring the server's `computeDerived` makes a list shorter than
 * the count printed in its own header, and no banner explains that gap to the reader — so the
 * rules live in one place, beside the server contract they transcribe.
 * [Source: packages/server/src/services/weavedocStatusService.ts #parseHumanQueue, #computeDerived]
 */

import type {
  WeavedocGap,
  WeavedocHumanQueueEntry,
  WeavedocParseError,
  WeavedocQuestion,
} from '../types/weavedocStatus.js';

// ---------------------------------------------------------------------------
// Partitions — mirrors of computeDerived
// ---------------------------------------------------------------------------

export interface WeavedocHumanQueueGroups {
  userOnly: WeavedocHumanQueueEntry[];
  recommended: WeavedocHumanQueueEntry[];
  machine: WeavedocHumanQueueEntry[];
  untagged: WeavedocHumanQueueEntry[];
}

/**
 * Ownership says WHO may rule, so the four groups are never merged.
 *
 * The load-bearing line is the `untagged` one, and it comes FIRST on purpose:
 * the server counts an untagged entry regardless of its state (`untagged` means
 * "not ruled and carrying no valid ownership tag"), so narrowing this to
 * `state === 'open'` would make the list shorter than the header count with
 * nothing on screen to explain the difference. A `ruled` entry can never be
 * untagged, so nothing closed leaks in through this branch.
 */
export function partitionHumanQueue(
  entries: readonly WeavedocHumanQueueEntry[],
): WeavedocHumanQueueGroups {
  const groups: WeavedocHumanQueueGroups = {
    userOnly: [],
    recommended: [],
    machine: [],
    untagged: [],
  };
  for (const entry of entries) {
    if (entry.untagged) {
      groups.untagged.push(entry);
      continue;
    }
    if (entry.state !== 'open') continue;
    if (entry.ownership === 'user-only') groups.userOnly.push(entry);
    else if (entry.ownership === 'recommended') groups.recommended.push(entry);
    else if (entry.ownership === 'machine') groups.machine.push(entry);
  }
  return groups;
}

export interface WeavedocQuestionGroups {
  /** open | proposed — what a person still has to answer. */
  waiting: WeavedocQuestion[];
  /** Records the MACHINE could not read — a format failure, not a pending ruling. */
  unrecognized: WeavedocQuestion[];
  answered: WeavedocQuestion[];
}

/** `waiting` and `unrecognized` are exclusive by contract; the order keeps it so. */
export function partitionQuestions(
  questions: readonly WeavedocQuestion[],
): WeavedocQuestionGroups {
  const groups: WeavedocQuestionGroups = { waiting: [], unrecognized: [], answered: [] };
  for (const question of questions) {
    if (question.waiting) groups.waiting.push(question);
    else if (question.unrecognized) groups.unrecognized.push(question);
    else groups.answered.push(question);
  }
  return groups;
}

export interface WeavedocGapGroups {
  /** Valid `# Open` gaps minus conf:low — the CLI headline number. */
  open: WeavedocGap[];
  openLowConf: WeavedocGap[];
  /** Bullets with an unreadable kind slot — unroutable records, not gaps. */
  malformed: WeavedocGap[];
  accepted: WeavedocGap[];
}

/**
 * The accepted check runs first because `gapsMalformed` counts OPEN malformed
 * bullets only: an unreadable line under `# Accepted` is already accepted and
 * has no warning to raise.
 */
export function partitionGaps(gaps: readonly WeavedocGap[]): WeavedocGapGroups {
  const groups: WeavedocGapGroups = { open: [], openLowConf: [], malformed: [], accepted: [] };
  for (const gap of gaps) {
    if (gap.section === 'accepted') groups.accepted.push(gap);
    else if (gap.malformed) groups.malformed.push(gap);
    else if (gap.conf === 'low') groups.openLowConf.push(gap);
    else groups.open.push(gap);
  }
  return groups;
}

// ---------------------------------------------------------------------------
// Parse notices
// ---------------------------------------------------------------------------

/**
 * The parse notice that carries a runnable answer — the legacy re-attest button.
 *
 * Keyed on the diagnostic's SOURCE because the contract gives this notice no code (FORMATS
 * defines none, and codes are never invented). The server emits exactly one notice kind today —
 * the ledger's originless legacy rows — so the source identifies it; the day a second notice
 * ships, this must become an explicit mapping, not a broader match.
 */
export function isWeavedocReattestNotice(notice: Pick<WeavedocParseError, 'severity' | 'source'>): boolean {
  return notice.severity === 'notice' && notice.source === 'ledger';
}
