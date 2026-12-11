/**
 * Run-level dialog — shown when a person starts a script run in a project whose
 * permission setting would leave the run waiting for approvals. A script run never
 * waits for an approval, so the person picks the level this run works at: Auto or
 * Bypass. Cancel starts nothing.
 */

import { useOverlayEscape } from '../../hooks/useOverlayEscape';
import { useTranslation } from 'react-i18next';
import { ShieldCheck, ShieldAlert, X } from 'lucide-react';
import type { RunnerRunLevel } from '@hammoc/shared';

interface RunnerRunLevelDialogProps {
  /** The project's effective permission mode, as the server reported it. */
  currentMode?: string;
  onPick: (level: RunnerRunLevel) => void;
  onCancel: () => void;
}

/** settings:global.permissionModeLabel keys by permission mode. */
const MODE_LABEL_KEY: Record<string, string> = {
  plan: 'plan',
  default: 'default',
  acceptEdits: 'acceptEdits',
  auto: 'auto',
  bypassPermissions: 'bypass',
};

/** A permission mode's screen name (`ts` = the settings namespace); an unlisted mode as is. */
export function permissionModeLabel(mode: string, ts: (key: string) => string): string {
  // The labels live under `global` (the global settings' mode picker) — a bare
  // `permissionModeLabel.*` key does not exist and would show the key itself.
  return MODE_LABEL_KEY[mode] ? ts(`global.permissionModeLabel.${MODE_LABEL_KEY[mode]}`) : mode;
}

export function RunnerRunLevelDialog({ currentMode, onPick, onCancel }: RunnerRunLevelDialogProps) {
  const { t } = useTranslation('common');
  const { t: ts } = useTranslation('settings');

  useOverlayEscape(true, onCancel);

  const modeLabel = currentMode ? permissionModeLabel(currentMode, ts) : '';

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 backdrop-blur-sm"
      onClick={(e) => e.target === e.currentTarget && onCancel()}
      role="dialog"
      aria-modal="true"
      aria-labelledby="runner-run-level-title"
      data-testid="runner-run-level-dialog"
    >
      <div className="relative w-full max-w-md mx-4 bg-white dark:bg-surface-raised rounded-lg shadow-xl">
        <div className="flex items-center justify-between p-4 border-b border-gray-300 dark:border-surface-line">
          <h2 id="runner-run-level-title" className="text-lg font-semibold text-gray-900 dark:text-gray-100">
            {t('runnerHub.runLevel.title')}
          </h2>
          <button
            type="button"
            onClick={onCancel}
            className="p-1 rounded-lg text-gray-500 hover:text-gray-700 dark:text-gray-300 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle"
            aria-label={t('button.close')}
          >
            <X size={20} />
          </button>
        </div>
        <div className="p-4 space-y-3">
          <p className="text-sm text-gray-700 dark:text-gray-200">
            {t('runnerHub.runLevel.body', { mode: modeLabel })}
          </p>
          <button
            type="button"
            onClick={() => onPick('auto')}
            data-testid="runner-run-level-auto"
            className="w-full text-left flex gap-3 p-3 rounded-lg border border-green-200 dark:border-green-800 bg-green-50 hover:bg-green-100 dark:bg-green-900/20 dark:hover:bg-green-900/40"
          >
            <ShieldCheck className="w-5 h-5 flex-shrink-0 text-green-600 dark:text-green-400" aria-hidden="true" />
            <span>
              <span className="block text-sm font-medium text-gray-900 dark:text-gray-100">{t('runnerHub.runLevel.autoTitle')}</span>
              <span className="block text-xs text-gray-600 dark:text-gray-300">{t('runnerHub.runLevel.autoDesc')}</span>
            </span>
          </button>
          <button
            type="button"
            onClick={() => onPick('bypassPermissions')}
            data-testid="runner-run-level-bypass"
            className="w-full text-left flex gap-3 p-3 rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 hover:bg-amber-100 dark:bg-amber-900/20 dark:hover:bg-amber-900/40"
          >
            <ShieldAlert className="w-5 h-5 flex-shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            <span>
              <span className="block text-sm font-medium text-gray-900 dark:text-gray-100">{t('runnerHub.runLevel.bypassTitle')}</span>
              <span className="block text-xs text-gray-600 dark:text-gray-300">{t('runnerHub.runLevel.bypassDesc')}</span>
            </span>
          </button>
          <p className="text-xs text-gray-500 dark:text-gray-400">{t('runnerHub.runLevel.note')}</p>
        </div>
        <div className="flex justify-end p-4 border-t border-gray-300 dark:border-surface-line">
          <button
            type="button"
            onClick={onCancel}
            className="px-4 py-2 text-sm font-medium rounded-lg text-gray-700 dark:text-gray-200 bg-gray-100 hover:bg-gray-200 dark:bg-surface-subtle dark:hover:bg-surface-line"
          >
            {t('button.cancel')}
          </button>
        </div>
      </div>
    </div>
  );
}
