/**
 * GrovespecOverview - GroveSpec project overview page (Epic 42, Story 42.2)
 *
 * Renders the GroveSpec cards (summary + next steps + work tree) on top of
 * ProjectOverviewPage for GroveSpec projects, mirroring the BmadOverview
 * skeleton. Server-side data-quality problems never surface as the error
 * card — the provider degrades into `parseErrors` inside a 200 response
 * (Story 42.1), so the error card is for network/HTTP failures only and the
 * amber banner carries partial-parse failures.
 *
 * Format 2 (GroveSpec 1.0) answers on the same endpoint with its own response
 * (`isGrovespecV2`): the same gate, notices and engine select, its own summary,
 * next-step, packages and spec-docs cards, and the tree and loop cards that
 * read both formats. When its runtime did not answer (`runtimeProblem`) a
 * banner says so above the cards — every runtime-owned value below is then
 * unknown, not empty.
 *
 * A newer bundled GroveSpec (`upgrade`, Story BS-52) is offered above the
 * cards of either format — one panel outside the format branches, so its
 * outcome stays on screen when the upgrade turns a format-1 answer into a
 * format-2 one.
 */

import { useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Info, PackageOpen } from 'lucide-react';
import {
  GROVESPEC_FORMAT_VERSION,
  GROVESPEC_FORMAT_VERSIONS,
  isGrovespecV2,
  type GrovespecAnyStatusResponse,
  type GrovespecFormatVersion,
  type RunnerInstanceRow,
} from '@hammoc/shared';

import { useProjectStore } from '../stores/projectStore.js';
import { useMethodologyStatus } from '../hooks/useMethodologyStatus.js';
import { useDashboardLaunches } from '../hooks/useDashboardLaunches.js';

import { OverviewNotice } from '../components/overview/OverviewNotice';
import { ProjectOverviewPage } from './ProjectOverviewPage.js';
import { MethodologyLoadError } from '../components/overview/MethodologyLoadError.js';
import {
  MethodologyEngineSelect,
  loopEngineFor,
  useMethodologyEngineChoice,
} from '../components/overview/MethodologyEngineSelect.js';
import { useProjectSettingsRead } from '../hooks/useProjectSettingsRead.js';
import { effectiveEngineOf } from '../hooks/useProjectEffectiveEngine.js';
import { methodologyLoopMaxOf } from '../hooks/useMethodologyLoopMax.js';
import { GrovespecSummaryCard } from '../components/overview/grovespec/GrovespecSummaryCard.js';
import { GrovespecNextStepCard } from '../components/overview/grovespec/GrovespecNextStepCard.js';
import { GrovespecLoopCard } from '../components/overview/grovespec/GrovespecLoopCard.js';
import { GrovespecTreeCard } from '../components/overview/grovespec/GrovespecTreeCard.js';
import { GrovespecSpecDocsCard } from '../components/overview/grovespec/GrovespecSpecDocsCard.js';
import { GrovespecSummaryCardV2 } from '../components/overview/grovespec/GrovespecSummaryCardV2.js';
import { GrovespecNextStepCardV2 } from '../components/overview/grovespec/GrovespecNextStepCardV2.js';
import { GrovespecPackagesCard } from '../components/overview/grovespec/GrovespecPackagesCard.js';
import { GrovespecSpecDocsCardV2 } from '../components/overview/grovespec/GrovespecSpecDocsCardV2.js';
import { GrovespecUpgradePanel } from '../components/overview/grovespec/GrovespecUpgradePanel.js';

/** The formats this dashboard reads, as the reader's language lists them ("1 and 2"). */
function supportedFormats(language: string): string {
  try {
    return new Intl.ListFormat(language, { type: 'conjunction' }).format([...GROVESPEC_FORMAT_VERSIONS]);
  } catch {
    return GROVESPEC_FORMAT_VERSIONS.join(', ');
  }
}

/**
 * Format-version gate banner (FORMATS.md "The format version", WeavedocVersionBanner
 * 동형). Two closed-gate kinds block the cards — 'mismatch' (a different format
 * was declared; migrate the project or update Hammoc) and 'ambiguous' (top-level
 * `version:` declared twice; a file defect to fix) — while 'pre-versioning'
 * renders as a non-blocking advisory below (the contract reads it as format 1).
 * Display and guidance only — the dashboard never runs the project's own CLI.
 */
