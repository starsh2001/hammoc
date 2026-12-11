// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { CodexConnectStep } from '../CodexConnectStep';
import type { CodexStatusResponse } from '@hammoc/shared';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

// The in-app login flow has its own component test — stub it here.
vi.mock('../../../CodexLoginFlow', () => ({
  CodexLoginFlow: ({ onComplete, wide }: { onComplete?: (s: unknown) => void; wide?: boolean }) => (
    <div data-testid="codex-login-flow-stub" data-wide={String(wide === true)}>
      <button onClick={() => onComplete?.({})}>stub-complete</button>
    </div>
  ),
}));

const hookState = {
  codexStatus: null as CodexStatusResponse | null,
  isLoading: false,
  error: null as string | null,
  refetch: vi.fn(async () => {}),
  install: vi.fn(async () => {}),
  isReady: false,
};

vi.mock('../../../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => hookState,
}));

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

describe('CodexConnectStep', () => {
  const onNext = vi.fn();
  const onSkip = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    hookState.codexStatus = null;
    hookState.isLoading = false;
    hookState.refetch = vi.fn(async () => {});
  });

  it('renders the not-installed state with the in-app [Install] (no terminal command), and skip advances', () => {
    hookState.codexStatus = status({ cliInstalled: false });
    render(<CodexConnectStep onNext={onNext} onSkip={onSkip} />);

    expect(screen.getByTestId('codex-connect-not-installed')).toBeInTheDocument();
    expect(screen.queryByText(/npm install/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('codex-install-button'));
    expect(hookState.install).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText('wizard.codexConnect.skip'));
    expect(onSkip).toHaveBeenCalledTimes(1);
  });

  it('moves from install progress to the login step without a refresh once the copy lands (Story BS-41)', () => {
    hookState.codexStatus = status({
      cliInstalled: false,
      install: { phase: 'downloading', receivedBytes: 1_000_000, totalBytes: 4_000_000 },
    });
    const { rerender } = render(<CodexConnectStep onNext={onNext} onSkip={onSkip} />);
    expect(screen.getByTestId('codex-install-progress')).toBeInTheDocument();

    // The hook's polling delivers the installed status.
    hookState.codexStatus = status({ cliInstalled: true, authenticated: false });
    rerender(<CodexConnectStep onNext={onNext} onSkip={onSkip} />);
    expect(screen.queryByTestId('codex-install-progress')).not.toBeInTheDocument();
    expect(screen.getByTestId('codex-login-flow-stub')).toBeInTheDocument();
  });

  it('shows the failure reason with a retry', () => {
    hookState.codexStatus = status({ cliInstalled: false, install: { phase: 'failed', reason: 'checksum-mismatch' } });
    render(<CodexConnectStep onNext={onNext} onSkip={onSkip} />);

    expect(screen.getByTestId('codex-install-failed')).toHaveTextContent('codexInstall.failed.checksum-mismatch');
    fireEvent.click(screen.getByText('codexInstall.retry'));
    expect(hookState.install).toHaveBeenCalledTimes(1);
  });

  it('shows the unsupported-platform notice instead of a button', () => {
    hookState.codexStatus = status({ cliInstalled: false, platformSupported: false });
    render(<CodexConnectStep onNext={onNext} onSkip={onSkip} />);

    expect(screen.getByTestId('codex-install-unsupported')).toBeInTheDocument();
    expect(screen.queryByTestId('codex-install-button')).not.toBeInTheDocument();
  });

  it('renders the login flow when installed but unauthenticated — skip stays visible', () => {
    hookState.codexStatus = status({ cliInstalled: true, authenticated: false });
    render(<CodexConnectStep onNext={onNext} onSkip={onSkip} />);

    expect(screen.getByTestId('codex-connect-login')).toBeInTheDocument();
    expect(screen.getByTestId('codex-login-flow-stub')).toBeInTheDocument();

    // login completion refetches the shared availability truth
    fireEvent.click(screen.getByText('stub-complete'));
    expect(hookState.refetch).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText('wizard.codexConnect.skip'));
    expect(onSkip).toHaveBeenCalledTimes(1);
  });

  it('renders the connected identity and continue advances (no skip needed)', () => {
    hookState.codexStatus = status({
      cliInstalled: true,
      authenticated: true,
      authMode: 'chatgpt',
      account: { email: 'dev@example.com', planType: 'plus' },
    });
    render(<CodexConnectStep onNext={onNext} onSkip={onSkip} />);

    expect(screen.getByTestId('codex-connect-connected')).toBeInTheDocument();
    expect(screen.getByText('dev@example.com')).toBeInTheDocument();
    expect(screen.getByText('plus')).toBeInTheDocument();
    expect(screen.queryByText('wizard.codexConnect.skip')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('wizard.codexConnect.continue'));
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  // RU-06.2 v2 verify9 #22 — the shared Codex pieces take this step's shape (wide, centered).
  it('asks the login flow for the onboarding (wide) shape', () => {
    hookState.codexStatus = status({ cliInstalled: true, authenticated: false });
    render(<CodexConnectStep onNext={onNext} onSkip={onSkip} />);
    expect(screen.getByTestId('codex-login-flow-stub')).toHaveAttribute('data-wide', 'true');
  });

  it('centers the install panel sentences like the step copy above them', () => {
    hookState.codexStatus = status({ cliInstalled: false });
    const { unmount } = render(<CodexConnectStep onNext={onNext} onSkip={onSkip} />);
    expect(screen.getByText('codexInstall.description').className).toContain('text-center');
    expect(screen.getByText('wizard.codexConnect.notInstalled').className).toContain('text-center');
    unmount();

    hookState.codexStatus = status({ cliInstalled: false, install: { phase: 'failed', reason: 'checksum-mismatch' } });
    render(<CodexConnectStep onNext={onNext} onSkip={onSkip} />);
    expect(screen.getByTestId('codex-install-failed').className.split(/\s+/)).toEqual(
      expect.arrayContaining(['justify-center', 'text-center'])
    );
  });

  // RU-06.2 v2 verify18 #27: the centered subtitle must balance its lines so a
  // wrap never strands one word (e.g. "사항)") alone on the last line. jsdom
  // does not lay out text, so this pins the class; the actual line breaks are
  // checked by the Z-01-08 layout sweep.
  it('balances the centered subtitle lines so no lone word is left on the last line', () => {
    hookState.codexStatus = status({ cliInstalled: false });
    render(<CodexConnectStep onNext={onNext} onSkip={onSkip} />);
    expect(screen.getByText('wizard.codexConnect.description').className.split(/\s+/)).toContain('text-balance');
  });

  // RU-06.2 v2 verify19 #27: the centered not-installed guidance under the subtitle
  // ("…전용 사본을 내려받아 / 관리합니다.") and the install panel sentence below it balance too.
  it('balances the centered not-installed guidance and install panel sentence', () => {
    hookState.codexStatus = status({ cliInstalled: false });
    render(<CodexConnectStep onNext={onNext} onSkip={onSkip} />);
    expect(screen.getByText('wizard.codexConnect.notInstalled').className.split(/\s+/)).toContain('text-balance');
    expect(screen.getByText('codexInstall.description').className.split(/\s+/)).toContain('text-balance');
  });

  it('shows a loading spinner before the first status arrives', () => {
    hookState.codexStatus = null;
    hookState.isLoading = true;
    render(<CodexConnectStep onNext={onNext} onSkip={onSkip} />);
    expect(screen.getByTestId('codex-connect-loading')).toBeInTheDocument();
  });
});
