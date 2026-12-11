// @vitest-environment jsdom
/**
 * Onboarding wizard navigation tests (Story 41.6, reshaped by Story 44.1).
 *
 * Pins the wizard's engine-parity structure:
 *   1. Re-entry/completion derivation judges the CONNECTED ENGINE SET
 *      (Claude ∨ Codex) — four-state matrix crossed with projects. A
 *      Claude-only user's outcome is unchanged from pre-44.1 (regression 0),
 *      a Codex-only user now completes, and a failing probe can only mark its
 *      own axis unfulfilled — it never blocks the judgment.
 *   2. The /projects probe unwraps the real { projects: [...] } response
 *      shape (QA-41.6-2 root fix) — fully set-up users redirect to done.
 *   3. Hub round-trip wiring: engine-connect is the single auth-area main
 *      step; Claude/Codex sub-flows always return to the hub; backMap and the
 *      session-expiry guard cover the new step set; 4 progress dots.
 *
 * Step components are stubbed — their internals have their own tests; this
 * file tests the PAGE's wiring (order array, backMap, derive). The engine
 * predicates (isClaudeConnected/isCodexConnected) are the REAL ones via
 * importOriginal, so the derive matrix exercises the same expressions the
 * hub's gate uses.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { OnboardingWizardPage } from '../OnboardingWizardPage';
import { useAuthStore } from '../../stores/authStore';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { api } from '../../services/api/client';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

const navigateMock = vi.fn();
vi.mock('react-router-dom', () => ({
  useNavigate: () => navigateMock,
}));

vi.mock('../../services/api/client', () => ({
  api: { get: vi.fn() },
  // authStore registers this at module load
  setUnauthorizedHandler: vi.fn(),
}));

// The hub's own hooks are irrelevant here (the hub is stubbed below); mocking
// them keeps the EngineConnectStep importOriginal chain free of i18n/socket
// module side effects.
vi.mock('../../hooks/useCliStatus', () => ({
  useCliStatus: () => ({ cliStatus: null, isLoading: false, error: null, refetch: vi.fn(), isReady: false }),
}));
vi.mock('../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => ({ codexStatus: null, isLoading: false, error: null, refetch: vi.fn(), isReady: false }),
}));

// Render children directly — the 200ms exit animation is not under test.
vi.mock('../../components/onboarding/WizardTransition', () => ({
  WizardTransition: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('../../components/onboarding/steps/DisplayNameStep', () => ({
  DisplayNameStep: () => <div data-testid="step-display-name" />,
}));
vi.mock('../../components/onboarding/steps/PasswordStep', () => ({
  PasswordStep: () => <div data-testid="step-password" />,
}));
// Stub ONLY the component — keep the real isClaudeConnected/isCodexConnected
// so the derive matrix runs against the actual predicates (SM Decision 3).
vi.mock('../../components/onboarding/steps/EngineConnectStep', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../components/onboarding/steps/EngineConnectStep')>();
  return {
    ...actual,
    EngineConnectStep: ({
      onSelectClaude,
      onSelectCodex,
      onNext,
    }: {
      onSelectClaude: () => void;
      onSelectCodex: () => void;
      onNext: () => void;
    }) => (
      <div data-testid="step-engine-connect">
        <button onClick={onSelectClaude}>select-claude</button>
        <button onClick={onSelectCodex}>select-codex</button>
        <button onClick={onNext}>engine-next</button>
      </div>
    ),
  };
});
vi.mock('../../components/onboarding/steps/AuthMethodStep', () => ({
  AuthMethodStep: ({ onSelectClaude, onSelectApiKey }: { onSelectClaude: () => void; onSelectApiKey: () => void }) => (
    <div data-testid="step-claude-method">
      <button onClick={onSelectClaude}>choose-claude</button>
      <button onClick={onSelectApiKey}>choose-apikey</button>
    </div>
  ),
}));
vi.mock('../../components/onboarding/steps/ClaudeLoginStep', () => ({
  ClaudeLoginStep: ({ onNext }: { onNext: () => void }) => (
    <div data-testid="step-claude-login">
      <button onClick={onNext}>claude-login-next</button>
    </div>
  ),
}));
vi.mock('../../components/onboarding/steps/ApiKeyStep', () => ({
  ApiKeyStep: ({ onNext, onSkip }: { onNext: () => void; onSkip: () => void }) => (
    <div data-testid="step-api-key">
      <button onClick={onNext}>api-key-next</button>
      <button onClick={onSkip}>api-key-skip</button>
    </div>
  ),
}));
vi.mock('../../components/onboarding/steps/CodexConnectStep', () => ({
  CodexConnectStep: ({ onNext, onSkip }: { onNext: () => void; onSkip: () => void }) => (
    <div data-testid="step-codex-connect">
      <button onClick={onNext}>codex-next</button>
      <button onClick={onSkip}>codex-skip</button>
    </div>
  ),
}));
vi.mock('../../components/onboarding/steps/FirstProjectStep', () => ({
  FirstProjectStep: ({ onNext, onSkip }: { onNext: () => void; onSkip: () => void }) => (
    <div data-testid="step-first-project">
      <button onClick={onNext}>project-next</button>
      <button onClick={onSkip}>project-skip</button>
    </div>
  ),
}));
vi.mock('../../components/onboarding/steps/CompletionStep', () => ({
  CompletionStep: () => <div data-testid="step-done" />,
}));

/**
 * api.get responder for the derivation probes: /cli-status + /codex-status +
 * /projects. /projects answers with the REAL wrapped shape { projects: [...] }
 * (QA-41.6-2) — never a bare array. `*Rejects` flags simulate per-axis probe
 * failures (each axis fails closed on its own).
 */
