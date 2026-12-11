/**
 * CodexInstallPanel (Story BS-41)
 *
 * The one install surface for the Hammoc-managed Codex copy, shared by the engine selector,
 * the onboarding Codex step and Settings › Account › Codex. Hammoc downloads the pinned Codex
 * version itself, so where the screens used to show `npm install -g @openai/codex` to copy,
 * they now show [Install] → progress → (failure reason + retry). Unsupported platforms get a
 * plain notice instead of a button.
 *
 * Stateless over the caller's useCodexStatus: the caller passes the status and the hook's
 * `install`, and the hook's own polling moves the progress along — so a screen that hosts the
 * panel flips to its login step the moment the copy lands, with no refresh.
 */

import { useTranslation } from 'react-i18next';
import { Download, Loader2, AlertTriangle } from 'lucide-react';
import { isCodexInstallActive } from '@hammoc/shared';
import type { CodexStatusResponse } from '@hammoc/shared';

interface Props {
  status: CodexStatusResponse;
  onInstall: () => void;
  /** Tighter type and spacing for the engine selector's guidance row. */
  compact?: boolean;
  /** Center the panel's sentences — for a host whose own copy is centered (onboarding step, RU-06.2 v2 verify9 #22). */
  centered?: boolean;
}

function megabytes(bytes: number): string {
  return (bytes / 1_000_000).toFixed(1);
}

export function CodexInstallPanel({ status, onInstall, compact = false, centered = false }: Props) {
  const { t } = useTranslation('common');
  const { install } = status;
  // `justify-center` places the icon+sentence rows; `text-center` the plain and wrapped lines;
  // `text-balance` keeps a centered last line from holding a lone word (RU-06.2 v2 verify19 #27).
  const text = `${compact ? 'text-xs' : 'text-sm'}${centered ? ' justify-center text-center text-balance' : ''}`;

  if (!status.platformSupported) {
    return (
      <p className={`${text} text-gray-600 dark:text-gray-300`} data-testid="codex-install-unsupported">
        {t('codexInstall.unsupported')}
      </p>
    );
  }

  if (isCodexInstallActive(install)) {
    const { receivedBytes = 0, totalBytes } = install;
    const percent = totalBytes ? Math.min(100, Math.round((receivedBytes / totalBytes) * 100)) : undefined;
    const label =
      install.phase === 'downloading'
        ? totalBytes
          ? t('codexInstall.downloading', { received: megabytes(receivedBytes), total: megabytes(totalBytes) })
          : t('codexInstall.downloadingUnknownSize', { received: megabytes(receivedBytes) })
        : t(`codexInstall.${install.phase}`);
    return (
      <div className="w-full space-y-1.5" data-testid="codex-install-progress" aria-live="polite">
        <p className={`${text} flex items-center gap-1.5 text-gray-600 dark:text-gray-300`}>
          <Loader2 size={compact ? 12 : 14} className="shrink-0 animate-spin" aria-hidden="true" />
          {label}
        </p>
        <div
          role="progressbar"
          aria-label={t('codexInstall.progressAria')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={install.phase === 'downloading' ? percent : 100}
          className="h-1.5 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-white/10"
        >
          <div
            className={`h-full rounded-full bg-emerald-500 transition-[width] duration-500 ${percent === undefined && install.phase === 'downloading' ? 'animate-pulse' : ''}`}
            style={{ width: `${install.phase === 'downloading' ? (percent ?? 100) : 100}%` }}
          />
        </div>
      </div>
    );
  }

  const failed = install.phase === 'failed';
  return (
    <div className="space-y-2" data-testid="codex-install-panel">
      {failed ? (
        <p
          className={`${text} flex items-start gap-1.5 text-amber-700 dark:text-amber-300`}
          data-testid="codex-install-failed"
          role="alert"
        >
          <AlertTriangle size={compact ? 12 : 14} className="mt-0.5 shrink-0" aria-hidden="true" />
          {t(`codexInstall.failed.${install.reason ?? 'download-failed'}`)}
        </p>
      ) : (
        <p className={`${text} text-gray-600 dark:text-gray-300`}>
          {t('codexInstall.description', { version: status.pinnedVersion })}
        </p>
      )}
      <button
        type="button"
        onClick={onInstall}
        data-testid="codex-install-button"
        className={`inline-flex items-center justify-center gap-1.5 rounded-lg bg-emerald-600 font-medium text-white transition-colors hover:bg-emerald-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-surface-page ${
          compact ? 'px-3 py-1.5 text-xs' : 'min-h-[44px] w-full px-4 py-2.5 text-sm'
        }`}
      >
        <Download size={compact ? 13 : 16} aria-hidden="true" />
        {failed ? t('codexInstall.retry') : t('codexInstall.install')}
      </button>
    </div>
  );
}