function GrovespecVersionBanner({ version }: { version: GrovespecFormatVersion }) {
  const { t, i18n } = useTranslation('common');
  const mismatch = version.state === 'mismatch';
  return (
    <div
      role="alert"
      data-testid={`grovespec-version-banner-${version.state}`}
      className={`border rounded-xl p-4 ${
        mismatch
          ? 'bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200'
          : 'bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800 text-red-800 dark:text-red-200'
      }`}
    >
      <div className="flex items-center gap-2 mb-1">
        {mismatch ? (
          <PackageOpen className="w-4 h-4 flex-shrink-0 text-amber-600 dark:text-amber-400" />
        ) : (
          <AlertTriangle className="w-4 h-4 flex-shrink-0 text-red-600 dark:text-red-400" />
        )}
        <span className="text-sm font-medium">
          {t(mismatch ? 'overview.grovespecVersion.mismatchTitle' : 'overview.grovespecVersion.ambiguousTitle')}
        </span>
      </div>
      <p className="text-xs opacity-90">
        {mismatch
          ? t('overview.grovespecVersion.mismatchBody', {
              declared: version.declared ?? '?',
              supported: supportedFormats(i18n.language),
            })
          : t('overview.grovespecVersion.ambiguousBody')}
      </p>
    </div>
  );
}

/** Non-blocking pre-versioning advisory — the runtime's own `validate` advice, mirrored. */
function GrovespecPreVersioningNotice() {
  const { t } = useTranslation('common');
  return (
    <div
      data-testid="grovespec-version-advisory"
      className="border rounded-xl p-3 bg-gray-50 dark:bg-surface-raised border-gray-300 dark:border-surface-line text-gray-700 dark:text-gray-200 flex items-start gap-2"
    >
      <Info className="w-4 h-4 flex-shrink-0 mt-0.5 text-gray-500 dark:text-gray-400" />
      <p className="text-xs opacity-90">
        {t('overview.grovespecVersion.preVersioningBody', { supported: GROVESPEC_FORMAT_VERSION })}
      </p>
    </div>
  );
}

/**
 * Format 2: the runtime's `status --json` failed. The tree and the documents
 * below are still read from the files, but the next step, the packages, the
 * gates and the backlog are the runtime's — unknown until it answers, so the
 * banner says that before any card can be misread as "nothing to do".
 */
function GrovespecRuntimeProblemBanner({ problem }: { problem: string }) {
  const { t } = useTranslation('common');
  return (
    <div
      role="alert"
      data-testid="grovespec-runtime-problem"
      className="border rounded-xl p-4 bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200"
    >
      <div className="flex items-center gap-2 mb-1">
        <AlertTriangle className="w-4 h-4 flex-shrink-0 text-amber-600 dark:text-amber-400" />
        <span className="text-sm font-medium">{t('overview.grovespecV2.runtimeProblemTitle')}</span>
      </div>
      <p className="text-xs opacity-90">{t('overview.grovespecV2.runtimeProblemBody')}</p>
      <p className="mt-2 text-xs font-mono whitespace-pre-wrap break-words opacity-90">{problem}</p>
    </div>
  );
}

