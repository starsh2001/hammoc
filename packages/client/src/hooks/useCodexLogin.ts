import { useEffect, useRef } from 'react';
import type { CodexLoginErrorReason, CodexStatusResponse } from '@hammoc/shared';
import { useCodexLoginStore, type CodexLoginPhase } from '../stores/loginFlowStore';

/**
 * Codex device-auth login lifecycle (Story 41.6). Mirrors `useClaudeLogin`'s shape but
 * simpler: no method menu and NO code-input phase — the one-time code is displayed here
 * and typed by the user on OpenAI's verification page, never pasted into Hammoc. The
 * hook waits in `awaiting-auth` until the server detects completion (dual-signal:
 * child exit-0 or credential change).
 *
 * The login itself lives in the engine's login store (RU-08 v2 #49), so a screen re-mounting on
 * a layout change shows the same code; leaving every Codex login screen ends it.
 */
export type { CodexLoginPhase };

const FAILURE_KEYS: Record<CodexLoginErrorReason, string> = {
  'binary-missing': 'codexLoginFlow.errors.binaryMissing',
  'start-failed': 'codexLoginFlow.errors.startFailed',
  exited: 'codexLoginFlow.errors.exited',
  timeout: 'codexLoginFlow.errors.timeout',
};

/**
 * The `auth` i18n key a Codex login failure is shown with. The server's message (with the CLI's
 * stderr line) is English diagnostics — detail only; an unknown or missing reason gets the
 * generic failure text.
 */
export function codexLoginFailureKey(reason: CodexLoginErrorReason | null | undefined): string {
  return (reason && FAILURE_KEYS[reason]) || 'codexLoginFlow.errorToast';
}

export interface UseCodexLoginOptions {
  /** Fresh full status fetched by the server on completion (same shape as /api/codex-status). */
  onComplete?: (status: CodexStatusResponse) => void;
  onError?: (message: string) => void;
}

export interface UseCodexLoginReturn {
  phase: CodexLoginPhase;
  url: string | null;
  userCode: string | null;
  /** The server's diagnostic for the failure (English) — detail under the translated headline. */
  errorMsg: string | null;
  errorReason: CodexLoginErrorReason | null;
  start: () => void;
}

export function useCodexLogin({ onComplete, onError }: UseCodexLoginOptions = {}): UseCodexLoginReturn {
  const phase = useCodexLoginStore((s) => s.phase);
  const url = useCodexLoginStore((s) => s.url);
  const userCode = useCodexLoginStore((s) => s.userCode);
  const errorMsg = useCodexLoginStore((s) => s.errorMsg);
  const errorReason = useCodexLoginStore((s) => s.errorReason);
  const outcome = useCodexLoginStore((s) => s.outcome);
  const start = useCodexLoginStore((s) => s.start);

  // This screen counts toward "a Codex login screen is shown" — the store ends the login only
  // when none is left (after a layout swap the new screen mounts before the check runs).
  useEffect(() => {
    const store = useCodexLoginStore.getState();
    store.enterScreen();
    return () => store.exitScreen();
  }, []);

  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  // The outcome is delivered once — to this screen, or to the one that replaced it mid-swap.
  useEffect(() => {
    if (!outcome || !useCodexLoginStore.getState().takeOutcome(outcome.seq)) return;
    if (outcome.kind === 'complete') onCompleteRef.current?.(outcome.payload);
    else onErrorRef.current?.(outcome.message);
  }, [outcome]);

  return { phase, url, userCode, errorMsg, errorReason, start };
}
