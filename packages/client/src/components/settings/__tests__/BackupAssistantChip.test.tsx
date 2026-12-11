/**
 * Story BS-39 (AC1–3), handed to Hami (2026-10-23): the "Let Hami set up backup" chip opens
 * Hami's residence (creating it on first use), dispatches `%backup-setup` there before
 * navigating, and says where to look when the assistant or its backup tools are off.
 */

import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ProjectInfo } from '@hammoc/shared';

const { mockNavigate, mockOpen, mockGetSettings, mockOpenHami, mockToastError } = vi.hoisted(() => ({
  mockNavigate: vi.fn(),
  mockOpen: vi.fn(),
  mockGetSettings: vi.fn(),
  mockOpenHami: vi.fn(),
  mockToastError: vi.fn(),
}));

vi.mock('react-router-dom', async () => ({
  ...(await vi.importActual('react-router-dom')),
  useNavigate: () => mockNavigate,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
  }),
}));
vi.mock('sonner', () => ({ toast: { error: mockToastError } }));
vi.mock('../../../utils/startSessionWithPrompt', () => ({
  startSessionWithPrompt: vi.fn(() => 'new-session-id'),
}));
vi.mock('../../../services/api/projects', () => ({ projectsApi: { getSettings: mockGetSettings } }));
vi.mock('../../../services/api/representative', () => ({ representativeApi: { open: mockOpen } }));
vi.mock('../../../hooks/useOpenHami', () => ({ useOpenHami: () => ({ open: mockOpenHami, opening: false }) }));
vi.mock('../../../hooks/useRepresentativeName', () => ({ useRepresentativeName: () => 'Hami' }));

import { BackupAssistantChip } from '../BackupAssistantChip';
import { useProjectStore } from '../../../stores/projectStore';
import { usePreferencesStore } from '../../../stores/preferencesStore';
import { startSessionWithPrompt } from '../../../utils/startSessionWithPrompt';

const residence = { originalPath: '/home/me/.hammoc/representative', projectSlug: 'res', isRepresentativeResidence: true } as ProjectInfo;
const bundles = (list: string[]) => ({ effectiveHammocTools: { preset: 'all', bundles: list, allowIrreversible: false, source: 'project' } });

describe('BackupAssistantChip', () => {
  const fetchProjects = vi.fn(async () => {});

  beforeEach(() => {
    vi.clearAllMocks();
    mockOpen.mockResolvedValue({ projectSlug: 'res', projectPath: residence.originalPath, latestSessionId: null, created: false });
    mockGetSettings.mockResolvedValue(bundles(['backup']));
    useProjectStore.setState({ projects: [residence], fetchProjects });
    usePreferencesStore.setState({ preferences: {} });
  });

  it('hands the setup to Hami — the residence gets %backup-setup, then the screen follows', async () => {
    render(<BackupAssistantChip />);
    expect(screen.getByText('backup.assistant.title:{"name":"Hami"}')).toBeInTheDocument();
    expect(screen.getByText('backup.assistant.subtitle')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('backup-assistant-chip'));
    await waitFor(() => expect(startSessionWithPrompt).toHaveBeenCalledWith({ projectSlug: 'res', prompt: '%backup-setup' }));
    expect(mockNavigate).toHaveBeenCalledWith('/project/res/session/new-session-id');
    expect(fetchProjects).not.toHaveBeenCalled();
  });

  it('a residence that just came into being is in the project list before the send', async () => {
    mockOpen.mockResolvedValue({ projectSlug: 'res', projectPath: residence.originalPath, latestSessionId: null, created: true });
    useProjectStore.setState({ projects: [] });
    render(<BackupAssistantChip />);
    fireEvent.click(screen.getByTestId('backup-assistant-chip'));
    await waitFor(() => expect(startSessionWithPrompt).toHaveBeenCalled());
    expect(fetchProjects.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(startSessionWithPrompt).mock.invocationCallOrder[0]);
  });

  it('Story 61.2: with Hami\'s backup bundle off, says so and offers Hami\'s screen instead of opening the conversation', async () => {
    mockGetSettings.mockResolvedValue(bundles([]));
    render(<BackupAssistantChip />);
    fireEvent.click(screen.getByTestId('backup-assistant-chip'));
    expect(await screen.findByTestId('backup-assistant-tools-off')).toHaveTextContent('backup.assistant.toolsOff:{"name":"Hami"}');
    expect(startSessionWithPrompt).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('backup.assistant.toolsOffLink:{"name":"Hami"}'));
    expect(mockOpenHami).toHaveBeenCalled();
  });

  it('a second tap while starting opens no second conversation', async () => {
    let release!: (value: unknown) => void;
    mockOpen.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    render(<BackupAssistantChip />);
    const chip = screen.getByTestId('backup-assistant-chip');
    fireEvent.click(chip);
    expect(chip).toBeDisabled();
    fireEvent.click(chip);
    expect(mockOpen).toHaveBeenCalledTimes(1);
    release({ projectSlug: 'res', projectPath: residence.originalPath, latestSessionId: null, created: false });
    await waitFor(() => expect(startSessionWithPrompt).toHaveBeenCalledTimes(1));
    expect(mockNavigate).toHaveBeenCalledTimes(1);
  });

  it('with the assistant off, the chip is disabled, says why and links to Global Settings', () => {
    usePreferencesStore.setState({ preferences: { assistantEnabled: false } });
    render(<BackupAssistantChip />);
    const chip = screen.getByTestId('backup-assistant-chip');
    expect(chip).toBeDisabled();
    expect(chip).toHaveTextContent('backup.assistant.hamiOff:{"name":"Hami"}');
    fireEvent.click(chip);
    expect(mockOpen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('backup-assistant-hami-off'));
    expect(mockNavigate).toHaveBeenCalledWith('/settings/global');
  });

  it('when Hami cannot be opened, says so and opens nothing', async () => {
    mockOpen.mockRejectedValue(new Error('down'));
    render(<BackupAssistantChip />);
    fireEvent.click(screen.getByTestId('backup-assistant-chip'));
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('common:hami.openFailed:{"name":"Hami"}'));
    expect(startSessionWithPrompt).not.toHaveBeenCalled();
    expect(screen.getByTestId('backup-assistant-chip')).not.toBeDisabled();
  });
});
