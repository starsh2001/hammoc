/**
 * WeavedocTruthRow - one truth card in the mine browser (Epic 45, Story 45.3; WeaveDoc 0.12.0 schema 4)
 *
 * A row shows what the card CLAIMS and how the bundled runtime judges it now:
 * the category badge, and — when the card may not be used — the blockers in the
 * runtime's own words. Expanding it shows the rest of that judgment (the four
 * axes in a compact line, what a verification state does not vouch for, the
 * primary citation, the evidence counts) and, on request, the evidence itself.
 *
 * Schema-4 cards have no body (handoff §1): the quotes a card rests on live in
 * the evidence files, and the expanded row reads them only when the user opens
 * the evidence disclosure — an audit view of source lines, never an answer.
 *
 * Row click = expand · file open = its own mini-button with stopPropagation
 * (SM Decision 1, the GrovespecTreeCard idiom). Putting both on one click makes
 * "I meant to peek and it navigated away" a permanent misfire.
 *
 * The expansion state lives in the browser, not here, so the browser can reset
 * it with its filters. This component is therefore controlled.
 *
 * Badge SHORT LABELS are literal contract tokens, never translated — they are
 * the same strings `pull` and `index.md` print after a claim, and a user can
 * only search or quote back a spelling that matches. The explanatory prose is
 * translated. `전문` (full text) is Hammoc's own display badge, so that label IS
 * translated, as are the category names (the raw word rides in the tooltip).
 * [Source: WeaveDoc runtime .weavedoc/bin/lib/core.mjs#truthLabels]
 */

import { useTranslation } from 'react-i18next';
import { ChevronRight, FileText } from 'lucide-react';
import type { WeavedocMaterial, WeavedocTruth } from '@hammoc/shared';

import { useFileStore } from '../../../stores/fileStore.js';
import {
  highlightSegments,
  sourceColor,
  truthBadges,
  type WeavedocBadge,
} from '../../../utils/weavedocMine.js';
import { WeavedocBlockers, WeavedocCategoryBadge, axesLine } from './WeavedocJudgment.js';
import { WeavedocTruthEvidence } from './WeavedocTruthEvidence.js';

// ---------------------------------------------------------------------------
// Badge presentation
// ---------------------------------------------------------------------------

const BADGE_TONE: Record<string, string> = {
  asOf: 'bg-gray-100 dark:bg-surface-subtle text-gray-500 dark:text-gray-400 font-mono',
  derived: 'bg-gray-100 dark:bg-surface-subtle text-gray-600 dark:text-gray-300',
  // The one variant the contract warns about gets the warning tint.
  derivedUndeclared: 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300',
  adopted: 'bg-indigo-100 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300',
  planStage: 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300',
  retractedSource: 'bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300',
  fullText: 'bg-violet-100 dark:bg-violet-900/30 text-violet-600 dark:text-violet-300',
};

/** The exact tokens the WeaveDoc label function emits. Not translated. */
function badgeLabel(badge: WeavedocBadge): string | null {
  switch (badge.key) {
    case 'asOf':
      return `as_of: ${badge.value ?? ''}`;
    case 'derived':
      return 'DERIVED';
    case 'adopted':
      return 'ADOPTED';
    case 'planStage':
      return 'PLAN-STAGE SOURCE';
    case 'retractedSource':
      return 'RETRACTED SOURCE';
    default:
      // fullText carries Hammoc display wording instead (see below).
      return null;
  }
}

/**
 * The full contract sentence, spelled as the mine's own writers spell it. Shown
 * in the expanded area so the row and `pull` output read identically. The
 * display badge has no contract line — it is not part of that vocabulary.
 */
function badgeContractLine(badge: WeavedocBadge): string | null {
  switch (badge.key) {
    case 'asOf':
      return ` (as_of: ${badge.value ?? ''})`;
    case 'derived':
      if (badge.variant === 'assumes') return ` [DERIVED — assumes ${badge.value ?? ''}]`;
      if (badge.variant === 'none') return ' [DERIVED — declares no unstated assumptions]';
      return ' [DERIVED — assumptions NOT DECLARED; open the file before reuse]';
    case 'adopted':
      return ' [ADOPTED — machine-proposed, user-accepted]';
    case 'planStage':
      return ' [PLAN-STAGE SOURCE — never evidence of use]';
    case 'retractedSource':
      return ' [RETRACTED SOURCE]';
    default:
      return null;
  }
}

