/**
 * WeaveDoc offer derivation (Epic 45, Story 45.2; moved to @hammoc/shared in Story 61.13 — the
 * Hammoc methodology tools offer the same skills)
 *
 * Sibling of grovespecRecommendations' computeGrovespecNextSteps. Pure
 * display-side derivation on top of the server contract: every count already
 * arrives rolled up in `derived` (Story 45.1), so this module derives only the
 * two things the offer card needs — the mine's phase and the offer list. It
 * never re-counts a collection (Epic 45 hard constraint 7: census parity holds
 * in exactly ONE place, the server) and never writes anything back — the
 * dashboard is observe / navigate / launch-a-session only.
 *
 * "Machine offers, human decides" (Epic 45 hard constraint 5): what comes out
 * of here is what the user CAN now do, never an instruction. The wording lives
 * in the card; this module only picks which skills are on the table.
 *
 * The primary slot is Hammoc's one editorial addition to the upstream contract
 * (the CLI's `available` block lists and never picks — a dashboard owes a
 * starting point). Its rule, in order: an OPEN CONFLICT outranks the phase,
 * because it is the one thing that blocks shipping; otherwise the phase's next
 * step. Owner ruling 2026-08-25: promote the ruling, demote — never hide — the
 * phase offer.
 *
 * `init` is offered ONLY in the `uninitialized` phase. SM Decision 7 left it out
 * on the grounds that the `.weavedoc/` marker means init has run — but installing
 * the runtime from the methodology picker plants the marker without a mine, so a
 * fresh project needs `init` as its one offer. On an initialized mine re-invoking
 * it means "change the setup", not "start here", and it stays off the card.
 */

import { WEAVEDOC_DOC_STATUSES, type WeavedocStatus } from '../types/weavedocStatus.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Display-only phase:
 *  - uninitialized — runtime installed, `weavedoc init` not run yet → init
 *  - empty       — nothing in the mine at all → gather materials first
 *  - extracting  — materials are in but no truth cards yet, and a material
 *                  still owes extraction → map
 *  - mine-ready  — the mine can answer (truths exist, or every material answers
 *                  from its own lines — 0.11.0), no documents yet → plan the
 *                  first document
 *  - documenting — everything else; the primary offer follows the least
 *                  progressed non-done document
 */
export type WeavedocPhase = 'uninitialized' | 'empty' | 'extracting' | 'mine-ready' | 'documenting';

/**
 * Offer keys map onto the WeaveDoc skills this card can launch — 1:1 except
 * `conflicts`, which ALSO launches `weavedoc map`: conflict ruling is map's
 * step 5 (lay the candidates before the user, apply their ruling), not a skill
 * of its own. The separate key exists because the card must say "rule on the
 * conflicts", not "extract truths", when that is what the session is for.
 */
export type WeavedocOfferKey =
  | 'init'
  | 'conflicts'
  | 'gather'
  | 'map'
  | 'plan'
  | 'write'
  | 'review'
  | 'refine'
  | 'verify'
  | 'gaps';

export interface WeavedocOffer {
  /** The card maps this to its icon and its i18n title/description. */
  key: WeavedocOfferKey;
  /**
   * Bare `weavedoc *` plain ask, no argument (SM Decision 6). WeaveDoc skills
   * read the mine on disk and resolve their own target, so an argument would
   * invent a syntax the skill does not know. Plain-ask grammar (upstream README:
   * 'Ask Claude Code or Codex: "weavedoc init"') — the one form both harnesses
   * run, since Codex has no slash-command grammar and discovers the same skills
   * at `.agents/skills`.
   */
  skillCommand: string;
  primary?: boolean;
  /**
   * The count of work actually waiting behind a conditional offer — unmined
   * materials for `map`, unverified cards for `verify`, originals waiting in the
   * inbox for `gather`. The card renders it as the reason this offer is up ("N
   * materials with no truth extracted yet"), which is why an offer with no
   * waiting work is absent rather than shown with a zero. Undefined on the
   * primary (its reason is the phase) and on the always-available `gaps` audit
   * (a truth-bearing mine can always be swept).
   */
  reasonCount?: number;
  /**
   * `verify` only: live materials whose conversion verification is unrecorded,
   * stale or failed — the conversion a fragments-basis answer leans on.
   */
  reasonMaterials?: number;
  /**
   * `map` only: a propagation run is owed (0.11.0, map's propagation-only
   * action) — the number of documents it would mark for re-review. Set on any
   * map offer, the primary included, because owed propagation is a reason of
   * its own beside the phase.
   */
  propagationDocuments?: number;
}

