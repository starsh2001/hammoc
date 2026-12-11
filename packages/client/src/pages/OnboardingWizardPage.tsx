import { useEffect, useCallback, useState, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuthStore } from '../stores/authStore';
import { usePreferencesStore } from '../stores/preferencesStore';
import { api } from '../services/api/client';
import type { CLIStatusResponse, CodexStatusResponse, ProjectListResponse } from '@hammoc/shared';
import { WizardTransition } from '../components/onboarding/WizardTransition';
import { OnboardingErrorBoundary } from '../components/common/OnboardingErrorBoundary';
import { DisplayNameStep } from '../components/onboarding/steps/DisplayNameStep';
import { PasswordStep } from '../components/onboarding/steps/PasswordStep';
import { AuthMethodStep } from '../components/onboarding/steps/AuthMethodStep';
import { ClaudeLoginStep } from '../components/onboarding/steps/ClaudeLoginStep';
import { ApiKeyStep } from '../components/onboarding/steps/ApiKeyStep';
import { CodexConnectStep } from '../components/onboarding/steps/CodexConnectStep';
import {
  EngineConnectStep,
  isClaudeConnected,
  isCodexConnected,
} from '../components/onboarding/steps/EngineConnectStep';
import { FirstProjectStep } from '../components/onboarding/steps/FirstProjectStep';
import { CompletionStep } from '../components/onboarding/steps/CompletionStep';
import { LoadingSpinner } from '../components/LoadingSpinner';
import { ServerUnreachableScreen } from '../components/ServerUnreachableScreen';
import { ChevronLeft } from 'lucide-react';

// Step ids (Story 44.1): 'engine-connect' is the hub where Claude and Codex sit
// as equal-rank connection cards. 'claude-method' (formerly 'auth-method') is
// the Claude-scoped sub-step choosing login vs API key — the rename keeps
// "auth" vocabulary from implying Claude-only (Epic 44 Hard Constraint 4).
export type WizardStep =
  | 'display-name'
  | 'password'
  | 'engine-connect'
  | 'claude-method'
  | 'claude-login'
  | 'api-key'
  | 'codex-connect'
  | 'first-project'
  | 'done';

const MAIN_STEPS: WizardStep[] = [
  'display-name',
  'password',
  'engine-connect',
  'first-project',
  'done',
];

function getStepIndex(step: WizardStep): number {
  // Engine sub-steps (Claude branch and Codex branch alike) absorb into the
  // engine-connect progress dot.
  if (
    step === 'claude-method' ||
    step === 'claude-login' ||
    step === 'api-key' ||
    step === 'codex-connect'
  ) {
    return MAIN_STEPS.indexOf('engine-connect');
  }
  return MAIN_STEPS.indexOf(step);
}

interface SkipState {
  passwordConfigured: boolean;
  isAuthenticated: boolean;
  hasEngine: boolean; // Claude auth ∨ Codex auth — "connected engine set ≥ 1"
  hasProjects: boolean;
}

function deriveStartStep(state: SkipState): WizardStep {
  if (!state.passwordConfigured) return 'display-name';
  if (!state.isAuthenticated) return 'password';
  if (!state.hasEngine) return 'engine-connect';
  if (!state.hasProjects) return 'first-project';
  return 'done';
}

