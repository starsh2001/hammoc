/**
 * Story BS-8: accountStore unit tests — fetch / switch / remove state transitions
 * and WebSocket cross-tab subscription wiring.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type {
  AccountDriftEvent,
  AccountListResponse,
  AccountSwitchResponse,
  SubscriptionRateLimit,
} from '@hammoc/shared';
import { useAccountStore } from '../accountStore';
import { useChatStore } from '../chatStore';
import { accountsApi } from '../../services/api/accountsApi';
import { accountApi } from '../../services/api/account';

vi.mock('../../services/api/accountsApi', () => ({
  accountsApi: {
    list: vi.fn(),
    switch: vi.fn(),
    remove: vi.fn(),
    reconcile: vi.fn(),
  },
}));

// onSwitched pulls the usage/throttle state once per broadcast — keep it deterministic.
vi.mock('../../services/api/account', () => ({
  accountApi: {
    get: vi.fn(async () => ({ account: null, fetchedAt: null })),
    getUsage: vi.fn(async () => ({ rateLimit: null, throttledUntil: null })),
  },
}));

const socketHandlers: Record<string, (arg: unknown) => void> = {};
const mockOn = vi.fn((ev: string, cb: (arg: unknown) => void) => { socketHandlers[ev] = cb; });
const mockOff = vi.fn((ev: string) => { delete socketHandlers[ev]; });
vi.mock('../../services/socket', () => ({
  getSocket: () => ({ on: mockOn, off: mockOff, emit: vi.fn() }),
}));

const mockedList = vi.mocked(accountsApi.list);
const mockedSwitch = vi.mocked(accountsApi.switch);
const mockedRemove = vi.mocked(accountsApi.remove);
const mockedReconcile = vi.mocked(accountsApi.reconcile);

const drift: AccountDriftEvent = {
  actualKey: 'a@example.com',
  actualEmail: 'a@example.com',
  ledgerKey: 'b@example.com',
  ledgerEmail: 'b@example.com',
};

const listResponse: AccountListResponse = {
  activeKey: 'a@example.com',
  accounts: [
    { key: 'a@example.com', email: 'a@example.com', tier: 'max', active: true, lastUsedAt: 1 },
    { key: 'b@example.com', email: 'b@example.com', tier: 'pro', active: false, lastUsedAt: 2 },
  ],
};

describe('accountStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const k of Object.keys(socketHandlers)) delete socketHandlers[k];
    useAccountStore.setState({ accounts: [], activeKey: null, isLoading: false, pendingKey: null, drift: null, info: null });
  });

  it('fetch loads accounts + active key', async () => {
    mockedList.mockResolvedValue(listResponse);
    await useAccountStore.getState().fetch();
    const state = useAccountStore.getState();
    expect(state.accounts).toHaveLength(2);
    expect(state.activeKey).toBe('a@example.com');
    expect(state.isLoading).toBe(false);
  });

  it('switchTo updates accounts/activeKey and returns reauthRequired', async () => {
    const switchResponse: AccountSwitchResponse = {
      success: true,
      activeKey: 'b@example.com',
      reauthRequired: false,
      accounts: [
        { key: 'a@example.com', email: 'a@example.com', tier: 'max', active: false, lastUsedAt: 1 },
        { key: 'b@example.com', email: 'b@example.com', tier: 'pro', active: true, lastUsedAt: 3 },
      ],
    };
    mockedSwitch.mockResolvedValue(switchResponse);

    const result = await useAccountStore.getState().switchTo('b@example.com');
    expect(result.reauthRequired).toBe(false);
    expect(useAccountStore.getState().activeKey).toBe('b@example.com');
    expect(useAccountStore.getState().pendingKey).toBeNull();
  });

  it('switchTo surfaces reauthRequired from the server (AC12)', async () => {
    mockedSwitch.mockResolvedValue({
      success: true, activeKey: 'b@example.com', reauthRequired: true, accounts: listResponse.accounts,
    });
    const result = await useAccountStore.getState().switchTo('b@example.com');
    expect(result.reauthRequired).toBe(true);
  });

  it('switchTo clears pendingKey on failure', async () => {
    mockedSwitch.mockRejectedValue(new Error('boom'));
    await expect(useAccountStore.getState().switchTo('b@example.com')).rejects.toThrow('boom');
    expect(useAccountStore.getState().pendingKey).toBeNull();
  });

  it('remove optimistically prunes the account', async () => {
    useAccountStore.setState({ accounts: listResponse.accounts, activeKey: 'a@example.com' });
    mockedRemove.mockResolvedValue({ success: true });

    await useAccountStore.getState().remove('b@example.com');
    expect(useAccountStore.getState().accounts.map((a) => a.key)).toEqual(['a@example.com']);
  });

  it('subscribe wires account:switched / account:removed and unsubscribe removes them', () => {
    mockedList.mockResolvedValue(listResponse);
    useAccountStore.setState({ accounts: listResponse.accounts, activeKey: 'a@example.com' });

    const unsubscribe = useAccountStore.getState().subscribe();
    expect(socketHandlers['account:switched']).toBeTypeOf('function');
    expect(socketHandlers['account:removed']).toBeTypeOf('function');

    // account:removed prunes locally
    socketHandlers['account:removed']({ key: 'b@example.com' });
    expect(useAccountStore.getState().accounts.map((a) => a.key)).toEqual(['a@example.com']);

    // account:switched triggers a re-fetch AND clears the usage bars: they still hold the
    // PREVIOUS account's numbers (usage data has no account identity), so the display drops to
    // "unknown" until the server's post-switch broadcast delivers the new account's figures.
    const staleUsage: SubscriptionRateLimit = {
      fiveHour: { utilization: 0.5, reset: 'r', status: 'normal' },
    };
    useChatStore.getState().setSubscriptionRateLimit(staleUsage);
    socketHandlers['account:switched']({ key: 'b@example.com', email: 'b@example.com', tier: 'pro' });
    expect(mockedList).toHaveBeenCalled();
    expect(useChatStore.getState().subscriptionRateLimit).toBeNull();
    expect(accountApi.getUsage).toHaveBeenCalled();

    unsubscribe();
    expect(mockOff).toHaveBeenCalledWith('account:switched', expect.any(Function));
    expect(mockOff).toHaveBeenCalledWith('account:removed', expect.any(Function));
  });

  it('account:switched propagates an active usage-API throttle window to the chat store', async () => {
    mockedList.mockResolvedValue(listResponse);
    const until = Date.now() + 290_000;
    vi.mocked(accountApi.getUsage).mockResolvedValue({ rateLimit: null, throttledUntil: until });
    useChatStore.setState({ subscriptionRateLimit: null, usageThrottledUntil: null });

    const unsubscribe = useAccountStore.getState().subscribe();
    socketHandlers['account:switched']({ key: 'b@example.com', email: 'b@example.com', tier: 'pro' });

    await vi.waitFor(() => {
      expect(useChatStore.getState().usageThrottledUntil).toBe(until);
    });
    // No data was fabricated while throttled.
    expect(useChatStore.getState().subscriptionRateLimit).toBeNull();
    unsubscribe();
  });

  it('account:switched drops a stand-down the server no longer holds for the new credential (RU-06.2 verify11 new-A)', async () => {
    // A 429 backoff end is announced like a declared window, but the server resets the backoff
    // on a switch. Kept by the store's keep-the-later rule, it would tell the new account
    // "about N min" while its usage is being read right now.
    mockedList.mockResolvedValue(listResponse);
    let answer: (v: { rateLimit: null; throttledUntil: null; probeFailed: true }) => void = () => {};
    vi.mocked(accountApi.getUsage).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    useChatStore.setState({ subscriptionRateLimit: null, usageThrottledUntil: Date.now() + 240_000 });

    const unsubscribe = useAccountStore.getState().subscribe();
    socketHandlers['account:switched']({ key: 'b@example.com', email: 'b@example.com', tier: 'pro' });
    expect(useChatStore.getState().usageThrottledUntil).toBeNull();

    // The re-read's answer is what decides (here: the new credential's probe failed, unthrottled).
    answer({ rateLimit: null, throttledUntil: null, probeFailed: true });
    await vi.waitFor(() => expect(vi.mocked(accountApi.getUsage)).toHaveBeenCalled());
    expect(useChatStore.getState().usageThrottledUntil).toBeNull();
    unsubscribe();
  });

  it('rateLimit:throttled push flips the store to the honest throttle notice without a refetch', () => {
    // During a rapid-switch burst the server often learns of the Retry-After window only AFTER
    // this tab's usage fetch already resolved (the 429 landed on a probe made stale by the next
    // switch) — the push is the only channel that reaches an already-parked page.
    useChatStore.setState({ subscriptionRateLimit: null, usageThrottledUntil: null });

    const unsubscribe = useAccountStore.getState().subscribe();
    expect(socketHandlers['rateLimit:throttled']).toBeTypeOf('function');

    const until = Date.now() + 300_000;
    socketHandlers['rateLimit:throttled']({ throttledUntil: until });
    expect(useChatStore.getState().usageThrottledUntil).toBe(until);

    unsubscribe();
    expect(mockOff).toHaveBeenCalledWith('rateLimit:throttled', expect.any(Function));
  });

  it('codexRateLimit:update push fills the codex usage slice (Story 44.5)', () => {
    useChatStore.setState({ codexRateLimit: null });

    const unsubscribe = useAccountStore.getState().subscribe();
    expect(socketHandlers['codexRateLimit:update']).toBeTypeOf('function');

    const snapshot = { primary: { usedPercent: 7, windowMinutes: 300, resetsAt: 1785284353 }, planType: 'plus' };
    socketHandlers['codexRateLimit:update'](snapshot);
    expect(useChatStore.getState().codexRateLimit).toEqual(snapshot);

    unsubscribe();
    expect(mockOff).toHaveBeenCalledWith('codexRateLimit:update', expect.any(Function));
    expect(mockOff).toHaveBeenCalledWith('codex:status-changed', expect.any(Function));
  });

  it('codex:status-changed clears the codex usage unconditionally (login OR logout)', () => {
    // Logged out ⇒ there is no next value; logged in ⇒ the next read/turn push refills.
    // Over-clearing is safe — with no background refresher a stale value would be permanent.
    useChatStore.setState({ codexRateLimit: { planType: 'plus' } });

    const unsubscribe = useAccountStore.getState().subscribe();
    socketHandlers['codex:status-changed'](undefined);

    expect(useChatStore.getState().codexRateLimit).toBeNull();
    unsubscribe();
  });

  // ── Story BS-18: which responses may touch `drift`, and which must not ──
  //
  // The rule lives in this store, so both directions of getting it wrong are pinned here. The
  // boundary is "does this response replace the authoritative snapshot?" — NOT "does it change
  // the account array", which is the reading that sweeps removal in with it.

  it('a list read replaces drift wholesale — an absent field is the all-clear', async () => {
    useAccountStore.setState({ drift });
    mockedList.mockResolvedValue(listResponse); // no `drift` field

    await useAccountStore.getState().fetch();

    // "Set it only when present" — the natural way to read an optional field — would leave a
    // resolved banner on screen with nothing able to take it down.
    expect(useAccountStore.getState().drift).toBeNull();
  });

  it('a list read carrying drift raises it', async () => {
    mockedList.mockResolvedValue({ ...listResponse, drift });
    await useAccountStore.getState().fetch();
    expect(useAccountStore.getState().drift).toEqual(drift);
  });

  it('a successful switch CLEARS drift — its response is authoritative but has no drift field', async () => {
    // Wiring the replacement to `fetch` alone passes every other test here and leaves the banner
    // pointing at the pre-switch pair — right when a switch is the moment drift is born. One
    // round trip later the switch broadcast re-reads the list and the true value returns.
    useAccountStore.setState({ drift });
    const switchResponse: AccountSwitchResponse = {
      success: true,
      activeKey: 'b@example.com',
      reauthRequired: false,
      accounts: listResponse.accounts,
    };
    mockedSwitch.mockResolvedValue(switchResponse);

    await useAccountStore.getState().switchTo('b@example.com');

    expect(useAccountStore.getState().drift).toBeNull();
    // And the fix is emptying the slot, not widening the response: a second place computing
    // drift — moments after the check ran — is free to disagree with the list read.
    expect(switchResponse).not.toHaveProperty('drift');
  });

  it('switchTo passes the confirmation flag through and surfaces the surviving engine count', async () => {
    mockedSwitch.mockResolvedValue({
      success: true,
      activeKey: 'b@example.com',
      reauthRequired: false,
      accounts: listResponse.accounts,
      busyEngines: 2,
    });

    const result = await useAccountStore.getState().switchTo('b@example.com', true);

    expect(mockedSwitch).toHaveBeenCalledWith('b@example.com', true);
    // Without widening the return shape the count dies at the store boundary and the warning
    // never reaches the screen.
    expect(result.busyEngines).toBe(2);
  });

  it('removal leaves drift ALONE — action and broadcast alike', async () => {
    // The opposite error, and it looks like a natural extension of the rule above. A removal
    // cannot change the active key (the server refuses removing it) nor who owns the live
    // credential, so a true banner stays true — and clearing it here is unrecoverable in this
    // tab: removal ends in an optimistic prune with no re-read, and the server's stored
    // conclusion is unchanged, so the next tick sees "nothing changed" and stays silent.
    useAccountStore.setState({ accounts: listResponse.accounts, activeKey: 'a@example.com', drift });
    mockedRemove.mockResolvedValue({ success: true });

    await useAccountStore.getState().remove('b@example.com');
    expect(useAccountStore.getState().drift).toEqual(drift);

    const unsubscribe = useAccountStore.getState().subscribe();
    socketHandlers['account:removed']({ key: 'b@example.com' });
    expect(useAccountStore.getState().drift).toEqual(drift);
    unsubscribe();
  });

  it('the repair response is absorbed by the same rule as a list read (both directions)', async () => {
    useAccountStore.setState({ drift: null });
    mockedReconcile.mockResolvedValue({ ...listResponse, drift });
    await expect(useAccountStore.getState().reconcile()).resolves.toEqual(drift);
    expect(useAccountStore.getState().drift).toEqual(drift);

    mockedReconcile.mockResolvedValue(listResponse); // repaired → field gone
    await expect(useAccountStore.getState().reconcile()).resolves.toBeNull();
    expect(useAccountStore.getState().drift).toBeNull();
  });

  it('account:drift raises and clears the banner with no user interaction', () => {
    const unsubscribe = useAccountStore.getState().subscribe();
    expect(socketHandlers['account:drift']).toBeTypeOf('function');

    socketHandlers['account:drift'](drift);
    expect(useAccountStore.getState().drift).toEqual(drift);

    // `null` IS the resolution — "no event" cannot mean "resolved" to a tab already showing it.
    socketHandlers['account:drift'](null);
    expect(useAccountStore.getState().drift).toBeNull();

    unsubscribe();
    expect(mockOff).toHaveBeenCalledWith('account:drift', expect.any(Function));
  });

  it('a REST read that raced a codex:status-changed clear cannot repopulate the store (stale-refill guard)', () => {
    useChatStore.setState({ codexRateLimit: null });
    const unsubscribe = useAccountStore.getState().subscribe();

    // The settings card captures the generation BEFORE its fetch...
    const generation = useChatStore.getState().codexRateLimitGeneration;
    // ...the user logs out (or back in) while the read is in flight...
    socketHandlers['codex:status-changed'](undefined);
    // ...and the OLD read then completes successfully with the old credential's numbers.
    useChatStore.getState().setCodexRateLimit({ planType: 'plus' }, generation);

    // The clear bumped the generation, so the late fill is dropped — no zombie usage.
    expect(useChatStore.getState().codexRateLimit).toBeNull();

    // A FRESH read (post-clear generation) fills normally.
    const freshGeneration = useChatStore.getState().codexRateLimitGeneration;
    useChatStore.getState().setCodexRateLimit({ planType: 'plus' }, freshGeneration);
    expect(useChatStore.getState().codexRateLimit).toEqual({ planType: 'plus' });

    unsubscribe();
  });

  // ── RU-06.2 v2 #6: identity/usage reads answer for the credential active when they LEFT ──

  describe('reads that outlive an identity change', () => {
    function deferred<T>() {
      let resolve!: (v: T) => void;
      const promise = new Promise<T>((r) => { resolve = r; });
      return { promise, resolve };
    }

    it("a switch broadcast's plan and usage reads, answered after a logout, do not revive the departed account", async () => {
      mockedList.mockResolvedValue(listResponse);
      const info = deferred<{ account: { email: string; subscriptionType: string } | null; fetchedAt: number }>();
      const usage = deferred<{ rateLimit: SubscriptionRateLimit | null; throttledUntil: number | null }>();
      vi.mocked(accountApi.get).mockReturnValueOnce(info.promise as never);
      vi.mocked(accountApi.getUsage).mockReturnValueOnce(usage.promise as never);
      useChatStore.setState({ subscriptionRateLimit: null, usageThrottledUntil: null });

      const unsubscribe = useAccountStore.getState().subscribe();
      socketHandlers['account:switched']({ key: 'b@example.com', email: 'b@example.com', tier: 'max' });
      socketHandlers['account:logged-out'](undefined);

      // B's answers arrive after the logout.
      info.resolve({ account: { email: 'b@example.com', subscriptionType: 'max' }, fetchedAt: 1 });
      usage.resolve({ rateLimit: { fiveHour: { utilization: 0.7, reset: 'r', status: 'normal' } }, throttledUntil: null });
      await info.promise;
      await usage.promise;
      await Promise.resolve();

      // A stale "max" would hide the credit warning from whoever signs in next.
      expect(useAccountStore.getState().info).toBeNull();
      expect(useChatStore.getState().subscriptionRateLimit).toBeNull();
      unsubscribe();
    });

    // RU-06.2.verify.v2 신규-1: the server broadcasts a switch before answering it, so on this
    // tab the broadcast's plan read leaves first and is dropped by the response's generation move.
    it("this tab's own switch still lands the new plan when its broadcast beat the response", async () => {
      mockedList.mockResolvedValue(listResponse);
      useAccountStore.setState({ info: { email: 'a@example.com', subscriptionType: 'max' } as never });
      const switchAnswer = deferred<AccountSwitchResponse>();
      mockedSwitch.mockReturnValueOnce(switchAnswer.promise);
      const broadcastRead = deferred<{ account: { email: string; subscriptionType: string }; fetchedAt: number }>();
      const proInfo = { account: { email: 'b@example.com', subscriptionType: 'pro' }, fetchedAt: 2 };
      vi.mocked(accountApi.get)
        .mockReturnValueOnce(broadcastRead.promise as never)
        .mockResolvedValueOnce(proInfo as never);

      const unsubscribe = useAccountStore.getState().subscribe();
      const switching = useAccountStore.getState().switchTo('b@example.com');
      socketHandlers['account:switched']({ key: 'b@example.com', email: 'b@example.com', tier: 'pro' });
      switchAnswer.resolve({ success: true, activeKey: 'b@example.com', reauthRequired: false, accounts: listResponse.accounts });
      await switching;
      broadcastRead.resolve(proInfo);
      await broadcastRead.promise;
      await Promise.resolve();
      await Promise.resolve();

      expect(useAccountStore.getState().info).toEqual({ email: 'b@example.com', subscriptionType: 'pro' });
      unsubscribe();
    });

    // RU-06.1 v2 verify17 new-B: the server filled an account info that held no account — this
    // tab re-reads the plan (it decides Fable billing) without treating it as a switch.
    it('account:info-updated re-reads the account info and leaves the usage alone', async () => {
      vi.mocked(accountApi.get).mockResolvedValueOnce({
        account: { email: 'max@example.com', subscriptionType: 'max' },
        fetchedAt: 1,
      } as never);
      const rateLimit = { fiveHour: { utilization: 0.4, reset: 'r', status: 'normal' } } as SubscriptionRateLimit;
      useChatStore.setState({ subscriptionRateLimit: rateLimit });
      const generation = useAccountStore.getState().identityGeneration;

      const unsubscribe = useAccountStore.getState().subscribe();
      socketHandlers['account:info-updated'](undefined);
      await vi.waitFor(() => expect(useAccountStore.getState().info).toEqual({ email: 'max@example.com', subscriptionType: 'max' }));

      expect(accountApi.getUsage).not.toHaveBeenCalled();
      expect(useChatStore.getState().subscriptionRateLimit).toBe(rateLimit);
      expect(useAccountStore.getState().identityGeneration).toBe(generation);
      unsubscribe();
      expect(socketHandlers['account:info-updated']).toBeUndefined();
    });

    it('an answer with no identity change in between still fills', async () => {
      vi.mocked(accountApi.get).mockResolvedValueOnce({
        account: { email: 'a@example.com', subscriptionType: 'max' },
        fetchedAt: 1,
      } as never);
      await useAccountStore.getState().fetchInfo();
      expect(useAccountStore.getState().info).toEqual({ email: 'a@example.com', subscriptionType: 'max' });
    });
  });

  // ── RU-06.2 v2 #10: one account change at a time ──

  it("refuses a second switch while one is in flight, keeping the first one's pending marker", async () => {
    let finishFirst!: (v: AccountSwitchResponse) => void;
    mockedSwitch.mockImplementationOnce(() => new Promise((r) => { finishFirst = r; }));

    const first = useAccountStore.getState().switchTo('b@example.com');
    await expect(useAccountStore.getState().switchTo('a@example.com')).rejects.toThrow();
    expect(mockedSwitch).toHaveBeenCalledTimes(1);
    expect(useAccountStore.getState().pendingKey).toBe('b@example.com');

    finishFirst({ success: true, activeKey: 'b@example.com', reauthRequired: false, accounts: listResponse.accounts });
    await first;
    expect(useAccountStore.getState().pendingKey).toBeNull();
  });
});
