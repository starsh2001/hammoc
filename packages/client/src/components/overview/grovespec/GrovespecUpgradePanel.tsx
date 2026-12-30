/**
 * GrovespecUpgradePanel — move a GroveSpec project onto the newest GroveSpec
 * bundled with Hammoc (Story BS-52).
 *
 * The status answer carries `upgrade` when a newer bundle is here. This panel
 * offers it, says what will happen, runs it (POST grovespec-upgrade) and shows
 * the outcome: the commits made, or why nothing changed. A migration GroveSpec
 * refuses (work of the old model still in flight) comes back undone, with a
 * button that starts `grovespec next` on the runtime that can finish that work.
 * One it refuses over uncommitted edits to the files it moves comes back undone
 * too, but as a plain refusal: committing them is the answer, not that work.
 *
 * The outcome outlives the offer: a successful upgrade drops `upgrade` from the
 * next status read (and a format-1 project then answers as format 2), so the
 * panel keeps its own state and the dashboard renders it outside the format
 * branches.
 */

import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, ArrowUpCircle, CheckCircle2, Loader2, X } from 'lucide-react';
import type {
  EngineProvider,
  GrovespecUpgradeOffer,
  GrovespecUpgradeRefusalReason,
  GrovespecUpgradeResult,
} from '@hammoc/shared';
import { projectsApi } from '../../../services/api/projects';
import { ApiError } from '../../../services/api/client';
import { ConfirmModal } from '../../ConfirmModal';
import { startSessionWithPrompt } from '../../../utils/startSessionWithPrompt';

/** Why nothing changed, per refusal (a migration refusal has its own wording). */
const REASON_KEY: Record<Exclude<GrovespecUpgradeRefusalReason, 'migration'>, string> = {
  'not-installed': 'grovespecUpgrade.reason.notInstalled',
  'up-to-date': 'grovespecUpgrade.reason.upToDate',
  busy: 'grovespecUpgrade.reason.busy',
  'not-a-repository': 'grovespecUpgrade.reason.notARepository',
  'no-commit': 'grovespecUpgrade.reason.noCommit',
  staged: 'grovespecUpgrade.reason.staged',
  'dirty-runtime': 'grovespecUpgrade.reason.dirtyRuntime',
  files: 'grovespecUpgrade.reason.files',
  'dirty-records': 'grovespecUpgrade.reason.dirtyRecords',
  git: 'grovespecUpgrade.reason.git',
};

type Outcome =
  | { kind: 'result'; result: GrovespecUpgradeResult; migrates: boolean }
  | { kind: 'error'; message: string };

const short = (sha: string | undefined): string => (sha ?? '').slice(0, 7);

const BOX = 'border rounded-xl p-4';
const TONE = {
  info: 'bg-blue-50 dark:bg-blue-900/20 border-blue-200 dark:border-blue-800 text-blue-900 dark:text-blue-100',
  done: 'bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800 text-green-900 dark:text-green-100',
  warn: 'bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-100',
  fail: 'bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800 text-red-900 dark:text-red-100',
} as const;
const PRIMARY_BUTTON =
  'px-3 py-1.5 text-sm rounded-lg bg-blue-600 text-white hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600 disabled:opacity-50 disabled:cursor-not-allowed';
const SECONDARY_BUTTON =
  'px-3 py-1.5 text-sm rounded-lg border border-gray-300 dark:border-surface-line-strong text-gray-800 dark:text-gray-100 hover:bg-white/60 dark:hover:bg-surface-subtle';

export interface GrovespecUpgradePanelProps {
  projectSlug: string;
  /** The status answer's offer; undefined = nothing newer is bundled (or nothing to upgrade). */
  offer: GrovespecUpgradeOffer | undefined;
  /** Read the status again — after any answer, since a refusal can change the offer too. */
  onSettled: () => void;
  /** The dashboard hides the panel when there is nothing to offer; settings says so. */
  surface: 'dashboard' | 'settings';
  /** The dashboard's run-engine pick, for the sessions this panel starts. */
  engine?: EngineProvider;
}