export interface WeavedocOffersResult {
  phase: WeavedocPhase;
  offers: WeavedocOffer[];
}

/** Primary + at most three conditional offers; anything past this is trimmed off the tail. */
const MAX_OFFERS = 4;

/** The next step a non-done document is waiting for. `stale` re-runs the fidelity gate. */
const DOC_NEXT_OFFER: Record<string, WeavedocOfferKey> = {
  planned: 'write',
  drafting: 'review',
  reviewing: 'refine',
  stale: 'review',
};

// ---------------------------------------------------------------------------
// Phase detection
// ---------------------------------------------------------------------------

function detectPhase(status: WeavedocStatus): WeavedocPhase {
  const { truths, materials, documents } = status.derived.counts;
  if (truths === 0 && materials === 0) return 'empty';
  // No cards is "extracting" only while extraction is owed — and what is owed is
  // the extraction ledger's to say, never the card count: coverage records a
  // material as done with zero cards (every element skipped with a reason, a
  // selected map that needed none), and a material that answers from its own
  // lines owes none at all (0.11.0). The server's unmined list already reads
  // both, so it alone decides.
  if (truths === 0 && status.derived.unminedMaterialIds.length > 0) return 'extracting';
  if (documents === 0) return 'mine-ready';
  return 'documenting';
}

/**
 * The `documenting` primary: the least progressed non-done document's next step.
 *
 * "Least progressed" is not a new ordering — it is the contract's own
 * `WEAVEDOC_DOC_STATUSES` array index (SM Decision 12), so the display never
 * runs ahead of the shared type. Ties keep the server's document order
 * (Array.prototype.sort is stable). `stale` sits at the END of that array, so a
 * mine holding both `planned` and `stale` offers `write` — intended: the
 * urgency of a stale document is already carried by the human-turn card, and
 * letting two cards fight over the same signal leaves the user without a
 * single source of truth.
 *
 * Documents whose verbatim `status` falls outside the array (or is absent) drop
 * out of the candidate set — and when the set empties for ANY reason (every doc
 * done · every status out of the map · no status at all) the primary folds to
 * `plan`, so the primary slot is never left vacant.
 */
