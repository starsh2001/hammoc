/**
 * GrovespecPackagesCard - the work packages of a format-2 (GroveSpec 1.0)
 * project.
 *
 * In format 2 a work package is the only unit of work: one file under
 * `paths.packages` (the board's Epic), its works the Stories, its members the
 * tree nodes it builds or changes. Every value here is the runtime's own
 * reading (`status --json` `packages[]`) or a gate record the status response
 * already carries — the card derives no state and writes nothing; it opens the
 * package file the way the spec-docs card opens documents.
 *
 * Live packages (planned · open · review · fix) are expanded. The past ones
 * share one line (Story BS-55) whose [closed N] and [dropped M] each show their
 * own rows, folded (dropped ones dimmed) — history, kept findable so a member's
 * past is still there without the list running on. A package with a result record shows that
 * cycle the way a format-1 node showed its review (GrovespecReviewCycleSummary)
 * plus the on-demand review evidence for `WP-N`.
 */

import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, FileText, Package } from 'lucide-react';
import type { GrovespecPackageV2, GrovespecStatusResponseV2 } from '@hammoc/shared';

import { useFileStore } from '../../../stores/fileStore.js';
import { buildGrovespecTreeMeta, type GrovespecTreeMeta } from '../../../utils/grovespecTree.js';
import { getGrovespecStatusPresentation } from '../../../utils/grovespecPresentation.js';
import { OverviewNotice } from '../OverviewNotice';
import { GrovespecReviewCycleSummary } from './GrovespecNodeDetail.js';
import { GrovespecReviewEvidence } from './GrovespecReviewEvidence.js';

const CHIP = 'text-[11px] px-2 py-0.5 rounded-full flex-shrink-0';
const GRAY = 'bg-gray-100 dark:bg-surface-subtle text-gray-600 dark:text-gray-300';

/** The runtime writes a package's status; an unknown value renders verbatim in gray. */
const PACKAGE_STATUS: Record<string, { labelKey: string; classes: string }> = {
  planned: { labelKey: 'overview.grovespecPackages.status.planned', classes: GRAY },
  open: {
    labelKey: 'overview.grovespecPackages.status.open',
    classes: 'bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300',
  },
  review: {
    labelKey: 'overview.grovespecPackages.status.review',
    classes: 'bg-violet-100 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300',
  },
  fix: {
    labelKey: 'overview.grovespecPackages.status.fix',
    classes: 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300',
  },
  closed: {
    labelKey: 'overview.grovespecPackages.status.closed',
    classes: 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300',
  },
  dropped: { labelKey: 'overview.grovespecPackages.status.dropped', classes: GRAY },
};

/** A work's `Status` line — the package skill edits it. Unknown values render verbatim. */
const WORK_STATUS: Record<string, { labelKey: string; classes: string }> = {
  Todo: { labelKey: 'overview.grovespecPackages.work.todo', classes: GRAY },
  'In Progress': {
    labelKey: 'overview.grovespecPackages.work.inProgress',
    classes: 'bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300',
  },
  Review: {
    labelKey: 'overview.grovespecPackages.work.review',
    classes: 'bg-violet-100 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300',
  },
  Done: {
    labelKey: 'overview.grovespecPackages.work.done',
    classes: 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300',
  },
};

/** Live = still to be worked: neither closed nor dropped (an unknown status counts as live). */
export const isLivePackage = (p: Pick<GrovespecPackageV2, 'status'>): boolean =>
  p.status !== 'closed' && p.status !== 'dropped';

export function GrovespecPackageStatusChip({ status }: { status: string }) {
  const { t } = useTranslation('common');
  const known = PACKAGE_STATUS[status];
  return <span className={`${CHIP} ${known?.classes ?? GRAY}`}>{known ? t(known.labelKey) : status}</span>;
}

function WorkStatusChip({ status }: { status: string }) {
  const { t } = useTranslation('common');
  const known = WORK_STATUS[status];
  return <span className={`${CHIP} ${known?.classes ?? GRAY}`}>{known ? t(known.labelKey) : status}</span>;
}

function DetailLabel({ children }: { children: React.ReactNode }) {
  return <dt className="text-gray-500 dark:text-gray-400 flex-shrink-0">{children}</dt>;
}

