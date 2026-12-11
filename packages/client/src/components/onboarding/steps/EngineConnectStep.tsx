/**
 * EngineConnectStep (Story 44.1)
 *
 * Unified "engine connect" hub: Claude and Codex are presented as equal-rank
 * connection cards, each showing its live connected/not-connected state off the
 * same availability truths every other consumer uses (useCliStatus /
 * useCodexStatus). Clicking a card enters that engine's existing connect
 * sub-flow; connected cards stay clickable for re-entry (account check /
 * re-login). Proceeding requires at least ONE connected engine — either alone
 * or both (Epic 44 Hard Constraint 2).
 */

import { useTranslation } from 'react-i18next';
import { Bot, CheckCircle2, Loader2, RefreshCw, TerminalSquare } from 'lucide-react';
import { useCliStatus } from '../../../hooks/useCliStatus';
import { useCodexStatus } from '../../../hooks/useCodexStatus';
import { isClaudeAvailable } from '@hammoc/shared';
import type { CLIStatusResponse, CodexStatusResponse } from '@hammoc/shared';

/**
 * Engine-connection predicates (Story 44.1, SM Decision 3).
 *
 * These are THE definition of "connected engine" for the onboarding wizard:
 * the hub gate below and the wizard's re-entry derivation
 * (OnboardingWizardPage) both call these exact functions, so the gate and the
 * skip judgment can never drift apart. The Claude expression delegates to the
 * shared `isClaudeAvailable` single source (Story 44.4 convergence) — the
 * signature and null guard stay wizard-facing.
 */
export function isClaudeConnected(cliStatus: CLIStatusResponse | null): boolean {
  return cliStatus != null && isClaudeAvailable(cliStatus);
}

export function isCodexConnected(codexStatus: CodexStatusResponse | null): boolean {
  return codexStatus != null && codexStatus.cliInstalled && codexStatus.authenticated;
}

interface Props {
  onSelectClaude: () => void;
  onSelectCodex: () => void;
  onNext: () => void;
}

