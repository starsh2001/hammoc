/**
 * WeaveDoc artifact paths and open-item partitions (Epic 45, Story 45.4)
 *
 * Sibling of weavedocMine / weavedocOffers: pure functions and constants only —
 * no i18n keys and no Tailwind classes live here, so a contract rule breaks in
 * the layer that owns it rather than somewhere in a render tree.
 *
 * Two different-looking things share this file because they are the same kind of
 * thing: both are SERVER CONTRACTS THE CLIENT TRANSCRIBED, and both drift in
 * silence. A path literal that stops matching the server's constant opens the
 * wrong file — or nothing — and no test turns red on the day the server renames
 * it. A partition rule that stops mirroring `computeDerived` makes a list
 * shorter than the count printed in its own header, and no banner explains that
 * gap to the reader. Keeping them in one place means one place to re-read when
 * the server side moves.
 * [Source: packages/server/src/services/weavedocStatusService.ts:53-71,
 *  #parseHumanQueue, #computeDerived]
 */

// Artifact paths — Story BS-57: moved to @hammoc/shared (the board's WeaveDoc cards name their
// ledger files on the server); re-exported here so the dashboard keeps its import path.
export { weavedocArtifactPath, type WeavedocArtifactKind } from '@hammoc/shared';

// ---------------------------------------------------------------------------
// Sections and jumps
// ---------------------------------------------------------------------------

/**
 * The dashboard's five open-item sections. Close to — but deliberately not —
 * `status --open`'s own axis set: the CLI's fifth axis is open fidelity
 * violations, which are gate detail outside the dashboard's scope, so the
 * unconfirmed delta stands in that slot here.
 */
export type WeavedocOpenSection = 'conflicts' | 'humanQueue' | 'delta' | 'questions' | 'gaps';

/** Section order — the single source for it, so no surface can re-spell the set. */
export const WEAVEDOC_OPEN_SECTIONS: readonly WeavedocOpenSection[] = [
  'conflicts',
  'humanQueue',
  'delta',
  'questions',
  'gaps',
] as const;

/**
 * The jump signal from the human-turn card to the open-items card, declared
 * beside the section type for the reason `WeavedocMineFocus` is declared beside
 * the lens type (Story 45.3): a sender and a receiver that each write their own
 * copy of the shape end up with two spellings of it. `nonce` exists because the
 * same section may be requested twice in a row and the second request still has
 * to move the view.
 */
export interface WeavedocOpenFocus {
  section: WeavedocOpenSection;
  nonce: number;
}

/**
 * The human-turn rows point at the five sections, the documents card, and the
 * truth browser opened on one of the runtime's categories — the review work
 * schema 4 adds (`review`: awaiting re-judgment, `uncurated`: grounding to look
 * at).
 */
export type WeavedocJumpTarget =
  | WeavedocOpenSection
  | 'documents'
  | 'truthsReview'
  | 'truthsUncurated';

// ---------------------------------------------------------------------------
// Partitions — Story 61.13: moved to @hammoc/shared (the methodology tools act on the same
// items); re-exported here so the open-items card keeps its import path.
// ---------------------------------------------------------------------------

export {
  partitionGaps,
  partitionHumanQueue,
  partitionQuestions,
  type WeavedocGapGroups,
  type WeavedocHumanQueueGroups,
  type WeavedocQuestionGroups,
} from '@hammoc/shared';
