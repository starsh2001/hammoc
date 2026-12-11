/**
 * Account Store (Story BS-8) — Zustand state for the multi-account credential store.
 *
 * Holds the token-free account list + active key, drives switch/remove via REST, and
 * stays in sync across tabs by listening for the server's `account:switched` /
 * `account:removed` broadcasts.
 */

import { create } from 'zustand';
import { toast } from 'sonner';
import i18n from '../i18n';
import type {
  AccountInfo,
  AccountDriftEvent,
  AccountSummary,
  AccountSwitchResponse,
  AccountSwitchedEvent,
  AccountRemovedEvent,
  SubscriptionRateLimit,
  CodexRateLimitSnapshot,
  CodexUsageResponse,
} from '@hammoc/shared';
import { getSocket } from '../services/socket';
import { api } from '../services/api/client';
import { accountsApi } from '../services/api/accountsApi';
import { accountApi } from '../services/api/account';
import { useChatStore } from './chatStore';

/** One "account not saved" notice at a time — a retry that fails again replaces it. */
const CAPTURE_FAILED_TOAST_ID = 'account-capture-failed';

/**
 * List reads are numbered as they leave, and one stores its answer only while it is the latest
 * — a read that left earlier and answers later describes an older server state (SR-D v2 #17).
 * `listFloor` extends that to the other answers that replace the list (switch, repair): reads
 * that left before such a request was sent are older than its answer. Reads that left after it
 * (the switch broadcast's own re-read) stay valid — they are the ones that bring drift back.
 */
let listSeq = 0;
let listFloor = 0;

/** Store a wholesale list answer from a request sent when the newest read was `seqAtRequest`. */
function settleListFloor(seqAtRequest: number): { isLoading?: boolean } {
  listFloor = Math.max(listFloor, seqAtRequest);
  // The read still loading (if any) was just outdated — nothing newer is on its way.
  return listSeq <= listFloor ? { isLoading: false } : {};
}

interface AccountState {
  accounts: AccountSummary[];
  activeKey: string | null;
  isLoading: boolean;
  /** Store key currently being switched/removed (for per-row spinners + disabling). */
  pendingKey: string | null;
  /**
   * Active credential's account info — the app-wide source of `subscriptionType`, which
   * decides whether plan-gated models (Fable 5) bill to the plan or to usage credits.
   * Deliberately NOT read off {@link accounts}: that list only holds accounts captured by a
   * login performed *inside* Hammoc, so a user who ran `claude login` in a terminal has an
   * empty list — and a missing tier fails closed, which would hide Fable 5 from a Max plan.
   * This block comes from the live credential file, so it covers both paths.
   */
  info: AccountInfo | null;
  /**
   * Unpersisted ledger drift, or null for none (Story BS-18).
   *
   * Three places touch this, and the boundary is "does this response replace the authoritative
   * snapshot?" — NOT "does it change the account array":
   *  - FILLED by the list read and by the repair response: both carry the current conclusion, so
   *    an absent field is the all-clear and must clear a shown banner.
   *  - CLEARED by a successful switch: its response replaces accounts + activeKey but has no
   *    drift field, and leaving the old value would keep pointing at the pre-switch accounts —
   *    right when a switch is the moment drift is born. The switch broadcast re-reads the list
   *    one round trip later, so the authoritative value returns on its own.
   *  - UNTOUCHED by removal (action and broadcast alike): a removal cannot change the active key
   *    (the server refuses removing it) nor who owns the live credential, so the drift state is
   *    identical before and after. Clearing it there would be unrecoverable in that tab —
   *    removal ends in an optimistic prune with no re-read, and the server's stored conclusion
   *    is unchanged, so the next tick sees "nothing changed" and stays silent.
   */
  drift: AccountDriftEvent | null;
  /**
   * Bumped every time the active Claude credential changes hands — a switch (this tab's or a
   * broadcast one), an in-app login (announced as a switch), a logout. Identity and usage carry
   * no account of their own, so a read answers for whichever credential was active when it LEFT:
   * every such read captures this value first and drops its answer when it moved meanwhile,
   * instead of reviving the departed account's plan or numbers under the new one.
   */
  identityGeneration: number;
}

