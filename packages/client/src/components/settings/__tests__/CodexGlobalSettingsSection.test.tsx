/**
 * CodexGlobalSettingsSection Tests
 * Codex subpage of the Global Settings submenu — the Story 44.3 runtime
 * defaults suite ported from GlobalSettingsSection.test.tsx when the four-axis
 * cluster moved out.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { CodexGlobalSettingsSection } from '../CodexGlobalSettingsSection';
import { usePreferencesStore } from '../../../stores/preferencesStore';

// Mock sonner
vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));
import { toast } from 'sonner';

// Story 44.2: controllable codex connection state for the connect gate
const codexHookState: { codexStatus: { cliInstalled: boolean; authenticated: boolean } | null } = {
  codexStatus: null,
};
vi.mock('../../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => ({
    codexStatus: codexHookState.codexStatus,
    isLoading: false,
    error: null,
    isReady: codexHookState.codexStatus?.cliInstalled === true && codexHookState.codexStatus?.authenticated === true,
    refetch: vi.fn(),
  }),
}));

// Story 44.3: /api/codex-models fetch for the defaults selects. `api` is a
// class INSTANCE (prototype methods), so a module mock would drop api.patch
// (the preferencesStore debounce flush) — spy on the instance instead, scoped
// to the one path this component fetches.
import { api } from '../../../services/api/client';
const mockApiGet = vi.fn();

const CODEX_CATALOG = {
  models: [
    { id: 'gpt-5.6-codex', displayName: 'GPT-5.6-Codex', isDefault: true, supportedReasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' },
    { id: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol', supportedReasoningEfforts: ['medium', 'high', 'xhigh'] },
  ],
};

/** Router wrapper — EngineConnectNotice uses useNavigate for the account link. */
function renderSection() {
  return render(<MemoryRouter><CodexGlobalSettingsSection /></MemoryRouter>);
}

