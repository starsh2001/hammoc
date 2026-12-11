// @vitest-environment jsdom
/**
 * EngineConnectStep tests (Story 44.1).
 *
 * Pins the hub's four-state matrix (none / Claude-only / Codex-only / both):
 * card status rendering, the ≥1-engine gate on the continue button, and the
 * gate hint. Also pins: apiKeySet-only counts as Claude-connected, a failed
 * status fetch closes the gate conservatively while exposing retry, and the
 * first-load spinner. Card order equality (Claude → Codex is alphabetical,
 * not precedence) is a code-level constraint — both cards use the identical
 * style block in the component.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { EngineConnectStep, isClaudeConnected, isCodexConnected } from '../EngineConnectStep';
import type { CLIStatusResponse, CodexStatusResponse } from '@hammoc/shared';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

const cliHook = {
  cliStatus: null as CLIStatusResponse | null,
  isLoading: false,
  error: null as string | null,
  refetch: vi.fn(async () => {}),
  isReady: false,
};
vi.mock('../../../../hooks/useCliStatus', () => ({
  useCliStatus: () => cliHook,
}));

const codexHook = {
  codexStatus: null as CodexStatusResponse | null,
  isLoading: false,
  error: null as string | null,
  refetch: vi.fn(async () => {}),
  isReady: false,
};
vi.mock('../../../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => codexHook,
}));

function claudeStatus(overrides: Partial<CLIStatusResponse> = {}): CLIStatusResponse {
  return {
    cliInstalled: true,
    authenticated: false,
    apiKeySet: false,
    setupCommands: { install: '', login: '', apiKey: '' },
    ...overrides,
  };
}

function codexStatusOf(overrides: Partial<CodexStatusResponse> = {}): CodexStatusResponse {
  return {
    cliInstalled: false,
    authenticated: false,
    setupCommands: { install: '', login: '' },
    ...overrides,
  };
}

describe('engine connection predicates', () => {
  it('isClaudeConnected: OAuth or API key connects; null or neither does not', () => {
    expect(isClaudeConnected(null)).toBe(false);
    expect(isClaudeConnected(claudeStatus())).toBe(false);
    expect(isClaudeConnected(claudeStatus({ authenticated: true }))).toBe(true);
    expect(isClaudeConnected(claudeStatus({ apiKeySet: true }))).toBe(true);
    // Not even installed but apiKeySet — the predicate mirrors the legacy
    // hasAuth expression exactly (authenticated || apiKeySet, install-agnostic)
    expect(isClaudeConnected(claudeStatus({ cliInstalled: false, apiKeySet: true }))).toBe(true);
  });

  it('isCodexConnected: requires installed AND authenticated', () => {
    expect(isCodexConnected(null)).toBe(false);
    expect(isCodexConnected(codexStatusOf())).toBe(false);
    expect(isCodexConnected(codexStatusOf({ cliInstalled: true }))).toBe(false);
    expect(isCodexConnected(codexStatusOf({ authenticated: true }))).toBe(false);
    expect(isCodexConnected(codexStatusOf({ cliInstalled: true, authenticated: true }))).toBe(true);
  });
});

describe('EngineConnectStep', () => {
  const onSelectClaude = vi.fn();
  const onSelectCodex = vi.fn();
  const onNext = vi.fn();

  function renderStep() {
    return render(
      <EngineConnectStep
        onSelectClaude={onSelectClaude}
        onSelectCodex={onSelectCodex}
        onNext={onNext}
      />
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    cliHook.cliStatus = null;
    cliHook.isLoading = false;
    cliHook.error = null;
    cliHook.refetch = vi.fn(async () => {});
    codexHook.codexStatus = null;
    codexHook.isLoading = false;
    codexHook.error = null;
    codexHook.refetch = vi.fn(async () => {});
  });

  it('no engine connected: both cards not-connected, continue disabled, gate hint shown', () => {
    cliHook.cliStatus = claudeStatus();
    codexHook.codexStatus = codexStatusOf();
    renderStep();

    expect(screen.getByText('wizard.engineConnect.claude.notConnected')).toBeInTheDocument();
    expect(screen.getByText('wizard.engineConnect.codex.notConnected')).toBeInTheDocument();
    expect(screen.getByTestId('engine-connect-continue')).toBeDisabled();
    expect(screen.getByTestId('engine-connect-gate-hint')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('engine-connect-continue'));
    expect(onNext).not.toHaveBeenCalled();
  });

  it('Claude-only (OAuth): gate opens, OAuth badge shown, no gate hint', () => {
    cliHook.cliStatus = claudeStatus({ authenticated: true });
    codexHook.codexStatus = codexStatusOf();
    renderStep();

    expect(screen.getByText('wizard.engineConnect.claude.connectedOauth')).toBeInTheDocument();
    expect(screen.getByTestId('engine-claude-connected-icon')).toBeInTheDocument();
    expect(screen.getByTestId('engine-connect-continue')).toBeEnabled();
    expect(screen.queryByTestId('engine-connect-gate-hint')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('engine-connect-continue'));
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it('Claude-only (API key, no OAuth): connectedApiKey badge distinguishes the mode', () => {
    cliHook.cliStatus = claudeStatus({ apiKeySet: true });
    codexHook.codexStatus = codexStatusOf();
    renderStep();

    expect(screen.getByText('wizard.engineConnect.claude.connectedApiKey')).toBeInTheDocument();
    expect(screen.queryByText('wizard.engineConnect.claude.connectedOauth')).not.toBeInTheDocument();
    expect(screen.getByTestId('engine-connect-continue')).toBeEnabled();
  });

  it('Codex-only: gate opens, connected state shows email and plan', () => {
    cliHook.cliStatus = claudeStatus();
    codexHook.codexStatus = codexStatusOf({
      cliInstalled: true,
      authenticated: true,
      account: { email: 'dev@example.com', planType: 'plus' },
    });
    renderStep();

    expect(screen.getByText('wizard.engineConnect.codex.connected')).toBeInTheDocument();
    expect(screen.getByText('dev@example.com')).toBeInTheDocument();
    expect(screen.getByText('plus')).toBeInTheDocument();
    expect(screen.getByTestId('engine-codex-connected-icon')).toBeInTheDocument();
    expect(screen.getByTestId('engine-connect-continue')).toBeEnabled();
    expect(screen.queryByTestId('engine-connect-gate-hint')).not.toBeInTheDocument();
  });

  it('both engines connected: both badges, gate open', () => {
    cliHook.cliStatus = claudeStatus({ authenticated: true });
    codexHook.codexStatus = codexStatusOf({ cliInstalled: true, authenticated: true });
    renderStep();

    expect(screen.getByTestId('engine-claude-connected-icon')).toBeInTheDocument();
    expect(screen.getByTestId('engine-codex-connected-icon')).toBeInTheDocument();
    expect(screen.getByTestId('engine-connect-continue')).toBeEnabled();
  });

  it('cards fire their select callbacks when not connected', () => {
    cliHook.cliStatus = claudeStatus();
    codexHook.codexStatus = codexStatusOf();
    renderStep();

    fireEvent.click(screen.getByTestId('engine-card-claude'));
    expect(onSelectClaude).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('engine-card-codex'));
    expect(onSelectCodex).toHaveBeenCalledTimes(1);
  });

  it('connected cards stay clickable (sub-step re-entry for account check / re-login)', () => {
    cliHook.cliStatus = claudeStatus({ authenticated: true });
    codexHook.codexStatus = codexStatusOf({ cliInstalled: true, authenticated: true });
    renderStep();

    fireEvent.click(screen.getByTestId('engine-card-claude'));
    expect(onSelectClaude).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('engine-card-codex'));
    expect(onSelectCodex).toHaveBeenCalledTimes(1);
  });

  it('status fetch failure: treated as not connected (gate closed) with retry exposed', () => {
    cliHook.cliStatus = null;
    cliHook.error = 'network down';
    codexHook.codexStatus = null;
    codexHook.error = 'network down';
    renderStep();

    expect(screen.getByTestId('engine-connect-continue')).toBeDisabled();
    expect(screen.getByTestId('engine-connect-gate-hint')).toBeInTheDocument();
    expect(screen.getByText('wizard.engineConnect.claude.notConnected')).toBeInTheDocument();
    expect(screen.getByText('wizard.engineConnect.codex.notConnected')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('engine-claude-retry'));
    expect(cliHook.refetch).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('engine-codex-retry'));
    expect(codexHook.refetch).toHaveBeenCalledTimes(1);
  });

  it('one axis failing does not close the gate if the other engine is connected', () => {
    cliHook.cliStatus = claudeStatus({ authenticated: true });
    codexHook.codexStatus = null;
    codexHook.error = 'probe failed';
    renderStep();

    expect(screen.getByTestId('engine-connect-continue')).toBeEnabled();
    expect(screen.getByTestId('engine-codex-retry')).toBeInTheDocument();
    expect(screen.queryByTestId('engine-claude-retry')).not.toBeInTheDocument();
  });

  it('shows the spinner while either hook is first-loading (no cards, no gate hint)', () => {
    cliHook.isLoading = true;
    codexHook.codexStatus = codexStatusOf();
    renderStep();

    expect(screen.getByTestId('engine-connect-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('engine-card-claude')).not.toBeInTheDocument();
    expect(screen.queryByTestId('engine-connect-gate-hint')).not.toBeInTheDocument();
    expect(screen.getByTestId('engine-connect-continue')).toBeDisabled();
  });

  it('refetch with cached status does not fall back to the spinner', () => {
    cliHook.cliStatus = claudeStatus({ authenticated: true });
    cliHook.isLoading = true; // background refetch — cached status present
    codexHook.codexStatus = codexStatusOf();
    renderStep();

    expect(screen.queryByTestId('engine-connect-loading')).not.toBeInTheDocument();
    expect(screen.getByTestId('engine-card-claude')).toBeInTheDocument();
  });
});
