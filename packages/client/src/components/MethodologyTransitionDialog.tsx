/**
 * MethodologyTransitionDialog - switch a project's active methodology (Epic 43,
 * Story 43.5).
 *
 * Flow: pick a target (installable methodology, or None = archive only) → the
 * server preview computes the default split (methodology-owned paths → archive,
 * shared docs → keep) → confirm. The submit hands the parent the target, the
 * archive path list, and the install version (fresh install only). Brand labels
 * are reused from `methodologyPresentation` (proper nouns, never i18n'd — SM
 * Decision 5); only UI chrome / `None` is translated.
 *
 * DEFAULT = AUTO (owner ask, 2026-09-08): the dialog opens with a plain summary
 * of what will be tidied into the archive — the checkbox file picker is a
 * COLLAPSED "choose files myself" option, not the front door. A user who cannot
 * tell which file belongs to which methodology should never have to audit a
 * checkbox list just to switch; the default split is already the right answer.
 * The summary always states the CURRENT archive set (not the default one), so
 * customizing and then collapsing cannot hide what the submit will do.
 *
 * Picker/checklist shape borrows from ClaudeMdCopyDialog + DirectoryPickerTree.
 * [Source: docs/stories/43.5.story.md#Task 8]
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X, Folder, FileText, Loader2, AlertCircle } from 'lucide-react';
import type {
  Methodology,
  MethodologyBundle,
  MethodologyTransitionPreview,
} from '@hammoc/shared';
import { projectsApi } from '../services/api/projects';
import { getMethodologyBadge } from '../utils/methodologyPresentation';

/**
 * Whether asking for the same preview again can turn out differently. A 4xx
 * the server answered with its own error code is its considered refusal (the
 * home folder, an invalid target, a project gone) and comes back identical on
 * every retry. Network failures (no HTTP answer), 5xx and answers without the
 * server's error envelope (a proxy page — code UNKNOWN_ERROR) may pass on a
 * retry, as may 401 (after signing in again), 408 and 429. Classifying by this
 * property rather than a list of refusal codes stays right when new ones appear.
 */
function isRetryablePreviewFailure(err: unknown): boolean {
  const { status, code } = (err ?? {}) as { status?: unknown; code?: unknown };
  if (typeof status !== 'number') return true;
  if (status < 400 || status >= 500) return true;
  if (status === 401 || status === 408 || status === 429) return true;
  return typeof code !== 'string' || code === 'UNKNOWN_ERROR';
}

interface Props {
  isOpen: boolean;
  projectSlug: string;
  /** The project's current (from) methodology — excluded from the target list. */
  activeMethodology: Methodology;
  /** Installable methodologies (43.4) — the non-None target options. */
  bundles: MethodologyBundle[];
  onClose: () => void;
  /** Commit: (target, unchecked relative paths to archive, install version?). */
  onConfirm: (target: Methodology, archivePaths: string[], version?: string) => void;
}

/** Label for a target methodology — brand proper noun, or the translated None. */
function useTargetLabel() {
  const { t } = useTranslation('common');
  return (m: Methodology): string =>
    m === 'none' ? t('methodologyTransition.none') : getMethodologyBadge(m)?.label ?? m;
}

