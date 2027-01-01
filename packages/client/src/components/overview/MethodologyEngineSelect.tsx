/**
 * MethodologyEngineSelect — run-engine override for methodology launchers
 * (BMad · GroveSpec · WeaveDoc dashboards), the harness onboarding banner, and
 * the project board's card actions (Story BS-36 — same per-project pick).
 *
 * Every launch surface it governs (recommendation buttons, offers, open-item
 * actions, the loop runner, board card actions) dispatches with its answer:
 * - **Default** (the reset state) omits the provider, so the server resolves
 *   the default-engine chain (project override > global > Claude). The loop
 *   runner is the one exception — it bakes that chain's answer into its
 *   source instead (`loopEngineFor`, BS-38).
 * - **Claude / Codex** pins the engine explicitly on every dispatch, beating
 *   the chain (chat:send's explicit provider wins over the default chain).
 *
 * The choice is DEVICE-LOCAL, persisted per project in localStorage (the
 * DeviceLocalBadge pattern): it is a workbench preference for THIS screen, not
 * project state — the server-synced way to change the engine for everyone is
 * the project's default-engine override in settings.
 *
 * Availability follows the 44.4 selection-point rule: an unavailable engine's
 * option is disabled (no select-then-fail), and a STORED pick whose engine has
 * since become unavailable degrades to Default for dispatch with a visible
 * one-line notice — never a silent fallback, never a doomed launch. While the
 * status probes are still loading, nothing is disabled or degraded (the server
 * pre-block remains the backstop for that window).
 */

