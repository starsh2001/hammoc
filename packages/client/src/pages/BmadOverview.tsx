/**
 * BmadOverview - BMad project overview page
 * Renders BMad cards on top of ProjectOverviewPage for BMad projects,
 * falls back to ProjectOverviewPage alone for non-BMad.
 * [Source: Story 12.2 - Task 3]
 */

import { useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Layers, BookOpen } from 'lucide-react';
import type { BmadStatusResponse, BmadEpicStatus, RunnerInstanceRow } from '@hammoc/shared';

import { useProjectStore } from '../stores/projectStore.js';
import { useMethodologyStatus } from '../hooks/useMethodologyStatus.js';
import { useDashboardLaunches } from '../hooks/useDashboardLaunches.js';
import { BackgroundRefreshIndicator } from '../components/BackgroundRefreshIndicator.js';
import { MethodologyLoadError } from '../components/overview/MethodologyLoadError.js';

import { statusMatches } from '../utils/statusMatch.js';
import { OverviewNotice } from '../components/overview/OverviewNotice';
import { ProjectOverviewPage } from './ProjectOverviewPage.js';
import { DocumentStatusCard } from '../components/overview/DocumentStatusCard.js';
import { EpicProgressCard } from '../components/overview/EpicProgressCard.js';
import {
  MethodologyEngineSelect,
  loopEngineFor,
  useMethodologyEngineChoice,
  type MethodologyEngineState,
} from '../components/overview/MethodologyEngineSelect.js';
import { useProjectSettingsRead } from '../hooks/useProjectSettingsRead.js';
import { effectiveEngineOf } from '../hooks/useProjectEffectiveEngine.js';
import { methodologyLoopMaxOf } from '../hooks/useMethodologyLoopMax.js';
import { NextStepRecommender } from '../components/overview/NextStepRecommender.js';
import { BmadLoopCard } from '../components/overview/BmadLoopCard.js';

