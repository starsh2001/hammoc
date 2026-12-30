/**
 * Story BS-53: the restart / update asks how to apply first — when the running work is done,
 * now (asking the running conversations to stop), or at once (the old immediate restart).
 * While a plan runs, the buttons lock and the plan shows in place.
 *
 * i18n is forced to Korean in the test environment.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AdvancedSettingsSection } from '../AdvancedSettingsSection';
import { usePreferencesStore } from '../../../stores/preferencesStore';
import { useSessionStore } from '../../../stores/sessionStore';
import { useSafeRestartStore } from '../../../stores/safeRestartStore';

const mockGet = vi.fn();
const mockPost = vi.fn();
vi.mock('../../../services/api/client', () => ({
  api: { get: (...args: unknown[]) => mockGet(...args), post: (...args: unknown[]) => mockPost(...args) },
}));
const safeApi = vi.hoisted(() => ({
  getStatus: vi.fn(),
  activity: vi.fn(),
  start: vi.fn(),
  cancel: vi.fn(),
  restartNow: vi.fn(),
  stopTurn: vi.fn(),
}));
vi.mock('../../../services/api/safeRestart', () => ({ safeRestartApi: safeApi }));
vi.mock('../../../services/api/preferences', () => ({
  preferencesApi: {
    getSystemPromptTemplate: vi.fn().mockResolvedValue({ sections: { common: '', sdk: '' }, variables: [] }),
    getCodexInstructions: vi.fn().mockResolvedValue({ sections: { identity: '', bmad: '' }, variables: [] }),
    update: vi.fn().mockResolvedValue({}),
    get: vi.fn().mockResolvedValue({}),
  },
}));
vi.mock('../../../services/api/projects', () => ({
  projectsApi: {
    getSystemPrompt: vi.fn().mockResolvedValue({ sections: { common: '', engineSpecific: '' }, resolved: '', variables: [] }),
    getCodexInstructions: vi.fn().mockResolvedValue({ isBmadProject: false, assembled: '', resolved: '', variables: [] }),
  },
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

function renderSection() {
  return render(<MemoryRouter><AdvancedSettingsSection /></MemoryRouter>);
}

describe('AdvancedSettingsSection — safe restart chooser (Story BS-53)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: true });
    useSessionStore.setState({ currentProjectSlug: null });
    useSafeRestartStore.setState({ status: null });
    safeApi.start.mockImplementation(async (body: { mode: string }) => ({
      phase: 'waiting', kind: 'rebuild', mode: body.mode, conversations: [], runners: [], jobs: [], heldQueueItems: 0,
    }));
  });

  it('the rebuild asks how to apply, and a safe choice starts a plan instead of restarting', async () => {
    mockGet.mockResolvedValue({ isDevMode: true, isDebugMode: false, version: '2.0.1' });
    renderSection();
    fireEvent.click(await screen.findByText('서버 재빌드 & 재시작'));
    expect(screen.getByTestId('safe-restart-chooser')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('safe-restart-choose-now'));
    await waitFor(() => expect(safeApi.start).toHaveBeenCalledWith({ kind: 'rebuild', mode: 'now', debugMode: false }));
    expect(mockPost).not.toHaveBeenCalled();
    // The plan shows in place and the button locks.
    await waitFor(() => expect(screen.getByTestId('safe-restart-banner')).toBeInTheDocument());
    expect(screen.getByText('서버 재빌드 & 재시작').closest('button')).toBeDisabled();
  });

  it('"immediately" is the old restart, behind a confirm that says what it cuts', async () => {
    mockGet.mockResolvedValue({ isDevMode: true, isDebugMode: false, version: '2.0.1' });
    mockPost.mockResolvedValue({});
    safeApi.activity.mockResolvedValue({ conversations: 2, runners: 1 });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderSection();
    fireEvent.click(await screen.findByText('서버 재빌드 & 재시작'));
    fireEvent.click(screen.getByTestId('safe-restart-choose-immediate'));
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/server/restart', { debugMode: false }));
    expect(confirm.mock.calls[0][0]).toContain('대화 2개와 러너 1개');
    expect(safeApi.start).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it('names the background work an immediate restart would cut (ISSUE-197)', async () => {
    mockGet.mockResolvedValue({ isDevMode: true, isDebugMode: false, version: '2.0.1' });
    safeApi.activity.mockResolvedValue({ conversations: 0, runners: 0, jobs: ['backup'] });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderSection();
    fireEvent.click(await screen.findByText('서버 재빌드 & 재시작'));
    fireEvent.click(screen.getByTestId('safe-restart-choose-immediate'));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(confirm.mock.calls[0][0]).toContain('진행 중인 백업도 끊겨요');
    expect(mockPost).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it('nothing running: the confirm has no count; a declined confirm restarts nothing', async () => {
    mockGet.mockResolvedValue({ isDevMode: true, isDebugMode: false, version: '2.0.1' });
    safeApi.activity.mockResolvedValue({ conversations: 0, runners: 0 });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderSection();
    fireEvent.click(await screen.findByText('서버 재빌드 & 재시작'));
    fireEvent.click(screen.getByTestId('safe-restart-choose-immediate'));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(confirm.mock.calls[0][0]).not.toContain('끊겨요');
    expect(mockPost).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it('an immediate update sends the version the check showed', async () => {
    mockGet.mockImplementation(async (url: string) => (url === '/server/info'
      ? { isDevMode: false, isDebugMode: false, version: '2.0.1' }
      : { currentVersion: '2.0.1', latestVersion: '2.0.2', updateAvailable: true }));
    mockPost.mockResolvedValue({});
    safeApi.activity.mockRejectedValue(new Error('offline'));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderSection();
    fireEvent.click(await screen.findByText('업데이트 확인'));
    fireEvent.click(await screen.findByRole('button', { name: /2\.0\.2/ }));
    fireEvent.click(screen.getByTestId('safe-restart-choose-immediate'));
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/server/update', { version: '2.0.2' }));
    confirm.mockRestore();
  });

  it('the update applies the version the check showed', async () => {
    mockGet.mockImplementation(async (url: string) => (url === '/server/info'
      ? { isDevMode: false, isDebugMode: false, version: '2.0.1' }
      : { currentVersion: '2.0.1', latestVersion: '2.0.2', updateAvailable: true }));
    renderSection();
    fireEvent.click(await screen.findByText('업데이트 확인'));
    fireEvent.click(await screen.findByRole('button', { name: /2\.0\.2/ }));
    fireEvent.click(screen.getByTestId('safe-restart-choose-when-idle'));
    await waitFor(() => expect(safeApi.start).toHaveBeenCalledWith({ kind: 'update', mode: 'when-idle', version: '2.0.2' }));
  });
});
