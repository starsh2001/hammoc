/**
 * Story BS-8: AccountSettingsSection multi-account UI tests.
 * Asserts the account list renders the active indicator + switch/remove buttons and that
 * the remove button is disabled on the active account (AC8).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, act, within } from '@testing-library/react';
import type { AccountDriftEvent, AccountListResponse, SubscriptionRateLimit } from '@hammoc/shared';
import { AccountSettingsSection } from '../AccountSettingsSection';
import { formatMinorCurrency } from '../../../utils/formatters';
import { accountApi } from '../../../services/api/account';
import { ApiError } from '../../../services/api/client';
import { accountsApi } from '../../../services/api/accountsApi';
import { useChatStore } from '../../../stores/chatStore';
import { useAccountStore } from '../../../stores/accountStore';
import { useClaudeLoginStore } from '../../../stores/loginFlowStore';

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
  accountsApi: { list: vi.fn(), switch: vi.fn(), remove: vi.fn(), reconcile: vi.fn() },
}));

// Toasts are the whole observable difference between the refusal branches, so they have to be
// inspectable rather than fire-and-forget.
const { toastMock } = vi.hoisted(() => ({
  toastMock: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn(), dismiss: vi.fn() },
}));
vi.mock('sonner', () => ({ toast: toastMock }));

// Shared socket stub with real socket.io semantics: MULTIPLE handlers per event (the section
// and the app-level store subscription both listen to account:logged-out — a single-slot
// record would silently drop one), off() really detaches, and the record is wiped per test so
// a stale closure from a previous test's unmounted component is never invocable.
const { mockSocket, socketHandlers, fireSocketEvent, emitted } = vi.hoisted(() => {
  const socketHandlers: Record<string, Array<(...args: unknown[]) => void>> = {};
  // What the section sent, ack callbacks included, so a test can answer as the server.
  const emitted: Array<{ event: string; args: unknown[]; timeoutMs?: number }> = [];
  const mockSocket = {
    connected: true,
    on: (event: string, handler: (...args: unknown[]) => void) => {
      (socketHandlers[event] ??= []).push(handler);
    },
    off: (event: string, handler: (...args: unknown[]) => void) => {
      socketHandlers[event] = (socketHandlers[event] ?? []).filter((h) => h !== handler);
    },
    emit: (event: string, ...args: unknown[]) => {
      emitted.push({ event, args });
    },
    // socket.io's deadline-bound emit: the ack then takes (err, ...reply). The deadline is
    // recorded and its expiry is the test's to simulate.
    timeout: (ms: number) => ({
      emit: (event: string, ...args: unknown[]) => {
        emitted.push({ event, args, timeoutMs: ms });
      },
    }),
  };
  const fireSocketEvent = (event: string, ...args: unknown[]) => {
    for (const handler of socketHandlers[event] ?? []) handler(...args);
  };
  return { mockSocket, socketHandlers, fireSocketEvent, emitted };
});
vi.mock('../../../services/socket', () => ({
  getSocket: () => mockSocket,
}));

// Avoid mounting the real login flow (it drives a socket handshake); the button lets tests
// simulate a completed login delivering the fresh account payload, and `data-autostart` shows
// whether the flow would begin on its own (spawning the server-side login session).
vi.mock('../../ClaudeLoginFlow', () => ({
  ClaudeLoginFlow: ({ onComplete, autoStart }: { onComplete?: (acct: unknown) => void; autoStart?: boolean }) => (
    <button
      type="button"
      data-testid="login-flow"
      data-autostart={String(!!autoStart)}
      onClick={() => onComplete?.({ email: 'new@example.com', subscriptionType: 'pro', apiProvider: 'firstParty' })}
    />
  ),
}));

const mockedAccountGet = vi.mocked(accountApi.get);
const mockedAccountRefresh = vi.mocked(accountApi.refresh);
const mockedAccountUsage = vi.mocked(accountApi.getUsage);
const mockedList = vi.mocked(accountsApi.list);
const mockedSwitch = vi.mocked(accountsApi.switch);
const mockedReconcile = vi.mocked(accountsApi.reconcile);

const twoAccounts: AccountListResponse = {
  activeKey: 'a@example.com',
  accounts: [
    { key: 'a@example.com', email: 'a@example.com', tier: 'max', active: true, lastUsedAt: 1 },
    { key: 'b@example.com', email: 'b@example.com', tier: 'pro', active: false, lastUsedAt: 2 },
  ],
};

const drift: AccountDriftEvent = {
  actualKey: 'b@example.com',
  actualEmail: 'b@example.com',
  ledgerKey: 'a@example.com',
  ledgerEmail: 'a@example.com',
};

describe('AccountSettingsSection — multi-account', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The account store is a module-global singleton — a drift raised by one case would
    // otherwise still be on screen in the next.
    useAccountStore.setState({ accounts: [], activeKey: null, pendingKey: null, drift: null });
    // The login panel lives in the login store (RU-08 v2 #49) — close what a test left open.
    useClaudeLoginStore.getState().closePanel();
    emitted.length = 0;
    // Wipe recorded socket handlers: RTL auto-cleanup detaches via off(), but a belt against
    // any leaked closure mutating shared stores from a previous test.
    Object.keys(socketHandlers).forEach((k) => { socketHandlers[k] = []; });
    // The module-level chat store carries usage state across tests — reset for independence.
    useChatStore.setState({
      subscriptionRateLimit: null,
      subscriptionRateLimitCheckedAt: null,
      usageThrottledUntil: null,
      usageThrottleNotedAt: null,
    });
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

  // RU-06.1 v2 verify17 new-B: the server filled an account info that held no account (the engine
  // wrote its login identity later) — the open card leaves "Claude login" without a reopen.
  it('account:info-updated re-reads the card that showed no account', async () => {
    mockedAccountRefresh.mockResolvedValueOnce({ account: null, fetchedAt: Date.now() });
    render(<AccountSettingsSection />);
    await waitFor(() => expect(screen.getByTestId('login-flow')).toBeInTheDocument());

    act(() => fireSocketEvent('account:info-updated'));

    await waitFor(() => expect(screen.queryByTestId('login-flow')).not.toBeInTheDocument());
    expect(screen.getAllByText('a@example.com').length).toBeGreaterThan(0);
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

    // The reauth hint appears (the login panel opens), but the top card must NOT flip to the
    // login-only logged-out branch — the account info stays displayed.
    await waitFor(() => expect(screen.getByText('account.multiAccount.addAccountHint')).toBeInTheDocument());
    expect(screen.getByText('account.info.email')).toBeInTheDocument();
    expect(screen.queryByTestId('login-flow')).toBeInTheDocument(); // the login panel's flow only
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

    // The server sets its cached account info to b@ as part of the switch — the card's re-read
    // on the identity change sees that.
    mockedAccountGet.mockResolvedValue({
      account: { email: 'b@example.com', subscriptionType: 'pro', apiProvider: 'firstParty' },
      fetchedAt: Date.now(),
    });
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

  describe('the card follows the active account (RU-06.2 v2 #3·#4)', () => {
    const bInfo = {
      account: { email: 'b@example.com', subscriptionType: 'pro', apiProvider: 'firstParty' },
      fetchedAt: Date.now(),
    };

    it("another tab's switch replaces the card's identity, not only the usage bars", async () => {
      const unsubscribe = useAccountStore.getState().subscribe();
      try {
        render(<AccountSettingsSection />);
        await waitFor(() => expect(screen.getAllByText('a@example.com')).toHaveLength(2)); // card + list
        mockedAccountGet.mockResolvedValue(bInfo);
        mockedList.mockResolvedValue({
          activeKey: 'b@example.com',
          accounts: twoAccounts.accounts.map((a) => ({ ...a, active: a.key === 'b@example.com' })),
        });

        act(() => fireSocketEvent('account:switched', { key: 'b@example.com', email: 'b@example.com', tier: 'pro' }));

        // The card names b@ — so its logout button signs out the account it shows.
        await waitFor(() => expect(screen.getAllByText('b@example.com')).toHaveLength(2));
        expect(screen.getAllByText('a@example.com')).toHaveLength(1); // the list row only
      } finally {
        unsubscribe();
      }
    });

    it('a mount refresh that left before a switch cannot put the departed account back', async () => {
      let answerRefresh!: (v: typeof bInfo) => void;
      mockedAccountRefresh.mockImplementation(() => new Promise((r) => { answerRefresh = r; }));
      mockedAccountGet.mockResolvedValue(bInfo);
      mockedSwitch.mockResolvedValue({
        success: true,
        activeKey: 'b@example.com',
        reauthRequired: false,
        accounts: twoAccounts.accounts.map((a) => ({ ...a, active: a.key === 'b@example.com' })),
        accountInfo: bInfo,
      });

      render(<AccountSettingsSection />);
      // Switching from the list during the (slow) bootstrap refresh is the designed rescue path.
      await waitFor(() => expect(screen.getByText('account.multiAccount.switch')).toBeInTheDocument());
      fireEvent.click(screen.getByText('account.multiAccount.switch'));
      await waitFor(() => expect(screen.getAllByText('b@example.com')).toHaveLength(2));

      // The refresh that left before the switch now answers with the previous credential.
      await act(async () => {
        answerRefresh({
          account: { email: 'a@example.com', subscriptionType: 'max', apiProvider: 'firstParty' },
          fetchedAt: Date.now(),
        });
      });

      expect(screen.getAllByText('b@example.com')).toHaveLength(2);
      expect(screen.getByText('account.info.email')).toBeInTheDocument(); // still signed in, no fake logout
    });
  });

  it('while one switch is in flight every other row waits for it (RU-06.2 v2 #10)', async () => {
    mockedList.mockResolvedValue({
      activeKey: 'a@example.com',
      accounts: [
        ...twoAccounts.accounts,
        { key: 'c@example.com', email: 'c@example.com', tier: 'pro', active: false, lastUsedAt: 3 },
      ],
    });
    mockedSwitch.mockImplementation(() => new Promise(() => { /* still switching */ }));
    render(<AccountSettingsSection />);
    await waitFor(() => expect(screen.getAllByText('account.multiAccount.switch')).toHaveLength(2));

    fireEvent.click(screen.getAllByText('account.multiAccount.switch')[0]);

    await waitFor(() => expect(screen.getByText('account.multiAccount.switching')).toBeInTheDocument());
    expect(screen.getByText('account.multiAccount.switch').closest('button')).toBeDisabled();
    expect(mockedSwitch).toHaveBeenCalledTimes(1);
  });

  describe('Claude logout waits for the server (RU-06.2 v2 #15)', () => {
    type LogoutAck = (err: Error | null, r?: { ok: boolean }) => void;
    const sentLogout = () => {
      const sent = emitted.find((e) => e.event === 'auth:logout');
      expect(sent).toBeDefined();
      return sent!;
    };
    const answerLogout = (ok: boolean) => {
      act(() => (sentLogout().args[0] as LogoutAck)(null, { ok }));
    };
    const expireLogout = () => {
      act(() => (sentLogout().args[0] as LogoutAck)(new Error('operation has timed out')));
    };

    // RU-06.2.verify.v2 신규-2: the button unlocked only inside the ack, and socket.io never
    // calls a deadline-less ack lost with the connection.
    describe('when the server never answers', () => {
      it('waits only so long, then asks the server who is signed in — still signed in', async () => {
        render(<AccountSettingsSection />);
        await waitFor(() => expect(screen.getByText('account.claudeLogout.button')).toBeInTheDocument());

        fireEvent.click(screen.getByText('account.claudeLogout.button'));
        expect(sentLogout().timeoutMs).toBeGreaterThan(0);
        expect(screen.getByText('account.claudeLogout.button').closest('button')).toBeDisabled();
        const readsBefore = mockedAccountGet.mock.calls.length;

        expireLogout();

        await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('account.claudeLogout.failed'));
        expect(mockedAccountGet.mock.calls.length).toBe(readsBefore + 1);
        expect(screen.getByText('account.claudeLogout.button').closest('button')).not.toBeDisabled();
        expect(screen.getByText('account.info.email')).toBeInTheDocument();
      });

      it('lands on the login flow when the read shows the logout went through', async () => {
        render(<AccountSettingsSection />);
        await waitFor(() => expect(screen.getByText('account.claudeLogout.button')).toBeInTheDocument());
        fireEvent.click(screen.getByText('account.claudeLogout.button'));
        mockedAccountGet.mockResolvedValueOnce({ account: null, fetchedAt: Date.now() });

        expireLogout();

        await waitFor(() => expect(screen.getByTestId('login-flow')).toBeInTheDocument());
        expect(toastMock.success).toHaveBeenCalledWith('account.claudeLogout.done');
      });

      it('says the outcome is unknown when the read fails too, and unlocks the button', async () => {
        render(<AccountSettingsSection />);
        await waitFor(() => expect(screen.getByText('account.claudeLogout.button')).toBeInTheDocument());
        fireEvent.click(screen.getByText('account.claudeLogout.button'));
        mockedAccountGet.mockRejectedValueOnce(new Error('offline'));

        expireLogout();

        await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('account.claudeLogout.unconfirmed'));
        expect(toastMock.success).not.toHaveBeenCalled();
        expect(screen.getByText('account.claudeLogout.button').closest('button')).not.toBeDisabled();
      });
    });

    it('keeps the signed-in card and says so when the server could not delete the credential', async () => {
      render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.getByText('account.claudeLogout.button')).toBeInTheDocument());

      fireEvent.click(screen.getByText('account.claudeLogout.button'));
      // Nothing is claimed before the server answers.
      expect(toastMock.success).not.toHaveBeenCalled();
      expect(screen.getByText('account.info.email')).toBeInTheDocument();

      answerLogout(false);

      expect(toastMock.error).toHaveBeenCalledWith('account.claudeLogout.failed');
      expect(toastMock.success).not.toHaveBeenCalled();
      expect(screen.getByText('account.info.email')).toBeInTheDocument();
      expect(screen.queryByTestId('login-flow')).not.toBeInTheDocument();
    });

    it('drops to the login flow once the server confirms', async () => {
      render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.getByText('account.claudeLogout.button')).toBeInTheDocument());

      fireEvent.click(screen.getByText('account.claudeLogout.button'));
      answerLogout(true);

      await waitFor(() => expect(screen.getByTestId('login-flow')).toBeInTheDocument());
      expect(toastMock.success).toHaveBeenCalledWith('account.claudeLogout.done');
    });
  });

  // RU-08 v2 verify50 new-A (#49): a layout swap re-mounts this section with the account still
  // loading. A login in flight must mount its screen in that same commit — the login store reads
  // "no Claude login screen left" as leaving and ends the login — and an open panel stays open.
  describe('a login in flight survives the section re-mounting (RU-08 v2 #49)', () => {
    it('draws the running inline login while the account is still loading', () => {
      mockedAccountRefresh.mockReturnValue(new Promise(() => {}));
      useClaudeLoginStore.setState({ phase: 'code-input', url: 'https://claude.ai/oauth' });
      render(<AccountSettingsSection />);
      expect(screen.getByTestId('login-flow').dataset.autostart).toBe('false');
      expect(screen.queryByTestId('claude-login-panel')).not.toBeInTheDocument();
    });

    it('draws nothing extra while loading when no login is running', () => {
      mockedAccountRefresh.mockReturnValue(new Promise(() => {}));
      render(<AccountSettingsSection />);
      expect(screen.queryByTestId('login-flow')).not.toBeInTheDocument();
    });

    it('keeps the re-login panel open across a re-mount', async () => {
      const first = render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.getByText('account.claudeRelogin.button')).toBeInTheDocument());
      fireEvent.click(screen.getByText('account.claudeRelogin.button'));
      useClaudeLoginStore.setState({ phase: 'awaiting-auth' });
      first.unmount();

      mockedAccountRefresh.mockReturnValue(new Promise(() => {}));
      render(<AccountSettingsSection />);

      const panel = screen.getByTestId('claude-login-panel');
      expect(within(panel).getByText('account.claudeRelogin.hint')).toBeInTheDocument();
      expect(within(panel).getByTestId('login-flow')).toBeInTheDocument();
    });

    it('the panel cancel ends a running login even where the inline flow takes its place', async () => {
      mockedAccountRefresh.mockResolvedValue({ account: null, fetchedAt: Date.now() });
      render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.getByTestId('login-flow')).toBeInTheDocument());
      act(() => { useClaudeLoginStore.getState().openPanel('add'); });
      useClaudeLoginStore.setState({ phase: 'awaiting-auth' });
      emitted.length = 0;

      fireEvent.click(within(screen.getByTestId('claude-login-panel')).getByText('account.multiAccount.cancel'));

      expect(emitted.filter((e) => e.event === 'auth:cancel')).toHaveLength(1);
      expect(useClaudeLoginStore.getState().phase).toBe('idle');
      expect(screen.queryByTestId('claude-login-panel')).not.toBeInTheDocument();
    });
  });

  describe('re-login of the signed-in account', () => {
    // The session-expiry banner is only up while the session still works, so the page it sends
    // the user to shows a signed-in card. A fresh login is the only thing that pushes the hard
    // deadline back — the card has to offer it, or the banner's action leads nowhere.

    it('offers a re-login on the signed-in card and refreshes the card when it completes', async () => {
      render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.getByText('account.claudeRelogin.button')).toBeInTheDocument());
      // Nothing starts until asked — opening the flow spawns a server-side login session.
      expect(screen.queryByTestId('claude-login-panel')).not.toBeInTheDocument();

      fireEvent.click(screen.getByText('account.claudeRelogin.button'));
      const panel = screen.getByTestId('claude-login-panel');
      expect(within(panel).getByText('account.claudeRelogin.hint')).toBeInTheDocument();
      expect(within(panel).getByTestId('login-flow').dataset.autostart).toBe('true');
      const listCallsBefore = mockedList.mock.calls.length;

      fireEvent.click(within(panel).getByTestId('login-flow')); // completes with the fresh payload

      await waitFor(() => expect(screen.getAllByText('new@example.com').length).toBeGreaterThan(0));
      expect(screen.queryByTestId('claude-login-panel')).not.toBeInTheDocument();
      // The server captured the fresh credential into a slot — the stored list is re-read.
      expect(mockedList.mock.calls.length).toBeGreaterThan(listCallsBefore);
    });

    it('opens the flow on arrival when the banner asked for it', async () => {
      render(<AccountSettingsSection reloginRequested />);
      await waitFor(() => expect(screen.getByText('account.info.email')).toBeInTheDocument()); // on the signed-in card
      expect(within(screen.getByTestId('claude-login-panel')).getByText('account.claudeRelogin.hint')).toBeInTheDocument();
      expect(screen.getByTestId('login-flow').dataset.autostart).toBe('true');
    });

    it('starts the login right away on a signed-out account, and starts no second one once the card returns', async () => {
      mockedAccountRefresh.mockResolvedValue({ account: null, fetchedAt: Date.now() });
      render(<AccountSettingsSection reloginRequested />);
      await waitFor(() => expect(screen.getByTestId('login-flow')).toBeInTheDocument());
      expect(screen.getByTestId('login-flow').dataset.autostart).toBe('true');

      fireEvent.click(screen.getByTestId('login-flow'));

      await waitFor(() => expect(screen.getAllByText('new@example.com').length).toBeGreaterThan(0));
      // That login served the request: the card must not open (and spawn) another one.
      expect(screen.queryByTestId('claude-login-panel')).not.toBeInTheDocument();
      expect(screen.queryByTestId('login-flow')).not.toBeInTheDocument();
    });
  });

  describe('one login panel for every entry point', () => {
    // Re-login used to open under the title and add account at the foot of the list, so the same
    // login turned up in two places — and, signed out, as two forms on screen at once.

    it('opens add account in the panel under the title and brings it into view', async () => {
      const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView');
      render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.getByText('account.multiAccount.addAccount')).toBeInTheDocument());
      scrollSpy.mockClear();

      fireEvent.click(screen.getByText('account.multiAccount.addAccount'));

      const panel = screen.getByTestId('claude-login-panel');
      expect(within(panel).getByText('account.multiAccount.addAccountHint')).toBeInTheDocument();
      expect(within(panel).getByTestId('login-flow').dataset.autostart).toBe('true');
      expect(screen.getAllByTestId('login-flow')).toHaveLength(1);
      // Above the account list rather than at its foot — and scrolled to, as the click came from below.
      expect(
        panel.compareDocumentPosition(screen.getByText('account.multiAccount.title')) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(scrollSpy).toHaveBeenCalledTimes(1);
      // One login at a time: neither entry point can start another while the panel is up.
      expect(screen.getByText('account.multiAccount.addAccount').closest('button')).toBeDisabled();
      expect(screen.getByText('account.claudeRelogin.button').closest('button')).toBeDisabled();

      fireEvent.click(within(panel).getByText('account.multiAccount.cancel'));
      expect(screen.queryByTestId('claude-login-panel')).not.toBeInTheDocument();
      expect(screen.getByText('account.multiAccount.addAccount').closest('button')).not.toBeDisabled();
      scrollSpy.mockRestore();
    });

    it('takes the place of the signed-out login form instead of adding a second one', async () => {
      mockedAccountRefresh.mockResolvedValue({ account: null, fetchedAt: Date.now() });
      render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.getByTestId('login-flow')).toBeInTheDocument());
      // Nothing asked for yet: the signed-out form waits for its own start button.
      expect(screen.getByTestId('login-flow').dataset.autostart).toBe('false');

      fireEvent.click(screen.getByText('account.multiAccount.addAccount'));

      const flows = screen.getAllByTestId('login-flow');
      expect(flows).toHaveLength(1);
      expect(within(screen.getByTestId('claude-login-panel')).getByTestId('login-flow')).toBe(flows[0]);
      expect(flows[0].dataset.autostart).toBe('true');
    });
  });

  describe('a refused switch keeps the server\'s reason', () => {
    // The server already distinguishes WHY it refused; collapsing every 409 into one generic
    // "switch failed" is what left the user with no route to the fix.

    it('opens the re-login flow when the stored session has expired', async () => {
      mockedSwitch.mockRejectedValue(
        new ApiError(409, 'ACCOUNT_REAUTH_REQUIRED', 'expired'),
      );

      render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.getByText('b@example.com')).toBeInTheDocument());
      fireEvent.click(screen.getByText('account.multiAccount.switch'));

      await waitFor(() =>
        expect(toastMock.warning).toHaveBeenCalledWith('account.multiAccount.switchBlockedReauth'),
      );
      expect(toastMock.success).not.toHaveBeenCalled();
      // Re-login is the repair, in the SAME panel as "add account" — no second path or place.
      await waitFor(() =>
        expect(within(screen.getByTestId('claude-login-panel')).getByTestId('login-flow')).toBeInTheDocument(),
      );
    });

    it('warns but opens no flow when the stored credential is unverifiable', async () => {
      // Here a login would sign in over the account the user is trying to reach, so the flow
      // must stay shut: the message has to carry the repair instead.
      mockedSwitch.mockRejectedValue(
        new ApiError(409, 'ACCOUNT_CREDENTIAL_SUSPECT', 'suspect'),
      );

      render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.getByText('b@example.com')).toBeInTheDocument());
      fireEvent.click(screen.getByText('account.multiAccount.switch'));

      await waitFor(() =>
        expect(toastMock.warning).toHaveBeenCalledWith('account.multiAccount.switchBlockedSuspect'),
      );
      expect(toastMock.success).not.toHaveBeenCalled();
      expect(screen.queryByTestId('login-flow')).not.toBeInTheDocument();
    });

    it('still shows the generic failure for everything else', async () => {
      mockedSwitch.mockRejectedValue(new Error('network down'));

      render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.getByText('b@example.com')).toBeInTheDocument());
      fireEvent.click(screen.getByText('account.multiAccount.switch'));

      await waitFor(() =>
        expect(toastMock.error).toHaveBeenCalledWith('account.multiAccount.switchFailed'),
      );
      expect(toastMock.warning).not.toHaveBeenCalled();
    });
  });

  // ── Story BS-18 ──

  describe('ledger drift banner', () => {
    it('appears from a broadcast alone, with no interaction, and unmounts on the all-clear', async () => {
      // The scenario the banner exists for happens in the BACKGROUND while the screen is
      // already open, so a banner that only appears on a click or a re-entry would never show
      // up when it matters. In production the App mounts this subscription globally.
      const unsubscribe = useAccountStore.getState().subscribe();
      try {
        render(<AccountSettingsSection />);
        await waitFor(() => expect(screen.getByText('b@example.com')).toBeInTheDocument());
        expect(screen.queryByTestId('account-drift-banner')).not.toBeInTheDocument();

        act(() => fireSocketEvent('account:drift', drift));
        expect(screen.getByTestId('account-drift-banner')).toBeInTheDocument();

        // `null` is the resolution — "no event" cannot mean "resolved" to a tab already showing it.
        act(() => fireSocketEvent('account:drift', null));
        expect(screen.queryByTestId('account-drift-banner')).not.toBeInTheDocument();
      } finally {
        unsubscribe();
      }
    });

    it('paints on first render from the list response, without waiting for a tick', async () => {
      mockedList.mockResolvedValue({ ...twoAccounts, drift });
      render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.getByTestId('account-drift-banner')).toBeInTheDocument());
    });

    it('is taken down by a list response with the field ABSENT', async () => {
      // "Set it only when present" is the natural way to consume an optional field and leaves
      // the banner up forever — nothing else can express "resolved" on this path.
      useAccountStore.setState({ drift });
      mockedList.mockResolvedValue(twoAccounts); // no drift field
      render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.queryByTestId('account-drift-banner')).not.toBeInTheDocument());
    });

    it('shows the store key when an account has no email', async () => {
      // An owner email is legitimately null for a slot created before any email resolved — and
      // that is exactly the slot the fingerprint verdict identifies, so rendering only emails
      // blanks the banner in the one case it fires.
      mockedList.mockResolvedValue({
        ...twoAccounts,
        drift: { actualKey: 'account:legacy', actualEmail: null, ledgerKey: 'a@example.com', ledgerEmail: 'a@example.com' },
      });
      render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.getByTestId('account-drift-banner')).toBeInTheDocument());
      expect(screen.getByTestId('account-drift-actual')).toHaveTextContent('account:legacy');
      expect(screen.getByTestId('account-drift-ledger')).toHaveTextContent('a@example.com');
    });

    it('repairs via the reconcile endpoint and NEVER via a switch', async () => {
      // The single most damaging way to build this: during drift the credential file already
      // holds the owner's newer token, so switching to that slot overwrites it with an older
      // stored copy — a repair button that destroys a token, which is the accident BS-17 exists
      // for. The API name is harmless-looking and already at hand, hence the explicit guard.
      mockedList.mockResolvedValue({ ...twoAccounts, drift });
      mockedReconcile.mockResolvedValue(twoAccounts); // repaired: no drift in the response
      render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.getByTestId('account-drift-banner')).toBeInTheDocument());

      fireEvent.click(screen.getByText('account.multiAccount.driftAction'));

      // One round trip decides — the response has the list shape, so no re-fetch is needed.
      await waitFor(() => expect(screen.queryByTestId('account-drift-banner')).not.toBeInTheDocument());
      expect(mockedReconcile).toHaveBeenCalledOnce();
      expect(mockedSwitch).not.toHaveBeenCalled();
      expect(toastMock.success).toHaveBeenCalledWith('account.multiAccount.driftFixed');
    });

    it('keeps the banner and says so when the repair did not take', async () => {
      mockedList.mockResolvedValue({ ...twoAccounts, drift });
      mockedReconcile.mockResolvedValue({ ...twoAccounts, drift }); // still unwritable
      render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.getByTestId('account-drift-banner')).toBeInTheDocument());

      fireEvent.click(screen.getByText('account.multiAccount.driftAction'));

      await waitFor(() =>
        expect(toastMock.warning).toHaveBeenCalledWith('account.multiAccount.driftStillPresent'),
      );
      expect(screen.getByTestId('account-drift-banner')).toBeInTheDocument();
    });
  });

  describe('credential-suspect slots', () => {
    const withSuspect: AccountListResponse = {
      activeKey: 'a@example.com',
      accounts: [
        { key: 'a@example.com', email: 'a@example.com', tier: 'max', active: true, lastUsedAt: 1 },
        { key: 'b@example.com', email: 'b@example.com', tier: 'pro', active: false, lastUsedAt: 2, credentialSuspect: true },
      ],
    };

    it('marks the slot, blocks switching, and still allows removal', async () => {
      // Disabling is advance notice, not enforcement — the server refuses the switch anyway.
      // Removal stays open because cleaning up is the user's only lever; nothing is ever
      // deleted automatically, since a re-login is what actually repairs the entry.
      mockedList.mockResolvedValue(withSuspect);
      render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.getByText('b@example.com')).toBeInTheDocument());

      expect(screen.getByTestId('account-suspect-b@example.com')).toBeInTheDocument();
      expect(screen.getByText('account.multiAccount.switch')).toBeDisabled();
      const [, inactiveRemove] = screen.getAllByLabelText('account.multiAccount.remove');
      expect(inactiveRemove).not.toBeDisabled();
    });
  });

  describe('resident-engine switch guard', () => {
    const enginesAlive = (liveEngines: number, busyEngines: number) =>
      new ApiError(409, 'ACCOUNT_ENGINES_ALIVE', 'engines alive', { liveEngines, busyEngines });

    it('shows both counts and re-sends the same request once confirmed', async () => {
      mockedSwitch.mockRejectedValueOnce(enginesAlive(3, 1));
      render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.getByText('b@example.com')).toBeInTheDocument());

      fireEvent.click(screen.getByText('account.multiAccount.switch'));

      // Two layers: what gets torn down, and what SURVIVES — only the second can carry the old
      // credential forward, and a dialog repeating one number cannot tell them apart.
      await waitFor(() => expect(screen.getByText('account.multiAccount.switchGuardTitle')).toBeInTheDocument());
      expect(screen.getByTestId('switch-guard-busy-warning')).toBeInTheDocument();
      // Nothing happened server-side yet: the refusal is a gate, not a failure.
      expect(toastMock.error).not.toHaveBeenCalled();

      mockedSwitch.mockResolvedValue({
        success: true,
        activeKey: 'b@example.com',
        reauthRequired: false,
        accounts: twoAccounts.accounts,
        busyEngines: 1,
      });
      fireEvent.click(screen.getByText('account.multiAccount.switchGuardConfirm'));

      await waitFor(() => expect(mockedSwitch).toHaveBeenLastCalledWith('b@example.com', true));
      // The follow-up on what actually survived — the dialog's estimate can legitimately differ,
      // since the recycle re-counts at execution time.
      await waitFor(() =>
        expect(toastMock.warning).toHaveBeenCalledWith('account.multiAccount.switchGuardBusyToast'),
      );
    });

    it('omits the "these survive" line when nothing is busy', async () => {
      // Idle engines are recycled cleanly, so there is no risk to announce — and a single
      // interpolated sentence could not drop it, which is why the two are separate keys.
      mockedSwitch.mockRejectedValueOnce(enginesAlive(2, 0));
      render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.getByText('b@example.com')).toBeInTheDocument());

      fireEvent.click(screen.getByText('account.multiAccount.switch'));

      await waitFor(() => expect(screen.getByText('account.multiAccount.switchGuardTitle')).toBeInTheDocument());
      expect(screen.queryByTestId('switch-guard-busy-warning')).not.toBeInTheDocument();
    });

    it('cancelling leaves the account untouched', async () => {
      mockedSwitch.mockRejectedValueOnce(enginesAlive(1, 0));
      render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.getByText('b@example.com')).toBeInTheDocument());
      fireEvent.click(screen.getByText('account.multiAccount.switch'));
      await waitFor(() => expect(screen.getByText('account.multiAccount.switchGuardTitle')).toBeInTheDocument());

      fireEvent.click(screen.getByText('button.cancel'));

      await waitFor(() =>
        expect(screen.queryByText('account.multiAccount.switchGuardTitle')).not.toBeInTheDocument(),
      );
      expect(mockedSwitch).toHaveBeenCalledTimes(1); // the gated attempt only
    });

    // The list is usable while the account info is still loading (the rescue path), and the
    // section renders it at a different child position in each branch (loading / logged-out /
    // signed-in). Its confirmation dialogs must survive the branch change the arriving account
    // info causes (RU-06.2 v2 verify13 신규-A).
    describe('dialogs opened while the account info is loading survive its arrival', () => {
      const signedIn = {
        account: { email: 'a@example.com', subscriptionType: 'max', apiProvider: 'firstParty' },
        fetchedAt: Date.now(),
      };
      let answerRefresh!: (v: typeof signedIn) => void;
      let failRefresh!: (e: Error) => void;
      beforeEach(() => {
        mockedAccountRefresh.mockImplementation(
          () => new Promise((resolve, reject) => { answerRefresh = resolve; failRefresh = reject; }),
        );
      });

      it('the switch guard stays open when the info lands after it (loading → signed in)', async () => {
        mockedSwitch.mockRejectedValueOnce(enginesAlive(1, 0));
        render(<AccountSettingsSection />);
        await waitFor(() => expect(screen.getByText('account.multiAccount.switch')).toBeInTheDocument());
        fireEvent.click(screen.getByText('account.multiAccount.switch'));
        await waitFor(() => expect(screen.getByText('account.multiAccount.switchGuardTitle')).toBeInTheDocument());

        await act(async () => { answerRefresh(signedIn); });

        expect(screen.getByText('account.info.email')).toBeInTheDocument(); // signed-in branch now
        expect(screen.getByText('account.multiAccount.switchGuardTitle')).toBeInTheDocument();

        // The surviving dialog still confirms the same account with the teardown flag.
        mockedSwitch.mockResolvedValue({
          success: true,
          activeKey: 'b@example.com',
          reauthRequired: false,
          accounts: twoAccounts.accounts,
        });
        fireEvent.click(screen.getByText('account.multiAccount.switchGuardConfirm'));
        await waitFor(() => expect(mockedSwitch).toHaveBeenLastCalledWith('b@example.com', true));
      });

      it('the switch guard still opens when the 409 answers after the info landed', async () => {
        let refuse!: (e: ApiError) => void;
        mockedSwitch.mockImplementationOnce(() => new Promise((_, reject) => { refuse = reject; }));
        render(<AccountSettingsSection />);
        await waitFor(() => expect(screen.getByText('account.multiAccount.switch')).toBeInTheDocument());
        fireEvent.click(screen.getByText('account.multiAccount.switch'));

        await act(async () => { answerRefresh(signedIn); });
        expect(screen.getByText('account.info.email')).toBeInTheDocument();
        await act(async () => { refuse(enginesAlive(1, 0)); });

        await waitFor(() => expect(screen.getByText('account.multiAccount.switchGuardTitle')).toBeInTheDocument());
      });

      it('the remove confirmation stays open when the info lands', async () => {
        render(<AccountSettingsSection />);
        await waitFor(() => expect(screen.getAllByLabelText('account.multiAccount.remove')).toHaveLength(2));
        fireEvent.click(screen.getAllByLabelText('account.multiAccount.remove')[1]);
        await waitFor(() => expect(screen.getByText('account.multiAccount.confirmRemoveTitle')).toBeInTheDocument());

        await act(async () => { answerRefresh(signedIn); });

        expect(screen.getByText('account.info.email')).toBeInTheDocument();
        expect(screen.getByText('account.multiAccount.confirmRemoveTitle')).toBeInTheDocument();
      });

      it('the switch guard stays open when the bootstrap fails (loading → logged out)', async () => {
        mockedSwitch.mockRejectedValueOnce(enginesAlive(1, 0));
        render(<AccountSettingsSection />);
        await waitFor(() => expect(screen.getByText('account.multiAccount.switch')).toBeInTheDocument());
        fireEvent.click(screen.getByText('account.multiAccount.switch'));
        await waitFor(() => expect(screen.getByText('account.multiAccount.switchGuardTitle')).toBeInTheDocument());

        await act(async () => { failRefresh(new Error('bootstrap failed')); });

        await waitFor(() => expect(screen.getByTestId('login-flow')).toBeInTheDocument()); // logged-out branch
        expect(screen.getByText('account.multiAccount.switchGuardTitle')).toBeInTheDocument();
      });
    });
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

  // RU-06.2 verify11 new-A: the refresh used to read a throttled probe as "no usage" — it cleared
  // bars the server still held a fresh value for, and toasted success either way.
  describe('refresh while the usage probe is throttled', () => {
    const mockedRefreshUsage = vi.mocked(accountApi.refreshUsage);
    const shown: SubscriptionRateLimit = { fiveHour: { utilization: 0.4, reset: null, status: 'normal' } };

    async function renderWithBars() {
      render(<AccountSettingsSection />);
      await waitFor(() => expect(screen.getAllByText('a@example.com').length).toBeGreaterThan(0));
      act(() => useChatStore.getState().setSubscriptionRateLimit(shown));
      toastMock.success.mockClear();
    }

    it('keeps the bars on the server\'s last value and says it was not verified just now', async () => {
      await renderWithBars();
      mockedRefreshUsage.mockResolvedValue({
        rateLimit: shown, throttledUntil: Date.now() + 240_000, probeFailed: true,
      });

      fireEvent.click(screen.getByRole('button', { name: 'account.info.refresh' }));

      await waitFor(() => expect(toastMock.warning).toHaveBeenCalledWith('account.info.refreshedUsageKeptRetry'));
      expect(toastMock.success).not.toHaveBeenCalled();
      expect(useChatStore.getState().subscriptionRateLimit).toEqual(shown);
    });

    it('with no last value on the server, clears and shows when the next check is due', async () => {
      await renderWithBars();
      mockedRefreshUsage.mockResolvedValue({
        rateLimit: null, throttledUntil: Date.now() + 240_000, probeFailed: true,
      });

      fireEvent.click(screen.getByRole('button', { name: 'account.info.refresh' }));

      await waitFor(() => expect(toastMock.warning).toHaveBeenCalledWith('account.info.refreshedUsageUnchecked'));
      expect(toastMock.success).not.toHaveBeenCalled();
      expect(useChatStore.getState().subscriptionRateLimit).toBeNull();
      expect(screen.getByText('account.info.usageThrottled')).toBeInTheDocument();
    });

    it('a genuine "no usage" answer still clears, as a verified refresh', async () => {
      await renderWithBars();
      mockedRefreshUsage.mockResolvedValue({ rateLimit: null, throttledUntil: null });

      fireEvent.click(screen.getByRole('button', { name: 'account.info.refresh' }));

      await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('account.info.refreshed'));
      expect(toastMock.warning).not.toHaveBeenCalled();
      expect(useChatStore.getState().subscriptionRateLimit).toBeNull();
    });
  });

  // RU-06.2 v2 #26 (verify15 new-A): with numbers in hand the section drew the bars regardless of
  // a stand-down and showed the limit notice only on EMPTY bars — and the mount fill, which writes
  // the stand-down and then the server's held-over value, erased the stand-down it had just
  // written. The bars looked current while the usage API was stood down.
  describe('numbers held over a stand-down (RU-06.2 v2 #26)', () => {
    const held: SubscriptionRateLimit = {
      fiveHour: { utilization: 0.4, reset: null, status: 'normal' },
      checkedAgoMs: 60_000,
    };

    it('the mount fill keeps the bars, fades them, and shows the read time and the stand-down notice', async () => {
      mockedAccountUsage.mockResolvedValue({ rateLimit: held, throttledUntil: Date.now() + 240_000 });

      render(<AccountSettingsSection />);

      await waitFor(() => expect(screen.getByTestId('account-usage-bars')).toHaveAttribute('data-stale', 'true'));
      expect(screen.getByTestId('account-usage-stale')).toHaveTextContent('common:usage.staleRetry');
      expect(screen.getByTestId('usage-checked-at')).toHaveTextContent('common:usage.checkedAt');
      expect(useChatStore.getState().usageThrottledUntil).not.toBeNull();
    });

    it('a current value is shown plainly, with its read time', async () => {
      mockedAccountUsage.mockResolvedValue({ rateLimit: { ...held, checkedAgoMs: 0 }, throttledUntil: null });

      render(<AccountSettingsSection />);

      await waitFor(() => expect(screen.getByTestId('account-usage-bars')).toBeInTheDocument());
      expect(screen.getByTestId('account-usage-bars')).not.toHaveAttribute('data-stale');
      expect(screen.queryByTestId('account-usage-stale')).not.toBeInTheDocument();
      expect(screen.getByTestId('usage-checked-at')).toHaveTextContent('common:usage.checkedAt');
    });
  });
});
