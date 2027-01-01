/**
 * MethodologyOverview - overview enum dispatcher / routing skeleton (Epic 43, Story 43.3)
 *
 * The project index route renders this, which branches on the project's
 * first-class `methodology` discriminator and delegates to that methodology's
 * own overview. `bmad` maps to the BMad overlay, `grovespec` to the GroveSpec
 * overlay (Story 42.2), and `weavedoc` to the WeaveDoc overlay (Story 45.2);
 * every other case — `none` and not-yet-loaded projects — falls back to the
 * generic ProjectOverviewPage.
 *
 * This is a STATIC switch with direct imports, NOT a self-registering registry:
 * on the client a self-registration side-effect is fragile (bundler tree-shaking
 * can drop an "imported by no one" registration, and it depends on import order).
 * A static import + switch is wired deterministically (SM Decision 1). Consumer
 * epics register their overview by adding one case + one import here.
 */

import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import type { Methodology } from '@hammoc/shared';
import { useProjectStore } from '../stores/projectStore.js';
import { projectsApi } from '../services/api/projects.js';
import { getMethodologyBadge } from '../utils/methodologyPresentation.js';
import { BmadOverview } from './BmadOverview.js';
import { GrovespecOverview } from './GrovespecOverview.js';
import { WeavedocOverview } from './WeavedocOverview.js';
import { OverviewNotice } from '../components/overview/OverviewNotice';
import { HarnessOnboardingBanner } from '../components/overview/HarnessOnboardingBanner';
import { CodexHookApprovalNotice } from '../components/overview/CodexHookApprovalNotice';
import { RunnerStopsNotice } from '../components/overview/RunnerStopsNotice';
import { useMethodologyEngineChoice } from '../components/overview/MethodologyEngineSelect.js';
import { useProjectRunnerRows } from '../hooks/useProjectRunnerRows.js';
import { ProjectOverviewPage } from './ProjectOverviewPage.js';

