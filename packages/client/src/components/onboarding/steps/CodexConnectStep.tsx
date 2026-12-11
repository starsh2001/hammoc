/**
 * CodexConnectStep (Story 41.6)
 *
 * Optional onboarding step connecting a ChatGPT account for the Codex engine.
 * Three states off the same availability truth every consumer uses (useCodexStatus):
 * not installed (in-app install of the Hammoc-managed copy — Story BS-41), installed
 * but unauthenticated (in-app device-auth flow), already authenticated (identity +
 * continue). The install lands without a refresh: the hook polls while it runs, and
 * the step moves on to the login state the moment the copy is in place.
 * ALWAYS skippable — codex never gates onboarding completion (AC1).
 */

import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, CheckCircle2, TerminalSquare } from 'lucide-react';
import { useCodexStatus } from '../../../hooks/useCodexStatus';
import { CodexLoginFlow } from '../../CodexLoginFlow';
import { CodexInstallPanel } from '../../CodexInstallPanel';

interface Props {
  onNext: () => void;
  onSkip: () => void;
}

export function CodexConnectStep({ onNext, onSkip }: Props) {
  const { t } = useTranslation('auth');
  const { codexStatus, isLoading, refetch, install } = useCodexStatus();

  const installed = codexStatus?.cliInstalled === true;
  const authenticated = codexStatus?.authenticated === true;

  // The login flow's completion carries a fresh status; refetch flips this step
  // (and every other consumer) to the connected state.
  const handleLoginComplete = useCallback(() => {
    void refetch();
  }, [refetch]);

  return (
    <div className="space-y-6">
      <div className="text-center">
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">
          {t('wizard.codexConnect.title')}
        </h1>
        <p className="mt-2 text-balance text-gray-600 dark:text-gray-300">
          {t('wizard.codexConnect.description')}
        </p>
      </div>

      {isLoading && !codexStatus && (
        <div className="flex items-center justify-center py-6" data-testid="codex-connect-loading">
          <Loader2 className="w-6 h-6 animate-spin text-gray-400" />
        </div>
      )}

      {/* State 1: not installed — in-app install of the Hammoc-managed copy. The shared panel and
          login flow take this step's shape (centered copy, full-width actions) — RU-06.2 v2 verify9 #22. */}
      {codexStatus && !installed && (
        <div className="space-y-3" data-testid="codex-connect-not-installed">
          <p className="text-sm text-balance text-gray-600 dark:text-gray-300 text-center">
            {t('wizard.codexConnect.notInstalled')}
          </p>
          <CodexInstallPanel status={codexStatus} onInstall={() => void install()} centered />
        </div>
      )}

      {/* State 2: installed but not authenticated — in-app device-auth login */}
      {codexStatus && installed && !authenticated && (
        <div data-testid="codex-connect-login">
          <CodexLoginFlow onComplete={handleLoginComplete} wide />
        </div>
      )}

      {/* State 3: already authenticated — connected identity + continue */}
      {codexStatus && installed && authenticated && (
        <div className="space-y-4" data-testid="codex-connect-connected">
          <div className="flex items-start gap-3 p-4 rounded-lg border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-900/20">
            <CheckCircle2 className="w-5 h-5 mt-0.5 text-emerald-500 shrink-0" />
            <div className="min-w-0">
              <p className="text-sm font-medium text-gray-900 dark:text-white">
                {t('wizard.codexConnect.connected')}
              </p>
              {codexStatus.account?.email && (
                <p className="text-xs text-gray-600 dark:text-gray-300 truncate">{codexStatus.account.email}</p>
              )}
              {codexStatus.account?.planType && (
                <span className="inline-flex items-center gap-1 mt-1 px-1.5 py-0.5 rounded text-[10px] font-medium
                                 bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300">
                  <TerminalSquare size={10} aria-hidden="true" />
                  {codexStatus.account.planType}
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={onNext}
            className="w-full flex items-center justify-center py-3 rounded-lg text-sm font-medium
                       bg-blue-500 hover:bg-blue-600 text-white transition-colors min-h-[44px]"
          >
            {t('wizard.codexConnect.continue')}
          </button>
        </div>
      )}

      {/* Skip — always visible in the not-yet-connected states (the step is optional) */}
      {!(codexStatus && installed && authenticated) && (
        <button
          type="button"
          onClick={onSkip}
          className="w-full text-sm text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200
                     transition-colors min-h-[44px]"
        >
          {t('wizard.codexConnect.skip')}
        </button>
      )}
    </div>
  );
}
