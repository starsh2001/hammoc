/**
 * GrovespecSpecDocsCard - spec 3-layer / backlog document card (Epic 42,
 * Story 42.4)
 *
 * Mirrors the DocumentStatusCard row idioms over `specDocs` from the status
 * response (consume-only — no extra fetch, 42.1 contract): the three core
 * documents (brief · conventions · tree) with open-file path buttons, the
 * frozen ref/ directory, and the deliverables/backlog section (tasks count,
 * brownfield backlog files, running review cycles). Absence handling is
 * three-tiered (SM Decision 7): core = red X + amber badge, ref = gray
 * optional circle, findings/restructuring = row omitted entirely ("created
 * only when non-empty" — absence is the normal state). Directory rows never
 * open (requestFileNavigation is a file-open contract, SM Decision 9) and
 * there is no create-agent button — `grovespec init` is recommended by the
 * next-step card instead (SM Decision 8).
 */

import { useTranslation } from 'react-i18next';
import {
  Activity,
  CheckCircle,
  Circle,
  ClipboardList,
  FileText,
  FolderOpen,
  History,
  Lock,
  XCircle,
} from 'lucide-react';
import type { GrovespecStatusResponse } from '@hammoc/shared';

import { useFileStore } from '../../../stores/fileStore.js';

interface GrovespecSpecDocsCardProps {
  data: GrovespecStatusResponse;
  projectSlug: string;
}

/** Last path segment — the resolved config path names the actual file. */
export function baseName(path: string): string {
  const segments = path.split('/').filter(Boolean);
  return segments[segments.length - 1] ?? path;
}

/**
 * Directory label — the server keeps a configured trailing slash (the bundled
 * template and the contract defaults both end in `/`), so mark the path as a
 * directory only when it does not already end in one.
 */
export function dirLabel(path: string): string {
  return path.endsWith('/') ? path : `${path}/`;
}

/** The three core documents — brief · conventions · tree. Shared with the format-2 card. */
export function GrovespecCoreDocRows({
  docs,
  projectSlug,
}: {
  docs: Array<{ exists: boolean; path: string }>;
  projectSlug: string;
}) {
  const { t } = useTranslation('common');
  const openFile = useFileStore((s) => s.requestFileNavigation);
  return (
    <>
      {docs.map((doc) => (
        <div key={doc.path} className="flex items-center gap-2 py-1 px-2 -mx-2 rounded-md">
          {doc.exists ? (
            <CheckCircle className="w-4 h-4 text-green-600 dark:text-green-400 flex-shrink-0" />
          ) : (
            <XCircle className="w-4 h-4 text-red-600 dark:text-red-400 flex-shrink-0" />
          )}
          <span className="font-semibold text-gray-900 dark:text-white">{baseName(doc.path)}</span>
          <span className="flex-1" />
          {doc.exists ? (
            <button
              onClick={() => openFile(projectSlug, doc.path)}
              className="text-xs font-mono text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:underline cursor-pointer truncate max-w-[55%]"
            >
              {doc.path}
            </button>
          ) : (
            <span className="text-xs px-2 py-0.5 bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 rounded-full">
              {t('overview.grovespecDocs.missing')}
            </span>
          )}
        </div>
      ))}
    </>
  );
}

/**
 * Closed milestones — one retro record each; none yet is the normal state of a
 * first milestone, so the row is omitted. Shared with the format-2 card.
 */
export function GrovespecRetroRecordsRow({
  records,
  projectSlug,
}: {
  records: Array<{ path: string }>;
  projectSlug: string;
}) {
  const { t } = useTranslation('common');
  const openFile = useFileStore((s) => s.requestFileNavigation);
  if (records.length === 0) return null;
  return (
    <div data-testid="grovespec-retro-records" className="flex items-start gap-2 py-1 px-2 -mx-2 rounded-md">
      <History className="w-4 h-4 text-gray-500 dark:text-gray-400 flex-shrink-0 mt-0.5" />
      <span className="text-gray-700 dark:text-gray-200 flex-shrink-0">
        {t('overview.grovespecDocs.retroRecords')}
      </span>
      <span className="flex-1" />
      <span className="flex flex-wrap justify-end gap-x-2 gap-y-0.5">
        {records.map((r) => (
          <button
            key={r.path}
            onClick={() => openFile(projectSlug, r.path)}
            title={r.path}
            className="text-xs font-mono text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:underline cursor-pointer"
          >
            {baseName(r.path)}
          </button>
        ))}
      </span>
    </div>
  );
}

