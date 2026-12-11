/**
 * WeaveDoc open-item action prompts (ISSUE-131; moved to @hammoc/shared in Story 61.13 — the
 * Hammoc methodology tools send the very same sentences)
 *
 * The open-items card could show the five things waiting on a person but not act
 * on any of them: the reader had to jump into a session and invent the right
 * sentence, and nothing on screen said what that sentence was. This module is
 * the sentence. Each function returns ONE chat message that launches the skill
 * which owns that axis, already carrying the item and the disposition the reader
 * picked.
 *
 * The dashboard still writes nothing (Epic 45 hard constraint 1). A prompt is
 * not a write: the session runs the skill, the skill runs the mine's own CLI,
 * and every existing gate — single-writer, validate, the ledgers — stays exactly
 * where it was. What changes is only who has to compose the request.
 *
 * Three rules hold this file together:
 *  - ONE LINE. These are chat messages that open with the skill's plain-ask
 *    name ("weavedoc map: …" — the invocation grammar upstream documents for
 *    Claude Code AND Codex alike; Codex has no slash grammar and finds the same
 *    skills at `.agents/skills`); a folded quote would split the request from
 *    its opening. Verbatim mine text is therefore flattened and bounded on the
 *    way in — the skill re-reads the artifact from disk anyway, so the quote is
 *    an identifier for the reader's benefit, not the payload.
 *  - THE RULING VOCABULARY IS TRANSCRIBED, NOT TRANSLATED. The five conflict
 *    rulings are spelled here exactly as `weavedoc-map` step 5 spells them,
 *    Korean label and English gloss together, because that is the string the
 *    skill matches against. Rewording one is not a style edit; it is a contract
 *    break that fails silently as "the machine picked a winner".
 *  - PROMPTS ARE NOT TRANSLATED. Like `grovespec plan` before them, these stay
 *    English literals: WeaveDoc skills read `language:` from the mine's config
 *    and answer in that language, so translating the request would only make six
 *    copies of a contract string to keep in sync.
 * [Source: packages/server/resources/weavedoc/<ver>/.claude/skills/weavedoc-map/SKILL.md step 5]
 */

import type { WeavedocConflictCandidate } from '../types/weavedocStatus.js';

/**
 * The five rulings `weavedoc-map` accepts, in the skill's own order.
 *
 * `adopt` and `sameFact` name a WINNING CANDIDATE; the other three act on the
 * entry as a whole. That split is why the card renders the first two inside each
 * candidate and the rest under the entry — but the set is one set, and it is
 * declared once so no surface can re-spell it as four or six.
 */
export const WEAVEDOC_CONFLICT_RULINGS = ['keep', 'adopt', 'sameFact', 'split', 'rejectAll'] as const;
export type WeavedocConflictRuling = (typeof WEAVEDOC_CONFLICT_RULINGS)[number];

/** The rulings that require a candidate to point at. */
export const WEAVEDOC_CANDIDATE_RULINGS: readonly WeavedocConflictRuling[] = ['adopt', 'sameFact'];

/** The rulings that act on the entry, so they carry no candidate. */
export const WEAVEDOC_ENTRY_RULINGS: readonly WeavedocConflictRuling[] = [
  'keep',
  'split',
  'rejectAll',
];

/** Verbatim from weavedoc-map step 5 — see the file header before touching one. */
const RULING_PHRASE: Record<WeavedocConflictRuling, string> = {
  keep: '현재값 유지 (keep the current value)',
  adopt: '새값 채택 (adopt a candidate)',
  sameFact: '같은 사실 (same fact)',
  split: '분리·병합 (split by the hidden axis)',
  rejectAll: '전부 기각 (reject all)',
};

/** How a gap closes: `weavedoc-gaps` resolves every one of them fill-or-accept. */
export type WeavedocGapDisposition = 'fill' | 'accept';

/** How the changelog delta is confirmed — the whole run at once, or block by block. */
export type WeavedocDeltaConfirmMode = 'blanket' | 'itemized';

/**
 * Flatten mine bytes into something a single-line prompt can carry.
 *
 * Truncation is safe HERE and nowhere else: the skill resolves the item by
 * re-reading the artifact, so a clipped quote costs the reader nothing while an
 * unclipped one could push a forty-line entry into a chat message. Never reuse
 * this for anything the receiver cannot re-read from disk.
 */