export function GrovespecUpgradePanel({ projectSlug, offer, onSettled, surface, engine }: GrovespecUpgradePanelProps) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  const launch = (prompt: string) => {
    const sessionId = startSessionWithPrompt({ projectSlug, prompt, engine });
    navigate(`/project/${projectSlug}/session/${encodeURIComponent(sessionId)}`);
  };

  const run = async () => {
    if (!offer || running) return;
    setConfirming(false);
    setRunning(true);
    setOutcome(null);
    const migrates = offer.migrates;
    try {
      const result = await projectsApi.upgradeGrovespec(projectSlug, offer.to);
      setOutcome({ kind: 'result', result, migrates });
    } catch (err) {
      setOutcome({ kind: 'error', message: err instanceof ApiError ? err.message : t('grovespecUpgrade.requestFailed') });
    } finally {
      setRunning(false);
      onSettled();
    }
  };

  const confirmModal = offer && (
    <ConfirmModal
      isOpen={confirming}
      title={t('grovespecUpgrade.confirmTitle', { to: offer.to })}
      message={t('grovespecUpgrade.confirmMessage', { from: offer.from, to: offer.to })}
      confirmText={t('grovespecUpgrade.upgrade')}
      onConfirm={() => void run()}
      onCancel={() => setConfirming(false)}
    >
      <ul className="list-disc pl-5 space-y-1 text-sm text-gray-700 dark:text-gray-200" data-testid="grovespec-upgrade-confirm-list">
        <li>{t('grovespecUpgrade.confirmSwap')}</li>
        {offer.migrates && <li>{t('grovespecUpgrade.confirmMigrate')}</li>}
        {offer.migrates && <li>{t('grovespecUpgrade.confirmRefusal')}</li>}
        <li>{t('grovespecUpgrade.confirmKeep')}</li>
      </ul>
    </ConfirmModal>
  );

  const retryButton = offer && (
    <button type="button" className={SECONDARY_BUTTON} onClick={() => setConfirming(true)} data-testid="grovespec-upgrade-retry">
      {t('button.retry')}
    </button>
  );

  const closeButton = (
    <button
      type="button"
      onClick={() => setOutcome(null)}
      className="p-1 rounded-lg opacity-70 hover:opacity-100 hover:bg-white/60 dark:hover:bg-surface-subtle"
      aria-label={t('button.close')}
      data-testid="grovespec-upgrade-dismiss"
    >
      <X className="w-4 h-4" />
    </button>
  );

  if (running) {
    return (
      <div role="status" className={`${BOX} ${TONE.info} flex items-center gap-2`} data-testid="grovespec-upgrade-running">
        <Loader2 className="w-4 h-4 flex-shrink-0 animate-spin" />
        <span className="text-sm">{t('grovespecUpgrade.running')}</span>
      </div>
    );
  }

  if (outcome?.kind === 'error') {
    return (
      <>
        <div role="alert" className={`${BOX} ${TONE.fail}`} data-testid="grovespec-upgrade-error">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 flex-shrink-0" />
              <span className="text-sm font-medium">{t('grovespecUpgrade.failedTitle')}</span>
            </div>
            {closeButton}
          </div>
          <p className="mt-1 text-xs opacity-90 break-words">{outcome.message}</p>
          {retryButton && <div className="mt-3 flex flex-wrap gap-2">{retryButton}</div>}
        </div>
        {confirmModal}
      </>
    );
  }

  if (outcome?.kind === 'result' && outcome.result.upgraded) {
    const { result, migrates } = outcome;
    return (
      <div role="status" className={`${BOX} ${TONE.done}`} data-testid="grovespec-upgrade-done">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
            <span className="text-sm font-medium">{t('grovespecUpgrade.doneTitle', { to: result.to })}</span>
          </div>
          {closeButton}
        </div>
        <p className="mt-1 text-xs opacity-90">{t('grovespecUpgrade.doneBody', { count: result.commits.length, from: result.from })}</p>
        <ul className="mt-2 space-y-0.5 text-xs" data-testid="grovespec-upgrade-commits">
          {result.commits.map((c) => (
            <li key={c.sha} className="flex gap-2 min-w-0">
              <code className="font-mono flex-shrink-0">{short(c.sha)}</code>
              <span className="break-words min-w-0">{c.subject}</span>
            </li>
          ))}
        </ul>
        {migrates && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <p className="text-xs opacity-90">{t('grovespecUpgrade.initHint')}</p>
            <button type="button" className={SECONDARY_BUTTON} onClick={() => launch('grovespec init')} data-testid="grovespec-upgrade-init">
              {t('grovespecUpgrade.initButton')}
            </button>
          </div>
        )}
      </div>
    );
  }

  if (outcome?.kind === 'result' && !outcome.result.upgraded) {
    const r = outcome.result;
    const undoFailed = r.rollback === 'failed';
    const migration = r.reason === 'migration';
    const from = r.from ?? offer?.from ?? '';
    const title = undoFailed
      ? t('grovespecUpgrade.undoFailedTitle')
      : migration
        ? t('grovespecUpgrade.migrationTitle')
        : t('grovespecUpgrade.refusedTitle');
    const body = undoFailed
      ? t('grovespecUpgrade.undoFailedBody', { start: short(r.start) })
      : migration
        ? t('grovespecUpgrade.migrationBody', { from })
        : t(REASON_KEY[r.reason as Exclude<GrovespecUpgradeRefusalReason, 'migration'>]);
    return (
      <>
        <div role="alert" className={`${BOX} ${undoFailed ? TONE.fail : TONE.warn}`} data-testid={`grovespec-upgrade-refused-${r.reason}`}>
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 flex-shrink-0" />
              <span className="text-sm font-medium">{title}</span>
            </div>
            {closeButton}
          </div>
          <p className="mt-1 text-xs opacity-90">{body}</p>
          {r.rollback === 'done' && (
            <p className="mt-1 text-xs opacity-90" data-testid="grovespec-upgrade-rolled-back">
              {t('grovespecUpgrade.rolledBack', { start: short(r.start), from })}
            </p>
          )}
          {r.lines.length > 0 && (
            <pre className="mt-2 max-h-48 overflow-auto text-xs font-mono whitespace-pre-wrap break-words opacity-90" data-testid="grovespec-upgrade-lines">
              {r.lines.join('\n')}
            </pre>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            {migration && !undoFailed && (
              <button type="button" className={PRIMARY_BUTTON} onClick={() => launch('grovespec next')} data-testid="grovespec-upgrade-finish-old">
                {t('grovespecUpgrade.finishOld', { from })}
              </button>
            )}
            {!undoFailed && retryButton}
          </div>
        </div>
        {confirmModal}
      </>
    );
  }

  if (!offer) {
    return surface === 'settings' ? (
      <p className="text-sm text-gray-600 dark:text-gray-300" data-testid="grovespec-upgrade-none">
        {t('grovespecUpgrade.noNewer')}
      </p>
    ) : null;
  }

  return (
    <>
      <div className={`${BOX} ${TONE.info}`} data-testid="grovespec-upgrade-offer">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <ArrowUpCircle className="w-4 h-4 flex-shrink-0 text-blue-600 dark:text-blue-400" />
              <span className="text-sm font-medium">{t('grovespecUpgrade.offerTitle', { to: offer.to, from: offer.from })}</span>
            </div>
            <p className="mt-1 text-xs opacity-90">
              {t(offer.migrates ? 'grovespecUpgrade.offerBodyMigrate' : 'grovespecUpgrade.offerBody')}
            </p>
          </div>
          <button type="button" className={PRIMARY_BUTTON} onClick={() => setConfirming(true)} data-testid="grovespec-upgrade-button">
            {t('grovespecUpgrade.upgrade')}
          </button>
        </div>
      </div>
      {confirmModal}
    </>
  );
}