import { useCallback, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { EngineProvider } from '@hammoc/shared';
import { useCliStatus } from '../../hooks/useCliStatus';
import { useCodexStatus } from '../../hooks/useCodexStatus';
import type { ProjectEffectiveEngineState } from '../../hooks/useProjectEffectiveEngine';
import { DeviceLocalBadge } from '../DeviceLocalBadge';

export type MethodologyEngineChoice = 'default' | EngineProvider;

const STORAGE_PREFIX = 'hammoc.methodology-engine.';

// One pick per project, shared by every hook instance (the dashboard control,
// the harness onboarding banner above it — Story BS-33 — and the board's
// selector — Story BS-36): a change notifies them all.
const listeners = new Set<() => void>();
// Picks whose write to localStorage failed (private mode) — kept in memory.
const memoryChoices = new Map<string, MethodologyEngineChoice>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function readStoredChoice(projectSlug: string): MethodologyEngineChoice {
  const inMemory = memoryChoices.get(projectSlug);
  if (inMemory) return inMemory;
  try {
    const v = localStorage.getItem(STORAGE_PREFIX + projectSlug);
    return v === 'claude' || v === 'codex' ? v : 'default';
  } catch {
    return 'default';
  }
}

function writeChoice(projectSlug: string, c: MethodologyEngineChoice): void {
  try {
    if (c === 'default') localStorage.removeItem(STORAGE_PREFIX + projectSlug);
    else localStorage.setItem(STORAGE_PREFIX + projectSlug, c);
    memoryChoices.delete(projectSlug);
  } catch {
    memoryChoices.set(projectSlug, c);
  }
  listeners.forEach((l) => l());
}

export interface MethodologyEngineState {
  /** What the control shows selected (the stored pick, availability-blind). */
  choice: MethodologyEngineChoice;
  setChoice: (c: MethodologyEngineChoice) => void;
  /** Effective dispatch override — undefined = follow the server chain. */
  engine?: EngineProvider;
  /** True when a stored explicit pick is currently unavailable (dispatch degraded to Default). */
  degraded: boolean;
  claudeAvailable: boolean;
  codexAvailable: boolean;
}

export function useMethodologyEngineChoice(projectSlug: string): MethodologyEngineState {
  const choice = useSyncExternalStore(subscribe, () => readStoredChoice(projectSlug));

  const { isAvailable: claudeProbe, isLoading: cliLoading } = useCliStatus();
  const { codexStatus, isLoading: codexLoading } = useCodexStatus();
  // Loading counts as available: disabling/degrading on a probe that has not
  // answered yet would flicker every mount; the server pre-block covers the gap.
  const claudeAvailable = cliLoading ? true : claudeProbe;
  const codexAvailable = codexLoading
    ? true
    : codexStatus?.cliInstalled === true && codexStatus?.authenticated === true;

  const setChoice = useCallback(
    (c: MethodologyEngineChoice) => writeChoice(projectSlug, c),
    [projectSlug],
  );

  const chosenAvailable =
    choice === 'claude' ? claudeAvailable : choice === 'codex' ? codexAvailable : true;
  return {
    choice,
    setChoice,
    engine: choice !== 'default' && chosenAvailable ? choice : undefined,
    degraded: choice !== 'default' && !chosenAvailable,
    claudeAvailable,
    codexAvailable,
  };
}

/**
 * The engine a dashboard LOOP runs on (Story BS-38). Unlike single launches,
 * a loop cannot omit the engine and let the server pick: the runner's bare
 * `api.session()` is Claude by contract. So the loop card bakes an explicit
 * engine into the source at generation time — the selector's available pick,
 * else (Default or a degraded pick) the project's effective default engine as
 * the server computes it. `blocked` says why a run must wait instead of
 * silently switching engines. A failed read carries `reload` — the card's
 * retry reads the default engine again without a page reload (RU-04.2.1 v2 #25).
 * `effective` is the project's effective engine (useProjectEffectiveEngine, or
 * `effectiveEngineOf` over the read the overview shares with the loop cap —
 * Story 66.1).
 */
export type LoopEngineState =
  | { engine: EngineProvider; blocked: null | 'unavailable' }
  | { engine: undefined; blocked: 'resolving' }
  | { engine: undefined; blocked: 'failed'; reload: () => void };

export function loopEngineFor(state: MethodologyEngineState, effective: ProjectEffectiveEngineState): LoopEngineState {
  const engine = state.engine ?? effective.engine;
  if (!engine) {
    return effective.failed
      ? { engine: undefined, blocked: 'failed', reload: effective.reload }
      : { engine: undefined, blocked: 'resolving' };
  }
  const available = engine === 'codex' ? state.codexAvailable : state.claudeAvailable;
  return { engine, blocked: available ? null : 'unavailable' };
}

/** Loop-card copy for a LoopEngineState: the engine the run will use, and why it can't run yet. */
export function loopEngineCopy(loop: LoopEngineState, t: TFunction): { note?: string; blockedReason?: string } {
  if (loop.engine === undefined) {
    return {
      blockedReason: t(loop.blocked === 'failed' ? 'nextSteps.loopRunner.engineUnresolved' : 'nextSteps.loopRunner.engineResolving'),
    };
  }
  const note = t('nextSteps.loopRunner.engineNote', { engine: loop.engine === 'codex' ? 'Codex' : 'Claude' });
  if (loop.blocked === 'unavailable') {
    return { note, blockedReason: t(loop.engine === 'codex' ? 'methodologyEngine.codexUnavailable' : 'methodologyEngine.claudeUnavailable') };
  }
  return { note };
}

const OPTION_BASE =
  'px-2.5 py-1 text-xs rounded-md border transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-50';
const OPTION_IDLE =
  'border-gray-300 dark:border-surface-line text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-raised';

export function MethodologyEngineSelect({
  state,
}: {
  state: MethodologyEngineState;
}) {
  const { t } = useTranslation('common');
  const { choice, setChoice, degraded, claudeAvailable, codexAvailable } = state;

  const option = (
    value: MethodologyEngineChoice,
    label: string,
    activeClass: string,
    disabled: boolean,
    title?: string,
  ) => (
    <button
      type="button"
      role="radio"
      aria-checked={choice === value}
      disabled={disabled}
      title={title}
      data-testid={`methodology-engine-${value}`}
      onClick={() => setChoice(value)}
      className={`${OPTION_BASE} ${choice === value ? activeClass : OPTION_IDLE}`}
    >
      {label}
    </button>
  );

  return (
    <div data-testid="methodology-engine-select">
      <div
        role="radiogroup"
        aria-label={t('methodologyEngine.label')}
        className="flex items-center gap-2 flex-wrap"
      >
        <span className="text-xs font-medium text-gray-500 dark:text-gray-400">
          {t('methodologyEngine.label')}
        </span>
        {option(
          'default',
          t('methodologyEngine.optionDefault'),
          'border-gray-500 bg-gray-100 text-gray-900 dark:border-gray-400 dark:bg-surface-hover dark:text-white',
          false,
        )}
        {option(
          'claude',
          'Claude',
          'border-blue-500 bg-blue-50 text-blue-700 dark:border-blue-400 dark:bg-blue-500/10 dark:text-blue-300',
          !claudeAvailable,
          claudeAvailable ? undefined : t('methodologyEngine.claudeUnavailable'),
        )}
        {option(
          'codex',
          'Codex',
          'border-emerald-500 bg-emerald-50 text-emerald-700 dark:border-emerald-400 dark:bg-emerald-500/10 dark:text-emerald-300',
          !codexAvailable,
          codexAvailable ? undefined : t('methodologyEngine.codexUnavailable'),
        )}
        <DeviceLocalBadge />
      </div>
      {degraded && (
        <p
          data-testid="methodology-engine-degraded"
          className="mt-1 text-xs text-amber-600 dark:text-amber-400"
          aria-live="polite"
        >
          {t('methodologyEngine.storedUnavailable', {
            engine: choice === 'codex' ? 'Codex' : 'Claude',
          })}
        </p>
      )}
    </div>
  );
}
