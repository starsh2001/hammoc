/**
 * The in-app login in flight, one store per engine (RU-08 v2 #49).
 *
 * A login is ONE fact on the server — one login process per connection — so it lives here, not in
 * a login screen's local state. The settings page draws exactly one layout at a time and swaps
 * the whole tree when the window crosses the 768px boundary (a phone turning around crosses it),
 * so the login screen unmounts and a new one mounts somewhere else. With the state in the screen
 * that lost the code the user still had to type (Codex) or cancelled the login outright (Claude).
 *
 * - The store hears the login events itself, once — not each screen — from the first screen
 *   mounting until the login is left, so an outcome arriving while the layout swaps (no screen
 *   mounted) is kept for the screen that comes back.
 * - Leaving = no login screen of that engine is left. A screen unmounting does not end the login
 *   at once: the check runs on the next macrotask, and a screen of the same engine mounting
 *   before it (the layout swap mounts the new one in the same commit) keeps the login. Only when
 *   none came back is the server's login process cancelled and the store reset — the old
 *   "leaving the login screen ends the login" rule (cancel, back, another settings area).
 * - The outcome callbacks (toast, refetch, onboarding's next step) are delivered once, to the
 *   screen mounted when the outcome arrives — or to the next one, if it arrived mid-swap.
 */

import { create, type StoreApi, type UseBoundStore } from 'zustand';
import type {
  AccountInfo,
  ClaudeLoginErrorReason,
  CodexLoginErrorReason,
  CodexStatusResponse,
} from '@hammoc/shared';
import { getSocket } from '../services/socket';
import { setLoginInProgress, type LoginEngine } from '../services/loginState';
import i18n from '../i18n';

export type LoginPhase =
  | 'idle'
  | 'initializing'
  | 'method-select'
  | 'awaiting-auth'
  | 'code-input'
  | 'completing'
  | 'done'
  | 'error';

/** Why the login failed: the server's reason, or the connection dropping mid-login (client-side). */
export type ClaudeLoginFailure = ClaudeLoginErrorReason | 'connection-lost';

export type CodexLoginPhase = 'idle' | 'initializing' | 'awaiting-auth' | 'done' | 'error';

/** What opened Claude's login panel in Settings › Account. It only picks the hint. */
export type ClaudeLoginPanel = 'relogin' | 'add';

/** A login the server is still running for this connection (started, not yet settled). */
export const isActiveLoginPhase = (phase: string): boolean =>
  phase !== 'idle' && phase !== 'done' && phase !== 'error';

export type LoginOutcome<TComplete> =
  | { seq: number; kind: 'complete'; payload: TComplete }
  | { seq: number; kind: 'error'; message: string };

let outcomeSeq = 0;

/**
 * Login-screen presence for one engine: how many screens are mounted, and the deferred "left"
 * check. Exported through each store's `enterScreen` / `exitScreen` / `takeOutcome`. The store
 * hears the login events while a screen is mounted and through a swap gap; once left (the login
 * reset) nothing of it is pending, so it stops listening until a screen mounts again.
 */
function createPresence(listen: () => () => void, onLeave: () => void) {
  let screens = 0;
  let delivered = 0;
  let stopListening: (() => void) | null = null;
  return {
    enter() {
      screens++;
      // Hear the login events from the first screen on, through any swap gap, until it is left.
      if (!stopListening) stopListening = listen();
    },
    exit() {
      screens--;
      setTimeout(() => {
        if (screens !== 0) return;
        onLeave();
        stopListening?.();
        stopListening = null;
      }, 0);
    },
    /** True once per outcome — the first screen to see it delivers its callbacks. */
    take(seq: number): boolean {
      if (seq <= delivered) return false;
      delivered = seq;
      return true;
    },
  };
}

// ── Claude ────────────────────────────────────────────────────────────────────────────────────

interface ClaudeLoginData {
  phase: LoginPhase;
  url: string | null;
  /** The code the user is typing (kept across a layout swap). */
  code: string;
  errorMsg: string | null;
  errorReason: ClaudeLoginFailure | null;
  /** Settings › Account's login panel, open while set. */
  panel: ClaudeLoginPanel | null;
  outcome: LoginOutcome<AccountInfo | null> | null;
}