function PackageRow({
  pkg,
  data,
  meta,
  projectSlug,
}: {
  pkg: GrovespecPackageV2;
  data: GrovespecStatusResponseV2;
  meta: GrovespecTreeMeta;
  projectSlug: string;
}) {
  const { t } = useTranslation('common');
  const openFile = useFileStore((s) => s.requestFileNavigation);
  const k = (key: string) => `overview.grovespecPackages.${key}`;
  const live = isLivePackage(pkg);
  const worksDone = pkg.works.filter((w) => w.status === 'Done').length;
  const cycle = data.reviews.find((r) => r.kind === 'review' && r.nodeId === pkg.id);
  // The members' spec and Change Log files — gate state the review and approve
  // steps rewrite, left out of the evidence's "changed since" exactly as the
  // server leaves them out.
  const specsDir = `${data.config.paths.specs.replace(/\/+$/, '')}/`;
  const heldOutPaths = pkg.nodes.flatMap((id) => [`${specsDir}${id}.md`, `${specsDir}changelog/${id}.md`]);
  const statusOf = (id: string) => data.packages.find((p) => p.id === id)?.status;

  return (
    <details
      open={live}
      data-testid={`grovespec-package-${pkg.id}`}
      className={`group/package rounded-lg border border-gray-200 dark:border-surface-emphasis ${pkg.status === 'dropped' ? 'opacity-60' : ''}`}
    >
      <summary className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 cursor-pointer list-none [&::-webkit-details-marker]:hidden rounded-lg hover:bg-gray-100 dark:hover:bg-surface-subtle/50 focus-visible:outline-2 focus-visible:outline-blue-500 focus-visible:outline-offset-2">
        <ChevronRight
          className="w-3.5 h-3.5 flex-shrink-0 text-gray-400 transition-transform group-open/package:rotate-90"
          aria-hidden="true"
        />
        <span className="text-xs font-mono text-gray-500 dark:text-gray-400 flex-shrink-0">{pkg.id}</span>
        <span className="min-w-0 text-sm font-medium text-gray-800 dark:text-gray-100 break-words">
          {pkg.title || pkg.nodes.join(' · ')}
        </span>
        <GrovespecPackageStatusChip status={pkg.status} />
        <span className="flex-1" />
        {pkg.works.length > 0 && (
          <span className="text-xs text-gray-500 dark:text-gray-400 flex-shrink-0">
            {t(k('worksDone'), { done: worksDone, total: pkg.works.length })}
          </span>
        )}
      </summary>

      <div className="px-3 pb-3 pt-1 space-y-3 text-xs">
        <dl className="space-y-1">
          {pkg.model && (
            <div className="flex flex-wrap gap-x-2">
              <DetailLabel>{t(k('model'))}</DetailLabel>
              <dd className="font-mono text-gray-700 dark:text-gray-200">{pkg.model}</dd>
            </div>
          )}
          <div className="flex flex-wrap gap-x-2">
            <DetailLabel>{t(k('members'))}</DetailLabel>
            <dd className="min-w-0 flex flex-wrap gap-x-3 gap-y-0.5 text-gray-700 dark:text-gray-200">
              {pkg.nodes.length === 0
                ? t(k('noMembers'))
                : pkg.nodes.map((id, i) => {
                    const member = meta.byId.get(id)?.node;
                    const presentation = getGrovespecStatusPresentation(member?.status, '2');
                    return (
                      // The chip wraps: a long name drops to its own line and breaks there, so it never widens the
                      // page and never squeezes the id beside it (r210 Z-10-14).
                      <span key={`${id}-${i}`} className="inline-flex flex-wrap items-center gap-x-1 min-w-0 max-w-full">
                        <span
                          className={`w-2 h-2 rounded-full flex-shrink-0 ${presentation.dot}`}
                          title={member ? t(presentation.labelKey) : undefined}
                        />
                        <span className="font-mono min-w-0 [overflow-wrap:anywhere]">{id}</span>
                        {member && member.name !== id && <span className="min-w-0 [overflow-wrap:anywhere]">{member.name}</span>}
                      </span>
                    );
                  })}
            </dd>
          </div>
          {pkg.after.length > 0 && (
            <div className="flex flex-wrap gap-x-2">
              <DetailLabel>{t(k('after'))}</DetailLabel>
              <dd className="min-w-0 flex flex-wrap gap-x-3 gap-y-0.5 text-gray-700 dark:text-gray-200">
                {pkg.after.map((id, i) => {
                  const status = statusOf(id);
                  return (
                    <span key={`${id}-${i}`} className="inline-flex flex-wrap items-center gap-x-1 min-w-0 max-w-full">
                      <span className="font-mono min-w-0 [overflow-wrap:anywhere]">{id}</span>
                      {status !== undefined && <GrovespecPackageStatusChip status={status} />}
                    </span>
                  );
                })}
              </dd>
            </div>
          )}
        </dl>

        {pkg.works.length > 0 && (
          <div>
            <p className="text-[11px] uppercase tracking-wider font-medium text-gray-500 dark:text-gray-400 mb-1">
              {t(k('works'))}
            </p>
            <ul className="space-y-1">
              {pkg.works.map((w, i) => (
                <li key={`${w.id}-${i}`} className="flex items-start gap-2" data-testid="grovespec-package-work">
                  <span className="font-mono text-gray-400 dark:text-gray-500 flex-shrink-0">{w.id}</span>
                  <span className="min-w-0 flex-1 text-gray-700 dark:text-gray-200">{w.title}</span>
                  <WorkStatusChip status={w.status} />
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="flex items-center gap-1.5">
          <FileText className="w-3.5 h-3.5 flex-shrink-0 text-gray-500 dark:text-gray-400" aria-hidden="true" />
          <button
            type="button"
            onClick={() => openFile(projectSlug, pkg.filePath)}
            className="font-mono text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:underline cursor-pointer break-all text-left"
          >
            {pkg.filePath}
          </button>
        </div>

        {/* The package's result cycle — format 2 reviews packages, never nodes. */}
        {cycle !== undefined && (
          <div className="space-y-2">
            <GrovespecReviewCycleSummary cycle={cycle} />
            <GrovespecReviewEvidence key={pkg.id} cycle={cycle} projectSlug={projectSlug} heldOutPaths={heldOutPaths} />
          </div>
        )}
      </div>
    </details>
  );
}

interface GrovespecPackagesCardProps {
  data: GrovespecStatusResponseV2;
  projectSlug: string;
}

/** One of the past line's toggles: a group of folded past rows it shows and hides. */
function PastToggle({ label, open, onToggle, testId }: { label: string; open: boolean; onToggle: () => void; testId: string }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      data-testid={testId}
      className={`inline-flex items-center gap-1 ${CHIP} ${GRAY} hover:bg-gray-200 dark:hover:bg-surface-emphasis focus-visible:outline-2 focus-visible:outline-blue-500`}
    >
      <ChevronRight className={`w-3 h-3 transition-transform ${open ? 'rotate-90' : ''}`} aria-hidden="true" />
      {label}
    </button>
  );
}

export function GrovespecPackagesCard({ data, projectSlug }: GrovespecPackagesCardProps) {
  const { t } = useTranslation('common');
  const meta = useMemo(() => buildGrovespecTreeMeta(data.tree, { doneStatus: 'built' }), [data.tree]);
  const counted = data.packages.filter((p) => p.status !== 'dropped');
  const closed = counted.filter((p) => p.status === 'closed').length;
  const k = (key: string) => `overview.grovespecPackages.${key}`;
  const live = data.packages.filter(isLivePackage);
  const closedRows = data.packages.filter((p) => p.status === 'closed');
  const droppedRows = data.packages.filter((p) => p.status === 'dropped');
  const [shown, setShown] = useState({ closed: false, dropped: false });
  const row = (pkg: GrovespecPackageV2) => (
    <PackageRow key={pkg.id} pkg={pkg} data={data} meta={meta} projectSlug={projectSlug} />
  );

  return (
    <div className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5" data-testid="grovespec-packages-card">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2">
          <Package className="w-5 h-5 text-gray-600 dark:text-gray-300" aria-hidden="true" />
          <h2 className="font-semibold text-gray-900 dark:text-white">{t(k('title'))}</h2>
        </div>
        {counted.length > 0 && (
          <span className="text-xs px-2 py-0.5 rounded-full bg-gray-100 dark:bg-surface-subtle text-gray-500 dark:text-gray-300">
            {t(k('closedCount'), { closed, total: counted.length })}
          </span>
        )}
        {/* A package file the runtime cannot read stops `next` — said here beside the packages. */}
        {data.packageProblems.length > 0 && (
          <OverviewNotice role="alert" title={t(k('problemsTitle'))} count={data.packageProblems.length} testId="grovespec-package-problems">
            <ul className="space-y-1 text-gray-700 dark:text-gray-200">
              {data.packageProblems.map((problem, i) => (
                <li key={i} className="whitespace-pre-wrap">{problem}</li>
              ))}
            </ul>
          </OverviewNotice>
        )}
      </div>

      {data.packages.length === 0 ? (
        <p className="text-sm text-gray-500 dark:text-gray-300">
          {t(data.runtimeProblem !== undefined ? k('unknown') : k('empty'))}
        </p>
      ) : (
        <div className="space-y-2">
          {live.map(row)}
          {closedRows.length + droppedRows.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 px-1 pt-1" data-testid="grovespec-packages-past">
              <span className="text-xs text-gray-500 dark:text-gray-400">{t(k('past'))}</span>
              {closedRows.length > 0 && (
                <PastToggle
                  label={t(k('pastClosed'), { count: closedRows.length })}
                  open={shown.closed}
                  onToggle={() => setShown((s) => ({ ...s, closed: !s.closed }))}
                  testId="grovespec-packages-past-closed"
                />
              )}
              {droppedRows.length > 0 && (
                <PastToggle
                  label={t(k('pastDropped'), { count: droppedRows.length })}
                  open={shown.dropped}
                  onToggle={() => setShown((s) => ({ ...s, dropped: !s.dropped }))}
                  testId="grovespec-packages-past-dropped"
                />
              )}
            </div>
          )}
          {shown.closed && closedRows.map(row)}
          {shown.dropped && droppedRows.map(row)}
        </div>
      )}
    </div>
  );
}
