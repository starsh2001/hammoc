/**
 * Instance source surface (Story 54.5, AC4/AC5) on the instance detail:
 *  · the "modified" badge + compare view (original = source at creation,
 *    current = the source the last start/resume recorded) or a read-only
 *    source view when unmodified;
 *  · the edit-and-resume panel (paused / error-paused, isolation available):
 *    the HammocScript editor seeded with the current source, a dry-run preview
 *    of the edit with the instance's arguments (from the start, mock answers —
 *    it does not predict which calls the real resume reuses), "load saved
 *    script" for saved-script instances, and the confirmed resume.
 * The server's judgment (409) is final; a refused resume keeps the buffer.
 */

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { FileDiff, Eye, EyeOff, PencilLine, FlaskConical, Play, Download, X } from 'lucide-react';
import type { RunnerDryRunResult, RunnerInstanceRow, RunnerInstanceSource } from '@hammoc/shared';
import { ConfirmModal } from '../ConfirmModal';
import { LazyDiffViewer } from '../LazyDiffViewer';
import { useIsMobile } from '../../hooks/useIsMobile';
import { ApiError } from '../../services/api/client';
import { getSocket } from '../../services/socket';
import { scriptRunnerApi } from '../../services/api/scriptRunner';
import { DryRunResultPanel } from './DryRunResultPanel';
import { HammocScriptEditor } from './HammocScriptEditor';
import { toastRunnerError, toastSkippedHeld } from './runnerUi';

const buttonBase =
  'inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed';
const primaryButton = `${buttonBase} bg-blue-600 hover:bg-blue-700 text-white`;
const secondaryButton = `${buttonBase} border border-gray-300 dark:border-surface-line text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle`;

export type InstanceSourceState =
  | { status: 'loading' }
  | { status: 'ready'; source: RunnerInstanceSource }
  | { status: 'error'; message: string };

/** Fetch the source pair on mount, whenever the instance state or its stop
 * changes, and on reconnect — never on the detail's polling loop (SM
 * Decision 6). The state string alone missed a round trip that ends where it
 * began (`error-paused → running → error-paused` inside the refetch debounce
 * or a disconnect — RU-15.2 v2 #3), and that round trip is exactly an
 * edit-and-resume elsewhere: only a resume records a new current source, and
 * every resume ends the stop, so the next stop carries a new `stoppedAt`. */
export function useInstanceSource(projectSlug: string, instanceId: string, state: string, stoppedAt?: string) {
  const { t } = useTranslation('common');
  const [value, setValue] = useState<InstanceSourceState>({ status: 'loading' });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    const socket = getSocket();
    const onReconnect = () => setNonce((n) => n + 1);
    socket.on('connect', onReconnect);
    return () => {
      socket.off('connect', onReconnect);
    };
  }, []);
  useEffect(() => {
    let alive = true;
    scriptRunnerApi.getInstanceSource(projectSlug, instanceId).then(
      (source) => alive && setValue({ status: 'ready', source }),
      (err: unknown) =>
        alive && setValue({ status: 'error', message: err instanceof ApiError ? err.message : t('runnerHub.loadError') }),
    );
    return () => {
      alive = false;
    };
  }, [projectSlug, instanceId, state, stoppedAt, nonce, t]);
  return { value, reload: () => setNonce((n) => n + 1) };
}

export function ModifiedBadge() {
  const { t } = useTranslation('common');
  return (
    <span
      className="inline-flex items-center px-1.5 py-px rounded text-[11px] font-medium whitespace-nowrap bg-orange-100 text-orange-700 dark:bg-orange-900/40 dark:text-orange-300"
      aria-label={t('runnerHub.detail.modifiedLabel')}
      title={t('runnerHub.detail.modifiedLabel')}
      data-testid="runner-modified-badge"
    >
      {t('runnerHub.detail.modified')}
    </span>
  );
}

