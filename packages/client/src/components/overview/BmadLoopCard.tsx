/**
 * BmadLoopCard - run the %bmad-auto loop as a runner instance from the BMad
 * overview (Story 55.2).
 *
 * The BMad sibling of GrovespecLoopCard: one runner button expands the
 * `%bmad-auto` snippet through the server's single resolver (generation-time
 * expansion — the runner never expands snippets), generates the hm.js loop
 * source, spawns it as an unsaved runner instance labeled `bmad-auto` (shown
 * as "bmad-auto #N") through the hub's create REST, and
 * navigates to that instance's detail. The 4-branch card state comes from
 * `computeBmadLoopState` — display-only coarse judgment; each iteration's
 * prompt (%bmad-auto) owns the actual routing. BMad has a single mode: the
 * Draft validation gate auto-approves only on a clean blank-slate pass — a
 * rule of the workflow itself, so no per-run confirm dialog. Document phases
 * render the runner disabled under a "finish the documents first" notice —
 * the document CTAs live on the next-step / document cards (elicitation with
 * the human, not loopable).
 *
 * No queue gating (`useQueueBusy` was the one-queue-per-project premise) —
 * concurrency defense is the runner's global cap; only an in-flight spawn
 * guard remains. The `loopEngine` prop (loopEngineFor, BS-38) is the engine
 * every iteration's session is pinned to in the generated source — the
 * selector's pick, or on Default the project's effective default engine. The
 * note under the button names it; while it is unresolved or unavailable the
 * run stays disabled with the reason instead of switching engines.
 *
 * While a bmad-auto run has not ended (running, paused, stopped by an error)
 * the button opens it instead of spawning another — it is ended on its runner
 * screen first to start a new one.
 */

import { OverviewNotice } from './OverviewNotice';
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { PauseCircle, Repeat } from 'lucide-react';
import type { BmadStatusResponse } from '@hammoc/shared';

import { loopEngineCopy, type LoopEngineState } from './MethodologyEngineSelect';
import { buildBmadAutoLoopScript, computeBmadLoopState } from '../../utils/bmadLoop.js';
import type { MethodologyLoopMaxState } from '../../hooks/useMethodologyLoopMax.js';
import { ApiError } from '../../services/api/client';
import { useRunnerLaunch } from '../../hooks/useRunnerLaunch';
import { resolveSnippetPrompts } from '../../services/api/snippetsApi';
import { toastRunnerError } from '../scriptRunner/runnerUi';
import { activeLoopRuns, BMAD_LOOP_LABEL } from '../../utils/dashboardLaunches';
import type { DashboardLaunches } from '../../hooks/useDashboardLaunches';
import { launchedRuns, LaunchedWorkNotes, useLaunchGuard } from './LaunchedWork';

interface BmadLoopCardProps {
  data: BmadStatusResponse;
  projectSlug: string;
  /** The loop's engine (loopEngineFor) — always explicit in the generated source. */
  loopEngine: LoopEngineState;
  /** The loop's iteration cap — from the settings read the loop engine shares (Story 66.1). */
  cap: MethodologyLoopMaxState;
  /** What the overview's launch buttons already have going (useDashboardLaunches). */
  launches?: DashboardLaunches;
}

