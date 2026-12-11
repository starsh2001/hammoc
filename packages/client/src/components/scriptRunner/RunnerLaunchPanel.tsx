/**
 * New-instance panel (Story 54.3, AC2) — two inputs:
 *  · saved scripts (the library): pick one, fill the form generated from its
 *    declaration, run or dry-run (with those arguments — Story 54.5); view its
 *    source, edit and save it (54.5 — optimistic write with a conflict
 *    choice); delete it (the notice lists the unfinished instances built from
 *    it — contract asset policy ⑸ wording);
 *  · ad-hoc source: the HammocScript editor + optional JSON-object args, run
 *    or dry-run, or save it as a new named script.
 * Run / dry-run are disabled while script execution is unsupported (AC8);
 * editing a saved file is not execution and stays available.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { FileCode2, Play, FlaskConical, Trash2, Save, Eye, EyeOff, Pencil, X } from 'lucide-react';
import type { RunnerDryRunResult, RunnerInstanceRow, RunnerScriptEntry } from '@hammoc/shared';
import { ConfirmModal } from '../ConfirmModal';
import { useScriptRunnerStore, type RunnerAdHocDraft, type RunnerLoadError } from '../../stores/scriptRunnerStore';
import { ApiError } from '../../services/api/client';
import { scriptRunnerApi, type RunnerLaunchInput } from '../../services/api/scriptRunner';
import { useRunnerLaunch } from '../../hooks/useRunnerLaunch';
import { useUnsavedEdit } from '../../utils/unsavedEdits';
import { HammocScriptEditor } from './HammocScriptEditor';
import { InvocationForm, type InvocationResult } from './InvocationForm';
import { StoryRunLauncher } from './StoryRunLauncher';
import { isEndedState, toastRunnerError } from './runnerUi';

interface Props {
  projectSlug: string;
  storyCatalogEnabled: boolean;
  scripts: RunnerScriptEntry[] | null;
  /** The library read failed and nothing is loaded (RU-15.2 v2 #11). */
  scriptsError: RunnerLoadError | null;
  instances: RunnerInstanceRow[];
  executionBlocked: boolean;
  onDryRun: (label: string, result: RunnerDryRunResult) => void;
  onScriptsChanged: () => void;
}

const buttonBase =
  'inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed';
const primaryButton = `${buttonBase} bg-blue-600 hover:bg-blue-700 text-white`;
const secondaryButton = `${buttonBase} border border-gray-300 dark:border-surface-line text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle`;
const inputClass =
  'w-full px-2 py-1.5 text-sm rounded border border-gray-300 dark:border-surface-line bg-white dark:bg-surface-page text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-blue-500';

export function RunnerLaunchPanel(props: Props) {
  const { t } = useTranslation('common');
  const [tab, setTab] = useState<'saved' | 'adhoc'>('saved');
  const [savedDirty, setSavedDirty] = useState(false);
  const [pendingTab, setPendingTab] = useState<'saved' | 'adhoc' | null>(null);
  // In the STORE, not page state (2nd pass #1): the panel unmounts with the
  // page — most visibly on the run-success navigation to the detail — and a
  // page-local draft died with it.
  const adHoc = useScriptRunnerStore((s) => s.adHocDraft);
  const setAdHoc = useScriptRunnerStore((s) => s.setAdHocDraft);
  const tabClass = (active: boolean) =>
    `px-3 py-1.5 text-sm font-medium rounded ${
      active ? 'bg-blue-600 text-white' : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle'
    }`;
  const switchTo = (next: 'saved' | 'adhoc') => {
    if (next === tab) return;
    if (tab === 'saved' && savedDirty) setPendingTab(next);
    else setTab(next);
  };
  return (
    <section className="space-y-3" aria-labelledby="runner-launch-title" data-testid="runner-launch-panel">
      <div className="flex items-center gap-2 flex-wrap">
        <h2 id="runner-launch-title" className="text-sm font-semibold text-gray-900 dark:text-gray-100 mr-auto">
          {t('runnerHub.launch.title')}
        </h2>
        <div
          role="tablist"
          aria-labelledby="runner-launch-title"
          className="inline-flex gap-1"
          onKeyDown={(e) => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
            e.preventDefault();
            const next = tab === 'saved' ? 'adhoc' : 'saved';
            switchTo(next);
            document.getElementById(`runner-launch-tab-${next}`)?.focus();
          }}
        >
          {(['saved', 'adhoc'] as const).map((key) => (
            <button
              key={key}
              id={`runner-launch-tab-${key}`}
              type="button"
              role="tab"
              aria-selected={tab === key}
              aria-controls="runner-launch-tabpanel"
              tabIndex={tab === key ? 0 : -1}
              className={tabClass(tab === key)}
              onClick={() => switchTo(key)}
            >
              {key === 'saved' ? t('runnerHub.launch.savedTab') : t('runnerHub.launch.adHocTab')}
            </button>
          ))}
        </div>
      </div>
      <div id="runner-launch-tabpanel" role="tabpanel" aria-labelledby={`runner-launch-tab-${tab}`}>
        {tab === 'saved' ? (
          <SavedScripts {...props} onDirtyChange={setSavedDirty} />
        ) : (
          <AdHocSource {...props} draft={adHoc} onDraftChange={setAdHoc} />
        )}
      </div>
      <ConfirmModal
        isOpen={pendingTab !== null}
        title={t('runnerHub.library.discardTitle')}
        message={t('runnerHub.library.discardMessage')}
        confirmText={t('runnerHub.library.discard')}
        variant="danger"
        onConfirm={() => {
          setSavedDirty(false);
          if (pendingTab) setTab(pendingTab);
          setPendingTab(null);
        }}
        onCancel={() => setPendingTab(null)}
      />
    </section>
  );
}

