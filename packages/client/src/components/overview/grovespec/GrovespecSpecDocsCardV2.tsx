/**
 * GrovespecSpecDocsCardV2 - the spec documents and records of a format-2
 * (GroveSpec 1.0) project, in the format-1 card's row idioms.
 *
 * The core three documents and the retro records render exactly as in format
 * 1 (shared rows). What format 2 changed is the rest: the intent records under
 * `paths.ref` are a dated series; the backlog is issue files the board shows
 * (so the row links to the board instead of naming a backlog document); work
 * packages are files of their own; versions are records `grovespec-release`
 * writes. Directory rows still never open — requestFileNavigation is a
 * file-open contract — and nothing here writes.
 */

import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Activity, Circle, ClipboardList, FileText, FolderOpen, Lock, Package, Tag } from 'lucide-react';
import type { GrovespecStatusResponseV2 } from '@hammoc/shared';

import { useFileStore } from '../../../stores/fileStore.js';
import { baseName, dirLabel, GrovespecCoreDocRows, GrovespecRetroRecordsRow } from './GrovespecSpecDocsCard.js';

/** The version kinds `grovespec release add` records — an unknown one renders verbatim. */
const RELEASE_KINDS = new Set(['inhouse', 'test', 'service']);

const ROW = 'flex items-center gap-2 py-1 px-2 -mx-2 rounded-md';
const ICON = 'w-4 h-4 text-gray-500 dark:text-gray-400 flex-shrink-0';
const NOTE = 'text-xs text-gray-500 dark:text-gray-400';

interface GrovespecSpecDocsCardV2Props {
  data: GrovespecStatusResponseV2;
  projectSlug: string;
}

