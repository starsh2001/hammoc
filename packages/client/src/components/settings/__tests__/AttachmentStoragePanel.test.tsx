// @vitest-environment jsdom
/**
 * Story BS-22: AttachmentStoragePanel — unconditional no-cleanup notice, list +
 * totals, default size-desc sort, empty vs error state split
 * (DIRECTORY_NOT_FOUND is the normal empty state), selected deletion through
 * the danger modal with both warnings, partial-failure isolation, and
 * post-delete refresh + selection reset.
 */

import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ApiError } from '../../../services/api/client';

const listDirectory = vi.fn();
const deleteEntry = vi.fn();
vi.mock('../../../services/api/fileSystem', () => ({
  fileSystemApi: {
    listDirectory: (...args: unknown[]) => listDirectory(...args),
    deleteEntry: (...args: unknown[]) => deleteEntry(...args),
    getDownloadUrl: (slug: string, path: string) => `/api/projects/${slug}/fs/raw?path=${path}&download=true`,
  },
}));

const openProjectFile = vi.fn();
vi.mock('../../../utils/fileOpenUtils', () => ({
  openProjectFile: (...args: unknown[]) => openProjectFile(...args),
}));

vi.mock('../../../stores/projectStore', () => ({
  useProjectStore: (selector: (s: unknown) => unknown) =>
    selector({ projects: [{ projectSlug: 'slug', originalPath: '/proj/root' }] }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: unknown) => (typeof opts === 'string' ? opts : key) }),
}));

import { AttachmentStoragePanel } from '../AttachmentStoragePanel';

// Sizes deliberately anti-correlate with names so size-desc and name-asc
// produce opposite orders and the sort toggle test can tell them apart.
const ENTRIES = [
  { name: 'aaa-small.md', type: 'file', size: 100, modifiedAt: '2026-09-01T00:00:00Z' },
  { name: 'zzz-big.txt', type: 'file', size: 5000, modifiedAt: '2026-08-01T00:00:00Z' },
  { name: 'mmm-mid.py', type: 'file', size: 2000, modifiedAt: '2026-09-10T00:00:00Z' },
];

beforeEach(() => {
  vi.clearAllMocks();
  listDirectory.mockResolvedValue({ path: '.hammoc/uploads', entries: ENTRIES });
  deleteEntry.mockResolvedValue({ success: true });
});

async function renderPanel() {
  render(<AttachmentStoragePanel projectSlug="slug" />);
  await waitFor(() => expect(listDirectory).toHaveBeenCalled());
}