interface AccountActions {
  fetch: () => Promise<void>;
  /** Pull the active credential's account info (cached server-side) for {@link AccountState.info}. */
  fetchInfo: () => Promise<void>;
  /**
   * Pull the active credential's usage once into the chat store — dropped when the active
   * credential changed while it was in flight (see {@link AccountState.identityGeneration}).
   */
  loadUsage: () => Promise<void>;
  /** Switch the active account. Returns whether re-authentication is required (AC12), the
   *  refreshed account info for the now-active credential, and how many resident engines
   *  survived the recycle (BS-18 AC11 — the screen layer decides how to say so). */
  switchTo: (key: string, confirmEngineTeardown?: boolean) => Promise<{
    reauthRequired: boolean;
    accountInfo?: AccountSwitchResponse['accountInfo'];
    busyEngines: number;
  }>;
  remove: (key: string) => Promise<void>;
  /**
   * Re-run the server's ledger integrity check and absorb the result (BS-18 AC5). Returns the
   * remaining drift, or null once it is resolved — one round trip decides, because the repair
   * answers with the same shape as a list read.
   */
  reconcile: () => Promise<AccountDriftEvent | null>;
  /** Wire WebSocket cross-tab sync. Returns an unsubscribe cleanup. */
  subscribe: () => () => void;
}

type AccountStore = AccountState & AccountActions;

/**
 * The active credential changed hands: move the generation (in-flight identity/usage reads now
 * belong to the departed account) and clear the displayed usage — it carries no account
 * identity, so the previous account's numbers would otherwise sit under the new one. The fills
 * that follow (a read, the server's post-switch broadcast) refill it; a failed one leaves the
 * honest "unknown" state.
 */
function identityChanged(): void {
  useAccountStore.setState((state) => ({ identityGeneration: state.identityGeneration + 1 }));
  useChatStore.getState().setSubscriptionRateLimit(null);
  // The remembered stand-down goes too, past the setter's keep-the-later-window rule: part of it
  // is the 429 backoff, which the server resets for the new credential — kept, it would announce
  // "about N min" for an account that is being read right now. A declared window (endpoint-wide)
  // is not lost: a switch re-reads usage right after, and that answer carries it again (a logout
  // leaves no credential whose usage could be read).
  useChatStore.setState({ usageThrottledUntil: null, usageThrottleNotedAt: null });
}