function documentingPrimary(status: WeavedocStatus): WeavedocOfferKey {
  const rank = (docStatus: string | undefined): number =>
    docStatus === undefined ? -1 : (WEAVEDOC_DOC_STATUSES as readonly string[]).indexOf(docStatus);

  const candidate = status.documents
    .filter((doc) => doc.status !== 'done' && rank(doc.status) >= 0)
    .sort((a, b) => rank(a.status) - rank(b.status))[0];

  const nextStep = candidate?.status === undefined ? undefined : DOC_NEXT_OFFER[candidate.status];
  return nextStep ?? 'plan';
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export function computeWeavedocOffers(status: WeavedocStatus): WeavedocOffersResult {
  if (status.mineVersion.state === 'uninitialized') {
    return { phase: 'uninitialized', offers: [{ key: 'init', skillCommand: 'weavedoc init', primary: true }] };
  }
  const phase = detectPhase(status);
  const { counts, verification, openItems } = status.derived;
  const unmined = status.derived.unminedMaterialIds.length;
  // Owed propagation is map's propagation-only action (0.11.0 — `status` lists
  // it under map). `null` (it could not be computed) is not a reason.
  const propagationDocuments =
    openItems.propagationOwed === true ? (status.propagation?.documents.length ?? 0) : undefined;
  const mapReasons = {
    ...(propagationDocuments !== undefined && { propagationDocuments }),
  };

  const phaseKey: WeavedocOfferKey =
    phase === 'empty'
      ? 'gather'
      : phase === 'extracting'
        ? 'map'
        : phase === 'mine-ready'
          ? 'plan'
          : documentingPrimary(status);

  const offers: WeavedocOffer[] = [];

  // An open conflict outranks the phase: it is the one thing that blocks
  // shipping (CONFLICT-OPEN — consecrate refuses), so ruling on it is what the
  // primary slot recommends. The phase's own step stays on the table, demoted —
  // upstream keeps plan/write legal while conflicts are open (write even
  // drafts around them and batches the rulings), so hiding it would invent a
  // gate the contract does not have. `null` (state unreadable) is NOT a count:
  // unknown conflicts never claim the primary, the fail-closed banner and the
  // human-turn card carry that state.
  if (openItems.conflicts !== null && openItems.conflicts > 0) {
    offers.push({
      key: 'conflicts',
      skillCommand: 'weavedoc map',
      primary: true,
      reasonCount: openItems.conflicts,
    });
    offers.push({
      key: phaseKey,
      skillCommand: `weavedoc ${phaseKey}`,
      // A demoted map keeps its own waiting-work reason when there is one.
      ...(phaseKey === 'map' && unmined > 0 && { reasonCount: unmined }),
      ...(phaseKey === 'map' && mapReasons),
    });
  } else {
    offers.push({
      key: phaseKey,
      skillCommand: `weavedoc ${phaseKey}`,
      primary: true,
      ...(phaseKey === 'map' && mapReasons),
    });
  }

  // Conditional offers, fixed order — each one appears ONLY with work actually
  // waiting, so a clean mine does not carry a full slate of dead buttons (the
  // "list everything legal" trap the CLI's `available` block names explicitly).
  // The dedup guard replaces the old "suppress map while extracting" special
  // case: whatever the slots above already offer is never offered twice.
  const has = (key: WeavedocOfferKey) => offers.some((offer) => offer.key === key);

  // `gather` with originals waiting in the inbox — the runtime's gather row (a
  // file sitting there is work not started). In the `empty` phase it is the
  // primary already.
  const inbox = status.inbox?.length ?? 0;
  if (inbox > 0 && !has('gather')) {
    offers.push({ key: 'gather', skillCommand: 'weavedoc gather', reasonCount: inbox });
  }
  // `map` rides the server's unmined count — materials no truth cites by either
  // axis, fragments-basis materials never among them — not the raw material
  // total, so a fully-extracted mine drops it; owed propagation brings it back.
  if ((unmined > 0 || propagationDocuments !== undefined) && !has('map')) {
    offers.push({
      key: 'map',
      skillCommand: 'weavedoc map',
      ...(unmined > 0 && { reasonCount: unmined }),
      ...mapReasons,
    });
  }
  const unverified =
    verification.truths.unrecorded + verification.truths.stale + verification.truths.failed;
  const unverifiedMaterials =
    verification.materials.unrecorded + verification.materials.stale + verification.materials.failed;
  if (unverified > 0 || unverifiedMaterials > 0) {
    offers.push({
      key: 'verify',
      skillCommand: 'weavedoc verify',
      reasonCount: unverified,
      ...(unverifiedMaterials > 0 && { reasonMaterials: unverifiedMaterials }),
    });
  }
  // `gaps` is the one always-available offer: sweeping a truth-bearing mine for
  // missing pieces is legal work at any time, never a backlog item, so it
  // carries no waiting-count reason.
  if (counts.truths > 0) {
    offers.push({ key: 'gaps', skillCommand: 'weavedoc gaps' });
  }

  return { phase, offers: offers.slice(0, MAX_OFFERS) };
}
