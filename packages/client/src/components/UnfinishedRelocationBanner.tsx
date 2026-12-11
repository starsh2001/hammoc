/**
 * UnfinishedRelocationBanner — project list notice for a relocation the tool could not
 * finish (a crash mid-move, an incomplete rollback or undo), with its undo (Story BS-35,
 * AC20). Disappears when the undo succeeds (the store re-reads the list on every
 * relocation event). Fed by the project list page from its store snapshot.
 *
 * A move whose undo backup is gone can never be undone: Hammoc settles it by itself, bringing
 * the records to where the project folder is — its notice says why that has not happened yet
 * instead of offering an undo the server always refuses (RU-09.1.1 v2 #35 · verify36).
 *
 * An undo refused before it starts shows the server's reason and what to do on that move's own
 * line — the move dialog never sees this answer, and has no place to retry an undo the
 * standalone tool left unfinished (RU-09.2.1 v2 #24).
 *
 * An undo refused because the moved folder is nowhere, of a move no end of which is a card any
 * more (its folders deleted outside Hammoc — the list leaves out a project whose path is gone),
 * offers "Remove from list" on that reason's line: the project delete — its confirmation and its
 * path, which closes the move — for the names the card would have carried. A person decides, so
 * a drive that is only unplugged keeps its undo (RU-09.1.1 v2 #85, owner answer Q68 ⓐ).
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, AlertTriangle, Loader2, Trash2, Undo2 } from 'lucide-react';
import type { RelocationBlocker, RelocationRecord, RelocationSettleProblem, RelocationStartResponse } from '@hammoc/shared';
import type { RelocationRunState } from '../stores/projectStore';
import { RelocationBlockerList, useRelocationText, type RelocationRefusal } from './RelocationRefusal';
import { ConfirmModal } from './ConfirmModal';

interface UnfinishedRelocationBannerProps {
  unfinished: RelocationRecord[];
  runs: Record<string, RelocationRunState>;
  onUndo: (journalId: string, projectSlug: string) => Promise<RelocationStartResponse>;
  /**
   * The names a delete removes from the list for `m` — none while any of them is still a card,
   * whose own delete is there (RU-09.1.1 v2 #85).
   */
  removableNames?: (m: RelocationRecord) => string[];
  /** Delete those projects (list only), one after another — the last delete closes the move. */
  onRemove?: (names: string[]) => Promise<void>;
}

/** Why an undo pressed here did not start — the server's refusal, or the request's own error. */
interface UndoRefusal {
  rejection?: RelocationRefusal;
  blockers?: RelocationBlocker[];
  error?: string;
}

/** The i18n key of each settle problem (`relocation.settle.*`). */
const SETTLE_KEYS: Record<RelocationSettleProblem['reason'], string> = {
  settling: 'settling',
  unknown: 'unknown',
  'source-exists': 'sourceExists',
  'record-in-the-way': 'recordInTheWay',
  busy: 'busy',
  'plan-failed': 'planFailed',
  'apply-failed': 'applyFailed',
  'apply-incomplete': 'applyIncomplete',
};

