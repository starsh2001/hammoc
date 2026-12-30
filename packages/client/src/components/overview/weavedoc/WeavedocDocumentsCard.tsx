/**
 * WeavedocDocumentsCard - what came out of the mine, and what drifted (Epic 45,
 * Story 45.4)
 *
 * The mockup's document card, over the real `documents[]` payload. Its subject
 * is `stale`: the one document state that arrives because ANOTHER file changed
 * — a cited truth moved, so the document no longer matches what it quotes. That
 * is the drift this card exists to make visible.
 *
 * The empty state is PROSE, not a button (SM Decision 7). The offer card is this
 * overlay's single launch surface; a second "start a plan" button here would put
 * two sessions on one intent. The mockup's own empty state is worded the same
 * way for the same reason.
 *
 * The header pill is the one place this card counts a collection itself. That is
 * allowed precisely because `derived` has no matching value: it rolls up
 * `staleDocuments` but never breaks documents into done / drafting, so counting
 * here cannot compete with a census number that exists (SM Decision 4).
 *
 * Row order is the server's order. A stale row is NOT lifted to the top: a
 * client-side re-sort is a second source of truth about a list the server
 * already ordered.
 *
 * Schema 4: a plan names the facts it must carry (`required_truths`) beside the
 * ones it cites. A required fact the runtime judges not usable blocks the plan
 * (PLAN-REQUIRED-INELIGIBLE), so the row says how many are not usable now — read
 * off the runtime's judgment, and said only when that judgment is known.
 */

import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { FileText } from 'lucide-react';
import { WEAVEDOC_DOC_STATUSES, weavedocCanonId, type WeavedocDocument, type WeavedocStatus } from '@hammoc/shared';

import { useFileStore } from '../../../stores/fileStore.js';

interface WeavedocDocumentsCardProps {
  data: WeavedocStatus;
  projectSlug: string;
  /** Bumped by the human-turn card's stale row — this card has no inner state to set. */
  scrollNonce?: number | null;
}

const STATUS_TONE: Record<string, string> = {
  planned: 'bg-gray-100 dark:bg-surface-subtle text-gray-600 dark:text-gray-300',
  drafting: 'bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300',
  reviewing: 'bg-indigo-100 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300',
  done: 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300',
  stale: 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300',
};

const FALLBACK_TONE = 'bg-gray-100 dark:bg-surface-subtle text-gray-500 dark:text-gray-400';

function statusTone(status: string): string {
  return (WEAVEDOC_DOC_STATUSES as readonly string[]).includes(status)
    ? STATUS_TONE[status]
    : FALLBACK_TONE;
}

/** `final.md` and `final/` are on-disk shapes, so they print as themselves. */
function outputLabel(document: WeavedocDocument, unsettled: string): string {
  switch (document.outputMode) {
    case 'single':
      return 'final.md';
    case 'multi':
      return 'final/';
    case 'none':
      return unsettled;
  }
}

