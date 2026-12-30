/**
 * ISSUE-196: Codex image cleanup card — check, confirm-to-start, progress and result.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { CodexImageCleanupPreview, CodexImageCleanupState } from '@hammoc/shared';
import i18n from '../../../i18n';
import { CodexImageCleanupCard } from '../CodexImageCleanupCard';

const mockGet = vi.fn();
const mockPost = vi.fn();
vi.mock('../../../services/api/client', () => ({
  api: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
  },
}));

function state(over: Partial<CodexImageCleanupState> = {}): CodexImageCleanupState {
  return {
    status: 'idle',
    idleDays: 1,
    total: 0,
    done: 0,
    changed: 0,
    bytesBefore: 0,
    bytesAfter: 0,
    imagesRemoved: 0,
    generatedStripped: 0,
    imageCopyBytesFreed: 0,
    historyIndexBytesFreed: 0,
    skippedChanged: 0,
    errors: [],
    ...over,
  };
}

function preview(over: Partial<CodexImageCleanupPreview> = {}): CodexImageCleanupPreview {
  return {
    idleDays: 1,
    candidates: 3,
    candidateBytes: 3 * 1024 ** 3,
    totalRecords: 10,
    totalBytes: 5 * 1024 ** 3,
    skipped: { recent: 2 },
    backupRunning: false,
    lastBackupAt: '2026-12-27T10:00:00.000Z',
    ...over,
  };
}

function routeGet(previewValue: CodexImageCleanupPreview, states: CodexImageCleanupState[]) {
  let i = 0;
  mockGet.mockImplementation((url: string) => {
    if (url.startsWith('/codex/image-cleanup/preview')) return Promise.resolve(previewValue);
    const s = states[Math.min(i, states.length - 1)];
    i += 1;
    return Promise.resolve(s);
  });
}

describe('CodexImageCleanupCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('checks with the chosen idle days and starts only after confirming', async () => {
    routeGet(preview(), [state()]);
    mockPost.mockResolvedValue(state({ status: 'completed', changed: 3, bytesBefore: 3000, bytesAfter: 1000 }));
    render(<CodexImageCleanupCard />);

    fireEvent.change(screen.getByTestId('codex-image-cleanup-idle'), { target: { value: '7' } });
    fireEvent.click(screen.getByTestId('codex-image-cleanup-check'));

    await waitFor(() => expect(screen.getByTestId('codex-image-cleanup-preview')).toBeInTheDocument());
    expect(mockGet).toHaveBeenCalledWith('/codex/image-cleanup/preview?idleDays=7');
    expect(screen.queryByTestId('codex-image-cleanup-no-backup')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('codex-image-cleanup-start'));
    expect(mockPost).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('settings:codexImageCleanup.confirmButton') }));

    await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/codex/image-cleanup', { idleDays: 7 }));
    await waitFor(() => expect(screen.getByTestId('codex-image-cleanup-result')).toBeInTheDocument());
  });

  it('warns when there was never a backup and hides start when blocked', async () => {
    routeGet(
      preview({ lastBackupAt: undefined, blocked: { code: 'backup-running' }, backupRunning: true }),
      [state()],
    );
    render(<CodexImageCleanupCard />);

    fireEvent.click(screen.getByTestId('codex-image-cleanup-check'));
    await waitFor(() => expect(screen.getByTestId('codex-image-cleanup-preview')).toBeInTheDocument());
    expect(screen.getByTestId('codex-image-cleanup-no-backup')).toBeInTheDocument();
    expect(screen.getByTestId('codex-image-cleanup-blocked')).toBeInTheDocument();
    expect(screen.queryByTestId('codex-image-cleanup-start')).not.toBeInTheDocument();
  });

  it('shows progress for a running round and stops it on request', async () => {
    routeGet(preview(), [state({ status: 'running', total: 5, done: 2 })]);
    mockPost.mockResolvedValue(state({ status: 'cancelled', changed: 2 }));
    render(<CodexImageCleanupCard />);

    await waitFor(() => expect(screen.getByTestId('codex-image-cleanup-progress')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('codex-image-cleanup-cancel'));

    await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/codex/image-cleanup/cancel'));
    await waitFor(() => expect(screen.getByTestId('codex-image-cleanup-result')).toBeInTheDocument());
    expect(screen.queryByTestId('codex-image-cleanup-progress')).not.toBeInTheDocument();
  });

  it('says when the round is shrinking the Codex history index', async () => {
    routeGet(preview(), [state({ status: 'running', phase: 'index', total: 5, done: 5 })]);
    render(<CodexImageCleanupCard />);
    const progress = await screen.findByTestId('codex-image-cleanup-progress');
    expect(progress.textContent).toBe(i18n.t('settings:codexImageCleanup.progressIndex', { freed: '0 B' }) + i18n.t('settings:codexImageCleanup.cancel'));
  });

  it('reports an index rewrite left for a later round, and index-only space given back', async () => {
    routeGet(preview(), [state({ status: 'completed', changed: 0, historyIndexBytesFreed: 2048, historyIndexDeferred: true })]);
    render(<CodexImageCleanupCard />);
    await waitFor(() => expect(screen.getByTestId('codex-image-cleanup-index-deferred')).toBeInTheDocument());
    expect(screen.getByTestId('codex-image-cleanup-breakdown')).toBeInTheDocument();
  });
});
