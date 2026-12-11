/**
 * WeaveDoc fragment reasons (WeaveDoc 0.11.0)
 *
 * A fragment's current effect arrives from the bundled runtime's one reader
 * (`current-effect.mjs`): whether it may ground an answer, and the labels that
 * say why not. This module only turns those fields into the reasons a row names
 * — it never re-decides an effect. No i18n keys and no Tailwind classes.
 */

import type { WeavedocFragmentEffect, WeavedocVerification } from '@hammoc/shared';

/**
 * The search packet states verification in the runtime's words
 * (`verified (digest-bound)`, `stale (changed since verified)`, `unverified`,
 * `failed`, `legacy-unbound`, `unknown (…)`). Mapped onto the status payload's
 * vocabulary so one state reads the same on every card; anything else stays as
 * the runtime wrote it (null).
 */
export function runtimeVerification(raw: string): WeavedocVerification | null {
  // `unknown (…)` has no status twin: the reason it carries is shown beside it (`isUnknownVerification`).
  if (raw.startsWith('verified')) return 'verified';
  if (raw.startsWith('stale')) return 'stale';
  if (raw === 'failed') return 'failed';
  if (raw === 'legacy-unbound') return 'legacy-unbound';
  if (raw === 'unverified') return 'unrecorded';
  return null;
}

/**
 * Why a fragment does not answer, one per source of the effect:
 *  - `retracted` — its material was withdrawn (audit only);
 *  - `truthOnly` — its material answers through cards; the line is a lead;
 *  - `note` — a `> [note]` / `> [machine-note]` block: context, never a fact;
 *  - `corrected` — another material's `corrects:` put its section out of force;
 *  - `correctionUnclear` — a `corrects:` on its material could not be resolved
 *    to one section, so the material answers nothing until someone looks;
 *  - `displaced` — a user ruling put the whole fragment out of force;
 *  - `displacedPending` — a ruling's fragment changed or moved, so its section
 *    answers nothing until the ruling is rebound or released;
 *  - `effectsUnknown` — the rulings could not be read whole, or a ruling line
 *    does not parse, so no fragment answers (a displacement may exist that no
 *    one can apply).
 */
export type WeavedocFragmentReason =
  | 'effectsUnknown'
  | 'retracted'
  | 'truthOnly'
  | 'note'
  | 'corrected'
  | 'correctionUnclear'
  | 'displaced'
  | 'displacedPending';

export function fragmentReasons(effect: WeavedocFragmentEffect, evidence = true): WeavedocFragmentReason[] {
  const reasons: WeavedocFragmentReason[] = [];
  const truthOnly = effect.labels.includes('truth-only material');
  // current-effect.mjs fragmentStatus: either label means the effect itself is unknown.
  // A truth-only material's line answers nothing whatever the rulings say, so the
  // unknown effect changes nothing there — the status overview does not ask about
  // rulings for a mine with no fragment-answering material for the same reason.
  if (!truthOnly && effect.labels.some((l) => l.endsWith('— current effect unknown'))) reasons.push('effectsUnknown');
  if (effect.labels.includes('retracted')) reasons.push('retracted');
  if (truthOnly) reasons.push('truthOnly');
  if (!evidence || effect.labels.includes('note') || effect.labels.includes('machine-note')) reasons.push('note');
  if (effect.correctedBy.length > 0) reasons.push('corrected');
  if (effect.needsCheck) reasons.push('correctionUnclear');
  if (effect.labels.some((l) => l.startsWith('displacement pending'))) reasons.push('displacedPending');
  // A displaced span shorter than the fragment leaves the rest answering; only a
  // fragment that answers nothing for no other reason was displaced whole.
  if (!effect.mayAnswer && effect.displaced.length > 0 && reasons.length === 0) reasons.push('displaced');
  return reasons;
}

/** Kind labels the row prints — the runtime's chunker vocabulary (`fragments.mjs`). */
export const WEAVEDOC_FRAGMENT_KINDS = ['text', 'table', 'table-row', 'code', 'note', 'machine-note'] as const;

/**
 * The packet's `unknown (…)` verification: the ledger cannot be read, holds a
 * row with no id, a malformed row, or a winning word outside the verdicts — the
 * state is not known, which is neither verified nor unverified.
 */
export const isUnknownVerification = (raw: string): boolean => raw.startsWith('unknown');

/** Origins whose lines carry a label of their own (search.mjs materialLabels). */
export const LABELLED_ORIGINS: ReadonlySet<string> = new Set(['research', 'conversation', 'user-answer']);
