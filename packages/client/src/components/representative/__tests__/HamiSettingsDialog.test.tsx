/**
 * BS-45/46 — Hami settings: the name (preference) and the engines (the residence's
 * project settings — order, fallback, each engine's model and effort). Saving
 * writes only what changed.
 * BS-47: the permission — Auto/Bypass for both engines, each in its own vocabulary.
 */

import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ProjectSettingsApiResponse } from '@hammoc/shared';

const { mockGetSettings, mockUpdateSettings, mockResolveExternal, codexState, mockToastError } = vi.hoisted(() => ({
  mockGetSettings: vi.fn(),
  mockUpdateSettings: vi.fn(),
  mockResolveExternal: vi.fn(),
  codexState: { status: { cliInstalled: true, authenticated: true } as { cliInstalled: boolean; authenticated: boolean } | null },
  mockToastError: vi.fn(),
}));

vi.mock('../../../services/api/projects', () => ({
  projectsApi: { getSettings: mockGetSettings, updateSettings: mockUpdateSettings, resolveSettingsExternalChange: mockResolveExternal },
}));
vi.mock('../../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => ({ codexStatus: codexState.status, isLoading: false, error: null }),
}));
vi.mock('../../settings/GlobalSettingsSection', () => ({
  useCodexModelList: () => ({
    models: [
      { id: 'gpt-6-luna', displayName: 'GPT-6 Luna', supportedReasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'gpt-6', displayName: 'GPT-6', supportedReasoningEfforts: ['medium', 'high', 'max'] },
    ],
    fetchFailed: false,
  }),
  resolveCodexEffortSource: (models: Array<{ id: string; isDefault?: boolean }> | null, id: string) =>
    models?.find((m) => (id ? m.id === id : m.isDefault)),
}));
vi.mock('sonner', () => ({ toast: { error: mockToastError, success: vi.fn() } }));
// The settings watch's feed (Story 66.1 — one re-read for both notices).
const socketListeners = vi.hoisted(() => new Map<string, Set<(arg?: unknown) => void>>());
vi.mock('../../../services/socket', () => ({
  getSocket: () => ({
    connected: false,
    on: (event: string, cb: (arg?: unknown) => void) => {
      if (!socketListeners.has(event)) socketListeners.set(event, new Set());
      socketListeners.get(event)!.add(cb);
    },
    off: (event: string, cb: (arg?: unknown) => void) => { socketListeners.get(event)?.delete(cb); },
    emit: vi.fn(),
  }),
}));
const fireSocket = (event: string, arg?: unknown) =>
  act(async () => { for (const cb of [...(socketListeners.get(event) ?? [])]) cb(arg); });

import { HamiSettingsDialog } from '../HamiSettingsDialog';
import { usePreferencesStore } from '../../../stores/preferencesStore';

const residenceSettings = (over: Partial<ProjectSettingsApiResponse> = {}): ProjectSettingsApiResponse => ({
  modelOverride: 'haiku',
  codexModelOverride: 'gpt-6-luna',
  providerOverride: 'claude',
  engineFallback: true,
  permissionModeOverride: 'auto',
  codexApprovalPolicyOverride: 'auto',
  codexSandboxPolicyOverride: 'workspace-write',
  effectiveModel: 'haiku',
  effectivePermissionMode: 'auto',
  effectiveEngineMode: 'sdk',
  effectiveProvider: 'claude',
  effectiveCodexApprovalPolicy: 'auto',
  effectiveCodexSandboxPolicy: 'workspace-write',
  effectiveMethodology: 'none',
  _overrides: ['modelOverride', 'providerOverride', 'codexModelOverride'],
  ...over,
} as ProjectSettingsApiResponse);

