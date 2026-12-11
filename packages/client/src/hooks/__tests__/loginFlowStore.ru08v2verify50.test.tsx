// @vitest-environment jsdom
/**
 * RU-08 v2 verify50 new-A (#49) — the login in flight belongs to the engine's login store, not to
 * a login screen. The settings page swaps its whole layout when the window crosses 768px (a phone
 * turning around), unmounting the login screen and mounting a new one in the same commit:
 *  ⑴ that re-mount keeps the same link / code / typed text, sends no cancel, keeps the flag;
 *  ⑵ unmounting with no screen coming back cancels on the next tick (leaving — hook tests);
 *  ⑶ an outcome arriving while no screen is mounted is kept for the screen that comes back;
 *  ⑷ an auto-starting screen mounting over a running login does not restart it.
 */
import { render, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { settleLoginStores } from '../../test-utils/loginStores';
import { useClaudeLogin, type UseClaudeLoginReturn } from '../useClaudeLogin';
import { useCodexLogin, type UseCodexLoginReturn } from '../useCodexLogin';
import { isLoginInProgress } from '../../services/loginState';

const listeners: Record<string, (...args: unknown[]) => void> = {};
const mockSocket = {
  on: vi.fn((event: string, cb: (...args: unknown[]) => void) => { listeners[event] = cb; }),
  off: vi.fn(),
  emit: vi.fn(),
};
vi.mock('../../services/socket', () => ({ getSocket: () => mockSocket }));

function fire(event: string, data?: unknown) {
  act(() => { listeners[event]?.(data); });
}
async function nextTick() {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
const emitted = (event: string) => mockSocket.emit.mock.calls.filter(([e]) => e === event).length;

let claude: UseClaudeLoginReturn;
function ClaudeScreen({ autoStart, onComplete, onError }: { autoStart?: boolean; onComplete?: () => void; onError?: (m: string) => void }) {
  claude = useClaudeLogin({ autoStart, onComplete, onError });
  return null;
}
let codex: UseCodexLoginReturn;
function CodexScreen({ onComplete, onError }: { onComplete?: () => void; onError?: (m: string) => void }) {
  codex = useCodexLogin({ onComplete, onError });
  return null;
}

describe('login store — a layout swap keeps the login in flight (RU-08 v2 #49)', () => {
  beforeEach(async () => {
    await settleLoginStores();
    vi.clearAllMocks();
  });

  describe('Codex', () => {
    it('⑴ a re-mount in the same commit keeps the code, sends no cancel and keeps the flag', async () => {
      const { rerender } = render(<CodexScreen key="pc" />);
      act(() => { codex.start(); });
      fire('codex-auth:url', { url: 'https://auth.openai.com/codex/device', userCode: '99AB-CDE9F' });

      rerender(<CodexScreen key="mobile" />);
      await nextTick();

      expect(codex.phase).toBe('awaiting-auth');
      expect(codex.userCode).toBe('99AB-CDE9F');
      expect(codex.url).toBe('https://auth.openai.com/codex/device');
      expect(emitted('codex-auth:cancel')).toBe(0);
      expect(isLoginInProgress()).toBe(true);
    });

    it('⑶ an outcome arriving with no screen mounted shows on the screen that comes back, delivered once', async () => {
      const onComplete = vi.fn();
      const first = render(<CodexScreen key="a" onComplete={onComplete} />);
      act(() => { codex.start(); });
      first.unmount();
      // Mid-swap: no screen, the next tick has not come.
      fire('codex-auth:complete', { status: { authenticated: true } });
      render(<CodexScreen key="b" onComplete={onComplete} />);
      await nextTick();

      expect(codex.phase).toBe('done');
      expect(onComplete).toHaveBeenCalledTimes(1);
    });

    it('⑶ a failure arriving mid-swap reaches the new screen with its reason', async () => {
      const onError = vi.fn();
      const first = render(<CodexScreen key="a" onError={onError} />);
      act(() => { codex.start(); });
      first.unmount();
      fire('codex-auth:error', { message: 'Login timed out', reason: 'timeout' });
      render(<CodexScreen key="b" onError={onError} />);
      await nextTick();

      expect(codex.phase).toBe('error');
      expect(codex.errorReason).toBe('timeout');
      expect(onError).toHaveBeenCalledWith('Login timed out');
    });

    it('a logout failure on the shared event is not a login outcome', async () => {
      render(<CodexScreen />);
      fire('codex-auth:error', { message: 'Codex logout failed' });
      expect(codex.phase).toBe('idle');
    });
  });

  describe('Claude', () => {
    it('⑴ a re-mount in the same commit keeps the link and the typed code, sends no cancel', async () => {
      const { rerender } = render(<ClaudeScreen key="pc" />);
      act(() => { claude.start(); });
      fire('auth:url', { url: 'https://claude.ai/oauth' });
      fire('auth:code-prompt');
      act(() => { claude.setCode('abc-12'); });

      rerender(<ClaudeScreen key="mobile" />);
      await nextTick();

      expect(claude.phase).toBe('code-input');
      expect(claude.url).toBe('https://claude.ai/oauth');
      expect(claude.code).toBe('abc-12');
      expect(emitted('auth:cancel')).toBe(0);
      expect(isLoginInProgress()).toBe(true);
    });

    it('⑷ an auto-starting screen re-mounting over a running login does not restart it', async () => {
      const { rerender } = render(<ClaudeScreen key="pc" autoStart />);
      expect(emitted('auth:start')).toBe(1);
      fire('auth:url', { url: 'https://claude.ai/oauth' });

      rerender(<ClaudeScreen key="mobile" autoStart />);
      await nextTick();

      expect(emitted('auth:start')).toBe(1);
      expect(claude.phase).toBe('awaiting-auth');
      expect(claude.url).toBe('https://claude.ai/oauth');
    });

    it('⑶ a completion arriving with no screen mounted shows on the screen that comes back', async () => {
      const onComplete = vi.fn();
      const first = render(<ClaudeScreen key="a" autoStart onComplete={onComplete} />);
      first.unmount();
      fire('auth:complete', { account: null });
      render(<ClaudeScreen key="b" autoStart onComplete={onComplete} />);
      await nextTick();

      expect(claude.phase).toBe('done');
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(emitted('auth:start')).toBe(1);
      expect(emitted('auth:cancel')).toBe(0);
    });
  });
});
