/**
 * EngineSelector Tests (Epic 41, Story 41.4 — Task 5.4 · Story 44.4 Claude gate)
 *
 * Birth-time engine choice in the unborn-session empty state: availability
 * gating for BOTH cards (Claude mirror added in 44.4), selection → store flip.
 * Disappearance after birth is ChatPage's emptyState condition (the selector
 * is only composed into the unborn empty state) — covered by the ChatPage
 * emptyState gate, not re-tested here.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EngineSelector } from '../EngineSelector';
import { useChatStore } from '../../stores/chatStore';
import type { CLIStatusResponse, CodexStatusResponse } from '@hammoc/shared';

// Router seam (Story 44.4): the Claude guidance CTA navigates to the Settings
// Account tab — mock useNavigate so unit renders need no Router wrapper and the
// destination is assertable.
const navigateMock = vi.fn();
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => navigateMock,
}));

// Controllable availability — the hooks themselves are fetch plumbing; the
// selector's gating logic is what this suite verifies.
const hookState: {
  codexStatus: CodexStatusResponse | null;
  isLoading: boolean;
  error: string | null;
  isReady: boolean;
  refetch: () => Promise<void>;
  install: () => Promise<void>;
  isInstalling: boolean;
} = {
  codexStatus: null,
  isLoading: false,
  error: null,
  isReady: false,
  refetch: vi.fn().mockResolvedValue(undefined),
  install: vi.fn().mockResolvedValue(undefined),
  isInstalling: false,
};

vi.mock('../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => hookState,
}));

// Story 44.4: Claude availability seam (useCliStatus mirror of the codex seam).
const cliHookState: {
  cliStatus: CLIStatusResponse | null;
  isLoading: boolean;
  error: string | null;
  isReady: boolean;
  isAvailable: boolean;
  refetch: () => Promise<void>;
} = {
  cliStatus: null,
  isLoading: false,
  error: null,
  isReady: false,
  isAvailable: false,
  refetch: vi.fn().mockResolvedValue(undefined),
};

vi.mock('../../hooks/useCliStatus', () => ({
  useCliStatus: () => cliHookState,
}));

function setStatus(status: Partial<CodexStatusResponse> | null) {
  if (status === null) {
    hookState.codexStatus = null;
    hookState.isReady = false;
    hookState.isInstalling = false;
    return;
  }
  hookState.codexStatus = {
    cliInstalled: false,
    authenticated: false,
    pinnedVersion: '0.159.3',
    platformSupported: true,
    install: { phase: 'idle' },
    ...status,
  };
  hookState.isReady = hookState.codexStatus.cliInstalled && hookState.codexStatus.authenticated;
  hookState.isInstalling = ['downloading', 'verifying', 'extracting'].includes(hookState.codexStatus.install.phase);
}

function setCliStatus(status: Partial<CLIStatusResponse> | null) {
  if (status === null) {
    cliHookState.cliStatus = null;
    cliHookState.isReady = false;
    cliHookState.isAvailable = false;
    return;
  }
  cliHookState.cliStatus = {
    cliInstalled: true,
    authenticated: false,
    apiKeySet: false,
    setupCommands: { install: 'i', login: 'l', apiKey: 'k' },
    ...status,
  };
  cliHookState.isReady =
    cliHookState.cliStatus.cliInstalled && cliHookState.cliStatus.authenticated;
  cliHookState.isAvailable =
    cliHookState.cliStatus.authenticated || cliHookState.cliStatus.apiKeySet;
}

describe('EngineSelector', () => {
  beforeEach(() => {
    useChatStore.getState().resetCodexSessionState();
    setStatus(null);
    hookState.isLoading = false;
    // Claude defaults to available so codex-focused tests keep their original
    // pre-44.4 world (Claude card always selectable).
    setCliStatus({ authenticated: true });
    cliHookState.isLoading = false;
    navigateMock.mockClear();
  });

  it('renders both engine options with Claude selected by default', () => {
    setStatus({ cliInstalled: true, authenticated: true });
    render(<EngineSelector />);

    const claude = screen.getByTestId('engine-option-claude');
    const codex = screen.getByTestId('engine-option-codex');
    expect(claude).toHaveAttribute('aria-checked', 'true');
    expect(codex).toHaveAttribute('aria-checked', 'false');
    expect(claude).not.toBeDisabled();
    expect(codex).not.toBeDisabled();
  });

  it('selecting Codex flips the store provider (pre-birth accessory swap driver)', async () => {
    setStatus({ cliInstalled: true, authenticated: true });
    render(<EngineSelector />);

    await userEvent.click(screen.getByTestId('engine-option-codex'));

    expect(useChatStore.getState().currentSessionProvider).toBe('codex');
  });

  it('disables Codex with the in-app [Install] when it is not installed (Story BS-41)', async () => {
    setStatus({ cliInstalled: false, authenticated: false });
    render(<EngineSelector />);

    const codex = screen.getByTestId('engine-option-codex');
    expect(codex).toBeDisabled();
    const guidance = screen.getByTestId('engine-codex-guidance');
    // No terminal command any more — Hammoc installs its own managed copy.
    expect(guidance).not.toHaveTextContent('npm install');
    await userEvent.click(screen.getByTestId('codex-install-button'));
    expect(hookState.install).toHaveBeenCalledTimes(1);

    await userEvent.click(codex);
    expect(useChatStore.getState().currentSessionProvider).toBe('claude');
  });

  it('shows "preparing" with progress while the managed copy installs', () => {
    setStatus({ cliInstalled: false, install: { phase: 'downloading', receivedBytes: 40_000_000, totalBytes: 160_000_000 } });
    render(<EngineSelector />);

    expect(screen.getByTestId('engine-option-codex')).toBeDisabled();
    expect(screen.getByTestId('engine-option-codex')).toHaveTextContent('Codex 준비 중');
    expect(screen.getByTestId('codex-install-progress')).toHaveTextContent('40.0 / 160.0 MB');
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '25');
    expect(screen.queryByTestId('codex-install-button')).not.toBeInTheDocument();
  });

  it('disables Codex with Settings sign-in guidance (no terminal command) when installed but not authenticated', async () => {
    setStatus({ cliInstalled: true, authenticated: false });
    render(<EngineSelector />);

    expect(screen.getByTestId('engine-option-codex')).toBeDisabled();
    const guidance = screen.getByTestId('engine-codex-guidance');
    expect(guidance).not.toHaveTextContent('codex login');
    await userEvent.click(screen.getByRole('button', { name: '설정 → 계정에서 로그인' }));
    expect(navigateMock).toHaveBeenCalledWith('/settings/account/codex');
  });

  it('shows no guidance row while the status is still loading (no premature block)', () => {
    setStatus(null);
    hookState.isLoading = true;
    render(<EngineSelector />);

    expect(screen.queryByTestId('engine-codex-guidance')).not.toBeInTheDocument();
  });

  // ── Story 44.4: Claude card availability gate (codex mirror) ───────────────
  describe('Claude availability gate (Story 44.4)', () => {
    it('keeps the Claude card enabled with its normal description when available', () => {
      setStatus({ cliInstalled: true, authenticated: true });
      setCliStatus({ authenticated: true });
      render(<EngineSelector />);

      expect(screen.getByTestId('engine-option-claude')).not.toBeDisabled();
      expect(screen.queryByTestId('engine-claude-guidance')).not.toBeInTheDocument();
    });

    it('treats an API-key-only status as available (shared predicate, install-agnostic)', () => {
      setCliStatus({ cliInstalled: false, authenticated: false, apiKeySet: true });
      render(<EngineSelector />);

      expect(screen.getByTestId('engine-option-claude')).not.toBeDisabled();
      expect(screen.queryByTestId('engine-claude-guidance')).not.toBeInTheDocument();
    });

    it('disables Claude with description swap and guidance when not connected', async () => {
      setStatus({ cliInstalled: true, authenticated: true });
      setCliStatus({ authenticated: false, apiKeySet: false });
      render(<EngineSelector />);

      const claude = screen.getByTestId('engine-option-claude');
      expect(claude).toBeDisabled();
      // Description swap (test i18n is forced to ko)
      expect(claude).toHaveTextContent('Claude가 연결되어 있지 않습니다');
      expect(screen.getByTestId('engine-claude-guidance')).toBeInTheDocument();

      // Selection gate: a click on the unavailable card never flips the store
      await userEvent.click(claude);
      expect(useChatStore.getState().currentSessionProvider).toBe('claude');
    });

    it('guidance CTA navigates to the Settings Account tab (no inline login UI)', async () => {
      setCliStatus({ authenticated: false, apiKeySet: false });
      render(<EngineSelector />);

      const guidance = screen.getByTestId('engine-claude-guidance');
      await userEvent.click(screen.getByText('설정 → 계정에서 연결'));
      expect(navigateMock).toHaveBeenCalledWith('/settings/account/claude');
      // No login form / api-key input inline — CTA + recheck only
      expect(guidance.querySelector('input')).toBeNull();
    });

    it('guidance re-check button triggers a cli-status refetch', async () => {
      setCliStatus({ authenticated: false, apiKeySet: false });
      render(<EngineSelector />);

      await userEvent.click(screen.getAllByLabelText('가용성 다시 확인')[0]);
      expect(cliHookState.refetch).toHaveBeenCalled();
    });

    it('shows a spinner and no guidance during the first fetch (loading is not "unavailable")', () => {
      setCliStatus(null);
      cliHookState.isLoading = true;
      render(<EngineSelector />);

      const claude = screen.getByTestId('engine-option-claude');
      // Non-optimistic: still disabled while unknown…
      expect(claude).toBeDisabled();
      // …but described as normal (no premature "not connected" flash), no guidance row
      expect(claude).toHaveTextContent('Anthropic Claude');
      expect(claude).not.toHaveTextContent('Claude가 연결되어 있지 않습니다');
      expect(screen.queryByTestId('engine-claude-guidance')).not.toBeInTheDocument();
    });

    it('renders both guidance blocks when both engines are unavailable', () => {
      setStatus({ cliInstalled: true, authenticated: false });
      setCliStatus({ authenticated: false, apiKeySet: false });
      render(<EngineSelector />);

      expect(screen.getByTestId('engine-option-claude')).toBeDisabled();
      expect(screen.getByTestId('engine-option-codex')).toBeDisabled();
      expect(screen.getByTestId('engine-claude-guidance')).toBeInTheDocument();
      expect(screen.getByTestId('engine-codex-guidance')).toBeInTheDocument();
    });

    it('coexists with the 44.2 seed fallback notice (claude-not-connected → started on Codex)', () => {
      // Default engine Claude unavailable, Codex available → seed fell back
      setStatus({ cliInstalled: true, authenticated: true });
      setCliStatus({ authenticated: false, apiKeySet: false });
      useChatStore.getState().seedSessionProvider('codex', {
        configured: 'claude',
        reason: 'claude-not-connected',
      });
      render(<EngineSelector />);

      // Both surfaces render together: amber seed notice AND Claude guidance
      expect(screen.getByTestId('engine-seed-notice')).toBeInTheDocument();
      expect(screen.getByTestId('engine-claude-guidance')).toBeInTheDocument();
      expect(screen.getByTestId('engine-option-codex')).toHaveAttribute('aria-checked', 'true');
    });
  });

  // ── Story 44.2: seed fallback notice (AC3 — no silent fallback) ────────────
  describe('seed fallback notice (Story 44.2)', () => {
    it('renders the notice with aria-live=polite when a seed fallback happened', () => {
      setStatus({ cliInstalled: true, authenticated: false });
      useChatStore.getState().seedSessionProvider('claude', {
        configured: 'codex',
        reason: 'codex-not-authenticated',
      });
      render(<EngineSelector />);

      const notice = screen.getByTestId('engine-seed-notice');
      expect(notice).toHaveAttribute('aria-live', 'polite');
      expect(notice.textContent).toBeTruthy();
    });

    it('renders no notice when the seed applied the configured provider', () => {
      setStatus({ cliInstalled: true, authenticated: true });
      useChatStore.getState().seedSessionProvider('codex');
      render(<EngineSelector />);

      expect(screen.queryByTestId('engine-seed-notice')).not.toBeInTheDocument();
    });

    it('clears the notice when the user picks an engine themselves', async () => {
      setStatus({ cliInstalled: true, authenticated: true });
      useChatStore.getState().seedSessionProvider('claude', {
        configured: 'codex',
        reason: 'codex-not-authenticated',
      });
      render(<EngineSelector />);
      expect(screen.getByTestId('engine-seed-notice')).toBeInTheDocument();

      await userEvent.click(screen.getByTestId('engine-option-codex'));

      expect(screen.queryByTestId('engine-seed-notice')).not.toBeInTheDocument();
      expect(useChatStore.getState().providerSelectionTouched).toBe(true);
    });
  });
});
