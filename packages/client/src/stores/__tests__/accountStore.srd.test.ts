/**
 * SR-D v2 — account state across disconnects and overlapping reads.
 *
 * #6  account events missed while the socket was down (switch, logout, drift, Codex status) are
 *     recovered by re-reading on reconnect — the read replaces, so a logout clears old numbers
 * #17 a list read that left before a newer one (or before a switch answer) cannot overwrite it
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type {
  AccountListResponse,
  AccountSwitchResponse,
  CodexRateLimitSnapshot,
  SubscriptionRateLimit,
} from '@hammoc/shared';
import { useAccountStore } from '../accountStore';
import { useChatStore } from '../chatStore';
import { accountsApi } from '../../services/api/accountsApi';
import { accountApi } from '../../services/api/account';
import { api } from '../../services/api/client';

vi.mock('../../services/api/accountsApi', () => ({
  accountsApi: { list: vi.fn(), switch: vi.fn(), remove: vi.fn(), reconcile: vi.fn() },
}));
vi.mock('../../services/api/account', () => ({
  accountApi: {
    get: vi.fn(async () => ({ account: null, fetchedAt: null })),
    getUsage: vi.fn(async () => ({ rateLimit: null, throttledUntil: null })),
  },
}));
vi.mock('../../services/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/api/client')>();
  return { ...actual, api: { get: vi.fn() } };
});

const socketHandlers: Record<string, (arg?: unknown) => void> = {};
vi.mock('../../services/socket', () => ({
  getSocket: () => ({
    on: (ev: string, cb: (arg?: unknown) => void) => { socketHandlers[ev] = cb; },
    off: (ev: string) => { delete socketHandlers[ev]; },
    emit: vi.fn(),
  }),
}));

const mockedList = vi.mocked(accountsApi.list);
const mockedSwitch = vi.mocked(accountsApi.switch);
const mockedInfo = vi.mocked(accountApi.get);
const mockedUsage = vi.mocked(accountApi.getUsage);
const mockedApiGet = vi.mocked(api.get);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

const listOf = (active: string): AccountListResponse => ({
  activeKey: active,
  accounts: [
    { key: 'a@x.com', email: 'a@x.com', tier: 'max', active: active === 'a@x.com', lastUsedAt: 1 },
    { key: 'b@x.com', email: 'b@x.com', tier: 'pro', active: active === 'b@x.com', lastUsedAt: 2 },
  ],
});

const usage = { fiveHour: { utilization: 40 } } as unknown as SubscriptionRateLimit;
const codexUsage = { planType: 'plus' } as CodexRateLimitSnapshot;

describe('accountStore — SR-D v2', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Once-queues left by an earlier case must not answer this one's reads.
    mockedList.mockReset();
    mockedSwitch.mockReset();
    mockedApiGet.mockReset();
    mockedInfo.mockReset().mockResolvedValue({ account: null, fetchedAt: null } as never);
    mockedUsage.mockReset().mockResolvedValue({ rateLimit: null, throttledUntil: null } as never);
    for (const k of Object.keys(socketHandlers)) delete socketHandlers[k];
    useAccountStore.setState({
      accounts: [], activeKey: null, isLoading: false, pendingKey: null, drift: null, info: null,
    });
    useChatStore.setState({ subscriptionRateLimit: null, codexRateLimit: null });
  });

  describe('#6 reconnect re-read', () => {
    it('re-reads the list, plan and usage after a reconnect', async () => {
      const cleanup = useAccountStore.getState().subscribe();
      useAccountStore.setState({ ...listOf('a@x.com'), info: { subscriptionType: 'max' } as never });
      mockedList.mockResolvedValueOnce({ ...listOf('b@x.com'), drift: { actualKey: 'b@x.com' } as never });
      mockedInfo.mockResolvedValueOnce({ account: { subscriptionType: 'pro' } as never, fetchedAt: 1 } as never);
      mockedUsage.mockResolvedValueOnce({ rateLimit: usage, throttledUntil: null } as never);

      socketHandlers.connect?.();
      await flush();

      const state = useAccountStore.getState();
      expect(state.activeKey).toBe('b@x.com');
      expect(state.drift).toEqual({ actualKey: 'b@x.com' });
      expect(state.info).toEqual({ subscriptionType: 'pro' });
      expect(useChatStore.getState().subscriptionRateLimit).toEqual(usage);
      cleanup();
    });

    it('a logout missed while offline clears the departed account\'s usage on reconnect', async () => {
      const cleanup = useAccountStore.getState().subscribe();
      useChatStore.getState().setSubscriptionRateLimit(usage);
      useAccountStore.setState({ info: { subscriptionType: 'max' } as never });
      mockedList.mockResolvedValueOnce({ activeKey: null, accounts: [] } as never);
      mockedInfo.mockResolvedValueOnce({ account: null, fetchedAt: null } as never);
      // No credential: the server's probe answers null and nothing is ever broadcast.
      mockedUsage.mockResolvedValueOnce({ rateLimit: null, throttledUntil: null } as never);

      socketHandlers.connect?.();
      await flush();

      expect(useChatStore.getState().subscriptionRateLimit).toBeNull();
      expect(useAccountStore.getState().info).toBeNull();
      cleanup();
    });

    it('a Codex usage shown before the drop is re-read live, and cleared when Codex logged out', async () => {
      const cleanup = useAccountStore.getState().subscribe();
      useChatStore.getState().setCodexRateLimit(codexUsage);
      mockedList.mockResolvedValueOnce(listOf('a@x.com'));
      mockedApiGet.mockResolvedValueOnce({ unavailableReason: 'not-authenticated' });

      socketHandlers.connect?.();
      await flush();

      expect(mockedApiGet).toHaveBeenCalledWith('/codex-usage');
      expect(useChatStore.getState().codexRateLimit).toBeNull();
      cleanup();
    });

    it('a Codex usage still valid after the drop comes back from the live read', async () => {
      const cleanup = useAccountStore.getState().subscribe();
      useChatStore.getState().setCodexRateLimit(codexUsage);
      mockedList.mockResolvedValueOnce(listOf('a@x.com'));
      const fresh = { planType: 'pro' } as CodexRateLimitSnapshot;
      mockedApiGet.mockResolvedValueOnce({ rateLimits: fresh });

      socketHandlers.connect?.();
      await flush();

      expect(useChatStore.getState().codexRateLimit).toEqual(fresh);
      cleanup();
    });

    it('no Codex usage on screen ⇒ no live Codex read (it spawns the CLI)', async () => {
      const cleanup = useAccountStore.getState().subscribe();
      mockedList.mockResolvedValueOnce(listOf('a@x.com'));
      socketHandlers.connect?.();
      await flush();
      expect(mockedApiGet).not.toHaveBeenCalled();
      cleanup();
    });
  });

  describe('#17 list read ordering', () => {
    it('a list read that left first and answers last does not overwrite the newer one', async () => {
      const first = deferred<AccountListResponse>();
      const second = deferred<AccountListResponse>();
      mockedList.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

      const firstDone = useAccountStore.getState().fetch();
      const secondDone = useAccountStore.getState().fetch();
      second.resolve(listOf('b@x.com'));
      await secondDone;
      first.resolve({ ...listOf('a@x.com'), drift: { actualKey: 'a@x.com' } as never });
      await firstDone;

      expect(useAccountStore.getState().activeKey).toBe('b@x.com');
      expect(useAccountStore.getState().drift).toBeNull();
      expect(useAccountStore.getState().isLoading).toBe(false);
    });

    it('a list read that left before a switch answered cannot revert the switch', async () => {
      const stale = deferred<AccountListResponse>();
      mockedList.mockReturnValueOnce(stale.promise);
      const switchResponse: AccountSwitchResponse = {
        success: true, reauthRequired: false, ...listOf('b@x.com'),
      } as AccountSwitchResponse;
      mockedSwitch.mockResolvedValueOnce(switchResponse);

      const staleDone = useAccountStore.getState().fetch();
      await useAccountStore.getState().switchTo('b@x.com');
      stale.resolve(listOf('a@x.com'));
      await staleDone;

      expect(useAccountStore.getState().activeKey).toBe('b@x.com');
      expect(useAccountStore.getState().isLoading).toBe(false);
    });

    it("the switch broadcast's own re-read, sent after the switch request, still lands (drift returns)", async () => {
      const switchAnswer = deferred<AccountSwitchResponse>();
      mockedSwitch.mockReturnValueOnce(switchAnswer.promise);
      const broadcastRead = deferred<AccountListResponse>();
      mockedList.mockReturnValueOnce(broadcastRead.promise);

      const switched = useAccountStore.getState().switchTo('b@x.com');
      const readDone = useAccountStore.getState().fetch();
      switchAnswer.resolve({ success: true, reauthRequired: false, ...listOf('b@x.com') } as AccountSwitchResponse);
      await switched;
      broadcastRead.resolve({ ...listOf('b@x.com'), drift: { actualKey: 'b@x.com' } as never });
      await readDone;

      expect(useAccountStore.getState().drift).toEqual({ actualKey: 'b@x.com' });
    });
  });
});
