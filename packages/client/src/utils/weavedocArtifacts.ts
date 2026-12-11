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

import type { WeavedocConfig } from '@hammoc/shared';

// ---------------------------------------------------------------------------
// Artifact paths
// ---------------------------------------------------------------------------

/**
 * The artifacts this dashboard can open. `config.paths` relocates FOUR
 * directories and nothing else, so catalog / questions / gaps stay at the mine
 * root and `.weavedoc-state/` is a fixed literal that config never moves.
 */
export type WeavedocArtifactKind =
  | 'catalog'
  | 'questions'
  | 'gaps'
  | 'verify'
  | 'verifyLedger'
  | 'changelog'
  | 'coverage'
  | 'intakeLedger'
  | 'conflicts';

/** Spellings transcribed verbatim from the server constants — never reworded. */
const CATALOG_FILE = 'catalog.md';
const QUESTIONS_FILE = 'questions.md';
const GAPS_FILE = 'gaps.md';
const VERIFY_FILE = 'verify.md';
const VERIFY_LEDGER_FILE = 'verify-ledger.tsv';
const CHANGELOG_FILE = 'changelog.md';
const COVERAGE_FILE = 'coverage.md';
const INTAKE_LEDGER_FILE = 'intake-ledger.tsv';
const CONFLICTS_FILE = '.weavedoc-state/conflicts.json';

/**
 * `config.paths` arrives ALREADY resolved and normalized by the server
 * (contract defaults applied, escaping entries rejected, trailing slash
 * removed), so the client only joins — it never re-interprets a location.
 */
export function weavedocArtifactPath(config: WeavedocConfig, kind: WeavedocArtifactKind): string {
  switch (kind) {
    case 'catalog':
      return CATALOG_FILE;
    case 'questions':
      return QUESTIONS_FILE;
    case 'gaps':
      return GAPS_FILE;
    case 'verify':
      return `${config.paths.truths}/${VERIFY_FILE}`;
    case 'verifyLedger':
      return `${config.paths.truths}/${VERIFY_LEDGER_FILE}`;
    case 'changelog':
      return `${config.paths.truths}/${CHANGELOG_FILE}`;
    case 'coverage':
      return `${config.paths.truths}/${COVERAGE_FILE}`;
    case 'intakeLedger':
      return `${config.paths.materials}/${INTAKE_LEDGER_FILE}`;
    case 'conflicts':
      // Machine state is root-fixed: config relocates directories, not this.
      return CONFLICTS_FILE;
  }
}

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
 * Which materials a jump to the materials card opens — the rows carrying that
 * attention chip: a ruling whose span moved (`pending`), or a correction that
 * resolves to no single section (`unclear`). Same reason for living here as
 * `WeavedocOpenFocus`.
 */
export interface WeavedocMaterialsFocus {
  attention: 'pending' | 'unclear';
  nonce: number;
}

/**
 * The human-turn rows point at the five sections, the documents card, the
 * materials card (the two 0.11.0 effect rows — the materials their chips flag),
 * and the parse-error alert (those two rows when unknown — the diagnostic there
 * says why the runtime could not answer).
 */
export type WeavedocJumpTarget =
  | WeavedocOpenSection
  | 'documents'
  | 'materialsPending'
  | 'materialsUnclear'
  | 'parseErrors';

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
