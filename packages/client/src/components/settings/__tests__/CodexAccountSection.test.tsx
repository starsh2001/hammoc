// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { CodexAccountSection } from '../CodexAccountSection';
import { useChatStore } from '../../../stores/chatStore';
import { useCodexLoginStore } from '../../../stores/loginFlowStore';
import { toast } from 'sonner';
import type { CodexStatusResponse } from '@hammoc/shared';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    // Interpolation values are appended as JSON so label-derivation tests can
    // assert them; keys without options render bare (existing assertions hold).
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && Object.keys(opts).length > 0 ? `${key}:${JSON.stringify(opts)}` : key,
    i18n: { language: 'en' },
  }),
}));

// Story 44.5: the usage block reads GET /codex-usage on mount (logged-in) + refresh.
// The reset-credit block rides the same cadence on its own endpoint, and spends via POST.
const apiGet = vi.fn();
const apiPost = vi.fn();
vi.mock('../../../services/api/client', () => ({
  api: {
    get: (...args: unknown[]) => apiGet(...args),
    post: (...args: unknown[]) => apiPost(...args),
  },
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

// The login flow has its own component test — stub it.
vi.mock('../../CodexLoginFlow', () => ({
  CodexLoginFlow: ({ onComplete }: { onComplete?: (s: unknown) => void }) => (
    <div data-testid="codex-login-flow-stub">
      <button onClick={() => onComplete?.({})}>stub-complete</button>
    </div>
  ),
}));

const mockSocket = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };
vi.mock('../../../services/socket', () => ({
  getSocket: () => mockSocket,
}));

const hookState = {
  codexStatus: null as CodexStatusResponse | null,
  isLoading: false,
  error: null as string | null,
  refetch: vi.fn(async () => {}),
  install: vi.fn(async () => {}),
  isReady: false,
};
vi.mock('../../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => hookState,
}));

function status(overrides: Partial<CodexStatusResponse>): CodexStatusResponse {
  return {
    cliInstalled: true,
    authenticated: true,
    version: 'codex-cli 0.159.3',
    pinnedVersion: '0.159.3',
    platformSupported: true,
    install: { phase: 'idle' },
    ...overrides,
  };
}

