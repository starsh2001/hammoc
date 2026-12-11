/**
 * GrovespecNodeDetail - focused-node contract / history detail (Epic 42,
 * Story 42.4)
 *
 * Joins the tree card's focus view one layer below the children list (SM
 * Decision 2 — the focused node IS the selection; no separate selection
 * state). Two data sources with separate degrade paths (SM Decision 6):
 *
 *  - Body sections (Contract · AC · Change Log) come from the node's task
 *    file, fetched on demand through the existing /fs/read boundary and
 *    parsed client-side (SM Decision 1 — the status response carries
 *    frontmatter only). NO cache and NO polling of its own: task files change
 *    under session work, so every focus change re-reads (SM Decision 5), and
 *    so does every change the status poll brings for this node or its review
 *    records (the work that moved them wrote the file) — the body never sits
 *    beside a newer status badge. A re-read keeps the shown body until it
 *    lands; a cancelled flag drops stale responses from rapid drill-ins. The
 *    node's Change Log file beside the task file (GroveSpec v0.28.0) is read
 *    in the same pass and joined the runtime's way. Contract
 *    renders verbatim as a pre-wrap TEXT node — no markdown renderer (SM
 *    Decision 4).
 *
 *  - Review cycles and the next-step hint come from the status response
 *    (props), so they render even when the task file is absent. Cycles are
 *    node-scoped verify/review only — tree-verify is the summary card's
 *    concern — and adjudications stay hidden (AC2 wording, SM Decision 6).
 *    The next-step line is display-only (SM Decision 11): the next-step
 *    card remains the single launch surface.
 *
 *  - Under the code-review cycle, the review evidence block (Story BS-43,
 *    GrovespecReviewEvidence) — summary from props, git reading on demand.
 *
 *  - The unresolved blocked_by line is likewise props-derived — the tree card
 *    passes the meta-computed unresolved set — so drilling into a node spells
 *    out exactly which tasks block it, where the row's mobile ⛓ badge is only
 *    a count. Reuses the next-step card's blocked-line phrasing (single source).
 */

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckSquare, Dot, Square } from 'lucide-react';
import type { GrovespecDerived, GrovespecReviewCycle, GrovespecTreeNode } from '@hammoc/shared';

import { ApiError } from '../../../services/api/client.js';
import { fileSystemApi } from '../../../services/api/fileSystem.js';
import { useFileStore } from '../../../stores/fileStore.js';
import {
  grovespecChangeLogPath,
  parseGrovespecChangeLogFile,
  parseGrovespecTaskDoc,
  resolveGrovespecChangeLog,
  type GrovespecChangeLogEntry,
} from '../../../utils/grovespecTaskDoc.js';
import { getGrovespecStatusPresentation } from '../../../utils/grovespecPresentation.js';
import { getGrovespecSealedGate } from '../../../utils/grovespecRecommendations.js';
import { GrovespecReviewEvidence } from './GrovespecReviewEvidence.js';

interface GrovespecNodeDetailProps {
  node: GrovespecTreeNode;
  reviews: GrovespecReviewCycle[];
  projectSlug: string;
  /**
   * Unresolved blocked_by ids (meta-computed by the tree card). The row's
   * mobile ⛓ badge collapses to a count, so the detail spells them out.
   */
  unresolvedBlockedBy?: string[];
  /** A reopened draft the runtime still routes to grow (`derived.growNeededIds`). */
  growNeeded?: boolean;
  /** A reopened draft whose next step could not be asked (`derived.stepUnknownIds`). */
  stepUnknown?: boolean;
  /**
   * The server's seal list (`derived.pendingApprovals`) — the only judge of
   * whether the node's gate record is sealed (it checks the seal evidence).
   */
  pendingApprovals: GrovespecDerived['pendingApprovals'];
}

/**
 * The node's Change Log file (GroveSpec v0.28.0): its entries, null when the
 * node has none yet, or 'error' when it exists but could not be read — never
 * folded into an empty history.
 */
type ChangeLogFile = GrovespecChangeLogEntry[] | null | 'error';

type FetchState =
  | { phase: 'idle' } // no task file for this node
  | { phase: 'loading' }
  | { phase: 'error' }
  | { phase: 'loaded'; content: string | null; isTruncated: boolean; changeLogFile: ChangeLogFile };