function OnboardingWizardContent() {
  const navigate = useNavigate();
  const { t } = useTranslation('auth');
  const { isAuthenticated, isServerUnreachable, checkAuth } = useAuthStore();
  const updatePreferences = usePreferencesStore((s) => s.updatePreferences);

  const [currentStep, setCurrentStep] = useState<WizardStep | null>(null);
  const [loading, setLoading] = useState(true);
  const containerRef = useRef<HTMLDivElement>(null);

  // Derive starting step on mount — and again once a retry reaches the server. `/onboarding` has
  // no route guard, so the wizard handles an unreachable server itself: a failed status check
  // leaves "is a password set?" UNKNOWN, and deriving steps from that started a fresh install at
  // the display-name step and then drew the password step as a login (no setup code, no
  // confirmation) — a first password could not be created until a reload. Instead the retry
  // screen stands until a real answer arrives.
  useEffect(() => {
    // A wizard already under way keeps its step; only the start is derived.
    if (isServerUnreachable || currentStep !== null) return;
    let cancelled = false;
    async function init() {
      await checkAuth();
      const authState = useAuthStore.getState();
      if (authState.isServerUnreachable) return;

      let hasEngine = false;
      let hasProjects = false;

      if (authState.isAuthenticated) {
        // Probe both engines + projects in parallel; each axis fails closed
        // (treated as unfulfilled) without blocking the others. The engine
        // predicates are the SAME functions the hub's gate uses — the skip
        // judgment and the gate cannot drift apart.
        const [claudeConnected, codexConnected, projectsExist] = await Promise.all([
          api
            .get<CLIStatusResponse>('/cli-status')
            .then((status) => isClaudeConnected(status))
            .catch(() => false),
          api
            .get<CodexStatusResponse>('/codex-status')
            .then((status) => isCodexConnected(status))
            .catch(() => false),
          api
            .get<ProjectListResponse>('/projects')
            // Story 60.1: the representative's residence alone is not "has a project".
            .then((res) => res.projects.some((p) => !p.isRepresentativeResidence))
            .catch(() => false),
        ]);
        hasEngine = claudeConnected || codexConnected;
        hasProjects = projectsExist;
      }

      if (cancelled) return;

      const startStep = deriveStartStep({
        passwordConfigured: authState.isPasswordConfigured === true,
        isAuthenticated: authState.isAuthenticated,
        hasEngine,
        hasProjects,
      });

      if (startStep === 'done') {
        // All conditions met — mark complete and redirect
        updatePreferences({ onboardingComplete: true });
        navigate('/', { replace: true });
        return;
      }

      setCurrentStep(startStep);
      setLoading(false);
    }
    init();
    return () => { cancelled = true; };
  }, [isServerUnreachable]); // eslint-disable-line react-hooks/exhaustive-deps

  // Session expiration detection: if auth drops after password step, go back to password
  useEffect(() => {
    if (!currentStep || loading) return;
    const postPasswordSteps: WizardStep[] = ['engine-connect', 'claude-method', 'claude-login', 'api-key', 'codex-connect', 'first-project'];
    if (postPasswordSteps.includes(currentStep) && !isAuthenticated) {
      setCurrentStep('password');
    }
  }, [isAuthenticated, currentStep, loading]);

  const goToStep = useCallback((step: WizardStep) => {
    setCurrentStep(step);
  }, []);

  const handleNext = useCallback((nextStep?: WizardStep) => {
    if (!currentStep) return;

    if (nextStep) {
      setCurrentStep(nextStep);
      return;
    }

    // Sequential fallback covers main steps only — every engine sub-step
    // transition is an explicit callback (hub round-trips, not a sequence).
    const order: WizardStep[] = [
      'display-name', 'password', 'engine-connect', 'first-project', 'done',
    ];
    const idx = order.indexOf(currentStep);
    if (idx < order.length - 1) {
      setCurrentStep(order[idx + 1]);
    }
  }, [currentStep]);

  const handleBack = useCallback(() => {
    if (!currentStep) return;

    const backMap: Record<WizardStep, WizardStep | null> = {
      'display-name': null,
      'password': 'display-name',
      'engine-connect': 'password',
      'claude-method': 'engine-connect',
      'claude-login': 'claude-method',
      'api-key': 'claude-method',
      'codex-connect': 'engine-connect',
      'first-project': 'engine-connect',
      'done': 'first-project',
    };
    const prev = backMap[currentStep];
    if (prev) setCurrentStep(prev);
  }, [currentStep]);

  // Keyboard navigation
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape' && currentStep) {
        handleBack();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleBack, currentStep]);

  if (!currentStep && isServerUnreachable) {
    return <ServerUnreachableScreen />;
  }

  if (loading || !currentStep) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[var(--bg-page)]">
        <LoadingSpinner size="lg" />
      </div>
    );
  }

  const stepIndex = getStepIndex(currentStep);
  const showBack = currentStep !== 'display-name';

  return (
    <div
      ref={containerRef}
      className="min-h-screen flex flex-col items-center justify-center bg-[var(--bg-page)] px-4"
    >
      <div className="w-full max-w-[480px] relative">
        {/* Back button */}
        {showBack && currentStep !== 'done' && (
          <button
            type="button"
            onClick={handleBack}
            className="absolute -top-12 left-0 flex items-center gap-1 text-sm text-gray-500 dark:text-gray-400
                       hover:text-gray-700 dark:hover:text-gray-200 transition-colors min-h-[44px] min-w-[44px]"
          >
            <ChevronLeft className="w-4 h-4" />
            {t('wizard.back')}
          </button>
        )}

        {/* Progress dots */}
        {currentStep !== 'done' && (
          <div className="flex items-center justify-center gap-2 mb-8">
            {MAIN_STEPS.filter((s) => s !== 'done').map((s, i) => (
              <div
                key={s}
                className={`w-2 h-2 rounded-full transition-colors duration-200 ${
                  i === stepIndex
                    ? 'bg-[var(--accent,#3b82f6)]'
                    : 'border border-[var(--border,#d1d5db)] bg-transparent'
                }`}
                aria-hidden="true"
              />
            ))}
          </div>
        )}

        {/* Step content */}
        <WizardTransition stepKey={currentStep}>
          {currentStep === 'display-name' && (
            <DisplayNameStep
              onNext={() => handleNext('password')}
              onSkip={() => handleNext('password')}
            />
          )}
          {currentStep === 'password' && (
            <PasswordStep onNext={() => handleNext('engine-connect')} />
          )}
          {currentStep === 'engine-connect' && (
            <EngineConnectStep
              onSelectClaude={() => goToStep('claude-method')}
              onSelectCodex={() => goToStep('codex-connect')}
              onNext={() => handleNext('first-project')}
            />
          )}
          {currentStep === 'claude-method' && (
            <AuthMethodStep
              onSelectClaude={() => goToStep('claude-login')}
              onSelectApiKey={() => goToStep('api-key')}
            />
          )}
          {/* Every engine sub-flow returns to the hub — completion and skip
              alike — so the hub re-mounts and re-reads both engine states. */}
          {currentStep === 'claude-login' && (
            <ClaudeLoginStep onNext={() => handleNext('engine-connect')} />
          )}
          {currentStep === 'api-key' && (
            <ApiKeyStep
              onNext={() => handleNext('engine-connect')}
              onSkip={() => handleNext('engine-connect')}
            />
          )}
          {currentStep === 'codex-connect' && (
            <CodexConnectStep
              onNext={() => handleNext('engine-connect')}
              onSkip={() => handleNext('engine-connect')}
            />
          )}
          {currentStep === 'first-project' && (
            <FirstProjectStep
              onNext={() => goToStep('done')}
              onSkip={() => goToStep('done')}
            />
          )}
          {currentStep === 'done' && <CompletionStep />}
        </WizardTransition>
      </div>
    </div>
  );
}

export function OnboardingWizardPage() {
  return (
    <OnboardingErrorBoundary>
      <OnboardingWizardContent />
    </OnboardingErrorBoundary>
  );
}
