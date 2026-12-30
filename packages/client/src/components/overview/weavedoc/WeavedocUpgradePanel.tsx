/**
 * WeavedocUpgradePanel — move a WeaveDoc project onto the newest WeaveDoc
 * bundled with Hammoc, and a schema-3 mine onto schema 4 (Story BS-54).
 *
 * The status answer carries `upgrade` when a newer bundle is here, or when the
 * mine is still schema 3 and the bundled runtime can move it. This panel offers
 * it, says what will happen, runs it (POST weavedoc-upgrade) and shows the
 * outcome: the commits made, or why nothing changed. A migration the runtime
 * refuses (work still in flight on the old model) comes back undone, with the
 * runtime's own lines.
 *
 * The outcome outlives the offer: a successful upgrade drops `upgrade` from the
 * next status read (and a closed v3 gate then opens), so the panel keeps its
 * own state and the dashboard renders it outside the gate branches.
 */

import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, ArrowUpCircle, CheckCircle2, Loader2, X } from 'lucide-react';
import type {
  EngineProvider,
  WeavedocUpgradeOffer,
  WeavedocUpgradeRefusalReason,
  WeavedocUpgradeResult,
} from '@hammoc/shared';
import { projectsApi } from '../../../services/api/projects';
import { ApiError } from '../../../services/api/client';
import { ConfirmModal } from '../../ConfirmModal';
import { startSessionWithPrompt } from '../../../utils/startSessionWithPrompt';

/** Why nothing changed, per refusal (a migration refusal has its own wording). */
const REASON_KEY: Record<Exclude<WeavedocUpgradeRefusalReason, 'migration'>, string> = {
  'not-installed': 'weavedocUpgrade.reason.notInstalled',
  'up-to-date': 'weavedocUpgrade.reason.upToDate',
  'needs-bridge': 'weavedocUpgrade.reason.needsBridge',
  busy: 'weavedocUpgrade.reason.busy',
  'not-a-repository': 'weavedocUpgrade.reason.notARepository',
  'no-commit': 'weavedocUpgrade.reason.noCommit',
  staged: 'weavedocUpgrade.reason.staged',
  'dirty-runtime': 'weavedocUpgrade.reason.dirtyRuntime',
  'dirty-mine': 'weavedocUpgrade.reason.dirtyMine',
  files: 'weavedocUpgrade.reason.files',
  git: 'weavedocUpgrade.reason.git',
};

type Outcome =
  | { kind: 'result'; result: WeavedocUpgradeResult }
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

export interface WeavedocUpgradePanelProps {
  projectSlug: string;
  /** The status answer's offer; undefined = nothing newer is bundled and nothing to migrate. */
  offer: WeavedocUpgradeOffer | undefined;
  /** Read the status again — after any answer, since a refusal can change the offer too. */
  onSettled: () => void;
  /** The dashboard's run-engine pick, for the sessions this panel starts. */
  engine?: EngineProvider;
}

