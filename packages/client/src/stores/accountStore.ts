/**
 * Account Store (Story BS-8) — Zustand state for the multi-account credential store.
 *
 * Holds the token-free account list + active key, drives switch/remove via REST, and
 * stays in sync across tabs by listening for the server's `account:switched` /
 * `account:removed` broadcasts.
 */

import { create } from 'zustand';
import type {
  AccountSummary,
  AccountSwitchResponse,
  AccountSwitchedEvent,
  AccountRemovedEvent,
  SubscriptionRateLimit,
} from '@hammoc/shared';
import { getSocket } from '../services/socket';
import { accountsApi } from '../services/api/accountsApi';
import { accountApi } from '../services/api/account';
import { useChatStore } from './chatStore';

interface AccountState {
  accounts: AccountSummary[];
  activeKey: string | null;
  isLoading: boolean;
  /** Store key currently being switched/removed (for per-row spinners + disabling). */
  pendingKey: string | null;
}

interface AccountActions {
  fetch: () => Promise<void>;
  /** Switch the active account. Returns whether re-authentication is required (AC12), plus
   *  the refreshed account info for the now-active credential. */
  switchTo: (key: string) => Promise<{ reauthRequired: boolean; accountInfo?: AccountSwitchResponse['accountInfo'] }>;
  remove: (key: string) => Promise<void>;
  /** Wire WebSocket cross-tab sync. Returns an unsubscribe cleanup. */
  subscribe: () => () => void;
}

type AccountStore = AccountState & AccountActions;

export const useAccountStore = create<AccountStore>((set, get) => ({
  accounts: [],
  activeKey: null,
  isLoading: false,
  pendingKey: null,

  fetch: async () => {
    set({ isLoading: true });
    try {
      const res = await accountsApi.list();
      set({ accounts: res.accounts, activeKey: res.activeKey, isLoading: false });
    } catch {
      set({ isLoading: false });
    }
  },

  switchTo: async (key: string) => {
    set({ pendingKey: key });
    try {
      const res = await accountsApi.switch(key);
      set({ accounts: res.accounts, activeKey: res.activeKey, pendingKey: null });
      return { reauthRequired: res.reauthRequired, accountInfo: res.accountInfo };
    } catch (err) {
      set({ pendingKey: null });
      throw err;
    }
  },

  remove: async (key: string) => {
    set({ pendingKey: key });
    try {
      await accountsApi.remove(key);
      // Optimistic local prune; the broadcast also reaches other tabs.
      set((state) => ({
        accounts: state.accounts.filter((a) => a.key !== key),
        pendingKey: null,
      }));
    } catch (err) {
      set({ pendingKey: null });
      throw err;
    }
  },

  subscribe: () => {
    const socket = getSocket();
    const onSwitched = (_e: AccountSwitchedEvent) => {
      // Another tab (or this one) switched — re-pull the authoritative list + active marker.
      get().fetch();
      // The usage bars still show the PREVIOUS account's numbers, and usage data carries no
      // account identity — clear to the "unknown" state instead of leaving stale figures under
      // the new identity. The server probes the new credential right after the switch and
      // broadcasts the result, which refills these within ~one round trip; a failed probe just
      // leaves the bars empty (fills ignore null responses and never clear on their own).
      useChatStore.getState().setSubscriptionRateLimit(null);
      // Pull the usage state once: fills fresh data when available, and — when the usage API
      // is inside a Retry-After window (no broadcast will come) — carries `throttledUntil` so
      // this tab can explain the empty bars honestly instead of "checking…" forever.
      void accountApi.getUsage()
        .then((res) => {
          const chat = useChatStore.getState();
          chat.setUsageThrottledUntil(res.throttledUntil ?? null);
          if (res.rateLimit) chat.setSubscriptionRateLimit(res.rateLimit);
        })
        .catch(() => { /* broadcast/poller remain the fallback */ });
    };
    const onRemoved = (e: AccountRemovedEvent) => {
      set((state) => ({ accounts: state.accounts.filter((a) => a.key !== e.key) }));
    };
    const onLoggedOut = () => {
      // Logout cleared the active credential server-side. Refresh the list so the active
      // marker drops (the just-logged-out account must regain its Switch button), and clear
      // the displayed usage: unlike a switch, a missed clear here is PERMANENT — without a
      // credential the probe returns null and null results are never broadcast, so nothing
      // could ever correct the departed account's numbers (or its credit alternation).
      get().fetch();
      useChatStore.getState().setSubscriptionRateLimit(null);
    };
    // Usage broadcasts (2-min poll, post-switch push, throttle-recovery one-shot) must reach
    // EVERY page that can display usage — the settings page in particular promises "resumes
    // automatically" during a throttle window, which only holds if this listener is mounted
    // independently of the chat page.
    const onRateLimitUpdate = (data: SubscriptionRateLimit) => {
      useChatStore.getState().setSubscriptionRateLimit(data);
    };
    // The server pushes a declared Retry-After window the moment it learns of one (rapid-switch
    // bursts often reveal it only AFTER this tab's usage fetch already resolved) — flip parked
    // pages to the honest throttle notice without a refetch. The store setter is monotonic, so
    // a racing late "no throttle info" REST response cannot erase this again.
    const onThrottled = (data: { throttledUntil: number }) => {
      useChatStore.getState().setUsageThrottledUntil(data.throttledUntil);
    };
    socket.on('account:switched', onSwitched);
    socket.on('account:removed', onRemoved);
    socket.on('account:logged-out', onLoggedOut);
    socket.on('rateLimit:update', onRateLimitUpdate);
    socket.on('rateLimit:throttled', onThrottled);
    return () => {
      socket.off('account:switched', onSwitched);
      socket.off('account:removed', onRemoved);
      socket.off('account:logged-out', onLoggedOut);
      socket.off('rateLimit:update', onRateLimitUpdate);
      socket.off('rateLimit:throttled', onThrottled);
    };
  },
}));
