/**
 * ProjectRelocationDialog — move a project's folder together with its session records
 * (Story BS-35, AC21–24).
 *
 * Flow: current path (+ the last move to it, with undo / delete-backup) → new location
 * (parent folder from the directory browser + folder name) → preview (per-tool counts,
 * backup size, notes, blockers with their remedies, the recent-write confirmation) →
 * move. The move runs on the server; this dialog follows it over the store's socket
 * state and may be closed at any time — the outcome then arrives as a toast.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { AlertCircle, AlertTriangle, CheckCircle2, FolderOpen, Info, Loader2, Undo2, X } from 'lucide-react';
import type {
  ProjectInfo,
  RelocationBlocker,
  RelocationPlanResponse,
  RelocationPlanView,
  RelocationNotUndoableReason,
  RelocationRecord,
  RelocationRejectionDetails,
  RelocationStartResponse,
} from '@hammoc/shared';
import { useProjectStore } from '../stores/projectStore';
import { ConfirmModal } from './ConfirmModal';
import { DirectoryBrowserDialog } from './files/DirectoryBrowserDialog';
import { RelocationBlockerList, formatBytes, useRelocationText, type RefusalContext } from './RelocationRefusal';
import { formatDateTime } from '../utils/formatters';
import { useOverlayEscape } from '../hooks/useOverlayEscape';

interface ProjectRelocationDialogProps {
  project: ProjectInfo | null;
  onClose: () => void;
}

/** Split an absolute path into its parent and last segment, keeping its own separator. */
export function splitProjectPath(p: string): { parent: string; name: string; sep: '\\' | '/' } {
  const sep: '\\' | '/' = /^[A-Za-z]:/.test(p) || p.includes('\\') ? '\\' : '/';
  const trimmed = p.length > 1 ? p.replace(/[\\/]+$/, '') : p;
  const idx = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'));
  if (idx < 0) return { parent: '', name: trimmed, sep };
  let parent = trimmed.slice(0, idx);
  if (parent === '') parent = sep; // POSIX root
  if (/^[A-Za-z]:$/.test(parent)) parent += '\\'; // drive root
  return { parent, name: trimmed.slice(idx + 1), sep };
}

export function joinProjectPath(parent: string, name: string, sep: '\\' | '/'): string {
  if (!parent || !name) return '';
  return parent.endsWith('\\') || parent.endsWith('/') ? `${parent}${name}` : `${parent}${sep}${name}`;
}

const BTN_PRIMARY =
  'min-h-[44px] px-4 py-2 text-sm font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus:ring-2 focus:ring-blue-500';
const BTN_SECONDARY =
  'min-h-[44px] px-4 py-2 text-sm rounded-md border border-gray-300 dark:border-surface-line-strong text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-surface-subtle disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus:ring-2 focus:ring-blue-500';
const BTN_DANGER_LINK =
  'min-h-[44px] px-3 py-2 text-sm rounded-md text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 focus:outline-none focus:ring-2 focus:ring-red-500';
/** The text of each reason a finished move is not undone (RU-09.1.1 v2 #76). */
const NOT_UNDOABLE_KEYS: Record<RelocationNotUndoableReason, string> = {
  'records-only': 'relocation.rejected.recordsOnly',
  'engine-name-rename': 'relocation.rejected.engineNameRename',
};
const INPUT =
  'w-full min-h-[44px] px-3 py-2 text-sm rounded-md border border-gray-300 dark:border-surface-line-strong bg-white dark:bg-surface-subtle text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500';

