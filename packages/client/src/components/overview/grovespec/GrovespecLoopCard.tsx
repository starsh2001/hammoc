/**
 * GrovespecLoopCard - run `grovespec next` as a runner-instance loop from the
 * overview (Story 55.2).
 *
 * Two runner buttons (ask / auto) generate the hm.js loop source (plain
 * `grovespec next` / `grovespec next auto` prompts — no snippet expansion
 * needed), spawn it as an unsaved runner instance labeled after the command
 * (`grovespec-next` / `grovespec-next-auto`, shown as "<label> #N") through
 * the hub's create REST, and
 * navigate to that instance's detail. The 4-branch card state comes from
 * `computeGrovespecLoopState` — display-only coarse judgment; each
 * iteration's prompt owns the actual routing. Auto asks for confirmation
 * first: its opening move may be machine-approving a spec the user never saw
 * (`approved_by: machine`, resurfaced until `grovespec ratify`). This card is
 * loop-only: when the planning pass is due, both runners render disabled under
 * a "complete plan first" notice — the plan recommendation itself lives on the
 * next-step card (plan's interview and gates are the human's, so looping it is
 * meaningless).
 *
 * No queue gating (`useQueueBusy` was the one-queue-per-project premise) —
 * concurrency defense is the runner's global cap; only an in-flight spawn
 * guard remains. The `loopEngine` prop (loopEngineFor, BS-38) is the engine
 * every iteration's session is pinned to in the generated source — the
 * selector's pick, or on Default the project's effective default engine;
 * while it is unresolved or unavailable both runners stay disabled with the
 * reason instead of switching engines. No permissionMode: runner
 * sessions run dontAsk (54.1 ⑸) — the card and dialog say so instead of
 * pretending otherwise.
 *
 * While a run of either mode has not ended (running, paused, stopped by an
 * error) both buttons open it instead of spawning another — both modes drive
 * the same work; it is ended on its runner screen first to start a new one.
 * A start that waited on a dialog (auto confirm, run-level pick) judges that
 * again when it finally launches (SR-B v2 #25).
 *
 * Format 2 (GroveSpec 1.0): the branch comes from the runtime's own `next`
 * answer (computeGrovespecLoopState dispatches). Two states are its own — every
 * remaining package blocked (`blocked`: both runners off, the next-step card
 * says by what) and a ruling only a person makes (a `ruling` waiting item,
 * shown with the runtime's reason verbatim). It keeps no recheck ledger, so the
 * auto dialog's "change impact is checked first" line is format 1's alone.
 */

import { OverviewNotice } from '../OverviewNotice';
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  Bot,
  FastForward,
  Repeat,
} from 'lucide-react';
import { isGrovespecV2, type EngineProvider, type GrovespecAnyStatusResponse } from '@hammoc/shared';

import { loopEngineCopy, type LoopEngineState } from '../MethodologyEngineSelect';

import {
  buildGrovespecNextLoopScript,
  computeGrovespecLoopState,
  type GrovespecWaitingItem,
} from '../../../utils/grovespecLoop.js';
import type { MethodologyLoopMaxState } from '../../../hooks/useMethodologyLoopMax.js';
import { computeGrovespecNextSteps } from '../../../utils/grovespecRecommendations.js';
import { useRunnerLaunch } from '../../../hooks/useRunnerLaunch';
import { toastRunnerError } from '../../scriptRunner/runnerUi';
import { activeLoopRuns, GROVESPEC_LOOP_LABEL_LIST, GROVESPEC_LOOP_LABELS } from '../../../utils/dashboardLaunches';
import type { DashboardLaunches } from '../../../hooks/useDashboardLaunches';
import { launchedRuns, LaunchedWorkNotes, useLaunchGuard } from '../LaunchedWork';
import { useOverlayEscape } from '../../../hooks/useOverlayEscape';

// ---------------------------------------------------------------------------
// Auto confirm dialog (SnippetCopyConflictDialog overlay idiom)
// ---------------------------------------------------------------------------

