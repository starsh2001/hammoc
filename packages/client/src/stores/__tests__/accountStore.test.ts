/**
 * Story BS-8: accountStore unit tests — fetch / switch / remove state transitions
 * and WebSocket cross-tab subscription wiring.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { AccountListResponse, AccountSwitchResponse, SubscriptionRateLimit } from '@hammoc/shared';
import { useAccountStore } from '../accountStore';
import { useChatStore } from '../chatStore';
import { accountsApi } from '../../services/api/accountsApi';
import { accountApi } from '../../services/api/account';

vi.mock('../../services/api/accountsApi', () => ({
  accountsApi: {
    list: vi.fn(),
    switch: vi.fn(),
    remove: vi.fn(),
  },
}));

// onSwitched pulls the usage/throttle state once per broadcast — keep it deterministic.
vi.mock('../../services/api/account', () => ({
  accountApi: {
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
    useAccountStore.setState({ accounts: [], activeKey: null, isLoading: false, pendingKey: null });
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
});