export function UnfinishedRelocationBanner({ unfinished, runs, onUndo, removableNames, onRemove }: UnfinishedRelocationBannerProps) {
  const { t } = useTranslation('common');
  const { describeRejection } = useRelocationText();
  /** journalId → why its undo did not start. */
  const [refusals, setRefusals] = useState<Record<string, UndoRefusal>>({});
  /** journalId → the undo run this banner started for it. */
  const [started, setStarted] = useState<Record<string, string>>({});
  /** The names whose delete the confirmation asks about (RU-09.1.1 v2 #85). */
  const [removing, setRemoving] = useState<string[] | null>(null);

  if (unfinished.length === 0) return null;

  /**
   * The tool's reason in the user's language — its English text only for a code the table lacks
   * (RU-09.1.1 v2 verify40 #36 · #37). A generic failure's text carries that English text as its
   * own detail (RU-09.2.1 v2 #23).
   */
  const detailOf = (p: RelocationSettleProblem | undefined) =>
    p?.code ? t(`relocation.code.${p.code}`, { defaultValue: p.message ?? p.code, path: p.path ?? '', detail: p.message ?? '' }) : p?.message ?? '';
  /** The reasons whose own text already names the path. */
  const namesPath = (p: RelocationSettleProblem | undefined) => p?.reason === 'source-exists' || p?.reason === 'record-in-the-way';

  const undoing = (journalId: string) => {
    const relocationId = started[journalId];
    return relocationId !== undefined && runs[relocationId]?.status !== 'succeeded' && runs[relocationId]?.status !== 'failed';
  };

  return (
    <div className="mb-4 flex flex-col gap-2" data-testid="unfinished-relocation-banner">
      {unfinished.map((m) => (
        <div
          key={m.journalId}
          role="alert"
          className="rounded-lg border border-amber-300 dark:border-amber-800/60 bg-amber-50 dark:bg-amber-900/20 p-3 flex flex-col gap-2"
        >
          <div className="flex flex-col sm:flex-row sm:items-center gap-2">
            <p className="flex-1 flex items-start gap-2 text-sm text-amber-800 dark:text-amber-200 [overflow-wrap:anywhere]">
              <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" aria-hidden="true" />
              <span className="flex flex-col gap-1">
                <span>{t('relocation.unfinished', { from: m.fromPath, to: m.toPath })}</span>
                {m.backupForgotten && (
                  <span className="text-xs" data-testid="unfinished-relocation-settle">
                    {t(`relocation.settle.${SETTLE_KEYS[m.settleProblem?.reason ?? 'settling'] ?? 'settling'}`, {
                      path: m.settleProblem?.path ?? '',
                      to: m.toPath,
                      detail: detailOf(m.settleProblem),
                    })}
                  </span>
                )}
                {m.backupForgotten && m.settleProblem?.path && !namesPath(m.settleProblem) && (
                  <span className="text-xs font-mono" data-testid="unfinished-relocation-settle-path">
                    {m.settleProblem.path}
                  </span>
                )}
              </span>
            </p>
            {!m.backupForgotten && (
              <button
                type="button"
                disabled={undoing(m.journalId)}
                onClick={async () => {
                  const settle = (refusal?: UndoRefusal) =>
                    setRefusals((prev) => {
                      const next = { ...prev };
                      delete next[m.journalId];
                      if (refusal) next[m.journalId] = refusal;
                      return next;
                    });
                  settle();
                  try {
                    const res = await onUndo(m.journalId, m.toSlug ?? '');
                    if (res.started && res.relocationId) setStarted((prev) => ({ ...prev, [m.journalId]: res.relocationId! }));
                    else
                      settle({
                        ...(res.rejected ? { rejection: { rejected: res.rejected, ...(res.details ? { details: res.details } : {}) } } : {}),
                        ...(res.details?.blockers ? { blockers: res.details.blockers } : {}),
                      });
                  } catch (err) {
                    settle({ error: err instanceof Error ? err.message : String(err) });
                  }
                }}
                className="min-h-[44px] px-3 py-2 text-sm rounded-md border border-amber-400 dark:border-amber-700 text-amber-900 dark:text-amber-100 hover:bg-amber-100 dark:hover:bg-amber-900/40 disabled:opacity-50 inline-flex items-center gap-1 self-end sm:self-auto"
              >
                {undoing(m.journalId) ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <Undo2 className="w-4 h-4" aria-hidden="true" />}
                <span>{t('relocation.undo')}</span>
              </button>
            )}
          </div>
          {refusals[m.journalId] && (
            <div className="flex flex-col gap-2" data-testid="unfinished-relocation-undo-refusal">
              {refusals[m.journalId].error && (
                <p className="text-xs text-red-600 dark:text-red-400 [overflow-wrap:anywhere]">{refusals[m.journalId].error}</p>
              )}
              {refusals[m.journalId].rejection && (
                <p className="flex items-start gap-1.5 text-sm text-red-600 dark:text-red-400">
                  <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0" aria-hidden="true" />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{describeRejection(refusals[m.journalId].rejection!, 'undo')}</span>
                </p>
              )}
              {(refusals[m.journalId].blockers?.length ?? 0) > 0 && (
                <RelocationBlockerList
                  blockers={refusals[m.journalId].blockers!}
                  context="undo"
                  renderAction={(b) => {
                    if (!onRemove || b.reason !== 'tool-blocked' || b.code !== 'MOVED_FOLDER_MISSING') return null;
                    const names = removableNames?.(m) ?? [];
                    return names.length > 0 ? (
                      <button
                        type="button"
                        data-testid="unfinished-relocation-remove"
                        onClick={() => setRemoving(names)}
                        className="mt-2 ml-5 min-h-[44px] px-3 py-2 text-sm rounded-md border border-red-300 dark:border-red-800 text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-900/40 inline-flex items-center gap-1"
                      >
                        <Trash2 className="w-4 h-4" aria-hidden="true" />
                        <span>{t('relocation.removeFromList')}</span>
                      </button>
                    ) : null;
                  }}
                />
              )}
            </div>
          )}
        </div>
      ))}
      <ConfirmModal
        isOpen={removing !== null}
        title={t('project.deleteTitle')}
        message={t('project.deleteMessage')}
        confirmText={t('button.delete')}
        cancelText={t('button.cancel')}
        variant="danger"
        onConfirm={() => {
          const names = removing ?? [];
          setRemoving(null);
          void onRemove?.(names);
        }}
        onCancel={() => setRemoving(null)}
      >
        <p className="mt-1.5 text-xs text-amber-600 dark:text-amber-400" data-testid="delete-closes-relocation">
          {t('project.deleteClosesRelocation')}
        </p>
      </ConfirmModal>
    </div>
  );
}