function AutoLoopConfirmDialog({
  machineTakeable,
  recheckFirst,
  disabled,
  blockedReason,
  engine,
  onConfirm,
  onCancel,
}: {
  machineTakeable: string[];
  recheckFirst: boolean;
  disabled: boolean;
  blockedReason?: string;
  engine?: EngineProvider;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation('common');
  // Escape = cancel, through the shared stack (topmost layer only, key marked handled).
  useOverlayEscape(true, onCancel);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('nextSteps.grovespecLoop.dialogTitle')}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onCancel}
      data-testid="grovespec-auto-loop-dialog"
    >
      <div
        className="w-full max-w-md rounded-lg bg-white dark:bg-gray-900 p-5 shadow-lg flex flex-col gap-4"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100 flex items-center gap-2">
          <FastForward className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
          {t('nextSteps.grovespecLoop.dialogTitle')}
        </h2>
        <p className="text-sm text-gray-700 dark:text-gray-300">
          {t('nextSteps.grovespecLoop.dialogBody')}
        </p>

        {machineTakeable.length > 0 && (
          <div className="rounded-lg border border-amber-300 dark:border-amber-800/60 bg-amber-50 dark:bg-amber-900/20 px-3 py-2 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 flex-shrink-0 mt-0.5" />
            <p className="text-xs text-amber-800 dark:text-amber-200">
              {t(recheckFirst ? 'nextSteps.grovespecRecheck.autoAfterRecheck' : 'nextSteps.grovespecLoop.dialogFirstAction', {
                ids: machineTakeable.join(', '),
              })}
            </p>
          </div>
        )}

        {/* Runner semantics, honestly: the engine the generated source pins
            (the card's resolved loop engine), and which settings its sessions
            follow. Unresolved → no line; the blocked reason below explains. */}
        {engine && (
          <p className="text-xs text-gray-500 dark:text-gray-400" data-testid="grovespec-auto-loop-dialog-engine">
            {engine === 'codex'
              ? t('nextSteps.grovespecLoop.dialogRunnerNoteCodex')
              : t('nextSteps.grovespecLoop.dialogRunnerNote')}
          </p>
        )}

        {blockedReason && <p role="status" className="text-xs text-amber-700 dark:text-amber-300">{blockedReason}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onCancel}
            className="px-3 py-1.5 text-sm rounded-md text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            {t('nextSteps.grovespecLoop.dialogCancel')}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={disabled}
            data-testid="grovespec-auto-loop-confirm"
            className="px-3 py-1.5 text-sm rounded-md bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {t('nextSteps.grovespecLoop.dialogConfirm')}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

interface GrovespecLoopCardProps {
  data: GrovespecAnyStatusResponse;
  projectSlug: string;
  isRefreshing?: boolean;
  isStale?: boolean;
  /** The loop's engine (loopEngineFor) — always explicit in the generated source. */
  loopEngine: LoopEngineState;
  /** One cap for both runners, from project settings › GroveSpec — the settings read the loop engine shares (Story 66.1). */
  cap: MethodologyLoopMaxState;
  /** What the overview's launch buttons already have going (useDashboardLaunches). */
  launches?: DashboardLaunches;
}