describe('HamiSettingsDialog', () => {
  const updatePreference = vi.fn();
  const onClose = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    socketListeners.clear();
    codexState.status = { cliInstalled: true, authenticated: true };
    usePreferencesStore.setState({ preferences: {}, updatePreference });
    mockGetSettings.mockResolvedValue(residenceSettings());
    mockUpdateSettings.mockResolvedValue(residenceSettings());
  });

  const openDialog = async () => {
    render(<HamiSettingsDialog isOpen onClose={onClose} projectSlug="res" />);
    await screen.findByTestId('hami-order-claude');
  };
  const save = () => fireEvent.click(screen.getByRole('button', { name: '저장' }));

  it('renders nothing when closed', () => {
    render(<HamiSettingsDialog isOpen={false} onClose={onClose} projectSlug="res" />);
    expect(screen.queryByTestId('hami-settings-dialog')).not.toBeInTheDocument();
  });

  it('shows the stored engine settings', async () => {
    await openDialog();
    expect(mockGetSettings).toHaveBeenCalledWith('res');
    expect(screen.getByTestId('hami-order-claude')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('hami-fallback-toggle')).toBeChecked();
    expect((screen.getByLabelText('모델', { selector: '#hami-claude-model' }) as HTMLSelectElement).value).toBe('haiku');
    expect((screen.getByLabelText('모델', { selector: '#hami-codex-model' }) as HTMLSelectElement).value).toBe('gpt-6-luna');
  });

  it('saves only what changed, in one settings request', async () => {
    await openDialog();
    fireEvent.click(screen.getByTestId('hami-order-codex'));
    fireEvent.click(screen.getByTestId('hami-fallback-toggle'));
    fireEvent.change(screen.getByLabelText('effort', { selector: '#hami-claude-effort' }), { target: { value: 'low' } });
    fireEvent.change(screen.getByLabelText('effort', { selector: '#hami-codex-effort' }), { target: { value: 'high' } });
    save();

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockUpdateSettings).toHaveBeenCalledTimes(1);
    expect(mockUpdateSettings).toHaveBeenCalledWith('res', {
      providerOverride: 'codex',
      engineFallback: false,
      effortOverride: 'low',
      codexEffortOverride: 'high',
    });
    expect(updatePreference).not.toHaveBeenCalled();
  });

  it('Story 61.2: the Hammoc tools card joins the save — a changed preset goes in the same request', async () => {
    mockGetSettings.mockResolvedValue(residenceSettings({ hammocToolsOverride: { preset: 'all' } }));
    await openDialog();
    expect(screen.queryByTestId('hammoc-tools-preset-follow')).toBeNull();
    expect(screen.getByTestId('hammoc-tools-preset-all')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByTestId('hammoc-tools-preset-standard'));
    save();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockUpdateSettings).toHaveBeenCalledWith('res', { hammocToolsOverride: { preset: 'standard' } });
  });

  it('a name-only change touches the preference, not the project settings', async () => {
    await openDialog();
    fireEvent.change(screen.getByLabelText('이름'), { target: { value: '  준 ' } });
    expect(screen.getByTestId('assistant-name-preview')).toHaveTextContent('준에게 말하기');
    save();

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(updatePreference).toHaveBeenCalledWith('assistantName', '준');
    expect(mockUpdateSettings).not.toHaveBeenCalled();
  });

  describe('Story 63.5 — bubbles', () => {
    const kinds = ['decision', 'conversationEnded', 'errorStopped', 'runEnded', 'hamiReply'];

    it('five switches, all on while the preference is absent; saving untouched sends nothing', async () => {
      await openDialog();
      for (const kind of kinds) expect(screen.getByTestId(`hami-bubble-toggle-${kind}`)).toBeChecked();
      expect(screen.getByTestId('hami-settings-bubbles')).toHaveTextContent('말풍선');
      save();
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(updatePreference).not.toHaveBeenCalled();
    });

    it('a changed switch saves the whole set once, through the preference', async () => {
      usePreferencesStore.setState({ preferences: { hamiBubbles: { runEnded: false } }, updatePreference });
      await openDialog();
      expect(screen.getByTestId('hami-bubble-toggle-runEnded')).not.toBeChecked();
      fireEvent.click(screen.getByTestId('hami-bubble-toggle-conversationEnded'));
      save();
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(updatePreference).toHaveBeenCalledTimes(1);
      expect(updatePreference).toHaveBeenCalledWith('hamiBubbles', {
        decision: true, conversationEnded: false, errorStopped: true, runEnded: false, hamiReply: true,
      });
      expect(mockUpdateSettings).not.toHaveBeenCalled();
    });

    // RU-03.2.2 v2 #6: the save compared against the values stored now, not those the dialog opened with.
    it("another device's rename and switch made while the dialog is open survive a save that did not touch them", async () => {
      await openDialog();
      act(() => usePreferencesStore.setState({ preferences: { assistantName: 'Juno', hamiBubbles: { runEnded: false } }, updatePreference }));
      save();
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(updatePreference).not.toHaveBeenCalled();
    });

    it("a switch changed here goes in over the other device's switches", async () => {
      await openDialog();
      act(() => usePreferencesStore.setState({ preferences: { hamiBubbles: { runEnded: false } }, updatePreference }));
      fireEvent.click(screen.getByTestId('hami-bubble-toggle-conversationEnded'));
      save();
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(updatePreference).toHaveBeenCalledTimes(1);
      expect(updatePreference).toHaveBeenCalledWith('hamiBubbles', {
        decision: true, conversationEnded: false, errorStopped: true, runEnded: false, hamiReply: true,
      });
    });
  });

  // RU-03.2.2 v2 #7: "global default" read the catalog default's efforts.
  it("the Codex \"global default\" offers the global default model's efforts and keeps one it supports", async () => {
    usePreferencesStore.setState({ preferences: { codexDefaultModel: 'gpt-6' }, updatePreference });
    mockGetSettings.mockResolvedValue(residenceSettings({ codexEffortOverride: 'high' }));
    await openDialog();
    fireEvent.change(screen.getByLabelText('모델', { selector: '#hami-codex-model' }), { target: { value: '' } });
    const effort = screen.getByLabelText('effort', { selector: '#hami-codex-effort' }) as HTMLSelectElement;
    expect(effort.value).toBe('high');
    expect([...effort.options].map((o) => o.value)).toEqual(['', 'medium', 'high', 'max']);
  });

  it('switching the Codex model drops an effort the new model does not offer', async () => {
    mockGetSettings.mockResolvedValue(residenceSettings({ codexEffortOverride: 'low' }));
    await openDialog();
    fireEvent.change(screen.getByLabelText('모델', { selector: '#hami-codex-model' }), { target: { value: 'gpt-6' } });
    expect((screen.getByLabelText('effort', { selector: '#hami-codex-effort' }) as HTMLSelectElement).value).toBe('');
    save();
    await waitFor(() => expect(mockUpdateSettings).toHaveBeenCalledWith('res', { codexModelOverride: 'gpt-6', codexEffortOverride: null }));
  });

  it('without Codex connected, shows how to connect instead of the Codex choices', async () => {
    codexState.status = { cliInstalled: true, authenticated: false };
    await openDialog();
    expect(screen.getByTestId('hami-codex-not-connected')).toBeInTheDocument();
    expect(document.querySelector('#hami-codex-model')).toBeNull();
  });

  describe('BS-47 permission', () => {
    const bypassPair = {
      permissionModeOverride: 'bypassPermissions',
      codexApprovalPolicyOverride: 'never',
      codexSandboxPolicyOverride: 'danger-full-access',
    } as const;

    it('shows Auto for the Auto pair, with no warning', async () => {
      await openDialog();
      expect(screen.getByTestId('hami-permission-auto')).toHaveAttribute('aria-checked', 'true');
      expect(screen.queryByTestId('hami-permission-bypass-warning')).not.toBeInTheDocument();
    });

    it('shows Bypass only when both engines hold the Bypass pair', async () => {
      mockGetSettings.mockResolvedValue(residenceSettings(bypassPair));
      await openDialog();
      expect(screen.getByTestId('hami-permission-bypass')).toHaveAttribute('aria-checked', 'true');
      expect(screen.getByTestId('hami-permission-bypass-warning')).toBeInTheDocument();
    });

    it('choosing Bypass warns and writes each engine in its own vocabulary, then reports the save', async () => {
      const onSaved = vi.fn();
      render(<HamiSettingsDialog isOpen onClose={onClose} projectSlug="res" onSaved={onSaved} />);
      await screen.findByTestId('hami-order-claude');
      fireEvent.click(screen.getByTestId('hami-permission-bypass'));
      expect(screen.getByTestId('hami-permission-bypass-warning')).toBeInTheDocument();
      save();
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(mockUpdateSettings).toHaveBeenCalledWith('res', bypassPair);
      expect(onSaved).toHaveBeenCalledTimes(1);
    });

    it('a mixed pair reads as Auto and saving rewrites the keys off the Auto pair', async () => {
      mockGetSettings.mockResolvedValue(residenceSettings({ ...bypassPair, codexSandboxPolicyOverride: 'workspace-write' }));
      await openDialog();
      expect(screen.getByTestId('hami-permission-auto')).toHaveAttribute('aria-checked', 'true');
      save();
      await waitFor(() => expect(mockUpdateSettings).toHaveBeenCalledWith('res', {
        permissionModeOverride: 'auto',
        codexApprovalPolicyOverride: 'auto',
      }));
    });
  });

  it('keeps the dialog open and says so when saving fails', async () => {
    mockUpdateSettings.mockRejectedValue(new Error('500'));
    await openDialog();
    fireEvent.click(screen.getByTestId('hami-order-codex'));
    save();
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
  });

  describe('changed outside Hammoc (Story 62.2)', () => {
    const waiting = () => residenceSettings({
      externalChanges: {
        permissionModeOverride: { value: 'bypassPermissions', detectedAt: 'x' },
        codexSandboxPolicyOverride: { value: 'danger-full-access', detectedAt: 'x' },
      },
    });

    it('shows the residence’s waiting permission edit; apply answers for the dialog’s fields and shows the result', async () => {
      mockGetSettings.mockResolvedValue(waiting());
      mockResolveExternal.mockResolvedValue(residenceSettings({
        permissionModeOverride: 'bypassPermissions',
        codexApprovalPolicyOverride: 'never',
        codexSandboxPolicyOverride: 'danger-full-access',
      }));
      await openDialog();
      const notice = screen.getByTestId('hami-settings-external-change');
      // The permission mode by its screen name (QA PROT-622-4); Codex policies as their selects show them.
      expect(notice.textContent).toContain('Bypass');
      expect(notice.textContent).not.toContain('bypassPermissions');
      expect(notice.textContent).toContain('danger-full-access');

      fireEvent.click(screen.getByTestId('hami-settings-external-change-accept'));
      await waitFor(() => expect(mockResolveExternal).toHaveBeenCalledWith('res', {
        action: 'accept',
        keys: ['permissionModeOverride', 'codexSandboxPolicyOverride'],
        expected: { permissionModeOverride: 'bypassPermissions', codexSandboxPolicyOverride: 'danger-full-access' },
      }));
      await waitFor(() => expect(screen.queryByTestId('hami-settings-external-change')).toBeNull());
    });

    it('Story 61.2 (AC 14): a hand edit of the tool bundles waits on the tools card; apply answers that field alone and the card shows it', async () => {
      mockGetSettings.mockResolvedValue(residenceSettings({
        hammocToolsOverride: { preset: 'standard' },
        externalChanges: { hammocToolsOverride: { value: { preset: 'all' }, detectedAt: 'x' } },
      }));
      mockResolveExternal.mockResolvedValue(residenceSettings({ hammocToolsOverride: { preset: 'all' } }));
      await openDialog();
      // Not in the dialog's own notice — on the card that shows the value.
      expect(screen.queryByTestId('hami-settings-external-change')).toBeNull();
      const notice = screen.getByTestId('hami-tools-external-change');
      expect(notice.textContent).toContain('Hammoc 도구');
      expect(notice.textContent).toContain('모든 기능');
      // The card keeps the accepted value until a person answers.
      expect(screen.getByTestId('hammoc-tools-preset-standard')).toHaveAttribute('aria-checked', 'true');

      fireEvent.click(screen.getByTestId('hami-tools-external-change-accept'));
      await waitFor(() => expect(mockResolveExternal).toHaveBeenCalledWith('res', {
        action: 'accept',
        keys: ['hammocToolsOverride'],
        expected: { hammocToolsOverride: { preset: 'all' } },
      }));
      await waitFor(() => expect(screen.queryByTestId('hami-tools-external-change')).toBeNull());
      expect(screen.getByTestId('hammoc-tools-preset-all')).toHaveAttribute('aria-checked', 'true');

      // The answered value is the stored one now: saving writes nothing for it.
      fireEvent.click(screen.getByTestId('hami-order-codex'));
      save();
      await waitFor(() => expect(mockUpdateSettings).toHaveBeenCalled());
      expect(mockUpdateSettings.mock.calls[0][1]).not.toHaveProperty('hammocToolsOverride');
    });

    it('a failed answer keeps the notice', async () => {
      mockGetSettings.mockResolvedValue(waiting());
      mockResolveExternal.mockRejectedValue(new Error('500'));
      await openDialog();
      fireEvent.click(screen.getByTestId('hami-settings-external-change-discard'));
      await waitFor(() => expect(mockToastError).toHaveBeenCalled());
      expect(screen.getByTestId('hami-settings-external-change')).toBeInTheDocument();
    });

    it('Story 66.1: a reconnect or a file change reads the settings once for both notices; each still answers its own fields', async () => {
      await openDialog();
      expect(mockGetSettings).toHaveBeenCalledTimes(1);
      const bothWaiting = residenceSettings({
        hammocToolsOverride: { preset: 'standard' },
        externalChanges: {
          permissionModeOverride: { value: 'bypassPermissions', detectedAt: 'x' },
          hammocToolsOverride: { value: { preset: 'all' }, detectedAt: 'x' },
        },
      });
      mockGetSettings.mockResolvedValue(bothWaiting);

      await fireSocket('connect');
      expect(mockGetSettings).toHaveBeenCalledTimes(2);
      await screen.findByTestId('hami-settings-external-change');
      expect(screen.getByTestId('hami-tools-external-change')).toBeInTheDocument();

      await fireSocket('harness:external-change', { projectSlug: 'res', path: '../.hammoc/settings.json' });
      expect(mockGetSettings).toHaveBeenCalledTimes(3);

      // The tools card answers the tool bundles alone; the dialog's own notice still waits.
      mockResolveExternal.mockResolvedValue(residenceSettings({
        hammocToolsOverride: { preset: 'all' },
        externalChanges: { permissionModeOverride: { value: 'bypassPermissions', detectedAt: 'x' } },
      }));
      fireEvent.click(screen.getByTestId('hami-tools-external-change-accept'));
      await waitFor(() => expect(screen.queryByTestId('hami-tools-external-change')).toBeNull());
      expect(mockResolveExternal).toHaveBeenCalledWith('res', {
        action: 'accept',
        keys: ['hammocToolsOverride'],
        expected: { hammocToolsOverride: { preset: 'all' } },
      });
      expect(screen.getByTestId('hami-settings-external-change')).toBeInTheDocument();
    });
  });
});
