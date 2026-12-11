/**
 * HarnessOnboardingBanner Tests
 * [Source: Story BS-29 - Task 4, Story BS-33]
 */

import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HarnessOnboardingStatus, ProjectSettingsApiResponse } from '@hammoc/shared';

const { mockNavigate, listeners, mockSocket } = vi.hoisted(() => {
  const listeners: Record<string, (data: unknown) => void> = {};
  return {
    mockNavigate: vi.fn(),
    listeners,
    mockSocket: {
      on: vi.fn((event: string, cb: (data: unknown) => void) => { listeners[event] = cb; }),
      off: vi.fn(),
    },
  };
});

vi.mock('react-router-dom', async () => ({
  ...(await vi.importActual('react-router-dom')),
  useNavigate: () => mockNavigate,
}));
vi.mock('../../../services/socket', () => ({ getSocket: () => mockSocket }));
vi.mock('../../../services/api/harnessOnboardingApi', () => ({ fetchOnboardingStatus: vi.fn() }));
vi.mock('../../../services/api/projects', () => ({
  projectsApi: { getSettings: vi.fn(), updateSettings: vi.fn() },
}));
vi.mock('../../../utils/startSessionWithPrompt', () => ({
  startSessionWithPrompt: vi.fn(() => 'new-session-id'),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { HarnessOnboardingBanner } from '../HarnessOnboardingBanner';
import { fetchOnboardingStatus } from '../../../services/api/harnessOnboardingApi';
import { projectsApi } from '../../../services/api/projects';
import { startSessionWithPrompt } from '../../../utils/startSessionWithPrompt';
import { toast } from 'sonner';

const mockFetchStatus = vi.mocked(fetchOnboardingStatus);
const mockGetSettings = vi.mocked(projectsApi.getSettings);
const mockUpdateSettings = vi.mocked(projectsApi.updateSettings);

const PARTIAL: HarnessOnboardingStatus = {
  engine: 'claude', gitRepo: 'ok', gitignore: 'missing', rulesFile: 'missing', projectHooks: 'unknown', anyMissing: true,
};

function settings(extra: Partial<ProjectSettingsApiResponse> = {}): ProjectSettingsApiResponse {
  return { effectiveModel: '', effectivePermissionMode: 'default', _overrides: [], ...extra } as ProjectSettingsApiResponse;
}

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('HarnessOnboardingBanner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const k of Object.keys(listeners)) delete listeners[k];
    mockFetchStatus.mockResolvedValue(PARTIAL);
    mockGetSettings.mockResolvedValue(settings());
  });

  it('shows the missing axes only (unknown and ok are not listed)', async () => {
    render(<HarnessOnboardingBanner projectSlug="slug" />);

    expect(await screen.findByTestId('harness-onboarding-banner')).toBeInTheDocument();
    expect(mockFetchStatus).toHaveBeenCalledWith('slug', undefined);
    expect(screen.getByTestId('harness-onboarding-missing-gitignore')).toHaveTextContent('.gitignore 없음');
    expect(screen.getByTestId('harness-onboarding-missing-rulesFile')).toHaveTextContent('CLAUDE.md 없음');
    expect(screen.queryByTestId('harness-onboarding-missing-gitRepo')).not.toBeInTheDocument();
    expect(screen.queryByTestId('harness-onboarding-missing-projectHooks')).not.toBeInTheDocument();
  });

  it('a Codex hooks axis awaiting approval makes no chip — the Codex hook notice carries it (Story BS-40)', async () => {
    mockFetchStatus.mockResolvedValue({
      engine: 'codex', gitRepo: 'ok', gitignore: 'missing', rulesFile: 'ok', projectHooks: 'unapproved', anyMissing: true,
    });
    render(<HarnessOnboardingBanner projectSlug="slug" engine="codex" />);

    expect(await screen.findByTestId('harness-onboarding-missing-gitignore')).toBeInTheDocument();
    expect(screen.queryByTestId('harness-onboarding-missing-projectHooks')).not.toBeInTheDocument();
  });

  it('renders nothing when no axis is missing', async () => {
    mockFetchStatus.mockResolvedValue({
      engine: 'claude', gitRepo: 'ok', gitignore: 'ok', rulesFile: 'ok', projectHooks: 'unknown', anyMissing: false,
    });
    const { container } = render(<HarnessOnboardingBanner projectSlug="slug" />);
    await settle();

    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing when the project dismissed it', async () => {
    mockGetSettings.mockResolvedValue(settings({ harnessOnboardingDismissed: true }));
    const { container } = render(<HarnessOnboardingBanner projectSlug="slug" />);
    await settle();

    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing when the status fetch fails', async () => {
    mockFetchStatus.mockRejectedValue(new Error('boom'));
    const { container } = render(<HarnessOnboardingBanner projectSlug="slug" />);
    await settle();

    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing while the dismiss state is unknown (settings fetch failed)', async () => {
    mockGetSettings.mockRejectedValue(new Error('boom'));
    const { container } = render(<HarnessOnboardingBanner projectSlug="slug" />);
    await settle();

    expect(container).toBeEmptyDOMElement();
  });

  it('start launches a new session with %harness-onboarding and navigates to it', async () => {
    render(<HarnessOnboardingBanner projectSlug="slug" />);

    fireEvent.click(await screen.findByTestId('harness-onboarding-start'));

    expect(startSessionWithPrompt).toHaveBeenCalledWith({ projectSlug: 'slug', prompt: '%harness-onboarding', engine: undefined });
    expect(mockNavigate).toHaveBeenCalledWith('/project/slug/session/new-session-id');
  });

  it('an engine pick drives both the status check and the launch; codex names AGENTS.md', async () => {
    mockFetchStatus.mockResolvedValue({ ...PARTIAL, engine: 'codex' });
    render(<HarnessOnboardingBanner projectSlug="slug" engine="codex" />);

    expect(await screen.findByTestId('harness-onboarding-missing-rulesFile')).toHaveTextContent('AGENTS.md 없음');
    expect(mockFetchStatus).toHaveBeenCalledWith('slug', 'codex');

    fireEvent.click(screen.getByTestId('harness-onboarding-start'));
    expect(startSessionWithPrompt).toHaveBeenCalledWith({ projectSlug: 'slug', prompt: '%harness-onboarding', engine: 'codex' });
  });

  it('re-checks the status when the engine pick changes, without re-reading the dismiss state', async () => {
    const { rerender } = render(<HarnessOnboardingBanner projectSlug="slug" />);
    await screen.findByTestId('harness-onboarding-banner');

    mockFetchStatus.mockResolvedValue({ ...PARTIAL, engine: 'codex' });
    rerender(<HarnessOnboardingBanner projectSlug="slug" engine="codex" />);

    expect(await screen.findByText('AGENTS.md 없음')).toBeInTheDocument();
    expect(mockFetchStatus).toHaveBeenLastCalledWith('slug', 'codex');
    expect(mockGetSettings).toHaveBeenCalledTimes(1);
  });

  it('dismiss stores the flag, disables the button while saving, then hides', async () => {
    let resolveSave!: (v: ProjectSettingsApiResponse) => void;
    mockUpdateSettings.mockReturnValue(new Promise((r) => { resolveSave = r; }));
    render(<HarnessOnboardingBanner projectSlug="slug" />);

    const button = await screen.findByTestId('harness-onboarding-dismiss');
    fireEvent.click(button);

    expect(mockUpdateSettings).toHaveBeenCalledWith('slug', { harnessOnboardingDismissed: true });
    expect(button).toBeDisabled();

    await act(async () => resolveSave(settings({ harnessOnboardingDismissed: true })));
    await waitFor(() => expect(screen.queryByTestId('harness-onboarding-banner')).not.toBeInTheDocument());
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('a failed dismiss toasts and keeps the banner', async () => {
    mockUpdateSettings.mockRejectedValue(new Error('boom'));
    render(<HarnessOnboardingBanner projectSlug="slug" />);

    fireEvent.click(await screen.findByTestId('harness-onboarding-dismiss'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('설정을 저장하지 못했습니다. 다시 시도해 주세요.'));
    expect(screen.getByTestId('harness-onboarding-banner')).toBeInTheDocument();
    expect(screen.getByTestId('harness-onboarding-dismiss')).not.toBeDisabled();
  });

  it('hides when another tab dismisses it (settings-changed broadcast for this project only)', async () => {
    render(<HarnessOnboardingBanner projectSlug="slug" />);
    await screen.findByTestId('harness-onboarding-banner');

    act(() => {
      listeners['project:settings-changed']({ projectSlug: 'other', settings: settings({ harnessOnboardingDismissed: true }) });
    });
    expect(screen.getByTestId('harness-onboarding-banner')).toBeInTheDocument();

    act(() => {
      listeners['project:settings-changed']({ projectSlug: 'slug', settings: settings({ harnessOnboardingDismissed: true }) });
    });
    expect(screen.queryByTestId('harness-onboarding-banner')).not.toBeInTheDocument();
  });
});