export function WeavedocUpgradePanel({ projectSlug, offer, onSettled, engine }: WeavedocUpgradePanelProps) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  // Dispatch first, navigate after — the send must survive a Back press.
  const launch = (prompt: string) => {
    const sessionId = startSessionWithPrompt({ projectSlug, prompt, engine });
    navigate(`/project/${projectSlug}/session/${encodeURIComponent(sessionId)}`);
  };

  const run = async () => {
    if (!offer || running) return;
    setConfirming(false);
    setRunning(true);
    setOutcome(null);
    try {
      const result = await projectsApi.upgradeWeavedoc(projectSlug, offer.to);
      setOutcome({ kind: 'result', result });
    } catch (err) {
      setOutcome({ kind: 'error', message: err instanceof ApiError ? err.message : t('weavedocUpgrade.requestFailed') });
    } finally {
      setRunning(false);
      onSettled();
    }
  };

  const swaps = offer !== undefined && offer.from !== offer.to;

  const confirmModal = offer && (
    <ConfirmModal
      isOpen={confirming}
      title={t(swaps ? 'weavedocUpgrade.confirmTitle' : 'weavedocUpgrade.confirmTitleMigrate', { to: offer.to })}
      message={t(swaps ? 'weavedocUpgrade.confirmMessage' : 'weavedocUpgrade.confirmMessageMigrate', { from: offer.from, to: offer.to })}
      confirmText={t('weavedocUpgrade.upgrade')}
      onConfirm={() => void run()}
      onCancel={() => setConfirming(false)}
    >
      <ul className="list-disc pl-5 space-y-1 text-sm text-gray-700 dark:text-gray-200" data-testid="weavedoc-upgrade-confirm-list">
        {swaps && <li>{t('weavedocUpgrade.confirmSwap')}</li>}
        {offer.migrates && <li>{t('weavedocUpgrade.confirmMigrate')}</li>}
        {offer.migrates && <li>{t('weavedocUpgrade.confirmRefusal')}</li>}
        <li>{t('weavedocUpgrade.confirmKeep')}</li>
      </ul>
    </ConfirmModal>
  );

  const retryButton = offer && (
    <button type="button" className={SECONDARY_BUTTON} onClick={() => setConfirming(true)} data-testid="weavedoc-upgrade-retry">
      {t('button.retry')}
    </button>
  );

  const closeButton = (
    <button
      type="button"
      onClick={() => setOutcome(null)}
      className="p-1 rounded-lg opacity-70 hover:opacity-100 hover:bg-white/60 dark:hover:bg-surface-subtle"
      aria-label={t('button.close')}
      data-testid="weavedoc-upgrade-dismiss"
    >
      <X className="w-4 h-4" />
    </button>
  );

  if (running) {
    return (
      <div role="status" className={`${BOX} ${TONE.info} flex items-center gap-2`} data-testid="weavedoc-upgrade-running">
        <Loader2 className="w-4 h-4 flex-shrink-0 animate-spin" />
        <span className="text-sm">{t('weavedocUpgrade.running')}</span>
      </div>
    );
  }

  if (outcome?.kind === 'error') {
    return (
      <>
        <div role="alert" className={`${BOX} ${TONE.fail}`} data-testid="weavedoc-upgrade-error">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 flex-shrink-0" />
              <span className="text-sm font-medium">{t('weavedocUpgrade.failedTitle')}</span>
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
    const { result } = outcome;
    // The runtime was already this version and only the move to schema 4 ran — "upgraded from X to X" would mislead.
    const moveOnly = result.from === result.to;
    return (
      <div role="status" className={`${BOX} ${TONE.done}`} data-testid="weavedoc-upgrade-done">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
            <span className="text-sm font-medium">{moveOnly ? t('weavedocUpgrade.doneTitleMigrate') : t('weavedocUpgrade.doneTitle', { to: result.to })}</span>
          </div>
          {closeButton}
        </div>
        <p className="mt-1 text-xs opacity-90">{moveOnly
            ? t('weavedocUpgrade.doneBodyMigrate', { count: result.commits.length })
            : t('weavedocUpgrade.doneBody', { count: result.commits.length, from: result.from })}</p>
        <ul className="mt-2 space-y-0.5 text-xs" data-testid="weavedoc-upgrade-commits">
          {result.commits.map((c) => (
            <li key={c.sha} className="flex gap-2 min-w-0">
              <code className="font-mono flex-shrink-0">{short(c.sha)}</code>
              <span className="break-words min-w-0">{c.subject}</span>
            </li>
          ))}
        </ul>
        {result.migrated && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <p className="text-xs opacity-90">{t('weavedocUpgrade.cleanupHint')}</p>
            <button type="button" className={PRIMARY_BUTTON} onClick={() => launch('weavedoc map cleanup')} data-testid="weavedoc-upgrade-cleanup">
              {t('weavedocUpgrade.cleanupButton')}
            </button>
          </div>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <p className="text-xs opacity-90">{t('weavedocUpgrade.initHint')}</p>
          <button type="button" className={SECONDARY_BUTTON} onClick={() => launch('weavedoc init')} data-testid="weavedoc-upgrade-init">
            {t('weavedocUpgrade.initButton')}
          </button>
        </div>
      </div>
    );
  }

  if (outcome?.kind === 'result' && !outcome.result.upgraded) {
    const r = outcome.result;
    const undoFailed = r.rollback === 'failed';
    const migration = r.reason === 'migration';
    const from = r.from ?? offer?.from ?? '';
    const title = undoFailed
      ? t('weavedocUpgrade.undoFailedTitle')
      : migration
        ? t('weavedocUpgrade.migrationTitle')
        : t('weavedocUpgrade.refusedTitle');
    const body = undoFailed
      ? t('weavedocUpgrade.undoFailedBody', { start: short(r.start) })
      : migration
        ? t('weavedocUpgrade.migrationBody', { from })
        : t(REASON_KEY[r.reason as Exclude<WeavedocUpgradeRefusalReason, 'migration'>]);
    return (
      <>
        <div role="alert" className={`${BOX} ${undoFailed ? TONE.fail : TONE.warn}`} data-testid={`weavedoc-upgrade-refused-${r.reason}`}>
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 flex-shrink-0" />
              <span className="text-sm font-medium">{title}</span>
            </div>
            {closeButton}
          </div>
          <p className="mt-1 text-xs opacity-90">{body}</p>
          {r.rollback === 'done' && (
            <p className="mt-1 text-xs opacity-90" data-testid="weavedoc-upgrade-rolled-back">
              {t('weavedocUpgrade.rolledBack', { start: short(r.start), from })}
            </p>
          )}
          {r.lines.length > 0 && (
            <pre className="mt-2 max-h-48 overflow-auto text-xs font-mono whitespace-pre-wrap break-words opacity-90" data-testid="weavedoc-upgrade-lines">
              {r.lines.join('\n')}
            </pre>
          )}
          {!undoFailed && retryButton && <div className="mt-3 flex flex-wrap gap-2">{retryButton}</div>}
        </div>
        {confirmModal}
      </>
    );
  }

  if (!offer) return null;

  return (
    <>
      <div className={`${BOX} ${TONE.info}`} data-testid="weavedoc-upgrade-offer">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <ArrowUpCircle className="w-4 h-4 flex-shrink-0 text-blue-600 dark:text-blue-400" />
              <span className="text-sm font-medium">
                {swaps
                  ? t('weavedocUpgrade.offerTitle', { to: offer.to, from: offer.from })
                  : t('weavedocUpgrade.offerTitleMigrate', { to: offer.to })}
              </span>
            </div>
            <p className="mt-1 text-xs opacity-90">
              {t(offer.migrates ? 'weavedocUpgrade.offerBodyMigrate' : 'weavedocUpgrade.offerBody')}
            </p>
          </div>
          <button type="button" className={PRIMARY_BUTTON} onClick={() => setConfirming(true)} data-testid="weavedoc-upgrade-button">
            {t('weavedocUpgrade.upgrade')}
          </button>
        </div>
      </div>
      {confirmModal}
    </>
  );
}