export function ProjectRelocationDialog({ project, onClose }: ProjectRelocationDialogProps) {
  const { t } = useTranslation('common');
  const { noteText, describeRejection, stepText } = useRelocationText();
  const planRelocation = useProjectStore((s) => s.planRelocation);
  const applyRelocation = useProjectStore((s) => s.applyRelocation);
  const undoRelocation = useProjectStore((s) => s.undoRelocation);
  const forgetRelocationBackup = useProjectStore((s) => s.forgetRelocationBackup);
  const fetchLastRelocation = useProjectStore((s) => s.fetchLastRelocation);
  const setWatchedRelocation = useProjectStore((s) => s.setWatchedRelocation);

  const [parent, setParent] = useState('');
  const [name, setName] = useState('');
  const [sep, setSep] = useState<'\\' | '/'>('/');
  const [browserOpen, setBrowserOpen] = useState(false);
  const [planFor, setPlanFor] = useState<string | null>(null);
  const [plan, setPlan] = useState<RelocationPlanView | null>(null);
  const [rejection, setRejection] = useState<{ rejected: string; details?: RelocationRejectionDetails } | null>(null);
  const [blockers, setBlockers] = useState<RelocationBlocker[] | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  // An undo can be pressed from the recent move, the success and failure screens and an
  // unfinished-move blocker — its refusal is shown there, apart from the preview's.
  const [undoFeedback, setUndoFeedback] = useState<
    { rejection?: { rejected: string; details?: RelocationRejectionDetails }; blockers?: RelocationBlocker[]; error?: string } | null
  >(null);
  const [loading, setLoading] = useState(false);
  const [confirmRecent, setConfirmRecent] = useState(false);
  const [relocationId, setRelocationId] = useState<string | null>(null);
  const [lastMove, setLastMove] = useState<RelocationRecord | null>(null);
  const [forgetTarget, setForgetTarget] = useState<{ journalId: string; bytes: number } | null>(null);
  const [forgotten, setForgotten] = useState<Set<string>>(new Set());
  const nameRef = useRef<HTMLInputElement>(null);

  const run = useProjectStore((s) => (relocationId ? s.relocationRuns[relocationId] : undefined));

  // Reset on open; pick up a move of this project already running from this browser.
  useEffect(() => {
    if (!project) return;
    const split = splitProjectPath(project.originalPath);
    setParent(split.parent);
    setName(split.name);
    setSep(split.sep);
    setPlan(null);
    setPlanFor(null);
    setRejection(null);
    setBlockers(null);
    setRequestError(null);
    setUndoFeedback(null);
    setConfirmRecent(false);
    setForgetTarget(null);
    setForgotten(new Set());
    const running = Object.values(useProjectStore.getState().relocationRuns).find(
      (r) => r.initiatedHere && r.status === 'running' && r.projectSlug === project.projectSlug,
    );
    setRelocationId(running?.relocationId ?? null);
    if (running) setWatchedRelocation(running.relocationId);
    setLastMove(null);
    let cancelled = false;
    void fetchLastRelocation(project.projectSlug).then((rec) => {
      if (!cancelled) setLastMove(rec);
    });
    const timer = setTimeout(() => nameRef.current?.focus(), 100);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [project, fetchLastRelocation, setWatchedRelocation]);

  const target = useMemo(() => joinProjectPath(parent.trim(), name.trim(), sep), [parent, name, sep]);
  const planIsCurrent = plan !== null && planFor === target;

  // The dialog shows a run's outcome only while it is mounted: once it goes away
  // (closed, or the page under it unmounted) the outcome is announced by a toast,
  // and a start response arriving after that must not claim the run again.
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      setWatchedRelocation(null);
    };
  }, [setWatchedRelocation]);

  // Asked by the store when a start response arrives, so the run is watched before an
  // already-finished outcome would be toasted (RU-09.2.1 v2 #35).
  const isShowing = () => mountedRef.current;

  const watch = (id: string) => {
    if (!mountedRef.current) return;
    setWatchedRelocation(id);
    setRelocationId(id);
  };

  const close = useCallback(() => {
    // From here on the outcome of a running move is announced by a toast.
    setWatchedRelocation(null);
    onClose();
  }, [onClose, setWatchedRelocation]);

  // Esc must not depend on where focus is: a button disabled while it works (preview,
  // undo), the form swapped for the progress screen, or the recent-move box going away
  // after its backup is deleted all drop focus to the body, where this box's own key
  // handler never hears it. On the shared Escape stack this dialog takes a body Esc too;
  // the directory browser opened over it sits higher on the stack, and the delete-backup
  // confirmation takes its Esc in the window capture phase first (RU-09.2.1 v2 #33).
  useOverlayEscape(true, close);

  const showRejection = (res: RelocationPlanResponse | RelocationStartResponse) => {
    setRejection(res.rejected ? { rejected: res.rejected, ...(res.details ? { details: res.details } : {}) } : null);
    setBlockers(res.details?.blockers ?? null);
  };

  const handlePreview = async () => {
    if (!project || !target) return;
    setLoading(true);
    setRequestError(null);
    setUndoFeedback(null);
    setRejection(null);
    setBlockers(null);
    setConfirmRecent(false);
    try {
      const res = await planRelocation(project.projectSlug, target);
      setPlanFor(target);
      setPlan(res.plan ?? null);
      if (!res.plan) showRejection(res);
    } catch (err) {
      setPlan(null);
      setRequestError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleApply = async () => {
    if (!project || !planIsCurrent) return;
    setLoading(true);
    setRequestError(null);
    try {
      const res = await applyRelocation(project.projectSlug, target, confirmRecent, isShowing);
      if (res.started && res.relocationId) {
        watch(res.relocationId);
      } else {
        showRejection(res);
        if (res.rejected === 'confirmation-required' && plan) setPlan({ ...plan, needsConfirmation: true });
      }
    } catch (err) {
      setRequestError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleUndo = async (journalId: string, slug: string) => {
    setLoading(true);
    setUndoFeedback(null);
    try {
      const res = await undoRelocation(journalId, slug, isShowing);
      if (res.started && res.relocationId) {
        watch(res.relocationId);
      } else {
        setUndoFeedback({
          ...(res.rejected ? { rejection: { rejected: res.rejected, ...(res.details ? { details: res.details } : {}) } } : {}),
          ...(res.details?.blockers ? { blockers: res.details.blockers } : {}),
        });
      }
    } catch (err) {
      setUndoFeedback({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoading(false);
    }
  };

  const handleForget = async () => {
    if (!forgetTarget) return;
    const { journalId } = forgetTarget;
    setForgetTarget(null);
    const res = await forgetRelocationBackup(journalId);
    if (res.ok) {
      setForgotten((prev) => new Set(prev).add(journalId));
      toast.success(t('relocation.backupDeleted', { size: formatBytes(res.freedBytes ?? 0) }));
    } else {
      toast.error(t('relocation.backupDeleteFailed'));
    }
  };

  if (!project) return null;

  const status = run?.status;
  const recentMove = lastMove && !forgotten.has(lastMove.journalId) ? lastMove : null;

  const renderBlockers = (list: RelocationBlocker[], context: RefusalContext = 'move') => (
    <RelocationBlockerList
      blockers={list}
      context={context}
      renderAction={(b) =>
        b.reason === 'unfinished-relocation' &&
        b.journalId && (
          <button
            type="button"
            className={`${BTN_SECONDARY} mt-2 ml-5`}
            onClick={() => handleUndo(b.journalId!, project.projectSlug)}
            disabled={loading}
          >
            <Undo2 className="inline w-4 h-4 mr-1" aria-hidden="true" />
            {t('relocation.undo')}
          </button>
        )
      }
    />
  );

  const renderUndoFeedback = () =>
    undoFeedback && (
      <div className="flex flex-col gap-2" role="alert" data-testid="relocation-undo-feedback">
        {undoFeedback.error && <p className="text-xs text-red-600 dark:text-red-400 break-words">{undoFeedback.error}</p>}
        {undoFeedback.rejection && (
          <p className="flex items-start gap-1.5 text-sm text-red-600 dark:text-red-400">
            <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words">{describeRejection(undoFeedback.rejection, 'undo')}</span>
          </p>
        )}
        {undoFeedback.blockers && undoFeedback.blockers.length > 0 && renderBlockers(undoFeedback.blockers, 'undo')}
      </div>
    );

  return (
    <>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="relocation-dialog-title"
        data-testid="project-relocation-dialog"
        className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 sm:p-4"
        onClick={close}
      >
        <div
          className="w-full sm:max-w-lg max-h-[90vh] overflow-y-auto rounded-t-xl sm:rounded-lg bg-white dark:bg-gray-900 p-4 sm:p-5 shadow-lg flex flex-col gap-4"
          onClick={(e) => e.stopPropagation()}
        >
          <header className="flex items-center justify-between gap-2">
            <h2 id="relocation-dialog-title" className="text-base font-semibold text-gray-900 dark:text-gray-100">
              {t('relocation.title')}
            </h2>
            <button
              type="button"
              onClick={close}
              aria-label={t('button.close')}
              className="p-2 text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100"
            >
              <X className="w-4 h-4" />
            </button>
          </header>

          {/* ── a move in progress ── */}
          {status === 'running' && (
            <section className="flex flex-col gap-3" data-testid="relocation-progress" aria-live="polite">
              <p className="text-sm text-gray-700 dark:text-gray-200">
                {run?.kind === 'undo' ? t('relocation.progress.undoing') : t('relocation.progress.moving')}
              </p>
              {run?.progress && !run.progress.longStep ? (
                <>
                  <div className="h-2 w-full rounded bg-gray-200 dark:bg-surface-subtle overflow-hidden" role="progressbar" aria-valuemin={0} aria-valuemax={run.progress.total} aria-valuenow={run.progress.step}>
                    <div className="h-full bg-blue-600 transition-all" style={{ width: `${Math.round((run.progress.step / Math.max(1, run.progress.total)) * 100)}%` }} />
                  </div>
                  <p className="text-xs text-gray-500 dark:text-gray-300">
                    {t('relocation.progress.step', { step: run.progress.step, total: run.progress.total })} · {stepText(run.kind, run.progress)}
                  </p>
                </>
              ) : (
                <p className="flex items-center gap-2 text-xs text-gray-500 dark:text-gray-300 [overflow-wrap:anywhere]">
                  <Loader2 className="w-4 h-4 animate-spin flex-shrink-0" aria-hidden="true" />
                  {run?.progress ? stepText(run.kind, run.progress) : t('relocation.progress.preparing')}
                </p>
              )}
              <p className="text-xs text-gray-500 dark:text-gray-400">{t('relocation.progress.closeHint')}</p>
            </section>
          )}

          {/* ── finished ── */}
          {status === 'succeeded' && run?.result && (
            <section className="flex flex-col gap-3" data-testid="relocation-success">
              <p className="flex items-start gap-2 text-sm text-green-700 dark:text-green-400">
                <CheckCircle2 className="w-4 h-4 mt-0.5 flex-shrink-0" aria-hidden="true" />
                <span>{run.kind === 'undo' ? t('relocation.success.undone') : t('relocation.success.moved')}</span>
              </p>
              <p className="text-sm font-mono break-all text-gray-900 dark:text-gray-100">{run.result.toPath}</p>
              {run.result.warnings.map((w, i) => (
                <p key={i} className="flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-400 [overflow-wrap:anywhere]">
                  <AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" aria-hidden="true" />
                  {w.code === 'SOURCE_DELETE_FAILED'
                    ? t('relocation.warning.sourceDeleteFailed', { path: w.path ?? '' })
                    : noteText(w.code, w.message, w.path, w.count)}
                </p>
              ))}
              {renderUndoFeedback()}
              <div className="flex flex-wrap gap-2 justify-end">
                {run.kind === 'apply' && !forgotten.has(run.result.journalId) && (
                  <>
                    <button type="button" className={BTN_SECONDARY} disabled={loading} onClick={() => handleUndo(run.result!.journalId, run.result!.toSlug)}>
                      <Undo2 className="inline w-4 h-4 mr-1" aria-hidden="true" />
                      {t('relocation.undo')}
                    </button>
                    <button type="button" className={BTN_DANGER_LINK} onClick={() => setForgetTarget({ journalId: run.result!.journalId, bytes: run.result!.backupBytes })}>
                      {t('relocation.deleteBackup', { size: formatBytes(run.result.backupBytes) })}
                    </button>
                  </>
                )}
                <button type="button" className={BTN_PRIMARY} onClick={close}>
                  {t('button.close')}
                </button>
              </div>
            </section>
          )}

          {status === 'failed' && run?.failure && (
            <section className="flex flex-col gap-3" data-testid="relocation-failure" role="alert">
              <p className="flex items-start gap-2 text-sm text-red-700 dark:text-red-400">
                <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0" aria-hidden="true" />
                <span>{run.kind === 'undo' ? t('relocation.failure.undoTitle') : t('relocation.failure.title')}</span>
              </p>
              <p className="text-sm text-gray-800 dark:text-gray-100 break-words">{noteText(run.failure.code, run.failure.message)}</p>
              <p className="text-xs text-gray-600 dark:text-gray-300">
                {run.failure.rollbackIncomplete ? t('relocation.failure.rollbackIncomplete') : t('relocation.failure.rolledBack')}
              </p>
              {renderUndoFeedback()}
              <div className="flex flex-wrap gap-2 justify-end">
                {run.failure.rollbackIncomplete && run.failure.journalId && (
                  <button type="button" className={BTN_SECONDARY} disabled={loading} onClick={() => handleUndo(run.failure!.journalId!, project.projectSlug)}>
                    <Undo2 className="inline w-4 h-4 mr-1" aria-hidden="true" />
                    {t('relocation.retryUndo')}
                  </button>
                )}
                <button type="button" className={BTN_PRIMARY} onClick={close}>
                  {t('button.close')}
                </button>
              </div>
            </section>
          )}

          {/* ── the form ── */}
          {!status && (
            <>
              <section className="flex flex-col gap-1">
                <span className="text-xs text-gray-500 dark:text-gray-400">{t('relocation.currentPath')}</span>
                <span className="text-sm font-mono break-all text-gray-900 dark:text-gray-100">{project.originalPath}</span>
              </section>

              {recentMove && (
                <section className="rounded-md border border-gray-200 dark:border-surface-line p-3 flex flex-col gap-2" data-testid="relocation-recent">
                  <p className="text-xs text-gray-600 dark:text-gray-300">
                    {t('relocation.recent', {
                      from: recentMove.fromPath,
                      to: recentMove.toPath,
                      when: recentMove.finishedAt ? formatDateTime(recentMove.finishedAt) : '',
                    })}
                  </p>
                  {recentMove.notUndoableReason ? (
                    // RU-09.1.1 v2 #76: an undo the server always refuses is not offered — why, instead.
                    <div className="flex flex-col gap-2">
                      <p className="text-xs text-gray-500 dark:text-gray-400" data-testid="relocation-recent-not-undoable">
                        {t(NOT_UNDOABLE_KEYS[recentMove.notUndoableReason] ?? 'relocation.rejected.notUndoable')}
                      </p>
                      {!recentMove.backupForgotten && (
                        <div className="flex flex-wrap gap-2">
                          <button type="button" className={BTN_DANGER_LINK} onClick={() => setForgetTarget({ journalId: recentMove.journalId, bytes: recentMove.backupBytes })}>
                            {t('relocation.deleteBackup', { size: formatBytes(recentMove.backupBytes) })}
                          </button>
                        </div>
                      )}
                    </div>
                  ) : recentMove.undoable && !recentMove.backupForgotten ? (
                    <div className="flex flex-wrap gap-2">
                      <button type="button" className={BTN_SECONDARY} disabled={loading} onClick={() => handleUndo(recentMove.journalId, project.projectSlug)}>
                        <Undo2 className="inline w-4 h-4 mr-1" aria-hidden="true" />
                        {t('relocation.undo')}
                      </button>
                      <button type="button" className={BTN_DANGER_LINK} onClick={() => setForgetTarget({ journalId: recentMove.journalId, bytes: recentMove.backupBytes })}>
                        {t('relocation.deleteBackup', { size: formatBytes(recentMove.backupBytes) })}
                      </button>
                    </div>
                  ) : (
                    <p className="text-xs text-gray-500 dark:text-gray-400">{t('relocation.backupGone')}</p>
                  )}
                </section>
              )}
              {renderUndoFeedback()}

              <section className="flex flex-col gap-2">
                <label htmlFor="relocation-parent" className="text-sm text-gray-700 dark:text-gray-200">
                  {t('relocation.parentLabel')}
                </label>
                <div className="flex gap-2">
                  <input
                    id="relocation-parent"
                    className={`${INPUT} font-mono`}
                    value={parent}
                    onChange={(e) => setParent(e.target.value)}
                    spellCheck={false}
                    autoComplete="off"
                  />
                  <button type="button" className={`${BTN_SECONDARY} flex-shrink-0`} onClick={() => setBrowserOpen(true)} aria-label={t('relocation.browse')}>
                    <FolderOpen className="w-4 h-4" aria-hidden="true" />
                  </button>
                </div>
                <label htmlFor="relocation-name" className="text-sm text-gray-700 dark:text-gray-200">
                  {t('relocation.nameLabel')}
                </label>
                <input
                  id="relocation-name"
                  ref={nameRef}
                  className={`${INPUT} font-mono`}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                />
                <p className="text-xs text-gray-500 dark:text-gray-400" data-testid="relocation-target">
                  {t('relocation.newPath')} <span className="font-mono break-all text-gray-800 dark:text-gray-100">{target || '—'}</span>
                </p>
              </section>

              {requestError && (
                <p className="text-xs text-red-600 dark:text-red-400" role="alert">{requestError}</p>
              )}
              {rejection && planFor === target && (
                <p className="flex items-start gap-1.5 text-sm text-red-600 dark:text-red-400" role="alert" data-testid="relocation-rejection">
                  <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0" aria-hidden="true" />
                  <span className="min-w-0 break-words">{describeRejection(rejection)}</span>
                </p>
              )}
              {blockers && planFor === target && !plan && blockers.length > 0 && renderBlockers(blockers)}

              {planIsCurrent && plan && (
                <section className="flex flex-col gap-3" data-testid="relocation-plan">
                  <ul className="flex flex-col gap-1 text-sm text-gray-700 dark:text-gray-200">
                    {plan.providers.map((p) => (
                      <li key={p.provider} className="flex justify-between gap-2">
                        <span>{t(`relocation.provider.${p.provider}`)}</span>
                        <span className="text-gray-500 dark:text-gray-400 text-right">
                          {t('relocation.providerCounts', { files: p.files, replacements: p.replacements })}
                        </span>
                      </li>
                    ))}
                  </ul>
                  <p className="text-xs text-gray-600 dark:text-gray-300">
                    {t('relocation.backupSize', { size: formatBytes(plan.backupBytes) })}
                  </p>
                  {plan.merge && <p className="text-xs text-gray-600 dark:text-gray-300">{t('relocation.merge')}</p>}
                  {plan.notes.map((n, i) => (
                    <p key={`${n.code}-${i}`} className={`flex items-start gap-1.5 text-xs break-words ${n.level === 'info' ? 'text-gray-600 dark:text-gray-300' : 'text-amber-700 dark:text-amber-400'}`}>
                      {n.level === 'info' ? <Info className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" aria-hidden="true" /> : <AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" aria-hidden="true" />}
                      <span className="min-w-0">{noteText(n.code, n.message, n.path)}</span>
                    </p>
                  ))}
                  {plan.residentEngines > 0 && (
                    <p className="flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-400">
                      <AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" aria-hidden="true" />
                      <span>
                        {t('relocation.residentEngines', { n: plan.residentEngines })}
                        {plan.residentEnginesEndBackgroundWork && <span>{` ${t('relocation.residentEnginesEndWork')}`}</span>}
                      </span>
                    </p>
                  )}
                  {(blockers ?? plan.blockers).length > 0 && renderBlockers(blockers ?? plan.blockers)}
                  {plan.needsConfirmation && plan.blockers.length === 0 && (
                    <label className="flex items-start gap-2 text-sm text-gray-700 dark:text-gray-200 cursor-pointer">
                      <input
                        type="checkbox"
                        className="mt-1 w-4 h-4"
                        checked={confirmRecent}
                        onChange={(e) => setConfirmRecent(e.target.checked)}
                        data-testid="relocation-confirm-recent"
                      />
                      <span>{t('relocation.confirmRecent')}</span>
                    </label>
                  )}
                </section>
              )}

              <div className="flex flex-wrap gap-2 justify-end">
                <button type="button" className={BTN_SECONDARY} onClick={close}>
                  {t('button.cancel')}
                </button>
                <button type="button" className={BTN_SECONDARY} disabled={!target || loading} onClick={handlePreview} data-testid="relocation-preview">
                  {loading && !planIsCurrent ? <Loader2 className="inline w-4 h-4 mr-1 animate-spin" aria-hidden="true" /> : null}
                  <span>{t('relocation.preview')}</span>
                </button>
                <button
                  type="button"
                  className={BTN_PRIMARY}
                  data-testid="relocation-apply"
                  disabled={
                    loading ||
                    !planIsCurrent ||
                    !plan ||
                    plan.blockers.length > 0 ||
                    (blockers?.length ?? 0) > 0 ||
                    (plan.needsConfirmation && !confirmRecent)
                  }
                  onClick={handleApply}
                >
                  {t('relocation.apply')}
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      <DirectoryBrowserDialog
        isOpen={browserOpen}
        onClose={() => setBrowserOpen(false)}
        onSelect={(abs) => {
          setParent(abs);
          setBrowserOpen(false);
        }}
      />

      <ConfirmModal
        isOpen={forgetTarget !== null}
        title={t('relocation.deleteBackupTitle')}
        message={t('relocation.deleteBackupMessage', { size: formatBytes(forgetTarget?.bytes ?? 0) })}
        confirmText={t('relocation.deleteBackupConfirm')}
        variant="danger"
        onConfirm={handleForget}
        onCancel={() => setForgetTarget(null)}
      />
    </>
  );
}
