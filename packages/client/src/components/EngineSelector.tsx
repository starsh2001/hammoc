/**
 * EngineSelector — birth-time engine (provider) choice for an unborn session
 * (Epic 41, Story 41.4 · Story 44.4 Claude gate symmetry).
 *
 * Rendered ONLY inside the unborn-session empty state (composed into ChatPage's
 * welcome EmptyState content). The empty state dies with the first send, which
 * structurally guarantees birth-only selection — the engine never appears in
 * any changeable-control surface (Epic 41 Hard Constraint 1).
 *
 * BOTH cards are availability-gated off the same truths the server's chat:send
 * pre-blocks consult (one truth, two gates): Codex from useCodexStatus
 * (/api/codex-status), Claude from useCliStatus (/api/cli-status, shared
 * isClaudeAvailable predicate). An unavailable engine is disabled with
 * guidance instead of letting a send fail later — Codex offers the in-app
 * install of its Hammoc-managed copy (Story BS-41) and, once installed, the
 * Settings Account tab for sign-in; Claude goes to the Account tab too (the
 * single owner of the login surface, Story 44.3 discipline).
 */

import { useCallback } from 'react';
import type { CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Bot, TerminalSquare, Loader2, RefreshCw } from 'lucide-react';
import type { EngineProvider } from '@hammoc/shared';
import { useChatStore } from '../stores/chatStore';
import { useCodexStatus } from '../hooks/useCodexStatus';
import { useCliStatus } from '../hooks/useCliStatus';
import { CodexInstallPanel } from './CodexInstallPanel';

const rise = (ms: number): CSSProperties =>
  ({ '--welcome-rise-delay': `${ms}ms` }) as CSSProperties;