function useLaunch(projectSlug: string) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const [pending, setPending] = useState<'run' | 'dryRun' | null>(null);
  const { launch, dialog } = useRunnerLaunch(projectSlug);
  const run = useCallback(
    async (input: RunnerLaunchInput) => {
      setPending('run');
      try {
        const instance = await launch(input);
        if (!instance) return; // the person cancelled the run-level pick
        toast.success(t('runnerHub.launch.started', { name: instance.displayName }));
        navigate(`/project/${projectSlug}/runner/${instance.instanceId}`);
      } catch (err) {
        toastRunnerError(err, t);
      } finally {
        setPending(null);
      }
    },
    [projectSlug, navigate, t, launch],
  );
  const dryRun = useCallback(
    async (input: RunnerLaunchInput): Promise<RunnerDryRunResult | undefined> => {
      setPending('dryRun');
      try {
        return await scriptRunnerApi.dryRun(projectSlug, input);
      } catch (err) {
        toastRunnerError(err, t);
        return undefined;
      } finally {
        setPending(null);
      }
    },
    [projectSlug, t],
  );
  return { busy: pending !== null, pending, run, dryRun, dialog };
}

/** The file as last read or written — `mtime` and `version` guard the next write. */
interface FileGeneration {
  mtime: string;
  /** Content version (RU-15.1 v2 #3) — absent only in a conflict from an older server. */
  version?: string;
}

/** The saved file as last read or written. */
interface ScriptView extends FileGeneration {
  source: string;
}

type EditConflict = { kind: 'stale'; current: FileGeneration } | { kind: 'missing' };

