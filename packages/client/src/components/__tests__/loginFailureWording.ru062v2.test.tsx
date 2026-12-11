// @vitest-environment jsdom
/**
 * RU-06.2 v2 #20 · verify5 new-Codex — the in-app login screens put the server's English
 * diagnostic ("claude CLI exited (code 0) before login completed", "codex login exited (code 1):
 * <stderr>") in front of the translated text, so a Korean screen showed a developer message.
 * The headline is now the translated guidance picked by the failure kind; the server's text
 * stays as detail under it.
 */
import { render, screen, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { settleLoginStores } from '../../test-utils/loginStores';
import { ClaudeLoginFlow } from '../ClaudeLoginFlow';
import { CodexLoginFlow } from '../CodexLoginFlow';
import { ClaudeLoginStep } from '../onboarding/steps/ClaudeLoginStep';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../services/loginState', () => ({ setLoginInProgress: vi.fn() }));

const listeners: Record<string, (...args: unknown[]) => void> = {};
const mockSocket = {
  on: vi.fn((event: string, cb: (...args: unknown[]) => void) => { listeners[event] = cb; }),
  off: vi.fn(),
  emit: vi.fn(),
};
vi.mock('../../services/socket', () => ({ getSocket: () => mockSocket }));

function fireSocket(event: string, data?: unknown) {
  act(() => { listeners[event]?.(data); });
}

const EXITED = 'claude CLI exited (code 0) before login completed';

describe('login failure wording (RU-06.2 v2 #20)', () => {
  beforeEach(async () => {
    await settleLoginStores();
    vi.clearAllMocks();
    Object.keys(listeners).forEach((k) => delete listeners[k]);
  });

  it.each([
    ['settings login panel', () => render(<ClaudeLoginFlow autoStart />)],
    ['onboarding login step', () => render(<ClaudeLoginStep onNext={() => {}} />)],
  ])('%s: the failure kind picks the headline, the server text is only detail', (_name, mount) => {
    mount();
    fireSocket('auth:error', { message: EXITED, reason: 'exited-early' });

    const headline = screen.getByText('loginFlow.errors.exitedEarly');
    const detail = screen.getByText(EXITED);
    // The translated guidance comes first; the English diagnostic follows it.
    expect(headline.compareDocumentPosition(detail) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('a different kind picks a different headline', () => {
    render(<ClaudeLoginFlow autoStart />);
    fireSocket('auth:error', { message: 'Login timed out', reason: 'timeout' });

    expect(screen.getByText('loginFlow.errors.timeout')).toBeInTheDocument();
  });

  it('a failure without a kind (older server) gets the generic translated headline', () => {
    render(<ClaudeLoginStep onNext={() => {}} />);
    fireSocket('auth:error', { message: 'Failed to delete credentials' });

    expect(screen.getByText('loginFlow.errorToast')).toBeInTheDocument();
    expect(screen.getByText('Failed to delete credentials')).toBeInTheDocument();
  });

  it('a dropped connection shows its own translated text', () => {
    render(<ClaudeLoginFlow autoStart />);
    fireSocket('auth:url', { url: 'https://example.com/oauth' });
    fireSocket('disconnect', 'transport close');

    expect(screen.getByText('loginFlow.connectionLost')).toBeInTheDocument();
  });
});

describe('Codex login failure wording (RU-06.2 v2 verify5 new-Codex)', () => {
  beforeEach(async () => {
    await settleLoginStores();
    vi.clearAllMocks();
    Object.keys(listeners).forEach((k) => delete listeners[k]);
  });

  it('the failure kind picks the headline, the CLI stderr line is only detail', () => {
    render(<CodexLoginFlow />);
    act(() => { screen.getByText('codexLoginFlow.startButton').click(); });
    const message = 'codex login exited (code 1): Error: device authorization failed';
    fireSocket('codex-auth:error', { message, reason: 'exited' });

    const headline = screen.getByText('codexLoginFlow.errors.exited');
    const detail = screen.getByText(message);
    expect(headline.compareDocumentPosition(detail) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('a missing CLI gets its own guidance', () => {
    render(<CodexLoginFlow />);
    act(() => { screen.getByText('codexLoginFlow.startButton').click(); });
    fireSocket('codex-auth:error', { message: 'Codex CLI binary not found', reason: 'binary-missing' });

    expect(screen.getByText('codexLoginFlow.errors.binaryMissing')).toBeInTheDocument();
  });

  it('a failure without a kind gets the generic translated headline', () => {
    render(<CodexLoginFlow />);
    act(() => { screen.getByText('codexLoginFlow.startButton').click(); });
    fireSocket('codex-auth:error', { message: 'something odd' });

    expect(screen.getByText('codexLoginFlow.errorToast')).toBeInTheDocument();
  });
});
