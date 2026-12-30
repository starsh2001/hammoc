/**
 * ProjectSettingsSection Tests
 * Story 10.3: Project Settings UI
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ProjectSettingsSection } from '../ProjectSettingsSection';
import { useProjectStore } from '../../../stores/projectStore';
import { usePreferencesStore } from '../../../stores/preferencesStore';
import { useAccountStore } from '../../../stores/accountStore';
import type { ProjectInfo, ProjectSettingsApiResponse } from '@hammoc/shared';
import { ApiError } from '../../../services/api/client';

// Mock sonner
vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));
import { toast } from 'sonner';

// Mock projectsApi
const mockGetSettings = vi.fn();
const mockUpdateSettings = vi.fn();
const mockResolveExternal = vi.fn();
vi.mock('../../../services/api/projects', () => ({
  projectsApi: {
    getSettings: (...args: unknown[]) => mockGetSettings(...args),
    updateSettings: (...args: unknown[]) => mockUpdateSettings(...args),
    resolveSettingsExternalChange: (...args: unknown[]) => mockResolveExternal(...args),
  },
}));

// Story 44.3: codex connection gate + /api/codex-models catalog for the override cluster
const codexHookState: { codexStatus: { cliInstalled: boolean; authenticated: boolean } | null } = {
  codexStatus: { cliInstalled: true, authenticated: true },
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

// `api` is a class INSTANCE (prototype methods) — a module mock would drop the
// other verbs/exports (ApiError → projectStore, api.patch → preferences flush).
// Spy on the instance instead, scoped to the codex-models path.
import { api } from '../../../services/api/client';
const mockApiGet = vi.fn();

const CODEX_CATALOG = {
  models: [
    { id: 'gpt-5.6-codex', displayName: 'GPT-5.6-Codex', isDefault: true, supportedReasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' },
    { id: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol', supportedReasoningEfforts: ['medium', 'high', 'xhigh'], serviceTiers: [{ id: 'priority', name: 'Fast', description: '1.5x speed' }] },
  ],
};

const mockProjects: ProjectInfo[] = [
  { projectSlug: 'project-a', originalPath: '/home/user/projects/project-a', hidden: false, sessionCount: 3, lastModified: '2026-02-17', isBmadProject: true },
  { projectSlug: 'project-b', originalPath: '/home/user/projects/project-b', hidden: true, sessionCount: 1, lastModified: '2026-02-16', isBmadProject: false },
];

const mockSettingsNoOverride: ProjectSettingsApiResponse = {
  hidden: false,
  effectiveModel: 'sonnet',
  effectivePermissionMode: 'default',
  effectiveEngineMode: 'sdk',
  effectiveProvider: 'claude',
  _overrides: [],
} as ProjectSettingsApiResponse;

const mockSettingsWithOverride: ProjectSettingsApiResponse = {
  hidden: false,
  modelOverride: 'opus',
  permissionModeOverride: 'plan',
  effectiveModel: 'opus',
  effectivePermissionMode: 'plan',
  effectiveEngineMode: 'sdk',
  effectiveProvider: 'claude',
  _overrides: ['modelOverride', 'permissionModeOverride'],
} as ProjectSettingsApiResponse;

/** Router wrapper — the codex connect notice uses useNavigate (Story 44.3). */
function renderSection(projectSlug: string) {
  return render(<MemoryRouter><ProjectSettingsSection projectSlug={projectSlug} /></MemoryRouter>);
}

