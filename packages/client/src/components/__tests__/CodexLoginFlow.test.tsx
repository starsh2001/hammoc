// @vitest-environment jsdom
import { render, screen, fireEvent, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { settleLoginStores } from '../../test-utils/loginStores';
import { CodexLoginFlow } from '../CodexLoginFlow';
import { toast } from 'sonner';

// Mock react-i18next — t returns the key (assert against key names)
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('../../services/loginState', () => ({
  setLoginInProgress: vi.fn(),
}));

const listeners: Record<string, (...args: unknown[]) => void> = {};
const mockSocket = {
  on: vi.fn((event: string, cb: (...args: unknown[]) => void) => { listeners[event] = cb; }),
  off: vi.fn(),
  emit: vi.fn(),
};
vi.mock('../../services/socket', () => ({
  getSocket: () => mockSocket,
}));

function fireSocket(event: string, data?: unknown) {
  act(() => { listeners[event]?.(data); });
}

const MOCK_STATUS = {
  cliInstalled: true,
  authenticated: true,
  pinnedVersion: '0.159.3',
  platformSupported: true,
  install: { phase: 'idle' },
};

describe('CodexLoginFlow', () => {
  beforeEach(async () => {
    await settleLoginStores();
    vi.clearAllMocks();
    Object.keys(listeners).forEach((k) => delete listeners[k]);
  });

  it('renders the start button in idle and starts the flow on click', () => {
    render(<CodexLoginFlow />);
    expect(screen.getByText('codexLoginFlow.startHint')).toBeInTheDocument();

    fireEvent.click(screen.getByText('codexLoginFlow.startButton'));
    expect(mockSocket.emit).toHaveBeenCalledWith('codex-auth:start');
    expect(screen.getByText('codexLoginFlow.phase.initializing')).toBeInTheDocument();
  });

  it('renders open-URL link, copy button, and the user code prominently in awaiting-auth', () => {
    render(<CodexLoginFlow />);
    fireEvent.click(screen.getByText('codexLoginFlow.startButton'));
    fireSocket('codex-auth:url', { url: 'https://auth.openai.com/codex/device', userCode: '99AB-CDE9F' });

    const link = screen.getByRole('link', { name: /codexLoginFlow\.url\.open/ });
    expect(link).toHaveAttribute('href', 'https://auth.openai.com/codex/device');
    expect(screen.getByLabelText('codexLoginFlow.url.copy')).toBeInTheDocument();
    expect(screen.getByTestId('codex-user-code')).toHaveTextContent('99AB-CDE9F');
    expect(screen.getByText('codexLoginFlow.code.instruction')).toBeInTheDocument();
  });

  it('completes with a success toast and forwards the fresh status', () => {
    const onComplete = vi.fn();
    render(<CodexLoginFlow onComplete={onComplete} />);
    fireEvent.click(screen.getByText('codexLoginFlow.startButton'));
    fireSocket('codex-auth:complete', { status: MOCK_STATUS });

    expect(toast.success).toHaveBeenCalledWith('codexLoginFlow.completeToast');
    expect(onComplete).toHaveBeenCalledWith(MOCK_STATUS);
    expect(screen.getByText('codexLoginFlow.phase.done')).toBeInTheDocument();
  });

  // RU-06.2 v2 verify9 #22 — the onboarding step needs the step's own shape; Settings keeps the compact one.
  describe('shape', () => {
    const WIDE = ['w-full', 'min-h-[44px]', 'justify-center'];

    it('defaults to the compact Settings shape', () => {
      render(<CodexLoginFlow />);
      const start = screen.getByText('codexLoginFlow.startButton').closest('button')!;
      expect(start.className).toContain('px-3');
      for (const c of WIDE) expect(start.className.split(/\s+/)).not.toContain(c);
      expect(screen.getByText('codexLoginFlow.startHint').className).not.toContain('text-center');
    });

    it('wide: start, open-link, copy and retry are ≥44px full-width actions with centered copy', () => {
      render(<CodexLoginFlow wide />);
      const start = screen.getByText('codexLoginFlow.startButton').closest('button')!;
      for (const c of WIDE) expect(start.className.split(/\s+/)).toContain(c);
      expect(screen.getByText('codexLoginFlow.startHint').className).toContain('text-center');

      fireEvent.click(start);
      fireSocket('codex-auth:url', { url: 'https://auth.openai.com/codex/device', userCode: '99AB-CDE9F' });
      const link = screen.getByRole('link', { name: /codexLoginFlow\.url\.open/ });
      expect(link.className.split(/\s+/)).toEqual(expect.arrayContaining(['flex-1', 'min-h-[44px]']));
      expect(screen.getByLabelText('codexLoginFlow.url.copy').className).toContain('min-h-[44px]');
      expect(screen.getByText('codexLoginFlow.url.hint').className).toContain('text-center');

      fireSocket('codex-auth:error', { message: 'Login timed out' });
      const retry = screen.getByText('codexLoginFlow.retry').closest('button')!;
      for (const c of WIDE) expect(retry.className.split(/\s+/)).toContain(c);
    });
  });

  it('shows the error state and retry restarts the flow', () => {
    const onError = vi.fn();
    render(<CodexLoginFlow onError={onError} />);
    fireEvent.click(screen.getByText('codexLoginFlow.startButton'));
    fireSocket('codex-auth:error', { message: 'Login timed out' });

    expect(toast.error).toHaveBeenCalledWith('codexLoginFlow.errorToast');
    expect(onError).toHaveBeenCalledWith('Login timed out');
    expect(screen.getByText('Login timed out')).toBeInTheDocument();

    fireEvent.click(screen.getByText('codexLoginFlow.retry'));
    expect(mockSocket.emit).toHaveBeenCalledTimes(2);
    expect(screen.getByText('codexLoginFlow.phase.initializing')).toBeInTheDocument();
  });
});