/** i18n key for the explanation shown on hover. */
function badgeHintKey(badge: WeavedocBadge): string {
  if (badge.key === 'derived') {
    return `overview.weavedocMine.badge.derived.${badge.variant ?? 'undeclared'}`;
  }
  return `overview.weavedocMine.badge.${badge.key}`;
}

function badgeTone(badge: WeavedocBadge): string {
  if (badge.key === 'derived' && badge.variant === 'undeclared') return BADGE_TONE.derivedUndeclared;
  return BADGE_TONE[badge.key];
}

function Highlighted({ text, query }: { text: string; query: string }) {
  return (
    <>
      {highlightSegments(text, query).map((segment, i) =>
        segment.match ? (
          <mark
            key={i}
            className="bg-violet-200/70 dark:bg-violet-500/40 text-inherit rounded-[2px] px-[1px]"
          >
            {segment.text}
          </mark>
        ) : (
          <span key={i}>{segment.text}</span>
        ),
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Row
// ---------------------------------------------------------------------------

interface WeavedocTruthRowProps {
  truth: WeavedocTruth;
  /** Joined by the browser — the two source badges come only from this. */
  sourceMaterial?: WeavedocMaterial;
  /** The status payload's materials — the evidence view names each entry's material. */
  materials: readonly WeavedocMaterial[];
  projectSlug: string;
  query: string;
  expanded: boolean;
  onToggle: () => void;
}

export function WeavedocTruthRow({
  truth,
  sourceMaterial,
  materials,
  projectSlug,
  query,
  expanded,
  onToggle,
}: WeavedocTruthRowProps) {
  const { t } = useTranslation('common');
  const openFile = useFileStore((s) => s.requestFileNavigation);
  const badges = truthBadges(truth, sourceMaterial);
  const contractLine = badges
    .map(badgeContractLine)
    .filter((line): line is string => line !== null)
    .join('');
  const { judgment } = truth;
  const cite = judgment?.cite;
  const citeLocation = cite?.location ?? undefined;

  return (
    <div
      data-testid={`weavedoc-truth-${truth.id}`}
      onClick={onToggle}
      className={`rounded-lg border bg-white dark:bg-surface-sunken cursor-pointer transition-colors hover:border-gray-300 dark:hover:border-surface-line-strong ${
        truth.fullText
          ? 'border-l-2 border-l-violet-500 border-gray-200 dark:border-surface-line'
          : 'border-gray-200 dark:border-surface-line'
      }`}
    >
      {/* The keyboard/ARIA button lives on the head only: on the outer div the
          expanded detail would be swallowed into the button's name. The outer
          onClick keeps the mouse target the whole row. */}
      <div
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        aria-label={`${truth.id} ${truth.claim}`}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggle();
          }
        }}
        className="flex items-start gap-3 px-3 py-2.5 rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500"
      >
        <span className="text-[11px] font-mono text-gray-400 dark:text-gray-500 pt-0.5 shrink-0">
          {truth.id}
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-sm text-gray-800 dark:text-gray-100 leading-snug">
            <Highlighted text={truth.claim} query={query} />
          </div>
          <div className="flex flex-wrap items-center gap-1 mt-1.5">
            <WeavedocCategoryBadge judgment={judgment} testId={`weavedoc-truth-category-${truth.id}`} />
            {truth.tags.map((tag) => (
              <span
                key={tag}
                className="text-[10px] px-1.5 py-0.5 rounded bg-gray-100 dark:bg-surface-subtle text-gray-500 dark:text-gray-400"
              >
                <Highlighted text={tag} query={query} />
              </span>
            ))}
            {(truth.source !== undefined || citeLocation !== undefined) && (
              <span className="text-[10px] text-gray-400 dark:text-gray-500 flex items-center gap-1 ml-1">
                {truth.source !== undefined && (
                  <span
                    className="w-1.5 h-1.5 rounded-full"
                    style={{ background: sourceColor(truth.source) }}
                  />
                )}
                <span>{[truth.source, citeLocation].filter((part) => part !== undefined).join(' · ')}</span>
              </span>
            )}
            {badges.map((badge) => {
              const label = badgeLabel(badge);
              return (
                <span
                  key={`${badge.key}-${badge.variant ?? ''}`}
                  data-testid={`weavedoc-badge-${badge.key}`}
                  title={t(badgeHintKey(badge), { value: badge.value ?? '' })}
                  className={`text-[10px] px-1.5 py-0.5 rounded ${badgeTone(badge)}`}
                >
                  {label ?? t(`overview.weavedocMine.badge.${badge.key}Label`)}
                </span>
              );
            })}
            {judgment !== undefined && !judgment.eligible && (
              <WeavedocBlockers blockers={judgment.blockers} testId={`weavedoc-truth-blockers-${truth.id}`} />
            )}
          </div>
        </div>
        <button
          onClick={(e) => {
            // The row's expand click and the file action never share one click.
            e.stopPropagation();
            openFile(projectSlug, truth.filePath);
          }}
          aria-label={t('overview.weavedocMine.openFile')}
          title={truth.filePath}
          className="shrink-0 mt-0.5 text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 cursor-pointer"
        >
          <FileText className="w-3.5 h-3.5" />
        </button>
        <ChevronRight
          className={`w-4 h-4 shrink-0 mt-0.5 text-gray-400 dark:text-gray-500 transition-transform ${
            expanded ? 'rotate-90' : ''
          }`}
        />
      </div>

      {expanded && (
        <div className="px-3 pb-3 pt-0" data-testid={`weavedoc-truth-detail-${truth.id}`}>
          <div className="rounded-md bg-gray-50 dark:bg-surface-well border border-gray-200 dark:border-surface-line-subtle p-3 space-y-1">
            {contractLine !== '' && (
              <div className="text-[11px] font-mono text-gray-500 dark:text-gray-400">{contractLine}</div>
            )}
            {truth.derivedFrom !== undefined && truth.derivedFrom.length > 0 && (
              <p className="text-[11px] text-gray-600 dark:text-gray-300">
                {t('overview.weavedocJudgment.derivedFrom', { ids: truth.derivedFrom.join(', ') })}
              </p>
            )}
            {judgment === undefined ? (
              <p data-testid={`weavedoc-truth-unjudged-${truth.id}`} className="text-[11px] text-gray-600 dark:text-gray-300">
                {t('overview.weavedocCategoryHint.unjudged')}
              </p>
            ) : (
              <>
                <p className="text-[11px] text-gray-600 dark:text-gray-300">
                  <span className="text-gray-500 dark:text-gray-400">{t('overview.weavedocJudgment.title')}: </span>
                  <span data-testid={`weavedoc-truth-axes-${truth.id}`} className="font-mono">
                    {axesLine(judgment.axes)}
                  </span>
                </p>
                {judgment.verification?.limit && (
                  <p className="text-[11px] text-gray-500 dark:text-gray-400 break-words">{judgment.verification.limit}</p>
                )}
                {cite && (
                  <p className="text-[11px] text-gray-600 dark:text-gray-300 break-words">
                    {t('overview.weavedocJudgment.cite', {
                      cite: [cite.material, cite.title, cite.location].filter((part) => part !== null && part !== '').join(' · '),
                    })}
                  </p>
                )}
                {judgment.evidence && (
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">
                    {t('overview.weavedocJudgment.evidence', judgment.evidence)}
                  </p>
                )}
                {(judgment.conflicts?.length ?? 0) > 0 && (
                  <p className="text-[11px] text-red-700 dark:text-red-300">
                    {t('overview.weavedocJudgment.conflicts', { ids: judgment.conflicts!.join(', ') })}
                  </p>
                )}
              </>
            )}
            <WeavedocTruthEvidence truthId={truth.id} projectSlug={projectSlug} materials={materials} />
          </div>
        </div>
      )}
    </div>
  );
}
