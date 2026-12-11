/**
 * WeavedocMaterialDetail - one material, from its original to the cards it
 * grounds (WeaveDoc 0.11.0)
 *
 * The drill-down a material row opens, in the order the material went through
 * the mine: original → converted copy → search fragments → linked truths. It
 * answers "how far did the file I put in get", and every step says what the
 * mine actually records:
 *
 *  - The fragments are computed when this opens, by the bundled runtime, from
 *    `converted.md` as it is now. They are the same cut a search makes, and no
 *    file records them — so the step says that instead of showing a
 *    "fragmented" state nothing ever wrote.
 *  - A material that answers from its own lines is complete with no cards; the
 *    truths step says so rather than reading empty as unfinished.
 *  - A selected coverage record is what was asked for, printed in map's own
 *    words — not a partial extraction.
 *
 * Observe / navigate only: files open in the editor, nothing is written.
 */

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FileText, Loader2, RefreshCw } from 'lucide-react';
import type { WeavedocMaterial, WeavedocMaterialFragmentsAnswer, WeavedocStatus } from '@hammoc/shared';

import { useFileStore } from '../../../stores/fileStore.js';
import { methodologyStatusApi } from '../../../services/api/methodologyStatus.js';
import { weavedocArtifactPath } from '../../../utils/weavedocArtifacts.js';
import { originalPath, type WeavedocMaterialTruths } from '../../../utils/weavedocMaterials.js';
import { LABELLED_ORIGINS } from '../../../utils/weavedocFragments.js';
import { WeavedocFragmentRow } from './WeavedocFragmentRow.js';

interface WeavedocMaterialDetailProps {
  material: WeavedocMaterial;
  data: WeavedocStatus;
  projectSlug: string;
  linked: WeavedocMaterialTruths | undefined;
}

type FragmentsState =
  | { phase: 'loading' }
  | { phase: 'done'; answer: WeavedocMaterialFragmentsAnswer }
  | { phase: 'error'; message: string };

function Step({ index, title, children }: { index: number; title: string; children: React.ReactNode }) {
  return (
    <section className="relative pl-6">
      <span className="absolute left-0 top-0 w-4 h-4 rounded-full bg-violet-100 dark:bg-violet-900/40 text-violet-700 dark:text-violet-300 text-[10px] font-semibold flex items-center justify-center">
        {index}
      </span>
      <h4 className="text-xs font-semibold text-gray-800 dark:text-gray-100 mb-1">{title}</h4>
      {children}
    </section>
  );
}

/**
 * The origins that never have a filesystem original (FORMATS.md `origin` /
 * `source_path`): only for these does an empty originals list mean "came in
 * without a file". `file` and `research` keep `source.*` in the material
 * folder, and the server also lists nothing when it cannot read the folder —
 * so for every other origin (or none) an empty list must not name a reason
 * (RU-04.2.2 v2 verify18 #30). `source_path` cannot decide this: the fileless
 * origins put a non-path handle there too.
 */
const FILELESS_ORIGINS: ReadonlySet<string> = new Set(['conversation', 'user-answer', 'prior-doc']);

const linkClass =
  'inline-flex items-center gap-1 text-[11px] font-mono text-gray-600 dark:text-gray-300 hover:text-violet-600 dark:hover:text-violet-400 hover:underline cursor-pointer break-all text-left';

