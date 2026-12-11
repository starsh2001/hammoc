/**
 * WeavedocMaterialsCard - the materials table (Epic 45, Story 45.4; WeaveDoc
 * 0.11.0 material-centric rework)
 *
 * One row per original the mine holds, with the four things a person asks of
 * it, each its own column-chip:
 *
 *  1. search — can a search find its lines now? Fragments are cut from
 *     `converted.md` at search time, so a readable copy IS readiness; there is
 *     no "fragmented" step and none is shown. A file still in the inbox has no
 *     copy yet ("waiting for conversion"); a retracted material is withheld.
 *  2. answer basis — `fragments` (its own lines may ground an answer) or
 *     `truths` (only its cards answer). A material written before the field
 *     has none and keeps the truths meaning.
 *  3. truths curated from it — and how: a full extraction, a selected one
 *     (only what a document or a correction asked for), or none. A material
 *     that answers from its own lines with no cards is complete, not behind:
 *     only a truths-basis material with no record and no card is owed work.
 *  4. conversion verification — verified, not yet verified, verification
 *     failed, and changed since verified are four different states and stay
 *     four different chips.
 *
 * A row opens the drill-down (WeavedocMaterialDetail): original → converted
 * copy → fragments → linked truths. Observe / navigate only — nothing here
 * writes a WeaveDoc artifact.
 *
 * Kept from the catalog card it replaces: `materials[]` frontmatter is the
 * render source and catalog.md is compared on the id set alone (SM Decision
 * 5); the intake distribution stays a full-width line under the title; a
 * retracted material carries no intake or verification reading (those fields
 * are LIVE MATERIALS ONLY — a gray default there manufactures a judgment
 * nobody made); server order is kept.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Boxes, ChevronRight, FileText, Inbox } from 'lucide-react';
import {
  weavedocCanonId,
  type WeavedocIntake,
  type WeavedocMaterial,
  type WeavedocStatus,
  type WeavedocVerification,
} from '@hammoc/shared';

import { useFileStore } from '../../../stores/fileStore.js';
import { sourceColor } from '../../../utils/weavedocMine.js';
import { weavedocArtifactPath, type WeavedocMaterialsFocus } from '../../../utils/weavedocArtifacts.js';
import {
  curationOf,
  originalName,
  searchReadiness,
  truthsByMaterial,
  type WeavedocCurationKind,
  type WeavedocSearchReadiness,
} from '../../../utils/weavedocMaterials.js';
import { WeavedocMaterialDetail } from './WeavedocMaterialDetail.js';

interface WeavedocMaterialsCardProps {
  data: WeavedocStatus;
  projectSlug: string;
  /** A human-turn jump: open the rows carrying that attention chip and scroll here. */
  focus?: WeavedocMaterialsFocus | null;
}

/** Display order for the intake distribution — the five values partition the live materials. */
const INTAKE_ORDER: readonly WeavedocIntake[] = [
  'anchored',
  'declared',
  'no-source',
  'legacy-unbound',
  'undeclared',
];

const CHIP = 'text-[10px] px-1.5 py-0.5 rounded flex-shrink-0 whitespace-nowrap';
const GRAY = 'bg-gray-100 dark:bg-surface-subtle text-gray-600 dark:text-gray-300';
const GREEN = 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300';
const AMBER = 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300';
const RED = 'bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300';
const VIOLET = 'bg-violet-100 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300';
const BLUE = 'bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300';

const SEARCH_TONE: Record<WeavedocSearchReadiness, string> = { searchable: BLUE, unratified: GRAY, withheld: RED };

const CURATION_TONE: Record<WeavedocCurationKind, string> = {
  full: GREEN,
  selected: VIOLET,
  legacy: GRAY,
  carded: GRAY,
  'not-needed': GREEN,
  owed: AMBER,
  unratified: GRAY,
  withdrawn: GRAY,
};

const CONVERSION_TONE: Record<WeavedocVerification, string> = {
  verified: GREEN,
  unrecorded: GRAY,
  failed: RED,
  stale: AMBER,
  'legacy-unbound': VIOLET,
};

