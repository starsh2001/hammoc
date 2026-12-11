/**
 * Story 28.5: Directory-level slash-command copy dialog.
 *
 * Resolves bulk-copy conflicts with three strategies (overwrite-all / skip-all
 * / per-file). The per-file mode lists each conflicting target so the user can
 * choose individually.
 *
 * The conflicts are not known when the dialog opens: the first Continue asks the
 * server per file with no decisions, which copies at once when nothing at the
 * target is taken and otherwise answers with the taken files. Only then do the
 * strategies appear, defaulting to the per-file list (RU-11.1.1 v2 #11).
 *
 * A per-file rename follows the same path rules as the single-copy rename: its `.md`
 * is added once, and a refused path shows its reason under the field with "Continue"
 * disabled, so the server's schema never has to refuse it (RU-10.1.2 v2 verify29 new-A).
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useOverlayEscape } from '../../../hooks/useOverlayEscape';
import type { HarnessCommandSourceScope } from '@hammoc/shared';
import { COMMAND_PATH_ERROR_KEY, stripMdExtension, validateCommandPath, type CommandPathError } from './commandPathValidation';

interface PerFileDecision {
  decision: 'overwrite' | 'skip' | 'rename';
  renamePath?: string;
}

interface Props {
  sourceDir: string;
  sourceScope: HarnessCommandSourceScope;
  sourcePluginKey?: string;
  targetScope: 'project' | 'user';
  fileCount: number;
  /** Conflicting target relative paths the server reported. Empty → not asked yet. */
  conflicts: string[];
  /** The server found secrets in the batch — the next Continue acknowledges them. */
  secretNotice?: boolean;
  errorMessage?: string;
  onSubmit(
    onConflict: 'overwrite-all' | 'skip-all' | 'per-file',
    perFileChoices?: Record<string, 'overwrite' | 'skip' | 'rename'>,
    perFileRenames?: Record<string, string>,
  ): void;
  onClose(): void;
}

