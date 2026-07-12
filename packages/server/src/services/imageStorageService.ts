/**
 * Image Storage Service
 * Story 27.2: Store uploaded images as files and serve via URL references
 */

import fs from 'fs/promises';
import path from 'path';
import sharp from 'sharp';
import type { ImageAttachment, ImageRef } from '@hammoc/shared';
import { sessionService } from './sessionService.js';
import { createLogger } from '../utils/logger.js';
import {
  buildImageFilename,
  buildThumbnailFilename,
  buildImageUrl,
  getImageDir,
} from '../utils/imageUtils.js';

const logger = createLogger('imageStorageService');

const THUMBNAIL_MAX_WIDTH = 400;
const THUMBNAIL_MAX_HEIGHT = 300;

const VALID_FILENAME_RE = /^[a-f0-9]{16}(_thumb)?\.(png|jpg|jpeg|gif|webp)$/;

class ImageStorageService {
  /**
   * Store uploaded images as files and return URL-based references.
   * Dedup: if file already exists (same hash), skip write and return existing URL.
   * Partial success: if a disk write fails, log warning and skip the failed image.
   * Also generates a thumbnail (400x300) for each image.
   */
  async storeImages(
    projectSlug: string,
    sessionId: string,
    images: ImageAttachment[],
  ): Promise<ImageRef[]> {
    const projectDir = sessionService.getProjectDir(projectSlug);
    const imageDir = getImageDir(projectDir, sessionId);
    await fs.mkdir(imageDir, { recursive: true });

    const settled = await Promise.allSettled(
      images.map(async (img): Promise<ImageRef | null> => {
        // Story BS-11 Stage 1: PDFs are not stored on disk (no filename mapping, no
        // sharp thumbnail — sharp would throw on PDF data). Return a URL-less ref so
        // the live user:message broadcast still renders icon + filename; Stage 2
        // introduces workspace storage + a download path.
        if (img.mimeType === 'application/pdf') {
          return { url: '', mimeType: img.mimeType, name: img.name };
        }

        const filename = buildImageFilename(img.data, img.mimeType);
        if (!filename) {
          logger.warn(`Unsupported mimeType: ${img.mimeType}, skipping image`);
          return null;
        }

        const filePath = path.join(imageDir, filename);
        const buffer = Buffer.from(img.data, 'base64');

        // Dedup: skip write if file already exists
        try {
          await fs.access(filePath);
        } catch {
          await fs.writeFile(filePath, buffer);
        }

        // Generate thumbnail
        const thumbFilename = buildThumbnailFilename(img.data, img.mimeType);
        let thumbnailUrl: string | undefined;
        if (thumbFilename) {
          const thumbPath = path.join(imageDir, thumbFilename);
          try {
            await fs.access(thumbPath);
            thumbnailUrl = buildImageUrl(projectSlug, sessionId, thumbFilename);
          } catch {
            try {
              await sharp(buffer)
                .resize(THUMBNAIL_MAX_WIDTH, THUMBNAIL_MAX_HEIGHT, { fit: 'inside' })
                .toFile(thumbPath);
              thumbnailUrl = buildImageUrl(projectSlug, sessionId, thumbFilename);
            } catch (err) {
              logger.warn(`Thumbnail generation failed for ${filename}: ${err}`);
            }
          }
        }

        return {
          url: buildImageUrl(projectSlug, sessionId, filename),
          ...(thumbnailUrl ? { thumbnailUrl } : {}),
          mimeType: img.mimeType,
          name: img.name,
        };
      }),
    );

    const results: ImageRef[] = [];
    for (const result of settled) {
      if (result.status === 'fulfilled' && result.value) {
        results.push(result.value);
      } else if (result.status === 'rejected') {
        logger.warn(`Failed to store image for project=${projectSlug} session=${sessionId}: ${result.reason}`);
      }
    }
    return results;
  }

  /**
   * Resolve absolute filesystem paths for a set of attachments, using the SAME
   * hash-based filename + directory scheme as {@link storeImages}. Call right after
   * storeImages with the same args so every path points at a file that exists on disk.
   *
   * Used by the CLI engine attachment passthrough: unlike SDK mode (base64 content
   * blocks), the CLI engine cannot inject binary data over the PTY, so it grants
   * read access to these paths (`--add-dir`) and references them in the prompt.
   * Unsupported mime types are skipped (mirrors storeImages), so the result may be
   * shorter than the input.
   */
  resolveImagePaths(projectSlug: string, sessionId: string, images: ImageAttachment[]): string[] {
    const projectDir = sessionService.getProjectDir(projectSlug);
    const imageDir = getImageDir(projectDir, sessionId);
    const paths: string[] = [];
    for (const img of images) {
      const filename = buildImageFilename(img.data, img.mimeType);
      if (filename) paths.push(path.join(imageDir, filename));
    }
    return paths;
  }

  /**
   * Get absolute filesystem path for an image.
   * Validates filename format to prevent path traversal.
   * Returns null if filename is invalid.
   */
  getImagePath(projectSlug: string, sessionId: string, filename: string): string | null {
    if (!VALID_FILENAME_RE.test(filename)) {
      return null;
    }
    const projectDir = sessionService.getProjectDir(projectSlug);
    return path.join(getImageDir(projectDir, sessionId), filename);
  }

  /**
   * Delete all images for a session.
   * Silently ignores if directory doesn't exist.
   */
  async deleteSessionImages(projectSlug: string, sessionId: string): Promise<void> {
    const projectDir = sessionService.getProjectDir(projectSlug);
    const imageDir = getImageDir(projectDir, sessionId);
    try {
      await fs.rm(imageDir, { recursive: true, force: true });
    } catch {
      // Silently ignore — directory may not exist
    }
  }
}

export const imageStorageService = new ImageStorageService();