export function WeavedocMaterialsCard({ data, projectSlug, focus }: WeavedocMaterialsCardProps) {
  const { t } = useTranslation('common');
  const openFile = useFileStore((s) => s.requestFileNavigation);
  const { materials, catalog, config, derived, effects } = data;
  // Absent from an older (pre-0.11.0) server: no inbox list, no effects read.
  const inbox = data.inbox ?? [];
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const cardRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());

  const intakeParts = INTAKE_ORDER.filter((kind) => derived.intake[kind] > 0).map(
    (kind) => `${kind} ${derived.intake[kind]}`,
  );

  const linkedByMaterial = useMemo(() => truthsByMaterial(data.truths), [data.truths]);

  // A ruling or correction the runtime could not resolve keeps a material's
  // section (or all of it) from answering — the row says so; the detail says where.
  // An unclear correction is flagged only where it changes an answer — on a
  // material that answers from its own lines — the set the server counts for
  // the human-turn row.
  // A material can be both; the chip names the ruling first, while a jump opens
  // every material its row counted — so the two sets stay separate.
  const attention = useMemo(() => {
    const answering = new Set(
      materials
        .filter((m) => m.status !== 'retracted' && m.answerBasis === 'fragments')
        .map((m) => weavedocCanonId(m.id) ?? m.id),
    );
    const pending = new Set(
      (effects?.displaced ?? []).filter((d) => d.state === 'pending').map((d) => d.material),
    );
    const unclear = new Set(
      (effects?.corrections ?? [])
        .filter((c) => c.scope === 'needs-check' && answering.has(c.target))
        .map((c) => c.target),
    );
    return { pending, unclear };
  }, [effects, materials]);
  const flagOf = (canonId: string): 'pending' | 'unclear' | undefined =>
    attention.pending.has(canonId) ? 'pending' : attention.unclear.has(canonId) ? 'unclear' : undefined;

  // Seeded with the signal present at MOUNT, as the documents card does: the
  // signal lives in page state, so a card remounted by the gate (or a project
  // switch) must not read an old jump as a new one.
  const lastNonce = useRef<number | null>(focus?.nonce ?? null);
  useEffect(() => {
    if (!focus || focus.nonce === lastNonce.current) return;
    lastNonce.current = focus.nonce;
    const ids = attention[focus.attention];
    const targets = materials.filter((m) => ids.has(weavedocCanonId(m.id) ?? m.id));
    setOpen((prev) => {
      const next = new Set(prev);
      for (const m of targets) next.add(m.id);
      return next;
    });
    // The list is its own height-limited scroll box: scrolling the card only
    // brings its head into view, leaving a row far down a long list hidden
    // inside the box. Scrolling the first named row moves the box and the page
    // together. Its top does not depend on its own (or any later) expansion.
    const row = targets.length > 0 ? rowRefs.current.get(targets[0].id) : undefined;
    (row ?? cardRef.current)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [focus, attention, materials]);

  // Id sets only (SM Decision 5) — the generated index is a cross-check, not a
  // second source of truth for what a material says about itself. Compared in
  // canonical form (`m5` and `m005` are one id, as the server treats them);
  // each side still prints its own spelling.
  const catalogDiff = useMemo(() => {
    if (!catalog.exists) return null;
    const canon = (id: string) => weavedocCanonId(id) ?? id;
    const catalogIds = new Set(catalog.rows.map((row) => canon(row.id)));
    const materialIds = new Set(materials.map((material) => canon(material.id)));
    return {
      notIndexed: materials.filter((m) => !catalogIds.has(canon(m.id))).map((m) => m.id),
      notMaterial: [...new Set(catalog.rows.map((row) => row.id))].filter((id) => !materialIds.has(canon(id))),
    };
  }, [catalog, materials]);

  const mismatched =
    catalogDiff !== null && (catalogDiff.notIndexed.length > 0 || catalogDiff.notMaterial.length > 0);

  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const renderMaterial = (material: WeavedocMaterial) => {
    const retracted = material.status === 'retracted';
    const expanded = open.has(material.id);
    const linked = linkedByMaterial.get(weavedocCanonId(material.id) ?? material.id);
    const readiness = searchReadiness(material);
    const curation = curationOf(material, data, linked);
    const cards = (linked?.extracted.length ?? 0) + (linked?.corroborating.length ?? 0);
    const original = originalName(material);
    const flag = flagOf(weavedocCanonId(material.id) ?? material.id);
    // Absent from an older (pre-0.11.0) server — the truths meaning, as an absent field has.
    const basis = material.answerBasis ?? 'truths';
    const meta = [material.role, material.origin].filter((part): part is string => part !== undefined);
    return (
      <div
        key={material.id}
        ref={(el) => {
          if (el) rowRefs.current.set(material.id, el);
          else rowRefs.current.delete(material.id);
        }}
        data-testid={`weavedoc-material-${material.id}`}
        className={`py-1 px-2 -mx-2 rounded-md ${retracted ? 'bg-red-50 dark:bg-red-900/20' : ''}`}
      >
        <div className="flex items-start gap-1">
          {/* WRAPPING row, never a clipping one: whatever no longer fits moves to
              the next line whole, so a phone never crushes the title to "E…" or
              pushes the chips off the card edge. */}
          <button
            data-testid={`weavedoc-material-toggle-${material.id}`}
            onClick={() => toggle(material.id)}
            aria-expanded={expanded}
            className="flex-1 min-w-0 flex flex-wrap items-center gap-x-2 gap-y-1 text-left cursor-pointer"
          >
            <ChevronRight
              className={`w-3.5 h-3.5 flex-shrink-0 text-gray-400 dark:text-gray-500 transition-transform ${expanded ? 'rotate-90' : ''}`}
            />
            <span className="w-2 h-2 rounded-full flex-shrink-0" style={{ background: sourceColor(material.id) }} />
            <span className="text-[11px] font-mono text-gray-400 dark:text-gray-500 flex-shrink-0">{material.id}</span>
            {material.title !== undefined && (
              <span
                className={`text-sm truncate max-w-full ${retracted ? 'text-red-700 dark:text-red-300' : 'text-gray-800 dark:text-gray-100'}`}
                title={material.title}
              >
                {material.title}
              </span>
            )}
            {meta.length > 0 && (
              <span className="text-[11px] text-gray-500 dark:text-gray-400 flex-shrink-0">{meta.join(' · ')}</span>
            )}
            {original !== undefined && (
              <span
                data-testid={`weavedoc-material-original-${material.id}`}
                className="text-[11px] font-mono text-gray-400 dark:text-gray-500 truncate max-w-full"
                title={material.sourcePath}
              >
                {original}
              </span>
            )}
            <span className="ml-auto flex flex-wrap items-center justify-end gap-1">
              <span
                data-testid={retracted ? `weavedoc-material-retracted-${material.id}` : `weavedoc-material-search-${material.id}`}
                title={t(`overview.weavedocMaterials.searchHint.${readiness}`)}
                className={`${CHIP} ${SEARCH_TONE[readiness]}`}
              >
                {t(`overview.weavedocMaterials.search.${readiness}`)}
              </span>
              {!retracted && (
                <span
                  data-testid={`weavedoc-material-basis-${material.id}`}
                  title={t(`overview.weavedocMaterials.basisHint.${basis}`)}
                  className={`${CHIP} ${basis === 'fragments' ? VIOLET : GRAY}`}
                >
                  {t(`overview.weavedocMaterials.basis.${basis}`)}
                </span>
              )}
              {curation !== 'withdrawn' && (
                <span
                  data-testid={`weavedoc-material-curation-${material.id}`}
                  title={t(`overview.weavedocMaterials.curationHint.${curation}`)}
                  className={`${CHIP} ${CURATION_TONE[curation]}`}
                >
                  {t(`overview.weavedocMaterials.curation.${curation}`, { count: cards })}
                </span>
              )}
              {!retracted && (
                <span
                  data-testid={`weavedoc-material-conversion-${material.id}`}
                  title={t(`overview.weavedocMaterialDetail.conversionHint.${material.verification}`)}
                  className={`${CHIP} ${CONVERSION_TONE[material.verification]}`}
                >
                  {t(`overview.weavedocMaterials.conversion.${material.verification}`)}
                </span>
              )}
              {flag !== undefined && !retracted && (
                <span data-testid={`weavedoc-material-attention-${material.id}`} className={`${CHIP} ${AMBER}`}>
                  {t(`overview.weavedocMaterials.attention.${flag}`)}
                </span>
              )}
            </span>
          </button>
          <button
            onClick={() => openFile(projectSlug, material.filePath)}
            aria-label={t('overview.weavedocMaterials.openFile')}
            title={material.filePath}
            className="mt-0.5 flex-shrink-0 text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 cursor-pointer"
          >
            <FileText className="w-3.5 h-3.5" />
          </button>
        </div>
        {expanded && <WeavedocMaterialDetail material={material} data={data} projectSlug={projectSlug} linked={linked} />}
      </div>
    );
  };

  return (
    <div
      ref={cardRef}
      data-testid="weavedoc-materials-card"
      className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5"
    >
      {/* The intake distribution is a FULL-WIDTH line under the title row, not
          a sibling column beside the controls: squeezed next to them, a phone
          folded it into a one-word-per-line column (observed on a real mine). */}
      <div className="mb-3">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 min-w-0">
            <Boxes className="w-5 h-5 text-gray-600 dark:text-gray-300 flex-shrink-0" />
            <h2 className="font-semibold text-gray-900 dark:text-white truncate">
              {t('overview.weavedocMaterials.title')}
            </h2>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            <button
              onClick={() => openFile(projectSlug, weavedocArtifactPath(config, 'intakeLedger'))}
              className="text-[11px] font-mono text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:underline cursor-pointer"
            >
              {t('overview.weavedocMaterials.openIntakeLedger')}
            </button>
            <span className="text-xs px-2 py-0.5 rounded-full bg-gray-100 dark:bg-surface-subtle text-gray-500 dark:text-gray-300">
              {t('overview.weavedocMaterials.countPill', { count: derived.counts.materials })}
            </span>
          </div>
        </div>
        <p data-testid="weavedoc-materials-legend" className="text-[11px] text-gray-500 dark:text-gray-400 mt-1">
          {t('overview.weavedocMaterials.legend')}
        </p>
        {intakeParts.length > 0 && (
          <p
            data-testid="weavedoc-intake-distribution"
            className="text-[11px] text-gray-500 dark:text-gray-400 mt-0.5"
          >
            {t('overview.weavedocMaterials.intakeTitle')} · {intakeParts.join(' · ')}
          </p>
        )}
      </div>

      {/* Catalog cross-check — absent index, or a divergent id set. Two matching
          sets draw nothing: that is the normal state of a real mine. */}
      {!catalog.exists && (
        <p
          data-testid="weavedoc-catalog-absent"
          className="text-[11px] text-gray-500 dark:text-gray-400 mb-2"
        >
          {t('overview.weavedocMaterials.catalogAbsent')}
        </p>
      )}
      {catalog.exists && (
        <div className="flex items-center gap-2 mb-2">
          <button
            onClick={() => openFile(projectSlug, weavedocArtifactPath(config, 'catalog'))}
            className="text-[11px] font-mono text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:underline cursor-pointer"
          >
            {t('overview.weavedocMaterials.openCatalog')}
          </button>
          {mismatched && catalogDiff !== null && (
            <span
              data-testid="weavedoc-catalog-mismatch"
              className="text-[11px] text-amber-700 dark:text-amber-300"
            >
              {[
                catalogDiff.notIndexed.length > 0 &&
                  t('overview.weavedocMaterials.catalogNotIndexed', {
                    ids: catalogDiff.notIndexed.join(', '),
                  }),
                catalogDiff.notMaterial.length > 0 &&
                  t('overview.weavedocMaterials.catalogNotMaterial', {
                    ids: catalogDiff.notMaterial.join(', '),
                  }),
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          )}
        </div>
      )}

      {materials.length === 0 && inbox.length === 0 ? (
        <p data-testid="weavedoc-materials-empty" className="text-sm text-gray-500 dark:text-gray-300 py-2">
          {t('overview.weavedocMaterials.empty')}
        </p>
      ) : (
        // Height-limited, never truncated: a cut list reads as "that is all"
        // (SM Decision 10). Server order is kept — no re-sorting. The rows' -mx-2
        // bleed lives inside this box's own padding (-mx-2 pl-2 pr-3): a scroll
        // box clips what sticks out of it and scrolls sideways by the rest.
        <div data-testid="weavedoc-materials-list" className="space-y-0.5 max-h-[70vh] overflow-y-auto -mx-2 pl-2 pr-3">
          {materials.map(renderMaterial)}
          {/* Originals gather has not converted yet — no material, no copy, so
              nothing to search or curate. Listed so a file put in the inbox is
              never invisible. */}
          {inbox.map((name) => (
            <div
              key={`inbox-${name}`}
              data-testid={`weavedoc-inbox-${name}`}
              className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1 px-2 -mx-2 rounded-md"
            >
              <Inbox className="w-3.5 h-3.5 flex-shrink-0 text-gray-400 dark:text-gray-500" />
              <span className="text-sm text-gray-700 dark:text-gray-200 truncate max-w-full" title={`${config.paths.inbox}/${name}`}>
                {name}
              </span>
              <span className="ml-auto" />
              <span title={t('overview.weavedocMaterials.searchHint.pending')} className={`${CHIP} ${AMBER}`}>
                {t('overview.weavedocMaterials.search.pending')}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
