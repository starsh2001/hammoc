// @vitest-environment jsdom
/**
 * RU-06.2 v2 verify19 #27 — every sentence the onboarding draws centered must balance its
 * lines, or a wrap strands one word ("관리합니다.", "abaixo.") alone in the middle of the
 * card. The step subtitles were fixed in verify18; this pins the centered guidance copy
 * below them: the Claude login link hint, and the shared Codex pieces in their onboarding
 * shape (CodexInstallPanel `centered`, CodexLoginFlow `wide`). The same pieces in their
 * left-aligned Settings shape must stay as they are. jsdom does not lay out text, so this
 * pins the class; the actual line breaks are checked by the Z-01-06 / Z-01-08 layout sweep.
 */
import { render, screen, act, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { settleLoginStores } from '../../../test-utils/loginStores';
import type { CodexStatusResponse } from '@hammoc/shared';
import { CodexInstallPanel } from '../../CodexInstallPanel';
import { CodexLoginFlow } from '../../CodexLoginFlow';
import { ClaudeLoginStep } from '../steps/ClaudeLoginStep';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../services/loginState', () => ({ setLoginInProgress: vi.fn() }));

const listeners: Record<string, (...args: unknown[]) => void> = {};
const mockSocket = {
  on: vi.fn((event: string, cb: (...args: unknown[]) => void) => { listeners[event] = cb; }),
  off: vi.fn(),
  emit: vi.fn(),
};
vi.mock('../../../services/socket', () => ({ getSocket: () => mockSocket }));

function fireSocket(event: string, data?: unknown) {
  act(() => { listeners[event]?.(data); });
}

function classes(el: Element): string[] {
  return el.className.split(/\s+/);
}

function status(overrides: Partial<CodexStatusResponse>): CodexStatusResponse {
  return {
    cliInstalled: false,
    authenticated: false,
    pinnedVersion: '0.159.3',
    platformSupported: true,
    install: { phase: 'idle' },
    ...overrides,
  };
}

describe('centered onboarding copy balances its lines (RU-06.2 v2 verify19 #27)', () => {
  beforeEach(async () => {
    await settleLoginStores();
    vi.clearAllMocks();
    Object.keys(listeners).forEach((k) => delete listeners[k]);
  });

  it('Claude login step: the centered link hint is balanced', () => {
    render(<ClaudeLoginStep onNext={() => {}} />);
    fireSocket('auth:url', { url: 'https://claude.ai/oauth/authorize?x=1' });
    expect(classes(screen.getByText('loginFlow.url.hint'))).toContain('text-balance');
  });

  describe('CodexInstallPanel', () => {
    it.each([
      ['description', status({}), 'codexInstall.description'],
      ['unsupported notice', status({ platformSupported: false }), 'codexInstall.unsupported'],
    ])('centered: the %s is balanced; default shape is not', (_name, s, key) => {
      const { unmount } = render(<CodexInstallPanel status={s} onInstall={() => {}} centered />);
      expect(classes(screen.getByText(key))).toContain('text-balance');
      unmount();

      render(<CodexInstallPanel status={s} onInstall={() => {}} />);
      expect(classes(screen.getByText(key))).not.toContain('text-balance');
    });

    it('centered: the failure reason is balanced; default shape is not', () => {
      const s = status({ install: { phase: 'failed', reason: 'checksum-mismatch' } });
      const { unmount } = render(<CodexInstallPanel status={s} onInstall={() => {}} centered />);
      expect(classes(screen.getByTestId('codex-install-failed'))).toContain('text-balance');
      unmount();

      render(<CodexInstallPanel status={s} onInstall={() => {}} />);
      expect(classes(screen.getByTestId('codex-install-failed'))).not.toContain('text-balance');
    });
  });

  describe('CodexLoginFlow', () => {
    function toAwaitingAuth() {
      fireEvent.click(screen.getByText('codexLoginFlow.startButton'));
      fireSocket('codex-auth:url', { url: 'https://auth.openai.com/codex/device', userCode: '99AB-CDE9F' });
    }

    it('wide: the start hint, link hint and code instruction are balanced', () => {
      render(<CodexLoginFlow wide />);
      expect(classes(screen.getByText('codexLoginFlow.startHint'))).toContain('text-balance');

      toAwaitingAuth();
      expect(classes(screen.getByText('codexLoginFlow.url.hint'))).toContain('text-balance');
      // The code block's sentences inherit the balance from their centered container.
      const instruction = screen.getByText('codexLoginFlow.code.instruction');
      expect(classes(instruction.parentElement!)).toContain('text-balance');
    });

    it('compact (Settings) shape keeps its copy as is', () => {
      render(<CodexLoginFlow />);
      expect(classes(screen.getByText('codexLoginFlow.startHint'))).not.toContain('text-balance');

      toAwaitingAuth();
      expect(classes(screen.getByText('codexLoginFlow.url.hint'))).not.toContain('text-balance');
      const instruction = screen.getByText('codexLoginFlow.code.instruction');
      expect(classes(instruction.parentElement!)).not.toContain('text-balance');
    });
  });
});
