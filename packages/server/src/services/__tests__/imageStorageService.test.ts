import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';
import crypto from 'crypto';

// Mock dependencies
vi.mock('fs/promises');
vi.mock('fs', () => ({
  existsSync: vi.fn(),
  createReadStream: vi.fn(),
}));
vi.mock('../sessionService.js', () => ({
  sessionService: {
    getProjectDir: vi.fn((slug: string) => `/mock/projects/${slug}`),
  },
}));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

const mockToFile = vi.fn().mockResolvedValue({});
const mockResize = vi.fn().mockReturnValue({ toFile: mockToFile });
vi.mock('sharp', () => ({
  default: vi.fn().mockImplementation(() => ({
    resize: mockResize,
  })),
}));

import { imageStorageService } from '../imageStorageService.js';

const mockFs = vi.mocked(fs);
const _mockExistsSync = vi.mocked(existsSync);

// Helper: compute expected hash for a given base64 string
function expectedHash(data: string): string {
  return crypto.createHash('sha256').update(data).digest('hex').substring(0, 16);
}

describe('imageStorageService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('storeImages', () => {
    it('stores images and returns correct ImageRef with thumbnailUrl', async () => {
      mockFs.mkdir.mockResolvedValue(undefined);
      // Original file does not exist, thumbnail does not exist
      mockFs.access.mockRejectedValue(new Error('ENOENT'));
      mockFs.writeFile.mockResolvedValue();
      mockToFile.mockResolvedValue({});

      const images = [
        { mimeType: 'image/png', data: 'aGVsbG8=', name: 'test.png' },
      ];

      const result = await imageStorageService.storeImages('proj1', 'sess1', images);

      expect(result).toHaveLength(1);
      const hash = expectedHash('aGVsbG8=');
      expect(result[0].url).toBe(`/api/projects/proj1/sessions/sess1/images/${hash}.png`);
      expect(result[0].thumbnailUrl).toBe(`/api/projects/proj1/sessions/sess1/images/${hash}_thumb.png`);
      expect(result[0].mimeType).toBe('image/png');
      expect(result[0].name).toBe('test.png');
      // Original write + thumbnail via sharp
      expect(mockFs.writeFile).toHaveBeenCalledOnce();
      expect(mockToFile).toHaveBeenCalledOnce();
    });

    it('skips thumbnail write when thumbnail already exists', async () => {
      mockFs.mkdir.mockResolvedValue(undefined);
      // Original: not exists (ENOENT), Thumbnail: exists (resolves)
      mockFs.access
        .mockRejectedValueOnce(new Error('ENOENT'))
        .mockResolvedValueOnce(undefined);
      mockFs.writeFile.mockResolvedValue();

      const images = [
        { mimeType: 'image/png', data: 'aGVsbG8=', name: 'test.png' },
      ];

      const result = await imageStorageService.storeImages('proj1', 'sess1', images);

      expect(result).toHaveLength(1);
      const hash = expectedHash('aGVsbG8=');
      expect(result[0].thumbnailUrl).toBe(`/api/projects/proj1/sessions/sess1/images/${hash}_thumb.png`);
      // Original written, but sharp NOT called (thumbnail already exists)
      expect(mockFs.writeFile).toHaveBeenCalledOnce();
      expect(mockToFile).not.toHaveBeenCalled();
    });

    it('returns ImageRef without thumbnailUrl when thumbnail generation fails', async () => {
      mockFs.mkdir.mockResolvedValue(undefined);
      mockFs.access.mockRejectedValue(new Error('ENOENT'));
      mockFs.writeFile.mockResolvedValue();
      mockToFile.mockRejectedValue(new Error('sharp error'));

      const images = [
        { mimeType: 'image/png', data: 'aGVsbG8=', name: 'test.png' },
      ];

      const result = await imageStorageService.storeImages('proj1', 'sess1', images);

      expect(result).toHaveLength(1);
      expect(result[0].url).toBeTruthy();
      expect(result[0].thumbnailUrl).toBeUndefined();
    });

    it('deduplicates: same image twice produces same URLs', async () => {
      mockFs.mkdir.mockResolvedValue(undefined);
      // Track written paths to simulate dedup: first access rejects, subsequent resolves
      const writtenPaths = new Set<string>();
      mockFs.access.mockImplementation(async (p: unknown) => {
        if (writtenPaths.has(String(p))) return undefined;
        throw new Error('ENOENT');
      });
      mockFs.writeFile.mockImplementation(async (p: unknown) => {
        writtenPaths.add(String(p));
      });
      mockToFile.mockImplementation(async (p: unknown) => {
        writtenPaths.add(String(p));
        return {};
      });

      const img = { mimeType: 'image/jpeg', data: 'd29ybGQ=', name: 'photo.jpg' };
      const result = await imageStorageService.storeImages('proj1', 'sess1', [img, img]);

      expect(result).toHaveLength(2);
      expect(result[0].url).toBe(result[1].url);
      expect(result[0].thumbnailUrl).toBe(result[1].thumbnailUrl);
    });

    it('skips unsupported mimeType', async () => {
      mockFs.mkdir.mockResolvedValue(undefined);

      const images = [
        { mimeType: 'image/bmp', data: 'dGVzdA==', name: 'test.bmp' },
      ];

      const result = await imageStorageService.storeImages('proj1', 'sess1', images);
      expect(result).toHaveLength(0);
    });

    it('handles disk write error gracefully (partial success)', async () => {
      mockFs.mkdir.mockResolvedValue(undefined);
      mockFs.access.mockRejectedValue(new Error('ENOENT'));
      mockFs.writeFile
        .mockResolvedValueOnce()
        .mockRejectedValueOnce(new Error('ENOSPC'));
      mockToFile.mockResolvedValue({});

      const images = [
        { mimeType: 'image/png', data: 'aW1n', name: 'ok.png' },
        { mimeType: 'image/png', data: 'ZmFpbA==', name: 'fail.png' },
      ];

      const result = await imageStorageService.storeImages('proj1', 'sess1', images);
      // Only first succeeds
      expect(result).toHaveLength(1);
      expect(result[0].name).toBe('ok.png');
    });

    // Story BS-11: PDF attachments — URL-less refs, no disk write, no sharp
    describe('PDF branch (Story BS-11)', () => {
      it('returns a URL-less ImageRef for a PDF without writing to disk or calling sharp', async () => {
        mockFs.mkdir.mockResolvedValue(undefined);

        const images = [
          { mimeType: 'application/pdf', data: 'JVBERi0=', name: 'report.pdf' },
        ];

        const result = await imageStorageService.storeImages('proj1', 'sess1', images);

        expect(result).toHaveLength(1);
        expect(result[0]).toEqual({ url: '', mimeType: 'application/pdf', name: 'report.pdf' });
        expect(result[0].thumbnailUrl).toBeUndefined();
        // No disk write, no thumbnail generation for the PDF
        expect(mockFs.writeFile).not.toHaveBeenCalled();
        expect(mockToFile).not.toHaveBeenCalled();
      });

      it('preserves array length and per-item behavior for mixed image + PDF input', async () => {
        mockFs.mkdir.mockResolvedValue(undefined);
        mockFs.access.mockRejectedValue(new Error('ENOENT'));
        mockFs.writeFile.mockResolvedValue();
        mockToFile.mockResolvedValue({});

        const images = [
          { mimeType: 'image/png', data: 'aGVsbG8=', name: 'pic.png' },
          { mimeType: 'application/pdf', data: 'JVBERi0=', name: 'doc.pdf' },
        ];

        const result = await imageStorageService.storeImages('proj1', 'sess1', images);

        expect(result).toHaveLength(2);
        // Image gets a real URL, PDF stays URL-less
        expect(result[0].url).toMatch(/^\/api\/projects\/proj1\/sessions\/sess1\/images\//);
        expect(result[0].name).toBe('pic.png');
        expect(result[1]).toEqual({ url: '', mimeType: 'application/pdf', name: 'doc.pdf' });
        // Exactly one disk write + one thumbnail (the image only)
        expect(mockFs.writeFile).toHaveBeenCalledOnce();
        expect(mockToFile).toHaveBeenCalledOnce();
      });
    });
  });

  describe('resolveImagePaths', () => {
    it('resolves absolute paths with the same hash+dir scheme as storeImages', () => {
      const images = [
        { mimeType: 'image/png', data: 'aGVsbG8=', name: 'a.png' },
        { mimeType: 'image/jpeg', data: 'd29ybGQ=', name: 'b.jpg' },
      ];
      const result = imageStorageService.resolveImagePaths('proj1', 'sess1', images);
      expect(result).toEqual([
        path.join('/mock/projects/proj1', 'images', 'sess1', `${expectedHash('aGVsbG8=')}.png`),
        path.join('/mock/projects/proj1', 'images', 'sess1', `${expectedHash('d29ybGQ=')}.jpg`),
      ]);
    });

    it('skips unsupported mime types (result shorter than input)', () => {
      const images = [
        { mimeType: 'image/png', data: 'aGVsbG8=', name: 'a.png' },
        { mimeType: 'image/bmp', data: 'dGVzdA==', name: 'b.bmp' },
      ];
      const result = imageStorageService.resolveImagePaths('proj1', 'sess1', images);
      expect(result).toEqual([
        path.join('/mock/projects/proj1', 'images', 'sess1', `${expectedHash('aGVsbG8=')}.png`),
      ]);
    });

    it('returns empty array when there are no images', () => {
      expect(imageStorageService.resolveImagePaths('proj1', 'sess1', [])).toEqual([]);
    });
  });

  describe('getImagePath', () => {
    it('returns path for valid filename', () => {
      const result = imageStorageService.getImagePath('proj1', 'sess1', 'a1b2c3d4e5f6a7b8.png');
      expect(result).toBe(path.join('/mock/projects/proj1', 'images', 'sess1', 'a1b2c3d4e5f6a7b8.png'));
    });

    it('returns path for valid thumbnail filename', () => {
      const result = imageStorageService.getImagePath('proj1', 'sess1', 'a1b2c3d4e5f6a7b8_thumb.png');
      expect(result).toBe(path.join('/mock/projects/proj1', 'images', 'sess1', 'a1b2c3d4e5f6a7b8_thumb.png'));
    });

    it('accepts valid extensions: jpg, jpeg, gif, webp', () => {
      expect(imageStorageService.getImagePath('p', 's', 'a1b2c3d4e5f6a7b8.jpg')).toBeTruthy();
      expect(imageStorageService.getImagePath('p', 's', 'a1b2c3d4e5f6a7b8.jpeg')).toBeTruthy();
      expect(imageStorageService.getImagePath('p', 's', 'a1b2c3d4e5f6a7b8.gif')).toBeTruthy();
      expect(imageStorageService.getImagePath('p', 's', 'a1b2c3d4e5f6a7b8.webp')).toBeTruthy();
    });

    it('accepts thumbnail variants of all extensions', () => {
      expect(imageStorageService.getImagePath('p', 's', 'a1b2c3d4e5f6a7b8_thumb.jpg')).toBeTruthy();
      expect(imageStorageService.getImagePath('p', 's', 'a1b2c3d4e5f6a7b8_thumb.jpeg')).toBeTruthy();
      expect(imageStorageService.getImagePath('p', 's', 'a1b2c3d4e5f6a7b8_thumb.gif')).toBeTruthy();
      expect(imageStorageService.getImagePath('p', 's', 'a1b2c3d4e5f6a7b8_thumb.webp')).toBeTruthy();
    });

    it('rejects invalid filename format', () => {
      expect(imageStorageService.getImagePath('p', 's', 'invalid.png')).toBeNull();
      expect(imageStorageService.getImagePath('p', 's', 'a1b2c3d4e5f6a7b8.bmp')).toBeNull();
      expect(imageStorageService.getImagePath('p', 's', '../../../etc/passwd')).toBeNull();
      expect(imageStorageService.getImagePath('p', 's', 'a1b2c3d4e5f6a7b8.png.exe')).toBeNull();
      expect(imageStorageService.getImagePath('p', 's', '')).toBeNull();
    });

    it('prevents path traversal attacks', () => {
      expect(imageStorageService.getImagePath('p', 's', '../../secret.png')).toBeNull();
      expect(imageStorageService.getImagePath('p', 's', 'a1b2c3d4e5f6a7b8/../../../etc/passwd')).toBeNull();
    });
  });

  describe('deleteSessionImages', () => {
    it('deletes session image directory', async () => {
      mockFs.rm.mockResolvedValue();

      await imageStorageService.deleteSessionImages('proj1', 'sess1');

      expect(mockFs.rm).toHaveBeenCalledWith(
        path.join('/mock/projects/proj1', 'images', 'sess1'),
        { recursive: true, force: true },
      );
    });

    it('silently ignores non-existent directory', async () => {
      mockFs.rm.mockRejectedValue(new Error('ENOENT'));

      // Should not throw
      await expect(
        imageStorageService.deleteSessionImages('proj1', 'nonexistent'),
      ).resolves.toBeUndefined();
    });
  });
  // RU-03.3 v2 #8 — chat:send carries a raw session id into the write path.
  describe('session id guard (RU-03.3 v2 #8)', () => {
    const images = [{ mimeType: 'image/png', data: 'aGVsbG8=', name: 'a.png' }];

    it.each(['../../../outside', '..', 'a/b', 'a\\b', ''])('refuses to store images under session id %j', async (sessionId) => {
      await expect(imageStorageService.storeImages('proj1', sessionId, images)).rejects.toThrow(/Invalid session id/);
      expect(mockFs.mkdir).not.toHaveBeenCalled();
      expect(mockFs.writeFile).not.toHaveBeenCalled();
    });

    it('refuses to hand the engine paths under an invalid session id', () => {
      expect(() => imageStorageService.resolveImagePaths('proj1', '../../outside', images)).toThrow(/Invalid session id/);
    });
  });

  // RU-03.3 v2 #9 — "the file exists" must mean "the whole image is there".
  describe('write cut short (RU-03.3 v2 #9)', () => {
    const images = [{ mimeType: 'image/png', data: 'aGVsbG8=', name: 'a.png' }];
    const hash = expectedHash('aGVsbG8=');
    const finalPath = path.join('/mock/projects/proj1', 'images', 'sess1', `${hash}.png`);
    const thumbPath = path.join('/mock/projects/proj1', 'images', 'sess1', `${hash}_thumb.png`);

    it('writes to a temp name and renames it into place', async () => {
      mockFs.mkdir.mockResolvedValue(undefined);
      mockFs.access.mockRejectedValue(new Error('ENOENT'));
      mockFs.writeFile.mockResolvedValue();
      mockFs.rename.mockResolvedValue();
      mockToFile.mockResolvedValue({});

      await imageStorageService.storeImages('proj1', 'sess1', images);

      const written = String(mockFs.writeFile.mock.calls[0][0]);
      expect(written).not.toBe(finalPath);
      expect(mockFs.rename).toHaveBeenCalledWith(written, finalPath);
      const thumbTmp = String(mockToFile.mock.calls[0][0]);
      expect(thumbTmp).not.toBe(thumbPath);
      expect(thumbTmp.endsWith('.png')).toBe(true);
      expect(mockFs.rename).toHaveBeenCalledWith(thumbTmp, thumbPath);
    });

    it('a failed write never reaches the final name and its temp file is removed', async () => {
      mockFs.mkdir.mockResolvedValue(undefined);
      mockFs.access.mockRejectedValue(new Error('ENOENT'));
      mockFs.writeFile.mockRejectedValue(new Error('ENOSPC'));
      mockFs.rm.mockResolvedValue();

      const result = await imageStorageService.storeImages('proj1', 'sess1', images);

      expect(result).toEqual([]);
      expect(mockFs.writeFile).not.toHaveBeenCalledWith(finalPath, expect.anything());
      expect(mockFs.rename).not.toHaveBeenCalled();
      expect(mockFs.rm).toHaveBeenCalledWith(String(mockFs.writeFile.mock.calls[0][0]), { force: true });
    });
  });
});
