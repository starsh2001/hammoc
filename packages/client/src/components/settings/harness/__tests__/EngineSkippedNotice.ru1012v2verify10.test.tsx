/**
 * RU-10.1.2 v2 verify10 #18: a file the engine skips (comments / trailing commas) is
 * listed with "Rewrite in the engine's format" — confirmed first, sent with the
 * version the panel read, and the panel reloads after. The transcript retention
 * panel shows it in place of the "fix the file by hand" warning.
 */

import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HarnessEngineSkippedFile } from '@hammoc/shared';
import { EngineSkippedNotice } from '../EngineSkippedNotice';
import { TranscriptRetentionPanel } from '../TranscriptRetentionPanel';

const mockNormalize = vi.fn();
vi.mock('../../../../services/api/harnessEngineJsonApi', () => ({
  normalizeEngineJson: (...args: unknown[]) => mockNormalize(...args),
}));

const mockGet = vi.fn();
vi.mock('../../../../services/api/harnessTranscriptRetentionApi', () => ({
  getTranscriptRetention: (...args: unknown[]) => mockGet(...args),
  updateTranscriptRetention: vi.fn(),
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const skipped: HarnessEngineSkippedFile = {
  target: 'project-mcp',
  projectSlug: 'p',
  absoluteFile: '/work/p/.mcp.json',
  mtime: 'm1',
  version: 'v1',
};

describe('EngineSkippedNotice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders nothing when no file is skipped', () => {
    const { container } = render(<EngineSkippedNotice files={[]} onNormalized={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('rewrites a skipped file only after the confirmation, with the version it listed, then reloads', async () => {
    mockNormalize.mockResolvedValue({ success: true, changed: true, mtime: 'm2', version: 'v2' });
    const onNormalized = vi.fn();
    render(<EngineSkippedNotice files={[skipped]} onNormalized={onNormalized} />);

    expect(screen.getByText('/work/p/.mcp.json')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('engine-skipped-normalize'));
    expect(mockNormalize).not.toHaveBeenCalled();

    const label = screen.getByTestId('engine-skipped-normalize').textContent!;
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: label }));
    await waitFor(() => expect(mockNormalize).toHaveBeenCalledWith({ target: 'project-mcp', projectSlug: 'p', expectedVersion: 'v1' }));
    await waitFor(() => expect(onNormalized).toHaveBeenCalled());
  });

  it('the retention panel offers the rewrite for a skipped user file instead of the "fix it by hand" warning', async () => {
    mockGet.mockResolvedValue({
      mtime: 'm1',
      userFileInvalid: true,
      overrides: [],
      engineSkipped: [{ target: 'user-settings', absoluteFile: '/home/u/.claude/settings.json', mtime: 'm1', version: 'v1' }],
    });
    render(<TranscriptRetentionPanel projectSlug="p" />);
    expect(await screen.findByTestId('engine-skipped-notice')).toBeInTheDocument();
    expect(screen.queryByTestId('transcript-retention-invalid-file')).not.toBeInTheDocument();
  });
});