export function flattenForPrompt(text: string, max = 240): string {
  const collapsed = text.replace(/\s+/gu, ' ').trim();
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max)}…`;
}

/**
 * Conflict ruling — `weavedoc-map` owns conflicts (its step 5 is the ruling
 * step; there is no `weavedoc-conflict` skill).
 *
 * "Lay both sides out first" is in the prompt on purpose even though the reader
 * has just seen both sides on the card: the ruling is applied by editing cards
 * and the session must show its work before it does, exactly as the skill
 * requires when it runs cold.
 */
export function conflictRulingPrompt(opts: {
  conflictId: string;
  ruling: WeavedocConflictRuling;
  /**
   * The winning candidate — required by `adopt` / `sameFact`. Named by its
   * claim (and location), not its material id alone: one material can supply
   * two candidates of the same conflict, and the id would not say which.
   */
  candidate?: Pick<WeavedocConflictCandidate, 'source' | 'claim' | 'location'>;
}): string {
  const { conflictId, ruling, candidate } = opts;
  const named =
    candidate === undefined
      ? ''
      : `the candidate sourced from ${candidate.source}${
          candidate.location !== undefined ? ` (${flattenForPrompt(candidate.location, 80)})` : ''
        } claiming "${flattenForPrompt(candidate.claim)}"`;
  const target =
    candidate === undefined
      ? ''
      : ruling === 'adopt'
        ? `, adopting ${named}`
        : `, treating ${named} as the same fact`;
  return (
    `weavedoc map: Rule on conflict ${conflictId} — my ruling is ${RULING_PHRASE[ruling]}${target}. ` +
    `Lay both sides out first, then apply the ruling and remove the entry.`
  );
}

/**
 * Human-queue ruling — the queue ledger spans `truths/verify.md` AND every
 * `documents/<d>/review.md` (upstream hqFiles), so the prompt names the
 * entry's OWN source file: a ruling instructed against verify.md while the
 * entry lives in a document review would send the session to the wrong file.
 * The server tags only document entries, so for a verify.md entry the caller
 * passes the mine's OWN verify.md path (config `paths.truths` may relocate it)
 * — see `weavedocHumanQueueFile`.
 */
export function humanQueueRulingPrompt(entryText: string, file: string): string {
  return (
    `weavedoc verify: Rule on this Human-queue entry from ${file}: "${flattenForPrompt(entryText)}". ` +
    `State what it needs, take my ruling, then apply it and close the entry.`
  );
}

/**
 * The file a Human-queue entry lives in: its own tag (a document review.md), or
 * the verify.md under the mine's configured truths directory.
 */
export function weavedocHumanQueueFile(entry: { file?: string }, truthsDir: string): string {
  return entry.file ?? `${truthsDir}/verify.md`;
}

/**
 * Changelog-delta confirmation — `weavedoc-verify` owns the human-confirmation
 * step that appends the `confirmed:` marker.
 *
 * The two modes are the skill's own graded responses (훑어보기 / 항목별로
 * 나열해줘): blanket records one marker for the whole delta, itemized walks the
 * blocks. Neither is offered as a default, because a blanket confirmation is a
 * real claim about work the reader may not have read.
 */
export function deltaConfirmPrompt(mode: WeavedocDeltaConfirmMode): string {
  return mode === 'blanket'
    ? `weavedoc verify: Confirm the unconfirmed changelog delta. Render every block since the last confirmation with the judgment set highlighted, then record my confirmation.`
    : `weavedoc verify: Walk me through the unconfirmed changelog delta one block at a time so I can rule on each, starting with the judgment set.`;
}

/**
 * Question answer — an answer is EVIDENCE, so it enters through `weavedoc-gather`
 * as a `user-answer` material rather than being written into questions.md as
 * prose. That routing is the skill contract's, not a choice made here.
 *
 * The answer exists nowhere but this prompt, so it is NOT flattened or bounded
 * (see flattenForPrompt): it rides as a JSON string literal, which keeps the
 * message on one line while carrying every line break and character verbatim.
 */
export function questionAnswerPrompt(questionText: string, answer: string): string {
  return (
    `weavedoc gather: Here is my answer to an open question in questions.md — ` +
    `Q: "${flattenForPrompt(questionText)}" · A (JSON string, verbatim): ${JSON.stringify(answer)}. ` +
    `Record it, line breaks included, as a user-answer material and close the question.`
  );
}

/**
 * Gap disposition — `weavedoc-gaps` resolves each gap fill-or-accept, and both
 * halves stay on the table because "unfinished" is meant to become a decision.
 * A fill flows on through gather/map; this prompt only starts it.
 */
export function gapDispositionPrompt(gapText: string, disposition: WeavedocGapDisposition): string {
  const quoted = `"${flattenForPrompt(gapText)}"`;
  return disposition === 'fill'
    ? `weavedoc gaps: Fill this open gap: ${quoted}. Ask me for whatever the fill needs, then run it through the normal pipeline.`
    : `weavedoc gaps: Accept this open gap as a deliberate decision: ${quoted}. Take my reason and move it to the accepted section.`;
}

/**
 * Legacy re-attest — the way out of the "records not counted as evidence"
 * notice. A v1-migrated verify ledger leaves materials `legacy-unbound`: real
 * history that binds no bytes, unverified until a re-verify pass re-attests
 * them. `weavedoc-verify` owns that pass, and two of its rules are spelled into
 * the prompt because they are the ones a session cold-started from a button
 * would most plausibly skip: targets are picked by RISK PRIORITY and never
 * wholesale (the skill's own scope doctrine), and a verdict only binds when
 * `attest` records it — the frontmatter flag alone is the v1 signal that got
 * the mine here. No ids are carried: `scope` computes the owed set from disk,
 * and a list frozen into a button would go stale the moment it was right.
 */
export function legacyReattestPrompt(): string {
  return (
    `weavedoc verify: Re-verify the legacy-unbound materials: their v1 verify-ledger rows are history that binds no bytes, so they stay unverified until re-attested. ` +
    `Read the owed set from scope, pick targets by risk priority (final-cited · high-risk · research/adopted/derived first — never wholesale), and record each verdict with attest so it is digest-bound.`
  );
}
