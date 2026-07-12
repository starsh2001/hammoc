/**
 * AccountSettingsSection - Claude Code account info, subscription usage, and
 * multi-account management (Story BS-8).
 */

import { useState, useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { RefreshCw, LogOut, Check, Plus, Trash2, Loader2 } from 'lucide-react';
import { useChatStore } from '../../stores/chatStore';
import { useAccountStore } from '../../stores/accountStore';
import { formatMinorCurrency } from '../../utils/formatters';
import { accountApi } from '../../services/api/account';
import { getSocket } from '../../services/socket';
import { ClaudeLoginFlow } from '../ClaudeLoginFlow';
import { ConfirmModal } from '../ConfirmModal';
import { isCreditDepleted } from '@hammoc/shared';
import type { AccountInfo, AccountInfoResponse, AccountSummary, AccountSwitchResponse, SubscriptionRateLimit } from '@hammoc/shared';

function UsageBar({
  label,
  utilization,
  reset,
  resetLabel,
  detail,
  labelClassName = 'text-gray-700 dark:text-gray-200 font-medium',
}: {
  label: string;
  utilization: number;
  reset: string | null;
  resetLabel: string;
  /** Extra line under the bar (e.g. credit money amounts). */
  detail?: string;
  /** Override for the label span (e.g. the credit row shows a currency AMOUNT as the label,
   *  which must match the sibling value rows' size and tabular alignment). */
  labelClassName?: string;
}) {
  const pct = Math.min(100, Math.max(0, utilization * 100));
  const barColor =
    utilization >= 0.8
      ? 'bg-red-500'
      : utilization >= 0.5
      ? 'bg-yellow-500'
      : 'bg-green-500';
  const resetText = reset ? new Date(reset).toLocaleString() : null;

  return (
    <div>
      <div className="flex justify-between items-baseline gap-2 text-xs mb-1">
        {/* min-w-0 + truncate: the label can be a raw currency amount (credit row) — a long
            localized rendering must ellipsize in the narrow mobile accordion, not wrap the
            percent onto the next line. */}
        <span className={`min-w-0 truncate ${labelClassName}`}>{label}</span>
        <span className="shrink-0 text-gray-500 dark:text-gray-400 tabular-nums">{pct.toFixed(0)}%</span>
      </div>
      <div className="h-2 rounded-full bg-gray-200 dark:bg-[#263240] overflow-hidden">
        <div
          className={`h-full ${barColor} transition-all duration-300`}
          style={{ width: `${pct}%` }}
        />
      </div>
      {detail && (
        <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400 tabular-nums">{detail}</p>
      )}
      {resetText && (
        <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
          {resetLabel}{resetText}
        </p>
      )}
    </div>
  );
}

/** Amount-first row (claude.ai usage-settings style): big tabular value, small gray label. */
function CreditValueRow({
  value,
  label,
  valueClassName = 'text-gray-900 dark:text-white',
  testId,
}: {
  value: string;
  label: string;
  valueClassName?: string;
  testId?: string;
}) {
  return (
    <div>
      <p className={`text-sm font-medium tabular-nums ${valueClassName}`} data-testid={testId}>
        {value}
      </p>
      <p className="text-[11px] text-gray-500 dark:text-gray-400">{label}</p>
    </div>
  );
}

/**
 * Extra-usage credit standing (read-only). Rendered only when the account has a credit
 * signal at all — the server omits `credit` otherwise, so accounts that never touched
 * extra usage see nothing here. Layout mirrors claude.ai's own usage-settings section:
 * spend bar → monthly cap → current balance, each as an amount-first value/label row
 * (claude.ai displays a negative balance plainly under a "Current balance" label — overdraft
 * is official presentation, not an error state; we add the red tint as a depletion signal).
 */
function CreditSection({ credit }: { credit: NonNullable<SubscriptionRateLimit['credit']> }) {
  const { t } = useTranslation('settings');
  const used = formatMinorCurrency(credit.usedMinor, credit.currency, credit.exponent);
  const limit = credit.limitMinor !== null
    ? formatMinorCurrency(credit.limitMinor, credit.currency, credit.exponent)
    : null;

  return (
    <div className="pt-2">
      <h4 className="text-xs font-semibold text-gray-700 dark:text-gray-200 mb-2">
        {t('account.info.credit')}
      </h4>
      <div className="space-y-3">
        {credit.limitMinor !== null ? (
          <UsageBar
            label={used}
            utilization={credit.utilization ?? 0}
            reset={null}
            resetLabel=""
            detail={t('account.info.creditSpentLabel')}
            labelClassName="text-sm font-medium tabular-nums text-gray-900 dark:text-white"
          />
        ) : (
          <CreditValueRow value={used} label={t('account.info.creditSpentLabel')} />
        )}
        {limit !== null && (
          <CreditValueRow value={limit} label={t('account.info.creditMonthlyCapLabel')} />
        )}
        {credit.balanceMinor !== undefined && (
          <CreditValueRow
            value={formatMinorCurrency(credit.balanceMinor, credit.currency, credit.exponent)}
            label={t('account.info.creditBalanceLabel')}
            valueClassName={isCreditDepleted(credit) ? 'text-red-600 dark:text-red-400' : undefined}
            testId="credit-balance"
          />
        )}
      </div>
      {/* Show only when the API ASSERTED disablement: an explicit false flag, or an unknown
          flag accompanied by an explicit reason (the reason itself asserts it). A wholly
          unknown state (no flag, no reason) must not be rendered as "turned off". */}
      {/* mt-3 matches the row stack's rhythm — a tighter gap would visually attach this to the
          last row (the red balance) as if it were that row's caption, rather than a
          section-level statement about the whole extra-usage feature. */}
      {(credit.enabled === false || (credit.enabled === undefined && credit.disabledReason !== null)) && (
        <p className="mt-3 text-[11px] text-amber-600 dark:text-amber-400">
          {credit.disabledReason === 'out_of_credits'
            ? t('account.info.creditOutOfCredits')
            : t('account.info.creditDisabled')}
        </p>
      )}
    </div>
  );
}

/** Multi-account list: active account marked, others switchable/removable, plus "Add account". */
function MultiAccountList({ onActiveChanged }: { onActiveChanged: (switchedInfo?: AccountSwitchResponse['accountInfo']) => void }) {
  const { t } = useTranslation('settings');
  const accounts = useAccountStore((s) => s.accounts);
  const activeKey = useAccountStore((s) => s.activeKey);
  const pendingKey = useAccountStore((s) => s.pendingKey);
  const fetchAccounts = useAccountStore((s) => s.fetch);
  const switchTo = useAccountStore((s) => s.switchTo);
  const removeAccount = useAccountStore((s) => s.remove);

  const [showAddFlow, setShowAddFlow] = useState(false);
  const [pendingRemoval, setPendingRemoval] = useState<AccountSummary | null>(null);

  const handleSwitch = useCallback(
    async (key: string) => {
      try {
        const { reauthRequired, accountInfo } = await switchTo(key);
        if (reauthRequired) {
          toast.warning(t('account.multiAccount.reauthRequired'));
          setShowAddFlow(true); // expired stored token → offer BS-7 re-login (AC12)
        } else {
          toast.success(t('account.multiAccount.switched'));
        }
        onActiveChanged(accountInfo ?? undefined);
      } catch {
        toast.error(t('account.multiAccount.switchFailed'));
      }
    },
    [switchTo, t, onActiveChanged],
  );

  const handleRemoveConfirmed = useCallback(async () => {
    if (!pendingRemoval) return;
    const target = pendingRemoval;
    setPendingRemoval(null);
    try {
      await removeAccount(target.key);
      toast.success(t('account.multiAccount.removed'));
    } catch {
      toast.error(t('account.multiAccount.removeFailed'));
    }
  }, [pendingRemoval, removeAccount, t]);

  // Login completion (add account): the server captures the credential on auth:complete and
  // the flow already delivers the fresh account info — reuse it instead of forcing a second
  // bootstrap query (the most expensive call in this flow). Adding an account also makes it
  // the ACTIVE credential, so the switched-info path (with its stale-usage clear) is correct.
  const handleAddComplete = useCallback((acct: AccountInfo | null) => {
    setShowAddFlow(false);
    fetchAccounts();
    onActiveChanged(acct ? { account: acct, fetchedAt: Date.now() } : undefined);
  }, [fetchAccounts, onActiveChanged]);

  const labelFor = (a: AccountSummary): string =>
    a.email || a.key || t('account.multiAccount.unknownEmail');

  return (
    <div className="pt-3 border-t border-gray-200 dark:border-[#263240]">
      <h4 className="text-xs font-semibold text-gray-700 dark:text-gray-200 mb-2">
        {t('account.multiAccount.title')}
      </h4>

      {accounts.length === 0 ? (
        <p className="text-xs text-gray-500 dark:text-gray-400">
          {t('account.multiAccount.empty')}
        </p>
      ) : (
        <ul className="space-y-1.5" role="list">
          {accounts.map((a) => {
            const isActive = a.key === activeKey;
            const isPending = a.key === pendingKey;
            return (
              <li
                key={a.key}
                className={`flex items-center justify-between gap-2 px-3 py-2 rounded-md border
                  ${isActive
                    ? 'border-green-400 dark:border-green-600 bg-green-50 dark:bg-green-900/15'
                    : 'border-gray-300 dark:border-[#455568]'}`}
              >
                <div className="min-w-0 flex items-center gap-2">
                  {isActive && <Check className="w-4 h-4 shrink-0 text-green-600 dark:text-green-400" />}
                  <div className="min-w-0">
                    <div className="text-sm text-gray-900 dark:text-white truncate">{labelFor(a)}</div>
                    <div className="text-[11px] text-gray-500 dark:text-gray-400">
                      {a.tier || '—'}
                      {isActive && ` · ${t('account.multiAccount.active')}`}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {!isActive && (
                    <button
                      type="button"
                      onClick={() => handleSwitch(a.key)}
                      disabled={isPending}
                      className="px-2.5 py-1 rounded-md text-xs font-medium
                                 text-blue-600 dark:text-blue-400 border border-gray-300 dark:border-[#455568]
                                 hover:bg-blue-50 dark:hover:bg-blue-900/20
                                 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                    >
                      {isPending ? t('account.multiAccount.switching') : t('account.multiAccount.switch')}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setPendingRemoval(a)}
                    disabled={isActive || isPending}
                    title={isActive ? t('account.multiAccount.removeActiveDisabled') : t('account.multiAccount.remove')}
                    aria-label={t('account.multiAccount.remove')}
                    className="p-1.5 rounded-md text-gray-500 dark:text-gray-400
                               hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20
                               disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {/* Add account: inline BS-7 login flow */}
      {showAddFlow ? (
        <div className="mt-3 p-3 rounded-md border border-gray-200 dark:border-[#455568]">
          <p className="text-xs text-gray-500 dark:text-gray-400 mb-2">
            {t('account.multiAccount.addAccountHint')}
          </p>
          <ClaudeLoginFlow autoStart onComplete={handleAddComplete} />
          <button
            type="button"
            onClick={() => setShowAddFlow(false)}
            className="mt-2 text-xs text-gray-500 dark:text-gray-400 hover:underline"
          >
            {t('account.multiAccount.cancel')}
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setShowAddFlow(true)}
          className="mt-3 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs
                     text-gray-700 dark:text-gray-200 border border-gray-300 dark:border-[#455568]
                     hover:bg-gray-50 dark:hover:bg-[#263240] transition-colors"
        >
          <Plus className="w-3.5 h-3.5" />
          {t('account.multiAccount.addAccount')}
        </button>
      )}

      <ConfirmModal
        isOpen={pendingRemoval !== null}
        title={t('account.multiAccount.confirmRemoveTitle')}
        message={t('account.multiAccount.confirmRemoveBody', {
          name: pendingRemoval ? labelFor(pendingRemoval) : '',
        })}
        confirmText={t('account.multiAccount.confirmRemove')}
        variant="danger"
        onConfirm={handleRemoveConfirmed}
        onCancel={() => setPendingRemoval(null)}
      />
    </div>
  );
}

export function AccountSettingsSection() {
  const { t } = useTranslation('settings');

  const [accountInfo, setAccountInfo] = useState<AccountInfoResponse | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const subscriptionRateLimit = useChatStore((s) => s.subscriptionRateLimit);
  const usageThrottledUntil = useChatStore((s) => s.usageThrottledUntil);

  // Pull the latest active-account info + usage. On initial mount and page re-entry, force a
  // fresh bootstrap query (refresh) rather than reading the cache — the cache may be stale if
  // a switch happened, the CLI auto-refreshed credentials, or the server restarted with a
  // different credential. When called from an account switch, the switch API response already
  // carries the refreshed account info — use it directly.
  const reloadActiveAccount = useCallback((switchedInfo?: AccountSwitchResponse['accountInfo']) => {
    if (switchedInfo) {
      setAccountInfo(switchedInfo);
      // Account switch: the displayed usage still belongs to the PREVIOUS account. Clear it up
      // front (works even without a live socket) — the getUsage below and the server's
      // post-switch broadcast refill it with the new account's numbers. A failed fetch then
      // leaves the bars in the "unknown" state instead of silently keeping stale figures
      // (the fill below ignores null and never clears, so a late success can't be wiped).
      useChatStore.getState().setSubscriptionRateLimit(null);
    } else {
      accountApi.refresh()
        .then(setAccountInfo)
        // A failed INITIAL load must still leave the spinner: fall through to the logged-out
        // branch (login flow + stored-account list) so the user can re-login or switch. But a
        // failed RE-fetch (add-account/reauth flows re-enter this path) must keep the already
        // displayed card — clobbering it would fake a logout on a transient error.
        .catch(() => setAccountInfo((prev) => prev ?? { account: null, fetchedAt: Date.now() }));
    }
    accountApi.getUsage()
      .then((res) => {
        const chat = useChatStore.getState();
        chat.setUsageThrottledUntil(res.throttledUntil ?? null);
        if (res.rateLimit) chat.setSubscriptionRateLimit(res.rateLimit);
      })
      .catch(() => { /* ignore, UI shows empty state */ });
  }, []);

  useEffect(() => {
    reloadActiveAccount();
  }, [reloadActiveAccount]);

  // Load the stored-account list for this section. Cross-tab sync (switched/removed/logged-out
  // broadcasts, including the stale-usage clears) is NOT wired here — the App mounts
  // accountStore.subscribe() once globally; subscribing again would double-fetch on every event.
  useEffect(() => {
    useAccountStore.getState().fetch();
  }, []);

  // Cross-tab/device logout (BS-8): when any tab logs out, the server broadcasts (io.emit —
  // reaches the originating tab too, AFTER activeKey was cleared) so every tab drops to the
  // login flow instead of showing a now-stale account. Only the section-local card state is
  // handled here — the list refetch and the stale-usage clear are owned by the App-mounted
  // accountStore.subscribe() (they must fire on EVERY route, not just while this section shows).
  useEffect(() => {
    const socket = getSocket();
    const onLoggedOut = () => {
      setAccountInfo({ account: null, fetchedAt: Date.now() });
    };
    socket.on('account:logged-out', onLoggedOut);
    return () => {
      socket.off('account:logged-out', onLoggedOut);
    };
  }, []);

  const handleRefreshAccount = useCallback(async () => {
    setIsRefreshing(true);
    try {
      const [accountRes, usageRes] = await Promise.all([
        accountApi.refresh(),
        accountApi.refreshUsage(),
      ]);
      setAccountInfo(accountRes);
      useChatStore.getState().setUsageThrottledUntil(usageRes.throttledUntil ?? null);
      // The user EXPLICITLY asked for fresh data — unlike the passive fills (which ignore null
      // to avoid clobbering during switch races), a refresh that yields nothing must CLEAR the
      // bars: keeping the old numbers while toasting success would re-stamp stale usage as
      // freshly verified (and hide the throttle notice, which only renders on empty bars).
      useChatStore.getState().setSubscriptionRateLimit(usageRes.rateLimit ?? null);
      if (!accountRes.account) toast.error(t('account.info.refreshFailed'));
      else toast.success(t('account.info.refreshed'));
    } catch {
      toast.error(t('account.info.refreshFailed'));
    } finally {
      setIsRefreshing(false);
    }
  }, [t]);

  // Story BS-7: logout deletes the credentials file (server) and transitions this section
  // to the inline login flow in-place (optimistic — no page navigation).
  const handleLogout = useCallback(() => {
    getSocket().emit('auth:logout');
    // Switch to the inline login flow in-place; usage bars are hidden in the logged-out branch,
    // so the (now stale) cached rate limit is no longer shown.
    setAccountInfo({ account: null, fetchedAt: Date.now() });
    toast.success(t('account.claudeLogout.done'));
  }, [t]);

  // Story BS-7: login completion transitions back to the account-info display with fresh data.
  const handleLoginComplete = useCallback((acct: AccountInfo | null) => {
    setAccountInfo({ account: acct, fetchedAt: Date.now() });
    accountApi.getUsage()
      .then((res) => {
        const chat = useChatStore.getState();
        chat.setUsageThrottledUntil(res.throttledUntil ?? null);
        if (res.rateLimit) chat.setSubscriptionRateLimit(res.rateLimit);
      })
      .catch(() => { /* ignore */ });
    // BS-8: the credential was captured server-side — refresh the multi-account list.
    useAccountStore.getState().fetch();
  }, []);

  const formatFetchedAt = (ts: number | null): string => {
    if (!ts) return t('account.info.never');
    return new Date(ts).toLocaleString();
  };

  // Only a fully authenticated account carries an email. The SDK returns non-null stubs for
  // unauthenticated states (logged-out → `{ tokenSource: 'none' }`; expired token → `{ subscription,
  // apiProvider }` with no email), so key off email presence to show the login flow rather than a
  // half-empty card. The server normalizes this too; this guards a stale/cached response.
  const rawAccount = accountInfo?.account ?? null;
  const account = rawAccount && rawAccount.email ? rawAccount : null;
  const dash = '—';

  // Loading: spinner where the account card will render, but keep the stored-account list
  // actionable — the bootstrap refresh has no client-side deadline, and switching from the
  // list is exactly the rescue path when the active credential is wedged (a switch response
  // carries fresh account info and exits this state).
  if (!accountInfo) {
    return (
      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
          {t('account.info.title')}
        </h3>
        <div className="flex items-center justify-center py-6">
          <Loader2 className="w-5 h-5 animate-spin text-gray-400 dark:text-gray-500" />
        </div>
        <MultiAccountList onActiveChanged={reloadActiveAccount} />
      </section>
    );
  }

  // Logged-out state (AC20): show the inline login flow in place of the account info. Still render
  // the multi-account list below it — credentials for other accounts may remain stored, so the user
  // can switch back into one without re-authenticating (the list shows no active marker here).
  if (!account) {
    return (
      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
          {t('account.info.title')}
        </h3>
        <ClaudeLoginFlow onComplete={handleLoginComplete} />
        <MultiAccountList onActiveChanged={reloadActiveAccount} />
      </section>
    );
  }

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
          {t('account.info.title')}
        </h3>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleRefreshAccount}
            disabled={isRefreshing}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs
                       text-gray-700 dark:text-gray-200 border border-gray-300 dark:border-[#455568]
                       hover:bg-gray-50 dark:hover:bg-[#263240]
                       disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            {isRefreshing ? t('account.info.refreshing') : t('account.info.refresh')}
          </button>
          <button
            type="button"
            onClick={handleLogout}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs
                       text-red-600 dark:text-red-400 border border-gray-300 dark:border-[#455568]
                       hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors"
          >
            <LogOut className="w-3.5 h-3.5" />
            {t('account.claudeLogout.button')}
          </button>
        </div>
      </div>

      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2 text-sm">
        <dt className="text-gray-500 dark:text-gray-400">{t('account.info.email')}</dt>
        <dd className="text-gray-900 dark:text-white break-all">{account?.email || dash}</dd>

        <dt className="text-gray-500 dark:text-gray-400">{t('account.info.subscription')}</dt>
        <dd className="text-gray-900 dark:text-white">{account?.subscriptionType || dash}</dd>

        <dt className="text-gray-500 dark:text-gray-400">{t('account.info.provider')}</dt>
        <dd className="text-gray-900 dark:text-white">{account?.apiProvider || dash}</dd>

        {/* Organization intentionally not shown: it comes only from the CLI's on-disk identity
            cache (`oauthAccount` in ~/.claude.json). The server swaps that cache on switch and
            guards stale readouts, but the guard substitutes store data (email/tier) which has no
            organization — so this field could still flicker stale. The shown fields are safe:
            email/subscription are store-guarded, usage reads the live credential. */}

        <dt className="text-gray-500 dark:text-gray-400">{t('account.info.fetchedAt')}</dt>
        <dd className="text-gray-900 dark:text-white">{formatFetchedAt(accountInfo?.fetchedAt ?? null)}</dd>
      </dl>

      {/* Subscription rate limit progress bars */}
      <div className="pt-2">
        <h4 className="text-xs font-semibold text-gray-700 dark:text-gray-200 mb-2">
          {t('account.info.usage')}
        </h4>
        {subscriptionRateLimit?.fiveHour || subscriptionRateLimit?.sevenDay || subscriptionRateLimit?.scopedWeekly?.length ? (
          <div className="space-y-3">
            {subscriptionRateLimit.fiveHour && (
              <UsageBar
                label={t('account.info.fiveHour')}
                utilization={subscriptionRateLimit.fiveHour.utilization}
                reset={subscriptionRateLimit.fiveHour.reset}
                resetLabel={t('account.info.resetAt', { reset: '' })}
              />
            )}
            {subscriptionRateLimit.sevenDay && (
              <UsageBar
                label={t('account.info.sevenDay')}
                utilization={subscriptionRateLimit.sevenDay.utilization}
                reset={subscriptionRateLimit.sevenDay.reset}
                resetLabel={t('account.info.resetAt', { reset: '' })}
              />
            )}
            {/* Per-model weekly caps: plan-dependent — rendered only when the API reports them. */}
            {subscriptionRateLimit.scopedWeekly?.map((w) => (
              <UsageBar
                key={w.modelName}
                label={t('account.info.scopedWeekly', { model: w.modelName })}
                utilization={w.utilization}
                reset={w.reset}
                resetLabel={t('account.info.resetAt', { reset: '' })}
              />
            ))}
          </div>
        ) : usageThrottledUntil && usageThrottledUntil > Date.now() ? (
          <p className="text-xs text-amber-600 dark:text-amber-400">
            {/* The usage API declared a Retry-After stand-down (frequent requests, e.g. rapid
                account switching). Old numbers must NOT be shown — usage may have changed from
                other devices — so state the limit honestly, with when it resumes. */}
            {t('account.info.usageThrottled', {
              minutes: Math.max(1, Math.ceil((usageThrottledUntil - Date.now()) / 60_000)),
            })}
          </p>
        ) : subscriptionRateLimit ? (
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {/* Data ARRIVED but carries no windows (credit-only response) — "checking…" would be
                a permanent lie here, since nothing further is coming. State it plainly. */}
            {t('account.info.usageNoWindows')}
          </p>
        ) : (
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {/* A subscriber (subscriptionType present) with no usage data is a transient state —
                right after a switch — not a "subscribers only" capability gap. Say "checking…"
                instead of implying they can't have usage at all. */}
            {account?.subscriptionType
              ? t('account.info.usageLoading')
              : t('account.info.usageEmpty')}
          </p>
        )}
      </div>

      {/* Extra-usage credit standing — present only for accounts with a credit signal */}
      {subscriptionRateLimit?.credit && <CreditSection credit={subscriptionRateLimit.credit} />}

      {/* Story BS-8: multi-account list with switch / remove / add */}
      <MultiAccountList onActiveChanged={reloadActiveAccount} />
    </section>
  );
}
