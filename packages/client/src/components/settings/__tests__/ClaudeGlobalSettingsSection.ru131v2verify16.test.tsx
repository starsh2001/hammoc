/**
 * RU-13.1 v2 verify16 new-A (verdict #47) — the Claude global selects show the value the
 * server runs with, not a stored value outside the range.
 *
 * RU-13.2 #21 made each fixed-list select append the stored value when the list lacks it. For a
 * stored value outside the range (an older save, a restored backup, a hand edit, CHAT_TIMEOUT_MS)
 * that showed the stored number — "999 min" — while the server clamped it to 240 or fell back to
 * the 5-minute default. The selects now read the stored value through the shared resolvers the
 * server reads it with.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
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

describe('ClaudeGlobalSettingsSection — RU-13.1 v2 verify16 new-A', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('stored values above the range show the clamped value in effect', () => {
    usePreferencesStore.setState({
      preferences: {
        sdkMaxResidentEngines: 100,
        sdkIdleTimeoutMs: 3000,
        backgroundStaleNoticeMinutes: 999,
        backgroundWatchdogMinutes: 999,
      },
      overrides: [],
      loaded: true,
    });
    renderSection();

    // 64 and 240 are in the lists, so nothing is appended.
    expect(select('resident-max').value).toBe('64');
    expect(select('resident-max').options).toHaveLength(5);
    expect(select('resident-idle').value).toBe('10000');
    expect(shown('resident-idle')).toBe('10초');
    expect(select('background-stale-notice').value).toBe('120');
    expect(shown('background-stale-notice')).toBe('120분');
    expect(select('background-watchdog').value).toBe('240');
    expect(select('background-watchdog').options).toHaveLength(6);
  });

  it('stored values below the range show the floor in effect', () => {
    usePreferencesStore.setState({
      preferences: { backgroundWatchdogMinutes: 1, backgroundStaleNoticeMinutes: 0 },
      overrides: [],
      loaded: true,
    });
    renderSection();

    expect(shown('background-watchdog')).toBe('5분');
    expect(shown('background-stale-notice')).toBe('1분');
  });

  it('a chat timeout outside the range — CHAT_TIMEOUT_MS=3000 included — shows the 5-minute default it runs with', () => {
    usePreferencesStore.setState({
      preferences: { chatTimeoutMs: 3000 },
      overrides: ['chatTimeoutMs'],
      loaded: true,
    });
    renderSection();

    expect(select('chat-timeout').value).toBe('300000');
    expect(select('chat-timeout').options).toHaveLength(5);
    expect(select('chat-timeout')).toBeDisabled();
  });

  it('0 on a resident bound reads as off, not as the number 0', () => {
    usePreferencesStore.setState({
      preferences: { sdkMaxResidentEngines: 0, sdkIdleTimeoutMs: -5 },
      overrides: [],
      loaded: true,
    });
    renderSection();

    expect(select('resident-max').value).toBe('0');
    expect(shown('resident-max')).toBe('끔 (개수 제한 없음)');
    expect(select('resident-idle').value).toBe('0');
    expect(shown('resident-idle')).toBe('끔 (쉬어도 닫지 않음)');
  });
});