function SavedScripts({
  projectSlug,
  scripts,
  scriptsError,
  instances,
  executionBlocked,
  onDryRun,
  onScriptsChanged,
  onDirtyChange,
}: Props & { onDirtyChange: (dirty: boolean) => void }) {
  const { t } = useTranslation('common');
  const [selected, setSelected] = useState<string | null>(null);
  const [pendingSelect, setPendingSelect] = useState<string | null>(null);
  const [invocation, setInvocation] = useState<InvocationResult>({ ok: true, args: undefined });
  const [view, setView] = useState<ScriptView | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [conflict, setConflict] = useState<EditConflict | null>(null);
  // One source read at a time (2회차 #1 — the round-1 #6 fix keyed late
  // responses by script NAME only, so a double-click on Edit raced two reads
  // of the SAME script and the second response reset a buffer the user had
  // already typed into). The in-flight flag serializes view/edit/reload
  // reads; the draft guard below is the belt-and-suspenders.
  const [sourceBusy, setSourceBusy] = useState(false);
  const [newName, setNewName] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  /** The discard confirmation came from "hide source" — after the discard,
   * the panel must actually close (2nd pass #6), not just end the edit. */
  const [pendingHide, setPendingHide] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { busy, pending, run, dryRun, dialog: runLevelDialog } = useLaunch(projectSlug);

  const script = scripts?.find((s) => s.name === selected) ?? null;
  const dirty = draft !== null && view !== null && draft !== view.source;
  // Late-response guards (RU-15 #6/#7): the async load and save below answer
  // for the script and buffer they STARTED from — these refs tell whether
  // that is still what is on screen when the response lands.
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  useEffect(() => {
    setView(null);
    setDraft(null);
    setConflict(null);
  }, [selected]);
  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);
  useUnsavedEdit(dirty);

  const affected = useMemo(
    () => instances.filter((row) => row.scriptName === selected && !isEndedState(row.state)),
    [instances, selected],
  );

  if (scripts === null) {
    // A failed first read used to leave this tab silently empty with no way
    // to read again short of reopening the page (RU-15.2 v2 #11).
    if (!scriptsError) return null;
    return (
      <div className="flex items-center gap-2 flex-wrap" data-testid="runner-scripts-error">
        <p className="text-sm text-red-600 dark:text-red-400 break-words min-w-0" role="alert">
          {scriptsError.message}
        </p>
        <button type="button" className={secondaryButton} onClick={onScriptsChanged}>
          {t('button.retry')}
        </button>
      </div>
    );
  }
  if (scripts.length === 0) {
    return <p className="text-sm text-gray-500 dark:text-gray-400" data-testid="runner-no-scripts">{t('runnerHub.launch.noScripts')}</p>;
  }

  const load = async (name: string): Promise<ScriptView | null> => {
    try {
      const read = await scriptRunnerApi.readScript(projectSlug, name);
      return { source: read.source, mtime: read.mtime, version: read.version };
    } catch (err) {
      toastRunnerError(err, t);
      return null;
    }
  };

  const toggleSource = async () => {
    if (!script || sourceBusy) return;
    if (view !== null) {
      if (dirty) {
        setPendingHide(true);
        setConfirmDiscard(true);
        return;
      }
      setView(null);
      setDraft(null);
      return;
    }
    const name = script.name;
    setSourceBusy(true);
    try {
      const loaded = await load(name);
      if (selectedRef.current !== name) return; // stale response — selection moved on (RU-15 #6)
      setView(loaded);
    } finally {
      setSourceBusy(false);
    }
  };

  const startEdit = async () => {
    if (!script || sourceBusy) return;
    const name = script.name;
    setSourceBusy(true);
    try {
      const current = view ?? (await load(name));
      if (selectedRef.current !== name) return; // stale response — selection moved on (RU-15 #6)
      // 2회차 #1: never seed over an OPEN buffer — whatever raced this read
      // (an earlier Edit click's response) already owns the editor.
      if (draftRef.current !== null) return;
      if (!current) return;
      setView(current);
      setDraft(current.source);
      setConflict(null);
    } finally {
      setSourceBusy(false);
    }
  };

  const endEdit = () => {
    setDraft(null);
    setConflict(null);
  };

  const save = async (expected: FileGeneration) => {
    if (!script || draft === null) return;
    const name = script.name;
    const written = draft;
    setSaving(true);
    try {
      const { mtime, version } = await scriptRunnerApi.updateScript(projectSlug, name, written, expected);
      toast.success(t('runnerHub.library.saved', { name }));
      onScriptsChanged();
      if (selectedRef.current !== name) return; // selection moved on during the round-trip (RU-15 #6)
      setView({ source: written, mtime, version });
      // Typing continued while the save was in flight (RU-15 #7): the write
      // carried the buffer as of the click — keep the newer buffer open and
      // dirty against the new baseline instead of discarding it.
      if (draftRef.current === written) endEdit();
      else setConflict(null);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
        // A stale CONFLICT must not attach to a selection that moved on;
        // a plain failure still deserves its toast either way.
        if (selectedRef.current !== name) return;
        const details = err.details as { currentMtime?: string; currentVersion?: string } | undefined;
        setConflict({
          kind: 'stale',
          current: { mtime: details?.currentMtime ?? '', ...(details?.currentVersion !== undefined ? { version: details.currentVersion } : {}) },
        });
      } else if (err instanceof ApiError && err.code === 'HARNESS_FILE_NOT_FOUND') {
        if (selectedRef.current !== name) return;
        setConflict({ kind: 'missing' });
      } else {
        toastRunnerError(err, t);
      }
    } finally {
      setSaving(false);
    }
  };

  const reloadLatest = async () => {
    if (!script || sourceBusy) return;
    const name = script.name;
    setSourceBusy(true);
    try {
      const latest = await load(name);
      if (selectedRef.current !== name) return; // stale response — selection moved on (RU-15 #6)
      if (!latest) return;
      setView(latest);
      setDraft(null);
      setConflict(null);
    } finally {
      setSourceBusy(false);
    }
  };

  const saveAsNew = async () => {
    if (draft === null || !script) return;
    const origin = script.name;
    const name = newName.trim();
    setSaving(true);
    try {
      const written = draft;
      await scriptRunnerApi.createScript(projectSlug, name, written);
      toast.success(t('runnerHub.launch.saved', { name }));
      onScriptsChanged();
      // A late response must not clear a buffer or hijack a selection the
      // user has since moved to (2nd pass #2 — same class as RU-15 #6).
      if (selectedRef.current !== origin) return;
      setNewName('');
      // Typing continued while the create was in flight (3rd pass ① — the
      // save() rule of RU-15 #7): the new script holds the buffer as of the
      // click; keep the newer buffer open here instead of discarding it.
      if (draftRef.current !== written) return;
      setDraft(null);
      setConflict(null);
      setSelected(name);
    } catch (err) {
      toastRunnerError(err, t);
    } finally {
      setSaving(false);
    }
  };

  const select = (name: string) => {
    if (name === selected) return;
    if (dirty) setPendingSelect(name);
    else setSelected(name);
  };

  const remove = async () => {
    setConfirmDelete(false);
    if (!script) return;
    const name = script.name;
    try {
      await scriptRunnerApi.deleteScript(projectSlug, name);
      toast.success(t('runnerHub.launch.deleted', { name }));
      // Only clear the selection if it is still the deleted script — a late
      // response must not wipe a newer selection (2nd pass #2).
      if (selectedRef.current === name) setSelected(null);
      onScriptsChanged();
    } catch (err) {
      toastRunnerError(err, t);
    }
  };

  const args = invocation.ok && invocation.args !== undefined ? { args: invocation.args } : {};
  const editing = draft !== null;

  return (
    <div className="space-y-3">
      <ul className="space-y-1" role="listbox" aria-label={t('runnerHub.launch.savedTab')} data-testid="runner-script-list">
        {scripts.map((entry) => {
          const isSelected = entry.name === selected;
          const paramCount = 'params' in entry ? Object.keys(entry.params).length : 0;
          return (
            <li key={entry.name}>
              <button
                type="button"
                role="option"
                aria-selected={isSelected}
                onClick={() => select(entry.name)}
                className={`w-full flex items-center gap-2 text-left px-3 py-2 rounded border text-sm ${
                  isSelected
                    ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20 dark:border-blue-400'
                    : 'border-gray-300 dark:border-surface-line hover:border-blue-400'
                }`}
                data-testid="runner-script-item"
              >
                <FileCode2 className="w-4 h-4 flex-shrink-0 text-gray-400" aria-hidden="true" />
                <span className="font-mono truncate min-w-0 text-gray-900 dark:text-gray-100">{entry.name}</span>
                <span className="ml-auto text-xs whitespace-nowrap text-gray-500 dark:text-gray-400">
                  {'paramsError' in entry ? (
                    <span className="text-red-600 dark:text-red-400">{t('runnerHub.launch.paramsError')}</span>
                  ) : (
                    paramCount > 0 && t('runnerHub.launch.params', { count: paramCount })
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ul>

      {script ? (
        <div className="space-y-3 rounded-lg border border-gray-300 dark:border-surface-line p-3">
          <InvocationForm script={script} onChange={setInvocation} />
          <div className="flex items-center gap-2 flex-wrap">
            {/* Both run paths send the script NAME, so the server executes
                the DISK version — while an unsaved edit is open that is not
                what the screen shows, and the post-run navigation would drop
                the buffer too. Locked until saved or cancelled (RU-15 #8). */}
            <button
              type="button"
              className={primaryButton}
              disabled={busy || executionBlocked || !invocation.ok || dirty}
              onClick={() => invocation.ok && void run({ scriptName: script.name, ...args })}
              title={dirty ? t('runnerHub.library.saveBeforeRun') : undefined}
            >
              <Play className="w-4 h-4" aria-hidden="true" />
              {pending === 'run' ? t('runnerHub.launch.starting') : t('runnerHub.launch.run')}
            </button>
            <button
              type="button"
              className={secondaryButton}
              disabled={busy || executionBlocked || !invocation.ok || dirty}
              onClick={async () => {
                const result = await dryRun({ scriptName: script.name, ...args });
                if (result) onDryRun(script.name, result);
              }}
              title={dirty ? t('runnerHub.library.saveBeforeRun') : t('runnerHub.launch.dryRunHint')}
            >
              <FlaskConical className="w-4 h-4" aria-hidden="true" />
              {pending === 'dryRun' ? t('runnerHub.launch.dryRunning') : t('runnerHub.launch.dryRun')}
            </button>
            <button type="button" className={secondaryButton} disabled={sourceBusy} onClick={() => void toggleSource()} aria-expanded={view !== null}>
              {view !== null ? <EyeOff className="w-4 h-4" aria-hidden="true" /> : <Eye className="w-4 h-4" aria-hidden="true" />}
              <span>{view !== null ? t('runnerHub.launch.hideSource') : t('runnerHub.launch.viewSource')}</span>
            </button>
          </div>
          {/* Why Run is off, on screen — a tooltip never reaches a phone. */}
          {dirty && (
            <p className="text-xs text-amber-700 dark:text-amber-300" role="status" data-testid="runner-save-before-run">
              {t('runnerHub.library.saveBeforeRun')}
            </p>
          )}
          {view !== null && (
            <div className="space-y-2" data-testid="runner-script-source">
              {editing ? (
                <>
                  <HammocScriptEditor value={draft} onChange={setDraft} aria-label={t('runnerHub.launch.editorLabel')} />
                  {conflict?.kind === 'stale' && (
                    <div role="alert" className="rounded border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-900/20 p-2 space-y-2 text-sm" data-testid="runner-script-stale">
                      <p className="text-amber-800 dark:text-amber-200">{t('runnerHub.library.staleMessage', { name: script.name })}</p>
                      <div className="flex gap-2 flex-wrap">
                        <button type="button" className={secondaryButton} disabled={saving || sourceBusy} onClick={() => void reloadLatest()}>
                          {t('runnerHub.library.reloadLatest')}
                        </button>
                        <button type="button" className={primaryButton} disabled={saving} onClick={() => void save(conflict.current)}>
                          {t('runnerHub.library.overwrite')}
                        </button>
                      </div>
                    </div>
                  )}
                  {conflict?.kind === 'missing' && (
                    <div role="alert" className="rounded border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-900/20 p-2 space-y-2 text-sm" data-testid="runner-script-missing">
                      <p className="text-amber-800 dark:text-amber-200">{t('runnerHub.library.missingMessage', { name: script.name })}</p>
                      <div className="flex items-end gap-2 flex-wrap">
                        <input
                          className={`${inputClass} font-mono flex-1 min-w-[10rem]`}
                          value={newName}
                          onChange={(e) => setNewName(e.target.value)}
                          placeholder="my-script"
                          aria-label={t('runnerHub.launch.saveName')}
                        />
                        <button type="button" className={secondaryButton} disabled={saving || newName.trim() === ''} onClick={() => void saveAsNew()}>
                          <Save className="w-4 h-4" aria-hidden="true" />
                          {t('runnerHub.library.saveAsNew')}
                        </button>
                      </div>
                    </div>
                  )}
                  <div className="flex gap-2 flex-wrap">
                    <button
                      type="button"
                      className={primaryButton}
                      disabled={saving || !dirty || conflict !== null}
                      onClick={() => void save(view)}
                      data-testid="runner-script-save"
                    >
                      <Save className="w-4 h-4" aria-hidden="true" />
                      {t('runnerHub.library.save')}
                    </button>
                    <button type="button" className={secondaryButton} disabled={saving} onClick={() => (dirty ? setConfirmDiscard(true) : endEdit())}>
                      <X className="w-4 h-4" aria-hidden="true" />
                      {t('runnerHub.library.cancel')}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <HammocScriptEditor value={view.source} readOnly aria-label={t('runnerHub.launch.editorLabel')} />
                  {/* Managing the file lives with the file: edit and delete sit
                      under the shown source, not in the run row. */}
                  <div className="flex items-center gap-2">
                    <button type="button" className={secondaryButton} disabled={sourceBusy} onClick={() => void startEdit()} data-testid="runner-script-edit">
                      <Pencil className="w-4 h-4" aria-hidden="true" />
                      {t('runnerHub.library.edit')}
                    </button>
                    <button
                      type="button"
                      className={`${buttonBase} ml-auto text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20`}
                      onClick={() => setConfirmDelete(true)}
                      data-testid="runner-script-delete"
                    >
                      <Trash2 className="w-4 h-4" aria-hidden="true" />
                      {t('runnerHub.launch.delete')}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      ) : (
        <p className="text-xs text-gray-500 dark:text-gray-400">{t('runnerHub.launch.selectScript')}</p>
      )}

      <ConfirmModal
        isOpen={confirmDiscard || pendingSelect !== null}
        title={t('runnerHub.library.discardTitle')}
        message={t('runnerHub.library.discardMessage')}
        confirmText={t('runnerHub.library.discard')}
        variant="danger"
        onConfirm={() => {
          setConfirmDiscard(false);
          endEdit();
          if (pendingHide) setView(null); // carry out the "hide source" the discard was asked for
          setPendingHide(false);
          if (pendingSelect !== null) setSelected(pendingSelect);
          setPendingSelect(null);
        }}
        onCancel={() => {
          setConfirmDiscard(false);
          setPendingHide(false);
          setPendingSelect(null);
        }}
      />
      <ConfirmModal
        isOpen={confirmDelete}
        title={t('runnerHub.launch.deleteConfirmTitle')}
        message={t('runnerHub.launch.deleteConfirmMessage', { name: script?.name ?? '' })}
        confirmText={t('runnerHub.launch.delete')}
        variant="danger"
        onConfirm={() => void remove()}
        onCancel={() => setConfirmDelete(false)}
      >
        {affected.length > 0 && (
          <div className="text-sm text-gray-700 dark:text-gray-200 space-y-1" data-testid="runner-delete-affected">
            <p>{t('runnerHub.launch.deleteAffected', { count: affected.length })}</p>
            <ul className="list-disc pl-5 text-xs">
              {affected.map((row) => (
                <li key={row.instanceId}>{row.displayName}</li>
              ))}
            </ul>
          </div>
        )}
      </ConfirmModal>
      {runLevelDialog}
    </div>
  );
}

function AdHocSource({
  projectSlug,
  storyCatalogEnabled,
  scripts,
  executionBlocked,
  onDryRun,
  onScriptsChanged,
  draft,
  onDraftChange,
}: Props & { draft: RunnerAdHocDraft; onDraftChange: Dispatch<SetStateAction<RunnerAdHocDraft>> }) {
  const { t } = useTranslation('common');
  const { source, argsText, saveName } = draft;
  // Functional updates — a render-time snapshot copy could drop a field
  // changed between renders.
  const setSource = (value: string) => onDraftChange((prev) => ({ ...prev, source: value }));
  const setArgsText = (value: string) => onDraftChange((prev) => ({ ...prev, argsText: value }));
  const setSaveName = (value: string) => onDraftChange((prev) => ({ ...prev, saveName: value }));
  const { busy, pending, run, dryRun, dialog: runLevelDialog } = useLaunch(projectSlug);
  // 2회차 #6: the launcher's Generate replaced a NON-EMPTY draft wholesale
  // with no confirmation — the very draft round 1 moved into the store so it
  // would never be lost without asking. Confirm before replacing.
  const [pendingGenerated, setPendingGenerated] = useState<string | null>(null);
  const onGenerate = (code: string) => {
    if (source.trim() !== '' && source !== code) setPendingGenerated(code);
    else setSource(code);
  };

  let args: unknown;
  let argsError: string | null = null;
  if (argsText.trim() !== '') {
    try {
      args = JSON.parse(argsText);
      // Story 54.5 (SM Decision 10): api.args is a JSON object on every path.
      if (typeof args !== 'object' || args === null || Array.isArray(args)) argsError = t('runnerHub.launch.argsNotObject');
    } catch (err) {
      argsError = t('runnerHub.launch.argsJsonInvalid', { error: (err as Error).message });
    }
  }
  const hasSource = source.trim() !== '';
  const input: RunnerLaunchInput = { source, ...(args !== undefined ? { args } : {}) };

  const [saving, setSaving] = useState(false);
  const saveAs = async () => {
    setSaving(true);
    try {
      await scriptRunnerApi.createScript(projectSlug, saveName.trim(), source);
      toast.success(t('runnerHub.launch.saved', { name: saveName.trim() }));
      // The draft lives in the store, which a project switch during the
      // round trip handed to the next project (RU-15.2 v2 #2) — not ours.
      if (useScriptRunnerStore.getState().projectSlug !== projectSlug) return;
      setSaveName('');
      onScriptsChanged();
    } catch (err) {
      toastRunnerError(err, t);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3">
      {/* Story 55.2 (AC4): the story launcher generates batch driver code into
          THIS editor — it never runs anything itself. */}
      {storyCatalogEnabled && (
        <StoryRunLauncher key={projectSlug} projectSlug={projectSlug} scripts={scripts} onGenerate={onGenerate} />
      )}
      <div data-testid="runner-adhoc-editor">
        <HammocScriptEditor value={source} onChange={setSource} aria-label={t('runnerHub.launch.editorLabel')} />
      </div>
      <div className="space-y-1">
        <label className="block text-xs font-medium text-gray-700 dark:text-gray-300" htmlFor="runner-adhoc-args">
          {t('runnerHub.launch.argsJson')}
        </label>
        <textarea
          id="runner-adhoc-args"
          className={`${inputClass} font-mono`}
          rows={2}
          value={argsText}
          onChange={(e) => setArgsText(e.target.value)}
        />
        {argsError && <p className="text-xs text-red-600 dark:text-red-400" role="alert">{argsError}</p>}
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <button
          type="button"
          className={primaryButton}
          disabled={busy || executionBlocked || !hasSource || argsError !== null}
          onClick={() => void run(input)}
        >
          <Play className="w-4 h-4" aria-hidden="true" />
          {pending === 'run' ? t('runnerHub.launch.starting') : t('runnerHub.launch.run')}
        </button>
        <button
          type="button"
          className={secondaryButton}
          disabled={busy || executionBlocked || !hasSource || argsError !== null}
          onClick={async () => {
            const result = await dryRun(input);
            if (result) onDryRun(t('runnerHub.launch.adHocTab'), result);
          }}
          title={t('runnerHub.launch.dryRunHint')}
        >
          <FlaskConical className="w-4 h-4" aria-hidden="true" />
          {pending === 'dryRun' ? t('runnerHub.launch.dryRunning') : t('runnerHub.launch.dryRun')}
        </button>
      </div>
      <div className="space-y-1 border-t border-gray-200 dark:border-surface-line pt-3">
        <label className="block text-xs font-medium text-gray-700 dark:text-gray-300" htmlFor="runner-save-name">
          {t('runnerHub.launch.saveName')}
        </label>
        <div className="flex items-center gap-2 flex-wrap">
          <input
            id="runner-save-name"
            className={`${inputClass} font-mono flex-1 min-w-[10rem] w-auto`}
            value={saveName}
            onChange={(e) => setSaveName(e.target.value)}
            placeholder="my-script"
            aria-describedby="runner-save-name-hint"
          />
          <button type="button" className={secondaryButton} disabled={saving || !hasSource || saveName.trim() === ''} onClick={() => void saveAs()}>
            <Save className="w-4 h-4" aria-hidden="true" />
            {saving ? t('runnerHub.launch.saving') : t('runnerHub.launch.saveAs')}
          </button>
        </div>
        <p id="runner-save-name-hint" className="text-xs text-gray-500 dark:text-gray-400">
          {t('runnerHub.launch.saveNameHint')}
        </p>
      </div>
      <ConfirmModal
        isOpen={pendingGenerated !== null}
        title={t('runnerHub.launch.replaceDraftTitle')}
        message={t('runnerHub.launch.replaceDraftMessage')}
        confirmText={t('runnerHub.launch.replaceDraft')}
        variant="danger"
        onConfirm={() => {
          if (pendingGenerated !== null) setSource(pendingGenerated);
          setPendingGenerated(null);
        }}
        onCancel={() => setPendingGenerated(null)}
      />
      {runLevelDialog}
    </div>
  );
}
