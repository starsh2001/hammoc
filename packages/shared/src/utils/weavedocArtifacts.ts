/**
 * WeaveDoc artifact paths (Epic 45, Story 45.4; moved to @hammoc/shared in Story BS-57 — the
 * board's WeaveDoc cards name the ledger file each item lives in, read on the server)
 *
 * A path literal that stops matching the server's constant opens the wrong file — or nothing —
 * and no test turns red on the day the server renames it, so the spellings live in one place.
 * [Source: packages/server/src/services/weavedocStatusService.ts]
 */

import type { WeavedocConfig } from '../types/weavedocStatus.js';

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