interface Props {
  projectSlug: string;
  instance: RunnerInstanceRow;
  invocationArgs: unknown;
  source: InstanceSourceState;
  /** The source is already on screen (the live execution view) — no
   * separate view toggle. */
  sourceShown?: boolean;
  /** Edit-and-resume allowed: paused / error-paused and isolation available. */
  canEditResume: boolean;
  onResumed: () => void;
}

export function InstanceSourcePanel({ projectSlug, instance, invocationArgs, source, sourceShown = false, canEditResume, onResumed }: Props) {
  const { t } = useTranslation('common');
  const [showSource, setShowSource] = useState(false);
  const [comparing, setComparing] = useState(false);
  // 2회차 #2: the edit panel's mount is tied to EDITING alone — the seed is
  // captured at edit start. Round 1 mounted it on "editing AND resumable AND
  // source readable", so any state transition away from resumable (another
  // tab's resume, the 55.4 limit-release schedule's unattended resume, a
  // source refetch error) unmounted the panel and silently dropped the
  // buffer. Resumability now only gates the RESUME action inside the panel.
  const [editSeed, setEditSeed] = useState<string | null>(null);
  const editing = editSeed !== null;
  const pair = source.status === 'ready' ? source.source : null;

  return (
    <div className="space-y-2">
      {source.status === 'loading' && <p className="text-sm text-gray-500 dark:text-gray-400">{t('runnerHub.loading')}</p>}
      {source.status === 'error' && (
        <p className="text-sm text-red-700 dark:text-red-300 break-words" role="alert" data-testid="runner-source-error">
          {t('runnerHub.detail.sourceUnreadable', { message: source.message })}
        </p>
      )}
      {pair && (pair.modified || !sourceShown || (canEditResume && !editing)) && (
        <div className="flex items-center gap-2 flex-wrap">
          {pair.modified ? (
            <button type="button" className={secondaryButton} onClick={() => setComparing(true)} data-testid="runner-source-compare">
              <FileDiff className="w-4 h-4" aria-hidden="true" />
              {t('runnerHub.detail.compare')}
            </button>
          ) : sourceShown ? null : (
            <button type="button" className={secondaryButton} aria-expanded={showSource} onClick={() => setShowSource((v) => !v)} data-testid="runner-source-view">
              {showSource ? <EyeOff className="w-4 h-4" aria-hidden="true" /> : <Eye className="w-4 h-4" aria-hidden="true" />}
              <span>{showSource ? t('runnerHub.launch.hideSource') : t('runnerHub.launch.viewSource')}</span>
            </button>
          )}
          {canEditResume && !editing && (
            <button type="button" className={secondaryButton} onClick={() => setEditSeed(pair.currentSource)} data-testid="runner-edit-resume">
              <PencilLine className="w-4 h-4" aria-hidden="true" />
              {t('runnerHub.detail.editResume')}
            </button>
          )}
        </div>
      )}
      {pair && showSource && !pair.modified && !sourceShown && (
        <HammocScriptEditor value={pair.currentSource} readOnly aria-label={t('runnerHub.detail.sourceLabel')} />
      )}
      {pair && comparing && (
        <LazyDiffViewer
          filePath={`${instance.displayName}.hm.js`}
          original={pair.originalSource}
          modified={pair.currentSource}
          fullscreen
          onClose={() => setComparing(false)}
        />
      )}
      {editing && (
        <EditResumePanel
          projectSlug={projectSlug}
          instance={instance}
          invocationArgs={invocationArgs}
          currentSource={editSeed}
          latestSource={pair?.currentSource}
          canResume={canEditResume}
          onClose={() => setEditSeed(null)}
          onResumed={() => {
            setEditSeed(null);
            onResumed();
          }}
        />
      )}
    </div>
  );
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

interface EditProps {
  projectSlug: string;
  instance: RunnerInstanceRow;
  invocationArgs: unknown;
  /** The source the edit STARTED from (the seed) — also the unchanged-check
   * baseline (2회차 검증 신규-1): an untouched buffer must mean a PLAIN
   * resume regardless of what the instance's source became meanwhile, or a
   * stale buffer gets sent as an "edit" that reverts another tab's change. */
  currentSource: string;
  /** The instance's current recorded source per the latest refetch — when it
   * differs from the seed, someone else changed it and the notice says so. */
  latestSource?: string;
  /** Resumable right now (paused / error-paused + isolation). False keeps the
   * panel and its buffer MOUNTED (2회차 #2) and only disables the resume. */
  canResume: boolean;
  onClose: () => void;
  onResumed: () => void;
}

function EditResumePanel({ projectSlug, instance, invocationArgs, currentSource, latestSource, canResume, onClose, onResumed }: EditProps) {
  const { t } = useTranslation('common');
  const isMobile = useIsMobile();
  const [buffer, setBufferState] = useState(currentSource);
  // Whether the user has put anything into the buffer (typing, load saved).
  // "Untouched" is a fact about the USER, not about the content (2차 검증
  // V2-1): after an outside change, a buffer deliberately set back to the
  // seed is a choice to run the seed — content equality cannot tell it from
  // "I did nothing".
  const [touched, setTouched] = useState(false);
  const setBuffer = (value: string) => {
    setTouched(true);
    setBufferState(value);
  };
  const [preview, setPreview] = useState<RunnerDryRunResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmResume, setConfirmResume] = useState(false);
  // Saved-script instances can pull the current saved file into the buffer
  // (asset policy ⑸: editing the file never touches a started instance).
  const [saved, setSaved] = useState<{ status: 'none' | 'loading' | 'missing' } | { status: 'ready'; source: string }>(
    instance.scriptName ? { status: 'loading' } : { status: 'none' },
  );
  useEffect(() => {
    if (!instance.scriptName) return;
    let alive = true;
    scriptRunnerApi.readScript(projectSlug, instance.scriptName).then(
      (read) => alive && setSaved({ status: 'ready', source: read.source }),
      () => alive && setSaved({ status: 'missing' }),
    );
    return () => {
      alive = false;
    };
  }, [projectSlug, instance.scriptName]);

  const runPreview = async () => {
    setBusy(true);
    try {
      setPreview(
        await scriptRunnerApi.dryRun(projectSlug, {
          source: buffer,
          ...(isPlainObject(invocationArgs) ? { args: invocationArgs } : {}),
        }),
      );
    } catch (err) {
      toastRunnerError(err, t);
    } finally {
      setBusy(false);
    }
  };

  // Plain resume (no new tree generation) exactly when it runs what the
  // user sees or means:
  //  · untouched buffer → plain: "I chose nothing" runs the instance's
  //    current source, never the stale seed as an edit (2회차 검증 신규-1);
  //  · touched buffer equal to the latest known source → plain: that IS
  //    what a plain resume runs;
  //  · any other touched buffer → edited resume, even when it equals the
  //    seed — a deliberate revert must run what is on screen (V2-1).
  // With no refetched source (read error) the seed is the best baseline.
  // Computed once per render so the resume AND the outside-change notice
  // follow the same branch (RU-15.2 v2 #21 — the notice used to claim
  // "overwrites" on a plain resume that runs the other change instead).
  const baseline = latestSource ?? currentSource;
  const plain = !touched || buffer === baseline;
  const sourceChangedElsewhere = latestSource !== undefined && latestSource !== currentSource;
  // Outside change + edited resume → it overwrites that change. Outside
  // change + untouched buffer → a plain resume runs the changed source, not
  // the seed on screen. Touched back to the latest source → screen = what
  // runs, nothing to say.
  const sourceChangedNotice = !sourceChangedElsewhere
    ? null
    : !plain
      ? ('edited' as const)
      : !touched
        ? ('plain' as const)
        : null;

  const resume = async () => {
    setConfirmResume(false);
    setBusy(true);
    try {
      const result = await scriptRunnerApi.resume(projectSlug, instance.instanceId, plain ? undefined : buffer);
      toast.success(t('runnerHub.detail.resumed'));
      toastSkippedHeld(result.skippedHeld, t);
      onResumed();
    } catch (err) {
      toastRunnerError(err, t);
    } finally {
      setBusy(false);
    }
  };

  const body = (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100 min-w-0 truncate">
          {t('runnerHub.detail.editResumeTitle', { name: instance.displayName })}
        </h3>
        <button
          type="button"
          onClick={onClose}
          className="ml-auto p-1 rounded text-gray-500 hover:bg-gray-100 dark:hover:bg-surface-subtle"
          aria-label={t('runnerHub.detail.editResumeCancel')}
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>
      <HammocScriptEditor value={buffer} onChange={setBuffer} aria-label={t('runnerHub.detail.editorLabel')} minHeight={isMobile ? '45vh' : undefined} />
      <p className="text-xs text-gray-500 dark:text-gray-400">{t('runnerHub.detail.dryRunPreviewNote')}</p>
      {!canResume && (
        <p className="text-xs text-amber-700 dark:text-amber-300" role="status" data-testid="runner-edit-not-resumable">
          {t('runnerHub.detail.editResumeNotPaused')}
        </p>
      )}
      {sourceChangedNotice && (
        <p
          className="text-xs text-amber-700 dark:text-amber-300"
          role="status"
          data-testid="runner-edit-source-changed"
          data-resume={sourceChangedNotice}
        >
          {sourceChangedNotice === 'edited'
            ? t('runnerHub.detail.editResumeSourceChanged')
            : t('runnerHub.detail.editResumeSourceChangedPlain')}
        </p>
      )}
      <div className="flex items-center gap-2 flex-wrap">
        <button type="button" className={secondaryButton} disabled={busy || buffer.trim() === ''} onClick={() => void runPreview()} data-testid="runner-edit-preview">
          <FlaskConical className="w-4 h-4" aria-hidden="true" />
          {t('runnerHub.detail.dryRunPreview')}
        </button>
        <button type="button" className={primaryButton} disabled={busy || !canResume || buffer.trim() === ''} onClick={() => setConfirmResume(true)} data-testid="runner-edit-resume-confirm">
          <Play className="w-4 h-4" aria-hidden="true" />
          {t('runnerHub.detail.resumeWithSource')}
        </button>
        {instance.scriptName && (
          <button
            type="button"
            className={secondaryButton}
            disabled={saved.status !== 'ready'}
            title={saved.status === 'missing' ? t('runnerHub.detail.loadSavedMissing', { name: instance.scriptName }) : undefined}
            onClick={() => {
              if (saved.status === 'ready') {
                setBuffer(saved.source);
                toast.success(t('runnerHub.detail.loadedSaved', { name: instance.scriptName ?? '' }));
              }
            }}
            data-testid="runner-edit-load-saved"
          >
            <Download className="w-4 h-4" aria-hidden="true" />
            {t('runnerHub.detail.loadSaved')}
          </button>
        )}
        <button type="button" className={secondaryButton} onClick={onClose}>
          {t('runnerHub.detail.editResumeCancel')}
        </button>
      </div>
      {preview && <DryRunResultPanel label={instance.displayName} result={preview} onClose={() => setPreview(null)} />}
      <ConfirmModal
        isOpen={confirmResume}
        title={t('runnerHub.detail.resumeConfirmTitle')}
        message={t('runnerHub.detail.resumeConfirmMessage')}
        confirmText={t('runnerHub.detail.resumeWithSource')}
        onConfirm={() => void resume()}
        onCancel={() => setConfirmResume(false)}
      />
    </div>
  );

  if (isMobile) {
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('runnerHub.detail.editResumeTitle', { name: instance.displayName })}
        className="fixed inset-0 z-50 overflow-auto bg-white dark:bg-surface-code p-4"
        data-testid="runner-edit-resume-panel"
      >
        {body}
      </div>
    );
  }
  return (
    <section className="rounded-lg border border-blue-300 dark:border-blue-700/60 p-3" data-testid="runner-edit-resume-panel">
      {body}
    </section>
  );
}