export function GrovespecSpecDocsCard({ data, projectSlug }: GrovespecSpecDocsCardProps) {
  const { t } = useTranslation('common');
  const openFile = useFileStore((s) => s.requestFileNavigation);
  const { specDocs, reviews, config } = data;

  const coreDocs = [specDocs.brief, specDocs.conventions, specDocs.tree];
  const coreDone = coreDocs.filter((d) => d.exists).length;
  const reviewInProgress = reviews.filter((r) => r.status === 'in-progress').length;
  const retroRecords = data.milestone?.records ?? [];

  const backlogRows = [
    { doc: specDocs.findings, labelKey: 'overview.grovespecDocs.backlogFindings' },
    { doc: specDocs.restructuring, labelKey: 'overview.grovespecDocs.backlogRestructuring' },
  ].filter((row) => row.doc.exists);

  return (
    <div className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <FileText className="w-5 h-5 text-gray-600 dark:text-gray-300" />
          <h2 className="font-semibold text-gray-900 dark:text-white">
            {t('overview.grovespecDocs.title')}
          </h2>
        </div>
        <span className="text-xs px-2 py-0.5 rounded-full bg-gray-100 dark:bg-surface-subtle text-gray-500 dark:text-gray-300">
          {t('overview.grovespecDocs.coreCount', { done: coreDone, total: coreDocs.length })}
        </span>
      </div>

      <div className="space-y-1 text-sm">
        {/* Core three documents — DocRow idiom */}
        <GrovespecCoreDocRows docs={coreDocs} projectSlug={projectSlug} />

        {/* ref/ — frozen originals; a directory, so no open action (SM Decision 9) */}
        <div className="flex items-center gap-2 py-1 px-2 -mx-2 rounded-md">
          {specDocs.ref.exists ? (
            <>
              <Lock className="w-4 h-4 text-teal-500 dark:text-teal-400 flex-shrink-0" />
              <span className="text-gray-700 dark:text-gray-200">{t('overview.grovespecDocs.refFrozen')}</span>
              <span className="flex-1" />
              <span className="text-xs font-mono text-gray-500 dark:text-gray-400 truncate max-w-[55%]">
                {specDocs.ref.path} · {t('overview.grovespecDocs.refCount', { count: specDocs.ref.fileCount })}
              </span>
            </>
          ) : (
            <>
              <Circle className="w-4 h-4 text-gray-400 dark:text-gray-500 flex-shrink-0" />
              <span className="text-gray-500 dark:text-gray-400">ref/</span>
            </>
          )}
        </div>

        {/* Deliverables / backlog */}
        <div className="border-t border-gray-300 dark:border-surface-line mt-2 pt-2 space-y-1">
          <p className="text-[11px] uppercase tracking-wider font-medium text-gray-500 dark:text-gray-400 mb-1">
            {t('overview.grovespecDocs.deliverables')}
          </p>

          <div className="flex items-center gap-2 py-1 px-2 -mx-2 rounded-md">
            <FolderOpen className="w-4 h-4 text-gray-500 dark:text-gray-400 flex-shrink-0" />
            <span className="min-w-0 text-gray-700 dark:text-gray-200">{dirLabel(config.paths.tasks)}</span>
            <span className="text-xs text-gray-500 dark:text-gray-400">
              {t('overview.grovespecDocs.taskCount', { count: specDocs.taskFileCount })}
            </span>
          </div>

          {backlogRows.map(({ doc, labelKey }) => (
            <div key={doc.path} className="flex items-center gap-2 py-1 px-2 -mx-2 rounded-md">
              <ClipboardList className="w-4 h-4 text-gray-500 dark:text-gray-400 flex-shrink-0" />
              <span className="text-gray-700 dark:text-gray-200">{baseName(doc.path)}</span>
              <span className="text-xs text-gray-500 dark:text-gray-400">{t(labelKey)}</span>
              <span className="flex-1" />
              <button
                onClick={() => openFile(projectSlug, doc.path)}
                className="text-xs font-mono text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:underline cursor-pointer truncate max-w-[40%]"
              >
                {doc.path}
              </button>
            </div>
          ))}

          <div className="flex items-center gap-2 py-1 px-2 -mx-2 rounded-md">
            <Activity className="w-4 h-4 text-gray-500 dark:text-gray-400 flex-shrink-0" />
            <span className="min-w-0 text-gray-700 dark:text-gray-200">{dirLabel(config.paths.review)}</span>
            <span className="text-xs text-gray-500 dark:text-gray-400">
              {t('overview.grovespecDocs.reviewInProgress', { count: reviewInProgress })}
            </span>
          </div>

          <GrovespecRetroRecordsRow records={retroRecords} projectSlug={projectSlug} />
        </div>
      </div>
    </div>
  );
}