export function CommandDirectoryCopyDialog({
  sourceDir,
  sourceScope,
  sourcePluginKey,
  targetScope,
  fileCount,
  conflicts,
  secretNotice,
  errorMessage,
  onSubmit,
  onClose,
}: Props) {
  const { t } = useTranslation('settings');
  // Escape closes it like Cancel (RU-11.3 v2 #25).
  useOverlayEscape(true, onClose);
  const [strategy, setStrategy] = useState<'overwrite-all' | 'skip-all' | 'per-file'>('per-file');
  const [perFile, setPerFile] = useState<Record<string, PerFileDecision>>({});

  // Scopes in the reader's words, the folder in its own place (RU-11.1.1 v2 #27).
  const sourceScopeLabel = sourceScope === 'plugin'
    ? t('harness.command.scopeBadge.pluginWithKey', { key: sourcePluginKey })
    : t(`harness.command.scopeBadge.${sourceScope}`);
  const targetScopeLabel = t(`harness.command.scopeBadge.${targetScope}`);

  // Each rename row's path without its `.md`, and why it is refused (if it is).
  const renameStems: Record<string, string> = {};
  const renameErrors: Record<string, CommandPathError> = {};
  for (const path of conflicts) {
    const dec = perFile[path];
    if (dec?.decision !== 'rename') continue;
    const stem = stripMdExtension((dec.renamePath ?? '').trim());
    renameStems[path] = stem;
    const error = validateCommandPath(stem);
    if (error) renameErrors[path] = error;
  }
  const renameRefused = strategy === 'per-file' && Object.keys(renameErrors).length > 0;

  const handleSubmit = () => {
    if (strategy !== 'per-file') {
      onSubmit(strategy);
      return;
    }
    if (renameRefused) return;
    const choices: Record<string, 'overwrite' | 'skip' | 'rename'> = {};
    const renames: Record<string, string> = {};
    // Every listed file gets the decision its row shows (conflicts can arrive after mount).
    for (const path of conflicts) {
      const dec = perFile[path] ?? { decision: 'overwrite' };
      choices[path] = dec.decision;
      if (dec.decision === 'rename') {
        renames[path] = `${renameStems[path]}.md`;
      }
    }
    onSubmit('per-file', choices, renames);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('harness.command.copy.directory.title', { defaultValue: 'Copy entire directory' })}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-lg bg-white dark:bg-gray-900 p-5 shadow-lg flex flex-col gap-4"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
          {t('harness.command.copy.directory.title', { defaultValue: 'Copy entire directory' })}
        </h2>
        <p className="text-sm text-gray-700 dark:text-gray-300">
          {t('harness.command.copy.directory.intro', {
            count: fileCount,
            folder: sourceDir,
            sourceScope: sourceScopeLabel,
            targetScope: targetScopeLabel,
            defaultValue: `Copying ${fileCount} commands in ${sourceDir} from ${sourceScopeLabel} to ${targetScopeLabel}.`,
          })}
        </p>

        {secretNotice && (
          <p role="alert" data-testid="cmd-dir-secret-notice" className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-900/30 px-3 py-2 text-xs text-amber-900 dark:text-amber-100">
            {t('harness.command.copy.directory.secretNotice')}
          </p>
        )}

        {errorMessage && (
          <p role="alert" data-testid="cmd-dir-error" className="rounded-md border border-red-300 bg-red-50 dark:border-red-700 dark:bg-red-900/30 px-3 py-2 text-xs text-red-900 dark:text-red-100">
            {errorMessage}
          </p>
        )}

        {conflicts.length > 0 && (
          <div className="flex flex-col gap-2 text-sm">
            <p className="text-gray-700 dark:text-gray-300">
              {t('harness.command.copy.directory.conflictsIntro')}
            </p>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="radio"
                name="cmd-dir-strategy"
                value="overwrite-all"
                checked={strategy === 'overwrite-all'}
                onChange={() => setStrategy('overwrite-all')}
              />
              <span>{t('harness.command.copy.directory.overwriteAll', { defaultValue: 'Overwrite all conflicts' })}</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="radio"
                name="cmd-dir-strategy"
                value="skip-all"
                checked={strategy === 'skip-all'}
                onChange={() => setStrategy('skip-all')}
              />
              <span>{t('harness.command.copy.directory.skipAll', { defaultValue: 'Skip all conflicts' })}</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="radio"
                name="cmd-dir-strategy"
                value="per-file"
                checked={strategy === 'per-file'}
                onChange={() => setStrategy('per-file')}
              />
              <span>{t('harness.command.copy.directory.perFile', { defaultValue: 'Decide per file' })}</span>
            </label>
          </div>
        )}

        {strategy === 'per-file' && conflicts.length > 0 && (
          <div className="overflow-x-auto rounded border border-gray-200 dark:border-gray-700">
            <table className="w-full text-xs">
              <thead className="bg-gray-50 dark:bg-gray-800 text-gray-700 dark:text-gray-200">
                <tr>
                  <th className="px-2 py-1 text-left">
                    {t('harness.command.copy.directory.perFileTable.file', { defaultValue: 'File' })}
                  </th>
                  <th className="px-2 py-1 text-left">
                    {t('harness.command.copy.directory.perFileTable.decision', { defaultValue: 'Decision' })}
                  </th>
                </tr>
              </thead>
              <tbody>
                {conflicts.map((path) => (
                  <tr key={path} className="border-t border-gray-200 dark:border-gray-700">
                    <td className="px-2 py-1 font-mono text-gray-800 dark:text-gray-100 break-all">{path}</td>
                    <td className="px-2 py-1">
                      <select
                        aria-label={t('harness.command.copy.directory.decisionAria', { path })}
                        data-testid={`decision-${path}`}
                        value={perFile[path]?.decision ?? 'overwrite'}
                        onChange={(e) => {
                          const next = e.target.value as 'overwrite' | 'skip' | 'rename';
                          setPerFile((prev) => ({
                            ...prev,
                            [path]: { decision: next, renamePath: prev[path]?.renamePath },
                          }));
                        }}
                        className="rounded border border-gray-300 dark:border-gray-700 px-1 py-0.5 bg-white dark:bg-gray-800"
                      >
                        <option value="overwrite">{t('harness.command.copy.conflict.overwrite', { defaultValue: 'Overwrite' })}</option>
                        <option value="skip">{t('harness.command.copy.conflict.skip', { defaultValue: 'Skip' })}</option>
                        <option value="rename">{t('harness.command.copy.conflict.rename', { defaultValue: 'Rename and add' })}</option>
                      </select>
                      {perFile[path]?.decision === 'rename' && (
                        <input
                          type="text"
                          aria-label={t('harness.command.copy.directory.renamePathAria', { path })}
                          data-testid={`rename-path-${path}`}
                          placeholder={t('harness.command.copy.directory.renamePlaceholder', {
                            defaultValue: 'new/relative/path.md',
                          })}
                          value={perFile[path]?.renamePath ?? ''}
                          aria-invalid={renameErrors[path] ? 'true' : 'false'}
                          onChange={(e) => {
                            const next = e.target.value;
                            setPerFile((prev) => ({
                              ...prev,
                              [path]: { decision: 'rename', renamePath: next },
                            }));
                          }}
                          className="ml-2 rounded border border-gray-300 dark:border-gray-700 px-1 py-0.5 text-xs bg-white dark:bg-gray-800"
                        />
                      )}
                      {renameErrors[path] && (
                        <span data-testid={`rename-error-${path}`} className="block mt-1 text-xs text-red-600 dark:text-red-400">
                          {t(`harness.command.create.errors.${COMMAND_PATH_ERROR_KEY[renameErrors[path]]}`, { defaultValue: 'Invalid path.' })}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 text-sm rounded-md text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            {t('harness.command.copy.conflict.cancel', { defaultValue: 'Cancel' })}
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={renameRefused}
            className="px-3 py-1.5 text-sm rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {t('harness.command.copy.conflict.submit', { defaultValue: 'Continue' })}
          </button>
        </div>
      </div>
    </div>
  );
}
