/**
 * ClaudeGlobalSettingsSection Tests
 * Claude subpage of the Global Settings submenu — suites ported from
 * GlobalSettingsSection.test.tsx when the engine-scoped controls moved out:
 * transmission mode (Epic 33), default model + credit-only gate, and the
 * Story 44.3 connect gate.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ClaudeGlobalSettingsSection } from '../ClaudeGlobalSettingsSection';
import { usePreferencesStore } from '../../../stores/preferencesStore';
import { useAccountStore } from '../../../stores/accountStore';
import { useChatStore } from '../../../stores/chatStore';

/**
 * Point the account store at an active account on the given tier (null = unknown tier).
 * Sets it through the live-credential `info` block — the app-wide tier source, available
 * however the user authenticated (the stored-account list only covers in-Hammoc logins).
 */
function setActiveTier(tier: string | null) {
  useAccountStore.setState({
    accounts: [],
    activeKey: null,
    isLoading: false,
    pendingKey: null,
    info: tier === null ? null : { email: 'a@example.com', subscriptionType: tier, apiProvider: 'firstParty' },
  });
}

// Mock sonner
vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

// Story 44.3: controllable Claude connection state for the connect gate
const cliHookState: { cliStatus: { cliInstalled: boolean; authenticated: boolean; apiKeySet?: boolean } | null } = {
  cliStatus: null,
};
vi.mock('../../../hooks/useCliStatus', () => ({
  useCliStatus: () => ({
    cliStatus: cliHookState.cliStatus,
    isLoading: false,
    error: null,
    isReady: cliHookState.cliStatus?.cliInstalled === true && cliHookState.cliStatus?.authenticated === true,
    refetch: vi.fn(),
  }),
}));

/** Router wrapper — EngineConnectNotice uses useNavigate for the account link. */
function renderSection() {
  return render(<MemoryRouter><ClaudeGlobalSettingsSection /></MemoryRouter>);
}

describe('ClaudeGlobalSettingsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default the suite to a Max account: Fable 5 is plan-included there, so the
    // model list stays tier-independent for every test that isn't about billing.
    setActiveTier('max');
    cliHookState.cliStatus = { cliInstalled: true, authenticated: true, apiKeySet: false };
    usePreferencesStore.setState({
      preferences: {
        theme: 'dark',
        defaultModel: '',
        permissionMode: 'default',
        chatTimeoutMs: 300000,
      },
      overrides: [],
      loaded: true,
    });
    useChatStore.setState({
      permissionMode: 'default',
    });
  });

  it('TC-1: default model change calls updatePreference', () => {
    const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
    renderSection();
    const modelSelect = screen.getByLabelText('Claude 기본 모델');
    fireEvent.change(modelSelect, { target: { value: 'opus' } });
    expect(updateSpy).toHaveBeenCalledWith('defaultModel', 'opus');
  });

  // Epic 33 — engine-mode toggle is always available (no billing gate)
  // Story 44.2: the fieldset label is Claude-attributed ("Claude 전송 방식").
  // ISSUE-132: the transmission-mode picker (formerly TC-2/TC-3) is hidden while CLI
  // mode is blocked — a picker with one reachable choice is noise, and offering CLI
  // would let a user select an engine the server refuses to spawn. The markup stays in
  // the component behind the flag, so reviving the mode restores the old assertions.
  it('TC-2: the Claude transmission-mode picker is absent while CLI mode is blocked', () => {
    renderSection();
    expect(screen.queryByText('Claude 전송 방식')).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /CLI/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /SDK/ })).not.toBeInTheDocument();
  });

  // Fable 5 billing is plan-gated: included on Max / Team Premium, usage-credit access
  // on Pro / Team Standard. Mythos 5 is never listed (invitation-only).
  it('TC-4: on Max, Fable 5 is listed without a Credit marker and Mythos 5 never appears', () => {
    renderSection();
    const modelSelect = screen.getByLabelText('Claude 기본 모델') as HTMLSelectElement;
    const values = [...modelSelect.querySelectorAll('option')].map((o) => o.value);
    expect(values).toContain('claude-fable-5');
    expect(values).not.toContain('claude-mythos-5');
    const fableOption = [...modelSelect.querySelectorAll('option')].find((o) => o.value === 'claude-fable-5');
    expect(fableOption!.textContent).not.toContain('Credit');
  });

  it('TC-5: on Pro, Fable 5 is gated out by default and returns with a Credit marker once allowed', () => {
    setActiveTier('pro');
    renderSection();
    const hiddenValues = [...(screen.getByLabelText('Claude 기본 모델') as HTMLSelectElement).querySelectorAll('option')].map((o) => o.value);
    expect(hiddenValues).not.toContain('claude-fable-5');

    cleanup();
    usePreferencesStore.setState({
      preferences: { ...usePreferencesStore.getState().preferences, allowCreditOnlyModels: true },
    });
    renderSection();
    const fableOption = [...(screen.getByLabelText('Claude 기본 모델') as HTMLSelectElement).querySelectorAll('option')].find((o) => o.value === 'claude-fable-5');
    expect(fableOption).toBeDefined();
    expect(fableOption!.textContent).toContain('Credit');
  });

  it('TC-6: toggling the credit-only gate calls updatePreference', () => {
    const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
    renderSection();
    fireEvent.click(screen.getByLabelText(/크레딧 전용 모델 허용/));
    expect(updateSpy).toHaveBeenCalledWith('allowCreditOnlyModels', true);
  });

  it('TC-7: resident engine bounds save through updatePreference', () => {
    const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
    renderSection();
    fireEvent.change(screen.getByLabelText(/상주 엔진 개수 상한/), { target: { value: '16' } });
    expect(updateSpy).toHaveBeenCalledWith('sdkMaxResidentEngines', 16);
    fireEvent.change(screen.getByLabelText(/상주 엔진 유휴 시간/), { target: { value: '1800000' } });
    expect(updateSpy).toHaveBeenCalledWith('sdkIdleTimeoutMs', 1800000);
  });

  it('TC-7b: the idle timeout defaults to 15 minutes and offers 5/10/15/30/60', () => {
    renderSection();
    const select = screen.getByLabelText(/상주 엔진 유휴 시간/) as HTMLSelectElement;
    expect(select.value).toBe('900000');
    expect([...select.querySelectorAll('option')].map((o) => o.value)).toEqual(['300000', '600000', '900000', '1800000', '3600000']);
  });

  it('TC-8: the background-process survival toggle is on by default and saves through updatePreference', () => {
    const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
    renderSection();
    const toggle = screen.getByLabelText(/백그라운드 프로세스 유지/) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    fireEvent.click(toggle);
    expect(updateSpy).toHaveBeenCalledWith('backgroundProcessSurvival', false);
  });

  // ── Claude control axis (ported from GlobalSettingsSection.test.tsx when the
  //    permission-mode / timeout / background-wait controls moved here) ────────
  it('TC-9: renders the moved Claude control-axis settings', () => {
    renderSection();
    expect(screen.getByText('권한 모드')).toBeInTheDocument();
    expect(screen.getByText('채팅 타임아웃')).toBeInTheDocument();
  });

  it('TC-10: permission mode change calls chatStore.setPermissionMode', () => {
    const setPermSpy = vi.fn();
    useChatStore.setState({ setPermissionMode: setPermSpy });
    renderSection();
    const planRadio = screen.getByRole('radio', { name: /계획/ });
    fireEvent.click(planRadio);
    // The second arg is the PERM-TRACE origin tag naming the initiating affordance.
    expect(setPermSpy).toHaveBeenCalledWith('plan', 'global-settings');
  });

  it('TC-11: chat timeout change calls updatePreference', () => {
    const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
    renderSection();
    const timeoutSelect = screen.getByLabelText(/채팅 타임아웃/);
    fireEvent.change(timeoutSelect, { target: { value: '60000' } });
    expect(updateSpy).toHaveBeenCalledWith('chatTimeoutMs', 60000);
  });

  it('TC-12: shows env var override indicator and disables timeout', () => {
    usePreferencesStore.setState({ overrides: ['chatTimeoutMs'] });
    renderSection();
    expect(screen.getByText('(환경변수로 설정됨)')).toBeInTheDocument();
    const timeoutSelect = screen.getByLabelText(/채팅 타임아웃/) as HTMLSelectElement;
    expect(timeoutSelect.disabled).toBe(true);
  });

  it('TC-13: background stale-notice and watchdog selects save through updatePreference', () => {
    const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
    renderSection();
    fireEvent.change(screen.getByLabelText(/백그라운드 무소식 경고/), { target: { value: '5' } });
    expect(updateSpy).toHaveBeenCalledWith('backgroundStaleNoticeMinutes', 5);
    fireEvent.change(screen.getByLabelText(/백그라운드 워치독/), { target: { value: '60' } });
    expect(updateSpy).toHaveBeenCalledWith('backgroundWatchdogMinutes', 60);
  });

  // ── Story 44.3: Claude connect gate ────────────────────────────────────────
  it('claude not connected ⇒ the model/effort pair is replaced by the connect guide (values kept)', () => {
    cliHookState.cliStatus = { cliInstalled: true, authenticated: false, apiKeySet: false };
    usePreferencesStore.setState({
      preferences: { ...usePreferencesStore.getState().preferences, defaultModel: 'opus' },
    });
    renderSection();

    expect(screen.getByTestId('claude-defaults-connect-notice')).toBeInTheDocument();
    expect(screen.queryByLabelText('Claude 기본 모델')).not.toBeInTheDocument();
    expect(screen.queryByText('Claude 기본 사고 수준')).not.toBeInTheDocument();
    // Disconnection never clears saved values
    expect(usePreferencesStore.getState().preferences.defaultModel).toBe('opus');
  });

  it('claude stays connected via API key alone (authenticated || apiKeySet predicate)', () => {
    cliHookState.cliStatus = { cliInstalled: true, authenticated: false, apiKeySet: true };
    renderSection();
    expect(screen.queryByTestId('claude-defaults-connect-notice')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Claude 기본 모델')).toBeInTheDocument();
  });

  it('no premature connect panel while the status is still loading', () => {
    cliHookState.cliStatus = null;
    renderSection();
    expect(screen.queryByTestId('claude-defaults-connect-notice')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Claude 기본 모델')).toBeInTheDocument();
  });
});