export interface ClaudeLoginStore extends ClaudeLoginData {
  start: () => void;
  selectMethod: (method: 1 | 2 | 3) => void;
  setCode: (code: string) => void;
  submitCode: () => void;
  /** Open the account panel. A login already running carries on in it; otherwise it starts fresh. */
  openPanel: (purpose: ClaudeLoginPanel) => void;
  /** Close the account panel — the user's "cancel": a login still running is ended. */
  closePanel: () => void;
  enterScreen: () => void;
  exitScreen: () => void;
  takeOutcome: (seq: number) => boolean;
}

const CLAUDE_IDLE: ClaudeLoginData = {
  phase: 'idle',
  url: null,
  code: '',
  errorMsg: null,
  errorReason: null,
  panel: null,
  outcome: null,
};

export const useClaudeLoginStore: UseBoundStore<StoreApi<ClaudeLoginStore>> = create<ClaudeLoginStore>((set, get) => {
  const cancelIfRunning = () => {
    if (isActiveLoginPhase(get().phase)) getSocket().emit('auth:cancel');
  };
  const presence = createPresence(listenClaude, () => {
    cancelIfRunning();
    set({ ...CLAUDE_IDLE });
  });
  return {
    ...CLAUDE_IDLE,
    start: () => {
      set({ phase: 'initializing', url: null, code: '', errorMsg: null, errorReason: null });
      getSocket().emit('auth:start');
    },
    selectMethod: (method) => {
      set({ phase: 'awaiting-auth' });
      getSocket().emit('auth:select-method', { method });
    },
    setCode: (code) => set({ code }),
    submitCode: () => {
      const clean = get().code.trim();
      if (!clean) return;
      set({ phase: 'completing' });
      getSocket().emit('auth:submit-code', { code: clean });
    },
    openPanel: (purpose) => {
      if (isActiveLoginPhase(get().phase)) set({ panel: purpose });
      else set({ ...CLAUDE_IDLE, panel: purpose });
    },
    closePanel: () => {
      cancelIfRunning();
      set({ ...CLAUDE_IDLE });
    },
    enterScreen: () => presence.enter(),
    exitScreen: () => presence.exit(),
    takeOutcome: (seq) => presence.take(seq),
  };
});

function listenClaude(): () => void {
  const socket = getSocket();
  const store = useClaudeLoginStore;
  // Subscription-only login: when the server detects claude's 3-option method menu, auto-pick
  // option 1 (Claude account with subscription) rather than surfacing a chooser. Console uses a
  // different OAuth domain our URL detector doesn't match, and third-party (Bedrock/Vertex) is a
  // multi-step interactive credential wizard — neither fits this flow. API-billing users have the
  // onboarding "API key" step instead. The brief method-select phase is skipped straight to
  // awaiting-auth so no dead chooser flickers on screen.
  const onMethodPrompt = () => {
    store.setState({ phase: 'awaiting-auth' });
    socket.emit('auth:select-method', { method: 1 });
  };
  const onUrl = (data: { url: string }) => {
    store.setState({ url: data.url, phase: 'awaiting-auth' });
  };
  const onCodePrompt = () => store.setState({ phase: 'code-input' });
  const onComplete = (data: { account: AccountInfo | null }) => {
    store.setState({ phase: 'done', outcome: { seq: ++outcomeSeq, kind: 'complete', payload: data.account } });
  };
  const onError = (data: { message: string; reason?: ClaudeLoginErrorReason }) => {
    // A logout failure without an ack travels on this event too; with no login of ours running
    // it is not a login outcome (the store hears it even with no login screen mounted).
    if (!isActiveLoginPhase(store.getState().phase)) return;
    store.setState({
      phase: 'error',
      errorMsg: data.message,
      errorReason: data.reason ?? null,
      outcome: { seq: ++outcomeSeq, kind: 'error', message: data.message },
    });
  };
  // The login session belongs to the connection that started it, and the server disposes it
  // the moment that connection drops (an OAuth trip on a phone easily outlives a backgrounded
  // socket) — silently, by design. Nothing would ever answer this login again: a code typed
  // after the reconnect goes to a connection with no session. Settle it as failed so the retry
  // button appears, instead of waiting forever in a step that cannot finish.
  const onDisconnect = () => {
    if (!isActiveLoginPhase(store.getState().phase)) return;
    store.setState({
      phase: 'error',
      errorMsg: null,
      errorReason: 'connection-lost',
      outcome: { seq: ++outcomeSeq, kind: 'error', message: i18n.t('auth:loginFlow.connectionLost') },
    });
  };
  socket.on('auth:method-prompt', onMethodPrompt);
  socket.on('auth:url', onUrl);
  socket.on('auth:code-prompt', onCodePrompt);
  socket.on('auth:complete', onComplete);
  socket.on('auth:error', onError);
  socket.on('disconnect', onDisconnect);
  return () => {
    socket.off('auth:method-prompt', onMethodPrompt);
    socket.off('auth:url', onUrl);
    socket.off('auth:code-prompt', onCodePrompt);
    socket.off('auth:complete', onComplete);
    socket.off('auth:error', onError);
    socket.off('disconnect', onDisconnect);
  };
}