function mockDerivationApi({
  claudeAuth = false,
  claudeApiKey = false,
  codexReady = false,
  hasProjects = false,
  onlyResidence = false,
  claudeRejects = false,
  codexRejects = false,
}: {
  claudeAuth?: boolean;
  claudeApiKey?: boolean;
  codexReady?: boolean;
  hasProjects?: boolean;
  /** Story 60.1: the only registered project is the representative's residence. */
  onlyResidence?: boolean;
  claudeRejects?: boolean;
  codexRejects?: boolean;
} = {}) {
  vi.mocked(api.get).mockImplementation(async (path: string) => {
    if (path === '/cli-status') {
      if (claudeRejects) throw new Error('cli-status unavailable');
      return { cliInstalled: true, authenticated: claudeAuth, apiKeySet: claudeApiKey, setupCommands: {} };
    }
    if (path === '/codex-status') {
      if (codexRejects) throw new Error('codex-status unavailable');
      return { cliInstalled: codexReady, authenticated: codexReady, setupCommands: {} };
    }
    if (path === '/projects') {
      if (onlyResidence) return { projects: [{ slug: 'res', isRepresentativeResidence: true }] };
      return { projects: hasProjects ? [{ slug: 'p1' }] : [] };
    }
    throw new Error(`unexpected api.get in derivation: ${path}`);
  });
}

async function expectDoneRedirect() {
  await waitFor(() => {
    expect(navigateMock).toHaveBeenCalledWith('/', { replace: true });
  });
}