async function readChangeLogFile(projectSlug: string, taskFilePath: string): Promise<ChangeLogFile> {
  try {
    const res = await fileSystemApi.readFile(projectSlug, grovespecChangeLogPath(taskFilePath));
    if (res.content === null || res.isTruncated) return 'error';
    return parseGrovespecChangeLogFile(res.content);
  } catch (err) {
    return err instanceof ApiError && err.code === 'FILE_NOT_FOUND' ? null : 'error';
  }
}

/** Review-cycle status pill — 42.2 tree-gate pill family + verbatim gray fallback. */
function cycleStatusPill(status: string | undefined): { className: string; labelKey: string | null } {
  switch (status) {
    case 'passed':
      return {
        className: 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300',
        labelKey: 'overview.grovespecNode.statusPassed',
      };
    case 'in-progress':
      return {
        className: 'bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300',
        labelKey: 'overview.grovespecNode.statusInProgress',
      };
    case 'escalated':
      return {
        className: 'bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300 font-medium',
        labelKey: 'overview.grovespecNode.statusEscalated',
      };
    default:
      return {
        className: 'bg-gray-100 dark:bg-surface-line-subtle text-gray-500 dark:text-gray-400',
        labelKey: null, // verbatim
      };
  }
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <p className="text-[11px] uppercase tracking-wider font-medium text-gray-500 dark:text-gray-400 mb-1">
      {children}
    </p>
  );
}