function GrovespecSkeleton() {
  return (
    <div className="space-y-4 animate-pulse">
      {/* SummaryCard skeleton: badge + percentage + stats + stacked bar */}
      <div className="bg-gradient-to-r from-emerald-50 to-teal-50 dark:from-emerald-950/30 dark:to-teal-950/30 rounded-xl border border-emerald-200 dark:border-emerald-800/50 p-5">
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <div className="flex items-center gap-4">
            <div className="h-7 w-20 bg-emerald-200 dark:bg-emerald-800 rounded-md" />
            <div className="flex items-center gap-1">
              <div className="h-8 w-12 bg-gray-200 dark:bg-surface-subtle rounded" />
              <div className="h-4 w-16 bg-gray-200 dark:bg-surface-subtle rounded ml-1" />
            </div>
          </div>
          <div className="flex items-center gap-6">
            <div className="h-4 w-24 bg-gray-200 dark:bg-surface-subtle rounded" />
            <div className="h-4 w-24 bg-gray-200 dark:bg-surface-subtle rounded" />
          </div>
        </div>
        <div className="mt-3 h-2.5 bg-emerald-100 dark:bg-emerald-900/40 rounded-full" />
      </div>

      {/* NextStepCard skeleton */}
      <div className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5 space-y-3">
        <div className="h-5 w-36 bg-gray-200 dark:bg-surface-subtle rounded" />
        <div className="h-4 w-full bg-gray-200 dark:bg-surface-subtle rounded" />
        <div className="h-4 w-2/3 bg-gray-200 dark:bg-surface-subtle rounded" />
      </div>

      {/* TreeCard + SpecDocsCard grid skeleton (Story 42.4) */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5 space-y-3">
          <div className="h-5 w-40 bg-gray-200 dark:bg-surface-subtle rounded" />
          <div className="h-4 w-full bg-gray-200 dark:bg-surface-subtle rounded" />
          <div className="h-4 w-5/6 bg-gray-200 dark:bg-surface-subtle rounded" />
          <div className="h-4 w-2/3 bg-gray-200 dark:bg-surface-subtle rounded" />
        </div>
        <div className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5 space-y-3">
          <div className="h-5 w-32 bg-gray-200 dark:bg-surface-subtle rounded" />
          <div className="h-4 w-full bg-gray-200 dark:bg-surface-subtle rounded" />
          <div className="h-4 w-3/4 bg-gray-200 dark:bg-surface-subtle rounded" />
        </div>
      </div>
    </div>
  );
}

function GrovespecSection({
  data,
  isLoading,
  isRefreshing,
  error,
  retry,
  projectSlug,
  runs,
}: {
  data: GrovespecAnyStatusResponse | null;
  isLoading: boolean;
  isRefreshing: boolean;
  error: string | null;
  retry: () => void;
  projectSlug: string;
  /** The project's runs — the overview page's one read (MethodologyOverview, Story 66.1). */
  runs: RunnerInstanceRow[] | null;
}) {
  const { t } = useTranslation('common');
  // Dashboard-top run-engine override: everything below that launches a session
  // (recommendations, the loop runner) dispatches with this control's answer.
  const engineState = useMethodologyEngineChoice(projectSlug);
  // BS-38: the loop pins an explicit engine (pick, else the project default).
  // The project default and the loop cap come from one settings read (Story 66.1).
  const projectSettings = useProjectSettingsRead(projectSlug, { followGlobalDefault: true });
  const loopEngine = loopEngineFor(engineState, effectiveEngineOf(projectSettings));
  const loopCap = methodologyLoopMaxOf(projectSettings, 'grovespecLoopMax');
  // What the launch buttons below already have going (read once for both cards).
  const launches = useDashboardLaunches(projectSlug, runs);
  // Format-version gate (absent = pre-gate cached payload, read as supported).
  // A closed gate blocks every card: the payload behind it is the empty
  // skeleton, and rendering "0 nodes · 0 docs" over an unread foreign-format
  // project is exactly the misreading the contract forbids.
  const gate = data?.formatVersion;
  const gateClosed = gate?.state === 'mismatch' || gate?.state === 'ambiguous';
  // The parse-error notice renders on both sides of the gate: on a closed gate
  // it carries the gate's own refusal line (the weavedoc pairing).
  const parseNotice = data?.parseErrors && data.parseErrors.length > 0 && (
    <OverviewNotice role="alert" title={t('overview.grovespecParseErrorTitle')} count={data.parseErrors.length} testId="grovespec-parse-notice">
      <p className="text-xs text-gray-600 dark:text-gray-300 mb-2">
        {t('overview.grovespecParseErrorBody', { count: data.parseErrors.length })}
      </p>
      <ul className="text-xs text-gray-600 dark:text-gray-300 list-disc list-inside space-y-0.5">
        {data.parseErrors.map((e, i) => (
          <li key={`${e.file}-${i}`}>
            <code className="font-mono">{e.file}</code> ({e.source})
          </li>
        ))}
      </ul>
    </OverviewNotice>
  );
  return (
    <div className="px-6 pt-6 space-y-4">
      {/* Loading: show skeleton matching actual layout */}
      {isLoading && <GrovespecSkeleton />}

      {/* Error / stale notice (network/HTTP only — the provider itself never
          throws). ISSUE-124: red card only when nothing is cached. */}
      {error && (
        <MethodologyLoadError
          title={t('overview.grovespecLoadFailed')}
          error={error}
          retry={retry}
          hasData={data !== null}
        />
      )}

      {/* GroveSpec summary + parse-error banner + next steps + 2-col grid
          (Story 42.4): tree card left, spec-doc card right — source order =
          the mobile stack order. */}
      {/* Closed format-version gate: the banner (plus the refusal line inside
          the parse notice) is all there is to show — the cards are blocked. */}
      {data && gateClosed && gate && (
        <>
          <GrovespecVersionBanner version={gate} />
          {parseNotice}
        </>
      )}

      {/* BS-52: a newer bundled GroveSpec, offered for either format. */}
      {data && !gateClosed && (
        <GrovespecUpgradePanel
          projectSlug={projectSlug}
          offer={data.upgrade}
          onSettled={retry}
          surface="dashboard"
          engine={engineState.engine}
        />
      )}

      {data && !gateClosed && isGrovespecV2(data) && (
        <>
          <MethodologyEngineSelect state={engineState} />
          <GrovespecSummaryCardV2 data={data} isRefreshing={isRefreshing} />
          {data.runtimeProblem !== undefined && <GrovespecRuntimeProblemBanner problem={data.runtimeProblem} />}
          {parseNotice}
          <GrovespecNextStepCardV2
            data={data}
            projectSlug={projectSlug}
            isRefreshing={isRefreshing}
            isStale={error !== null}
            engine={engineState.engine}
            launches={launches}
          />
          <GrovespecLoopCard data={data} projectSlug={projectSlug} loopEngine={loopEngine} cap={loopCap} isRefreshing={isRefreshing} isStale={error !== null} launches={launches} />
          <GrovespecPackagesCard data={data} projectSlug={projectSlug} />
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <GrovespecTreeCard data={data} projectSlug={projectSlug} />
            <GrovespecSpecDocsCardV2 data={data} projectSlug={projectSlug} />
          </div>
        </>
      )}

      {data && !gateClosed && !isGrovespecV2(data) && (
        <>
          <MethodologyEngineSelect state={engineState} />
          {gate?.state === 'pre-versioning' && <GrovespecPreVersioningNotice />}
          <GrovespecSummaryCard data={data} isRefreshing={isRefreshing} />
          {parseNotice}
          <GrovespecNextStepCard
            data={data}
            projectSlug={projectSlug}
            isRefreshing={isRefreshing}
            isStale={error !== null}
            engine={engineState.engine}
            launches={launches}
          />
          <GrovespecLoopCard data={data} projectSlug={projectSlug} loopEngine={loopEngine} cap={loopCap} isRefreshing={isRefreshing} isStale={error !== null} launches={launches} />
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <GrovespecTreeCard data={data} projectSlug={projectSlug} />
            <GrovespecSpecDocsCard data={data} projectSlug={projectSlug} />
          </div>
        </>
      )}
    </div>
  );
}

export function GrovespecOverview({ runs }: { runs: RunnerInstanceRow[] | null }) {
  const { projectSlug } = useParams<{ projectSlug: string }>();
  const { projects } = useProjectStore();
  const project = projects.find((p) => p.projectSlug === projectSlug);
  // First-class enum discriminator — no derived boolean (the deprecated
  // isBmadProject idiom is not repeated here).
  const isGrovespecProject = project?.methodology === 'grovespec';

  const { status, methodology, isLoading, isRefreshing, error, retry } = useMethodologyStatus(
    isGrovespecProject ? projectSlug : undefined,
    { pollIntervalMs: 5000 },
  );
  // The dispatcher (Story 43.3) routes here for STORE methodology === 'grovespec',
  // but the endpoint re-resolves from disk — after an external transition (other
  // device / CLI) the envelope can carry a different methodology's payload, and
  // casting that into a GroveSpec response would crash the derived readers.
  // Gate the cast on the envelope's own discriminator; a mismatch renders the
  // empty state until the store catches up.
  const data = methodology === 'grovespec' ? (status as GrovespecAnyStatusResponse | null) : null;

  return (
    <>
      {isGrovespecProject && projectSlug && (
        <>
          <GrovespecSection
            data={data}
            isLoading={isLoading}
            isRefreshing={isRefreshing}
            error={error}
            retry={retry}
            projectSlug={projectSlug}
            runs={runs}
          />
          {/* Visual separator between GroveSpec and general sections */}
          <div className="mx-6 border-t border-gray-300 dark:border-surface-line" />
        </>
      )}
      <ProjectOverviewPage />
    </>
  );
}
