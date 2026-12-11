import { useEffect, useRef } from 'react';
import type { AccountInfo } from '@hammoc/shared';
import { useClaudeLoginStore, type ClaudeLoginFailure, type LoginPhase } from '../stores/loginFlowStore';

export type LoginMethod = 1 | 2 | 3;

export type { ClaudeLoginFailure, LoginPhase };

const FAILURE_KEYS: Record<ClaudeLoginFailure, string> = {
  'start-failed': 'loginFlow.errors.startFailed',
  'exited-early': 'loginFlow.errors.exitedEarly',
  timeout: 'loginFlow.errors.timeout',
  'input-failed': 'loginFlow.errors.inputFailed',
  'trust-prompt': 'loginFlow.errors.trustPrompt',
  'login-rejected': 'loginFlow.errors.loginRejected',
  'unexpected-screen': 'loginFlow.errors.unexpectedScreen',
  'empty-code': 'loginFlow.errors.emptyCode',
  'connection-lost': 'loginFlow.connectionLost',
};

/**
 * The `auth` i18n key a login failure is shown with. The server's own message is English
 * diagnostics — kept as detail, never the headline; a reason this client does not know (or an
 * older server that sends none) gets the generic failure text.
 */
export function claudeLoginFailureKey(reason: ClaudeLoginFailure | null | undefined): string {
  return (reason && FAILURE_KEYS[reason]) || 'loginFlow.errorToast';
}

export interface UseClaudeLoginOptions {
  onComplete?: (account: AccountInfo | null) => void;
  onError?: (message: string) => void;
  autoStart?: boolean;
}

export interface UseClaudeLoginReturn {
  phase: LoginPhase;
  url: string | null;
  code: string;
  /** The server's diagnostic for the failure (English) — detail under the translated headline. */
  errorMsg: string | null;
  errorReason: ClaudeLoginFailure | null;
  setCode: (code: string) => void;
  start: () => void;
  selectMethod: (method: LoginMethod) => void;
  submitCode: () => void;
}

/**
 * The in-app Claude login as a screen sees it. The login itself lives in the engine's login store
 * (RU-08 v2 #49): a screen re-mounting on a layout change shows the same link and typed code, and
 * leaving every Claude login screen (cancel, back, Escape, another settings area) ends it.
 */
export function useClaudeLogin({
  onComplete,
  onError,
  autoStart,
}: UseClaudeLoginOptions = {}): UseClaudeLoginReturn {
  const storePhase = useClaudeLoginStore((s) => s.phase);
  const url = useClaudeLoginStore((s) => s.url);
  const code = useClaudeLoginStore((s) => s.code);
  const errorMsg = useClaudeLoginStore((s) => s.errorMsg);
  const errorReason = useClaudeLoginStore((s) => s.errorReason);
  const outcome = useClaudeLoginStore((s) => s.outcome);
  const setCode = useClaudeLoginStore((s) => s.setCode);
  const start = useClaudeLoginStore((s) => s.start);
  const selectMethod = useClaudeLoginStore((s) => s.selectMethod);
  const submitCode = useClaudeLoginStore((s) => s.submitCode);

  // This screen counts toward "a Claude login screen is shown" — the store ends the login only
  // when none is left (after a layout swap the new screen mounts before the check runs).
  useEffect(() => {
    const store = useClaudeLoginStore.getState();
    store.enterScreen();
    return () => store.exitScreen();
  }, []);

  // Auto-start only with no login in this store: a screen re-mounting over a running (or settled)
  // login shows it rather than restarting it — a new start would discard the server's PTY.
  useEffect(() => {
    if (autoStart && useClaudeLoginStore.getState().phase === 'idle') useClaudeLoginStore.getState().start();
  }, [autoStart]);

  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  // The outcome is delivered once — to this screen, or to the one that replaced it mid-swap.
  useEffect(() => {
    if (!outcome || !useClaudeLoginStore.getState().takeOutcome(outcome.seq)) return;
    if (outcome.kind === 'complete') onCompleteRef.current?.(outcome.payload);
    else onErrorRef.current?.(outcome.message);
  }, [outcome]);

  // An auto-starting screen never shows the idle start button for the frame before its start.
  const phase: LoginPhase = autoStart && storePhase === 'idle' ? 'initializing' : storePhase;

  return { phase, url, code, errorMsg, errorReason, setCode, start, selectMethod, submitCode };
}