describe('AttachmentStoragePanel', () => {
  it('renders the list with count + total size, sorted by size descending by default (AC7/AC9)', async () => {
    await renderPanel();
    const items = await screen.findAllByTestId('attachment-storage-item');
    expect(items.map((el) => el.textContent)).toEqual([
      expect.stringContaining('zzz-big.txt'),
      expect.stringContaining('mmm-mid.py'),
      expect.stringContaining('aaa-small.md'),
    ]);
    expect(screen.getByTestId('attachment-storage-summary')).toBeInTheDocument();
    expect(listDirectory).toHaveBeenCalledWith('slug', '.hammoc/uploads');
  });

  it('re-sorts by name when the name toggle is pressed (AC9)', async () => {
    await renderPanel();
    fireEvent.click(screen.getByTestId('attachment-storage-sort-name'));
    const items = screen.getAllByTestId('attachment-storage-item');
    expect(items.map((el) => el.textContent)).toEqual([
      expect.stringContaining('aaa-small.md'),
      expect.stringContaining('mmm-mid.py'),
      expect.stringContaining('zzz-big.txt'),
    ]);
  });

  it('treats DIRECTORY_NOT_FOUND as the empty state, not an error (AC8)', async () => {
    listDirectory.mockRejectedValue(new ApiError(404, 'DIRECTORY_NOT_FOUND', 'not found'));
    await renderPanel();
    expect(await screen.findByTestId('attachment-storage-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('attachment-storage-error')).not.toBeInTheDocument();
  });

  it('surfaces other failures as a readable error state (AC11)', async () => {
    listDirectory.mockRejectedValue(new ApiError(403, 'PATH_TRAVERSAL', 'denied'));
    await renderPanel();
    const error = await screen.findByTestId('attachment-storage-error');
    expect(error).toHaveTextContent('denied');
    expect(screen.queryByTestId('attachment-storage-empty')).not.toBeInTheDocument();
  });

  // RU-13.2 v2 #37: the head's count/total is a fact about a list that was
  // actually read — a failed or not-yet-finished read must not show "0 files".
  it('hides the summary head on a failed read but keeps the refresh button (AC7/AC11)', async () => {
    listDirectory.mockRejectedValue(new ApiError(500, 'UNKNOWN_ERROR', 'boom'));
    await renderPanel();
    await screen.findByTestId('attachment-storage-error');
    expect(screen.queryByTestId('attachment-storage-summary')).not.toBeInTheDocument();
    expect(screen.getByTestId('attachment-storage-refresh')).toBeInTheDocument();
  });

  it('still shows the "0 files" head for a missing uploads folder (AC8)', async () => {
    listDirectory.mockRejectedValue(new ApiError(404, 'DIRECTORY_NOT_FOUND', 'not found'));
    await renderPanel();
    await screen.findByTestId('attachment-storage-empty');
    expect(screen.getByTestId('attachment-storage-summary')).toBeInTheDocument();
  });

  it('brings the summary head back when a refresh after an error succeeds, and hides it while that refresh is in flight', async () => {
    listDirectory.mockRejectedValueOnce(new ApiError(500, 'UNKNOWN_ERROR', 'boom'));
    await renderPanel();
    await screen.findByTestId('attachment-storage-error');

    let resolveRefresh!: (v: unknown) => void;
    listDirectory.mockReturnValueOnce(new Promise((r) => { resolveRefresh = r; }));
    fireEvent.click(screen.getByTestId('attachment-storage-refresh'));
    await waitFor(() => expect(listDirectory).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('attachment-storage-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId('attachment-storage-summary')).not.toBeInTheDocument();

    resolveRefresh({ path: '.hammoc/uploads', entries: ENTRIES });
    expect(await screen.findByTestId('attachment-storage-summary')).toBeInTheDocument();
    expect(screen.getAllByTestId('attachment-storage-item')).toHaveLength(3);
  });

  it('shows no summary head before the first read finishes', async () => {
    listDirectory.mockReturnValue(new Promise(() => {}));
    await renderPanel();
    expect(screen.queryByTestId('attachment-storage-summary')).not.toBeInTheDocument();
    expect(screen.getByTestId('attachment-storage-refresh')).toBeInTheDocument();
  });

  it('keeps the previous summary head while a refresh after a successful read is in flight', async () => {
    await renderPanel();
    await screen.findAllByTestId('attachment-storage-item');
    listDirectory.mockReturnValue(new Promise(() => {}));
    fireEvent.click(screen.getByTestId('attachment-storage-refresh'));
    await waitFor(() => expect(listDirectory).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('attachment-storage-summary')).toBeInTheDocument();
  });

  it('keeps the no-cleanup notice rendered in every state, including error (AC6)', async () => {
    listDirectory.mockRejectedValue(new ApiError(500, 'UNKNOWN_ERROR', 'boom'));
    await renderPanel();
    await screen.findByTestId('attachment-storage-error');
    expect(screen.getByTestId('attachment-storage-no-cleanup-note')).toBeInTheDocument();
  });

  it('deletes the selection through the danger modal (both warnings shown), then reloads and clears selection (AC12–15, AC17)', async () => {
    await renderPanel();
    fireEvent.click(screen.getByTestId('attachment-storage-select-all'));
    fireEvent.click(screen.getByTestId('attachment-storage-delete-selected'));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByTestId('attachment-storage-confirm-warnings')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'attachmentStorage.deleteSelected' }));

    await waitFor(() => expect(deleteEntry).toHaveBeenCalledTimes(3));
    expect(deleteEntry).toHaveBeenCalledWith('slug', '.hammoc/uploads/zzz-big.txt');
    expect(deleteEntry).toHaveBeenCalledWith('slug', '.hammoc/uploads/mmm-mid.py');
    expect(deleteEntry).toHaveBeenCalledWith('slug', '.hammoc/uploads/aaa-small.md');
    // Post-delete refresh (initial load + reload) and selection reset.
    await waitFor(() => expect(listDirectory).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('attachment-storage-selected-summary')).not.toBeInTheDocument();
    expect(screen.queryByTestId('attachment-storage-delete-failures')).not.toBeInTheDocument();
  });

  it('isolates partial failures — survivors are deleted and failed names stay on screen (AC16)', async () => {
    deleteEntry.mockImplementation((_slug: string, path: string) =>
      path.endsWith('mmm-mid.py') ? Promise.reject(new Error('EBUSY')) : Promise.resolve({ success: true }),
    );
    await renderPanel();
    fireEvent.click(screen.getByTestId('attachment-storage-select-all'));
    fireEvent.click(screen.getByTestId('attachment-storage-delete-selected'));
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'attachmentStorage.deleteSelected' }),
    );

    await waitFor(() => expect(deleteEntry).toHaveBeenCalledTimes(3));
    const failures = await screen.findByTestId('attachment-storage-delete-failures');
    expect(failures).toBeInTheDocument();
    // The failed file does not cancel the others — all three deletes were attempted.
    expect(deleteEntry).toHaveBeenCalledWith('slug', '.hammoc/uploads/zzz-big.txt');
    expect(deleteEntry).toHaveBeenCalledWith('slug', '.hammoc/uploads/aaa-small.md');
  });

  it('opens an item via the shared viewer routing (AC18)', async () => {
    await renderPanel();
    fireEvent.click(screen.getByTestId('attachment-storage-open-zzz-big.txt'));
    expect(openProjectFile).toHaveBeenCalledWith('slug', '.hammoc/uploads/zzz-big.txt', '/proj/root');
  });

  it('links downloads to the existing raw-download URL (AC19)', async () => {
    await renderPanel();
    const link = screen.getByTestId('attachment-storage-download-zzz-big.txt');
    expect(link).toHaveAttribute('href', expect.stringContaining('download=true'));
    expect(link).toHaveAttribute('download');
  });
});