function BmadSkeleton() {
  return (
    <div className="space-y-4 animate-pulse">
      {/* SummaryCard skeleton: badge + percentage + stats + progress bar */}
      <div className="bg-gradient-to-r from-blue-50 to-indigo-50 dark:from-blue-950/30 dark:to-indigo-950/30 rounded-xl border border-blue-200 dark:border-blue-800/50 p-5">
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <div className="flex items-center gap-4">
            <div className="h-7 w-14 bg-blue-200 dark:bg-blue-800 rounded-md" />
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
        <div className="mt-3 h-2.5 bg-blue-100 dark:bg-blue-900/40 rounded-full" />
      </div>

      {/* NextStepRecommender skeleton */}
      <div className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5 space-y-3">
        <div className="h-5 w-36 bg-gray-200 dark:bg-surface-subtle rounded" />
        <div className="h-4 w-full bg-gray-200 dark:bg-surface-subtle rounded" />
        <div className="h-4 w-2/3 bg-gray-200 dark:bg-surface-subtle rounded" />
      </div>

      {/* 2-column grid: DocumentStatusCard + EpicProgressCard */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {Array.from({ length: 2 }).map((_, i) => (
          <div
            key={i}
            className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5 space-y-4"
          >
            <div className="h-5 w-32 bg-gray-200 dark:bg-surface-subtle rounded" />
            <div className="space-y-2">
              <div className="h-4 w-full bg-gray-200 dark:bg-surface-subtle rounded" />
              <div className="h-4 w-3/4 bg-gray-200 dark:bg-surface-subtle rounded" />
              <div className="h-4 w-1/2 bg-gray-200 dark:bg-surface-subtle rounded" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function computeStats(epics: BmadEpicStatus[]) {
  const totalEpics = epics.length;
  // Denominator must accommodate stories that exceed plannedStories (extra stories added
  // beyond the PRD plan are still real work), otherwise doneStories can exceed totalStories
  // and the percentage goes above 100%.
  const totalStories = epics.reduce((s, e) => {
    const planned = e.plannedStories ?? e.stories.length;
    return s + Math.max(planned, e.stories.length);
  }, 0);
  const doneStories = epics.reduce((s, e) => s + e.stories.filter((st) => statusMatches(st.status, 'Done')).length, 0);
  const doneEpics = epics.filter((e) => {
    const total = Math.max(e.plannedStories ?? 0, e.stories.length);
    return total > 0 && e.stories.filter((st) => statusMatches(st.status, 'Done')).length >= total;
  }).length;
  const pct = totalStories > 0 ? Math.round((doneStories / totalStories) * 100) : 0;
  return { totalEpics, doneEpics, totalStories, doneStories, pct };
}

function BmadSummaryCard({ epics, isRefreshing }: { epics: BmadEpicStatus[]; isRefreshing: boolean }) {
  const { t } = useTranslation('common');
  const { totalEpics, doneEpics, totalStories, doneStories, pct } = computeStats(epics);

  return (
    <div className="bg-gradient-to-r from-blue-50 to-indigo-50 dark:from-blue-950/30 dark:to-indigo-950/30 rounded-xl border border-blue-200 dark:border-blue-800/50 p-5">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        {/* Left: BMad badge + progress */}
        <div className="flex items-center gap-4 min-w-0">
          <span className="text-sm font-semibold px-3 py-1 bg-blue-600 dark:bg-blue-500 text-white rounded-md">
            {t('overview.bmadLabel')}
          </span>
          <BackgroundRefreshIndicator isRefreshing={isRefreshing} />
          <div className="flex items-center gap-1 min-w-0">
            <span className="text-2xl font-bold text-gray-900 dark:text-white">{pct}%</span>
            <span className="text-sm text-gray-500 dark:text-gray-300 ml-1">{t('overview.completedStatus')}</span>
          </div>
        </div>

        {/* Right: Stats */}
        <div className="flex items-center gap-6">
          <div className="flex items-center gap-1.5">
            <Layers className="w-4 h-4 text-blue-500 dark:text-blue-400" />
            <span className="text-sm text-gray-600 dark:text-gray-200">
              <span className="font-semibold text-gray-900 dark:text-white">{doneEpics}/{totalEpics}</span> {t('overview.epicsLabel')}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <BookOpen className="w-4 h-4 text-indigo-500 dark:text-indigo-400" />
            <span className="text-sm text-gray-600 dark:text-gray-200">
              <span className="font-semibold text-gray-900 dark:text-white">{doneStories}/{totalStories}</span> {t('overview.storiesLabel')}
            </span>
          </div>
        </div>
      </div>

      {/* Progress bar */}
      <div className="mt-3 h-2.5 bg-blue-100 dark:bg-blue-900/40 rounded-full overflow-hidden">
        <div
          className="h-full bg-blue-500 dark:bg-blue-400 rounded-full transition-all"
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

function BmadSection({
  data,
  isLoading,
  isRefreshing,
  error,
  retry,
  projectSlug,
  runs,
  engineState,
  engineControl,
}: {
  data: BmadStatusResponse | null;
  isLoading: boolean;
  isRefreshing: boolean;
  error: string | null;
  retry: () => void;
  projectSlug: string;
  /** The project's runs — the overview page's one read (MethodologyOverview, Story 66.1). */
  runs: RunnerInstanceRow[] | null;
  /** The dashboard engine choice — `engine` is the effective explicit pick (undefined = server chain). */
  engineState: MethodologyEngineState;
  engineControl: React.ReactNode;
}) {
  const { t } = useTranslation('common');
  const engine = engineState.engine;
  // BS-38: the loop pins an explicit engine (pick, else the project default).
  // The project default and the loop cap come from one settings read (Story 66.1).
  const projectSettings = useProjectSettingsRead(projectSlug, { followGlobalDefault: true });
  const loopEngine = loopEngineFor(engineState, effectiveEngineOf(projectSettings));
  const loopCap = methodologyLoopMaxOf(projectSettings, 'bmadLoopMax');
  // What the launch buttons below already have going (read once for both cards).
  const launches = useDashboardLaunches(projectSlug, runs);
  return (
    <div className="px-6 pt-6 space-y-4">
      {/* Run-engine override for every launch surface below (GroveSpec/WeaveDoc
          parity). The BMad prompts themselves are engine-agnostic — the slash
          command is native on Claude and a wrapper-skill description literal on
          Codex — so this control only PINS the engine, it never rewrites them. */}
      {engineControl}

      {/* Loading: show skeleton matching actual layout */}
      {isLoading && <BmadSkeleton />}

      {/* Error / stale notice (ISSUE-124): red card only when nothing is cached */}
      {error && (
        <MethodologyLoadError
          title={t('overview.bmadLoadFailed')}
          error={error}
          retry={retry}
          hasData={data !== null}
        />
      )}

      {/* BMad summary + next steps + detail cards */}
      {data && (
        <>
          <BmadSummaryCard epics={data.epics} isRefreshing={isRefreshing} />
          {data.gateParseErrors && data.gateParseErrors.length > 0 && (
            <OverviewNotice role="alert" title={t('overview.gateParseErrorTitle')} count={data.gateParseErrors.length} testId="bmad-parse-notice">
              <p className="text-xs text-gray-600 dark:text-gray-300 mb-2">
                {t('overview.gateParseErrorBody', { count: data.gateParseErrors.length })}
              </p>
              <ul className="text-xs text-gray-600 dark:text-gray-300 list-disc list-inside space-y-0.5">
                {data.gateParseErrors.map((e) => (
                  <li key={e.file}>
                    <code className="font-mono">{e.file}</code>
                  </li>
                ))}
              </ul>
            </OverviewNotice>
          )}
          {/* Everything the provider found but could not read or validate —
              shown as absent in the cards below, so say it was not read. */}
          {data.parseErrors && data.parseErrors.length > 0 && (
            <OverviewNotice role="alert" title={t('overview.bmadParseErrorTitle')} count={data.parseErrors.length} testId="bmad-read-notice">
              <p className="text-xs text-gray-600 dark:text-gray-300 mb-2">
                {t('overview.bmadParseErrorBody', { count: data.parseErrors.length })}
              </p>
              <ul className="text-xs text-gray-600 dark:text-gray-300 list-disc list-inside space-y-0.5">
                {data.parseErrors.map((e, i) => (
                  <li key={`${e.file}-${i}`} className="break-words">
                    <code className="font-mono break-all">{e.file}</code> — {e.message}
                  </li>
                ))}
              </ul>
            </OverviewNotice>
          )}
          <NextStepRecommender
            data={data}
            projectSlug={projectSlug}
            isRefreshing={isRefreshing}
            engine={engine}
            launches={launches}
            onRefresh={retry}
          />
          <BmadLoopCard data={data} projectSlug={projectSlug} loopEngine={loopEngine} cap={loopCap} launches={launches} />
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <DocumentStatusCard
              documents={data.documents}
              auxiliaryDocuments={data.auxiliaryDocuments}
              projectSlug={projectSlug}
              engine={engine}
              launches={launches}
            />
            <EpicProgressCard
              epics={data.epics}
              projectSlug={projectSlug}
              storyBasePath={data.config.devStoryLocation}
            />
          </div>
        </>
      )}
    </div>
  );
}

export function BmadOverview({ runs }: { runs: RunnerInstanceRow[] | null }) {
  const { projectSlug } = useParams<{ projectSlug: string }>();
  const { projects } = useProjectStore();
  const project = projects.find((p) => p.projectSlug === projectSlug);
  const isBmadProject = project?.isBmadProject ?? false;

  const engineState = useMethodologyEngineChoice(projectSlug ?? '');
  const { status, methodology, isLoading, isRefreshing, error, retry } = useMethodologyStatus(
    isBmadProject ? projectSlug : undefined,
  );
  // The dispatcher (Story 43.3) routes here for STORE methodology === 'bmad',
  // but the endpoint re-resolves from disk — after an external transition (other
  // device / CLI) the envelope can carry a different methodology's payload, and
  // casting that into BmadStatusResponse would crash the stats reducers. Gate the
  // cast on the envelope's own discriminator; a mismatch renders the empty state
  // until the store catches up.
  const data = methodology === 'bmad' ? (status as BmadStatusResponse | null) : null;

  return (
    <>
      {isBmadProject && projectSlug && (
        <>
          <BmadSection
            data={data}
            isLoading={isLoading}
            isRefreshing={isRefreshing}
            error={error}
            retry={retry}
            projectSlug={projectSlug}
            runs={runs}
            engineState={engineState}
            engineControl={<MethodologyEngineSelect state={engineState} />}
          />
          {/* Visual separator between BMad and general sections */}
          <div className="mx-6 border-t border-gray-300 dark:border-surface-line" />
        </>
      )}
      <ProjectOverviewPage />
    </>
  );
}
