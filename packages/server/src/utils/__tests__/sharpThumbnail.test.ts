/**
 * RU-16 verify6 new-C — the real sharp, not a mock. The thumbnail paths (historyParser,
 * imageStorageService, codexImageRef) decode images that come from outside, so the bundled
 * libvips must be the patched one, and the one call shape they all use must keep working.
 */

import { describe, it, expect } from 'vitest';
import sharp from 'sharp';

/** Same bounds as the three thumbnail paths. */
const THUMBNAIL_MAX_WIDTH = 400;
const THUMBNAIL_MAX_HEIGHT = 300;

function atLeast(version: string, minimum: string): boolean {
  const a = version.split('.').map(Number);
  const b = minimum.split('.').map(Number);
  for (let i = 0; i < b.length; i++) {
    if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) > b[i];
  }
  return true;
}

async function source(format: 'png' | 'jpeg'): Promise<Buffer> {
  return sharp({ create: { width: 1200, height: 600, channels: 3, background: '#3366cc' } })
    .toFormat(format)
    .toBuffer();
}

describe('sharp thumbnails (RU-16 verify6 new-C)', () => {
  it('runs sharp 0.35.5 or later — the release with the patched libvips, libheif and librsvg', () => {
    expect(atLeast(sharp.versions.sharp, '0.35.5')).toBe(true);
  });

  it.each(['png', 'jpeg'] as const)('makes a %s thumbnail inside the bounds', async (format) => {
    const thumb = await sharp(await source(format))
      .resize(THUMBNAIL_MAX_WIDTH, THUMBNAIL_MAX_HEIGHT, { fit: 'inside' })
      .toBuffer();
    const meta = await sharp(thumb).metadata();
    expect(meta.format).toBe(format);
    expect(meta.width).toBe(400);
    expect(meta.height).toBe(200);
  });
});
