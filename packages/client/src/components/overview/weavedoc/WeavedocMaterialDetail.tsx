/**
 * WeavedocMaterialDetail - one material, from its original to the cards it
 * grounds (WeaveDoc 0.11.0; 0.12.0 schema 4)
 *
 * The drill-down a material row opens, in the order the material went through
 * the mine: original → converted copy → the truths grounded on it. It answers
 * "how far did the file I put in get", and every step says what the mine
 * actually records. A selected coverage record is what was asked for, printed in
 * map's own words — not a partial extraction.
 *
 * Schema 4 answers from current facts only, never from a material's own lines
 * (handoff §1), so there is no fragment step: what a card quotes from this
 * material is read from the card's evidence, in the truth browser.
 *
 * Observe / navigate only: files open in the editor, nothing is written.
 */

import { useTranslation } from 'react-i18next';
import { FileText } from 'lucide-react';
import type { WeavedocMaterial, WeavedocStatus, WeavedocTruth } from '@hammoc/shared';

import { useFileStore } from '../../../stores/fileStore.js';
import { weavedocArtifactPath } from '../../../utils/weavedocArtifacts.js';
import { LABELLED_ORIGINS, originalPath } from '../../../utils/weavedocMaterials.js';
import { WeavedocCategoryBadge } from './WeavedocJudgment.js';

interface WeavedocMaterialDetailProps {
  material: WeavedocMaterial;
  data: WeavedocStatus;
  projectSlug: string;
  /** Cards whose `source` or primary citation is this material. */
  linked: readonly WeavedocTruth[] | undefined;
}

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
  const retracted = material.status === 'retracted';
  const truths = linked ?? [];
  // Absent from an older (pre-0.11.0) server — no originals listed.
  const originals = material.originals ?? [];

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
        {/* The labels every fact grounded on this material carries (FORMATS output contract rule 4). */}
        {(material.stage === 'plan' || LABELLED_ORIGINS.has(material.origin ?? '') || (material.dated ?? '') !== '') && (
          <p data-testid={`weavedoc-material-labels-${material.id}`} className="mt-1 text-[11px] break-words">
            {[
              material.stage === 'plan' && (
                <span key="plan" className="text-amber-700 dark:text-amber-300">{t('overview.weavedocMaterialDetail.planStage')}</span>
              ),
              LABELLED_ORIGINS.has(material.origin ?? '') && (
                <span key="origin" className={material.origin === 'research' ? 'text-amber-700 dark:text-amber-300' : 'text-gray-600 dark:text-gray-300'}>
                  {t(`overview.weavedocMaterialDetail.origin.${material.origin}`)}
                </span>
              ),
              (material.dated ?? '') !== '' && (
                <span key="dated" className="text-gray-600 dark:text-gray-300">
                  {t('overview.weavedocMaterialDetail.dated', { date: material.dated })}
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

      {/* 3. the truths grounded on it, and the extraction record */}
      <Step index={3} title={t('overview.weavedocMaterialDetail.steps.truths')}>
        {truths.length === 0 ? (
          <p data-testid="weavedoc-material-no-truths" className="text-[11px] text-gray-600 dark:text-gray-300">
            {t('overview.weavedocMaterialDetail.noTruths')}
          </p>
        ) : (
          <div>
            <p className="text-[11px] text-gray-500 dark:text-gray-400">
              {t('overview.weavedocMaterialDetail.linked', { count: truths.length })}
            </p>
            <ul className="space-y-0.5">
              {truths.map((truth) => (
                <li
                  key={truth.id}
                  data-testid={`weavedoc-material-truth-${truth.id}`}
                  className="flex flex-wrap items-center gap-x-2 text-[11px]"
                >
                  <button onClick={() => openFile(projectSlug, truth.filePath)} className={linkClass}>
                    {truth.id}
                  </button>
                  <span className="text-gray-700 dark:text-gray-200 break-words min-w-0">{truth.claim}</span>
                  <WeavedocCategoryBadge judgment={truth.judgment} />
                </li>
              ))}
            </ul>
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
