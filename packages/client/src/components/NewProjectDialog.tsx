/**
 * NewProjectDialog - Project creation dialog component
 * [Source: Story 3.6 - Task 6]
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { X, FolderPlus, FolderSearch, AlertTriangle, Loader2 } from 'lucide-react';
import type { CreateProjectResponse, Methodology } from '@hammoc/shared';
import { useProjectStore } from '../stores/projectStore';
import { getMethodologyBadge } from '../utils/methodologyPresentation';
import { DirectoryBrowserDialog } from './files/DirectoryBrowserDialog';
import { useServerPathExample } from '../hooks/useServerPathExample';

interface NewProjectDialogProps {
  /** Dialog open state */
  isOpen: boolean;
  /** Close callback */
  onClose: () => void;
  /**
   * Success callback with project slug, isExisting flag, and — when the methodology
   * install failed — its localized reason and stable code (the code decides whether a
   * "reinstall from the card menu" hint is true; RU-13.6 v2 verify30 #40).
   */
  onSuccess: (
    projectSlug: string,
    isExisting: boolean,
    bmadSetupError?: string,
    bmadSetupErrorCode?: CreateProjectResponse['bmadSetupErrorCode'],
  ) => void;
}

export function NewProjectDialog({ isOpen, onClose, onSuccess }: NewProjectDialogProps) {
  const { t } = useTranslation('common');
  const [path, setPath] = useState('');
  // Methodology picker (Story 43.4): 'none' = install nothing. Defaults to the
  // first installable methodology once bundles load (preserves the prior
  // "BMad checked by default" behavior).
  const [selectedMethodology, setSelectedMethodology] = useState<Methodology>('none');
  const [selectedVersion, setSelectedVersion] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  // "Browse" opens a directory tree dialog that fills the path input (AC1) — a
  // secondary input path; typing remains the primary flow.
  const [browserOpen, setBrowserOpen] = useState(false);
  // Auto-select the default methodology only once per open, so the user can
  // still switch to None afterward without it snapping back.
  const didInitMethodologyRef = useRef(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const pathExample = useServerPathExample(isOpen);
  const dialogRef = useRef<HTMLDivElement>(null);
  // Submit-pipeline guard (covers the window BEFORE isCreating turns true):
  // between submit and the validatePath round-trip resolving, no store flag is
  // set, so a second Enter would re-enter the pipeline and double-create, and
  // a cancel would close the dialog while the pending closure goes on to
  // create + navigate anyway. The ref flips synchronously at pipeline entry.
  const submitPipelineRef = useRef(false);
  // Live mirror of isOpen for the async pipeline: after an await, the dialog
  // may have been cancelled — the closure must re-check before creating.
  const isOpenRef = useRef(isOpen);
  useEffect(() => {
    isOpenRef.current = isOpen;
  }, [isOpen]);
  // Open-generation counter: a cancel followed by a quick reopen flips
  // isOpenRef back to true, which alone would let the PREVIOUS open's pending
  // pipeline resume with its stale captured path. Each close bumps the
  // generation; a pipeline only proceeds within the generation it started in.
  const openGenerationRef = useRef(0);

  const {
    isCreating,
    createError,
    pathValidation,
    pathValidationFailed,
    isValidating,
    createProject,
    validatePath,
    clearCreateError,
    clearPathValidation,
    abortCreation,
    methodologyBundles,
    isFetchingBundles,
    bundlesError,
    fetchMethodologyBundles,
  } = useProjectStore();

  // Fetch installable methodologies on open
  useEffect(() => {
    if (isOpen) {
      fetchMethodologyBundles();
      // Small delay to ensure dialog is rendered
      setTimeout(() => inputRef.current?.focus(), 100);
    }
  }, [isOpen, fetchMethodologyBundles]);

  // Default to the first installable methodology once bundles load. Gated on
  // the open-refetch being FINISHED: the store still holds the page-mount
  // snapshot in the same commit the dialog opens, and locking the default in
  // from it could pin a methodology/version the fresh list no longer carries
  // (submit would then fail the server's version-membership guard). The gate
  // reads the LIVE store flag — the fetch effect above runs first in the same
  // commit, but this effect's render closure still sees the pre-fetch `false`.
  useEffect(() => {
    if (
      isOpen &&
      !didInitMethodologyRef.current &&
      !useProjectStore.getState().isFetchingBundles &&
      methodologyBundles.length > 0
    ) {
      didInitMethodologyRef.current = true;
      const first = methodologyBundles[0];
      setSelectedMethodology(first.methodology);
      setSelectedVersion(first.versions[0] ?? '');
    }
  }, [isOpen, isFetchingBundles, methodologyBundles]);

  // Reset state on close
  useEffect(() => {
    if (!isOpen) {
      openGenerationRef.current++;
      setPath('');
      setSelectedMethodology('none');
      setSelectedVersion('');
      setLocalError(null);
      setBrowserOpen(false);
      didInitMethodologyRef.current = false;
      clearCreateError();
      clearPathValidation();
    }
  }, [isOpen, clearCreateError, clearPathValidation]);

  // A create error is the verdict on the request that failed (path + methodology
  // + version). Every input that changes the request drops it, the same way a
  // path edit drops the path's own verdicts — otherwise the failed request's
  // message keeps showing over (and hiding) the new request's state.
  // [Source: RU-04.2.2 v2 verify20 new-A]

  // Switch methodology: reset the version to the new methodology's latest, and
  // clear it when None is chosen.
  const handleMethodologyChange = useCallback(
    (m: Methodology) => {
      clearCreateError();
      setSelectedMethodology(m);
      if (m === 'none') {
        setSelectedVersion('');
      } else {
        const bundle = methodologyBundles.find((b) => b.methodology === m);
        setSelectedVersion(bundle?.versions[0] ?? '');
      }
    },
    [methodologyBundles, clearCreateError],
  );

  const handleVersionChange = useCallback(
    (v: string) => {
      clearCreateError();
      setSelectedVersion(v);
    },
    [clearCreateError],
  );

  // Debounced validation timer — fires after the user stops typing so the
  // existing-project warning appears in real time instead of only on blur.
  const validateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handlePathChange = useCallback(
    (value: string) => {
      setPath(value);
      setLocalError(null);
      clearCreateError();
      clearPathValidation();

      if (validateTimerRef.current) clearTimeout(validateTimerRef.current);
      const trimmed = value.trim();
      if (!trimmed) return;
      validateTimerRef.current = setTimeout(() => {
        validatePath(trimmed);
      }, 400);
    },
    [clearCreateError, clearPathValidation, validatePath]
  );

  // Handle path blur - validate immediately (cancel pending debounce). Every
  // edit clears the store's verdict, so a verdict or an in-flight check here
  // already belongs to the current path — asking again is a wasted round-trip.
  // A placeholder left by a request that got no server answer is not a verdict:
  // asking again is the only way out of a transient failure.
  const handlePathBlur = useCallback(async () => {
    if (validateTimerRef.current) {
      clearTimeout(validateTimerRef.current);
      validateTimerRef.current = null;
    }
    const {
      pathValidation: settled,
      pathValidationFailed: failed,
      isValidating: inFlight,
    } = useProjectStore.getState();
    if (path.trim() && (!settled || failed) && !inFlight) {
      await validatePath(path.trim());
    }
  }, [path, validatePath]);

  // Clean up debounce timer on unmount/close
  useEffect(() => {
    return () => {
      if (validateTimerRef.current) {
        clearTimeout(validateTimerRef.current);
        validateTimerRef.current = null;
      }
    };
  }, []);

  // Handle submit
  const handleSubmit = useCallback(async () => {
    // Enter bypasses the footer button's disabled state, so guard here too:
    // no double-submit while a create is in flight, and no submit before the
    // methodology picker has loaded — a pre-init submit would silently create
    // a plain project against the documented "defaults to the first
    // installable methodology" behavior. A FAILED bundles fetch is the same
    // hazard through a different door (picker never initialized, selection
    // stuck at 'none') — the error banner offers a retry instead.
    // The pipeline ref extends the guard to the validate round-trip, which
    // runs BEFORE isCreating turns true (a second Enter there double-created).
    if (submitPipelineRef.current) return;
    if (isCreating || isFetchingBundles || bundlesError) return;

    const trimmedPath = path.trim();

    if (!trimmedPath) {
      setLocalError(t('newProjectDialog.pathRequired'));
      return;
    }

    submitPipelineRef.current = true;
    const generation = openGenerationRef.current;
    try {
      // Validate first if not already validated (a failed request is not a
      // verdict — ask again instead of replaying its error)
      let validation = pathValidation;
      if (!validation || validation.valid === undefined || pathValidationFailed) {
        validation = await validatePath(trimmedPath);
      }

      // The await yielded: the user may have cancelled (Escape / backdrop / X)
      // during the validation round-trip — a dismissed dialog must not go on to
      // create the project and navigate against the cancel. The generation
      // check also stops the pipeline when the dialog was closed AND reopened
      // while the round-trip was in flight.
      if (!isOpenRef.current || openGenerationRef.current !== generation) return;

      if (!validation.valid) {
        setLocalError(validation.error || t('newProjectDialog.pathInvalid'));
        return;
      }

      // Story 48.2: pin the payload from the validation resolved just above,
      // never from the rendered `detected`. Inside the debounce window a path
      // can be edited and submitted before the render pins the detection, and
      // the payload would then carry the stale earlier choice. That alone
      // cannot pollute the directory — the server guard looks at disk markers,
      // not at the request — but it would make the response's
      // `project.methodology` disagree with what the user believes was
      // installed, which is the outer layer this keeps honest.
      const detectedForSubmit = validation.detectedMethodology;
      // The detected value is sent AS IS, not swapped for 'none': 'none' already
      // means "the user explicitly chose to install nothing", and sending the
      // real value is what makes the server guard run on the normal path.
      // The home folder takes no methodology (RU-04.1 v2 verify13 new-A) — pinned
      // from the same validation, so a quick submit inside the debounce window
      // cannot carry the picker's BMad default to the home.
      const homeForSubmit = !detectedForSubmit && validation.isHomeDirectory === true;
      const methodologyForSubmit = detectedForSubmit ?? (homeForSubmit ? 'none' : selectedMethodology);

      // Create project (opts form — Story 43.4)
      const result = await createProject(trimmedPath, {
        methodology: methodologyForSubmit,
        methodologyVersion:
          !detectedForSubmit && methodologyForSubmit !== 'none'
            ? selectedVersion || undefined
            : undefined,
      });

      // Same rule as after the validation await: a create that finishes after
      // the dialog was cancelled (or closed and reopened) must not navigate
      // or close the reopened dialog.
      if (!isOpenRef.current || openGenerationRef.current !== generation) return;

      if (result) {
        onSuccess(result.project.projectSlug, result.isExisting, result.bmadSetupError, result.bmadSetupErrorCode);
        onClose();
      }
    } finally {
      submitPipelineRef.current = false;
    }
  }, [isCreating, isFetchingBundles, bundlesError, path, pathValidation, pathValidationFailed, validatePath, createProject, selectedMethodology, selectedVersion, onSuccess, onClose]);

  // Handle cancel with confirmation if creating
  const handleCancel = useCallback(() => {
    if (isCreating) {
      // Show confirmation if operation is in progress
      if (window.confirm(t('newProjectDialog.cancelCreating'))) {
        abortCreation();
        onClose();
      }
    } else {
      onClose();
    }
  }, [isCreating, onClose, abortCreation]);

  // Handle keyboard
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        handleCancel();
      } else if (e.key === 'Enter' && !e.shiftKey) {
        // Let interactive controls keep their native Enter behavior: on a
        // focused button Enter must ACTIVATE that button (Cancel/Browse/Retry),
        // and on a select it must not hijack option confirmation — the global
        // submit shortcut applies to the text input / dialog body only.
        const tag = (e.target as HTMLElement).tagName;
        if (tag === 'BUTTON' || tag === 'SELECT') return;
        e.preventDefault();
        handleSubmit();
      }
    },
    [handleSubmit, handleCancel]
  );

  // Handle backdrop click
  const handleBackdropClick = useCallback(
    (e: React.MouseEvent) => {
      if (e.target === e.currentTarget) {
        handleCancel();
      }
    },
    [handleCancel]
  );

  if (!isOpen) return null;

  const showExistingWarning = pathValidation?.isProject && pathValidation?.projectSlug;
  // Methodology already applied to the typed directory (Story 48.2). An
  // already-registered project is excluded right here, in this single
  // derivation, so the whole compliance UI (notice + locked picker + hidden
  // version) drops out for it at once: that screen already disables creation,
  // and a picker locked for no visible reason only blurs what is blocking.
  const detected = showExistingWarning ? undefined : pathValidation?.detectedMethodology;
  // Coexisting markers (Story 48.3) — inherits the same already-registered
  // exclusion so the whole compliance UI still switches on that one derivation.
  const detectedAll = showExistingWarning ? undefined : pathValidation?.detectedMethodologies;
  // Effective value, NOT a state write: overwriting `selectedMethodology` would
  // need a second recovery path to restore the user's own choice once the
  // detection disappears (path edited to a clean directory).
  // The user's home takes no methodology (RU-04.1 v2 verify13 new-A): the server
  // refuses it, so the picker shows None, locked, with the reason. A methodology
  // already detected there wins (nothing is installed either way).
  const homeLocked =
    !showExistingWarning && !detected && pathValidation?.isHomeDirectory === true;
  const effectiveMethodology = detected ?? (homeLocked ? 'none' : selectedMethodology);
  const detectedLabel = detected ? (getMethodologyBadge(detected)?.label ?? detected) : '';
  // Show pathValidation.error only when it's not an existing project
  const validationError =
    pathValidation && !pathValidation.valid && !showExistingWarning ? pathValidation.error : null;
  const displayError = localError || createError || validationError;

  // Versions available for the currently selected methodology (Story 43.4).
  const selectedBundleVersions =
    methodologyBundles.find((b) => b.methodology === selectedMethodology)?.versions ?? [];

  return (
    <>
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50"
      onClick={handleBackdropClick}
      role="dialog"
      aria-modal="true"
      aria-labelledby="new-project-title"
    >
      {/* Responsive dialog container */}
      <div
        ref={dialogRef}
        className="w-full bg-white dark:bg-surface-raised shadow-xl
                   rounded-t-2xl max-h-[90vh] overflow-y-auto
                   sm:rounded-lg sm:max-w-md sm:mx-4
                   animate-slide-up sm:animate-none"
        onKeyDown={handleKeyDown}
        tabIndex={-1}
      >
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b border-gray-300 dark:border-surface-line">
          <h2
            id="new-project-title"
            className="text-lg font-semibold text-gray-900 dark:text-white flex items-center gap-2"
          >
            <FolderPlus className="w-5 h-5" aria-hidden="true" />
            {t('newProjectDialog.title')}
          </h2>
          <button
            onClick={handleCancel}
            className="p-2 hover:bg-gray-100 dark:hover:bg-surface-subtle rounded-lg min-w-[44px] min-h-[44px] flex items-center justify-center"
            aria-label={t('newProjectDialog.closeAria')}
          >
            <X className="w-5 h-5 text-gray-500" />
          </button>
        </div>

        {/* Content */}
        <div className="p-4 space-y-4">
          {/* Path Input */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label
                htmlFor="project-path"
                className="block text-sm font-medium text-gray-700 dark:text-gray-200"
              >
                {t('newProjectDialog.pathLabel')}
              </label>
              <button
                type="button"
                onClick={() => setBrowserOpen(true)}
                disabled={isCreating}
                className="flex items-center gap-1 px-2 py-1 text-xs text-blue-600 dark:text-blue-400
                           hover:bg-blue-50 dark:hover:bg-blue-900/20 rounded
                           disabled:opacity-50 disabled:cursor-not-allowed min-h-[44px]"
                aria-label={t('newProjectDialog.browseAria')}
              >
                <FolderSearch className="w-3.5 h-3.5" aria-hidden="true" />
                {t('newProjectDialog.browse')}
              </button>
            </div>
            <input
              ref={inputRef}
              id="project-path"
              type="text"
              value={path}
              onChange={(e) => handlePathChange(e.target.value)}
              onBlur={handlePathBlur}
              placeholder={pathExample}
              className="w-full px-3 py-2 border border-gray-300 dark:border-surface-line-strong rounded-lg
                         bg-white dark:bg-surface-subtle text-gray-900 dark:text-white
                         focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent
                         min-h-[44px]"
              disabled={isCreating}
              aria-describedby={displayError ? 'path-error' : undefined}
              aria-invalid={!!displayError}
            />
            {isValidating && (
              <p className="mt-1 text-sm text-gray-500 flex items-center gap-1">
                <Loader2 className="w-3 h-3 animate-spin" />
                {t('newProjectDialog.pathValidating')}
              </p>
            )}
          </div>

          {/* Existing Project Warning */}
          {showExistingWarning && (
            <div
              className="p-3 bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg"
              role="alert"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle
                  className="w-5 h-5 text-yellow-600 dark:text-yellow-500 flex-shrink-0 mt-0.5"
                  aria-hidden="true"
                />
                <p className="text-sm text-yellow-800 dark:text-yellow-200 flex-1">
                  {t('newProjectDialog.existingProject')}
                </p>
              </div>
            </div>
          )}

          {/* Error Message */}
          {displayError && !showExistingWarning && (
            <p id="path-error" className="text-sm text-red-600 dark:text-red-400" role="alert">
              {displayError}
            </p>
          )}

          {/* Already-applied methodology notice (Story 48.2) — same visual
              pattern as the existing-project warning above, placed next to the
              picker it explains. */}
          {detected && (
            <div
              className="p-3 bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg"
              role="alert"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle
                  className="w-5 h-5 text-yellow-600 dark:text-yellow-500 flex-shrink-0 mt-0.5"
                  aria-hidden="true"
                />
                <div className="flex-1 space-y-1">
                  <p className="text-sm text-yellow-800 dark:text-yellow-200">
                    {t('methodologyPicker.detectedNotice', { methodology: detectedLabel })}
                  </p>
                  {/* Coexisting markers (Story 48.3) — one more line INSIDE the
                      48.2 notice, not a second box and not a second alert region.
                      The clean-up route it names (switch methodology) opens once
                      the directory is registered and has a card of its own. */}
                  {detectedAll && (
                    <p className="text-sm text-yellow-800 dark:text-yellow-200">
                      {t('methodologyPicker.multipleDetectedRegister', {
                        active: detectedLabel,
                        markers: detectedAll
                          .map((m) => getMethodologyBadge(m)?.label ?? m)
                          .join(', '),
                      })}
                    </p>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Home folder notice (RU-04.1 v2 verify13 new-A) — why the picker is
              locked at None. */}
          {homeLocked && (
            <div
              className="p-3 bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg"
              role="alert"
              data-testid="home-directory-notice"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle
                  className="w-5 h-5 text-yellow-600 dark:text-yellow-500 flex-shrink-0 mt-0.5"
                  aria-hidden="true"
                />
                <p className="text-sm text-yellow-800 dark:text-yellow-200 flex-1">
                  {t('methodologyPicker.homeDirectoryNotice')}
                </p>
              </div>
            </div>
          )}

          {/* Methodology Picker + Version Selector (Story 43.4) */}
          <div className="space-y-2">
            <div>
              <label
                htmlFor="methodology-select"
                className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-1"
              >
                {t('methodologyPicker.label')}
              </label>
              {isFetchingBundles ? (
                <p className="text-sm text-gray-500 flex items-center gap-1">
                  <Loader2 className="w-3 h-3 animate-spin" />
                  {t('methodologyPicker.loading')}
                </p>
              ) : bundlesError ? (
                // A failed fetch must not masquerade as "no methodologies exist" —
                // without this, the picker silently offers None only and the
                // documented BMad default quietly disappears.
                <div className="flex items-center gap-2 text-sm text-red-600 dark:text-red-400" role="alert">
                  <span>{t('methodologyPicker.loadError')}</span>
                  <button
                    type="button"
                    onClick={() => fetchMethodologyBundles()}
                    className="underline text-blue-600 dark:text-blue-400 hover:text-blue-700"
                  >
                    {t('button.retry')}
                  </button>
                </div>
              ) : (
                <select
                  id="methodology-select"
                  value={effectiveMethodology}
                  onChange={(e) => handleMethodologyChange(e.target.value as Methodology)}
                  className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-surface-line-strong rounded-lg
                             bg-white dark:bg-surface-subtle text-gray-900 dark:text-white
                             focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent
                             min-h-[44px]"
                  disabled={isCreating || !!detected || homeLocked}
                >
                  <option value="none">{t('methodologyPicker.none')}</option>
                  {methodologyBundles.map((b) => (
                    <option key={b.methodology} value={b.methodology}>
                      {getMethodologyBadge(b.methodology)?.label ?? b.methodology}
                    </option>
                  ))}
                  {/* A detected methodology may have no installable bundle (a
                      hand-made marker, or one whose bundle is absent). Without
                      its own option the locked select would render blank. */}
                  {detected && !methodologyBundles.some((b) => b.methodology === detected) && (
                    <option value={detected}>{detectedLabel}</option>
                  )}
                </select>
              )}
            </div>

            {/* Version Selector — visible when a methodology (not None) is
                selected. Hidden on detection (Story 48.2): nothing gets
                installed, so there is no version to choose. */}
            {!detected && effectiveMethodology !== 'none' && (
              <div>
                <label
                  htmlFor="methodology-version"
                  className="block text-xs text-gray-500 dark:text-gray-300 mb-1"
                >
                  {t('methodologyPicker.version')}
                </label>
                {selectedBundleVersions.length > 0 ? (
                  <select
                    id="methodology-version"
                    value={selectedVersion}
                    onChange={(e) => handleVersionChange(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-surface-line-strong rounded-lg
                               bg-white dark:bg-surface-subtle text-gray-900 dark:text-white
                               focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent
                               min-h-[44px]"
                    disabled={isCreating}
                  >
                    {selectedBundleVersions.map((v) => (
                      <option key={v} value={v}>
                        v{v}
                      </option>
                    ))}
                  </select>
                ) : (
                  <p className="text-xs text-red-500">{t('methodologyPicker.noBundles')}</p>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="flex justify-end gap-2 p-4 border-t border-gray-300 dark:border-surface-line">
          <button
            onClick={handleCancel}
            className="px-4 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle rounded-lg
                       min-h-[44px] min-w-[80px]"
            disabled={isCreating}
          >
            {t('button.cancel')}
          </button>
          {/* Not locked while a path check runs: pressing this button blurs the
              input first, and a check started by that blur would disable the
              button between press and release, swallowing the click. Submit
              awaits the check itself, like the Enter path. */}
          <button
            onClick={handleSubmit}
            disabled={isCreating || isFetchingBundles || !!bundlesError || !path.trim() || !!showExistingWarning}
            className="px-4 py-2 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700
                       disabled:opacity-50 disabled:cursor-not-allowed
                       flex items-center justify-center gap-2
                       min-h-[44px] min-w-[80px]"
          >
            {isCreating && <Loader2 className="w-4 h-4 animate-spin" />}
            <span>{isCreating ? t('button.creating') : t('button.create')}</span>
          </button>
        </div>
      </div>
    </div>

    {/* Directory browser — secondary path picker. Selecting a path flows through
        the existing handlePathChange (set + debounced validatePath), so AC7's
        validation path is reused, not duplicated. The dialog closes itself after
        onSelect, so onClose handles dismissal. */}
    {browserOpen && (
      <DirectoryBrowserDialog
        isOpen={browserOpen}
        onClose={() => setBrowserOpen(false)}
        onSelect={(p) => handlePathChange(p)}
      />
    )}
    </>
  );
}