export function EngineSelector() {
  const { t } = useTranslation('chat');
  const navigate = useNavigate();
  const provider = useChatStore((s) => s.currentSessionProvider);
  const setCurrentSessionProvider = useChatStore((s) => s.setCurrentSessionProvider);
  // Story 44.2: seed fallback notice (AC3 — no silent fallback). Arrives
  // asynchronously (the seed waits for settings + status fetches), hence the
  // aria-live region below.
  const providerSeedNotice = useChatStore((s) => s.providerSeedNotice);
  const { codexStatus, isLoading, refetch, install: installCodex, isInstalling: codexInstalling } = useCodexStatus();
  // Story 44.4: Claude availability gate — same hook every other gate consumer
  // uses; isAvailable is the shared-predicate derivation (null → false).
  const {
    cliStatus,
    isLoading: cliLoading,
    refetch: refetchCli,
    isAvailable: claudeAvailable,
  } = useCliStatus();
  const codexInstalled = codexStatus?.cliInstalled === true;
  const codexAuthenticated = codexStatus?.authenticated === true;
  const codexReady = codexInstalled && codexAuthenticated;

  const handleSelect = useCallback(
    (next: EngineProvider) => {
      if (next === 'codex' && !codexReady) return;
      if (next === 'claude' && !claudeAvailable) return;
      setCurrentSessionProvider(next);
    },
    [codexReady, claudeAvailable, setCurrentSessionProvider],
  );

  const optionBase =
    'welcome-rise relative w-full min-w-0 rounded-xl border p-4 pr-10 text-left transition-all duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-surface-page sm:max-w-[264px] sm:flex-1';
  const optionActive = 'motion-safe:hover:-translate-y-0.5 motion-safe:active:scale-[0.98]';

  return (
    <div className="mt-7 w-full md:mt-9" data-testid="engine-selector" role="radiogroup" aria-label={t('engineSelector.aria')}>
      {/* Section label between fading hairlines */}
      <div className="welcome-rise mx-auto mb-4 flex max-w-sm items-center gap-3 sm:max-w-md" style={rise(180)}>
        <span aria-hidden="true" className="h-px flex-1 bg-gradient-to-r from-transparent to-gray-300 dark:to-white/15" />
        <p className="shrink-0 text-[11px] font-medium tracking-wide text-gray-500 dark:text-gray-400">
          {t('engineSelector.title')}
        </p>
        <span aria-hidden="true" className="h-px flex-1 bg-gradient-to-l from-transparent to-gray-300 dark:to-white/15" />
      </div>

      {/* Cards: stacked full-width on phones, side-by-side from sm up.
          Order is alphabetical, NOT primary/secondary — the engines are peers
          (Story 44.2 neutralization): which card starts selected is decided by
          the default-provider seed, never by card position. */}
      <div className="mx-auto flex w-full max-w-sm flex-col gap-2.5 sm:max-w-none sm:flex-row sm:justify-center sm:gap-3">
        {/* Claude — gated on availability (Story 44.4, codex-idiom mirror) */}
        <button
          type="button"
          role="radio"
          aria-checked={provider === 'claude'}
          onClick={() => handleSelect('claude')}
          disabled={!claudeAvailable}
          data-testid="engine-option-claude"
          style={rise(250)}
          className={`${optionBase} focus-visible:ring-blue-500 ${
            provider === 'claude'
              ? `${optionActive} border-blue-500/70 bg-blue-50/70 shadow-lg shadow-blue-500/10 dark:bg-blue-500/[0.09] dark:shadow-blue-500/[0.07]`
              : claudeAvailable
                ? `${optionActive} border-gray-200 bg-white hover:border-blue-400/60 hover:bg-blue-50/40 dark:border-white/10 dark:bg-white/[0.02] dark:hover:border-blue-400/50 dark:hover:bg-blue-500/[0.05]`
                : 'cursor-not-allowed border-gray-200 bg-gray-50/50 opacity-60 dark:border-white/[0.08] dark:bg-white/[0.01]'
          }`}
        >
          <span className="flex items-center gap-3">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-blue-500/10 text-blue-500 ring-1 ring-inset ring-blue-500/25">
              <Bot size={18} aria-hidden="true" />
            </span>
            <span className="min-w-0">
              <span className="flex items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-white">
                Claude
                {cliLoading && !cliStatus && (
                  <Loader2 size={12} className="animate-spin text-gray-400" aria-hidden="true" />
                )}
              </span>
              <span className="mt-0.5 block text-xs leading-relaxed text-gray-500 dark:text-gray-400">
                {claudeAvailable || (cliLoading && !cliStatus)
                  ? t('engineSelector.claudeDescription')
                  : t('engineSelector.claudeNotAuthenticated')}
              </span>
            </span>
          </span>
          <span
            aria-hidden="true"
            className={`absolute right-3.5 top-3.5 flex h-4 w-4 items-center justify-center rounded-full border-2 transition-colors ${
              provider === 'claude' ? 'border-blue-500 bg-blue-500' : 'border-gray-300 dark:border-white/20'
            }`}
          >
            {provider === 'claude' && <span className="h-1.5 w-1.5 rounded-full bg-white" />}
          </span>
        </button>

        {/* Codex — gated on availability */}
        <button
          type="button"
          role="radio"
          aria-checked={provider === 'codex'}
          onClick={() => handleSelect('codex')}
          disabled={!codexReady}
          data-testid="engine-option-codex"
          style={rise(320)}
          className={`${optionBase} focus-visible:ring-emerald-500 ${
            provider === 'codex'
              ? `${optionActive} border-emerald-500/70 bg-emerald-50/70 shadow-lg shadow-emerald-500/10 dark:bg-emerald-500/[0.09] dark:shadow-emerald-500/[0.07]`
              : codexReady
                ? `${optionActive} border-gray-200 bg-white hover:border-emerald-400/60 hover:bg-emerald-50/40 dark:border-white/10 dark:bg-white/[0.02] dark:hover:border-emerald-400/50 dark:hover:bg-emerald-500/[0.05]`
                : 'cursor-not-allowed border-gray-200 bg-gray-50/50 opacity-60 dark:border-white/[0.08] dark:bg-white/[0.01]'
          }`}
        >
          <span className="flex items-center gap-3">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-emerald-500/10 text-emerald-500 ring-1 ring-inset ring-emerald-500/25">
              <TerminalSquare size={18} aria-hidden="true" />
            </span>
            <span className="min-w-0">
              <span className="flex items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-white">
                Codex
                {isLoading && !codexStatus && (
                  <Loader2 size={12} className="animate-spin text-gray-400" aria-hidden="true" />
                )}
              </span>
              <span className="mt-0.5 block text-xs leading-relaxed text-gray-500 dark:text-gray-400">
                {codexReady || (isLoading && !codexStatus)
                  ? t('engineSelector.codexDescription')
                  : !codexInstalled
                    ? codexInstalling
                      ? t('engineSelector.codexPreparing')
                      : t('engineSelector.codexNotInstalled')
                    : t('engineSelector.codexNotAuthenticated')}
              </span>
            </span>
          </span>
          <span
            aria-hidden="true"
            className={`absolute right-3.5 top-3.5 flex h-4 w-4 items-center justify-center rounded-full border-2 transition-colors ${
              provider === 'codex' ? 'border-emerald-500 bg-emerald-500' : 'border-gray-300 dark:border-white/20'
            }`}
          >
            {provider === 'codex' && <span className="h-1.5 w-1.5 rounded-full bg-white" />}
          </span>
        </button>
      </div>

      {/* Story 44.2: seed fallback reason (AC3). Rendered under the cards; polite
          live region because the seed lands asynchronously after first paint.
          Coexists with the guidance blocks below (default=Claude, Claude down,
          fell back to Codex ⇒ notice AND Claude guidance render together). */}
      {providerSeedNotice && (
        <p
          aria-live="polite"
          data-testid="engine-seed-notice"
          className="welcome-rise mt-3 text-center text-xs text-amber-600 dark:text-amber-400"
          style={rise(360)}
        >
          {t(`engineSelector.seedNotice.${providerSeedNotice.reason}`)}
        </p>
      )}

      {/* Story 44.4: Claude connect guidance — Settings Account tab CTA + re-check.
          NO inline login UI here (the Account tab owns the login surface). */}
      {cliStatus && !claudeAvailable && (
        <div className="welcome-rise mt-3.5 flex flex-wrap items-center justify-center gap-1.5" style={rise(380)} data-testid="engine-claude-guidance">
          <button
            type="button"
            onClick={() => navigate('/settings/account/claude')}
            className="rounded-md border border-gray-200 bg-gray-100 px-2 py-1 text-[11px] font-medium text-gray-700 hover:bg-gray-200 dark:border-white/10 dark:bg-surface-subtle dark:text-gray-300 dark:hover:bg-surface-hover-alt focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
          >
            {t('engineSelector.claudeGoToAccount')}
          </button>
          <button
            type="button"
            onClick={() => refetchCli()}
            aria-label={t('engineSelector.recheck')}
            title={t('engineSelector.recheck')}
            className="p-1 rounded text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
          >
            <RefreshCw size={13} className={cliLoading ? 'animate-spin' : ''} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Codex not installed (or still installing) — the in-app install of the
          Hammoc-managed copy (Story BS-41); the hook's polling moves the progress. */}
      {codexStatus && !codexInstalled && (
        <div className="welcome-rise mx-auto mt-3.5 flex max-w-xs justify-center text-center" style={rise(380)} data-testid="engine-codex-guidance">
          <CodexInstallPanel status={codexStatus} onInstall={() => void installCodex()} compact />
        </div>
      )}

      {/* Codex installed but signed out — sign-in lives in Settings › Account › Codex
          (same discipline as the Claude guidance above: no inline login here). */}
      {codexStatus && codexInstalled && !codexAuthenticated && (
        <div className="welcome-rise mt-3.5 flex flex-wrap items-center justify-center gap-1.5" style={rise(380)} data-testid="engine-codex-guidance">
          <button
            type="button"
            onClick={() => navigate('/settings/account/codex')}
            className="rounded-md border border-gray-200 bg-gray-100 px-2 py-1 text-[11px] font-medium text-gray-700 hover:bg-gray-200 dark:border-white/10 dark:bg-surface-subtle dark:text-gray-300 dark:hover:bg-surface-hover-alt focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
          >
            {t('engineSelector.codexGoToAccount')}
          </button>
          <button
            type="button"
            onClick={() => refetch()}
            aria-label={t('engineSelector.recheck')}
            title={t('engineSelector.recheck')}
            className="p-1 rounded text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
          >
            <RefreshCw size={13} className={isLoading ? 'animate-spin' : ''} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
