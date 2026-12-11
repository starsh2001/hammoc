/**
 * CodexAccountSection (Story 41.6; usage block Story 44.5)
 *
 * Settings › Account — ChatGPT (Codex) block, rendered BELOW the Claude section
 * (which is byte-untouched). Single account, status + in-app login/logout, and a
 * live usage block; multi-account switching is an epic follow-up.
 *
 * States off the shared availability truth (useCodexStatus): not installed (in-app
 * install of the Hammoc-managed copy — Story BS-41), logged out (inline CodexLoginFlow — the AC20-style in-place
 * transition), logged in (dl-grid identity card mirroring the Claude card's shape).
 * Billing honesty: `authMode:'apikey'` renders an amber note that Codex is billing
 * API credits, NOT the ChatGPT subscription (the opposite pool from the epic's
 * motivation).
 *
 * Usage block (Story 44.5): mount + refresh both hit GET /api/codex-usage — a
 * LIVE read every time (server keeps no cache; ~2.6 s spawn cycle ⇒ spinner).
 * Unavailable reads state their reason (3-way enum), never old numbers. A
 * successful read also fills chatStore.codexRateLimit (single store shared with
 * the ChatInput glow face), guarded by the clear-generation captured before the
 * fetch so a read that raced a codex:status-changed clear cannot repopulate.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { toast } from 'sonner';
import { Loader2, LogOut, AlertTriangle, RefreshCw, RotateCcw } from 'lucide-react';
import type {
  CodexUsageResponse,
  CodexResetCreditsResponse,
  CodexResetCreditConsumeResponse,
} from '@hammoc/shared';
import { useCodexStatus } from '../../hooks/useCodexStatus';
import { CodexLoginFlow } from '../CodexLoginFlow';
import { useCodexLoginStore } from '../../stores/loginFlowStore';
import { CodexInstallPanel } from '../CodexInstallPanel';
import { getSocket } from '../../services/socket';
import { api } from '../../services/api/client';
import { useChatStore } from '../../stores/chatStore';
import { UsageBar } from './UsageBar';

/**
 * Window label derived from windowMinutes (300→"5h"/10080→"7d" reuse the Claude
 * section's own vocabulary; any other duration states its minutes honestly).
 * Slot layout varies by account state — the 44.5 probe pinned that either slot
 * can carry any window (idle account: weekly-only primary), so slot position
 * never implies a duration.
 */
function codexWindowLabel(t: TFunction, windowMinutes?: number): string {
  if (windowMinutes === 300) return t('account.info.fiveHour');
  if (windowMinutes === 10080) return t('account.info.sevenDay');
  if (typeof windowMinutes === 'number') {
    return t('account.codex.usageWindowMinutes', { minutes: windowMinutes });
  }
  return t('account.codex.usageWindowUnknown');
}

/** resetsAt (epoch seconds — 44.5 probe [observed]) → ISO string for UsageBar's reset grammar. */
function codexResetIso(resetsAt?: number): string | null {
  return typeof resetsAt === 'number' ? new Date(resetsAt * 1000).toISOString() : null;
}