export function GrovespecLoopCard({ data, projectSlug, loopEngine, cap, isRefreshing, isStale, launches }: GrovespecLoopCardProps) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const [dialogOpen, setDialogOpen] = useState(false);
  // In-flight spawn guard — the double-click defense (queue-busy gating is
  // gone; concurrent loop instances are a legitimate runner state).
  const [starting, setStarting] = useState(false);
  const { loopMax, unread: capUnread, reload: reloadCap } = cap;
  const { launch, dialog: runLevelDialog } = useRunnerLaunch(projectSlug);
  const { launch: launchOrOpen, dialog: launchedDialog } = useLaunchGuard(projectSlug);
  // Null while the run list is unknown — the buttons then start nothing (LaunchedWork).
  const going = launchedRuns(launches ? activeLoopRuns(launches.runs, GROVESPEC_LOOP_LABEL_LIST) : []);
  // SR-B v2 #25: a start that waited on a dialog (the auto confirm, the run-level
  // pick) asks the guard again with the runs going NOW — a loop another tab or
  // device started meanwhile is opened, never doubled (Q-05-04).
  const goingRef = useRef(going);
  goingRef.current = going;
  const stillStarts = () => {
    let starts = false;
    launchOrOpen(goingRef.current, [], () => {
      starts = true;
    });
    return starts;
  };

  const { branch, planKind, waiting, machineTakeable, machineApprovedCount, backlogTotal } =
    computeGrovespecLoopState(data);
  const v2 = isGrovespecV2(data);
  const executionBlocked = isRefreshing || isStale;
  const schedulingBlocked = branch === 'recheck-error' || branch === 'recheck-wait' || branch === 'blocked';
  const engineCopy = loopEngineCopy(loopEngine, t);
  const engine = loopEngine.engine;

  // Nothing to drive and nothing to ratify — no card at all.
  if (branch === 'none' && machineApprovedCount === 0) return null;

  const startLoop = async (auto: boolean) => {
    if (loopMax === undefined || starting || executionBlocked || branch !== 'loop' || !engine || loopEngine.blocked) return;
    setStarting(true);
    try {
      const source = buildGrovespecNextLoopScript(auto, loopMax, engine);
      const label = auto ? GROVESPEC_LOOP_LABELS.auto : GROVESPEC_LOOP_LABELS.ask;
      const instance = await launch({ source, label }, { proceed: stillStarts });
      if (!instance) return; // the person cancelled the run-level pick
      navigate(`/project/${projectSlug}/runner/${instance.instanceId}`);
    } catch (err) {
      // Spawn refusals arrive code-preserved (isolation fail-closed included).
      toastRunnerError(err, t);
    } finally {
      setStarting(false);
    }
  };

  // Both modes drive the same work (0.18: a clean sealed gate is the loop's
  // own approve step), so both run exactly on the `loop` branch — human-wait,
  // plan, and the rest leave nothing either mode may pick.
  // Both also wait for the cap and the engine: a run must not start on a default
  // the project overrides, nor on an engine that is unresolved or unavailable.
  const capPending = loopMax === undefined;
  const runDisabled = starting || capPending || executionBlocked || loopEngine.blocked !== null || branch !== 'loop';
  const blockedReason = isStale
    ? t('nextSteps.grovespecRecheck.stale')
    : isRefreshing
      ? t('nextSteps.refreshing')
      : branch === 'recheck-error'
        ? // Format 2 reads no ledgers itself — it is the runtime that cannot decide (or answer).
          v2 ? t('nextSteps.grovespecV2.loopUndecided') : t('nextSteps.grovespecRecheck.errorDesc')
        : branch === 'recheck-wait'
          ? t('nextSteps.grovespecRecheck.waitingDesc')
          : branch === 'blocked'
            ? t('nextSteps.grovespecV2.loopBlocked')
            : undefined;

  const waitingLine = (item: GrovespecWaitingItem): string => {
    if (item.kind === 'tree-approval') return t('nextSteps.grovespecLoop.waitingTree');
    if (item.kind === 'spec-issues') return t('nextSteps.grovespecLoop.waitingSpec');
    // The runtime's own reason, verbatim — it names the record to rule on.
    if (item.kind === 'ruling') return item.text ?? '';
    return t('nextSteps.grovespecConfirmLine');
  };

  return (
    <div className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5">
      <div className="flex items-center justify-between gap-2 mb-4 flex-wrap">
        <h2 className="font-semibold text-gray-900 dark:text-white flex items-center gap-2">
          <Repeat className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
          {t('nextSteps.grovespecLoop.title')}
        </h2>
        {machineApprovedCount > 0 && (
          <span
            data-testid="grovespec-ratify-badge"
            className="text-xs px-2 py-0.5 rounded-full bg-violet-100 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300 flex items-center gap-1"
          >
            <Bot className="w-3 h-3" />
            {t('nextSteps.grovespecLoop.ratifyBadge', { count: machineApprovedCount })}
          </span>
        )}
        {/* Human-decision items — visible in every branch (they explain both a
            disabled ask button and what auto would take first). */}
        {waiting.length > 0 && (
          <OverviewNotice title={t('nextSteps.grovespecLoop.waitingTitle')} count={waiting.length} testId="grovespec-waiting-notice">
            <ul className="space-y-1 text-xs text-gray-600 dark:text-gray-300">
              {waiting.map((item) => (
                <li key={`${item.kind}-${item.nodeId}`}>
                  <span className="font-semibold">
                    {item.nodeId === 'tree'
                      ? t('nextSteps.grovespecTreeVerifyLabel')
                      : `${item.nodeId} ${item.name ?? ''}`.trim()}
                  </span>
                  {' · '}
                  {waitingLine(item)}
                </li>
              ))}
            </ul>
          </OverviewNotice>
        )}

        {/* Plan-due notice — this card stays loop-only: the runners below render
            disabled, and the plan recommendation itself lives on the next-step
            card. */}
        {branch === 'plan' && (
          <OverviewNotice title={t('nextSteps.grovespecLoop.planNoticeTitle')} testId="grovespec-loop-plan-notice">
            <p className="text-xs text-gray-600 dark:text-gray-300">
              {planKind === 'initial'
                ? t('nextSteps.grovespecLoop.planInitialDesc')
                : v2
                  ? // Format 2's parked work is more than the backlog count (planned
                    // nodes in no package, hand edits) — the runtime's own line names it.
                    t('nextSteps.grovespecV2.loopPlanFollowup')
                  : t('nextSteps.grovespecLoop.planFollowupDesc', { count: backlogTotal })}
            </p>
          </OverviewNotice>
        )}
        {(schedulingBlocked || executionBlocked) && (
          <p role="status" data-testid="grovespec-loop-blocked-reason" className="w-full text-xs text-amber-700 dark:text-amber-300">
            {blockedReason}
          </p>
        )}
      </div>

      {branch !== 'none' && (
        <div className="space-y-2">
            <button
              onClick={() => launchOrOpen(going, [], () => void startLoop(false))}
              disabled={runDisabled}
              data-testid="grovespec-loop-ask"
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
                <span className="text-sm font-medium block">
                  {t('nextSteps.grovespecLoop.askButton')}
                </span>
                <span
                  className={`text-xs block ${runDisabled ? 'text-gray-500 dark:text-gray-300' : 'text-emerald-600/70 dark:text-emerald-400/70'}`}
                >
                  {branch === 'human-wait'
                    ? t('nextSteps.grovespecLoop.askIdle')
                    : t('nextSteps.grovespecLoop.askDesc', { max: loopMax ?? '…' })}
                </span>
              </div>
            </button>

            <button
              onClick={() => launchOrOpen(going, [], () => setDialogOpen(true))}
              disabled={runDisabled}
              data-testid="grovespec-loop-auto"
              className={`w-full flex items-center gap-3 px-4 py-3 rounded-lg transition-colors text-left ${
                runDisabled
                  ? 'opacity-50 cursor-not-allowed bg-gray-100/80 dark:bg-surface-subtle/50 text-gray-700 dark:text-gray-200'
                  : 'cursor-pointer bg-gray-100/80 dark:bg-surface-subtle/50 text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle'
              }`}
            >
              <FastForward
                className={`w-4 h-4 flex-shrink-0 ${runDisabled ? 'text-gray-500 dark:text-gray-400' : 'text-emerald-600 dark:text-emerald-400'}`}
              />
              <div className="min-w-0 flex-1">
                <span className="text-sm font-medium block">
                  {t('nextSteps.grovespecLoop.autoButton')}
                </span>
                <span className="text-xs block text-gray-500 dark:text-gray-300">
                  {t('nextSteps.grovespecLoop.autoDesc', { max: loopMax ?? '…' })}
                </span>
              </div>
            </button>
            <LaunchedWorkNotes projectSlug={projectSlug} work={going} opens />
        </div>
      )}

      {/* The engine the generated source pins (= the engine the sessions run on). */}
      {branch !== 'none' && engineCopy.note && (
        <p className="mt-2 text-xs text-gray-500 dark:text-gray-400" data-testid="grovespec-loop-runner-note">
          {engineCopy.note}
        </p>
      )}
      {branch !== 'none' && engineCopy.blockedReason && (
        <p role="status" className="mt-1 text-xs text-amber-700 dark:text-amber-300" data-testid="grovespec-loop-engine-blocked">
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
              data-testid="grovespec-loop-engine-retry"
              className="ml-2 underline cursor-pointer hover:text-amber-900 dark:hover:text-amber-100"
            >
              {t('nextSteps.loopRunner.engineRetry')}
            </button>
          )}
        </p>
      )}
      {/* The cap is the default only because the project settings could not be
          read — said only when the loops can run at all (RU-04.2.1 v2 #25). */}
      {branch !== 'none' && capUnread && loopEngine.blocked === null && (
        <p role="status" className="mt-1 text-xs text-amber-700 dark:text-amber-300" data-testid="grovespec-loop-cap-unread">
          {t('nextSteps.loopRunner.capUnread', { max: loopMax })}
        </p>
      )}

      {dialogOpen && (
        <AutoLoopConfirmDialog
          machineTakeable={machineTakeable}
          // Format 2 keeps no recheck ledger — nothing runs ahead of the clean gates.
          recheckFirst={!isGrovespecV2(data) && computeGrovespecNextSteps(data).phase === 'recheck'}
          disabled={runDisabled}
          blockedReason={blockedReason ?? engineCopy.blockedReason}
          engine={engine}
          onConfirm={() => {
            setDialogOpen(false);
            if (stillStarts()) void startLoop(true);
          }}
          onCancel={() => setDialogOpen(false)}
        />
      )}
      {runLevelDialog}
      {launchedDialog}
    </div>
  );
}
