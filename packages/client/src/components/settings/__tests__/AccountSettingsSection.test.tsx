/**
 * Story BS-8: AccountSettingsSection multi-account UI tests.
 * Asserts the account list renders the active indicator + switch/remove buttons and that
 * the remove button is disabled on the active account (AC8).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import type { AccountListResponse, SubscriptionRateLimit } from '@hammoc/shared';
import { AccountSettingsSection } from '../AccountSettingsSection';
import { formatMinorCurrency } from '../../../utils/formatters';
import { accountApi } from '../../../services/api/account';
import { accountsApi } from '../../../services/api/accountsApi';
import { useChatStore } from '../../../stores/chatStore';
import { useAccountStore } from '../../../stores/accountStore';

// Passthrough translation so assertions are key-based, not locale-coupled. The import graph
// reaches the real i18n init module (chatStore imports it), which calls
// `.use(initReactI18next)` at module load — the mock must provide it or the suite fails to load.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('../../../services/api/account', () => ({
  accountApi: {
    get: vi.fn(),
    getUsage: vi.fn(),
    refresh: vi.fn(),
    refreshUsage: vi.fn(),
  },
}));

vi.mock('../../../services/api/accountsApi', () => ({
  accountsApi: { list: vi.fn(), switch: vi.fn(), remove: vi.fn() },
}));

// Shared socket stub with real socket.io semantics: MULTIPLE handlers per event (the section
// and the app-level store subscription both listen to account:logged-out — a single-slot
// record would silently drop one), off() really detaches, and the record is wiped per test so
// a stale closure from a previous test's unmounted component is never invocable.
const { mockSocket, socketHandlers, fireSocketEvent } = vi.hoisted(() => {
  const socketHandlers: Record<string, Array<(...args: unknown[]) => void>> = {};
  const mockSocket = {
    on: (event: string, handler: (...args: unknown[]) => void) => {
      (socketHandlers[event] ??= []).push(handler);
    },
    off: (event: string, handler: (...args: unknown[]) => void) => {
      socketHandlers[event] = (socketHandlers[event] ?? []).filter((h) => h !== handler);
    },
    emit: () => {},
  };
  const fireSocketEvent = (event: string, ...args: unknown[]) => {
    for (const handler of socketHandlers[event] ?? []) handler(...args);
  };
  return { mockSocket, socketHandlers, fireSocketEvent };
});
vi.mock('../../../services/socket', () => ({
  getSocket: () => mockSocket,
}));

// Avoid mounting the real login flow (it drives a socket handshake); the button lets tests
// simulate a completed login delivering the fresh account payload.
vi.mock('../../ClaudeLoginFlow', () => ({
  ClaudeLoginFlow: ({ onComplete }: { onComplete?: (acct: unknown) => void }) => (
    <button
      type="button"
      data-testid="login-flow"
      onClick={() => onComplete?.({ email: 'new@example.com', subscriptionType: 'pro', apiProvider: 'firstParty' })}
    />
  ),
}));

const mockedAccountGet = vi.mocked(accountApi.get);
const mockedAccountRefresh = vi.mocked(accountApi.refresh);
const mockedAccountUsage = vi.mocked(accountApi.getUsage);
const mockedList = vi.mocked(accountsApi.list);
const mockedSwitch = vi.mocked(accountsApi.switch);

const twoAccounts: AccountListResponse = {
  activeKey: 'a@example.com',
  accounts: [
    { key: 'a@example.com', email: 'a@example.com', tier: 'max', active: true, lastUsedAt: 1 },
    { key: 'b@example.com', email: 'b@example.com', tier: 'pro', active: false, lastUsedAt: 2 },
  ],
};

describe('AccountSettingsSection — multi-account', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Wipe recorded socket handlers: RTL auto-cleanup detaches via off(), but a belt against
    // any leaked closure mutating shared stores from a previous test.
    Object.keys(socketHandlers).forEach((k) => { socketHandlers[k] = []; });
    // The module-level chat store carries usage state across tests — reset for independence.
    useChatStore.setState({ subscriptionRateLimit: null, usageThrottledUntil: null });
    const activeInfo = {
      account: { email: 'a@example.com', subscriptionType: 'max', apiProvider: 'firstParty' },
      fetchedAt: Date.now(),
    };
    mockedAccountGet.mockResolvedValue(activeInfo);
    // The section mounts with a forced refresh (not the cached GET) — see reloadActiveAccount.
    mockedAccountRefresh.mockResolvedValue(activeInfo);
    mockedAccountUsage.mockResolvedValue({ rateLimit: null });
    mockedList.mockResolvedValue(twoAccounts);
  });

  it('a logout broadcast refetches the stored-account list and clears the displayed usage', async () => {
    // Usage numbers belong to the departing credential — they must not linger after logout.
    useChatStore.getState().setSubscriptionRateLimit({
      fiveHour: { utilization: 0.42, reset: null, status: 'normal' },
    });
    // In production the App mounts the account store subscription globally (it owns the list
    // refetch + usage clear on logout, independent of any page); mirror that here.
    const unsubscribe = useAccountStore.getState().subscribe();
    try {
      render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.getAllByText('a@example.com').length).toBeGreaterThan(0));
      const listCallsBefore = mockedList.mock.calls.length;

      // Server confirms the logout (io.emit reaches this tab too, AFTER activeKey was cleared).
      act(() => fireSocketEvent('account:logged-out'));

      await waitFor(() => expect(screen.getByTestId('login-flow')).toBeInTheDocument());
      // The list is refetched so its active marker reflects the cleared activeKey — otherwise
      // the just-logged-out account would keep hiding its own Switch button.
      expect(mockedList.mock.calls.length).toBeGreaterThan(listCallsBefore);
      // And the departed account's usage/credit is dropped, not left for the next login to inherit.
      expect(useChatStore.getState().subscriptionRateLimit).toBeNull();
    } finally {
      unsubscribe();
    }
  });

  it('add-account completion reuses the delivered account info instead of a second bootstrap refresh', async () => {
    render(<AccountSettingsSection />);
    await waitFor(() => expect(screen.getByText('account.multiAccount.addAccount')).toBeInTheDocument());
    const refreshCallsAfterMount = mockedAccountRefresh.mock.calls.length;

    fireEvent.click(screen.getByText('account.multiAccount.addAccount'));
    fireEvent.click(screen.getByTestId('login-flow')); // completes with the fresh payload

    // The delivered payload lands in the top card directly…
    await waitFor(() => expect(screen.getAllByText('new@example.com').length).toBeGreaterThan(0));
    // …without firing the expensive bootstrap query a second time.
    expect(mockedAccountRefresh.mock.calls.length).toBe(refreshCallsAfterMount);
  });

  it('keeps the stored-account list actionable during the initial loading phase', async () => {
    // The bootstrap refresh has no client-side deadline; if it hangs, switching from the list
    // is the rescue path — so the list must render alongside the spinner, not after it.
    mockedAccountRefresh.mockImplementation(() => new Promise(() => { /* never settles */ }));
    render(<AccountSettingsSection />);
    await waitFor(() => expect(screen.getByText('account.multiAccount.title')).toBeInTheDocument());
    expect(screen.getByText('b@example.com')).toBeInTheDocument();
    // Still loading: neither the account card nor the login flow is shown yet.
    expect(screen.queryByText('account.info.email')).not.toBeInTheDocument();
    expect(screen.queryByTestId('login-flow')).not.toBeInTheDocument();
  });

  it('falls back to the login flow (not an eternal spinner) when the bootstrap refresh fails', async () => {
    // The initial refresh rejecting must exit the loading state: the logged-out branch keeps the
    // login flow AND the stored-account list actionable — exactly the state where the active
    // credential is broken and switching/re-login is the way out.
    mockedAccountRefresh.mockRejectedValue(new Error('bootstrap failed'));
    render(<AccountSettingsSection />);
    await waitFor(() => expect(screen.getByTestId('login-flow')).toBeInTheDocument());
    expect(screen.getByText('account.multiAccount.title')).toBeInTheDocument();
  });

  it('keeps the displayed account card when a LATER refresh fails (no false logout)', async () => {
    // Regression guard: the initial-load fallback must never clobber an already displayed
    // card — a transient refresh failure (add-account / reauth flows re-enter the refresh
    // path) is not a logout.
    mockedSwitch.mockResolvedValue({
      success: true,
      activeKey: 'a@example.com',
      reauthRequired: true, // switch response carries no accountInfo → refresh path
      accounts: twoAccounts.accounts,
      accountInfo: undefined,
    });

    render(<AccountSettingsSection />);
    await waitFor(() => expect(screen.getAllByText('a@example.com').length).toBeGreaterThan(0));

    // From now on every refresh fails.
    mockedAccountRefresh.mockRejectedValue(new Error('transient'));
    fireEvent.click(screen.getByText('account.multiAccount.switch'));

    // The reauth hint appears (add flow opens), but the top card must NOT flip to the
    // login-only logged-out branch — the account info stays displayed.
    await waitFor(() => expect(screen.getByText('account.multiAccount.addAccountHint')).toBeInTheDocument());
    expect(screen.getByText('account.info.email')).toBeInTheDocument();
    expect(screen.queryByTestId('login-flow')).toBeInTheDocument(); // inline add flow only
    expect(screen.getByText('account.claudeLogout.button')).toBeInTheDocument(); // card intact
  });

  it('renders the account list with both stored accounts', async () => {
    render(<AccountSettingsSection />);
    await waitFor(() => expect(screen.getByText('account.multiAccount.title')).toBeInTheDocument());
    expect(screen.getAllByText('a@example.com').length).toBeGreaterThan(0);
    expect(screen.getByText('b@example.com')).toBeInTheDocument();
  });

  it('shows a Switch button only for the inactive account', async () => {
    render(<AccountSettingsSection />);
    await waitFor(() => expect(screen.getByText('b@example.com')).toBeInTheDocument());
    // Exactly one "Switch" button (for b@), none for the active a@.
    const switchButtons = screen.getAllByText('account.multiAccount.switch');
    expect(switchButtons).toHaveLength(1);
  });

  it('disables the Remove button on the active account, enables it on the inactive one (AC8)', async () => {
    render(<AccountSettingsSection />);
    await waitFor(() => expect(screen.getByText('b@example.com')).toBeInTheDocument());

    // Both rows expose a remove control (aria-label = key); active one disabled.
    const removeButtons = screen.getAllByLabelText('account.multiAccount.remove');
    expect(removeButtons).toHaveLength(2);

    const [activeRemove, inactiveRemove] = removeButtons;
    expect(activeRemove).toBeDisabled();
    expect(inactiveRemove).not.toBeDisabled();
  });

  it('clears the usage bars immediately on switch (stale-usage guard)', async () => {
    // Bars show the CURRENT (pre-switch) account's numbers.
    const staleUsage: SubscriptionRateLimit = {
      fiveHour: { utilization: 0.42, reset: 'r', status: 'normal' },
    };
    useChatStore.getState().setSubscriptionRateLimit(staleUsage);
    mockedSwitch.mockResolvedValue({
      success: true,
      activeKey: 'b@example.com',
      reauthRequired: false,
      accounts: [
        { key: 'a@example.com', email: 'a@example.com', tier: 'max', active: false, lastUsedAt: 1 },
        { key: 'b@example.com', email: 'b@example.com', tier: 'pro', active: true, lastUsedAt: 3 },
      ],
      accountInfo: {
        account: { email: 'b@example.com', subscriptionType: 'pro', apiProvider: 'firstParty' },
        fetchedAt: Date.now(),
      },
    });

    render(<AccountSettingsSection />);
    await waitFor(() => expect(screen.getByText('b@example.com')).toBeInTheDocument());

    fireEvent.click(screen.getByText('account.multiAccount.switch'));

    // Usage drops to "unknown" (null) instead of keeping the previous account's figures; the
    // refill comes from the post-switch fetch/broadcast (mocked getUsage returns null here, so
    // the bars must stay cleared rather than resurrecting the stale numbers).
    await waitFor(() =>
      expect(useChatStore.getState().subscriptionRateLimit).toBeNull(),
    );
    // A subscriber with no usage data shows the transient "checking…" copy, not the
    // "subscribers only" message (the account IS a subscriber — the data is just in flight).
    expect(screen.getByText('account.info.usageLoading')).toBeInTheDocument();
    // And the top card follows the switch response — b@ now appears in BOTH the top card
    // email row and the account list row.
    await waitFor(() => expect(screen.getAllByText('b@example.com')).toHaveLength(2));
  });

  it('renders model-scoped weekly bars and the credit standing when the API reports them', async () => {
    useChatStore.getState().setSubscriptionRateLimit({
      fiveHour: { utilization: 0.02, reset: null, status: 'normal' },
      scopedWeekly: [{ modelName: 'Fable', utilization: 0.21, reset: null }],
      credit: {
        usedMinor: 12537,
        limitMinor: 20000,
        utilization: 0.63,
        currency: 'USD',
        exponent: 2,
        enabled: false,
        disabledReason: 'out_of_credits',
      },
    });

    render(<AccountSettingsSection />);
    await waitFor(() => expect(screen.getByText('account.info.scopedWeekly')).toBeInTheDocument());
    expect(screen.getByText('account.info.credit')).toBeInTheDocument();
    // Amount-first rows (claude.ai usage-settings style): the spend amount is the bar's label
    // and the cap is its own value row — raw formatted values, locale-independent via the
    // same formatter.
    const used = formatMinorCurrency(12537, 'USD', 2);
    const limit = formatMinorCurrency(20000, 'USD', 2);
    expect(screen.getByText(used)).toBeInTheDocument();
    expect(screen.getByText(limit)).toBeInTheDocument();
    // Disabled by credit exhaustion → the honest amber notice, not a generic "off".
    expect(screen.getByText('account.info.creditOutOfCredits')).toBeInTheDocument();
    // No balance lookup result → the balance line is omitted (no fabricated zero).
    expect(screen.queryByTestId('credit-balance')).not.toBeInTheDocument();
  });

  it('renders the current-balance row with the formatted overdraft amount in the alarm color', async () => {
    useChatStore.getState().setSubscriptionRateLimit({
      fiveHour: { utilization: 0.02, reset: null, status: 'normal' },
      credit: {
        usedMinor: 12537,
        balanceMinor: -2032,
        limitMinor: 20000,
        utilization: 0.63,
        currency: 'USD',
        exponent: 2,
        enabled: false,
        disabledReason: 'out_of_credits',
      },
    });

    render(<AccountSettingsSection />);
    await waitFor(() => expect(screen.getByTestId('credit-balance')).toBeInTheDocument());
    // The balance row renders the RAW formatted amount (value-first row, claude.ai style) —
    // assert the exact negative-overdraft rendering, locale-independent via the same formatter.
    expect(screen.getByTestId('credit-balance').textContent).toBe(formatMinorCurrency(-2032, 'USD', 2));
    // Overdraft (-2032¢) renders in the alarm color.
    expect(screen.getByTestId('credit-balance').className).toContain('text-red-600');
  });

  it('omits scoped bars and the credit section entirely when the account has neither', async () => {
    useChatStore.getState().setSubscriptionRateLimit({
      fiveHour: { utilization: 0.33, reset: null, status: 'normal' },
      sevenDay: { utilization: 0.42, reset: null, status: 'normal' },
    });

    render(<AccountSettingsSection />);
    await waitFor(() => expect(screen.getByText('account.info.fiveHour')).toBeInTheDocument());
    expect(screen.queryByText('account.info.scopedWeekly')).not.toBeInTheDocument();
    expect(screen.queryByText('account.info.credit')).not.toBeInTheDocument();
  });

  it('shows the disabled notice only when the API asserted disablement (explicit false or a reason)', async () => {
    // Unknown flag + explicit reason → the reason itself asserts disablement: notice shows.
    useChatStore.getState().setSubscriptionRateLimit({
      fiveHour: { utilization: 0.02, reset: null, status: 'normal' },
      credit: { usedMinor: 500, limitMinor: null, currency: 'USD', exponent: 2, disabledReason: 'out_of_credits' },
    });
    const { unmount } = render(<AccountSettingsSection />);
    await waitFor(() => expect(screen.getByText('account.info.credit')).toBeInTheDocument());
    expect(screen.getByText('account.info.creditOutOfCredits')).toBeInTheDocument();
    unmount();

    // Wholly unknown (no flag, no reason) → no affirmative "turned off" claim.
    useChatStore.getState().setSubscriptionRateLimit({
      fiveHour: { utilization: 0.02, reset: null, status: 'normal' },
      credit: { usedMinor: 500, limitMinor: null, currency: 'USD', exponent: 2, disabledReason: null },
    });
    render(<AccountSettingsSection />);
    await waitFor(() => expect(screen.getByText('account.info.credit')).toBeInTheDocument());
    expect(screen.queryByText('account.info.creditOutOfCredits')).not.toBeInTheDocument();
    expect(screen.queryByText('account.info.creditDisabled')).not.toBeInTheDocument();
  });

  it('explains an active usage-API throttle window honestly instead of stale numbers or "checking…"', async () => {
    // The usage endpoint declared a Retry-After stand-down (e.g. after rapid switching): the
    // response carries no data but does carry the window end.
    mockedAccountUsage.mockResolvedValue({ rateLimit: null, throttledUntil: Date.now() + 290_000 });

    render(<AccountSettingsSection />);
    await waitFor(() =>
      expect(screen.getByText('account.info.usageThrottled')).toBeInTheDocument(),
    );
    // Old figures must NOT resurface while throttled (usage may have changed on other devices).
    expect(useChatStore.getState().subscriptionRateLimit).toBeNull();
  });
});
