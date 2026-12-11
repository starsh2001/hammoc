/**
 * CodexLoginFlow (Story 41.6)
 *
 * Shared in-app Codex device-auth login flow (the ClaudeLoginFlow precedent), used by
 * the onboarding Codex connect step and Settings › Account. Renders the verification
 * URL (open + copy) and the one-time user code PROMINENTLY — the user must read this
 * code and type it on OpenAI's page (on ANY device; no callback ever reaches this
 * machine). No QR: remote users already hold the Hammoc UI on the device they'll
 * approve from — the link is tappable.
 *
 * Two shapes, picked by the host (RU-06.2 v2 verify9 #22): the default compact shape fits
 * the left-aligned Settings › Account card; `wide` matches the onboarding step around it
 * (full-width ≥44px actions, centered copy — the ClaudeLoginStep shape), so the primary
 * action is not smaller than the step's own "skip"/"continue" buttons.
 */

import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ExternalLink, Copy, Check, RefreshCw, LogIn, AlertCircle } from 'lucide-react';
import type { CodexStatusResponse } from '@hammoc/shared';
import { codexLoginFailureKey, useCodexLogin } from '../hooks/useCodexLogin';

interface Props {
  onComplete?: (status: CodexStatusResponse) => void;
  onError?: (message: string) => void;
  className?: string;
  /** Onboarding shape — full-width ≥44px actions and centered copy. Default: Settings card shape. */
  wide?: boolean;
}

const PRIMARY = 'text-sm font-medium bg-blue-500 hover:bg-blue-600 text-white transition-colors';
const COPY_BORDER =
  'text-gray-700 dark:text-gray-200 border border-gray-300 dark:border-surface-line-strong hover:bg-gray-50 dark:hover:bg-surface-raised transition-colors';

/** Every shape-dependent class lives here, so the two shapes cannot drift apart piecemeal. */
const SHAPES = {
  compact: {
    action: `inline-flex items-center gap-2 px-3 py-2 rounded-md ${PRIMARY}`,
    openLink: `inline-flex items-center gap-1.5 px-3 py-2 rounded-md ${PRIMARY}`,
    copy: `inline-flex items-center gap-1.5 px-2.5 py-2 rounded-md text-xs ${COPY_BORDER}`,
    hint: '',
    row: '',
    code: '',
  },
  wide: {
    action: `w-full min-h-[44px] flex items-center justify-center gap-2 py-3 rounded-lg ${PRIMARY}`,
    openLink: `flex-1 min-h-[44px] inline-flex items-center justify-center gap-2 py-3 rounded-lg ${PRIMARY}`,
    copy: `min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-3 rounded-lg text-sm whitespace-nowrap ${COPY_BORDER}`,
    // Centered copy is line-balanced so its last line never holds a lone word (RU-06.2 v2 verify19 #27).
    hint: 'text-center text-balance',
    row: 'justify-center',
    code: 'text-center text-balance',
  },
} as const;

export function CodexLoginFlow({ onComplete, onError, className, wide = false }: Props) {
  const shape = SHAPES[wide ? 'wide' : 'compact'];
  const { t } = useTranslation('auth');
  const [copied, setCopied] = useState(false);

  const handleComplete = useCallback(
    (status: CodexStatusResponse) => {
      toast.success(t('codexLoginFlow.completeToast'));
      onComplete?.(status);
    },
    [t, onComplete]
  );

  const handleError = useCallback(
    (message: string) => {
      toast.error(t('codexLoginFlow.errorToast'));
      onError?.(message);
    },
    [t, onError]
  );

  const { phase, url, userCode, errorMsg, errorReason, start } = useCodexLogin({
    onComplete: handleComplete,
    onError: handleError,
  });

  const copyUrl = useCallback(async () => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard may be unavailable — the link itself is still tappable */
    }
  }, [url]);

  const phaseLabel = (): string => {
    switch (phase) {
      case 'initializing':
        return t('codexLoginFlow.phase.initializing');
      case 'awaiting-auth':
        return t('codexLoginFlow.phase.awaitingAuth');
      case 'done':
        return t('codexLoginFlow.phase.done');
      default:
        return '';
    }
  };

  return (
    <div className={`space-y-3 ${className ?? ''}`}>
      {phase === 'idle' && (
        <div className="space-y-2">
          <p className={`text-xs text-gray-500 dark:text-gray-400 ${shape.hint}`}>{t('codexLoginFlow.startHint')}</p>
          <button type="button" onClick={start} className={shape.action}>
            <LogIn className="w-4 h-4" />
            {t('codexLoginFlow.startButton')}
          </button>
        </div>
      )}

      {phase !== 'idle' && phase !== 'error' && (
        <div className={`flex items-center gap-2 text-sm text-gray-700 dark:text-gray-200 ${shape.row}`}>
          {phase === 'initializing' && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
          <span>{phaseLabel()}</span>
        </div>
      )}

      {phase === 'awaiting-auth' && url && userCode && (
        <div className="space-y-3">
          <div className="space-y-2">
            <p className={`text-xs text-gray-500 dark:text-gray-400 ${shape.hint}`}>{t('codexLoginFlow.url.hint')}</p>
            <div className="flex items-center gap-2">
              <a
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                className={shape.openLink}
              >
                <ExternalLink className="w-4 h-4 shrink-0" />
                {t('codexLoginFlow.url.open')}
              </a>
              <button
                type="button"
                onClick={copyUrl}
                aria-label={t('codexLoginFlow.url.copy')}
                className={shape.copy}
              >
                {copied ? <Check className="w-3.5 h-3.5 text-green-500" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copied ? t('codexLoginFlow.url.copied') : t('codexLoginFlow.url.copy')}</span>
              </button>
            </div>
          </div>
          <div className={`space-y-1 ${shape.code}`}>
            <p className="text-xs font-medium text-gray-700 dark:text-gray-200">{t('codexLoginFlow.code.label')}</p>
            <div
              data-testid="codex-user-code"
              className="inline-block px-4 py-2 rounded-md bg-gray-100 dark:bg-surface-page
                         border border-gray-300 dark:border-surface-line-strong
                         font-mono text-xl tracking-widest text-gray-900 dark:text-white select-all"
            >
              {userCode}
            </div>
            <p className="text-xs text-gray-500 dark:text-gray-400">{t('codexLoginFlow.code.instruction')}</p>
          </div>
        </div>
      )}

      {phase === 'error' && (
        <div className="space-y-2">
          <div className="flex items-start gap-2 p-3 rounded-md bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800">
            <AlertCircle className="w-4 h-4 mt-0.5 text-red-500 shrink-0" />
            <div className="min-w-0 space-y-1">
              <p className="text-sm text-red-600 dark:text-red-400 break-words">
                {t(codexLoginFailureKey(errorReason))}
              </p>
              {errorMsg && (
                <p className="text-xs text-red-500/80 dark:text-red-400/70 break-words">{errorMsg}</p>
              )}
            </div>
          </div>
          <button type="button" onClick={start} className={shape.action}>
            <RefreshCw className="w-4 h-4" />
            {t('codexLoginFlow.retry')}
          </button>
        </div>
      )}
    </div>
  );
}