describe('OnboardingWizardPage (Story 44.1 engine-connect hub wiring)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.setState({
      isAuthenticated: true,
      isPasswordConfigured: true,
      checkAuth: vi.fn(async () => {}),
    });
    usePreferencesStore.setState({
      loaded: true,
      updatePreferences: vi.fn(),
    } as never);
  });

  describe('derive matrix: connected engine set × projects', () => {
    it('no engine (with projects) ⇒ engine-connect hub — projects alone never satisfy the gate', async () => {
      mockDerivationApi({ hasProjects: true });
      render(<OnboardingWizardPage />);
      expect(await screen.findByTestId('step-engine-connect')).toBeInTheDocument();
    });

    it('no engine (without projects) ⇒ engine-connect hub', async () => {
      mockDerivationApi({});
      render(<OnboardingWizardPage />);
      expect(await screen.findByTestId('step-engine-connect')).toBeInTheDocument();
    });

    it('Claude-only + projects ⇒ done redirect via the wrapped {projects:[…]} response (pre-44.1 outcome preserved + QA-41.6-2 unwrap)', async () => {
      mockDerivationApi({ claudeAuth: true, hasProjects: true });
      render(<OnboardingWizardPage />);
      await expectDoneRedirect();
      expect(usePreferencesStore.getState().updatePreferences).toHaveBeenCalledWith({ onboardingComplete: true });
    });

    it('Claude-only (API key, no OAuth) + projects ⇒ done redirect', async () => {
      mockDerivationApi({ claudeApiKey: true, hasProjects: true });
      render(<OnboardingWizardPage />);
      await expectDoneRedirect();
    });

    it('Claude-only with only the representative residence ⇒ first-project (Story 60.1)', async () => {
      mockDerivationApi({ claudeAuth: true, onlyResidence: true });
      render(<OnboardingWizardPage />);
      expect(await screen.findByTestId('step-first-project')).toBeInTheDocument();
    });

    it('Claude-only without projects ⇒ first-project (engine step skipped)', async () => {
      mockDerivationApi({ claudeAuth: true });
      render(<OnboardingWizardPage />);
      expect(await screen.findByTestId('step-first-project')).toBeInTheDocument();
      expect(screen.queryByTestId('step-engine-connect')).not.toBeInTheDocument();
    });

    it('Codex-only + projects ⇒ done redirect (Codex-only user completes onboarding)', async () => {
      mockDerivationApi({ codexReady: true, hasProjects: true });
      render(<OnboardingWizardPage />);
      await expectDoneRedirect();
    });

    it('Codex-only without projects ⇒ first-project (engine step skipped — Codex counts as an engine)', async () => {
      mockDerivationApi({ codexReady: true });
      render(<OnboardingWizardPage />);
      expect(await screen.findByTestId('step-first-project')).toBeInTheDocument();
    });

    it('both engines + projects ⇒ done redirect', async () => {
      mockDerivationApi({ claudeAuth: true, codexReady: true, hasProjects: true });
      render(<OnboardingWizardPage />);
      await expectDoneRedirect();
    });

    it('both engines without projects ⇒ first-project', async () => {
      mockDerivationApi({ claudeAuth: true, codexReady: true });
      render(<OnboardingWizardPage />);
      expect(await screen.findByTestId('step-first-project')).toBeInTheDocument();
    });

    it('a failing /codex-status probe never blocks a Claude-only user (fails closed per axis)', async () => {
      mockDerivationApi({ claudeAuth: true, hasProjects: true, codexRejects: true });
      render(<OnboardingWizardPage />);
      await expectDoneRedirect();
    });

    it('a failing /cli-status probe never blocks a Codex-only user', async () => {
      mockDerivationApi({ codexReady: true, hasProjects: true, claudeRejects: true });
      render(<OnboardingWizardPage />);
      await expectDoneRedirect();
    });

    it('all engine probes failing ⇒ conservative engine-connect start', async () => {
      mockDerivationApi({ claudeRejects: true, codexRejects: true, hasProjects: true });
      render(<OnboardingWizardPage />);
      expect(await screen.findByTestId('step-engine-connect')).toBeInTheDocument();
    });
  });

  describe('hub round-trip navigation', () => {
    it('hub → Claude card → claude-method → claude-login → returns to hub', async () => {
      mockDerivationApi({});
      render(<OnboardingWizardPage />);

      fireEvent.click(await screen.findByText('select-claude'));
      expect(screen.getByTestId('step-claude-method')).toBeInTheDocument();

      fireEvent.click(screen.getByText('choose-claude'));
      expect(screen.getByTestId('step-claude-login')).toBeInTheDocument();

      fireEvent.click(screen.getByText('claude-login-next'));
      expect(screen.getByTestId('step-engine-connect')).toBeInTheDocument();
    });

    it('api-key next AND skip both return to the hub', async () => {
      mockDerivationApi({});
      render(<OnboardingWizardPage />);

      fireEvent.click(await screen.findByText('select-claude'));
      fireEvent.click(screen.getByText('choose-apikey'));
      fireEvent.click(screen.getByText('api-key-next'));
      expect(screen.getByTestId('step-engine-connect')).toBeInTheDocument();

      fireEvent.click(screen.getByText('select-claude'));
      fireEvent.click(screen.getByText('choose-apikey'));
      fireEvent.click(screen.getByText('api-key-skip'));
      expect(screen.getByTestId('step-engine-connect')).toBeInTheDocument();
    });

    it('hub → Codex card → codex-connect; next AND skip both return to the hub', async () => {
      mockDerivationApi({});
      render(<OnboardingWizardPage />);

      fireEvent.click(await screen.findByText('select-codex'));
      expect(screen.getByTestId('step-codex-connect')).toBeInTheDocument();
      fireEvent.click(screen.getByText('codex-next'));
      expect(screen.getByTestId('step-engine-connect')).toBeInTheDocument();

      fireEvent.click(screen.getByText('select-codex'));
      fireEvent.click(screen.getByText('codex-skip'));
      expect(screen.getByTestId('step-engine-connect')).toBeInTheDocument();
    });

    it('hub continue → first-project', async () => {
      mockDerivationApi({});
      render(<OnboardingWizardPage />);

      fireEvent.click(await screen.findByText('engine-next'));
      expect(screen.getByTestId('step-first-project')).toBeInTheDocument();
    });

    it('back map: claude-login → claude-method → hub → password; first-project and codex-connect → hub', async () => {
      mockDerivationApi({});
      render(<OnboardingWizardPage />);

      // Deep Claude branch unwinds one level at a time
      fireEvent.click(await screen.findByText('select-claude'));
      fireEvent.click(screen.getByText('choose-claude'));
      expect(screen.getByTestId('step-claude-login')).toBeInTheDocument();
      fireEvent.click(screen.getByText('wizard.back'));
      expect(screen.getByTestId('step-claude-method')).toBeInTheDocument();
      fireEvent.click(screen.getByText('wizard.back'));
      expect(screen.getByTestId('step-engine-connect')).toBeInTheDocument();

      // Codex branch backs to the hub
      fireEvent.click(screen.getByText('select-codex'));
      fireEvent.click(screen.getByText('wizard.back'));
      expect(screen.getByTestId('step-engine-connect')).toBeInTheDocument();

      // first-project backs to the hub (not into any engine sub-step)
      fireEvent.click(screen.getByText('engine-next'));
      fireEvent.click(screen.getByText('wizard.back'));
      expect(screen.getByTestId('step-engine-connect')).toBeInTheDocument();

      // hub backs to password
      fireEvent.click(screen.getByText('wizard.back'));
      expect(screen.getByTestId('step-password')).toBeInTheDocument();
    });

    it('session expiry on the hub returns to password', async () => {
      mockDerivationApi({});
      render(<OnboardingWizardPage />);

      await screen.findByTestId('step-engine-connect');
      act(() => {
        useAuthStore.setState({ isAuthenticated: false });
      });
      expect(await screen.findByTestId('step-password')).toBeInTheDocument();
    });

    it('session expiry on the claude-method sub-step returns to password', async () => {
      mockDerivationApi({});
      render(<OnboardingWizardPage />);

      fireEvent.click(await screen.findByText('select-claude'));
      expect(screen.getByTestId('step-claude-method')).toBeInTheDocument();
      act(() => {
        useAuthStore.setState({ isAuthenticated: false });
      });
      expect(await screen.findByTestId('step-password')).toBeInTheDocument();
    });

    it('renders 4 progress dots (display-name · password · engine-connect · first-project)', async () => {
      mockDerivationApi({});
      const { container } = render(<OnboardingWizardPage />);

      await screen.findByTestId('step-engine-connect');
      const dots = container.querySelectorAll('div.w-2.h-2');
      expect(dots).toHaveLength(4);
    });
  });

  // RU-06.2 v2 #8: `/onboarding` has no route guard. A failed status check left "is a password
  // set?" unknown, and the wizard derived its steps from it anyway — the password step then
  // drew a login form on a fresh install, with no way to create the first password.
  describe('an unreachable server at the first status check', () => {
    it('shows the retry screen, and derives the start step once a retry reaches the server', async () => {
      let calls = 0;
      useAuthStore.setState({
        isAuthenticated: false,
        isPasswordConfigured: null,
        isServerUnreachable: false,
        isLoading: false,
        checkAuth: vi.fn(async () => {
          calls++;
          if (calls === 1) useAuthStore.setState({ isServerUnreachable: true, isLoading: false });
          else useAuthStore.setState({ isServerUnreachable: false, isPasswordConfigured: false, isLoading: false });
        }),
      });
      try {
        render(<OnboardingWizardPage />);

        await waitFor(() => expect(screen.getByText('serverUnreachable.title')).toBeInTheDocument());
        expect(screen.queryByTestId('step-display-name')).not.toBeInTheDocument();

        fireEvent.click(screen.getByText('serverUnreachable.retry'));

        // A real answer: no password yet → the wizard starts at the beginning, in setup mode.
        await waitFor(() => expect(screen.getByTestId('step-display-name')).toBeInTheDocument());
      } finally {
        useAuthStore.setState({ isServerUnreachable: false });
      }
    });
  });
});