describe('CodexGlobalSettingsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    codexHookState.codexStatus = { cliInstalled: true, authenticated: true };
    mockApiGet.mockResolvedValue(CODEX_CATALOG);
    vi.spyOn(api, 'get').mockImplementation(((path: string) =>
      path === '/codex-models' ? mockApiGet(path) : Promise.reject(new Error(`unmocked GET ${path}`))
    ) as never);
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
  });

  it('renders the four codex selects from the live catalog (AC5 — same /codex-models source)', async () => {
    renderSection();
    expect(screen.getByLabelText('Codex 기본 모델')).toBeInTheDocument();
    expect(screen.getByLabelText('Codex 기본 추론 강도')).toBeInTheDocument();
    expect(screen.getByLabelText('Codex 기본 승인 정책')).toBeInTheDocument();
    expect(screen.getByLabelText('Codex 기본 샌드박스 정책')).toBeInTheDocument();
    // Live catalog options arrive after the fetch
    await waitFor(() => {
      expect(mockApiGet).toHaveBeenCalledWith('/codex-models');
      const modelSelect = screen.getByTestId('codex-default-model') as HTMLSelectElement;
      const values = [...modelSelect.querySelectorAll('option')].map((o) => o.value);
      expect(values).toEqual(['', 'gpt-5.6-codex', 'gpt-5.6-sol']);
    });
  });

  it('saving a codex model stores the id; the config-default option stores undefined (null-delete mapping)', async () => {
    const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
    renderSection();
    await waitFor(() => {
      expect([...screen.getByTestId('codex-default-model').querySelectorAll('option')].length).toBe(3);
    });

    fireEvent.change(screen.getByTestId('codex-default-model'), { target: { value: 'gpt-5.6-sol' } });
    expect(updateSpy).toHaveBeenCalledWith('codexDefaultModel', 'gpt-5.6-sol');

    // (the spy passes through — the store now holds the pick, select re-rendered)
    fireEvent.change(screen.getByTestId('codex-default-model'), { target: { value: '' } });
    expect(updateSpy).toHaveBeenCalledWith('codexDefaultModel', undefined);
  });

  it('effort options follow the selected default model entry, tokens verbatim', async () => {
    usePreferencesStore.setState({
      preferences: { ...usePreferencesStore.getState().preferences, codexDefaultModel: 'gpt-5.6-sol' },
    });
    renderSection();
    await waitFor(() => {
      const effortSelect = screen.getByTestId('codex-default-effort') as HTMLSelectElement;
      const values = [...effortSelect.querySelectorAll('option')].map((o) => o.value);
      expect(values).toEqual(['', 'medium', 'high', 'xhigh']);
    });
  });

  it('no default model ⇒ effort options come from the catalog isDefault entry', async () => {
    renderSection();
    await waitFor(() => {
      const effortSelect = screen.getByTestId('codex-default-effort') as HTMLSelectElement;
      const values = [...effortSelect.querySelectorAll('option')].map((o) => o.value);
      expect(values).toEqual(['', 'low', 'medium', 'high']);
    });
  });

  it('model change clears a saved effort the new model does not support (stale cross-combo)', async () => {
    usePreferencesStore.setState({
      preferences: {
        ...usePreferencesStore.getState().preferences,
        codexDefaultModel: 'gpt-5.6-sol',
        codexDefaultEffort: 'xhigh',
      },
    });
    const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
    renderSection();
    await waitFor(() => {
      expect([...screen.getByTestId('codex-default-model').querySelectorAll('option')].length).toBe(3);
    });

    // gpt-5.6-codex supports low/medium/high — 'xhigh' must clear to absence
    fireEvent.change(screen.getByTestId('codex-default-model'), { target: { value: 'gpt-5.6-codex' } });
    expect(updateSpy).toHaveBeenCalledWith('codexDefaultModel', 'gpt-5.6-codex');
    expect(updateSpy).toHaveBeenCalledWith('codexDefaultEffort', undefined);
  });

  it('approval policy saves verbatim', () => {
    const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
    renderSection();

    fireEvent.change(screen.getByTestId('codex-default-approval'), { target: { value: 'never' } });
    expect(updateSpy).toHaveBeenCalledWith('codexDefaultApprovalPolicy', 'never');
  });

  it('a stored never policy renders the amber caution', () => {
    usePreferencesStore.setState({
      preferences: { ...usePreferencesStore.getState().preferences, codexDefaultApprovalPolicy: 'never' },
    });
    renderSection();
    expect(screen.getByText(/never 는 모든 승인을 건너뜁니다/)).toBeInTheDocument();
  });

  it('danger-full-access requires window.confirm — cancel keeps the setting untouched', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
    renderSection();

    fireEvent.change(screen.getByTestId('codex-default-sandbox'), { target: { value: 'danger-full-access' } });
    expect(confirmSpy).toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalledWith('codexDefaultSandboxPolicy', 'danger-full-access');

    confirmSpy.mockReturnValue(true);
    fireEvent.change(screen.getByTestId('codex-default-sandbox'), { target: { value: 'danger-full-access' } });
    expect(updateSpy).toHaveBeenCalledWith('codexDefaultSandboxPolicy', 'danger-full-access');
    confirmSpy.mockRestore();
  });

  it('codex not connected ⇒ the cluster is replaced by the connect guide (values kept)', () => {
    codexHookState.codexStatus = { cliInstalled: true, authenticated: false };
    usePreferencesStore.setState({
      preferences: { ...usePreferencesStore.getState().preferences, codexDefaultModel: 'gpt-5.6-sol' },
    });
    renderSection();

    expect(screen.getByTestId('codex-defaults-connect-notice')).toBeInTheDocument();
    expect(screen.queryByTestId('codex-default-model')).not.toBeInTheDocument();
    // Disconnection never clears saved values
    expect(usePreferencesStore.getState().preferences.codexDefaultModel).toBe('gpt-5.6-sol');
  });

  it('no premature connect panel while the status is still loading', () => {
    codexHookState.codexStatus = null;
    renderSection();
    expect(screen.queryByTestId('codex-defaults-connect-notice')).not.toBeInTheDocument();
    expect(screen.getByTestId('codex-default-model')).toBeInTheDocument();
  });

  it('model list fetch failure degrades to the config-default option + one-line notice', async () => {
    mockApiGet.mockRejectedValue(new Error('network'));
    renderSection();
    await waitFor(() => {
      expect(screen.getByText(/라이브 모델 목록을 불러오지 못했습니다/)).toBeInTheDocument();
    });
    const modelSelect = screen.getByTestId('codex-default-model') as HTMLSelectElement;
    const values = [...modelSelect.querySelectorAll('option')].map((o) => o.value);
    expect(values).toEqual(['']);
  });

  it('sub-agent limit: a pick stores a number, the config-default row stores undefined', async () => {
    const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
    renderSection();
    const select = await screen.findByTestId('codex-max-agent-threads');
    expect([...select.querySelectorAll('option')][0].textContent).toBe('Codex 설정 기본값');

    fireEvent.change(select, { target: { value: '5' } });
    expect(updateSpy).toHaveBeenCalledWith('codexMaxAgentThreads', 5);
    fireEvent.change(select, { target: { value: '' } });
    expect(updateSpy).toHaveBeenCalledWith('codexMaxAgentThreads', undefined);
  });

  it('question mode: waiting for the answer is the default row; async stores true, waiting clears it', async () => {
    const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
    renderSection();
    const select = await screen.findByTestId('codex-question-mode') as HTMLSelectElement;
    expect([...select.querySelectorAll('option')].map((o) => o.textContent)).toEqual(['답을 기다림 (기본)', '묻고 계속 작업']);
    expect(select.value).toBe('');

    fireEvent.change(select, { target: { value: 'async' } });
    expect(updateSpy).toHaveBeenCalledWith('codexAsyncQuestions', true);
    fireEvent.change(select, { target: { value: '' } });
    expect(updateSpy).toHaveBeenCalledWith('codexAsyncQuestions', undefined);
  });

  // ── BS-31: default speed tier ──────────────────────────────────────────────
  describe('default speed tier (BS-31)', () => {
    const TIER_CATALOG = {
      models: [
        { id: 'gpt-6-astra', displayName: 'GPT-6-Astra', isDefault: true, serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x speed, increased usage' }] },
        { id: 'gpt-legacy', displayName: 'Legacy' },
      ],
    };

    it('options come from the default model entry (catalog name + description); 기본 stores undefined, never ""', async () => {
      mockApiGet.mockResolvedValue(TIER_CATALOG);
      const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
      renderSection();
      await waitFor(() => {
        const options = [...screen.getByTestId('codex-default-service-tier').querySelectorAll('option')];
        expect(options.map((o) => [o.value, o.textContent])).toEqual([
          ['', 'Codex 설정 기본값'],
          ['priority', 'Fast — 2x speed, increased usage'],
        ]);
      });

      fireEvent.change(screen.getByTestId('codex-default-service-tier'), { target: { value: 'priority' } });
      expect(updateSpy).toHaveBeenCalledWith('codexDefaultServiceTier', 'priority');
      fireEvent.change(screen.getByTestId('codex-default-service-tier'), { target: { value: '' } });
      expect(updateSpy).toHaveBeenCalledWith('codexDefaultServiceTier', undefined);
      expect(updateSpy).not.toHaveBeenCalledWith('codexDefaultServiceTier', '');
    });

    it('model change clears a saved tier the new model does not offer, with a notice naming it', async () => {
      mockApiGet.mockResolvedValue(TIER_CATALOG);
      usePreferencesStore.setState({
        preferences: { ...usePreferencesStore.getState().preferences, codexDefaultModel: 'gpt-6-astra', codexDefaultServiceTier: 'priority' },
      });
      const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
      renderSection();
      await waitFor(() => {
        expect([...screen.getByTestId('codex-default-model').querySelectorAll('option')].length).toBe(3);
      });

      fireEvent.change(screen.getByTestId('codex-default-model'), { target: { value: 'gpt-legacy' } });
      expect(updateSpy).toHaveBeenCalledWith('codexDefaultServiceTier', undefined);
      expect(toast.info).toHaveBeenCalledWith(expect.stringContaining('Fast'));
    });

    it('never clears while the catalog entry is unresolved (fetch failed); the saved value stays visible', async () => {
      mockApiGet.mockRejectedValue(new Error('down'));
      usePreferencesStore.setState({
        preferences: { ...usePreferencesStore.getState().preferences, codexDefaultServiceTier: 'priority' },
      });
      const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
      renderSection();
      await waitFor(() => expect(mockApiGet).toHaveBeenCalled());

      fireEvent.change(screen.getByTestId('codex-default-model'), { target: { value: '' } });
      expect(updateSpy).not.toHaveBeenCalledWith('codexDefaultServiceTier', undefined);
      expect(toast.info).not.toHaveBeenCalled();
      const values = [...screen.getByTestId('codex-default-service-tier').querySelectorAll('option')].map((o) => o.value);
      expect(values).toEqual(['', 'priority']);
    });
  });
});