export function MethodologyTransitionDialog({
  isOpen,
  projectSlug,
  activeMethodology,
  bundles,
  onClose,
  onConfirm,
}: Props) {
  const { t } = useTranslation('common');
  const targetLabel = useTargetLabel();

  // Target options: installable methodologies minus the active one, then None.
  // When the project has NO active methodology (round-trip return leg), None is
  // excluded — none→none is nothing to do and the server rejects it.
  const targetOptions = useMemo<Methodology[]>(
    () => [
      ...bundles.map((b) => b.methodology).filter((m) => m !== activeMethodology),
      ...(activeMethodology !== 'none' ? (['none'] as Methodology[]) : []),
    ],
    [bundles, activeMethodology],
  );

  const [target, setTarget] = useState<Methodology>('none');
  const [preview, setPreview] = useState<MethodologyTransitionPreview | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  // A failed preview: the reason, and whether retrying could help (only then is
  // the retry button offered — a permanent refusal is shown as its reason alone).
  const [error, setError] = useState<{ message: string; retryable: boolean } | null>(null);
  // Relative paths the user wants to KEEP (checked). Archive set = entries not here.
  const [kept, setKept] = useState<Set<string>>(new Set());
  // Checkbox picker visibility — collapsed by default (auto-tidy is the front door).
  const [showPicker, setShowPicker] = useState(false);
  const [version, setVersion] = useState('');
  // Bumped by the retry button to re-fire the preview fetch for the SAME target
  // (state-identity re-selects don't re-run the effect).
  const [retryTick, setRetryTick] = useState(0);

  // The target the dialog has actually COMMITTED to (open-reset seed or a user
  // pick). The preview effect fetches only when the `target` state has caught up
  // with this — on the open commit the effect still closes over the PREVIOUS
  // session's target, which for a none-active project is the invalid none→none
  // call (a guaranteed 400 the server would log on every open).
  const committedTargetRef = useRef<Methodology | null>(null);

  // Reset to the first available target on the closed→open TRANSITION — gated
  // on the previous open state so a new `targetOptions` reference while the
  // dialog stays open (e.g. a bundles refetch upstream) cannot wipe the user's
  // in-progress target/checkbox choices. Layout effect: the component stays
  // mounted while closed, so a passive effect would let the reopen frame paint
  // the PREVIOUS session's state before the reset lands (one-frame flash).
  //
  // ALSO re-seeds when activeMethodology shifts while the dialog is OPEN (the
  // store's silent re-sync after a failed transition, another device's
  // transition broadcast): the committed target/preview then describe a world
  // that no longer exists — the select renders blank (target dropped from
  // targetOptions when it equals the new active) and a submit would surface
  // only a context-free 400 after the dialog closed.
  const wasOpenRef = useRef(false);
  const activeAtSeedRef = useRef<Methodology | null>(null);
  useLayoutEffect(() => {
    const justOpened = isOpen && !wasOpenRef.current;
    wasOpenRef.current = isOpen;
    const activeChangedWhileOpen =
      isOpen && !justOpened && activeAtSeedRef.current !== activeMethodology;
    if (!justOpened && !activeChangedWhileOpen) return;
    activeAtSeedRef.current = activeMethodology;
    const initialTarget = targetOptions[0] ?? 'none';
    committedTargetRef.current = initialTarget;
    setTarget(initialTarget);
    setPreview(null);
    setError(null);
    setKept(new Set());
    setShowPicker(false);
    // Seed the version for the initial target directly. Resetting to '' and
    // leaving it to the versionOptions effect below breaks on REOPEN with the
    // same target/bundles: the options reference is unchanged, the effect never
    // re-fires, and the select renders blank (value '' with no matching option).
    setVersion(
      initialTarget === 'none'
        ? ''
        : bundles.find((b) => b.methodology === initialTarget)?.versions[0] ?? '',
    );
  }, [isOpen, targetOptions, bundles, activeMethodology]);

  // Initial focus on open — pairs with the Escape handler on the dialog (both
  // need focus to live inside the dialog to work keyboard-only).
  const targetSelectRef = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (!isOpen) return;
    const timer = setTimeout(() => targetSelectRef.current?.focus(), 100);
    return () => clearTimeout(timer);
  }, [isOpen]);

  // Fetch the preview for the chosen target; seed the keep-set from defaults.
  // The preview describes the move FROM the active methodology, so an active
  // change while open re-fetches too — the re-seed above clears the preview, and
  // when the first target is unchanged `target` alone would never re-fire this.
  useEffect(() => {
    if (!isOpen) return;
    if (target !== committedTargetRef.current) return; // state not caught up yet
    let cancelled = false;
    setIsLoading(true);
    setError(null);
    setPreview(null);
    projectsApi
      .methodologyTransitionPreview(projectSlug, target)
      .then((res) => {
        if (cancelled) return;
        setPreview(res);
        setKept(
          new Set(res.entries.filter((e) => e.defaultAction === 'keep').map((e) => e.relativePath)),
        );
      })
      .catch((err) => {
        if (cancelled) return;
        setError({
          message: err instanceof Error ? err.message : String(err),
          retryable: isRetryablePreviewFailure(err),
        });
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, projectSlug, target, activeMethodology, retryTick]);

  // Version options for a fresh install (target not in archive, not None).
  const versionOptions = useMemo(
    () => (target === 'none' ? [] : bundles.find((b) => b.methodology === target)?.versions ?? []),
    [bundles, target],
  );
  // On a TARGET switch always reset to the newest version — a previous target's
  // pick must not leak across methodologies that happen to share a version
  // string. On a mere upstream `bundles` refetch (same target, new references)
  // PRESERVE a still-valid user pick, same protection the open-transition guard
  // above gives target/checkboxes.
  const prevVersionTargetRef = useRef(target);
  useEffect(() => {
    const targetChanged = prevVersionTargetRef.current !== target;
    prevVersionTargetRef.current = target;
    setVersion((v) =>
      !targetChanged && v && versionOptions.includes(v) ? v : versionOptions[0] ?? '',
    );
  }, [versionOptions, target]);

  // Effective archive set (Epic 43 review 4R): an entry beneath a listed
  // ANCESTOR that is set to archive moves WITH the ancestor — the server
  // processes moves ancestor-first and the subtree goes along — so its own
  // "Keep" checkbox cannot hold it back. Deriving the effective set here keeps
  // the row labels, the confirm count, and the submitted payload all telling
  // the same story instead of promising a keep the backend cannot honor.
  const effectiveArchived = useMemo(() => {
    const out = new Set<string>();
    if (!preview) return out;
    const unchecked = new Set(
      preview.entries.map((e) => e.relativePath).filter((rel) => !kept.has(rel)),
    );
    for (const e of preview.entries) {
      const rel = e.relativePath;
      const forcedByAncestor = preview.entries.some(
        (a) =>
          a.relativePath !== rel &&
          rel.startsWith(a.relativePath + '/') &&
          unchecked.has(a.relativePath),
      );
      if (unchecked.has(rel) || forcedByAncestor) out.add(rel);
    }
    return out;
  }, [preview, kept]);

  const archivePaths = useMemo(() => Array.from(effectiveArchived), [effectiveArchived]);

  if (!isOpen) return null;

  const toggleKeep = (relativePath: string) => {
    setKept((prev) => {
      const next = new Set(prev);
      if (next.has(relativePath)) next.delete(relativePath);
      else next.add(relativePath);
      return next;
    });
  };

  const showFreshInstall = target !== 'none' && preview !== null && !preview.targetInArchive;

  const handleSubmit = () => {
    if (!preview) return;
    // The preview (and the archive set derived from it) must belong to the
    // CURRENT target — in the one-frame window right after a target switch the
    // previous preview is still mounted and the button enabled.
    if (preview.targetMethodology !== target) return;
    onConfirm(target, archivePaths, showFreshInstall ? version || undefined : undefined);
    onClose();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      data-testid="methodology-transition-dialog"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div
        className="w-full max-w-lg max-h-[85vh] overflow-y-auto rounded-lg bg-white dark:bg-gray-900 p-5 shadow-lg flex flex-col gap-4"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
            {t('methodologyTransition.dialogTitle')}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('button.cancel')}
            className="p-1 text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100"
          >
            <X className="w-4 h-4" />
          </button>
        </header>

        {/* Target selector */}
        <div className="flex items-center gap-2">
          <label
            htmlFor="transition-target-select"
            className="text-sm text-gray-700 dark:text-gray-200 whitespace-nowrap"
          >
            {t('methodologyTransition.targetLabel')}
          </label>
          <select
            id="transition-target-select"
            ref={targetSelectRef}
            value={target}
            onChange={(e) => {
              const next = e.target.value as Methodology;
              committedTargetRef.current = next;
              setTarget(next);
            }}
            className="flex-1 min-h-[44px] px-2 py-1.5 text-sm rounded-md border border-gray-300 dark:border-surface-line-strong bg-white dark:bg-surface-subtle text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            {targetOptions.map((m) => (
              <option key={m} value={m}>
                {targetLabel(m)}
              </option>
            ))}
          </select>
        </div>

        {/* Loading / error */}
        {isLoading && (
          <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-300 py-2">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>{t('methodologyTransition.loading')}</span>
          </div>
        )}
        {error && !isLoading && (
          <div className="flex items-center gap-1.5 text-xs text-red-600 dark:text-red-400" role="alert">
            <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />
            <span className="min-w-0">{error.message}</span>
            {/* Without an explicit retry the dialog dead-ends on a transient
                failure: re-selecting the SAME target (often the only option) is
                a state no-op and never re-fires the preview effect. A permanent
                refusal gets no button — retrying cannot change it, and an active
                methodology change re-fetches the preview by itself. */}
            {error.retryable && (
            <button
              type="button"
              data-testid="transition-preview-retry"
              onClick={() => setRetryTick((n) => n + 1)}
              className="underline text-blue-600 dark:text-blue-400 hover:text-blue-700 flex-shrink-0"
            >
              {t('button.retry')}
            </button>
            )}
          </div>
        )}

        {preview && !isLoading && (
          <>
            {/* Restore vs fresh install hint */}
            {target !== 'none' && (
              <div
                data-testid="transition-target-hint"
                className="rounded-md border border-blue-200 bg-blue-50 dark:border-blue-800 dark:bg-blue-900/20 px-3 py-2 text-xs text-blue-900 dark:text-blue-100"
              >
                {preview.targetInArchive
                  ? t('methodologyTransition.willRestore')
                  : t('methodologyTransition.willInstall')}
              </div>
            )}

            {/* Version select (fresh install only) */}
            {showFreshInstall && versionOptions.length > 0 && (
              <div className="flex items-center gap-2">
                <label
                  htmlFor="transition-version-select"
                  className="text-sm text-gray-700 dark:text-gray-200 whitespace-nowrap w-16"
                >
                  {t('methodologyTransition.version')}
                </label>
                <select
                  id="transition-version-select"
                  value={version}
                  onChange={(e) => setVersion(e.target.value)}
                  className="flex-1 min-h-[44px] px-2 py-1.5 text-sm rounded-md border border-gray-300 dark:border-surface-line-strong bg-white dark:bg-surface-subtle text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                >
                  {versionOptions.map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Archive plan — only when something can be archived. A none-active
                project (return leg: restore/fresh-install) owns nothing, so
                unchecking would be a silent no-op; hide the block instead of lying.

                Default face = AUTO SUMMARY: what moves (the current archive set,
                so a customized-then-collapsed state stays honest) and nothing
                else. The checkbox picker is the collapsed customization. */}
            {preview.activeMethodology !== 'none' && !showPicker && (
              <div className="flex flex-col gap-1.5" data-testid="transition-auto-summary">
                {archivePaths.length > 0 ? (
                  <>
                    <p className="text-xs text-gray-700 dark:text-gray-300">
                      {t('methodologyTransition.autoSummary', { count: archivePaths.length })}
                    </p>
                    <ul className="rounded border border-gray-200 dark:border-gray-700 divide-y divide-gray-100 dark:divide-gray-800 max-h-40 overflow-y-auto">
                      {archivePaths.slice(0, 5).map((rel) => (
                        <li
                          key={rel}
                          className="flex items-center gap-2 px-3 py-1.5 font-mono text-xs text-gray-700 dark:text-gray-300"
                        >
                          <Folder className="w-3.5 h-3.5 text-amber-500 flex-shrink-0" aria-hidden="true" />
                          <span className="truncate">{rel}</span>
                        </li>
                      ))}
                      {archivePaths.length > 5 && (
                        <li className="px-3 py-1.5 text-xs text-gray-500 dark:text-gray-400">
                          {t('methodologyTransition.autoSummaryMore', {
                            count: archivePaths.length - 5,
                          })}
                        </li>
                      )}
                    </ul>
                  </>
                ) : (
                  <p className="text-xs text-gray-700 dark:text-gray-300">
                    {t('methodologyTransition.autoSummaryNone')}
                  </p>
                )}
                <button
                  type="button"
                  data-testid="transition-customize-toggle"
                  onClick={() => setShowPicker(true)}
                  className="self-start text-xs underline text-blue-600 dark:text-blue-400 hover:text-blue-700"
                >
                  {t('methodologyTransition.customizeToggle')}
                </button>
              </div>
            )}

            {preview.activeMethodology !== 'none' && showPicker && (
            <>
            <div className="flex flex-col gap-1.5">
              <p className="text-xs text-gray-700 dark:text-gray-300">
                {t('methodologyTransition.pickerInstruction')}
              </p>
              <ul
                data-testid="transition-entry-list"
                className="rounded border border-gray-200 dark:border-gray-700 divide-y divide-gray-100 dark:divide-gray-800 max-h-64 overflow-y-auto"
              >
                {preview.entries.map((entry) => {
                  const isKept = kept.has(entry.relativePath);
                  const willArchive = effectiveArchived.has(entry.relativePath);
                  // Kept by its own checkbox, but an archived ancestor carries it.
                  const forced = willArchive && isKept;
                  return (
                    <li
                      key={entry.relativePath}
                      data-testid={`transition-entry-${entry.relativePath}`}
                      data-action={willArchive ? 'archive' : 'keep'}
                      title={forced ? t('methodologyTransition.forcedByAncestor') : undefined}
                      className="flex items-center gap-2 px-3 py-2 min-h-[44px]"
                    >
                      <input
                        type="checkbox"
                        checked={isKept && !forced}
                        disabled={forced}
                        onChange={() => toggleKeep(entry.relativePath)}
                        aria-label={entry.relativePath}
                        className="flex-shrink-0"
                      />
                      {entry.isDirectory ? (
                        <Folder className="w-4 h-4 text-blue-500 dark:text-blue-400 flex-shrink-0" aria-hidden="true" />
                      ) : (
                        <FileText className="w-4 h-4 text-gray-400 flex-shrink-0" aria-hidden="true" />
                      )}
                      <span className="flex-1 min-w-0 font-mono text-xs text-gray-900 dark:text-gray-100 truncate">
                        {entry.relativePath}
                      </span>
                      {forced && (
                        <span className="flex-shrink-0 text-[10px] text-gray-500 dark:text-gray-400">
                          {t('methodologyTransition.forcedByAncestor')}
                        </span>
                      )}
                      {entry.methodologyOwned && (
                        <span className="flex-shrink-0 inline-flex rounded px-1 py-0.5 text-[10px] font-medium bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200">
                          {t('methodologyTransition.ownedBadge')}
                        </span>
                      )}
                      <span className="flex-shrink-0 text-[10px] uppercase tracking-wider text-gray-500 dark:text-gray-400">
                        {willArchive ? t('methodologyTransition.archiveLabel') : t('methodologyTransition.keepLabel')}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>

            {/* Confirmation summary (archive count) */}
            <p className="text-xs text-amber-700 dark:text-amber-300" data-testid="transition-confirm-message">
              {t('methodologyTransition.confirmMessage', { count: archivePaths.length })}
            </p>
            <button
              type="button"
              data-testid="transition-customize-toggle"
              onClick={() => setShowPicker(false)}
              className="self-start text-xs underline text-blue-600 dark:text-blue-400 hover:text-blue-700"
            >
              {t('methodologyTransition.customizeCollapse')}
            </button>
            </>
            )}
          </>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 min-h-[44px] text-sm rounded-md text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            {t('button.cancel')}
          </button>
          <button
            type="button"
            data-testid="transition-submit"
            onClick={handleSubmit}
            disabled={!preview || isLoading}
            className="px-3 py-1.5 min-h-[44px] text-sm rounded-md text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50"
          >
            {t('methodologyTransition.submit')}
          </button>
        </div>
      </div>
    </div>
  );
}