describe('CodexAccountSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hookState.codexStatus = null;
    hookState.refetch = vi.fn(async () => {});
    // Default: the mount-time usage read resolves empty — logged-in identity tests
    // stay focused on the card without special usage arrangements.
    apiGet.mockResolvedValue({});
    apiPost.mockResolvedValue({ applied: false });
    useChatStore.setState({ codexRateLimit: null, codexRateLimitGeneration: 0 });
  });

  it('renders the in-app [Install] (no terminal command) when Codex is not installed (Story BS-41)', () => {
    hookState.codexStatus = status({ cliInstalled: false, authenticated: false });
    render(<CodexAccountSection />);

    expect(screen.getByText('account.codex.notInstalled')).toBeInTheDocument();
    expect(screen.queryByText(/npm install/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('codex-install-button'));
    expect(hookState.install).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('codex-login-flow-stub')).not.toBeInTheDocument();
  });

  it('shows install progress while the managed copy is downloading', () => {
    hookState.codexStatus = status({
      cliInstalled: false,
      authenticated: false,
      install: { phase: 'extracting', receivedBytes: 10, totalBytes: 10 },
    });
    render(<CodexAccountSection />);

    expect(screen.getByTestId('codex-install-progress')).toBeInTheDocument();
    expect(screen.queryByTestId('codex-install-button')).not.toBeInTheDocument();
  });

  it('renders the inline login flow when logged out', () => {
    hookState.codexStatus = status({ authenticated: false });
    render(<CodexAccountSection />);

    expect(screen.getByTestId('codex-login-flow-stub')).toBeInTheDocument();
    expect(screen.queryByText('account.codex.logoutButton')).not.toBeInTheDocument();
  });

  it('renders the identity card (email · plan · auth mode · version) when logged in via ChatGPT', () => {
    hookState.codexStatus = status({
      authMode: 'chatgpt',
      account: { email: 'dev@example.com', planType: 'plus' },
    });
    render(<CodexAccountSection />);

    expect(screen.getByText('dev@example.com')).toBeInTheDocument();
    expect(screen.getByText('plus')).toBeInTheDocument();
    expect(screen.getByText('account.codex.authModeChatgpt')).toBeInTheDocument();
    expect(screen.getByTestId('codex-managed-version')).toHaveTextContent('account.codex.managedVersion');
    expect(screen.queryByTestId('codex-apikey-note')).not.toBeInTheDocument();
  });

  it('renders the amber billing-honesty note in API-key mode', () => {
    hookState.codexStatus = status({ authMode: 'apikey' });
    render(<CodexAccountSection />);

    expect(screen.getByText('account.codex.authModeApikey')).toBeInTheDocument();
    expect(screen.getByTestId('codex-apikey-note')).toHaveTextContent('account.codex.apikeyNote');
  });

  it('logout emits codex-auth:logout, flips to the login flow optimistically, and toasts once the server confirms', () => {
    hookState.codexStatus = status({ authMode: 'chatgpt', account: { email: 'dev@example.com' } });
    const { rerender } = render(<CodexAccountSection />);

    fireEvent.click(screen.getByText('account.codex.logoutButton'));

    expect(mockSocket.emit).toHaveBeenCalledWith('codex-auth:logout');
    // In-place flip without waiting for the status roundtrip
    expect(screen.getByTestId('codex-login-flow-stub')).toBeInTheDocument();
    expect(screen.queryByText('dev@example.com')).not.toBeInTheDocument();
    // ...but success is claimed only when the refetched status says logged out (RU-08 v2 #17)
    expect(toast.success).not.toHaveBeenCalled();
    hookState.codexStatus = status({ authenticated: false });
    rerender(<CodexAccountSection />);
    expect(toast.success).toHaveBeenCalledWith('account.codex.logoutDone');
  });

  it('a failed logout says so and brings the account card back (RU-08 v2 #17)', () => {
    hookState.codexStatus = status({ authMode: 'chatgpt', account: { email: 'dev@example.com' } });
    render(<CodexAccountSection />);
    const onAuthError = mockSocket.on.mock.calls.find(([event]) => event === 'codex-auth:error')?.[1] as
      | ((data: { message: string }) => void)
      | undefined;
    expect(onAuthError).toBeDefined();

    fireEvent.click(screen.getByText('account.codex.logoutButton'));
    act(() => onAuthError!({ message: 'Codex logout failed' }));

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('account.codex.logoutFailed');
    expect(screen.getByText('dev@example.com')).toBeInTheDocument();
    expect(screen.queryByTestId('codex-login-flow-stub')).not.toBeInTheDocument();
  });

  it('re-reads usage and credits when the signed-in account changes, dropping the old numbers (RU-08 v2 #16)', async () => {
    apiGet.mockImplementation(async (url: string) =>
      url === '/codex-usage' ? { rateLimits: { primary: { usedPercent: 77, windowMinutes: 300 } } } : {}
    );
    hookState.codexStatus = status({ authMode: 'chatgpt', account: { email: 'a@example.com', planType: 'plus' } });
    const { rerender } = render(<CodexAccountSection />);
    await waitFor(() => expect(screen.getByText(/77/)).toBeInTheDocument());
    const readsForA = apiGet.mock.calls.length;

    let answerB!: (v: unknown) => void;
    apiGet.mockImplementation((url: string) =>
      url === '/codex-usage' ? new Promise((resolve) => { answerB = resolve; }) : Promise.resolve({})
    );
    hookState.codexStatus = status({ authMode: 'chatgpt', account: { email: 'b@example.com', planType: 'plus' } });
    rerender(<CodexAccountSection />);

    expect(apiGet.mock.calls.length).toBeGreaterThan(readsForA);
    expect(apiGet).toHaveBeenCalledWith('/codex-reset-credits');
    expect(screen.queryByText(/77/)).not.toBeInTheDocument(); // A's usage is not shown under B
    await act(async () => { answerB({ rateLimits: { primary: { usedPercent: 5, windowMinutes: 300 } } }); });
  });

  it('login completion refetches the shared status', () => {
    hookState.codexStatus = status({ authenticated: false });
    render(<CodexAccountSection />);

    fireEvent.click(screen.getByText('stub-complete'));
    expect(hookState.refetch).toHaveBeenCalledTimes(1);
  });

  describe('usage block (Story 44.5)', () => {
    const LIVE_USAGE = {
      rateLimits: {
        primary: { usedPercent: 12, windowMinutes: 300, resetsAt: 1785284347 },
        secondary: { usedPercent: 3, windowMinutes: 10080, resetsAt: 1785284900 },
        planType: 'plus',
      },
    };

    function renderLoggedIn() {
      hookState.codexStatus = status({ authMode: 'chatgpt', account: { email: 'dev@example.com', planType: 'pro-cached' } });
      return render(<CodexAccountSection />);
    }

    it('reads usage on mount and renders both windows with derived labels (300→5h, 10080→7d)', async () => {
      apiGet.mockResolvedValue(LIVE_USAGE);
      renderLoggedIn();

      expect(await screen.findByText(/account\.info\.fiveHour/)).toBeInTheDocument();
      expect(screen.getByText(/account\.info\.sevenDay/)).toBeInTheDocument();
      expect(apiGet).toHaveBeenCalledWith('/codex-usage');
      expect(screen.getByText('12%')).toBeInTheDocument();
      expect(screen.getByText('3%')).toBeInTheDocument();
    });

    it('shows the live plan as an aux note WITHOUT rewiring the identity plan row', async () => {
      apiGet.mockResolvedValue(LIVE_USAGE);
      renderLoggedIn();

      expect(await screen.findByText('account.codex.usagePlanLive:{"plan":"plus"}')).toBeInTheDocument();
      // Identity card still shows the JWT-cache value — separate channel (SM Decision 8)
      expect(screen.getByText('pro-cached')).toBeInTheDocument();
    });

    it('derives an honest minutes label for a non-standard window duration', async () => {
      apiGet.mockResolvedValue({ rateLimits: { primary: { usedPercent: 50, windowMinutes: 90 } } });
      renderLoggedIn();

      expect(await screen.findByText('account.codex.usageWindowMinutes:{"minutes":90}')).toBeInTheDocument();
    });

    it('shows a spinner while the live read is in flight (~seconds — spawn cycle)', async () => {
      let resolveRead: (v: unknown) => void = () => {};
      apiGet.mockReturnValue(new Promise((r) => { resolveRead = r; }));
      renderLoggedIn();

      expect(screen.getByTestId('codex-usage-loading')).toBeInTheDocument();

      resolveRead(LIVE_USAGE);
      expect(await screen.findByText(/account\.info\.fiveHour/)).toBeInTheDocument();
      expect(screen.queryByTestId('codex-usage-loading')).not.toBeInTheDocument();
    });

    it.each([
      ['cli-missing', 'account.codex.usageReasonCliMissing'],
      ['not-authenticated', 'account.codex.usageReasonNotAuthenticated'],
      ['probe-failed', 'account.codex.usageReasonProbeFailed'],
    ] as const)('states the %s reason honestly instead of numbers', async (reason, key) => {
      apiGet.mockResolvedValue({ unavailableReason: reason });
      renderLoggedIn();

      expect(await screen.findByTestId('codex-usage-reason')).toHaveTextContent(key);
    });

    it('renders the probe-failed reason on transport-level failure too', async () => {
      apiGet.mockRejectedValue(new Error('network down'));
      renderLoggedIn();

      expect(await screen.findByTestId('codex-usage-reason')).toHaveTextContent(
        'account.codex.usageReasonProbeFailed',
      );
    });

    it('the refresh button performs another live read', async () => {
      apiGet.mockResolvedValue(LIVE_USAGE);
      renderLoggedIn();
      await screen.findByText(/account\.info\.fiveHour/);
      // Counted per endpoint: refresh drives the usage read AND the reset-credit
      // read (two live channels, one button), so a bare call total would conflate them.
      const usageReads = () =>
        apiGet.mock.calls.filter(([path]: [string]) => path === '/codex-usage').length;
      expect(usageReads()).toBe(1);

      fireEvent.click(screen.getByTestId('codex-usage-refresh'));

      await waitFor(() => expect(usageReads()).toBe(2));
    });

    it('API-key mode has no subscription window: no usage block and no usage read (RU-08 v2 verify9 A)', async () => {
      apiGet.mockResolvedValue({ unavailableReason: 'probe-failed' });
      hookState.codexStatus = status({ authMode: 'apikey' });
      render(<CodexAccountSection />);

      await act(async () => {});
      expect(apiGet).not.toHaveBeenCalledWith('/codex-usage');
      expect(screen.queryByTestId('codex-usage-block')).not.toBeInTheDocument();
      expect(screen.queryByTestId('codex-usage-reason')).not.toBeInTheDocument();
    });

    it('a successful read fills chatStore.codexRateLimit (single store shared with the chat face)', async () => {
      apiGet.mockResolvedValue(LIVE_USAGE);
      renderLoggedIn();

      await waitFor(() =>
        expect(useChatStore.getState().codexRateLimit).toEqual(LIVE_USAGE.rateLimits),
      );
    });

    it('a read that raced a status-change clear does NOT repopulate the store', async () => {
      let resolveRead: (v: unknown) => void = () => {};
      apiGet.mockReturnValue(new Promise((r) => { resolveRead = r; }));
      renderLoggedIn();

      // The clear (codex:status-changed listener in accountStore) bumps the generation
      // while the mount read is still in flight...
      useChatStore.getState().clearCodexRateLimit();
      resolveRead(LIVE_USAGE);

      // ...so the late success must not refill the shared store (the card itself may
      // still show its own local result — the store is what the chat face consumes).
      await waitFor(() => expect(apiGet).toHaveBeenCalled());
      await screen.findByText(/account\.info\.fiveHour/);
      expect(useChatStore.getState().codexRateLimit).toBeNull();
    });
  });

  describe('reset credit block', () => {
    // Stock with a reached limit.
    const SPENDABLE = { credits: { availableCount: 3, applicableCount: 1, limitReached: true } };
    // Stock present but the window has room — upstream would reject the spend.
    const IDLE = { credits: { availableCount: 3, applicableCount: 0, limitReached: false } };

    /** The card drives two independent live reads; route them by path. */
    function mockReads(credits: unknown, usage: unknown = {}) {
      apiGet.mockImplementation(async (path: string) =>
        path === '/codex-reset-credits' ? credits : usage
      );
    }

    function renderLoggedIn() {
      hookState.codexStatus = status({ authMode: 'chatgpt', account: { email: 'dev@example.com' } });
      return render(<CodexAccountSection />);
    }

    it('reads the stock on mount and states the available count', async () => {
      mockReads(SPENDABLE);
      renderLoggedIn();

      expect(await screen.findByTestId('codex-reset-credit-stock')).toHaveTextContent(
        'account.codex.resetCreditStock:{"available":3}',
      );
      expect(apiGet).toHaveBeenCalledWith('/codex-reset-credits');
    });

    it('never spends on the first click — the confirmation step is mandatory', async () => {
      mockReads(SPENDABLE);
      renderLoggedIn();

      fireEvent.click(await screen.findByTestId('codex-reset-credit-apply'));

      expect(screen.getByTestId('codex-reset-credit-confirm')).toBeInTheDocument();
      expect(apiPost).not.toHaveBeenCalled();

      fireEvent.click(screen.getByTestId('codex-reset-credit-confirm-apply'));
      await waitFor(() =>
        expect(apiPost).toHaveBeenCalledWith('/codex-reset-credits/consume'),
      );
    });

    it('displays the exact expiration in the device timezone before reaching a limit', async () => {
      const DateTimeFormat = Intl.DateTimeFormat;
      const formatSpy = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation((locale, options) =>
        new DateTimeFormat(locale, { ...options, timeZone: 'Asia/Seoul' }));
      try {
        mockReads({ credits: { ...IDLE.credits, items: [
          { id: 'first', expiresAt: '2026-10-05T04:21:58.699Z' },
          { id: 'unknown' },
        ] } });
        renderLoggedIn();
        const details = await screen.findByTestId('codex-reset-credit-details');
        expect(details).toHaveTextContent('10/05/2026, 01:21:58 PM GMT+9');
        expect(details.querySelector('time')).toHaveAttribute('datetime', '2026-10-05T04:21:58.699Z');
        expect(details).toHaveTextContent('account.codex.resetCreditExpiryUnknown');
        expect(screen.getByTestId('codex-reset-credit-apply')).toBeInTheDocument();
      } finally {
        formatSpy.mockRestore();
      }
    });

    it('states a detail failure without hiding the stock or usable reset action', async () => {
      mockReads(SPENDABLE);
      renderLoggedIn();
      expect(await screen.findByTestId('codex-reset-credit-details-unavailable')).toHaveTextContent(
        'account.codex.resetCreditDetailsUnavailable',
      );
      expect(screen.getByTestId('codex-reset-credit-apply')).toBeInTheDocument();
    });

    it('cancelling disarms without spending', async () => {
      mockReads(SPENDABLE);
      renderLoggedIn();

      fireEvent.click(await screen.findByTestId('codex-reset-credit-apply'));
      fireEvent.click(screen.getByTestId('codex-reset-credit-cancel'));

      expect(screen.queryByTestId('codex-reset-credit-confirm')).not.toBeInTheDocument();
      expect(apiPost).not.toHaveBeenCalled();
    });

    it('allows requesting a reset before reaching a limit, even with zero applicable count', async () => {
      mockReads(IDLE);
      renderLoggedIn();

      fireEvent.click(await screen.findByTestId('codex-reset-credit-apply'));
      expect(apiPost).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('codex-reset-credit-confirm-apply'));
      await waitFor(() => expect(apiPost).toHaveBeenCalledWith('/codex-reset-credits/consume'));
    });

    it('distinguishes an empty stock from a closed gate', async () => {
      mockReads({ credits: { availableCount: 0, applicableCount: 0, limitReached: true } });
      renderLoggedIn();

      expect(await screen.findByTestId('codex-reset-credit-blocked')).toHaveTextContent(
        'account.codex.resetCreditEmpty',
      );
    });

    it('confirms a successful reset and re-reads the usage bars it just invalidated', async () => {
      mockReads(SPENDABLE);
      apiPost.mockResolvedValue({
        applied: true,
        credits: { availableCount: 2, applicableCount: 0, limitReached: false },
      });
      renderLoggedIn();

      fireEvent.click(await screen.findByTestId('codex-reset-credit-apply'));
      const usageReadsBefore = apiGet.mock.calls.filter(([p]: [string]) => p === '/codex-usage').length;
      fireEvent.click(screen.getByTestId('codex-reset-credit-confirm-apply'));

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('account.codex.resetCreditApplied'),
      );
      // The post-spend stock replaces the armed view without another read
      expect(screen.getByTestId('codex-reset-credit-stock')).toHaveTextContent(
        'account.codex.resetCreditStock:{"available":2}',
      );
      await waitFor(() =>
        expect(
          apiGet.mock.calls.filter(([p]: [string]) => p === '/codex-usage').length,
        ).toBe(usageReadsBefore + 1),
      );
    });

    it('reports an unconfirmed reset instead of claiming success (codex#34865)', async () => {
      mockReads(SPENDABLE);
      apiPost.mockResolvedValue({
        applied: false,
        failureReason: 'not-effective',
        credits: { availableCount: 2, applicableCount: 1, limitReached: true },
      });
      renderLoggedIn();

      fireEvent.click(await screen.findByTestId('codex-reset-credit-apply'));
      fireEvent.click(screen.getByTestId('codex-reset-credit-confirm-apply'));

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('account.codex.resetCreditNotEffective'),
      );
      expect(toast.success).not.toHaveBeenCalled();
      // The credit that was consumed anyway is shown, not hidden behind the failure
      expect(screen.getByTestId('codex-reset-credit-stock')).toHaveTextContent(
        'account.codex.resetCreditStock:{"available":2}',
      );
    });

    it('states the reason when the stock cannot be read', async () => {
      mockReads({ unavailableReason: 'not-authenticated' });
      renderLoggedIn();

      expect(await screen.findByTestId('codex-reset-credit-reason')).toHaveTextContent(
        'account.codex.resetCreditReasonNotAuthenticated',
      );
    });

    it('API-key mode never reads the credits and never draws the block, not even while loading (RU-08 v2 #26)', async () => {
      let answer: (v: unknown) => void = () => {};
      apiGet.mockReturnValue(new Promise((r) => { answer = r; }));
      hookState.codexStatus = status({ authMode: 'apikey' });
      const { rerender } = render(<CodexAccountSection />);

      expect(screen.queryByTestId('codex-reset-credit-block')).not.toBeInTheDocument();
      expect(screen.queryByTestId('codex-reset-credit-loading')).not.toBeInTheDocument();
      expect(apiGet).not.toHaveBeenCalledWith('/codex-reset-credits');

      // Switching the same login to ChatGPT reads the credits again.
      mockReads(SPENDABLE);
      hookState.codexStatus = status({ authMode: 'chatgpt', account: { email: 'dev@example.com' } });
      rerender(<CodexAccountSection />);
      await waitFor(() => expect(apiGet).toHaveBeenCalledWith('/codex-reset-credits'));
      expect(await screen.findByTestId('codex-reset-credit-stock')).toBeInTheDocument();
      answer({});
    });

    it('hides the whole block in API-key mode (no subscription window to reset)', async () => {
      mockReads({ unavailableReason: 'apikey-mode' });
      renderLoggedIn();

      await waitFor(() =>
        expect(screen.queryByTestId('codex-reset-credit-block')).not.toBeInTheDocument(),
      );
    });
  });

  // RU-08 v2 verify50 new-A (#49): a layout swap re-mounts this section before its status is
  // read again. A login in flight must mount its screen in that same commit (else the login
  // store reads the swap as leaving and cancels it) — in place of the spinner.
  describe('a login in flight survives the section re-mounting (RU-08 v2 #49)', () => {
    it('draws the running login while the status is still loading', () => {
      hookState.codexStatus = null;
      useCodexLoginStore.setState({ phase: 'awaiting-auth', url: 'https://auth.openai.com/codex/device', userCode: '99AB-CDE9F' });
      render(<CodexAccountSection />);
      expect(screen.getByTestId('codex-login-flow-stub')).toBeInTheDocument();
      useCodexLoginStore.setState({ phase: 'idle', url: null, userCode: null });
    });

    it('shows only the spinner while loading when no login is running', () => {
      hookState.codexStatus = null;
      render(<CodexAccountSection />);
      expect(screen.queryByTestId('codex-login-flow-stub')).not.toBeInTheDocument();
    });
  });
});