// ── Codex ─────────────────────────────────────────────────────────────────────────────────────

interface CodexLoginData {
  phase: CodexLoginPhase;
  url: string | null;
  userCode: string | null;
  errorMsg: string | null;
  errorReason: CodexLoginErrorReason | null;
  outcome: LoginOutcome<CodexStatusResponse> | null;
}

export interface CodexLoginStore extends CodexLoginData {
  start: () => void;
  enterScreen: () => void;
  exitScreen: () => void;
  takeOutcome: (seq: number) => boolean;
}

const CODEX_IDLE: CodexLoginData = {
  phase: 'idle',
  url: null,
  userCode: null,
  errorMsg: null,
  errorReason: null,
  outcome: null,
};

export const useCodexLoginStore: UseBoundStore<StoreApi<CodexLoginStore>> = create<CodexLoginStore>((set, get) => {
  const presence = createPresence(listenCodex, () => {
    // The Claude rule for Codex too (engine parity): leaving ends the server's login child now,
    // so its 5-minute timeout error never lands on the next login screen.
    if (isActiveLoginPhase(get().phase)) getSocket().emit('codex-auth:cancel');
    set({ ...CODEX_IDLE });
  });
  return {
    ...CODEX_IDLE,
    start: () => {
      set({ phase: 'initializing', url: null, userCode: null, errorMsg: null, errorReason: null });
      getSocket().emit('codex-auth:start');
    },
    enterScreen: () => presence.enter(),
    exitScreen: () => presence.exit(),
    takeOutcome: (seq) => presence.take(seq),
  };
});

function listenCodex(): () => void {
  const socket = getSocket();
  const store = useCodexLoginStore;
  const onUrl = (data: { url: string; userCode: string }) => {
    store.setState({ url: data.url, userCode: data.userCode, phase: 'awaiting-auth' });
  };
  const onComplete = (data: { status: CodexStatusResponse }) => {
    store.setState({ phase: 'done', outcome: { seq: ++outcomeSeq, kind: 'complete', payload: data.status } });
  };
  const onError = (data: { message: string; reason?: CodexLoginErrorReason }) => {
    // A logout failure travels on this event too (the account section handles that one); with
    // no login of ours running it is not a login outcome.
    if (!isActiveLoginPhase(store.getState().phase)) return;
    store.setState({
      phase: 'error',
      errorMsg: data.message,
      errorReason: data.reason ?? null,
      outcome: { seq: ++outcomeSeq, kind: 'error', message: data.message },
    });
  };
  socket.on('codex-auth:url', onUrl);
  socket.on('codex-auth:complete', onComplete);
  socket.on('codex-auth:error', onError);
  return () => {
    socket.off('codex-auth:url', onUrl);
    socket.off('codex-auth:complete', onComplete);
    socket.off('codex-auth:error', onError);
  };
}

// The resume-recovery flag follows each store's phase, whichever screen (if any) shows it.
const flag = (engine: LoginEngine) => (state: { phase: string }) =>
  setLoginInProgress(engine, isActiveLoginPhase(state.phase));
useClaudeLoginStore.subscribe(flag('claude'));
useCodexLoginStore.subscribe(flag('codex'));