export function GrovespecNodeDetail({
  node,
  reviews,
  projectSlug,
  unresolvedBlockedBy = [],
  growNeeded = false,
  stepUnknown = false,
  pendingApprovals,
}: GrovespecNodeDetailProps) {
  const { t } = useTranslation('common');
  const openFile = useFileStore((s) => s.requestFileNavigation);
  const [fetchState, setFetchState] = useState<FetchState>({ phase: 'idle' });
  const { filePath } = node;
  const cycles = reviews.filter(
    (r) => r.nodeId === node.id && (r.kind === 'verify' || r.kind === 'review'),
  );
  // What the status poll knows of this node's file and its review records —
  // it changes exactly when work on the node moved it, and that work wrote the file.
  const nodeVersion = JSON.stringify([{ ...node, children: undefined }, cycles]);
  const shownPathRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (filePath === undefined) {
      shownPathRef.current = undefined;
      setFetchState({ phase: 'idle' });
      return;
    }
    // On-demand, uncached read — stale responses from rapid focus moves are
    // dropped via the cancelled flag instead of racing into state. A re-read
    // of the same file keeps the shown body until the new one lands.
    let cancelled = false;
    if (shownPathRef.current !== filePath) setFetchState({ phase: 'loading' });
    shownPathRef.current = filePath;
    fileSystemApi
      .readFile(projectSlug, filePath)
      .then(async (res) => {
        // The history's file is read in the same pass, so the shown body and
        // its Change Log land together.
        const changeLogFile =
          res.content !== null && !res.isTruncated && parseGrovespecTaskDoc(res.content).changeLog !== null
            ? await readChangeLogFile(projectSlug, filePath)
            : null;
        if (!cancelled) {
          setFetchState({ phase: 'loaded', content: res.content, isTruncated: res.isTruncated, changeLogFile });
        }
      })
      .catch(() => {
        if (!cancelled) setFetchState({ phase: 'error' });
      });
    return () => {
      cancelled = true;
    };
  }, [projectSlug, filePath, nodeVersion]);

  const presentation = getGrovespecStatusPresentation(node.status);
  // An escalated cycle makes no next-step claim in ANY status (the next-step
  // card leaves such a node out); a reopened draft goes to grow while the
  // runtime says so, and makes no claim while that is unknown.
  const escalated = cycles.some((r) => r.status === 'escalated');
  const staticStep = escalated || stepUnknown ? null : growNeeded ? 'grow' : presentation.nextStep;

  // The hint follows the runtime's own split (upstream 0.18 humanWaits +
  // takeable + stepFor, the same helper the next-step card uses): a sealed
  // clean gate is the approve step; a seal still listing open issues waits
  // on a human. Otherwise a `reviewed` node with open issues means fix and
  // anything else (in-progress, absent, legacy) another review round. Status
  // alone cannot tell these apart, and an escalated cycle makes no next-step
  // claim — its red pill already says it.
  const sealed = getGrovespecSealedGate(node, reviews, pendingApprovals);
  const reviewCycle = cycles.find((r) => r.kind === 'review');
  const reviewedHint =
    sealed !== undefined
      ? sealed.takeable ? ('approve' as const) : ('stuck' as const)
      : node.status !== 'reviewed'
        ? null
        : cycles.some((r) => r.status === 'escalated')
          ? null
          : reviewCycle && reviewCycle.openIssues.length > 0
            ? ('fix' as const)
            : ('review' as const);

  const renderBody = () => {
    if (fetchState.phase === 'idle') {
      return <p className="text-xs text-gray-500 dark:text-gray-400">{t('overview.grovespecNode.noFile')}</p>;
    }
    if (fetchState.phase === 'loading') {
      return (
        <div className="space-y-2 animate-pulse" aria-label={t('overview.grovespecNode.loading')}>
          <div className="h-3 w-full bg-gray-200 dark:bg-surface-subtle rounded" />
          <div className="h-3 w-2/3 bg-gray-200 dark:bg-surface-subtle rounded" />
        </div>
      );
    }
    if (fetchState.phase === 'error') {
      return <p className="text-xs text-gray-500 dark:text-gray-400">{t('overview.grovespecNode.loadError')}</p>;
    }
    if (fetchState.content === null) {
      return <p className="text-xs text-gray-500 dark:text-gray-400">{t('overview.grovespecNode.binary')}</p>;
    }
    if (fetchState.isTruncated) {
      // A >1MB task file is off-contract — refusing to parse half a document
      // beats rendering a misleading partial contract.
      return <p className="text-xs text-gray-500 dark:text-gray-400">{t('overview.grovespecNode.truncated')}</p>;
    }

    const doc = parseGrovespecTaskDoc(fetchState.content);
    if (!doc.hasFixedSections) {
      return (
        <p className="text-xs text-gray-500 dark:text-gray-400">
          {t('overview.grovespecNode.noFixedSections')}
          {' · '}
          <button
            onClick={() => filePath !== undefined && openFile(projectSlug, filePath)}
            className="hover:underline cursor-pointer"
          >
            {t('overview.grovespecNode.openFile')}
          </button>
        </p>
      );
    }

    const acDone = doc.acItems?.filter((item) => item.checked === true).length ?? 0;
    // Plain AC items (the bundled template's form) carry no tick — count them, nothing to tick off.
    const acTicked = doc.acItems?.some((item) => item.checked !== null) ?? false;
    return (
      <div className="space-y-3">
        {doc.contract !== null && (
          <div>
            <SectionLabel>{t('overview.grovespecNode.contract')}</SectionLabel>
            <p className="text-xs text-gray-700 dark:text-gray-200 whitespace-pre-wrap">{doc.contract}</p>
          </div>
        )}
        {doc.acItems !== null && (
          <div>
            <SectionLabel>
              {t('overview.grovespecNode.ac')}{' '}
              <span className="normal-case tracking-normal">
                {acTicked
                  ? t('overview.grovespecNode.acCount', { done: acDone, total: doc.acItems.length })
                  : doc.acItems.length}
              </span>
            </SectionLabel>
            <div className="space-y-1">
              {doc.acItems.map((item, i) => (
                <div key={i} className="flex items-start gap-1.5 text-xs" data-testid="grovespec-ac-item">
                  {item.checked === true ? (
                    <CheckSquare className="w-3.5 h-3.5 mt-px flex-shrink-0 text-green-600 dark:text-green-400" />
                  ) : item.checked === false ? (
                    <Square className="w-3.5 h-3.5 mt-px flex-shrink-0 text-gray-400 dark:text-gray-500" />
                  ) : (
                    <Dot className="w-3.5 h-3.5 mt-px flex-shrink-0 text-gray-400 dark:text-gray-500" />
                  )}
                  <div className="min-w-0">
                    <span
                      className={
                        item.checked === true
                          ? 'text-gray-500 dark:text-gray-400'
                          : 'text-gray-700 dark:text-gray-200'
                      }
                    >
                      {item.text}
                    </span>
                    {item.details && (
                      <ul className="mt-0.5 ml-3 list-disc space-y-0.5 text-gray-500 dark:text-gray-400">
                        {item.details.map((detail, j) => (
                          <li key={j}>{detail}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
        {doc.changeLog !== null && (
          <div>
            <SectionLabel>{t('overview.grovespecNode.changeLog')}</SectionLabel>
            {fetchState.changeLogFile === 'error' ? (
              <p className="text-xs text-gray-500 dark:text-gray-400">{t('overview.grovespecNode.changeLogLoadError')}</p>
            ) : (
              <div className="space-y-1">
                {/* Document order preserved — never re-sorted (verbatim discipline). */}
                {resolveGrovespecChangeLog(doc, fetchState.changeLogFile).map((entry, i) => (
                  <div key={i} className="flex items-start gap-2 text-xs">
                    {entry.date !== undefined && (
                      <span className="font-mono text-gray-400 dark:text-gray-500 flex-shrink-0">
                        {entry.date}
                      </span>
                    )}
                    <span className="min-w-0 text-gray-700 dark:text-gray-200">{entry.text}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-3">
      {/* Unresolved blockers — the exact ids the row's mobile ⛓ count hides. */}
      {unresolvedBlockedBy.length > 0 && (
        <p className="text-xs font-mono text-amber-600 dark:text-amber-400">
          {t('nextSteps.grovespecBlockedLine', { ids: unresolvedBlockedBy.join(', ') })}
        </p>
      )}
      {renderBody()}

      {cycles.length > 0 && (
        <div>
          <SectionLabel>{t('overview.grovespecNode.reviewTitle')}</SectionLabel>
          <div className="space-y-2">
            {cycles.map((cycle, i) => {
              const pill = cycleStatusPill(cycle.status);
              return (
                <div key={`${cycle.kind}-${i}`} className="text-xs">
                  <div className="flex items-center gap-2">
                    <span className="text-gray-700 dark:text-gray-200">
                      {t(
                        cycle.kind === 'verify'
                          ? 'overview.grovespecNode.kindVerify'
                          : 'overview.grovespecNode.kindReview',
                      )}
                    </span>
                    {cycle.round !== undefined && (
                      <span className="font-mono text-gray-400 dark:text-gray-500">
                        {cycle.maxRounds !== undefined
                          ? t('overview.grovespecNode.roundOf', { round: cycle.round, max: cycle.maxRounds })
                          : t('overview.grovespecNode.roundOnly', { round: cycle.round })}
                      </span>
                    )}
                    {cycle.status !== undefined && (
                      <span className={`px-2 py-0.5 rounded-full ${pill.className}`}>
                        {pill.labelKey !== null ? t(pill.labelKey) : cycle.status}
                      </span>
                    )}
                  </div>
                  {cycle.openIssues.length > 0 && (
                    <div className="mt-1 ml-2 space-y-0.5">
                      <span className="text-[10px] uppercase tracking-wider text-gray-500 dark:text-gray-400">
                        {t('overview.grovespecNode.openIssues')}
                      </span>
                      {cycle.openIssues.map((issue, j) => (
                        <div key={j} className="flex flex-wrap items-start gap-x-1.5">
                          {(issue.category ?? issue.severity) !== undefined && (
                            <span className="font-mono text-amber-600 dark:text-amber-400 flex-shrink-0">
                              {issue.category ?? issue.severity}
                            </span>
                          )}
                          {issue.where !== undefined && (
                            <span className="font-mono text-gray-500 dark:text-gray-400 min-w-0">
                              {issue.where}
                            </span>
                          )}
                          {issue.what !== undefined && (
                            <span className="min-w-0 text-gray-700 dark:text-gray-200">{issue.what}</span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
            {/* Story BS-43 — keyed by node so a focus move collapses it and drops late answers. */}
            {reviewCycle !== undefined && (
              <GrovespecReviewEvidence
                key={node.id}
                cycle={reviewCycle}
                projectSlug={projectSlug}
                taskFilePath={node.filePath}
              />
            )}
          </div>
        </div>
      )}

      {/* Display-only next-step hint (SM Decision 11) — launch stays on the next-step card. */}
      {reviewedHint === 'stuck' ? (
        <p className="text-xs text-gray-500 dark:text-gray-400">{t('overview.grovespecNode.awaitConfirm')}</p>
      ) : reviewedHint === null && staticStep !== null ? (
        <p className="text-xs text-gray-500 dark:text-gray-400">
          {t('overview.grovespecNode.nextStep', { step: staticStep })}
        </p>
      ) : reviewedHint !== null ? (
        <p className="text-xs text-gray-500 dark:text-gray-400">
          {t('overview.grovespecNode.nextStep', { step: reviewedHint })}
        </p>
      ) : null}
    </div>
  );
}
