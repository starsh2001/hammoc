/**
 * The file read endpoint takes its large-file threshold from the user's setting
 * (largeFileThresholdMb) on every request, and `full=1` asks for the whole text.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

const readPreferences = vi.fn();
const readFile = vi.fn();

vi.mock('../../services/preferencesService.js', () => ({
  preferencesService: { readPreferences: () => readPreferences() },
}));
vi.mock('../../services/projectService.js', () => ({
  projectService: { resolveOriginalPath: vi.fn(async () => '/root') },
}));
vi.mock('../../services/fileSystemService.js', () => ({
  fileSystemService: { readFile: (...args: unknown[]) => readFile(...args) },
}));

const { fileSystemController } = await import('../fileSystemController.js');

function call(query: Record<string, string>) {
  const req = { params: { projectSlug: 'p' }, query, t: (k: string) => k } as unknown as Request;
  const res = { json: vi.fn(), status: vi.fn() } as unknown as Response;
  (res.status as ReturnType<typeof vi.fn>).mockReturnValue(res);
  return fileSystemController.readFile(req, res).then(() => res);
}

describe('fileSystemController.readFile — large-file threshold setting', () => {
  beforeEach(() => {
    readPreferences.mockReset();
    readFile.mockReset();
    readFile.mockResolvedValue({ content: '', isBinary: false, isLarge: false, size: 0, mimeType: 'text/plain', mtime: '' });
  });

  it('uses the default 5 MB when the setting is absent', async () => {
    readPreferences.mockResolvedValue({});
    await call({ path: 'a.txt' });
    expect(readFile).toHaveBeenCalledWith('/root', 'a.txt', { largeAtBytes: 5 * 1024 * 1024, full: false });
  });

  it('follows the setting, 0 turns the prompt off, and full=1 asks for the whole text', async () => {
    readPreferences.mockResolvedValue({ largeFileThresholdMb: 20 });
    await call({ path: 'a.txt', full: '1' });
    expect(readFile).toHaveBeenLastCalledWith('/root', 'a.txt', { largeAtBytes: 20 * 1024 * 1024, full: true });

    readPreferences.mockResolvedValue({ largeFileThresholdMb: 0 });
    await call({ path: 'a.txt' });
    expect(readFile).toHaveBeenLastCalledWith('/root', 'a.txt', { largeAtBytes: 0, full: false });
  });
});
