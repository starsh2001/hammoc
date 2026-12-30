/**
 * GlobalSettingsSection Tests
 * Story 10.2: Global Settings UI
 * Story 22.1: i18n integration — language selector + translated text
 * Story 56.4: theme preset picker + cross-device theme sync toggle
 *
 * Engine-scoped controls (Claude transmission/model/effort/residency, Codex
 * four axes) moved to the Global submenu subpages — their suites live in
 * ClaudeGlobalSettingsSection.test.tsx / CodexGlobalSettingsSection.test.tsx.
 * This file covers the remaining engine-neutral page + the provider picker.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { toast } from 'sonner';
import { THEME_PRESETS } from '@hammoc/shared';
import { GlobalSettingsSection } from '../GlobalSettingsSection';
import { usePreferencesStore } from '../../../stores/preferencesStore';
import { useThemeStore } from '../../../stores/themeStore';

// Mock sonner
vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

// Mock useTheme
const mockSetTheme = vi.fn();
const mockSetPreset = vi.fn();
const themePresets = { light: 'warm-paper', dark: 'navy' };
vi.mock('../../../hooks/useTheme', () => ({
  useTheme: () => {
    const resolvedTheme = usePreferencesStore.getState().preferences.theme ?? 'dark';
    return {
      theme: resolvedTheme,
      resolvedTheme,
      setTheme: mockSetTheme,
      toggleTheme: vi.fn(),
      presets: themePresets,
      activePresetId: themePresets[resolvedTheme as 'light' | 'dark'],
      setPreset: mockSetPreset,
    };
  },
}));

// Story 44.2: controllable codex connection state for the default-provider hint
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

function renderSection() {
  return render(<MemoryRouter><GlobalSettingsSection /></MemoryRouter>);
}

describe('GlobalSettingsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    codexHookState.codexStatus = { cliInstalled: true, authenticated: true };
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

  it('TC-1: renders all setting sections', () => {
    renderSection();
    expect(screen.getByText('테마')).toBeInTheDocument();
    expect(screen.getByText('언어')).toBeInTheDocument();
    expect(screen.getByText('기본 엔진')).toBeInTheDocument();
  });

  it('TC-2: theme change calls setTheme', () => {
    renderSection();
    const lightRadio = screen.getByLabelText('라이트');
    fireEvent.click(lightRadio);
    expect(mockSetTheme).toHaveBeenCalledWith('light');
  });

  it('TC-3: engine-scoped controls no longer render on the common page (moved to subpages)', () => {
    renderSection();
    expect(screen.queryByText('Claude 기본 모델')).not.toBeInTheDocument();
    expect(screen.queryByText('Claude 전송 방식')).not.toBeInTheDocument();
    expect(screen.queryByTestId('codex-default-model')).not.toBeInTheDocument();
    // Claude control-axis settings also left the common page (permission mode /
    // safety-check auto-approve / permission sync / chat timeout / background wait
    // → ClaudeGlobalSettingsSection).
    expect(screen.queryByText('권한 모드')).not.toBeInTheDocument();
    expect(screen.queryByText('채팅 타임아웃')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/채팅 타임아웃/)).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /계획/ })).not.toBeInTheDocument();
  });

  it('TC-7: renders theme radio buttons', () => {
    renderSection();
    expect(screen.getByText('테마')).toBeInTheDocument();
    expect(screen.getByLabelText('다크')).toBeInTheDocument();
    expect(screen.getByLabelText('라이트')).toBeInTheDocument();
    expect(screen.getByLabelText('시스템')).toBeInTheDocument();
  });

  it('TC-8: language selector renders 6 language options', () => {
    renderSection();
    const langSelect = screen.getByLabelText('언어') as HTMLSelectElement;
    expect(langSelect).toBeInTheDocument();
    const options = langSelect.querySelectorAll('option');
    expect(options.length).toBe(6);
    // Verify native names
    expect(screen.getByText('English')).toBeInTheDocument();
    expect(screen.getByText('한국어')).toBeInTheDocument();
    expect(screen.getByText('日本語')).toBeInTheDocument();
    expect(screen.getByText('中文(简体)')).toBeInTheDocument();
    expect(screen.getByText('Español')).toBeInTheDocument();
    expect(screen.getByText('Português')).toBeInTheDocument();
  });

  it('TC-9: language change calls setLanguage', () => {
    const setLanguageSpy = vi.spyOn(usePreferencesStore.getState(), 'setLanguage');
    renderSection();
    const langSelect = screen.getByLabelText('언어');
    fireEvent.change(langSelect, { target: { value: 'ko' } });
    expect(setLanguageSpy).toHaveBeenCalledWith('ko');
  });

  // ── Story 44.2: default engine PROVIDER picker ─────────────────────────────
  describe('default engine provider picker (Story 44.2)', () => {
    it('renders the picker with two peer cards, Claude selected when unset', () => {
      renderSection();
      expect(screen.getByText('기본 엔진')).toBeInTheDocument();
      const claude = screen.getByRole('radio', { name: /Claude/, checked: true });
      const codex = screen.getByRole('radio', { name: /Codex/, checked: false });
      expect(claude).toBeInTheDocument();
      expect(codex).toBeInTheDocument();
    });

    it('reflects a stored codex default as the checked card', () => {
      usePreferencesStore.setState({
        preferences: { ...usePreferencesStore.getState().preferences, defaultProvider: 'codex' },
      });
      renderSection();
      expect(screen.getByRole('radio', { name: /Codex/ })).toBeChecked();
    });

    it('selecting Codex calls updatePreference(defaultProvider) and toasts', async () => {
      const { toast } = await import('sonner');
      const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
      renderSection();
      fireEvent.click(screen.getByRole('radio', { name: /Codex/ }));
      expect(updateSpy).toHaveBeenCalledWith('defaultProvider', 'codex');
      expect(vi.mocked(toast.success)).toHaveBeenCalled();
    });

    it('shows the not-connected hint but keeps selection ENABLED when codex is unavailable', () => {
      codexHookState.codexStatus = { cliInstalled: true, authenticated: false };
      const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
      renderSection();

      expect(screen.getByTestId('default-provider-codex-hint')).toBeInTheDocument();
      // A preference is a declaration, not a live pick — the card still works
      const codexRadio = screen.getByRole('radio', { name: /Codex/ });
      expect(codexRadio).not.toBeDisabled();
      fireEvent.click(codexRadio);
      expect(updateSpy).toHaveBeenCalledWith('defaultProvider', 'codex');
    });

    it('hides the hint when codex is connected or the status is unknown', () => {
      const { rerender } = render(<MemoryRouter><GlobalSettingsSection /></MemoryRouter>);
      expect(screen.queryByTestId('default-provider-codex-hint')).not.toBeInTheDocument();

      codexHookState.codexStatus = null; // still probing — no premature hint
      rerender(<MemoryRouter><GlobalSettingsSection /></MemoryRouter>);
      expect(screen.queryByTestId('default-provider-codex-hint')).not.toBeInTheDocument();
    });
  });

  // ── Story 56.4: preset picker + theme sync toggle ──────────────────────────
  describe('theme preset picker (Story 56.4)', () => {
    const cardIds = () =>
      screen.queryAllByTestId(/^theme-preset-card-/).map((el) => el.getAttribute('data-testid')!.replace('theme-preset-card-', ''));
    const idsOf = (mode: 'light' | 'dark') => THEME_PRESETS.filter((p) => p.baseMode === mode).map((p) => p.id);

    it('shows only the resolved mode slot cards on mount', () => {
      renderSection();
      expect(cardIds()).toEqual(idsOf('dark'));
      expect(screen.queryByTestId('theme-slot-hint')).not.toBeInTheDocument();
    });

    it('slot buttons switch to the other mode cards and show the slot hint', () => {
      renderSection();
      const lightSlot = screen.getByRole('button', { name: '라이트' });
      expect(lightSlot).toHaveAttribute('aria-pressed', 'false');
      fireEvent.click(lightSlot);
      expect(lightSlot).toHaveAttribute('aria-pressed', 'true');
      expect(cardIds()).toEqual(idsOf('light'));
      expect(screen.getByTestId('theme-slot-hint')).toBeInTheDocument();
    });

    it('clicking a card calls setPreset for the shown slot', () => {
      renderSection();
      fireEvent.click(screen.getByRole('button', { name: '라이트' }));
      const target = idsOf('light')[1];
      fireEvent.click(screen.getByTestId(`theme-preset-card-${target}`).querySelector('input')!);
      expect(mockSetPreset).toHaveBeenCalledWith('light', target);
      expect(toast.success).toHaveBeenCalled();
    });

    it('swatches reference the registry swatch variables via var()', () => {
      renderSection();
      for (const preset of THEME_PRESETS.filter((p) => p.baseMode === 'dark')) {
        const swatch = screen.getByTestId(`theme-preset-card-${preset.id}`).querySelector('[data-testid="theme-preset-swatch"]')!;
        const styles = [swatch, ...swatch.querySelectorAll('div')].map((el) => el.getAttribute('style') ?? '').join(' ');
        for (const name of preset.swatchVars) expect(styles).toContain(`var(${name})`);
      }
    });

    it('sync checkbox calls the store action and announces the overwrite when turned on', () => {
      const setThemeSync = vi.fn();
      useThemeStore.setState({ setThemeSync });
      const { rerender } = renderSection();
      fireEvent.click(screen.getByLabelText('기기 간 동기화'));
      expect(setThemeSync).toHaveBeenCalledWith(true);
      expect(toast.info).toHaveBeenCalledWith(expect.stringContaining('덮어씁니다'));

      usePreferencesStore.setState({ preferences: { ...usePreferencesStore.getState().preferences, themeSyncEnabled: true } });
      rerender(<MemoryRouter><GlobalSettingsSection /></MemoryRouter>);
      fireEvent.click(screen.getByLabelText('기기 간 동기화'));
      expect(setThemeSync).toHaveBeenLastCalledWith(false);
      expect(toast.success).toHaveBeenCalled();
    });

    it('badge follows the sync state: device-local when absent, synced when on', () => {
      const { rerender } = renderSection();
      expect(screen.getByTestId('theme-badge-device-local')).toBeInTheDocument();
      expect(screen.queryByTestId('theme-badge-synced')).not.toBeInTheDocument();
      expect(screen.getByTestId('theme-sync-overwrite-notice')).toBeInTheDocument();

      usePreferencesStore.setState({ preferences: { ...usePreferencesStore.getState().preferences, themeSyncEnabled: true } });
      rerender(<MemoryRouter><GlobalSettingsSection /></MemoryRouter>);
      expect(screen.getByTestId('theme-badge-synced')).toBeInTheDocument();
      expect(screen.queryByTestId('theme-badge-device-local')).not.toBeInTheDocument();
      expect(screen.queryByTestId('theme-sync-overwrite-notice')).not.toBeInTheDocument();
    });
  });

  // RU-13.1 v2 verify16 new-A: the numeric boxes show the value the server runs with, and an
  // out-of-range entry reverts instead of being sent (the server refuses it with a 400).
  describe('numeric boxes show the value in effect (RU-13.1 v2 verify16 new-A)', () => {
    it('a stored chain cap above the range shows the cap in effect', () => {
      usePreferencesStore.setState({ preferences: { ...usePreferencesStore.getState().preferences, chainMaxItems: 9999 } });
      renderSection();
      expect((document.getElementById('chain-max-items') as HTMLInputElement).value).toBe('500');
    });

    it('the chain cap saves on blur only, and an out-of-range entry reverts unsaved', () => {
      usePreferencesStore.setState({ preferences: { ...usePreferencesStore.getState().preferences, chainMaxItems: 20 } });
      const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
      renderSection();
      const box = document.getElementById('chain-max-items') as HTMLInputElement;
      fireEvent.focus(box);
      fireEvent.change(box, { target: { value: '0' } });
      expect(updateSpy).not.toHaveBeenCalled();
      fireEvent.blur(box);
      expect(updateSpy).not.toHaveBeenCalled();
      expect(box.value).toBe('20');
      fireEvent.focus(box);
      fireEvent.change(box, { target: { value: '80' } });
      fireEvent.blur(box);
      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(updateSpy).toHaveBeenCalledWith('chainMaxItems', 80);
    });

    it('a stored disk threshold below 0 shows 0 (that warning is off), and a negative entry reverts', () => {
      usePreferencesStore.setState({ preferences: { ...usePreferencesStore.getState().preferences, diskSpaceWarnGb: -1 } });
      const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
      renderSection();
      const warn = screen.getByLabelText('경고 기준') as HTMLInputElement;
      expect(warn.value).toBe('0');
      const critical = screen.getByLabelText('멈춤 기준') as HTMLInputElement;
      fireEvent.focus(critical);
      fireEvent.change(critical, { target: { value: '-2' } });
      fireEvent.blur(critical);
      expect(updateSpy).not.toHaveBeenCalled();
      expect(critical.value).toBe('');
    });
  });

  describe('disk-space thresholds (2026-10-11)', () => {
    it('shows both thresholds in GB with the defaults as placeholders', () => {
      renderSection();
      const settings = screen.getByTestId('disk-space-settings');
      expect(settings).toHaveTextContent('디스크 공간 경고');
      expect(screen.getByLabelText('경고 기준')).toHaveAttribute('placeholder', '2');
      expect(screen.getByLabelText('멈춤 기준')).toHaveAttribute('placeholder', '0.5');
    });

    it('a typed value saves as GB; emptying the field clears it back to the default', () => {
      const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
      renderSection();
      fireEvent.change(screen.getByLabelText('경고 기준'), { target: { value: '5' } });
      fireEvent.blur(screen.getByLabelText('경고 기준'));
      expect(updateSpy).toHaveBeenCalledWith('diskSpaceWarnGb', 5);
      fireEvent.change(screen.getByLabelText('멈춤 기준'), { target: { value: '0.25' } });
      fireEvent.blur(screen.getByLabelText('멈춤 기준'));
      expect(updateSpy).toHaveBeenCalledWith('diskSpaceCriticalGb', 0.25);
      fireEvent.change(screen.getByLabelText('멈춤 기준'), { target: { value: '' } });
      fireEvent.blur(screen.getByLabelText('멈춤 기준'));
      expect(updateSpy).toHaveBeenLastCalledWith('diskSpaceCriticalGb', undefined);
      expect(toast.success).toHaveBeenCalled();
    });

    // RU-13.2 v2 #13: 0 turns a threshold off, and the server re-judges the disks
    // on every save — a half-typed "0" on the way to 0.5 must never be stored.
    it('the half-typed values in between are not saved; only the finished one on blur', () => {
      const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
      renderSection();
      const critical = screen.getByLabelText('멈춤 기준');
      fireEvent.focus(critical);
      fireEvent.change(critical, { target: { value: '' } });
      fireEvent.change(critical, { target: { value: '0' } });
      fireEvent.change(critical, { target: { value: '0.5' } });
      expect(updateSpy).not.toHaveBeenCalled();
      fireEvent.blur(critical);
      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(updateSpy).toHaveBeenCalledWith('diskSpaceCriticalGb', 0.5);
    });
  });

  describe('large-file threshold', () => {
    it('shows the default 5 MB as the placeholder; a typed value saves, 0 is allowed, out of range is refused, empty clears', () => {
      const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
      renderSection();
      const box = screen.getByLabelText('대용량 파일 기준');
      expect(box).toHaveAttribute('placeholder', '5');

      fireEvent.change(box, { target: { value: '20' } });
      fireEvent.blur(box);
      expect(updateSpy).toHaveBeenLastCalledWith('largeFileThresholdMb', 20);
      fireEvent.change(box, { target: { value: '0' } });
      fireEvent.blur(box);
      expect(updateSpy).toHaveBeenLastCalledWith('largeFileThresholdMb', 0);
      const calls = updateSpy.mock.calls.length;
      fireEvent.change(box, { target: { value: '5000' } });
      fireEvent.blur(box);
      expect(updateSpy).toHaveBeenCalledTimes(calls);
      fireEvent.change(box, { target: { value: '' } });
      fireEvent.blur(box);
      expect(updateSpy).toHaveBeenLastCalledWith('largeFileThresholdMb', undefined);
    });
  });

  describe('BS-47 — the assistant switch', () => {
    it('is on by default, above the name; turning it off stores false and dims the name (value kept)', () => {
      usePreferencesStore.setState({ preferences: { ...usePreferencesStore.getState().preferences, assistantName: '준' } });
      const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
      renderSection();
      const toggle = screen.getByTestId('assistant-enabled-toggle');
      expect(toggle).toHaveAttribute('aria-checked', 'true');
      expect(toggle).toHaveAccessibleName('비서(준) 사용');
      fireEvent.click(toggle);
      expect(updateSpy).toHaveBeenCalledWith('assistantEnabled', false);
    });

    it('RU-11.2 v2 #32: the knob sits left when off and inside the track when on', () => {
      const knobClasses = () => (screen.getByTestId('assistant-enabled-toggle').firstElementChild as HTMLElement).className.split(/\s+/);
      const { unmount } = renderSection();
      // 44px track (w-11), 20px knob: 2px inset + 20px shift = 2px inset on the right.
      expect(knobClasses()).toContain('left-0.5');
      expect(knobClasses().filter((c) => c.startsWith('translate-x-'))).toEqual(['translate-x-5']);
      unmount();
      usePreferencesStore.setState({ preferences: { ...usePreferencesStore.getState().preferences, assistantEnabled: false } });
      renderSection();
      expect(knobClasses()).toContain('left-0.5');
      expect(knobClasses().filter((c) => c.startsWith('translate-x-'))).toEqual(['translate-x-0']);
    });

    it('while off, the name field is disabled but keeps its value; turning on clears the stored switch', () => {
      usePreferencesStore.setState({ preferences: { ...usePreferencesStore.getState().preferences, assistantName: '준', assistantEnabled: false } });
      const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
      renderSection();
      const name = screen.getByLabelText('비서 이름') as HTMLInputElement;
      expect(name).toBeDisabled();
      expect(name.value).toBe('준');
      fireEvent.click(screen.getByTestId('assistant-enabled-toggle'));
      expect(updateSpy).toHaveBeenCalledWith('assistantEnabled', undefined);
    });
  });

  // Story BS-49: opening past security blocks — off by default, turning it on asks first.
  describe('security override switch (BS-49)', () => {
    // Owner 2026-12-23: block by default, let the warning open it — the warning is on by default.
    it('is on by default and turns off at once, storing only the off switch', () => {
      const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
      renderSection();
      const toggle = screen.getByTestId('security-override-toggle');
      expect(toggle).toHaveAttribute('aria-checked', 'true');
      fireEvent.click(toggle);
      expect(updateSpy).toHaveBeenCalledWith('securityOverrideEnabled', false);
    });

    it('turns back on by clearing the stored switch', () => {
      usePreferencesStore.setState({ preferences: { ...usePreferencesStore.getState().preferences, securityOverrideEnabled: false } });
      const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
      renderSection();
      expect(screen.getByTestId('security-override-toggle')).toHaveAttribute('aria-checked', 'false');
      fireEvent.click(screen.getByTestId('security-override-toggle'));
      expect(updateSpy).toHaveBeenCalledWith('securityOverrideEnabled', undefined);
    });
  });
});