export function EngineConnectStep({ onSelectClaude, onSelectCodex, onNext }: Props) {
  const { t } = useTranslation('auth');
  const claude = useCliStatus();
  const codex = useCodexStatus();

  const claudeConnected = isClaudeConnected(claude.cliStatus);
  const codexConnected = isCodexConnected(codex.codexStatus);
  const canProceed = claudeConnected || codexConnected;

  // First-load: either hook still fetching its initial status → spinner in
  // place of the cards. A failed fetch settles to error+null status, which
  // renders as not-connected (gate stays conservatively closed) with a retry.
  const initialLoading =
    (claude.isLoading && !claude.cliStatus) || (codex.isLoading && !codex.codexStatus);

  const claudeFetchFailed = !claude.cliStatus && claude.error != null;
  const codexFetchFailed = !codex.codexStatus && codex.error != null;

  const claudeStatusLabel = claudeConnected
    ? claude.cliStatus?.authenticated
      ? t('wizard.engineConnect.claude.connectedOauth')
      : t('wizard.engineConnect.claude.connectedApiKey')
    : t('wizard.engineConnect.claude.notConnected');

  const codexEmail = codex.codexStatus?.account?.email;
  const codexPlan = codex.codexStatus?.account?.planType;

  return (
    <div className="space-y-6">
      <div className="text-center">
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">
          {t('wizard.engineConnect.title')}
        </h1>
        <p className="mt-2 text-balance text-gray-600 dark:text-gray-300">
          {t('wizard.engineConnect.description')}
        </p>
      </div>

      {initialLoading ? (
        <div className="flex items-center justify-center py-6" data-testid="engine-connect-loading">
          <Loader2 className="w-6 h-6 animate-spin text-gray-400" />
        </div>
      ) : (
        // Card order is alphabetical (Claude → Codex) — a deterministic, neutral
        // ordering, NOT precedence (Epic 44 Hard Constraint 1: no engine is
        // "primary" here).
        <div className="space-y-3">
          <button
            type="button"
            onClick={onSelectClaude}
            data-testid="engine-card-claude"
            className="w-full p-4 rounded-lg border-2 border-gray-200 dark:border-surface-line-strong
                       hover:border-blue-500 dark:hover:border-blue-500
                       bg-white dark:bg-surface-page transition-colors text-left
                       focus:outline-none focus:ring-2 focus:ring-blue-500 min-h-[44px]"
          >
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-blue-100 dark:bg-blue-900/30 flex items-center justify-center shrink-0">
                <Bot className="w-5 h-5 text-blue-600 dark:text-blue-400" aria-hidden="true" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-gray-900 dark:text-white">
                  {t('wizard.engineConnect.claude.label')}
                </div>
                <div className="text-xs text-gray-500 dark:text-gray-400">{claudeStatusLabel}</div>
              </div>
              {claudeConnected && (
                <CheckCircle2
                  className="w-5 h-5 text-emerald-500 shrink-0"
                  data-testid="engine-claude-connected-icon"
                  aria-hidden="true"
                />
              )}
            </div>
          </button>

          {claudeFetchFailed && (
            <button
              type="button"
              onClick={() => void claude.refetch()}
              data-testid="engine-claude-retry"
              className="w-full flex items-center justify-center gap-2 py-2 rounded-lg text-xs
                         text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200
                         hover:bg-gray-50 dark:hover:bg-surface-raised transition-colors min-h-[44px]"
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              {t('wizard.engineConnect.retry')}
            </button>
          )}

          <button
            type="button"
            onClick={onSelectCodex}
            data-testid="engine-card-codex"
            className="w-full p-4 rounded-lg border-2 border-gray-200 dark:border-surface-line-strong
                       hover:border-blue-500 dark:hover:border-blue-500
                       bg-white dark:bg-surface-page transition-colors text-left
                       focus:outline-none focus:ring-2 focus:ring-blue-500 min-h-[44px]"
          >
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-blue-100 dark:bg-blue-900/30 flex items-center justify-center shrink-0">
                <TerminalSquare className="w-5 h-5 text-blue-600 dark:text-blue-400" aria-hidden="true" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-gray-900 dark:text-white">
                  {t('wizard.engineConnect.codex.label')}
                </div>
                <div className="text-xs text-gray-500 dark:text-gray-400">
                  {codexConnected
                    ? t('wizard.engineConnect.codex.connected')
                    : t('wizard.engineConnect.codex.notConnected')}
                </div>
                {codexConnected && codexEmail && (
                  <div className="text-xs text-gray-600 dark:text-gray-300 truncate">{codexEmail}</div>
                )}
                {codexConnected && codexPlan && (
                  <span
                    className="inline-flex items-center mt-1 px-1.5 py-0.5 rounded text-[10px] font-medium
                               bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300"
                  >
                    {codexPlan}
                  </span>
                )}
              </div>
              {codexConnected && (
                <CheckCircle2
                  className="w-5 h-5 text-emerald-500 shrink-0"
                  data-testid="engine-codex-connected-icon"
                  aria-hidden="true"
                />
              )}
            </div>
          </button>

          {codexFetchFailed && (
            <button
              type="button"
              onClick={() => void codex.refetch()}
              data-testid="engine-codex-retry"
              className="w-full flex items-center justify-center gap-2 py-2 rounded-lg text-xs
                         text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200
                         hover:bg-gray-50 dark:hover:bg-surface-raised transition-colors min-h-[44px]"
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              {t('wizard.engineConnect.retry')}
            </button>
          )}
        </div>
      )}

      <div className="space-y-2">
        <button
          type="button"
          onClick={onNext}
          disabled={!canProceed}
          data-testid="engine-connect-continue"
          className="w-full flex items-center justify-center py-3 rounded-lg text-sm font-medium
                     bg-blue-500 hover:bg-blue-600 text-white transition-colors min-h-[44px]
                     disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-blue-500"
        >
          {t('wizard.engineConnect.continue')}
        </button>
        {!canProceed && !initialLoading && (
          <p
            className="text-xs text-center text-gray-500 dark:text-gray-400"
            data-testid="engine-connect-gate-hint"
          >
            {t('wizard.engineConnect.gateHint')}
          </p>
        )}
      </div>
    </div>
  );
}
