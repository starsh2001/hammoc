/**
 * AccountSettingsSection - Claude Code account info, subscription usage, and
 * multi-account management (Story BS-8).
 */

import { useState, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { RefreshCw, LogIn, LogOut, Check, Plus, Trash2, Loader2, AlertTriangle, ShieldAlert } from 'lucide-react';
import { useChatStore } from '../../stores/chatStore';
import { useAccountStore } from '../../stores/accountStore';
import { useClaudeLoginStore } from '../../stores/loginFlowStore';
import { formatMinorCurrency, formatDateTime, formatTime } from '../../utils/formatters';
import { useClaudeUsageFreshness } from '../../hooks/useClaudeUsageFreshness';
import { accountApi } from '../../services/api/account';
import { ApiError } from '../../services/api/client';
import { getSocket } from '../../services/socket';
import { ClaudeLoginFlow } from '../ClaudeLoginFlow';
import { ConfirmModal } from '../ConfirmModal';
import { UsageBar } from './UsageBar';
import { isCreditDepleted } from '@hammoc/shared';
import type { AccountInfo, AccountInfoResponse, AccountSummary, AccountSwitchResponse, SubscriptionRateLimit } from '@hammoc/shared';

/** The server's logout is a few file operations — this only bounds a reply lost in transit. */
const LOGOUT_ACK_TIMEOUT_MS = 15_000;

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

/**
 * Ledger drift warning (Story BS-18 AC5) — shown only while the server reports drift it could
 * NOT repair itself, which in practice means it could not write the ledger file. Rare by design:
 * the check corrects the pointer on its own everywhere else, and this is the indicator for the
 * one state that does not heal and has no other user-facing recovery.
 *
 * Renders an email when there is one and the STORE KEY otherwise — an owner email is legitimately
 * null for a slot created before any email resolved, and that slot is exactly the one the
 * fingerprint verdict identifies, so email-only rendering would blank the banner in the very
 * case it fires.
 *
 * The action repairs the ledger POINTER and nothing else. It must never switch accounts: during
 * drift the credential file already holds the owner's newer token, and a switch would overwrite
 * it with that slot's older stored copy — turning a repair button into a token-loss button.
 */
function AccountDriftBanner() {
  const { t } = useTranslation('settings');
  const drift = useAccountStore((s) => s.drift);
  const reconcile = useAccountStore((s) => s.reconcile);
  const [isFixing, setIsFixing] = useState(false);

  const handleFix = useCallback(async () => {
    setIsFixing(true);
    try {
      // One round trip decides: the repair answers with the same shape as a list read, so the
      // store's absorbed value already says whether anything is left.
      const remaining = await reconcile();
      if (remaining) toast.warning(t('account.multiAccount.driftStillPresent'));
      else toast.success(t('account.multiAccount.driftFixed'));
    } catch {
      toast.error(t('account.multiAccount.driftFixFailed'));
    } finally {
      setIsFixing(false);
    }
  }, [reconcile, t]);

  if (!drift) return null;

  const actual = drift.actualEmail || drift.actualKey;
  const ledger = drift.ledgerEmail || drift.ledgerKey || t('account.multiAccount.unknownEmail');

  return (
    <div
      role="alert"
      data-testid="account-drift-banner"
      className="flex items-start gap-2 p-3 rounded-md border border-amber-400 dark:border-amber-600
                 bg-amber-50 dark:bg-amber-900/20"
    >
      <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
      <div className="min-w-0 space-y-1">
        <p className="text-xs font-semibold text-amber-800 dark:text-amber-200">
          {t('account.multiAccount.driftTitle')}
        </p>
        {/* Label and value are separate nodes rather than one interpolated sentence: the value
            is the whole point of the banner, and this keeps it addressable on its own. */}
        <p className="text-[11px] text-amber-700 dark:text-amber-300">
          {t('account.multiAccount.driftActual')}{' '}
          <span className="font-medium break-all" data-testid="account-drift-actual">{actual}</span>
        </p>
        <p className="text-[11px] text-amber-700 dark:text-amber-300">
          {t('account.multiAccount.driftLedger')}{' '}
          <span className="font-medium break-all" data-testid="account-drift-ledger">{ledger}</span>
        </p>
        <button
          type="button"
          onClick={handleFix}
          disabled={isFixing}
          className="mt-1 px-2.5 py-1 rounded-md text-xs font-medium
                     text-amber-900 dark:text-amber-100 border border-amber-400 dark:border-amber-600
                     hover:bg-amber-100 dark:hover:bg-amber-900/40
                     disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {isFixing ? t('account.multiAccount.driftFixing') : t('account.multiAccount.driftAction')}
        </button>
      </div>
    </div>
  );
}

/**
 * Multi-account list: active account marked, others switchable/removable, plus "Add account".
 * The logins it asks for (add account, an expired account's re-login) open in the section's
 * login panel under the title, not here.
 */
function MultiAccountList({
  onActiveChanged,
  onRequestLogin,
  loginOpen,
}: {
  onActiveChanged: (switchedInfo?: AccountSwitchResponse['accountInfo']) => void;
  onRequestLogin: () => void;
  loginOpen: boolean;
}) {
  const { t } = useTranslation('settings');
  const accounts = useAccountStore((s) => s.accounts);
  const activeKey = useAccountStore((s) => s.activeKey);
  const pendingKey = useAccountStore((s) => s.pendingKey);
  const switchTo = useAccountStore((s) => s.switchTo);
  const removeAccount = useAccountStore((s) => s.remove);

  const [pendingRemoval, setPendingRemoval] = useState<AccountSummary | null>(null);
  /** The switch the server gated on live engines, plus the counts it reported (BS-18 AC9). */
  const [engineGuard, setEngineGuard] = useState<
    { key: string; liveEngines: number; busyEngines: number } | null
  >(null);

  const handleSwitch = useCallback(
    async (key: string, confirmEngineTeardown?: boolean) => {
      try {
        const { reauthRequired, accountInfo, busyEngines } = await switchTo(key, confirmEngineTeardown);
        if (reauthRequired) {
          toast.warning(t('account.multiAccount.reauthRequired'));
          onRequestLogin(); // expired stored token → offer BS-7 re-login (AC12)
        } else {
          toast.success(t('account.multiAccount.switched'));
        }
        // What actually survived the recycle — a follow-up on the modal's estimate, not the
        // first notice. Those sessions still hold the previous account's token, which is how a
        // ledger drift starts.
        if (busyEngines > 0) {
          toast.warning(t('account.multiAccount.switchGuardBusyToast', { sessions: busyEngines }));
        }
        onActiveChanged(accountInfo ?? undefined);
      } catch (err) {
        // The server distinguishes WHY a switch was refused; collapsing that into one generic
        // failure hides the only recovery path the user has. Every refusal is 409 + a code.
        if (err instanceof ApiError && err.code === 'ACCOUNT_REAUTH_REQUIRED') {
          toast.warning(t('account.multiAccount.switchBlockedReauth'));
          onRequestLogin(); // dead refresh chain → the same BS-7 re-login flow, reused
        } else if (err instanceof ApiError && err.code === 'ACCOUNT_CREDENTIAL_SUSPECT') {
          // No auto-repair and no deletion: the stored entry is kept so a re-login can fix it,
          // which makes a re-login the only way out — say so instead of opening a flow that
          // would sign in over the account the user is trying to reach.
          toast.warning(t('account.multiAccount.switchBlockedSuspect'));
        } else if (err instanceof ApiError && err.code === 'ACCOUNT_ENGINES_ALIVE') {
          // Not a failure — a confirmation gate. The server did nothing at all; confirming
          // re-sends the identical request with the flag set.
          const details = err.details as { liveEngines?: number; busyEngines?: number } | undefined;
          setEngineGuard({
            key,
            liveEngines: details?.liveEngines ?? 0,
            busyEngines: details?.busyEngines ?? 0,
          });
        } else {
          toast.error(t('account.multiAccount.switchFailed'));
        }
      }
    },
    [switchTo, t, onActiveChanged, onRequestLogin],
  );

  const handleEngineTeardownConfirmed = useCallback(() => {
    const target = engineGuard;
    setEngineGuard(null);
    if (target) void handleSwitch(target.key, true);
  }, [engineGuard, handleSwitch]);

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

  const labelFor = (a: AccountSummary): string =>
    a.email || a.key || t('account.multiAccount.unknownEmail');

  return (
    <div className="pt-3 border-t border-gray-200 dark:border-surface-raised">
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
            // One account change at a time (the store refuses overlapping ones): while any row's
            // switch or removal is in flight, every row waits for it.
            const isBusy = pendingKey !== null;
            // The integrity check concluded this slot holds a credential it does not own. The
            // server refuses the switch anyway (409); disabling here is advance notice, not the
            // enforcement. Removal stays available — the user must be able to clean it up — and
            // nothing is deleted automatically, since a re-login is what repairs it.
            const isSuspect = a.credentialSuspect === true;
            return (
              <li
                key={a.key}
                className={`flex items-center justify-between gap-2 px-3 py-2 rounded-md border
                  ${isActive
                    ? 'border-green-400 dark:border-green-600 bg-green-50 dark:bg-green-900/15'
                    : 'border-gray-300 dark:border-surface-line-strong'}`}
              >
                <div className="min-w-0 flex items-center gap-2">
                  {isActive && <Check className="w-4 h-4 shrink-0 text-green-600 dark:text-green-400" />}
                  {isSuspect && (
                    <ShieldAlert
                      className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400"
                      aria-label={t('account.multiAccount.suspectBadge')}
                      data-testid={`account-suspect-${a.key}`}
                    />
                  )}
                  <div className="min-w-0">
                    <div className="text-sm text-gray-900 dark:text-white truncate">{labelFor(a)}</div>
                    <div className="text-[11px] text-gray-500 dark:text-gray-400">
                      {a.tier || '—'}
                      {isActive && <span>{` · ${t('account.multiAccount.active')}`}</span>}
                    </div>
                    {isSuspect && (
                      <div className="text-[11px] text-amber-600 dark:text-amber-400">
                        {t('account.multiAccount.suspectTooltip')}
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {!isActive && (
                    <button
                      type="button"
                      onClick={() => handleSwitch(a.key)}
                      disabled={isBusy || isSuspect}
                      title={isSuspect ? t('account.multiAccount.suspectTooltip') : undefined}
                      className="px-2.5 py-1 rounded-md text-xs font-medium
                                 text-blue-600 dark:text-blue-400 border border-gray-300 dark:border-surface-line-strong
                                 hover:bg-blue-50 dark:hover:bg-blue-900/20
                                 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                    >
                      {isPending ? t('account.multiAccount.switching') : t('account.multiAccount.switch')}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setPendingRemoval(a)}
                    disabled={isActive || isBusy}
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

      {/* Add account: the BS-7 login flow opens in the section's login panel under the title */}
      <button
        type="button"
        onClick={onRequestLogin}
        disabled={loginOpen}
        className="mt-3 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs
                   text-gray-700 dark:text-gray-200 border border-gray-300 dark:border-surface-line-strong
                   hover:bg-gray-50 dark:hover:bg-surface-raised
                   disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
      >
        <Plus className="w-3.5 h-3.5" />
        {t('account.multiAccount.addAccount')}
      </button>

      {/* Live-engine gate (BS-18 AC9). Two layers, because they answer different questions:
          the body says what gets TORN DOWN (idle engines are recycled cleanly, but their
          sessions do restart on the next send — a real cost worth naming), and the sub-block
          says what SURVIVES, which is the only part that can carry the old credential forward.
          With nothing busy the second layer is not rendered at all rather than announcing a
          risk of zero. Separate keys, not one interpolated sentence, for exactly that reason. */}
      <ConfirmModal
        isOpen={engineGuard !== null}
        title={t('account.multiAccount.switchGuardTitle')}
        message={t('account.multiAccount.switchGuardBody', { sessions: engineGuard?.liveEngines ?? 0 })}
        confirmText={t('account.multiAccount.switchGuardConfirm')}
        onConfirm={handleEngineTeardownConfirmed}
        onCancel={() => setEngineGuard(null)}
      >
        {engineGuard && engineGuard.busyEngines > 0 && (
          <p
            className="text-xs text-amber-600 dark:text-amber-400"
            data-testid="switch-guard-busy-warning"
          >
            {t('account.multiAccount.switchGuardBusyWarning', { busy: engineGuard.busyEngines })}
          </p>
        )}
      </ConfirmModal>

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

interface AccountSettingsSectionProps {
  /** The user arrived from the session-expiry banner's re-login action: open the login flow right away. */
  reloginRequested?: boolean;
}

export function AccountSettingsSection({ reloginRequested = false }: AccountSettingsSectionProps) {
  const { t } = useTranslation('settings');

  const [accountInfo, setAccountInfo] = useState<AccountInfoResponse | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const identityGeneration = useAccountStore((s) => s.identityGeneration);
  // What opened the login panel (it only picks the hint — the login itself is the same either
  // way). It lives with the login in the engine's login store (RU-08 v2 #49): a layout swap
  // re-mounts this section, and the panel must come back open over the same login.
  const loginPurpose = useClaudeLoginStore((s) => s.panel);
  const openLoginPanel = useClaudeLoginStore((s) => s.openPanel);
  const closeLoginPanel = useClaudeLoginStore((s) => s.closePanel);
  // An in-app login of this engine is running or showing its outcome (inline or in the panel).
  const loginShown = useClaudeLoginStore((s) => s.phase !== 'idle');
  // Latched at mount: the page clears the request right after handing it over. Before paint, so
  // the panel is there in the first frame.
  const reloginAtMountRef = useRef(reloginRequested);
  useLayoutEffect(() => {
    if (reloginAtMountRef.current) openLoginPanel('relogin');
  }, [openLoginPanel]);
  const loginPanelRef = useRef<HTMLDivElement>(null);
  const subscriptionRateLimit = useChatStore((s) => s.subscriptionRateLimit);
  const usageThrottledUntil = useChatStore((s) => s.usageThrottledUntil);
  const usageFreshness = useClaudeUsageFreshness();

  // Pull the latest active-account info + usage. On initial mount and page re-entry, force a
  // fresh bootstrap query (refresh) rather than reading the cache — the cache may be stale if
  // a switch happened, the CLI auto-refreshed credentials, or the server restarted with a
  // different credential. When called from an account switch or a login, the response already
  // carries the refreshed account info — use it directly. The usage displayed for the previous
  // account was already cleared by the identity change itself (the store's switch, or the
  // switch broadcast a login sends), and the usage fill below is generation-guarded.
  //
  // A bootstrap refresh takes seconds, and switching from the list during it is a designed path
  // (see the loading branch below): an answer that left before the active account changed
  // describes the departed account and is dropped — the change re-reads the card on its own.
  const reloadActiveAccount = useCallback((switchedInfo?: AccountSwitchResponse['accountInfo']) => {
    if (switchedInfo) {
      setAccountInfo(switchedInfo);
    } else {
      const generation = useAccountStore.getState().identityGeneration;
      const current = () => useAccountStore.getState().identityGeneration === generation;
      accountApi.refresh()
        .then((res) => { if (current()) setAccountInfo(res); })
        // A failed INITIAL load must still leave the spinner: fall through to the logged-out
        // branch (login flow + stored-account list) so the user can re-login or switch. But a
        // failed RE-fetch (add-account/reauth flows re-enter this path) must keep the already
        // displayed card — clobbering it would fake a logout on a transient error.
        .catch(() => {
          if (current()) setAccountInfo((prev) => prev ?? { account: null, fetchedAt: Date.now() });
        });
    }
    void useAccountStore.getState().loadUsage();
  }, []);

  useEffect(() => {
    reloadActiveAccount();
  }, [reloadActiveAccount]);

  // The card follows every change of the active credential, wherever it happened — another tab
  // or device switching, logging in or out. Without this the card kept the previous account's
  // email and plan while the usage bars (store-driven) showed the new one's, and its logout
  // button signed out an account other than the one it named. The server updates its cached
  // account info before announcing a change, so the cheap cached read is current. Skips mount:
  // the bootstrap refresh above covers it.
  const followedGenerationRef = useRef(identityGeneration);
  useEffect(() => {
    if (followedGenerationRef.current === identityGeneration) return;
    followedGenerationRef.current = identityGeneration;
    accountApi.get()
      .then((res) => {
        if (useAccountStore.getState().identityGeneration === identityGeneration) setAccountInfo(res);
      })
      .catch(() => { /* keep the card — the next change or a manual refresh corrects it */ });
  }, [identityGeneration]);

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
    // RU-06.1 v2 verify17 new-B: the server filled an account info that held no account (the
    // engine wrote its login identity later) — the card read "Claude login" until reopened.
    const onInfoUpdated = () => {
      const generation = useAccountStore.getState().identityGeneration;
      accountApi.get()
        .then((res) => {
          if (useAccountStore.getState().identityGeneration === generation) setAccountInfo(res);
        })
        .catch(() => { /* keep the card — a manual refresh corrects it */ });
    };
    socket.on('account:logged-out', onLoggedOut);
    socket.on('account:info-updated', onInfoUpdated);
    return () => {
      socket.off('account:logged-out', onLoggedOut);
      socket.off('account:info-updated', onInfoUpdated);
    };
  }, []);

  // Add account and the switch buttons sit at the bottom of the section while the panel opens at
  // the top, so bring it into view whenever something opens it.
  useEffect(() => {
    if (loginPurpose) loginPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [loginPurpose]);

  const openAddAccountLogin = useCallback(() => openLoginPanel('add'), [openLoginPanel]);

  const handleRefreshAccount = useCallback(async () => {
    const generation = useAccountStore.getState().identityGeneration;
    setIsRefreshing(true);
    try {
      const [accountRes, usageRes] = await Promise.all([
        accountApi.refresh(),
        accountApi.refreshUsage(),
      ]);
      // The active account changed while this was in flight: both answers describe the departed
      // one, and the change already re-read the card and the usage.
      if (useAccountStore.getState().identityGeneration !== generation) return;
      setAccountInfo(accountRes);
      const throttledUntil = usageRes.throttledUntil ?? null;
      useChatStore.getState().setUsageThrottledUntil(throttledUntil);
      // The user EXPLICITLY asked for fresh data — unlike the passive fills (which ignore null
      // to avoid clobbering during switch races), the bars take the server's answer as is: a
      // refresh that yields nothing CLEARS them (and so reveals the throttle notice). When the
      // probe merely failed (throttled, an HTTP error), the server answers with its last value
      // within the same freshness bound every other read uses, so the bars stay — and the toast
      // says the value was NOT verified just now instead of re-stamping it as freshly checked
      // (RU-06.2 verify11 new-A). That value carries its own read time, so it neither lifts the
      // stand-down written just above nor looks current: the bars fade (RU-06.2 v2 #26).
      useChatStore.getState().setSubscriptionRateLimit(usageRes.rateLimit ?? null);
      if (!accountRes.account) toast.error(t('account.info.refreshFailed'));
      else if (!usageRes.probeFailed) toast.success(t('account.info.refreshed'));
      else if (!usageRes.rateLimit) toast.warning(t('account.info.refreshedUsageUnchecked'));
      else if (throttledUntil && throttledUntil > Date.now()) {
        toast.warning(t('account.info.refreshedUsageKeptRetry', {
          minutes: Math.max(1, Math.ceil((throttledUntil - Date.now()) / 60_000)),
        }));
      } else toast.warning(t('account.info.refreshedUsageKept'));
    } catch {
      toast.error(t('account.info.refreshFailed'));
    } finally {
      setIsRefreshing(false);
    }
  }, [t]);

  // Story BS-7: logout deletes the credentials file (server) and transitions this section to the
  // inline login flow in-place (no page navigation) — once the server says it did. Deleting the
  // file can fail (a Windows file lock), and the credential then stays live: chats keep running
  // on it, so showing "signed out" would be false. The server answers this request directly
  // rather than on the login flow's error channel, which a login panel on screen would claim.
  const handleLogout = useCallback(() => {
    const socket = getSocket();
    if (!socket.connected) {
      toast.error(t('account.claudeLogout.failed'));
      return;
    }
    setIsLoggingOut(true);
    // socket.io never calls a deadline-less ack whose request or reply died with the connection
    // (a half-open link, a server restart mid-request), which left the button locked for as long
    // as the page stayed open.
    socket.timeout(LOGOUT_ACK_TIMEOUT_MS).emit('auth:logout', (err, result) => {
      setIsLoggingOut(false);
      if (err) {
        // No answer: the logout may or may not have happened, so neither toast would be honest.
        // Ask the server over HTTP who is signed in now — the cache is cleared before the reply.
        accountApi.get()
          .then((res) => {
            setAccountInfo(res);
            if (res.account?.email) toast.error(t('account.claudeLogout.failed'));
            else toast.success(t('account.claudeLogout.done'));
          })
          .catch(() => toast.error(t('account.claudeLogout.unconfirmed')));
        return;
      }
      if (!result.ok) {
        toast.error(t('account.claudeLogout.failed'));
        return;
      }
      // Usage bars are hidden in the logged-out branch, and the logout broadcast clears them.
      setAccountInfo({ account: null, fetchedAt: Date.now() });
      toast.success(t('account.claudeLogout.done'));
    });
  }, [t]);

  // Login completion — the logged-out branch's inline flow, or the login panel (a re-login of
  // the signed-in account or an added one). The server captures the credential on auth:complete
  // (into the same slot when the account is the same, which is what pushes the session's hard
  // deadline back) and announces the login as a switch, so the app-wide identity — the plan that
  // decides model billing, the usage — follows it in every tab. The flow already delivers the
  // fresh account info for the card — reuse it instead of a second bootstrap query; a missing
  // payload refreshes without faking a logout on a failed read.
  const handleLoginComplete = useCallback((acct: AccountInfo | null) => {
    closeLoginPanel();
    useAccountStore.getState().fetch();
    reloadActiveAccount(acct ? { account: acct, fetchedAt: Date.now() } : undefined);
  }, [reloadActiveAccount, closeLoginPanel]);

  const formatFetchedAt = (ts: number | null): string => {
    if (!ts) return t('account.info.never');
    return formatDateTime(ts);
  };

  // Only a fully authenticated account carries an email. The SDK returns non-null stubs for
  // unauthenticated states (logged-out → `{ tokenSource: 'none' }`; expired token → `{ subscription,
  // apiProvider }` with no email), so key off email presence to show the login flow rather than a
  // half-empty card. The server normalizes this too; this guards a stale/cached response.
  const rawAccount = accountInfo?.account ?? null;
  const account = rawAccount && rawAccount.email ? rawAccount : null;
  const dash = '—';

  // Every login this section opens — re-login from the header or the expiry banner, add account,
  // an expired account's re-login from the list — lands in this one panel right under the title,
  // in every state below: arriving from the banner lands on it rather than below the fold, and
  // the form never shows in two places (or twice at once).
  const loginPanel = loginPurpose && (
    <div
      ref={loginPanelRef}
      className="p-3 rounded-md border border-gray-200 dark:border-surface-line-strong"
      data-testid="claude-login-panel"
    >
      <p className="text-xs text-gray-500 dark:text-gray-400 mb-2">
        {loginPurpose === 'relogin' ? t('account.claudeRelogin.hint') : t('account.multiAccount.addAccountHint')}
      </p>
      <ClaudeLoginFlow autoStart onComplete={handleLoginComplete} />
      <button
        type="button"
        onClick={closeLoginPanel}
        className="mt-2 text-xs text-gray-500 dark:text-gray-400 hover:underline"
      >
        {t('account.multiAccount.cancel')}
      </button>
    </div>
  );
  // The three branches below place the list at a different child position of the same
  // <section>. Unkeyed, React pairs children by position, so the arriving account info (or a
  // failed bootstrap) would remount the list and drop its open switch-guard / remove
  // confirmation — and a 409 answering after the branch change would land on the discarded
  // instance. The fixed key lets React carry the one list across branches.
  const accountList = (
    <MultiAccountList
      key="multi-account-list"
      onActiveChanged={reloadActiveAccount}
      onRequestLogin={openAddAccountLogin}
      loginOpen={loginPurpose !== null}
    />
  );

  // Loading: spinner where the account card will render, but keep the stored-account list
  // actionable — the bootstrap refresh has no client-side deadline, and switching from the
  // list is exactly the rescue path when the active credential is wedged (a switch response
  // carries fresh account info and exits this state).
  // A login in flight keeps its screen through the loading state (RU-08 v2 #49): a layout swap
  // re-mounts this section loading, and the login screen must mount in that same commit or the
  // login store reads the swap as leaving and ends the login.
  if (!accountInfo) {
    return (
      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
          {t('account.info.title')}
        </h3>
        {loginPurpose ? loginPanel : loginShown && <ClaudeLoginFlow onComplete={handleLoginComplete} />}
        <AccountDriftBanner />
        <div className="flex items-center justify-center py-6">
          <Loader2 className="w-5 h-5 animate-spin text-gray-400 dark:text-gray-500" />
        </div>
        {accountList}
      </section>
    );
  }

  // Logged-out state (AC20): show the inline login flow in place of the account info — the login
  // panel takes its place once something asks for a login. Still render the multi-account list
  // below it — credentials for other accounts may remain stored, so the user can switch back
  // into one without re-authenticating (the list shows no active marker here).
  if (!account) {
    return (
      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
          {t('account.info.title')}
        </h3>
        {loginPurpose ? loginPanel : <ClaudeLoginFlow onComplete={handleLoginComplete} />}
        <AccountDriftBanner />
        {accountList}
      </section>
    );
  }

  return (
    <section className="space-y-3">
      {/* Wraps on narrow screens: three actions next to the title overflow a phone-width card. */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
          {t('account.info.title')}
        </h3>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleRefreshAccount}
            disabled={isRefreshing}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs
                       text-gray-700 dark:text-gray-200 border border-gray-300 dark:border-surface-line-strong
                       hover:bg-gray-50 dark:hover:bg-surface-raised
                       disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            {isRefreshing ? t('account.info.refreshing') : t('account.info.refresh')}
          </button>
          <button
            type="button"
            onClick={() => openLoginPanel('relogin')}
            disabled={loginPurpose !== null}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs
                       text-blue-600 dark:text-blue-400 border border-gray-300 dark:border-surface-line-strong
                       hover:bg-blue-50 dark:hover:bg-blue-900/20
                       disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            <LogIn className="w-3.5 h-3.5" />
            {t('account.claudeRelogin.button')}
          </button>
          <button
            type="button"
            onClick={handleLogout}
            disabled={isLoggingOut}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs
                       text-red-600 dark:text-red-400 border border-gray-300 dark:border-surface-line-strong
                       hover:bg-red-50 dark:hover:bg-red-900/20
                       disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            <LogOut className="w-3.5 h-3.5" />
            {t('account.claudeLogout.button')}
          </button>
        </div>
      </div>

      {loginPanel}

      <AccountDriftBanner />

      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2 text-sm">
        <dt className="text-gray-500 dark:text-gray-400">{t('account.info.email')}</dt>
        <dd className="text-gray-900 dark:text-white break-all">{account?.email || dash}</dd>

        <dt className="text-gray-500 dark:text-gray-400">{t('account.info.subscription')}</dt>
        <dd className="text-gray-900 dark:text-white">{account?.subscriptionType || dash}</dd>

        <dt className="text-gray-500 dark:text-gray-400">{t('account.info.provider')}</dt>
        <dd className="text-gray-900 dark:text-white">{account?.apiProvider || dash}</dd>

        {/* Organization intentionally not shown: it comes only from the CLI's on-disk identity
            cache (`oauthAccount` in ~/.claude.json). The server swaps that cache on switch and
            reconciles stale readouts, but the reconciliation answers with the identity of
            whoever OWNS the live credential — a slot key, an email and a tier, never an
            organization — so this field could still flicker stale. The shown fields are safe:
            email/subscription follow the live credential's owner, and usage reads that same
            credential, so the card and the bars can never name two different accounts. */}

        <dt className="text-gray-500 dark:text-gray-400">{t('account.info.fetchedAt')}</dt>
        <dd className="text-gray-900 dark:text-white">{formatFetchedAt(accountInfo?.fetchedAt ?? null)}</dd>
      </dl>

      {/* Subscription rate limit progress bars */}
      <div className="pt-2">
        <h4 className="text-xs font-semibold text-gray-700 dark:text-gray-200 mb-2">
          {t('account.info.usage')}
          {usageFreshness.checkedAt !== null && (
            <span className="ml-2 font-normal text-gray-500 dark:text-gray-400" data-testid="usage-checked-at">
              {t('common:usage.checkedAt', {
                time: formatTime(usageFreshness.checkedAt, { hour: '2-digit', minute: '2-digit' }),
              })}
            </span>
          )}
        </h4>
        {subscriptionRateLimit?.fiveHour || subscriptionRateLimit?.sevenDay || subscriptionRateLimit?.scopedWeekly?.length ? (
          <>
          {/* The numbers stay while the usage API is stood down or the value has outlived the
              freshness bound — faded, with the stand-down notice under them — instead of being
              hidden or passed off as current (RU-06.2 v2 #26, owner answer Q62 ⓑ). The judgment
              is the chat input bar's, so the two screens can't disagree. */}
          <div
            className={`space-y-3 transition-opacity ${usageFreshness.stale ? 'opacity-50' : ''}`}
            data-testid="account-usage-bars"
            data-stale={usageFreshness.stale ? 'true' : undefined}
          >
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
          {usageFreshness.stale && (
            <p className="mt-2 text-xs text-amber-600 dark:text-amber-400" data-testid="account-usage-stale">
              {usageFreshness.retryMinutes !== null
                ? t('common:usage.staleRetry', { minutes: usageFreshness.retryMinutes })
                : t('common:usage.stale')}
            </p>
          )}
          </>
        ) : usageThrottledUntil && usageThrottledUntil > Date.now() ? (
          <p className="text-xs text-amber-600 dark:text-amber-400">
            {/* The usage API is stood down (a Retry-After window or the 429 backoff) and there are
                no numbers to show — state the limit honestly, with when it resumes, instead of an
                open-ended "checking…". Numbers held over a stand-down are shown above, faded. */}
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
      {accountList}
    </section>
  );
}
