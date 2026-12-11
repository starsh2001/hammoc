/**
 * WeaveDoc mine-browser derivations (Epic 45, Story 45.3)
 *
 * Sibling of grovespecTree / grovespecPresentation: the pure display-side
 * derivations the truth browser needs — filtering, search highlighting, badge
 * descriptors and the source palette. No i18n keys and no Tailwind classes live
 * here (SM Decision 2): the utility does not know how anything renders, it only
 * says WHICH truths survive a slice and WHAT each row has to claim.
 *
 * It also never counts a collection for display (Epic 45 hard constraint 7 —
 * census parity holds on the server alone). The one thing callers count off
 * these functions is "how many rows are in the current slice", which is a
 * property of the slice, not a census number.
 *
 * The badge strings are a CONTRACT, not wording: `pull` and `index.md` print
 * exactly these tokens after a claim, and a reader who took a different entry
 * path must receive the same facts. The three `derived` variants are three
 * different sentences for that reason — an ABSENT `assumptions` is not the
 * empty list, and collapsing them would turn "nobody declared this" into the
 * positive declaration "there are none".
 * [Source: WeaveDoc runtime .weavedoc/bin/lib/core.mjs#truthLabels:155-169]
 */

import type { WeavedocMaterial, WeavedocTruth, WeavedocVerification } from '@hammoc/shared';

// ---------------------------------------------------------------------------
// Lenses
// ---------------------------------------------------------------------------

/**
 * v3 truth cards carry no status field, so the mockup's "status filter" is
 * replaced by lenses: perspectives DERIVED from the ledgers and the frontmatter
 * (Epic 45 AC3), never a value written on a card.
 */
export type WeavedocLens = 'all' | 'fullText' | 'recheck' | 'unverified' | 'conflict';

/** Chip order — the single source for it, so the UI cannot re-spell the set. */
export const WEAVEDOC_LENSES: readonly WeavedocLens[] = [
  'all',
  'fullText',
  'recheck',
  'unverified',
  'conflict',
] as const;

/**
 * The jump signal from the page to the browser (Story 45.2 SM Decision 2 →
 * 45.3 SM Decision 8). Declared next to the lens type because the sender and
 * the receiver would otherwise each write their own copy of the shape.
 * `nonce` exists because the same lens may be requested twice in a row and the
 * second request still has to move the view.
 */
export interface WeavedocMineFocus {
  lens: WeavedocLens;
  nonce: number;
}

/**
 * The three verification values that mean "nobody has bound this card to its
 * source recently enough". `legacy-unbound` is deliberately NOT one of them —
 * it is an exempted legacy state that the census reports separately (Epic 45
 * hard constraint 7), and Story 45.2's verify offer uses this same three-value
 * set. If the two sets diverged, the offer card would announce unverified
 * cards that this lens then refuses to show.
 */
const UNVERIFIED: ReadonlySet<WeavedocVerification> = new Set<WeavedocVerification>([
  'stale',
  'failed',
  'unrecorded',
]);

export interface WeavedocMineFilters {
  /** Single-select: a truth has exactly one source (SM Decision 5). */
  source: string | null;
  /** Multi-select, OR within the axis: tags are N:N, so AND empties the list. */
  tags: ReadonlySet<string>;
  lens: WeavedocLens;
  /** Matched against id · claim · body, case-insensitively. */
  query: string;
}

/**
 * `conflictIds` is passed in rather than read off the payload because the
 * caller owns the fail-closed decision: when `machineState.conflictsState` is
 * `'unknown'` the conflict lens is NOT computable, and an empty set here would
 * quietly render that as "no card is involved in a conflict" (SM Decision 3).
 */
export function truthMatchesLens(
  truth: WeavedocTruth,
  lens: WeavedocLens,
  conflictIds: ReadonlySet<string>,
): boolean {
  switch (lens) {
    case 'all':
      return true;
    case 'fullText':
      return truth.fullText;
    case 'recheck':
      // Type contract: "adopted + derived = the priority re-verify set".
      return truth.provenance === 'adopted' || truth.provenance === 'derived';
    case 'unverified':
      return UNVERIFIED.has(truth.verification);
    case 'conflict':
      return conflictIds.has(truth.id);
  }
}

/** Normalized once so search and highlighting can never disagree on the needle. */
function needleOf(query: string): string {
  return query.trim().toLowerCase();
}

function truthMatchesQuery(truth: WeavedocTruth, needle: string): boolean {
  if (needle === '') return true;
  return (
    truth.id.toLowerCase().includes(needle) ||
    truth.claim.toLowerCase().includes(needle) ||
    truth.body.toLowerCase().includes(needle)
  );
}

/** Does the query hit the verbatim body — i.e. must this row auto-expand (AC2)? */
export function truthMatchesBody(truth: WeavedocTruth, query: string): boolean {
  const needle = needleOf(query);
  if (needle === '') return false;
  return truth.body.toLowerCase().includes(needle);
}

