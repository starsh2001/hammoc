/**
 * RU-13.2 v2 verify13 — Claude global settings regressions.
 *
 * #21 a fixed-list select shows a stored value outside its list as that value
 *     (not as the first option, which the server is not using)
 * #24 a checkbox with a description sits on its label's first line
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ClaudeGlobalSettingsSection } from '../ClaudeGlobalSettingsSection';
import { usePreferencesStore } from '../../../stores/preferencesStore';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../hooks/useCliStatus', () => ({
  useCliStatus: () => ({
    cliStatus: { cliInstalled: true, authenticated: true, apiKeySet: false },
    isLoading: false,
    error: null,
    isReady: true,
    refetch: vi.fn(),
  }),
}));

function renderSection() {
  return render(<MemoryRouter><ClaudeGlobalSettingsSection /></MemoryRouter>);
}

const select = (id: string) => document.getElementById(id) as HTMLSelectElement;
const shown = (id: string) => select(id).selectedOptions[0]?.textContent;

describe('ClaudeGlobalSettingsSection — RU-13.2 v2 verify13', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('#21 stored values outside the fixed lists are shown as themselves', () => {
    usePreferencesStore.setState({
      preferences: {
        // In range but outside the lists (out-of-range values show the value in effect —
        // RU-13.1 v2 verify16, ClaudeGlobalSettingsSection.ru131v2verify16.test.tsx).
        sdkMaxResidentEngines: 7,
        sdkIdleTimeoutMs: 45000,
        chatTimeoutMs: 120000,
        backgroundStaleNoticeMinutes: 7,
        backgroundWatchdogMinutes: 45,
      },
      // CHAT_TIMEOUT_MS on the server: the select is locked, but must still name its value.
      overrides: ['chatTimeoutMs'],
      loaded: true,
    });
    renderSection();

    expect(select('resident-max').value).toBe('7');
    expect(shown('resident-max')).toBe('7');
    expect(select('resident-idle').value).toBe('45000');
    expect(shown('resident-idle')).toBe('45초');
    expect(select('chat-timeout').value).toBe('120000');
    expect(shown('chat-timeout')).toBe('2분');
    expect(select('chat-timeout')).toBeDisabled();
    expect(select('background-stale-notice').value).toBe('7');
    expect(shown('background-stale-notice')).toBe('7분');
    expect(select('background-watchdog').value).toBe('45');
    expect(shown('background-watchdog')).toBe('45분');
  });

  it('#21 values inside the lists add no extra option', () => {
    usePreferencesStore.setState({
      preferences: {
        sdkMaxResidentEngines: 16,
        sdkIdleTimeoutMs: 600000,
        chatTimeoutMs: 300000,
        backgroundStaleNoticeMinutes: 10,
        backgroundWatchdogMinutes: 120,
      },
      overrides: [],
      loaded: true,
    });
    renderSection();

    expect(select('resident-max').options).toHaveLength(5);
    expect(select('resident-idle').options).toHaveLength(5);
    expect(select('chat-timeout').options).toHaveLength(5);
    expect(select('background-stale-notice').options).toHaveLength(5);
    expect(select('background-watchdog').options).toHaveLength(6);
    expect(shown('resident-max')).toBe('16');
    expect(shown('resident-idle')).toBe('10분');
  });

  it('#24 described checkboxes align to their label\'s first line', () => {
    usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: true });
    renderSection();

    for (const name of [/크레딧 전용 모델/, /백그라운드 프로세스 유지/]) {
      const box = screen.getByRole('checkbox', { name });
      const row = box.closest('label')!;
      expect(row).toHaveClass('items-start');
      expect(row).not.toHaveClass('items-center');
      expect(box).toHaveClass('mt-1');
    }
  });
});
