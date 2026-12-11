/**
 * AdvancedSettingsSection — Codex instructions editor (Story 44.6)
 *
 * The Codex editor mirrors the Claude system-prompt editor's grammar against the
 * codex-instructions endpoints, with engine-separated storage
 * (`codexCustomInstructions`) and an explicit one-way copy action from the
 * Claude user area (snapshot semantics — never a live link). It renders
 * UNGATED by Codex connectivity (preferences are declarations).
 *
 * i18n is forced to Korean in the test environment; labels match ko/settings.json.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { AdvancedSettingsSection } from '../AdvancedSettingsSection';
import { usePreferencesStore } from '../../../stores/preferencesStore';
import { useSessionStore } from '../../../stores/sessionStore';

const mockApiGet = vi.fn();
vi.mock('../../../services/api/client', () => ({
  api: { get: (...args: unknown[]) => mockApiGet(...args), post: vi.fn() },
}));

const mockCodexTemplate = vi.fn();
vi.mock('../../../services/api/preferences', () => ({
  preferencesApi: {
    getSystemPromptTemplate: vi.fn().mockResolvedValue({
      sections: { common: 'CLAUDE-COMMON', sdk: 'SDK-SECTION' },
      variables: [],
    }),
    getCodexInstructions: (...args: unknown[]) => mockCodexTemplate(...args),
    update: vi.fn().mockResolvedValue({}),
    get: vi.fn().mockResolvedValue({}),
  },
}));

const mockCodexPreview = vi.fn();
vi.mock('../../../services/api/projects', () => ({
  projectsApi: {
    getSystemPrompt: vi.fn().mockResolvedValue({
      sections: { common: 'CLAUDE-COMMON', engineSpecific: 'SDK-SECTION' },
      resolved: 'claude-resolved',
      variables: [],
    }),
    getCodexInstructions: (...args: unknown[]) => mockCodexPreview(...args),
  },
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

describe('AdvancedSettingsSection — Codex instructions editor (Story 44.6)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApiGet.mockResolvedValue({ isDevMode: false, isDebugMode: false, version: '1.0.0' });
    mockCodexTemplate.mockResolvedValue({
      sections: { identity: 'CODEX-IDENTITY-446', bmad: 'BMAD-SECTION' },
      userArea: undefined,
      variables: [{ name: 'homeDir', description: 'home directory' }],
    });
    mockCodexPreview.mockResolvedValue({
      isBmadProject: true,
      assembled: 'codex-assembled-446',
      resolved: 'codex-resolved-446',
      variables: [{ name: 'homeDir', description: 'home directory' }],
    });
    usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: true });
    useSessionStore.setState({ currentProjectSlug: null });
  });

  it('renders BOTH engine-attributed editors — Claude label + Codex label coexist, no connectivity gate', async () => {
    render(<AdvancedSettingsSection />);

    await waitFor(() => expect(mockCodexTemplate).toHaveBeenCalled());
    expect(screen.getByText('시스템 프롬프트 (Claude)')).toBeInTheDocument();
    expect(screen.getByText('Codex 지침')).toBeInTheDocument();
    // Codex editor's own textarea exists ungated
    await waitFor(() =>
      expect(document.getElementById('codex-custom-instructions')).toBeInTheDocument()
    );
  });

  it('debounce-saves edits to codexCustomInstructions — never to customSystemPrompt', async () => {
    const updateSpy = vi
      .spyOn(usePreferencesStore.getState(), 'updatePreference')
      .mockImplementation(() => {});
    render(<AdvancedSettingsSection />);
    await waitFor(() =>
      expect(document.getElementById('codex-custom-instructions')).toBeInTheDocument()
    );

    const textarea = document.getElementById('codex-custom-instructions') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'my codex rules' } });

    await waitFor(
      () => expect(updateSpy).toHaveBeenCalledWith('codexCustomInstructions', 'my codex rules'),
      { timeout: 2500 }
    );
    expect(updateSpy).not.toHaveBeenCalledWith('customSystemPrompt', expect.anything());
  });

  it('restore button resets codexCustomInstructions to undefined', async () => {
    usePreferencesStore.setState({
      preferences: { codexCustomInstructions: 'stored codex rules' },
      overrides: [],
      loaded: true,
    });
    const updateSpy = vi
      .spyOn(usePreferencesStore.getState(), 'updatePreference')
      .mockImplementation(() => {});
    render(<AdvancedSettingsSection />);
    await waitFor(() =>
      expect(document.getElementById('codex-custom-instructions')).toBeInTheDocument()
    );

    // Only the codex field is customized ⇒ exactly one restore button
    const restore = screen.getByText('기본값으로 복원');
    fireEvent.click(restore);

    expect(updateSpy).toHaveBeenCalledWith('codexCustomInstructions', undefined);
  });

  it('copy action snapshots the CLAUDE user area into the codex field (explicit one-way action)', async () => {
    usePreferencesStore.setState({
      preferences: { customSystemPrompt: 'claude area text' },
      overrides: [],
      loaded: true,
    });
    const updateSpy = vi
      .spyOn(usePreferencesStore.getState(), 'updatePreference')
      .mockImplementation(() => {});
    render(<AdvancedSettingsSection />);
    await waitFor(() =>
      expect(document.getElementById('codex-custom-instructions')).toBeInTheDocument()
    );

    const copyButton = screen.getByRole('button', { name: /Claude 사용자 영역에서 복사/ });
    expect(copyButton).toBeEnabled();
    fireEvent.click(copyButton);

    // Immediate save (no debounce for the explicit action) + local textarea reflects the snapshot
    expect(updateSpy).toHaveBeenCalledWith('codexCustomInstructions', 'claude area text');
    const textarea = document.getElementById('codex-custom-instructions') as HTMLTextAreaElement;
    expect(textarea.value).toBe('claude area text');
  });

  it('copy action is disabled when the Claude user area is empty', async () => {
    render(<AdvancedSettingsSection />);
    await waitFor(() =>
      expect(document.getElementById('codex-custom-instructions')).toBeInTheDocument()
    );

    expect(screen.getByRole('button', { name: /Claude 사용자 영역에서 복사/ })).toBeDisabled();
  });

  // RU-13.1 v2 #9: the fixed sections the editor shows are the ones a new thread gets — the
  // waiting-question section after identity unless async questions are chosen.
  it('fixed sections show the question section exactly when it is sent', async () => {
    mockCodexTemplate.mockResolvedValue({
      sections: { identity: 'CODEX-IDENTITY-446', questions: 'CODEX-QUESTIONS-446', bmad: 'BMAD-SECTION' },
      userArea: undefined,
      variables: [],
    });
    const { unmount } = render(<AdvancedSettingsSection />);
    await waitFor(() => expect(mockCodexTemplate).toHaveBeenCalled());
    await waitFor(() => expect(screen.getAllByText('시스템 관리 섹션 (읽기 전용)')).toHaveLength(2));
    fireEvent.click(screen.getAllByText('시스템 관리 섹션 (읽기 전용)')[1]);
    await waitFor(() => expect(screen.getByText(/CODEX-QUESTIONS-446/)).toBeInTheDocument());
    expect(screen.getByText(/CODEX-IDENTITY-446/).textContent).toBe('CODEX-IDENTITY-446\nCODEX-QUESTIONS-446');
    unmount();

    usePreferencesStore.setState({ preferences: { codexAsyncQuestions: true }, overrides: [], loaded: true });
    render(<AdvancedSettingsSection />);
    await waitFor(() => expect(screen.getAllByText('시스템 관리 섹션 (읽기 전용)')).toHaveLength(2));
    fireEvent.click(screen.getAllByText('시스템 관리 섹션 (읽기 전용)')[1]);
    await waitFor(() => expect(screen.getByText(/CODEX-IDENTITY-446/)).toBeInTheDocument());
    expect(screen.queryByText(/CODEX-QUESTIONS-446/)).not.toBeInTheDocument();
  });

  it('preview fetches the codex preview endpoint for the current project and renders resolved text', async () => {
    useSessionStore.setState({ currentProjectSlug: 'proj-446' });
    render(<AdvancedSettingsSection />);
    await waitFor(() => expect(mockCodexPreview).toHaveBeenCalledWith('proj-446'));

    // Two editors ⇒ two preview toggles; DOM order = Claude first, Codex second
    const previews = screen.getAllByText('전체 프롬프트 미리보기');
    expect(previews).toHaveLength(2);
    fireEvent.click(previews[1]);

    await waitFor(() => expect(screen.getByText('codex-resolved-446')).toBeInTheDocument());
  });
});
