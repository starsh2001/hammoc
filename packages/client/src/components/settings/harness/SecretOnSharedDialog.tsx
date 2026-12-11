/**
 * Story 30.1 (Task 6.3): hard-block dialog shown when the server returns
 * `HARNESS_SECRET_ON_SHARED`. Three actions:
 *
 *   1. Move to local file — re-route the save to a `*.local.<ext>` sibling
 *      (auto-create when missing). Triggered by `onMoveToLocal`.
 *   2. Mark this value as not a secret — single-save opt-out. Triggered by
 *      `onMarkNotSecret`. The opt-out does not persist beyond this attempt.
 *   3. Cancel — return to the editor without saving.
 *
 * Pattern follows `McpSecretConfirmDialog.tsx` for visual consistency, but
 * the semantics differ: this is a HARD block (server enforces) and does not
 * accept simple acknowledgement.
 */

import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { useOverlayEscape } from '../../../hooks/useOverlayEscape';

interface Props {
  /** Path of the file the user attempted to save. Shown in the dialog header. */
  targetPath: string;
  /** i18n key of the body — where the first action really puts the value (RU-11.3 v2 #22). */
  bodyKey: string;
  /** Project file the first action creates — shown as a new-file notice; null when none is made. */
  newFilePath: string | null;
  /** Detected secret locations (line numbers OR dot-paths). */
  secretLocations?: string[];
  /**
   * Story 30.7 (Task C.0): caller-supplied i18n key for the 1st action
   * button. Defaults to `harness.tools.secretOnShared.action.moveToLocal`
   * (the v0.7 label) so any call site that does not opt into the
   * domain-aware label gets the same visual as before. The router/store
   * decides the label — the dialog only does the `t()` lookup.
   *
   * Visual integrity: layout, color, button placement do not change. Only
   * the label text inside the primary button switches.
   */
  actionLabelKey?: string;
  /** i18n key of what the action changes for others — shown as a warning; the action is the consent. */
  consequenceKey?: string;
  onMoveToLocal(): void;
  onMarkNotSecret(): void;
  onCancel(): void;
}

export function SecretOnSharedDialog({
  targetPath,
  bodyKey,
  newFilePath,
  secretLocations,
  actionLabelKey,
  consequenceKey,
  onMoveToLocal,
  onMarkNotSecret,
  onCancel,
}: Props) {
  const { t } = useTranslation('settings');
  // Escape cancels it like × — over an editor, only this top layer closes (RU-11.3 v2 #25).
  useOverlayEscape(true, onCancel);

  return (
    <div
      data-testid="secret-on-shared-dialog"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
      onClick={onCancel}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="secret-on-shared-title"
        className="bg-white dark:bg-surface-raised rounded-2xl shadow-2xl max-w-lg w-full max-h-[85vh] flex flex-col mx-4 ring-1 ring-gray-200 dark:ring-gray-700"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-gray-100 dark:border-surface-line/50">
          <h2
            id="secret-on-shared-title"
            className="text-base font-semibold text-gray-900 dark:text-gray-100"
          >
            {t('harness.tools.secretOnShared.title')}
          </h2>
          <button
            type="button"
            aria-label={t('harness.tools.secretOnShared.action.cancel')}
            onClick={onCancel}
            className="p-1.5 -mr-1.5 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 py-4 space-y-3 text-sm text-gray-700 dark:text-gray-200 overflow-y-auto">
          <p data-testid="secret-on-shared-body">{t(bodyKey)}</p>
          <p className="text-xs font-mono text-gray-500 dark:text-gray-400 break-all">
            {targetPath}
          </p>
          {secretLocations && secretLocations.length > 0 && (
            <ul className="list-disc ml-5 text-xs font-mono">
              {secretLocations.map((loc) => (
                <li key={loc} className="text-amber-700 dark:text-amber-300">
                  {loc}
                </li>
              ))}
            </ul>
          )}
          {newFilePath && (
            <p data-testid="secret-on-shared-new-file" className="text-xs text-gray-600 dark:text-gray-400">
              {t('harness.tools.secretOnShared.autoCreateSiblingNotice', {
                path: newFilePath,
              })}
            </p>
          )}
          {consequenceKey && (
            <p
              data-testid="secret-on-shared-consequence"
              role="alert"
              className="text-xs rounded-md px-3 py-2 bg-amber-50 text-amber-800 ring-1 ring-amber-200 dark:bg-amber-900/30 dark:text-amber-200 dark:ring-amber-800"
            >
              {t(consequenceKey)}
            </p>
          )}
        </div>

        {/* The move label (source-dependent) can be wider than the dialog: it wraps onto its
            own line instead of squeezing the two short labels letter by letter (RU-11.3 v2 #32). */}
        <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-end gap-2 px-5 py-3 border-t border-gray-100 dark:border-surface-line/50">
          <button
            type="button"
            data-testid="secret-on-shared-cancel"
            onClick={onCancel}
            className="shrink-0 whitespace-nowrap px-3 py-1.5 text-sm rounded-md text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            {t('harness.tools.secretOnShared.action.cancel')}
          </button>
          <button
            type="button"
            data-testid="secret-on-shared-mark-not-secret"
            onClick={onMarkNotSecret}
            className="shrink-0 whitespace-nowrap px-3 py-1.5 text-sm rounded-md text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            {t('harness.tools.secretOnShared.action.markNotSecret')}
          </button>
          <button
            type="button"
            data-testid="secret-on-shared-move-to-local"
            onClick={onMoveToLocal}
            className="px-3 py-1.5 text-sm rounded-md bg-blue-600 hover:bg-blue-700 text-white"
          >
            {t(actionLabelKey ?? 'harness.tools.secretOnShared.action.moveToLocal')}
          </button>
        </div>
      </div>
    </div>
  );
}