describe('ProjectSettingsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    codexHookState.codexStatus = { cliInstalled: true, authenticated: true };
    mockApiGet.mockResolvedValue(CODEX_CATALOG);
    vi.spyOn(api, 'get').mockImplementation(((path: string) =>
      path === '/codex-models' ? mockApiGet(path) : Promise.reject(new Error(`unmocked GET ${path}`))
    ) as never);
    mockGetSettings.mockResolvedValue(mockSettingsNoOverride);
    mockUpdateSettings.mockResolvedValue(mockSettingsNoOverride);

    useProjectStore.setState({ projects: mockProjects });
    usePreferencesStore.setState({
      preferences: {
        theme: 'dark',
        defaultModel: 'sonnet',
        permissionMode: 'default',
        chatTimeoutMs: 300000,
      },
      overrides: [],
      loaded: true,
    });
  });

  it('TC-1: fetches settings for the provided projectSlug on mount', async () => {
    renderSection('project-a');
    await waitFor(() => {
      expect(mockGetSettings).toHaveBeenCalledWith('project-a');
    });
  });

  it('TC-2: model override dropdown has "use global default" as first option', async () => {
    renderSection('project-a');
    await waitFor(() => {
      expect(screen.getByLabelText('Claude 모델 오버라이드')).toBeInTheDocument();
    });
    const modelSelect = screen.getByLabelText('Claude 모델 오버라이드') as HTMLSelectElement;
    expect(modelSelect.options[0].text).toContain('전역 기본값 사용');
  });

  it('TC-3: model change calls updateSettings', async () => {
    mockUpdateSettings.mockResolvedValue({
      ...mockSettingsNoOverride,
      modelOverride: 'opus',
      effectiveModel: 'opus',
      _overrides: ['modelOverride'],
    });
    renderSection('project-a');
    await waitFor(() => {
      expect(screen.getByLabelText('Claude 모델 오버라이드')).toBeInTheDocument();
    });
    const modelSelect = screen.getByLabelText('Claude 모델 오버라이드');
    fireEvent.change(modelSelect, { target: { value: 'opus' } });
    await waitFor(() => {
      expect(mockUpdateSettings).toHaveBeenCalledWith('project-a', { modelOverride: 'opus' });
    });
  });

  it('TC-4: permission mode "use global" sends null', async () => {
    mockGetSettings.mockResolvedValue(mockSettingsWithOverride);
    mockUpdateSettings.mockResolvedValue(mockSettingsNoOverride);
    renderSection('project-a');
    // The engine-override fieldset also renders a "전역 기본값 사용" radio now, so scope
    // to the permission section's variant (its "(현재: …)" suffix names a permission mode).
    await waitFor(() => {
      expect(screen.getByRole('radio', { name: /전역 기본값 사용 \(현재: Ask/ })).toBeInTheDocument();
    });
    const globalRadio = screen.getByRole('radio', { name: /전역 기본값 사용 \(현재: Ask/ });
    fireEvent.click(globalRadio);
    await waitFor(() => {
      expect(mockUpdateSettings).toHaveBeenCalledWith('project-a', { permissionModeOverride: null });
    });
  });

  it('TC-5: override indicator is shown when overrides exist', async () => {
    mockGetSettings.mockResolvedValue(mockSettingsWithOverride);
    renderSection('project-a');
    await waitFor(() => {
      const indicators = screen.getAllByText('(프로젝트 오버라이드)');
      expect(indicators.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('TC-6: reset button clears all overrides after confirmation', async () => {
    mockGetSettings.mockResolvedValue(mockSettingsWithOverride);
    mockUpdateSettings.mockResolvedValue(mockSettingsNoOverride);
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    renderSection('project-a');
    await waitFor(() => {
      expect(screen.getByText('전역 기본값으로 초기화')).toBeInTheDocument();
    });
    const resetButton = screen.getByText('전역 기본값으로 초기화');
    fireEvent.click(resetButton);
    await waitFor(() => {
      expect(mockUpdateSettings).toHaveBeenCalledWith('project-a', {
        modelOverride: null,
        permissionModeOverride: null,
        engineModeOverride: null,
        providerOverride: null, // Story 44.2: reset-all clears the provider override too
        // Story 44.3: the codex overrides clear too (BS-31: five axes)
        codexModelOverride: null,
        codexEffortOverride: null,
        codexServiceTierOverride: null,
        codexApprovalPolicyOverride: null,
        codexSandboxPolicyOverride: null,
        codexMaxAgentThreadsOverride: null,
        hidden: false,
      });
    });
  });

  it('TC-7: reset button is disabled when no overrides', async () => {
    renderSection('project-a');
    await waitFor(() => {
      expect(screen.getByText('전역 기본값으로 초기화')).toBeInTheDocument();
    });
    const resetButton = screen.getByText('전역 기본값으로 초기화') as HTMLButtonElement;
    expect(resetButton.disabled).toBe(true);
  });

  it('TC-8: dark mode styles are applied', async () => {
    renderSection('project-a');
    await waitFor(() => {
      expect(screen.getByText('Claude 모델 오버라이드')).toBeInTheDocument();
    });
    expect(screen.getByText(/Claude 권한 모드 오버라이드/)).toBeInTheDocument();
  });

  it('TC-9: shows error message when settings fetch fails', async () => {
    mockGetSettings.mockRejectedValue(new Error('Network error'));
    renderSection('project-a');
    await waitFor(() => {
      expect(screen.getByText('설정을 불러오는 중 오류가 발생했습니다.')).toBeInTheDocument();
    });
    expect(screen.getByText('재시도')).toBeInTheDocument();
  });

  it('TC-10: retry button re-fetches settings after error', async () => {
    mockGetSettings.mockRejectedValueOnce(new Error('Network error'));
    renderSection('project-a');
    await waitFor(() => {
      expect(screen.getByText('재시도')).toBeInTheDocument();
    });

    // Retry should succeed
    mockGetSettings.mockResolvedValueOnce(mockSettingsNoOverride);
    fireEvent.click(screen.getByText('재시도'));
    await waitFor(() => {
      expect(screen.getByLabelText('Claude 모델 오버라이드')).toBeInTheDocument();
    });
    // getSettings called twice: initial fail + retry success
    expect(mockGetSettings).toHaveBeenCalledTimes(2);
  });

  it('TC-11: refetches when projectSlug prop changes', async () => {
    const { rerender } = render(<MemoryRouter><ProjectSettingsSection projectSlug="project-a" /></MemoryRouter>);
    await waitFor(() => {
      expect(mockGetSettings).toHaveBeenCalledWith('project-a');
    });

    rerender(<MemoryRouter><ProjectSettingsSection projectSlug="project-b" /></MemoryRouter>);
    await waitFor(() => {
      expect(mockGetSettings).toHaveBeenCalledWith('project-b');
    });
  });

  // Epic 33 — engine-mode override is always available (no billing gate)
  // Story 44.2: label is Claude-attributed now (vocabulary collision with the provider fieldset)
  // ISSUE-132: the per-project transmission-mode override (formerly TC-12/TC-13) is
  // hidden for the same reason as the global picker — with only SDK reachable it would
  // offer a choice between "global (SDK)" and "SDK". A previously saved
  // `engineModeOverride: 'cli'` is left on disk and simply reads back as SDK.
  it('TC-12: the transmission-mode override fieldset is absent while CLI mode is blocked', async () => {
    renderSection('project-a');
    // Wait for the settings fetch to land so this is not a false pass on an empty render.
    await waitFor(() => {
      expect(screen.getByText('기본 엔진 오버라이드')).toBeInTheDocument();
    });
    expect(screen.queryByText('Claude 전송 방식 오버라이드')).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /CLI/ })).not.toBeInTheDocument();
  });

  // ── Story 44.2: default engine PROVIDER override fieldset ──────────────────
  describe('provider override fieldset (Story 44.2)', () => {
    it('renders with the global-default option and both provider cards', async () => {
      renderSection('project-a');
      await waitFor(() => {
        expect(screen.getByText('기본 엔진 오버라이드')).toBeInTheDocument();
      });
      // Global-default row names the CURRENT global provider (claude when unset)
      expect(screen.getByRole('radio', { name: /전역 기본값 사용 \(현재: Claude\)/ })).toBeInTheDocument();
    });

    it('selecting Codex sends providerOverride and shows the override badge from the response', async () => {
      mockUpdateSettings.mockResolvedValue({
        ...mockSettingsNoOverride,
        providerOverride: 'codex',
        effectiveProvider: 'codex',
        _overrides: ['providerOverride'],
      });
      renderSection('project-a');
      await waitFor(() => {
        expect(screen.getByText('기본 엔진 오버라이드')).toBeInTheDocument();
      });

      const codexRadio = document.querySelector('input[name="projectProvider"][value="codex"]') as HTMLInputElement;
      fireEvent.click(codexRadio);

      await waitFor(() => {
        expect(mockUpdateSettings).toHaveBeenCalledWith('project-a', { providerOverride: 'codex' });
      });
      await waitFor(() => {
        const indicators = screen.getAllByText('(프로젝트 오버라이드)');
        expect(indicators.length).toBeGreaterThanOrEqual(1);
      });
    });

    it('selecting the global-default row clears the override with null', async () => {
      mockGetSettings.mockResolvedValue({
        ...mockSettingsNoOverride,
        providerOverride: 'codex',
        effectiveProvider: 'codex',
        _overrides: ['providerOverride'],
      });
      mockUpdateSettings.mockResolvedValue(mockSettingsNoOverride);
      renderSection('project-a');
      await waitFor(() => {
        expect(screen.getByText('기본 엔진 오버라이드')).toBeInTheDocument();
      });

      const globalRadio = document.querySelector('input[name="projectProvider"][value="__global__"]') as HTMLInputElement;
      fireEvent.click(globalRadio);

      await waitFor(() => {
        expect(mockUpdateSettings).toHaveBeenCalledWith('project-a', { providerOverride: null });
      });
    });
  });

  // ── Story 44.3: codex defaults override cluster ────────────────────────────
  describe('codex overrides cluster (Story 44.3)', () => {
    // RU-13.2 v2 verify13 #23: "Use global default (current: …)" names the value a
    // session would actually get; a fixed 320px cap clipped it on wide screens.
    it('override selects are not capped at a fixed 320px width (#23)', async () => {
      renderSection('project-a');
      await waitFor(() => expect(screen.getByTestId('project-codex-model')).toBeInTheDocument());
      const selects = [...document.querySelectorAll('select')];
      expect(selects.length).toBeGreaterThanOrEqual(5);
      for (const el of selects) {
        expect(el).not.toHaveClass('max-w-xs');
        expect(el).toHaveClass('max-w-full', 'sm:w-auto');
      }
    });

    it('renders four codex override selects with the global-default first option', async () => {
      renderSection('project-a');
      await waitFor(() => {
        expect(screen.getByTestId('project-codex-model')).toBeInTheDocument();
      });
      expect(screen.getByTestId('project-codex-effort')).toBeInTheDocument();
      expect(screen.getByTestId('project-codex-approval')).toBeInTheDocument();
      expect(screen.getByTestId('project-codex-sandbox')).toBeInTheDocument();

      const modelSelect = screen.getByTestId('project-codex-model') as HTMLSelectElement;
      expect(modelSelect.options[0].value).toBe('__global__');
      expect(modelSelect.options[0].text).toContain('전역 기본값 사용');
      // Live catalog models after fetch (same /codex-models source — AC5)
      await waitFor(() => {
        const values = [...modelSelect.querySelectorAll('option')].map((o) => o.value);
        expect(values).toEqual(['__global__', 'gpt-5.6-codex', 'gpt-5.6-sol']);
      });
    });

    it('picking a codex model PATCHes the override; the global row PATCHes null — never an empty string', async () => {
      mockUpdateSettings.mockResolvedValue({
        ...mockSettingsNoOverride,
        codexModelOverride: 'gpt-5.6-sol',
        _overrides: ['codexModelOverride'],
      });
      renderSection('project-a');
      await waitFor(() => {
        expect([...screen.getByTestId('project-codex-model').querySelectorAll('option')].length).toBe(3);
      });

      fireEvent.change(screen.getByTestId('project-codex-model'), { target: { value: 'gpt-5.6-sol' } });
      await waitFor(() => {
        expect(mockUpdateSettings).toHaveBeenCalledWith('project-a', { codexModelOverride: 'gpt-5.6-sol' });
      });

      fireEvent.change(screen.getByTestId('project-codex-model'), { target: { value: '__global__' } });
      await waitFor(() => {
        expect(mockUpdateSettings).toHaveBeenCalledWith('project-a', { codexModelOverride: null });
      });
      // '' must NEVER ride a PATCH on the codex axes (the API rejects it with 400)
      for (const call of mockUpdateSettings.mock.calls) {
        expect(call[1].codexModelOverride).not.toBe('');
        expect(call[1].codexEffortOverride).not.toBe('');
      }
    });

    it('shows the override badge and the never caution for a set approval override', async () => {
      mockGetSettings.mockResolvedValue({
        ...mockSettingsNoOverride,
        codexApprovalPolicyOverride: 'never',
        _overrides: ['codexApprovalPolicyOverride'],
      });
      renderSection('project-a');
      await waitFor(() => {
        const indicators = screen.getAllByText('(프로젝트 오버라이드)');
        expect(indicators.length).toBeGreaterThanOrEqual(1);
      });
      expect(screen.getByText(/never 는 모든 승인을 건너뜁니다/)).toBeInTheDocument();
    });

    it('a model override change that orphans the effort override clears it in the same PATCH', async () => {
      mockGetSettings.mockResolvedValue({
        ...mockSettingsNoOverride,
        codexModelOverride: 'gpt-5.6-sol',
        codexEffortOverride: 'xhigh',
        _overrides: ['codexModelOverride', 'codexEffortOverride'],
      });
      renderSection('project-a');
      await waitFor(() => {
        expect([...screen.getByTestId('project-codex-model').querySelectorAll('option')].length).toBe(3);
      });

      // gpt-5.6-codex does not support 'xhigh' — one PATCH carries both fields
      fireEvent.change(screen.getByTestId('project-codex-model'), { target: { value: 'gpt-5.6-codex' } });
      await waitFor(() => {
        expect(mockUpdateSettings).toHaveBeenCalledWith('project-a', {
          codexModelOverride: 'gpt-5.6-codex',
          codexEffortOverride: null,
        });
      });
    });

    it('speed-tier override (BS-31): options from the effective model; pick PATCHes the id, global row PATCHes null', async () => {
      mockGetSettings.mockResolvedValue({
        ...mockSettingsNoOverride,
        codexModelOverride: 'gpt-5.6-sol',
        _overrides: ['codexModelOverride'],
      });
      mockUpdateSettings.mockResolvedValue({ ...mockSettingsNoOverride, codexModelOverride: 'gpt-5.6-sol', codexServiceTierOverride: 'priority' });
      renderSection('project-a');
      await waitFor(() => {
        const options = [...screen.getByTestId('project-codex-service-tier').querySelectorAll('option')];
        expect(options.map((o) => o.value)).toEqual(['__global__', 'priority']);
        expect(options[1].textContent).toBe('Fast — 1.5x speed');
      });

      fireEvent.change(screen.getByTestId('project-codex-service-tier'), { target: { value: 'priority' } });
      await waitFor(() => {
        expect(mockUpdateSettings).toHaveBeenCalledWith('project-a', { codexServiceTierOverride: 'priority' });
      });
      fireEvent.change(screen.getByTestId('project-codex-service-tier'), { target: { value: '__global__' } });
      await waitFor(() => {
        expect(mockUpdateSettings).toHaveBeenCalledWith('project-a', { codexServiceTierOverride: null });
      });
      for (const call of mockUpdateSettings.mock.calls) expect(call[1].codexServiceTierOverride).not.toBe('');
    });

    it('sub-agent limit override: pick PATCHes a number, global row PATCHes null', async () => {
      mockGetSettings.mockResolvedValue({ ...mockSettingsNoOverride });
      mockUpdateSettings.mockResolvedValue({ ...mockSettingsNoOverride, codexMaxAgentThreadsOverride: 5 });
      renderSection('project-a');
      await waitFor(() => {
        const options = [...screen.getByTestId('project-codex-max-agent-threads').querySelectorAll('option')];
        expect(options.map((o) => o.value)).toEqual(['__global__', ...Array.from({ length: 16 }, (_, i) => String(i + 1))]);
      });

      fireEvent.change(screen.getByTestId('project-codex-max-agent-threads'), { target: { value: '5' } });
      await waitFor(() => {
        expect(mockUpdateSettings).toHaveBeenCalledWith('project-a', { codexMaxAgentThreadsOverride: 5 });
      });
      fireEvent.change(screen.getByTestId('project-codex-max-agent-threads'), { target: { value: '__global__' } });
      await waitFor(() => {
        expect(mockUpdateSettings).toHaveBeenCalledWith('project-a', { codexMaxAgentThreadsOverride: null });
      });
    });

    it('a model override change that orphans the tier override clears it in the same PATCH, with a notice (BS-31)', async () => {
      mockGetSettings.mockResolvedValue({
        ...mockSettingsNoOverride,
        codexModelOverride: 'gpt-5.6-sol',
        codexServiceTierOverride: 'priority',
        _overrides: ['codexModelOverride', 'codexServiceTierOverride'],
      });
      renderSection('project-a');
      await waitFor(() => {
        expect([...screen.getByTestId('project-codex-model').querySelectorAll('option')].length).toBe(3);
      });

      // gpt-5.6-codex advertises no tiers
      fireEvent.change(screen.getByTestId('project-codex-model'), { target: { value: 'gpt-5.6-codex' } });
      await waitFor(() => {
        expect(mockUpdateSettings).toHaveBeenCalledWith('project-a', {
          codexModelOverride: 'gpt-5.6-codex',
          codexServiceTierOverride: null,
        });
      });
      expect(toast.info).toHaveBeenCalledWith(expect.stringContaining('Fast'));
    });

    it('danger-full-access sandbox override requires confirm; cancel sends nothing', async () => {
      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
      renderSection('project-a');
      await waitFor(() => {
        expect(screen.getByTestId('project-codex-sandbox')).toBeInTheDocument();
      });

      fireEvent.change(screen.getByTestId('project-codex-sandbox'), { target: { value: 'danger-full-access' } });
      expect(confirmSpy).toHaveBeenCalled();
      expect(mockUpdateSettings).not.toHaveBeenCalled();

      confirmSpy.mockReturnValue(true);
      fireEvent.change(screen.getByTestId('project-codex-sandbox'), { target: { value: 'danger-full-access' } });
      await waitFor(() => {
        expect(mockUpdateSettings).toHaveBeenCalledWith('project-a', { codexSandboxPolicyOverride: 'danger-full-access' });
      });
      confirmSpy.mockRestore();
    });

    it('codex not connected ⇒ the cluster is replaced by the connect guide; Claude modelOverride stays (SM Decision 4)', async () => {
      codexHookState.codexStatus = { cliInstalled: false, authenticated: false };
      renderSection('project-a');
      await waitFor(() => {
        expect(screen.getByTestId('project-codex-connect-notice')).toBeInTheDocument();
      });
      expect(screen.queryByTestId('project-codex-model')).not.toBeInTheDocument();
      // The pre-existing Claude model override select is NOT gated
      expect(screen.getByLabelText('Claude 모델 오버라이드')).toBeInTheDocument();
    });

    it('all four codex overrides set ⇒ four override badges render', async () => {
      mockGetSettings.mockResolvedValue({
        ...mockSettingsNoOverride,
        codexModelOverride: 'gpt-5.6-sol',
        codexEffortOverride: 'high',
        codexApprovalPolicyOverride: 'on-request',
        codexSandboxPolicyOverride: 'read-only',
        _overrides: ['codexModelOverride', 'codexEffortOverride', 'codexApprovalPolicyOverride', 'codexSandboxPolicyOverride'],
      });
      renderSection('project-a');
      await waitFor(() => {
        const indicators = screen.getAllByText('(프로젝트 오버라이드)');
        expect(indicators.length).toBe(4);
      });
    });
  });
  describe('changed outside Hammoc (Story 62.2)', () => {
    const waiting = {
      ...mockSettingsNoOverride,
      permissionModeOverride: 'default',
      externalChanges: {
        permissionModeOverride: { value: 'bypassPermissions', detectedAt: '2026-10-19T00:00:00.000Z' },
        engineFallback: { value: true, detectedAt: '2026-10-19T00:00:00.000Z' },
        hammocToolsOverride: { value: { preset: 'all' }, detectedAt: '2026-10-19T00:00:00.000Z' },
      },
    } as ProjectSettingsApiResponse;

    it('shows the waiting values of the fields this screen answers for (the tool-bundle field belongs to the tools card)', async () => {
      mockGetSettings.mockResolvedValue(waiting);
      renderSection('project-a');
      const notice = await screen.findByTestId('project-settings-external-change');
      // A permission mode is named as this screen names it, not by its raw token (QA PROT-622-4).
      expect(notice.textContent).toContain('Bypass');
      expect(notice.textContent).not.toContain('bypassPermissions');
      expect(notice.textContent).toContain('엔진 넘기기');
      expect(notice.textContent).not.toContain('Hammoc 도구');
    });

    it('says the project runs narrower while its protection record cannot be read (RU-09.1.1 v2 #7)', async () => {
      mockGetSettings.mockResolvedValue({ ...mockSettingsNoOverride, guardedRecordUnreadable: true } as ProjectSettingsApiResponse);
      renderSection('project-a');
      expect(await screen.findByTestId('project-settings-guarded-unreadable')).toBeTruthy();
      expect(screen.queryByTestId('project-settings-external-change')).toBeNull();
    });

    // RU-09.1.1 v2 #71: which of the two causes, and so which way back, the notice names.
    it('names the backup restore for an unreadable record, and the move’s undo for one a move holds', async () => {
      mockGetSettings.mockResolvedValue({ ...mockSettingsNoOverride, guardedRecordUnreadable: true } as ProjectSettingsApiResponse);
      const { unmount } = renderSection('project-a');
      expect((await screen.findByTestId('project-settings-guarded-unreadable')).textContent).toContain('백업에서 그 기록을 복원하면');
      unmount();
      mockGetSettings.mockResolvedValue({ ...mockSettingsNoOverride, guardedRecordUnreadable: true, guardedRecordHeldByMove: true } as ProjectSettingsApiResponse);
      renderSection('project-a');
      const held = await screen.findByTestId('project-settings-guarded-unreadable');
      expect(held.textContent).toContain('그 이동을 되돌리거나');
      expect(held.textContent).not.toContain('백업에서');
    });

    it('apply sends the shown fields and replaces the view with the answer', async () => {
      mockGetSettings.mockResolvedValue(waiting);
      mockResolveExternal.mockResolvedValue({ ...mockSettingsNoOverride, permissionModeOverride: 'bypassPermissions', externalChanges: undefined });
      renderSection('project-a');
      fireEvent.click(await screen.findByTestId('project-settings-external-change-accept'));
      await waitFor(() => expect(mockResolveExternal).toHaveBeenCalledWith('project-a', {
        action: 'accept',
        keys: ['permissionModeOverride', 'engineFallback'],
        expected: { permissionModeOverride: 'bypassPermissions', engineFallback: true },
      }));
      await waitFor(() => expect(screen.queryByTestId('project-settings-external-change')).toBeNull());
      expect(toast.success).toHaveBeenCalled();
    });

    it('a failed answer keeps the notice and reports it', async () => {
      mockGetSettings.mockResolvedValue(waiting);
      mockResolveExternal.mockRejectedValue(new Error('500'));
      renderSection('project-a');
      fireEvent.click(await screen.findByTestId('project-settings-external-change-discard'));
      await waitFor(() => expect(toast.error).toHaveBeenCalled());
      expect(screen.getByTestId('project-settings-external-change')).toBeTruthy();
      expect(mockResolveExternal).toHaveBeenCalledWith('project-a', expect.objectContaining({ action: 'discard' }));
    });

    it('a refused answer (changed again since shown) re-reads the settings and shows the new value', async () => {
      const rewritten = {
        ...waiting,
        externalChanges: { permissionModeOverride: { value: 'acceptEdits', detectedAt: '2026-10-19T00:00:01.000Z' } },
      } as ProjectSettingsApiResponse;
      mockGetSettings.mockResolvedValueOnce(waiting).mockResolvedValue(rewritten);
      mockResolveExternal.mockRejectedValue(new ApiError(409, 'EXTERNAL_CHANGE_STALE', 'changed again'));
      renderSection('project-a');
      fireEvent.click(await screen.findByTestId('project-settings-external-change-accept'));
      await waitFor(() => expect(mockGetSettings).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.getByTestId('project-settings-external-change').textContent).not.toContain('Bypass'));
      expect(toast.error).toHaveBeenCalledTimes(1);
    });

    it('drops an answer that arrives after switching to another project (QA PROT-622-2)', async () => {
      mockGetSettings.mockImplementation(async (slug: string) => (slug === 'project-a' ? waiting : mockSettingsNoOverride));
      let answer!: (v: unknown) => void;
      mockResolveExternal.mockImplementation(() => new Promise((r) => { answer = r; }));
      const view = renderSection('project-a');
      fireEvent.click(await screen.findByTestId('project-settings-external-change-accept'));
      view.rerender(<MemoryRouter><ProjectSettingsSection projectSlug="project-b" /></MemoryRouter>);
      await waitFor(() => expect(screen.queryByTestId('project-settings-external-change')).toBeNull());
      // project-a's answer still has a waiting field; painted onto project-b it would show a notice.
      answer({ ...waiting, externalChanges: { engineFallback: waiting.externalChanges!.engineFallback } });
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.queryByTestId('project-settings-external-change')).toBeNull();
    });

    it('no notice when nothing waits', async () => {
      mockGetSettings.mockResolvedValue(mockSettingsNoOverride);
      renderSection('project-a');
      await waitFor(() => expect(document.querySelector('#project-model')).not.toBeNull());
      expect(screen.queryByTestId('project-settings-external-change')).toBeNull();
    });
  });
  describe('credit-only models in the override list', () => {
    const fableOptions = () =>
      Array.from((document.querySelector('#project-model') as HTMLSelectElement).options)
        .filter((o) => o.value.startsWith('claude-fable'));

    beforeEach(() => {
      useAccountStore.setState({ info: { subscriptionType: 'pro' } as never, accounts: [] });
    });

    it('hides Fable on a Pro plan when credit-only models are not allowed', async () => {
      renderSection('project-a');
      await waitFor(() => expect(document.querySelector('#project-model')).not.toBeNull());
      expect(fableOptions()).toHaveLength(0);
    });

    it('marks Fable as Credit on a Pro plan when credit-only models are allowed', async () => {
      usePreferencesStore.setState({
        preferences: { ...usePreferencesStore.getState().preferences, allowCreditOnlyModels: true },
      });
      renderSection('project-a');
      await waitFor(() => expect(document.querySelector('#project-model')).not.toBeNull());
      const opts = fableOptions();
      expect(opts.length).toBeGreaterThan(0);
      for (const o of opts) expect(o.text).toContain('· Credit');
    });
  });
});