export function GrovespecSpecDocsCardV2({ data, projectSlug }: GrovespecSpecDocsCardV2Props) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const openFile = useFileStore((s) => s.requestFileNavigation);
  const { specDocs, reviews, config, releases } = data;
  const k = (key: string) => `overview.grovespecDocsV2.${key}`;

  const coreDocs = [specDocs.brief, specDocs.conventions, specDocs.tree];
  const coreDone = coreDocs.filter((d) => d.exists).length;
  const reviewInProgress = reviews.filter((r) => r.status === 'in-progress').length;
  // The package list and the open-issue count are the runtime's; unanswered,
  // their empty defaults would read as "none" — only the file counts are said.
  const answered = data.runtimeProblem === undefined;

  return (
    <div className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5" data-testid="grovespec-docs-v2">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <FileText className="w-5 h-5 text-gray-600 dark:text-gray-300" />
          <h2 className="font-semibold text-gray-900 dark:text-white">{t('overview.grovespecDocs.title')}</h2>
        </div>
        <span className="text-xs px-2 py-0.5 rounded-full bg-gray-100 dark:bg-surface-subtle text-gray-500 dark:text-gray-300">
          {t('overview.grovespecDocs.coreCount', { done: coreDone, total: coreDocs.length })}
        </span>
      </div>

      <div className="space-y-1 text-sm">
        <GrovespecCoreDocRows docs={coreDocs} projectSlug={projectSlug} />

        {/* The intent records — frozen: a later plan adds a dated record, never edits one. */}
        <div className={ROW} data-testid="grovespec-docs-v2-ref">
          {specDocs.ref.exists ? (
            <>
              <Lock className="w-4 h-4 text-teal-500 dark:text-teal-400 flex-shrink-0" />
              <span className="text-gray-700 dark:text-gray-200">{t(k('ref'))}</span>
              <span className="flex-1" />
              <span className="text-xs font-mono text-gray-500 dark:text-gray-400 truncate max-w-[55%]">
                {dirLabel(specDocs.ref.path)} · {t('overview.grovespecDocs.refCount', { count: specDocs.ref.fileCount })}
              </span>
            </>
          ) : (
            <>
              <Circle className="w-4 h-4 text-gray-400 dark:text-gray-500 flex-shrink-0" />
              <span className="text-gray-500 dark:text-gray-400">{t(k('refNone'))}</span>
              <span className="flex-1" />
              <span className="text-xs font-mono text-gray-400 dark:text-gray-500 truncate max-w-[55%]">
                {dirLabel(specDocs.ref.path)}
              </span>
            </>
          )}
        </div>

        <div className="border-t border-gray-300 dark:border-surface-line mt-2 pt-2 space-y-1">
          <p className="text-[11px] uppercase tracking-wider font-medium text-gray-500 dark:text-gray-400 mb-1">
            {t('overview.grovespecDocs.deliverables')}
          </p>

          <div className={ROW}>
            <FolderOpen className={ICON} />
            <span className="min-w-0 text-gray-700 dark:text-gray-200">{dirLabel(config.paths.specs)}</span>
            <span className={NOTE}>{t('overview.grovespecDocs.taskCount', { count: specDocs.taskFileCount })}</span>
          </div>

          <div className={ROW} data-testid="grovespec-docs-v2-packages">
            <Package className={ICON} />
            <span className="min-w-0 text-gray-700 dark:text-gray-200">{dirLabel(specDocs.packages.path)}</span>
            {answered && <span className={NOTE}>{t(k('packageCount'), { count: data.packages.length })}</span>}
          </div>

          {/* The backlog is issue files; the board is where they are read and moved. */}
          <div className={ROW} data-testid="grovespec-docs-v2-issues">
            <ClipboardList className={ICON} />
            <span className="min-w-0 text-gray-700 dark:text-gray-200">{dirLabel(specDocs.issues.path)}</span>
            <span className={NOTE}>
              {!specDocs.issues.exists
                ? t(k('issueNone'))
                : answered
                  ? t(k('issueCount'), { open: data.backlog.issues, total: specDocs.issues.fileCount })
                  : t(k('issueFiles'), { count: specDocs.issues.fileCount })}
            </span>
            <span className="flex-1" />
            <button
              type="button"
              onClick={() => navigate(`/project/${projectSlug}/board`)}
              className="text-xs text-blue-600 dark:text-blue-400 hover:underline cursor-pointer flex-shrink-0"
            >
              {t(k('openBoard'))}
            </button>
          </div>

          <div className={ROW}>
            <Activity className={ICON} />
            <span className="min-w-0 text-gray-700 dark:text-gray-200">{dirLabel(config.paths.review)}</span>
            <span className={NOTE}>{t('overview.grovespecDocs.reviewInProgress', { count: reviewInProgress })}</span>
          </div>

          {/* Versions made so far, oldest first — none yet is the normal state. */}
          {releases.length > 0 && (
            <div data-testid="grovespec-releases" className="flex items-start gap-2 py-1 px-2 -mx-2 rounded-md">
              <Tag className={`${ICON} mt-0.5`} />
              <span className="text-gray-700 dark:text-gray-200 flex-shrink-0">{t(k('releases'))}</span>
              <span className="flex-1" />
              <ul className="flex flex-col items-end gap-0.5 min-w-0">
                {releases.map((r) => (
                  <li key={r.path} className="flex flex-wrap justify-end items-baseline gap-x-2 text-xs min-w-0">
                    <span className="text-gray-600 dark:text-gray-300">
                      {RELEASE_KINDS.has(r.kind) ? t(k(`releaseKind.${r.kind}`)) : r.kind}
                    </span>
                    <button
                      type="button"
                      onClick={() => openFile(projectSlug, r.path)}
                      title={r.path}
                      className="font-mono text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:underline cursor-pointer break-words text-right"
                    >
                      {r.name || baseName(r.path)}
                    </button>
                    {r.date && <span className="text-gray-400 dark:text-gray-500 tabular-nums">{r.date}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <GrovespecRetroRecordsRow records={data.retro.records} projectSlug={projectSlug} />
        </div>
      </div>
    </div>
  );
}