export function WeavedocDocumentsCard({
  data,
  projectSlug,
  scrollNonce,
}: WeavedocDocumentsCardProps) {
  const { t } = useTranslation('common');
  const openFile = useFileStore((s) => s.requestFileNavigation);
  const cardRef = useRef<HTMLDivElement>(null);
  const { documents, propagation } = data;
  const judgmentKnown = data.currentTruths?.state === 'ok';
  const canon = (id: string) => weavedocCanonId(id) ?? id;
  const truthsById = new Map(data.truths.map((truth) => [canon(truth.id), truth]));
  /** Required facts the runtime judges not usable now (absent from the list = not usable). */
  const notUsable = (doc: WeavedocDocument): string[] =>
    (doc.requiredTruths ?? []).filter((id) => truthsById.get(canon(id))?.judgment?.eligible !== true);
  /** null while the runtime's judgment is unknown — nothing is claimed then. */
  const requiredNotUsable = (doc: WeavedocDocument): number | null => (judgmentKnown ? notUsable(doc).length : null);

  const done = documents.filter((doc) => doc.status === 'done').length;
  const drafting = documents.filter((doc) => doc.status === 'drafting').length;

  // Seeded with the signal present at MOUNT: jump signals live in page state,
  // so a card remounted by the version gate closing and reopening would
  // otherwise read an old jump as a new one (lens switch + scroll). Every jump
  // source sits under the same gate, so no jump is issued while this is unmounted.
  const lastNonce = useRef<number | null>(scrollNonce ?? null);
  useEffect(() => {
    if (scrollNonce === undefined || scrollNonce === null || scrollNonce === lastNonce.current) {
      return;
    }
    lastNonce.current = scrollNonce;
    cardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [scrollNonce]);

  return (
    <div
      ref={cardRef}
      data-testid="weavedoc-documents-card"
      className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5"
    >
      <div className="flex items-center justify-between gap-3 mb-3">
        <div className="flex items-center gap-2 min-w-0">
          <FileText className="w-5 h-5 text-gray-600 dark:text-gray-300 flex-shrink-0" />
          <h2 className="font-semibold text-gray-900 dark:text-white truncate">
            {t('overview.weavedocDocuments.title')}
          </h2>
        </div>
        <span className="text-xs px-2 py-0.5 rounded-full bg-gray-100 dark:bg-surface-subtle text-gray-500 dark:text-gray-300 flex-shrink-0">
          {t('overview.weavedocDocuments.countPill', { done, drafting })}
        </span>
      </div>

      {/* Owed propagation (0.11.0, Trigger C): materials changed since the last
          `weavedoc propagate`, and these documents would be marked for
          re-review. Machine work — map's propagation-only action, offered on
          the offer card — shown here because it is about these documents. */}
      {propagation?.state === 'ok' && propagation.owed && (
        <div
          data-testid="weavedoc-propagation-owed"
          className="mb-3 rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 px-3 py-2"
        >
          <p className="text-xs font-medium text-amber-800 dark:text-amber-200">
            {propagation.recordAbsent
              ? t('overview.weavedocDocuments.propagationNoRecord', { count: propagation.documents.length })
              : t('overview.weavedocDocuments.propagationOwed', {
                  changes: propagation.changes.length,
                  count: propagation.documents.length,
                })}
          </p>
          {propagation.documents.length > 0 && (
            <ul className="mt-1 space-y-0.5 text-[11px] text-amber-800/90 dark:text-amber-200/90">
              {propagation.documents.map((doc) => (
                <li key={doc.docId} className="break-words">
                  <span className="font-mono">{doc.docId}</span>
                  {' — '}
                  {t(doc.certain ? 'overview.weavedocDocuments.certain' : 'overview.weavedocDocuments.impactUnknown')}
                  {': '}
                  {doc.reason}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {propagation?.state === 'unknown' && (
        <p data-testid="weavedoc-propagation-unknown" className="mb-3 text-[11px] text-gray-500 dark:text-gray-400">
          {t('overview.weavedocDocuments.propagationUnknown')}
        </p>
      )}

      {documents.length === 0 ? (
        <div
          data-testid="weavedoc-documents-empty"
          className="rounded-lg border border-dashed border-gray-300 dark:border-surface-line px-4 py-6 text-center"
        >
          <p className="text-sm text-gray-600 dark:text-gray-300 mb-1">
            {t('overview.weavedocDocuments.emptyTitle')}
          </p>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {t('overview.weavedocDocuments.emptyBody')}
          </p>
        </div>
      ) : (
        <div className="space-y-0.5">
          {documents.map((doc) => {
            const stale = doc.status === 'stale';
            return (
              <div
                key={doc.docId}
                data-testid={`weavedoc-document-${doc.docId}`}
                className={`py-1 px-2 -mx-2 rounded-md ${
                  stale ? 'bg-amber-50 dark:bg-amber-900/20' : ''
                }`}
              >
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span
                    className={`text-sm truncate ${
                      stale ? 'text-amber-800 dark:text-amber-200' : 'text-gray-800 dark:text-gray-100'
                    }`}
                  >
                    {doc.docId}
                  </span>
                  {doc.docType !== undefined && (
                    <span className="min-w-0 text-[11px] text-gray-500 dark:text-gray-400 [overflow-wrap:anywhere]">
                      {doc.docType}
                    </span>
                  )}
                  {doc.status !== undefined && (
                    <span
                      data-testid={`weavedoc-document-status-${doc.docId}`}
                      className={`text-[10px] px-1.5 py-0.5 rounded flex-shrink-0 ${statusTone(doc.status)}`}
                    >
                      {doc.status}
                    </span>
                  )}
                  {stale && (
                    <span className="text-[10px] text-amber-700 dark:text-amber-300 flex-shrink-0">
                      {t('overview.weavedocDocuments.staleLabel')}
                    </span>
                  )}
                  <span className="flex-1" />
                  <span className="text-[11px] font-mono text-gray-500 dark:text-gray-400 flex-shrink-0">
                    {outputLabel(doc, t('overview.weavedocDocuments.outputNone'))}
                  </span>
                  <span className="text-[11px] text-gray-500 dark:text-gray-400 flex-shrink-0">
                    {t('overview.weavedocDocuments.cited', {
                      truths: doc.citedTruths.length,
                      required: (doc.requiredTruths ?? []).length,
                      tags: doc.scopeTags.length,
                    })}
                  </span>
                  {(requiredNotUsable(doc) ?? 0) > 0 && (
                    <span
                      data-testid={`weavedoc-document-required-ineligible-${doc.docId}`}
                      title={notUsable(doc).join(', ')}
                      className="text-[11px] text-amber-700 dark:text-amber-300 flex-shrink-0"
                    >
                      {t('overview.weavedocDocuments.requiredIneligible', { count: notUsable(doc).length })}
                    </span>
                  )}
                  <button
                    onClick={() => openFile(projectSlug, doc.planPath)}
                    aria-label={t('overview.weavedocDocuments.openPlan')}
                    title={doc.planPath}
                    className="flex-shrink-0 text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 cursor-pointer"
                  >
                    <FileText className="w-3.5 h-3.5" />
                  </button>
                </div>
                {/* Why it is up for re-review — propagation's own words (0.11.0 stale_reason).
                    Only while it IS up for re-review: nothing on disk clears the line once a
                    review brings the document back to done, so on any other status it is
                    history, not a reason. */}
                {stale && doc.staleReason !== undefined && (
                  <p
                    data-testid={`weavedoc-document-stale-reason-${doc.docId}`}
                    className="mt-0.5 text-[11px] text-amber-700 dark:text-amber-300 break-words"
                  >
                    {t('overview.weavedocDocuments.staleReason')}: {doc.staleReason}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