export const useAccountStore = create<AccountStore>((set, get) => ({
  accounts: [],
  activeKey: null,
  isLoading: false,
  pendingKey: null,
  info: null,
  drift: null,
  identityGeneration: 0,

  fetchInfo: async () => {
    const generation = get().identityGeneration;
    try {
      const res = await accountApi.get();
      if (get().identityGeneration !== generation) return;
      set({ info: res.account ?? null });
    } catch {
      // Best-effort: an unreachable/unauthenticated account endpoint leaves the tier unknown,
      // which the billing helpers already treat as "assume credits" (fail closed).
    }
  },

  loadUsage: async () => {
    const generation = get().identityGeneration;
    try {
      const res = await accountApi.getUsage();
      if (get().identityGeneration !== generation) return;
      const chat = useChatStore.getState();
      // Carries `throttledUntil` too, so a page inside a usage-API Retry-After window (no
      // broadcast will come) can explain the empty bars instead of "checking…" forever.
      chat.setUsageThrottledUntil(res.throttledUntil ?? null);
      if (res.rateLimit) chat.setSubscriptionRateLimit(res.rateLimit);
    } catch {
      // The broadcast / poller remain the fallback; the UI shows the empty state meanwhile.
    }
  },

  fetch: async () => {
    const seq = ++listSeq;
    set({ isLoading: true });
    try {
      const res = await accountsApi.list();
      if (seq !== listSeq || seq <= listFloor) return;
      // `drift` is replaced wholesale, not merged: every list read carries the current
      // conclusion, so an absent field is the all-clear. "Set it only when present" would leave
      // a resolved banner on screen forever.
      set({ accounts: res.accounts, activeKey: res.activeKey, drift: res.drift ?? null, isLoading: false });
    } catch {
      if (seq === listSeq && seq > listFloor) set({ isLoading: false });
    }
  },

  switchTo: async (key: string, confirmEngineTeardown?: boolean) => {
    // One account change at a time. A switch takes seconds (engine recycle + bootstrap) and two
    // overlapping ones answer in whatever order the server finishes them, so the later-arriving
    // answer — not the account the server ends on — would be what this tab shows, and the single
    // pending slot would be released by whichever finished first. The rows disable themselves
    // while one is pending; this refuses the rest.
    if (get().pendingKey !== null) {
      throw new Error('Another account change is still in progress');
    }
    set({ pendingKey: key });
    const seqAtRequest = listSeq;
    try {
      const res = await accountsApi.switch(key, confirmEngineTeardown);
      // Same authoritative replacement as fetch — and this response has no drift field, so the
      // slot is cleared rather than left describing the pre-switch pair. Widening the switch
      // response to carry drift instead would add a second place that computes it, moments
      // after the check just ran, free to disagree with the list read.
      set({
        accounts: res.accounts, activeKey: res.activeKey, drift: null, pendingKey: null,
        ...settleListFloor(seqAtRequest),
      });
      identityChanged();
      // Moving the generation drops every plan read still in flight — including the one this
      // switch's own broadcast started when its frame beat this response (the server emits it
      // first). Whoever invalidates the reads re-issues them: without this the app-wide tier
      // stayed on the departed account. The usage fill is the section's (`onActiveChanged`).
      void get().fetchInfo();
      return {
        reauthRequired: res.reauthRequired,
        accountInfo: res.accountInfo,
        busyEngines: res.busyEngines ?? 0,
      };
    } catch (err) {
      set({ pendingKey: null });
      throw err;
    }
  },

  reconcile: async () => {
    const seqAtRequest = listSeq;
    const res = await accountsApi.reconcile();
    set({
      accounts: res.accounts, activeKey: res.activeKey, drift: res.drift ?? null,
      ...settleListFloor(seqAtRequest),
    });
    return res.drift ?? null;
  },

  remove: async (key: string) => {
    if (get().pendingKey !== null) {
      throw new Error('Another account change is still in progress');
    }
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
      // Another tab (or this one) switched, or an in-app login made a new credential active.
      // The usage bars still show the PREVIOUS account's numbers and in-flight reads answer for
      // it — move the generation and clear to "unknown". The server probes the new credential
      // right after a switch and broadcasts the result, which refills these within ~one round
      // trip; a failed probe just leaves the bars empty.
      identityChanged();
      // An "account not saved" notice is about the login that was live when it appeared; this
      // one replaced it, so the notice (and its retry) no longer describes anything (verify5
      // new-2). Whatever the new login's own capture concludes arrives on its own.
      toast.dismiss(CAPTURE_FAILED_TOAST_ID);
      // Re-pull the authoritative list + active marker.
      get().fetch();
      // The new credential may sit on a different plan, and the tier decides whether Fable 5
      // bills to the plan or to credits — refresh it with the identity, not on the next reload.
      void get().fetchInfo();
      void get().loadUsage();
    };
    const onRemoved = (e: AccountRemovedEvent) => {
      // Deliberately leaves `drift` alone — see the field's comment. A removal changes neither
      // the active key nor the live credential's owner, so a true banner stays true.
      set((state) => ({ accounts: state.accounts.filter((a) => a.key !== e.key) }));
    };
    // Ledger drift detected or resolved server-side (BS-18 AC13): a tab parked on the settings
    // page learns of it with no interaction. `null` IS the resolution — the banner unmounts.
    const onDrift = (e: AccountDriftEvent | null) => {
      set({ drift: e });
    };
    const onLoggedOut = () => {
      // Logout cleared the active credential server-side. Refresh the list so the active
      // marker drops (the just-logged-out account must regain its Switch button), and clear
      // the displayed usage: unlike a switch, a missed clear here is PERMANENT — without a
      // credential the probe returns null and null results are never broadcast, so nothing
      // could ever correct the departed account's numbers (or its credit alternation). The
      // generation moves with it, so a read that left before the logout cannot refill either.
      identityChanged();
      // No login is left for an "account not saved" notice to describe (verify5 new-2).
      toast.dismiss(CAPTURE_FAILED_TOAST_ID);
      get().fetch();
      // No credential ⇒ no tier. Clearing rather than keeping the departed account's plan
      // matters for billing: a stale "max" would suppress the credit warning for whoever
      // logs in next. Unknown fails closed.
      set({ info: null });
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
    // Story 44.5: codex usage — the onRateLimitUpdate mirror for the codex engine
    // (per-turn pass-through broadcast; no generation arg — pushes are live at emission).
    const onCodexRateLimitUpdate = (data: CodexRateLimitSnapshot) => {
      useChatStore.getState().setCodexRateLimit(data);
    };
    // Any codex availability transition (login OR logout) invalidates the displayed
    // usage: logged out ⇒ there is no next value; logged in ⇒ the next read/turn push
    // refills. Over-clearing is safe — a stale value would be permanent (no background
    // refresher exists for codex, unlike Claude's poller). The clear also bumps the
    // store generation, dropping any pre-transition in-flight REST read that would
    // otherwise repopulate the display with the old credential's numbers.
    const onCodexStatusChanged = () => {
      useChatStore.getState().clearCodexRateLimit();
    };
    // RU-06.1 v2 #20: a login whose owner lookup failed is not stored under a guessed key — the
    // server asks again in the background and reports here. A save also arrives as
    // account:switched (the list refresh); a give-up keeps the login but leaves the account out
    // of the list, so it says so and offers the retry until dismissed. A give-up whose login is
    // no longer live (`gone`) cannot be retried — only a new login saves it (verify5 new-2).
    const onCaptureSettled = (e: { saved: boolean; reason?: 'unverified' | 'gone' }) => {
      if (e.saved) {
        toast.dismiss(CAPTURE_FAILED_TOAST_ID);
        toast.success(i18n.t('account.multiAccount.captureSaved', { ns: 'settings' }));
        return;
      }
      if (e.reason === 'gone') {
        toast.error(i18n.t('account.multiAccount.captureGone', { ns: 'settings' }), {
          id: CAPTURE_FAILED_TOAST_ID,
          duration: Infinity,
        });
        return;
      }
      toast.error(i18n.t('account.multiAccount.captureFailed', { ns: 'settings' }), {
        id: CAPTURE_FAILED_TOAST_ID,
        duration: Infinity,
        action: {
          label: i18n.t('account.multiAccount.captureRetry', { ns: 'settings' }),
          onClick: () => getSocket().emit('account:capture-retry'),
        },
      });
    };
    // A reconnect is a new connection: every account event sent while this browser was away is
    // lost (SR-D v2 #6) — and the server replays none of them (it re-sends only a cached usage,
    // and only when one exists). So read the current state back, as replacements: a switch,
    // logout, drift change or plan change made meanwhile lands either way. App resume reaches
    // this too — it reconnects a socket it suspects is dead.
    // RU-06.1 v2 verify17 new-B: the server's account info held no account and the engine wrote
    // its login identity later (a credential that arrived without it, filled in on the first
    // turn). Nothing else changed — no switch, so the usage and notices stay — only the plan and
    // email this tab shows must catch up (the plan decides whether Fable bills to it).
    const onInfoUpdated = () => {
      void get().fetchInfo();
    };
    const onReconnect = () => {
      void get().fetch();
      void get().fetchInfo();
      void resyncClaudeUsage();
      void resyncCodexUsage();
    };
    // Unlike loadUsage, an empty answer clears: after a logout missed offline the server has no
    // credential, answers null, and never broadcasts — the departed numbers would stay for good.
    // A probe that merely failed (`probeFailed`) is no exception: the server then answers with its
    // own last value when it is within the freshness bound, so a fresh one stays. What this
    // browser still shows from before the gap is not kept in its place — a switch missed offline
    // would leave the departed account's numbers under the new one, and nothing here can tell.
    // The empty bars then show the stand-down's end (`throttledUntil`), not an open "checking…".
    const resyncClaudeUsage = async () => {
      const generation = get().identityGeneration;
      try {
        const res = await accountApi.getUsage();
        if (get().identityGeneration !== generation) return;
        const chat = useChatStore.getState();
        chat.setUsageThrottledUntil(res.throttledUntil ?? null);
        chat.setSubscriptionRateLimit(res.rateLimit ?? null);
      } catch {
        // Unreachable server: the next reconnect or broadcast settles it.
      }
    };
    // Codex usage is live-only (the server keeps no copy to replay), and a missed
    // `codex:status-changed` would leave the old login's numbers for good. Only a value on screen
    // can be wrong, so only then: drop it like a status change would, and read the live one.
    const resyncCodexUsage = async () => {
      const chat = useChatStore.getState();
      if (chat.codexRateLimit === null) return;
      chat.clearCodexRateLimit();
      const generation = useChatStore.getState().codexRateLimitGeneration;
      try {
        const res = await api.get<CodexUsageResponse>('/codex-usage');
        if (res.rateLimits) useChatStore.getState().setCodexRateLimit(res.rateLimits, generation);
      } catch {
        // Stays cleared — the next Codex turn or the settings page refills it.
      }
    };
    socket.on('connect', onReconnect);
    socket.on('account:switched', onSwitched);
    socket.on('account:removed', onRemoved);
    socket.on('account:drift', onDrift);
    socket.on('account:logged-out', onLoggedOut);
    socket.on('account:info-updated', onInfoUpdated);
    socket.on('rateLimit:update', onRateLimitUpdate);
    socket.on('rateLimit:throttled', onThrottled);
    socket.on('codexRateLimit:update', onCodexRateLimitUpdate);
    socket.on('codex:status-changed', onCodexStatusChanged);
    socket.on('account:capture-settled', onCaptureSettled);
    return () => {
      socket.off('connect', onReconnect);
      socket.off('account:capture-settled', onCaptureSettled);
      socket.off('account:switched', onSwitched);
      socket.off('account:removed', onRemoved);
      socket.off('account:drift', onDrift);
      socket.off('account:logged-out', onLoggedOut);
      socket.off('account:info-updated', onInfoUpdated);
      socket.off('rateLimit:update', onRateLimitUpdate);
      socket.off('rateLimit:throttled', onThrottled);
      socket.off('codexRateLimit:update', onCodexRateLimitUpdate);
      socket.off('codex:status-changed', onCodexStatusChanged);
    };
  },
}));
