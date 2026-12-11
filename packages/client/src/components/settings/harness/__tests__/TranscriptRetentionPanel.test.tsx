/**
 * TranscriptRetentionPanel — how long Claude Code keeps chat transcripts
 * (`cleanupPeriodDays`). The API is mocked at its module seam; the PUT body is
 * the contract (`days`: number = set, null = back to the engine default), and a
 * shorter value must be confirmed before it is sent.
 */

import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TranscriptRetentionPanel } from '../TranscriptRetentionPanel';
import { ApiError } from '../../../../services/api/client';

const mockGet = vi.fn();
const mockUpdate = vi.fn();
vi.mock('../../../../services/api/harnessTranscriptRetentionApi', () => ({
  getTranscriptRetention: (...args: unknown[]) => mockGet(...args),
  updateTranscriptRetention: (...args: unknown[]) => mockUpdate(...args),
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const unset = { mtime: 'm1', userFileInvalid: false, overrides: [] };

describe('TranscriptRetentionPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the engine default when nothing is set, with no reset button', async () => {
    mockGet.mockResolvedValue(unset);
    render(<TranscriptRetentionPanel projectSlug="p" />);

    expect(await screen.findByTestId('transcript-retention-input')).toHaveValue(30);
    expect(screen.getByTestId('transcript-retention-save')).toBeDisabled();
    expect(screen.queryByTestId('transcript-retention-reset')).not.toBeInTheDocument();
  });

  it('saves a longer retention straight away, against the mtime it read', async () => {
    mockGet.mockResolvedValueOnce(unset).mockResolvedValue({ ...unset, userDays: 3650, mtime: 'm2' });
    mockUpdate.mockResolvedValue({ success: true, mtime: 'm2' });
    render(<TranscriptRetentionPanel projectSlug="p" />);

    fireEvent.click(await screen.findByTestId('transcript-retention-preset-3650'));
    fireEvent.click(screen.getByTestId('transcript-retention-save'));

    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith({ days: 3650, expectedMtime: 'm1' }, 'p'));
    expect(await screen.findByTestId('transcript-retention-reset')).toBeInTheDocument();
    expect(screen.queryByTestId('transcript-retention-shrink-confirm')).not.toBeInTheDocument();
  });

  // RU-15.1 v2 #3: a same-mtime external write is only caught by the content version.
  it('RU-15.1 v2 #3: saves against the content version it read too', async () => {
    mockGet.mockResolvedValueOnce({ ...unset, version: 'v1' }).mockResolvedValue({ ...unset, userDays: 3650, mtime: 'm2', version: 'v2' });
    mockUpdate.mockResolvedValue({ success: true, mtime: 'm2', version: 'v2' });
    render(<TranscriptRetentionPanel projectSlug="p" />);

    fireEvent.click(await screen.findByTestId('transcript-retention-preset-3650'));
    fireEvent.click(screen.getByTestId('transcript-retention-save'));

    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith({ days: 3650, expectedMtime: 'm1', expectedVersion: 'v1' }, 'p'));
  });

  it('asks before shortening — nothing is sent until it is confirmed', async () => {
    mockGet.mockResolvedValue({ ...unset, userDays: 3650 });
    mockUpdate.mockResolvedValue({ success: true, mtime: 'm2' });
    render(<TranscriptRetentionPanel projectSlug="p" />);

    fireEvent.change(await screen.findByTestId('transcript-retention-input'), { target: { value: '7' } });
    fireEvent.click(screen.getByTestId('transcript-retention-save'));
    expect(await screen.findByTestId('transcript-retention-shrink-confirm')).toBeInTheDocument();
    expect(mockUpdate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('transcript-retention-shrink-ok'));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith({ days: 7, expectedMtime: 'm1' }, 'p'));
  });

  it('clearing a longer setting is a shortening too (back to 30 days)', async () => {
    mockGet.mockResolvedValue({ ...unset, userDays: 3650 });
    mockUpdate.mockResolvedValue({ success: true, mtime: 'm2' });
    render(<TranscriptRetentionPanel projectSlug="p" />);

    fireEvent.click(await screen.findByTestId('transcript-retention-reset'));
    fireEvent.click(await screen.findByTestId('transcript-retention-shrink-ok'));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith({ days: null, expectedMtime: 'm1' }, 'p'));
  });

  it("points out this project's own values and locks editing of an unreadable file", async () => {
    mockGet.mockResolvedValue({
      ...unset,
      userFileInvalid: true,
      overrides: [{ target: 'project', days: 7 }],
    });
    render(<TranscriptRetentionPanel projectSlug="p" />);

    expect(await screen.findByTestId('transcript-retention-override-project')).toBeInTheDocument();
    expect(screen.getByTestId('transcript-retention-invalid-file')).toBeInTheDocument();
    expect(screen.getByTestId('transcript-retention-input')).toBeDisabled();
  });

  it('reloads and says so when the file changed elsewhere in the meantime', async () => {
    mockGet.mockResolvedValue(unset);
    mockUpdate.mockRejectedValue(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale'));
    render(<TranscriptRetentionPanel projectSlug="p" />);

    fireEvent.click(await screen.findByTestId('transcript-retention-preset-365'));
    fireEvent.click(screen.getByTestId('transcript-retention-save'));

    expect(await screen.findByTestId('transcript-retention-stale')).toBeInTheDocument();
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(2));
  });
});