/** Source AND tags AND lens AND query; OR only inside the tag axis. */
export function filterWeavedocTruths(
  truths: readonly WeavedocTruth[],
  filters: WeavedocMineFilters,
  conflictIds: ReadonlySet<string>,
): WeavedocTruth[] {
  const needle = needleOf(filters.query);
  return truths.filter((truth) => {
    if (filters.source !== null && truth.source !== filters.source) return false;
    if (filters.tags.size > 0 && !truth.tags.some((tag) => filters.tags.has(tag))) return false;
    if (!truthMatchesLens(truth, filters.lens, conflictIds)) return false;
    return truthMatchesQuery(truth, needle);
  });
}

// ---------------------------------------------------------------------------
// Search highlighting
// ---------------------------------------------------------------------------

export interface WeavedocHighlightSegment {
  text: string;
  match: boolean;
}

/**
 * Splits text into alternating plain / matched segments. The concatenation of
 * every segment is the ORIGINAL string, byte for byte — the verbatim body is
 * rendered through this, and Epic 45 hard constraint 4 forbids rewriting it
 * (no trimming, no normalizing, no markdown). An empty query yields exactly one
 * segment so callers never need a "highlight or not" branch.
 */
export function highlightSegments(text: string, query: string): WeavedocHighlightSegment[] {
  const needle = query.trim();
  if (needle === '') return [{ text, match: false }];

  const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  const segments: WeavedocHighlightSegment[] = [];
  let cursor = 0;
  for (const hit of text.matchAll(pattern)) {
    const start = hit.index ?? 0;
    if (start > cursor) segments.push({ text: text.slice(cursor, start), match: false });
    segments.push({ text: hit[0], match: true });
    cursor = start + hit[0].length;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), match: false });
  return segments.length > 0 ? segments : [{ text, match: false }];
}

// ---------------------------------------------------------------------------
// Badges
// ---------------------------------------------------------------------------

export type WeavedocBadgeKey =
  | 'asOf'
  | 'derived'
  | 'adopted'
  | 'planStage'
  | 'retractedSource'
  | 'verified'
  | 'fullText';

/**
 * The three DERIVED sentences. `assumes` carries the declared list, `none` is
 * the explicit empty list, and `undeclared` is the absent key — the only
 * variant the contract warns about, which is why the row tints it.
 */
export type WeavedocDerivedVariant = 'assumes' | 'none' | 'undeclared';

export interface WeavedocBadge {
  key: WeavedocBadgeKey;
  /** `asOf`: the verbatim date. `derived`/`assumes`: the declared assumptions. */
  value?: string;
  variant?: WeavedocDerivedVariant;
}

/**
 * Badge descriptors in CONTRACT ORDER (as_of → provenance → source stage →
 * source status), with the two display-side badges appended.
 *
 * `sourceMaterial` is the joined material — the caller does that join once for
 * the whole list. Without it the two source-derived badges are simply omitted:
 * a dangling source is a parse-level fact already carried by `parseErrors`, and
 * inventing a "source unknown" badge here would put a claim on the row that no
 * contract makes. A provenance outside the enum (`stated` included) gets no
 * provenance badge at all — the verbatim fallback.
 */
export function truthBadges(truth: WeavedocTruth, sourceMaterial?: WeavedocMaterial): WeavedocBadge[] {
  const badges: WeavedocBadge[] = [];

  if (truth.asOf !== undefined) badges.push({ key: 'asOf', value: truth.asOf });

  if (truth.provenance === 'derived') {
    const { assumptions } = truth;
    if (assumptions === undefined) {
      badges.push({ key: 'derived', variant: 'undeclared' });
    } else if (assumptions.length === 0) {
      badges.push({ key: 'derived', variant: 'none' });
    } else {
      badges.push({ key: 'derived', variant: 'assumes', value: assumptions.join(', ') });
    }
  } else if (truth.provenance === 'adopted') {
    badges.push({ key: 'adopted' });
  }

  if (sourceMaterial?.stage === 'plan') badges.push({ key: 'planStage' });
  if (sourceMaterial?.status === 'retracted') badges.push({ key: 'retractedSource' });

  if (truth.verification === 'verified') badges.push({ key: 'verified' });
  if (truth.fullText) badges.push({ key: 'fullText' });

  return badges;
}

// ---------------------------------------------------------------------------
// Source palette
// ---------------------------------------------------------------------------

/**
 * The mockup hard-coded four hexes; a real mine has dozens of materials, so the
 * colour is derived from the id instead. These are INLINE STYLE values, not
 * Tailwind classes — a dynamically built class name is purged out of the build.
 */
const SOURCE_PALETTE = [
  '#8f7fe0',
  '#4a9fd4',
  '#5fbf72',
  '#e08a4a',
  '#d97b8f',
  '#4fb3b3',
  '#b98fd4',
  '#c9a227',
] as const;

/** Deterministic: the same material id always draws the same colour. */
export function sourceColor(materialId: string): string {
  const digits = materialId.replace(/\D/g, '');
  // Ids are `mNNN`, but a mine may carry an id shaped otherwise — fall back to
  // a character sum so every id still resolves to a stable colour.
  const index =
    digits === ''
      ? [...materialId].reduce((sum, char) => sum + char.charCodeAt(0), 0)
      : Number(digits);
  return SOURCE_PALETTE[index % SOURCE_PALETTE.length];
}