export function MethodologyOverview() {
  const { projectSlug } = useParams<{ projectSlug: string }>();
  const { t } = useTranslation('common');
  const { projects } = useProjectStore();
  // One lookup, two derivations: the banner needs the marker list as well as the
  // methodology the switch routes on. A project that has not loaded yet still
  // leaves methodology `undefined` and falls to the generic overview, unchanged.
  const project = projects.find((p) => p.projectSlug === projectSlug);
  const methodology = project?.methodology;
  // The methodology dashboards' engine pick (shared per project) — the
  // onboarding banner judges and launches with it (Story BS-33).
  const engineState = useMethodologyEngineChoice(projectSlug ?? '');
  // The project's runs, read once for the stop notice and the methodology
  // dashboard's launch buttons (Story 66.1).
  const runs = useProjectRunnerRows(projectSlug);

  // In-flight guard for the banner's dashboard switch — one PATCH at a time.
  const [switching, setSwitching] = useState(false);

  /**
   * Dashboard switch for a coexisting-marker project: persist the pick as the
   * project's `methodologyOverride` (the SAME field the transition flow and the
   * hand-edited settings file use — resolveMethodology already prefers it over
   * disk detection), then refetch the project list so this dispatcher re-routes.
   * Files are never touched: this changes what is DISPLAYED, not what is
   * installed — cleaning markers up stays with the Switch-methodology flow.
   */
  const switchDashboard = async (m: Methodology) => {
    if (!projectSlug || m === methodology || switching) return;
    setSwitching(true);
    try {
      await projectsApi.updateSettings(projectSlug, { methodologyOverride: m });
      await useProjectStore.getState().fetchProjects();
    } catch {
      toast.error(t('methodologyPicker.switchFailed'));
    } finally {
      setSwitching(false);
    }
  };

  // Coexisting markers (Story 48.3). The banner lives HERE, in the dispatcher,
  // rather than inside each overview: one placement covers all four branches
  // (including `none` and not-yet-loaded, which have no overview of their own to
  // host it) instead of three copies with one branch left uncovered.
  //
  // The banner is a PICKER, not just a notice: each detected marker renders as a
  // pill, the active one highlighted, and clicking another one switches the
  // dashboard on the spot (owner ask, 2026-09-08 — "여러 방법론이 중복되면
  // 대시보드도 선택할 수 있어야").
  const detectedMethodologies = project?.detectedMethodologies;
  const banner = detectedMethodologies && (
    <div className="px-6 pt-6">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-4">
        <OverviewNotice role="alert" title={t('methodologyPicker.dashboardPickerLabel')}>
          <p>{t('methodologyPicker.multipleDetected', {
            markers: detectedMethodologies.map((m) => getMethodologyBadge(m)?.label ?? m).join(', '),
          })}</p>
        </OverviewNotice>
        <div
          role="radiogroup"
          aria-label={t('methodologyPicker.dashboardPickerLabel')}
          className="flex items-center gap-2 flex-wrap"
        >
          {detectedMethodologies.map((m) => {
            const badge = getMethodologyBadge(m);
            const active = m === methodology;
            return (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={switching}
                data-testid={`methodology-dashboard-${m}`}
                onClick={() => void switchDashboard(m)}
                className={`px-2.5 py-1 text-xs rounded-md border transition-colors cursor-pointer
                            disabled:cursor-not-allowed disabled:opacity-60 ${
                              active
                                ? `${badge?.colorClass ?? ''} border-transparent font-semibold`
                                : 'border-gray-300 dark:border-surface-line text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle'
                            }`}
              >
                {badge?.label ?? m}
              </button>
            );
          })}
          {switching && (
            <Loader2
              data-testid="methodology-dashboard-switching"
              className="w-3.5 h-3.5 animate-spin text-amber-600 dark:text-amber-400"
            />
          )}
        </div>
      </div>
    </div>
  );

  // A marker the server could not check (permission, I/O) is not "no
  // methodology" (RU-04.1 #35): the server carries the list only when the
  // project resolved to 'none', and the overview says so instead of reading as
  // an empty project. Same dispatcher placement as the picker, same reason.
  const unreadableMarkers = methodology === 'none' ? project?.unreadableMethodologyMarkers : undefined;
  const unreadableNotice = unreadableMarkers && unreadableMarkers.length > 0 && (
    <div className="px-6 pt-6">
      <OverviewNotice
        role="alert"
        testId="methodology-marker-unreadable"
        title={t('methodologyPicker.markerUnreadableTitle')}
      >
        <p>{t('methodologyPicker.markerUnreadable', {
          markers: unreadableMarkers.map((m) => getMethodologyBadge(m)?.label ?? m).join(', '),
        })}</p>
      </OverviewNotice>
    </div>
  );

  // The switch keeps its branches, order, and default; only the return shape
  // changed so the banner can precede whichever overview was chosen.
  let overview;
  switch (methodology) {
    case 'bmad':
      overview = <BmadOverview runs={runs} />;
      break;
    case 'grovespec':
      overview = <GrovespecOverview runs={runs} />;
      break;
    case 'weavedoc':
      overview = <WeavedocOverview runs={runs} />;
      break;
    // Consumer epics register their overview here: one import + one case.
    default:
      // 'none' and undefined (not loaded) → generic overview
      overview = <ProjectOverviewPage />;
  }

  // Harness onboarding (Story BS-29) shares the dispatcher placement for the
  // same four-branch reason, below the methodology picker — choosing which
  // dashboard to show is the more pressing decision. It follows the dashboard's
  // engine pick; the generic overview has no pick control, so there it follows
  // the project's default engine (Story BS-33).
  const onboardingEngine =
    methodology === 'bmad' || methodology === 'grovespec' || methodology === 'weavedoc'
      ? engineState.engine
      : undefined;
  return (
    <>
      {banner}
      {unreadableNotice}
      {/* Runs of this project standing stopped (2026-10-21) — the dashboard is where
          a person starts more of them, so the ones waiting come first. */}
      {projectSlug && <RunnerStopsNotice projectSlug={projectSlug} rows={runs} />}
      {projectSlug && <HarnessOnboardingBanner projectSlug={projectSlug} engine={onboardingEngine} />}
      {/* Story BS-40: engine-independent — bundles register Codex hooks next to
          Claude's, so a Claude-first project still has Codex hooks left off. */}
      {projectSlug && <CodexHookApprovalNotice projectSlug={projectSlug} />}
      {overview}
    </>
  );
}