export function BmadLoopCard({ data, projectSlug, loopEngine, cap, launches }: BmadLoopCardProps) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  // In-flight spawn guard — the double-click defense (queue-busy gating is
  // gone; concurrent loop instances are a legitimate runner state).
  const [starting, setStarting] = useState(false);
  const { loopMax, unread: capUnread, reload: reloadCap } = cap;
  const { launch, dialog: runLevelDialog } = useRunnerLaunch(projectSlug);
  const { launch: launchOrOpen, dialog: launchedDialog } = useLaunchGuard(projectSlug);
  // Null while the run list is unknown — the button then starts nothing (LaunchedWork).
  const going = launchedRuns(launches ? activeLoopRuns(launches.runs, [BMAD_LOOP_LABEL]) : []);
  // SR-B v2 #25: a start that waited on the run-level pick asks the guard again
  // with the runs going NOW — a loop started meanwhile is opened, never doubled.
  const goingRef = useRef(going);
  goingRef.current = going;
  const stillStarts = () => {
    let starts = false;
    launchOrOpen(goingRef.current, [], () => {
      starts = true;
    });
    return starts;
  };

  const { branch } = computeBmadLoopState(data);
  const engineCopy = loopEngineCopy(loopEngine, t);

  // Nothing to drive — no card at all.
  if (branch === 'none') return null;

  const startLoop = async () => {
    if (loopMax === undefined || starting || !loopEngine.engine || loopEngine.blocked) return;
    setStarting(true);
    try {
      // Generation-time snippet expansion (server's resolveSnippet — project
      // override → global → bundled, the same precedence every caller sees).
      let prompts: string[];
      try {
        ({ prompts } = await resolveSnippetPrompts(projectSlug, '%bmad-auto'));
      } catch (err) {
        // Snippet resolution failed — a defined reason, never a silent no-op.
        toast.error(t('nextSteps.loopRunner.snippetResolveFailed'), {
          description: err instanceof ApiError ? err.message : undefined,
        });
        return;
      }
      const source = buildBmadAutoLoopScript(loopMax, prompts, loopEngine.engine);
      const instance = await launch({ source, label: BMAD_LOOP_LABEL }, { proceed: stillStarts });
      if (!instance) return; // the person cancelled the run-level pick
      navigate(`/project/${projectSlug}/runner/${instance.instanceId}`);
    } catch (err) {
      // Spawn refusals arrive code-preserved (isolation fail-closed included).
      toastRunnerError(err, t);
    } finally {
      setStarting(false);
    }
  };

  // Also waits for the cap and the engine: a run must not start on a default the
  // project overrides, nor on an engine that is unresolved or unavailable.
  const runDisabled = starting || loopMax === undefined || loopEngine.blocked !== null || branch !== 'loop';

  return (
    <div className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5">
      <div className="flex items-center justify-between gap-2 mb-4 flex-wrap">
        <h2 className="font-semibold text-gray-900 dark:text-white flex items-center gap-2">
          <Repeat className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
          {t('nextSteps.bmadLoop.title')}
        </h2>
        {/* The next-step card owns the parked-story list; explain only the runner here. */}
        {branch === 'human-wait' && (
          <p className="mb-3 flex items-center gap-2 text-xs text-gray-600 dark:text-gray-300">
            <PauseCircle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            {t('nextSteps.bmadLoop.waitingTitle')}
          </p>
        )}

        {/* Document-phase notice — this card stays loop-only: the runner below
            renders disabled, and the document CTAs live on the next-step and
            document cards. */}
        {branch === 'doc' && (
          <OverviewNotice title={t('nextSteps.bmadLoop.docNoticeTitle')} testId="bmad-loop-doc-notice">
            <p className="text-xs text-gray-600 dark:text-gray-300">
              {t('nextSteps.bmadLoop.docNoticeDesc')}
            </p>
          </OverviewNotice>
        )}
      </div>

      <button
        onClick={() => launchOrOpen(going, [], () => void startLoop())}
        disabled={runDisabled}
        data-testid="bmad-loop-run"
        className={`w-full flex items-center gap-3 px-4 py-3 rounded-lg transition-colors text-left ${
          runDisabled
            ? 'opacity-50 cursor-not-allowed bg-gray-100/80 dark:bg-surface-subtle/50 text-gray-700 dark:text-gray-200'
            : 'cursor-pointer bg-emerald-50 dark:bg-emerald-900/20 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/30'
        }`}
      >
        <Repeat
          className={`w-4 h-4 flex-shrink-0 ${runDisabled ? 'text-gray-500 dark:text-gray-400' : 'text-emerald-600 dark:text-emerald-400'}`}
        />
        <div className="min-w-0 flex-1">
          <span className="text-sm font-medium block">{t('nextSteps.bmadLoop.runButton')}</span>
          <span
            className={`text-xs block ${runDisabled ? 'text-gray-500 dark:text-gray-300' : 'text-emerald-600/70 dark:text-emerald-400/70'}`}
          >
            {branch === 'human-wait'
              ? t('nextSteps.bmadLoop.runIdle')
              : t('nextSteps.bmadLoop.runDesc', { max: loopMax ?? '…' })}
          </span>
        </div>
      </button>
      <LaunchedWorkNotes projectSlug={projectSlug} work={going} opens />

      {/* The engine the generated source pins (= the engine the sessions run on). */}
      {engineCopy.note && (
        <p className="mt-2 text-xs text-gray-500 dark:text-gray-400" data-testid="bmad-loop-runner-note">
          {engineCopy.note}
        </p>
      )}
      {engineCopy.blockedReason && (
        <p role="status" className="mt-1 text-xs text-amber-700 dark:text-amber-300" data-testid="bmad-loop-engine-blocked">
          {engineCopy.blockedReason}
          {/* Engine and cap come from the same settings read — retry both (RU-04.2.1 v2 #25). */}
          {loopEngine.blocked === 'failed' && (
            <button
              type="button"
              onClick={() => {
                loopEngine.reload();
                // The overview hands both from one read (Story 66.1) — one retry reads it.
                if (reloadCap !== loopEngine.reload) reloadCap();
              }}
              data-testid="bmad-loop-engine-retry"
              className="ml-2 underline cursor-pointer hover:text-amber-900 dark:hover:text-amber-100"
            >
              {t('nextSteps.loopRunner.engineRetry')}
            </button>
          )}
        </p>
      )}
      {/* The cap is the default only because the project settings could not be
          read — said only when the loop can run at all (RU-04.2.1 v2 #25). */}
      {capUnread && loopEngine.blocked === null && (
        <p role="status" className="mt-1 text-xs text-amber-700 dark:text-amber-300" data-testid="bmad-loop-cap-unread">
          {t('nextSteps.loopRunner.capUnread', { max: loopMax })}
        </p>
      )}
      {runLevelDialog}
      {launchedDialog}
    </div>
  );
}