export function CodexAccountSection() {
  const { t, i18n } = useTranslation('settings');
  const { codexStatus, refetch, install: installCodex } = useCodexStatus();
  // Optimistic in-place flip to the login flow on logout (the BS-7 pattern) — covers
  // the gap until the codex:status-changed broadcast refetches the real state.
  const [optimisticLoggedOut, setOptimisticLoggedOut] = useState(false);
  // Story 44.5: last usage-read result (local — the card is REST-driven; the store
  // fill below only feeds the always-on ChatInput face).
  const [usage, setUsage] = useState<CodexUsageResponse | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);

  const fetchUsage = useCallback(async () => {
    setUsageLoading(true);
    // Captured BEFORE the fetch: a codex:status-changed clear bumps the generation,
    // so this read — even if it completes successfully with the OLD credential's
    // numbers — is dropped by the store setter (client-side stale-refill guard).
    const generation = useChatStore.getState().codexRateLimitGeneration;
    try {
      const res = await api.get<CodexUsageResponse>('/codex-usage');
      setUsage(res);
      if (res.rateLimits) {
        useChatStore.getState().setCodexRateLimit(res.rateLimits, generation);
      }
    } catch {
      // Transport-level failure (server unreachable) — same honest bucket as a probe failure.
      setUsage({ unavailableReason: 'probe-failed' });
    } finally {
      setUsageLoading(false);
    }
  }, []);

  // Reset-credit stock — a spendable balance, so it rides its own live read
  // (the usage payload carries no credit block) and is never cached client-side.
  const [credits, setCredits] = useState<CodexResetCreditsResponse | null>(null);
  const [creditsLoading, setCreditsLoading] = useState(false);
  // Two-step arm: spending is irreversible, so the button never fires on first click.
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [consuming, setConsuming] = useState(false);

  const fetchCredits = useCallback(async () => {
    setCreditsLoading(true);
    setConfirmingReset(false);
    try {
      setCredits(await api.get<CodexResetCreditsResponse>('/codex-reset-credits'));
    } catch {
      setCredits({ unavailableReason: 'probe-failed' });
    } finally {
      setCreditsLoading(false);
    }
  }, []);

  const isLoggedIn =
    !!codexStatus && codexStatus.cliInstalled && codexStatus.authenticated && !optimisticLoggedOut;
  // Which account the numbers belong to: a login outside Hammoc can switch accounts
  // while the status stays "logged in" (RU-08 v2 #16).
  const accountKey = isLoggedIn
    ? `${codexStatus?.authMode ?? ''}|${codexStatus?.account?.email ?? ''}|${codexStatus?.account?.planType ?? ''}`
    : null;
  // API-key billing has no subscription window: upstream refuses the usage read
  // every time and has no reset to spend, so neither the usage block nor the
  // reset-credit block is rendered or read (RU-08 v2 verify9 A, #26).
  const isApiKeyMode = codexStatus?.authMode === 'apikey';

  // Mount-time read, re-fired when availability flips to logged-in (login completion
  // path included) or the signed-in account changes — the previous account's usage
  // and credits are dropped first, never shown under the new identity. Deliberately
  // NOT on an interval — live-only, on-demand cadence.
  useEffect(() => {
    if (accountKey !== null) {
      setUsage(null);
      setCredits(null);
      if (!isApiKeyMode) {
        void fetchUsage();
        void fetchCredits();
      }
    }
  }, [accountKey, isApiKeyMode, fetchUsage, fetchCredits]);

  /**
   * Spend one credit. The server re-checks the gate and verifies the outcome by
   * re-reading, so every branch here is reporting a settled fact — including the
   * 'not-effective' case, where the request succeeded but the cap survived and
   * the credit may already be gone (upstream codex#34865).
   */
  const handleConsumeReset = useCallback(async () => {
    setConsuming(true);
    try {
      const res = await api.post<CodexResetCreditConsumeResponse>('/codex-reset-credits/consume');
      // Fresh post-spend stock, whatever the verdict — the count must not lag the spend.
      if (res.credits) setCredits({ credits: res.credits });
      if (res.applied) {
        toast.success(t('account.codex.resetCreditApplied'));
        void fetchUsage(); // the cap just moved — the bars above are now stale
      } else if (res.failureReason === 'not-effective') {
        toast.error(t('account.codex.resetCreditNotEffective'));
      } else if (res.failureReason === 'not-applicable') {
        toast.error(t('account.codex.resetCreditNotApplicable'));
      } else if (res.failureReason === 'not-authenticated') {
        toast.error(t('account.codex.resetCreditReasonNotAuthenticated'));
      } else {
        toast.error(t('account.codex.resetCreditFailed'));
      }
    } catch {
      toast.error(t('account.codex.resetCreditFailed'));
    } finally {
      setConsuming(false);
      setConfirmingReset(false);
    }
  }, [t, fetchUsage]);

  // A logout sent and not yet settled: the server answers a failure with
  // codex-auth:error and a success with the codex:status-changed refetch, so the
  // outcome is reported only once one of them arrives (RU-08 v2 #17).
  const logoutPendingRef = useRef(false);

  // Once the real status reports logged-out, the optimistic flag is redundant — drop it
  // so a LATER external login (focus refetch flips authenticated back) renders the card.
  useEffect(() => {
    if (codexStatus && !codexStatus.authenticated) {
      setOptimisticLoggedOut(false);
      if (logoutPendingRef.current) {
        logoutPendingRef.current = false;
        toast.success(t('account.codex.logoutDone'));
      }
    }
  }, [codexStatus, t]);

  useEffect(() => {
    const socket = getSocket();
    const onAuthError = () => {
      if (!logoutPendingRef.current) return; // a login flow's error — not ours
      logoutPendingRef.current = false;
      // Still signed in: undo the optimistic flip so the account card returns.
      setOptimisticLoggedOut(false);
      toast.error(t('account.codex.logoutFailed'));
    };
    socket.on('codex-auth:error', onAuthError);
    return () => {
      socket.off('codex-auth:error', onAuthError);
    };
  }, [t]);

  const handleLogout = useCallback(() => {
    logoutPendingRef.current = true;
    getSocket().emit('codex-auth:logout');
    setOptimisticLoggedOut(true);
  }, []);

  // Login completion carries a fresh status via the flow; refetch aligns this section
  // (the broadcast covers every OTHER consumer).
  const handleLoginComplete = useCallback(() => {
    setOptimisticLoggedOut(false);
    void refetch();
  }, [refetch]);

  const dash = '—';
  // An in-app Codex login is running or showing its outcome.
  const loginShown = useCodexLoginStore((s) => s.phase !== 'idle');

  if (!codexStatus) {
    return (
      <section className="space-y-3" data-testid="codex-account-section">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-white">{t('account.codex.title')}</h3>
        {/* A login in flight keeps its screen while the status loads (RU-08 v2 #49): a layout swap
            re-mounts this section with no status yet, and the login screen must mount in that
            same commit or the login store reads the swap as leaving and ends the login. */}
        {loginShown ? (
          <CodexLoginFlow onComplete={handleLoginComplete} />
        ) : (
          <div className="flex items-center justify-center py-6">
            <Loader2 className="w-5 h-5 animate-spin text-gray-400 dark:text-gray-500" />
          </div>
        )}
      </section>
    );
  }

  // Not installed (or still installing) — in-app install of the Hammoc-managed copy
  if (!codexStatus.cliInstalled) {
    return (
      <section className="space-y-3" data-testid="codex-account-section">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-white">{t('account.codex.title')}</h3>
        <p className="text-sm text-gray-600 dark:text-gray-300">{t('account.codex.notInstalled')}</p>
        <div className="max-w-md">
          <CodexInstallPanel status={codexStatus} onInstall={() => void installCodex()} />
        </div>
      </section>
    );
  }

  // Logged out — inline login flow in place of the identity card
  if (!codexStatus.authenticated || optimisticLoggedOut) {
    return (
      <section className="space-y-3" data-testid="codex-account-section">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-white">{t('account.codex.title')}</h3>
        <CodexLoginFlow onComplete={handleLoginComplete} />
      </section>
    );
  }

  return (
    <section className="space-y-3" data-testid="codex-account-section">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-white">{t('account.codex.title')}</h3>
        <button
          type="button"
          onClick={handleLogout}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs
                     text-red-600 dark:text-red-400 border border-gray-300 dark:border-surface-line-strong
                     hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors"
        >
          <LogOut className="w-3.5 h-3.5" />
          {t('account.codex.logoutButton')}
        </button>
      </div>

      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2 text-sm">
        <dt className="text-gray-500 dark:text-gray-400">{t('account.codex.email')}</dt>
        <dd className="text-gray-900 dark:text-white break-all">{codexStatus.account?.email || dash}</dd>

        <dt className="text-gray-500 dark:text-gray-400">{t('account.codex.plan')}</dt>
        <dd className="text-gray-900 dark:text-white">{codexStatus.account?.planType || dash}</dd>

        <dt className="text-gray-500 dark:text-gray-400">{t('account.codex.authMode')}</dt>
        <dd className="text-gray-900 dark:text-white">
          {isApiKeyMode ? t('account.codex.authModeApikey') : t('account.codex.authModeChatgpt')}
        </dd>

        <dt className="text-gray-500 dark:text-gray-400">{t('account.codex.version')}</dt>
        <dd className="text-gray-900 dark:text-white" data-testid="codex-managed-version">
          {t('account.codex.managedVersion', { version: codexStatus.pinnedVersion })}
        </dd>
      </dl>

      {isApiKeyMode && (
        <div
          className="flex items-start gap-2 p-3 rounded-md bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800"
          data-testid="codex-apikey-note"
        >
          <AlertTriangle className="w-4 h-4 mt-0.5 text-amber-500 shrink-0" />
          <p className="text-xs text-amber-700 dark:text-amber-300">{t('account.codex.apikeyNote')}</p>
        </div>
      )}

      {/* Usage — live read only (Story 44.5): same visual grammar as the Claude
          section (shared UsageBar + same header/reset vocabulary), on-demand
          cadence (mount + refresh — no background polling; a read spawns a
          short-lived app-server, hence the spinner). Hidden in API-key mode, like
          the reset-credit block below: there is no subscription window to show. */}
      {!isApiKeyMode && (
        <div className="pt-2" data-testid="codex-usage-block">
          <div className="flex items-center justify-between mb-2">
            <h4 className="text-xs font-semibold text-gray-700 dark:text-gray-200">
              {t('account.info.usage')}
            </h4>
            <button
              type="button"
              onClick={() => {
                void fetchUsage();
                void fetchCredits();
              }}
              disabled={usageLoading || creditsLoading || consuming}
              aria-label={t('account.codex.usageRefresh')}
              title={t('account.codex.usageRefresh')}
              data-testid="codex-usage-refresh"
              className="p-1 rounded-md text-gray-500 dark:text-gray-400
                         hover:bg-gray-100 dark:hover:bg-surface-raised
                         disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${usageLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>
          {usageLoading ? (
            <div className="flex items-center justify-center py-3" data-testid="codex-usage-loading">
              <Loader2 className="w-4 h-4 animate-spin text-gray-400 dark:text-gray-500" />
            </div>
          ) : usage?.rateLimits ? (
            <div className="space-y-3">
              {usage.rateLimits.primary && (
                <UsageBar
                  label={codexWindowLabel(t, usage.rateLimits.primary.windowMinutes)}
                  utilization={usage.rateLimits.primary.usedPercent / 100}
                  reset={codexResetIso(usage.rateLimits.primary.resetsAt)}
                  resetLabel={t('account.info.resetAt', { reset: '' })}
                />
              )}
              {usage.rateLimits.secondary && (
                <UsageBar
                  label={codexWindowLabel(t, usage.rateLimits.secondary.windowMinutes)}
                  utilization={usage.rateLimits.secondary.usedPercent / 100}
                  reset={codexResetIso(usage.rateLimits.secondary.resetsAt)}
                  resetLabel={t('account.info.resetAt', { reset: '' })}
                />
              )}
              {!usage.rateLimits.primary && !usage.rateLimits.secondary && (
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {t('account.info.usageNoWindows')}
                </p>
              )}
              {usage.rateLimits.planType && (
                /* Live plan from the usage read — deliberately NOT rewiring the identity
                   card's plan row above (JWT-cache channel vs live channel, SM Decision 8). */
                <p className="text-[11px] text-gray-500 dark:text-gray-400">
                  {t('account.codex.usagePlanLive', { plan: usage.rateLimits.planType })}
                </p>
              )}
            </div>
          ) : usage?.unavailableReason ? (
            <p className="text-xs text-amber-600 dark:text-amber-400" data-testid="codex-usage-reason">
              {usage.unavailableReason === 'cli-missing'
                ? t('account.codex.usageReasonCliMissing')
                : usage.unavailableReason === 'not-authenticated'
                ? t('account.codex.usageReasonNotAuthenticated')
                : t('account.codex.usageReasonProbeFailed')}
            </p>
          ) : (
            <p className="text-xs text-gray-500 dark:text-gray-400">{t('account.info.usageLoading')}</p>
          )}
        </div>
      )}

      {/* Reset credits — the spend surface. Hidden entirely in API-key mode: that
          billing path has no subscription window for a reset to act on, so the
          block is neither read nor rendered (the server's 'apikey-mode' answer
          covers a mode the status has not caught up with yet).

          Two-step by design: the stock is an irreversible balance, so the first
          click only arms the confirmation. Available stock enables a request;
          upstream decides eligibility, including resets before hitting a cap. */}
      {!isApiKeyMode && credits?.unavailableReason !== 'apikey-mode' && (
        <div
          className="pt-3 mt-1 border-t border-gray-200 dark:border-surface-hover"
          data-testid="codex-reset-credit-block"
        >
          <h4 className="text-xs font-semibold text-gray-700 dark:text-gray-200 mb-2">
            {t('account.codex.resetCreditTitle')}
          </h4>

          {creditsLoading ? (
            <div className="flex items-center justify-center py-3" data-testid="codex-reset-credit-loading">
              <Loader2 className="w-4 h-4 animate-spin text-gray-400 dark:text-gray-500" />
            </div>
          ) : credits?.credits ? (
            <div className="space-y-2">
              <p
                className="text-xs text-gray-600 dark:text-gray-300"
                data-testid="codex-reset-credit-stock"
              >
                {t('account.codex.resetCreditStock', {
                  available: credits.credits.availableCount,
                })}
              </p>

              {credits.credits.items ? (
                <ul className="space-y-1 text-xs text-gray-600 dark:text-gray-300" data-testid="codex-reset-credit-details">
                  {credits.credits.items.map((item) => (
                    <li key={item.id} className="break-words">
                      {item.expiresAt ? (
                        <time dateTime={item.expiresAt}>
                          {t('account.codex.resetCreditExpiresAt', {
                            date: new Intl.DateTimeFormat(i18n.language, {
                              year: 'numeric', month: '2-digit', day: '2-digit',
                              hour: '2-digit', minute: '2-digit', second: '2-digit',
                              timeZoneName: 'short',
                            }).format(new Date(item.expiresAt)),
                          })}
                        </time>
                      ) : t('account.codex.resetCreditExpiryUnknown')}
                    </li>
                  ))}
                </ul>
              ) : credits.credits.availableCount > 0 ? (
                <p className="text-xs text-amber-600 dark:text-amber-400" data-testid="codex-reset-credit-details-unavailable">
                  {t('account.codex.resetCreditDetailsUnavailable')}
                </p>
              ) : null}

              {credits.credits.availableCount > 0 ? (
                confirmingReset ? (
                  <div
                    className="space-y-2 p-3 rounded-md bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800"
                    data-testid="codex-reset-credit-confirm"
                  >
                    <p className="text-xs text-amber-700 dark:text-amber-300">
                      {t('account.codex.resetCreditConfirmNotice')}
                    </p>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleConsumeReset()}
                        disabled={consuming}
                        data-testid="codex-reset-credit-confirm-apply"
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs
                                   text-white bg-amber-600 hover:bg-amber-700
                                   disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                      >
                        {consuming ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <RotateCcw className="w-3.5 h-3.5" />
                        )}
                        <span>{t('account.codex.resetCreditConfirmButton')}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmingReset(false)}
                        disabled={consuming}
                        data-testid="codex-reset-credit-cancel"
                        className="inline-flex items-center px-2.5 py-1 rounded-md text-xs
                                   text-gray-700 dark:text-gray-300 border border-gray-300 dark:border-surface-line-strong
                                   hover:bg-gray-100 dark:hover:bg-surface-raised
                                   disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                      >
                        {t('account.codex.resetCreditCancelButton')}
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmingReset(true)}
                    data-testid="codex-reset-credit-apply"
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs
                               text-gray-700 dark:text-gray-300 border border-gray-300 dark:border-surface-line-strong
                               hover:bg-gray-100 dark:hover:bg-surface-raised transition-colors"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    {t('account.codex.resetCreditApplyButton')}
                  </button>
                )
              ) : (
                <p
                  className="text-xs text-gray-500 dark:text-gray-400"
                  data-testid="codex-reset-credit-blocked"
                >
                  {t('account.codex.resetCreditEmpty')}
                </p>
              )}
            </div>
          ) : credits?.unavailableReason ? (
            <p
              className="text-xs text-amber-600 dark:text-amber-400"
              data-testid="codex-reset-credit-reason"
            >
              {credits.unavailableReason === 'not-authenticated'
                ? t('account.codex.resetCreditReasonNotAuthenticated')
                : t('account.codex.resetCreditReasonProbeFailed')}
            </p>
          ) : null}
        </div>
      )}
    </section>
  );
}