export function WeavedocMaterialDetail({ material, data, projectSlug, linked }: WeavedocMaterialDetailProps) {
  const { t } = useTranslation('common');
  const openFile = useFileStore((s) => s.requestFileNavigation);
  const [nonce, setNonce] = useState(0);
  const [fragments, setFragments] = useState<FragmentsState>({ phase: 'loading' });
  const retracted = material.status === 'retracted';
  const truthPaths = new Map(data.truths.map((truth) => [truth.id, truth.filePath]));

  useEffect(() => {
    let cancelled = false;
    setFragments({ phase: 'loading' });
    methodologyStatusApi
      .getWeavedocMaterialFragments(projectSlug, material.id)
      .then((answer) => {
        if (!cancelled) setFragments({ phase: 'done', answer });
      })
      .catch((err: unknown) => {
        if (!cancelled) setFragments({ phase: 'error', message: err instanceof Error ? err.message : String(err) });
      });
    return () => {
      cancelled = true;
    };
    // `data` is deliberately absent: a status refresh does not re-cut the material; the button does.
  }, [projectSlug, material.id, nonce]);

  const extracted = linked?.extracted ?? [];
  const corroborating = linked?.corroborating ?? [];
  // Absent from an older (pre-0.11.0) server — no originals listed, and the truths meaning.
  const originals = material.originals ?? [];
  const truthsBasis = material.answerBasis !== 'fragments';

  return (
    <div data-testid={`weavedoc-material-detail-${material.id}`} className="mt-2 mb-1 space-y-3 border-l-2 border-violet-200 dark:border-violet-800/60 pl-3">
      {/* 1. original */}
      <Step index={1} title={t('overview.weavedocMaterialDetail.steps.original')}>
        {originals.length > 0 ? (
          <div className="flex flex-wrap gap-x-3 gap-y-0.5">
            {originals.map((name) => (
              <button key={name} onClick={() => openFile(projectSlug, originalPath(material, name))} className={linkClass}>
                <FileText className="w-3 h-3 flex-shrink-0" />
                {name}
              </button>
            ))}
          </div>
        ) : (
          <p className="text-[11px] text-gray-500 dark:text-gray-400">
            {material.origin !== undefined && FILELESS_ORIGINS.has(material.origin)
              ? t('overview.weavedocMaterialDetail.noOriginal')
              : t('overview.weavedocMaterialDetail.noOriginalMissing')}
          </p>
        )}
        <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-[11px]">
          {material.sourcePath !== undefined && (
            <>
              <dt className="text-gray-500 dark:text-gray-400">{t('overview.weavedocMaterialDetail.sourcePath')}</dt>
              <dd className="text-gray-700 dark:text-gray-200 break-all">{material.sourcePath}</dd>
            </>
          )}
          {(material.origin !== undefined || material.format !== undefined) && (
            <>
              <dt className="text-gray-500 dark:text-gray-400">{t('overview.weavedocMaterialDetail.originFormat')}</dt>
              <dd className="text-gray-700 dark:text-gray-200">
                {[material.origin, material.format].filter(Boolean).join(' · ')}
              </dd>
            </>
          )}
          {!retracted && (
            <>
              <dt className="text-gray-500 dark:text-gray-400">{t('overview.weavedocMaterials.intakeTitle')}</dt>
              <dd className="text-gray-700 dark:text-gray-200">{material.intake}</dd>
            </>
          )}
        </dl>
        {/* The labels every fragment of this material carries (FORMATS output contract rule 4) —
            said once here, since the fragment rows below sit under this material. */}
        {(material.stage === 'plan' || LABELLED_ORIGINS.has(material.origin ?? '') || (material.dated ?? '') !== '') && (
          <p data-testid={`weavedoc-material-labels-${material.id}`} className="mt-1 text-[11px] break-words">
            {[
              material.stage === 'plan' && (
                <span key="plan" className="text-amber-700 dark:text-amber-300">{t('overview.weavedocFragment.planStage')}</span>
              ),
              LABELLED_ORIGINS.has(material.origin ?? '') && (
                <span key="origin" className={material.origin === 'research' ? 'text-amber-700 dark:text-amber-300' : 'text-gray-600 dark:text-gray-300'}>
                  {t(`overview.weavedocFragment.origin.${material.origin}`)}
                </span>
              ),
              (material.dated ?? '') !== '' && (
                <span key="dated" className="text-gray-600 dark:text-gray-300">
                  {t('overview.weavedocFragment.dated', { date: material.dated })}
                </span>
              ),
            ]
              .filter(Boolean)
              .flatMap((label, i) => (i === 0 ? [label] : [<span key={`sep${i}`}> · </span>, label]))}
          </p>
        )}
      </Step>

      {/* 2. converted copy */}
      <Step index={2} title={t('overview.weavedocMaterialDetail.steps.converted')}>
        <button onClick={() => openFile(projectSlug, material.filePath)} className={linkClass}>
          <FileText className="w-3 h-3 flex-shrink-0" />
          {material.filePath}
        </button>
        <p className="mt-0.5 text-[11px] text-gray-600 dark:text-gray-300">
          {material.status !== undefined && <span className="font-mono">status: {material.status}</span>}
          {!retracted && (
            <>
              {material.status !== undefined && ' · '}
              {t(`overview.weavedocMaterials.conversion.${material.verification}`)} —{' '}
              {t(`overview.weavedocMaterialDetail.conversionHint.${material.verification}`)}
            </>
          )}
        </p>
        {material.summary !== undefined && (
          <p className="mt-0.5 text-[11px] text-gray-500 dark:text-gray-400 break-words">{material.summary}</p>
        )}
      </Step>

      {/* 3. search fragments — computed now, never a stored state */}
      <Step index={3} title={t('overview.weavedocMaterialDetail.steps.fragments')}>
        <p className="text-[11px] text-gray-500 dark:text-gray-400 mb-1">
          {t('overview.weavedocMaterialDetail.fragmentsNote')}{' '}
          {truthsBasis && t('overview.weavedocMaterialDetail.fragmentsTruthOnly')}
        </p>
        {fragments.phase === 'loading' && (
          <p className="flex items-center gap-1.5 text-[11px] text-violet-600 dark:text-violet-400">
            <Loader2 className="w-3 h-3 animate-spin" />
            {t('overview.weavedocMaterialDetail.fragmentsLoading')}
          </p>
        )}
        {/* Recompute is the one way to cut the material again (a status refresh does
            not), so it stays on every settled outcome — a timeout, a network error
            or a refusal is where it is needed most. */}
        {fragments.phase !== 'loading' && (
          <div className="flex items-center gap-2 mb-1">
            {fragments.phase === 'done' && fragments.answer.ok && (
              <span data-testid="weavedoc-material-fragment-count" className="text-[11px] text-gray-600 dark:text-gray-300">
                {t('overview.weavedocMaterialDetail.fragmentsCount', { count: fragments.answer.fragments.length })}
              </span>
            )}
            <button
              data-testid="weavedoc-material-fragments-recompute"
              onClick={() => setNonce((n) => n + 1)}
              className="inline-flex items-center gap-1 text-[11px] text-gray-500 dark:text-gray-400 hover:text-violet-600 dark:hover:text-violet-400 cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
              {t('overview.weavedocMaterialDetail.recompute')}
            </button>
          </div>
        )}
        {fragments.phase === 'error' && (
          <p className="text-[11px] text-red-700 dark:text-red-300">
            {t('overview.weavedocMaterialDetail.fragmentsFailed', { message: fragments.message })}
          </p>
        )}
        {fragments.phase === 'done' && !fragments.answer.ok && (
          <p data-testid="weavedoc-material-fragments-refused" className="text-[11px] text-gray-600 dark:text-gray-300">
            {t(`overview.weavedocRuntime.refused.${fragments.answer.reason}`)}
            {fragments.answer.message !== undefined && ` (${fragments.answer.message})`}
          </p>
        )}
        {fragments.phase === 'done' && fragments.answer.ok && (
          <>
            {/* Only a fragment-answering material has an answer the rulings could change;
                a truth-only one already says its lines are leads (the note above). */}
            {!truthsBasis && !fragments.answer.effectsKnown && (
              <p className="text-[11px] text-amber-700 dark:text-amber-300 mb-1">
                {t('overview.weavedocMaterialDetail.effectsUnreadable')}
              </p>
            )}
            {fragments.answer.pending.map((p) => (
              <p key={p.key} className="text-[11px] text-amber-700 dark:text-amber-300 mb-1 break-words">
                {t('overview.weavedocMaterialDetail.pending', { reason: p.reason })}
              </p>
            ))}
            {fragments.answer.corrections.map((c, i) => (
              <p key={`${c.by}-${i}`} className="text-[11px] text-gray-600 dark:text-gray-300 mb-1 break-words">
                {t(
                  c.scope === 'section'
                    ? 'overview.weavedocMaterialDetail.correctedSection'
                    : 'overview.weavedocMaterialDetail.correctedUnclear',
                  { by: c.by, section: c.section || '—' },
                )}
              </p>
            ))}
            {/* Bounded, never cut: every fragment stays reachable. */}
            <div className="space-y-1.5 max-h-96 overflow-y-auto pr-1">
              {fragments.answer.fragments.map((fragment) => (
                <WeavedocFragmentRow
                  key={fragment.cite}
                  fragment={fragment}
                  projectSlug={projectSlug}
                  filePath={material.filePath}
                  truthPath={(id) => truthPaths.get(id)}
                />
              ))}
            </div>
          </>
        )}
      </Step>

      {/* 4. linked truths and the extraction record */}
      <Step index={4} title={t('overview.weavedocMaterialDetail.steps.truths')}>
        {extracted.length === 0 && corroborating.length === 0 ? (
          <p data-testid="weavedoc-material-no-truths" className="text-[11px] text-gray-600 dark:text-gray-300">
            {t(
              !truthsBasis
                ? 'overview.weavedocMaterialDetail.noTruthsFragments'
                : 'overview.weavedocMaterialDetail.noTruths',
            )}
          </p>
        ) : (
          <div className="space-y-1">
            {[
              { key: 'extracted', list: extracted },
              { key: 'corroborating', list: corroborating },
            ]
              .filter((group) => group.list.length > 0)
              .map((group) => (
                <div key={group.key}>
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">
                    {t(`overview.weavedocMaterialDetail.${group.key}`, { count: group.list.length })}
                  </p>
                  <ul className="space-y-0.5">
                    {group.list.map((truth) => (
                      <li key={truth.id} className="flex flex-wrap items-baseline gap-x-2 text-[11px]">
                        <button onClick={() => openFile(projectSlug, truth.filePath)} className={linkClass}>
                          {truth.id}
                        </button>
                        <span className="text-gray-700 dark:text-gray-200 break-words min-w-0">{truth.claim}</span>
                        <span className="text-gray-400 dark:text-gray-500">
                          {t(`overview.weavedocDistribution.${truth.verification}`)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
          </div>
        )}
        <div className="mt-1.5 text-[11px]">
          <span className="text-gray-500 dark:text-gray-400">{t('overview.weavedocMaterialDetail.coverageTitle')}: </span>
          <span data-testid="weavedoc-material-coverage" className="text-gray-700 dark:text-gray-200">
            {t(`overview.weavedocMaterialDetail.coverage.${material.coverage?.mode ?? 'none'}`)}
          </span>
          {material.coverage !== undefined && (
            <>
              <button
                onClick={() => openFile(projectSlug, weavedocArtifactPath(data.config, 'coverage'))}
                className="ml-2 text-[11px] font-mono text-gray-500 dark:text-gray-400 hover:underline cursor-pointer"
              >
                coverage.md
              </button>
              {material.coverage.lines.length > 0 && (
                <pre className="mt-1 text-[11px] whitespace-pre-wrap break-words font-mono text-gray-600 dark:text-gray-300 bg-gray-100/70 dark:bg-surface-sunken rounded px-2 py-1">
                  {material.coverage.lines.join('\n')}
                </pre>
              )}
            </>
          )}
        </div>
      </Step>
    </div>
  );
}
