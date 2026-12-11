/**
 * Codex image bytes → served ImageRef. Single home for both codex read paths.
 *
 * Codex hands Hammoc pictures INLINE on both routes: the live app-server sends
 * an `imageGeneration` item whose `result` is the raw base64 PNG (~1MB for a
 * small image [observed]), and the rollout store embeds `input_image` blocks as
 * full data URLs. Neither is renderable as delivered — the client only fetches
 * images from a project's session image directory, and shipping a megabyte of
 * base64 through the stream (or through a restored transcript) is what made an
 * image-generating turn read as a wall of gibberish.
 *
 * Both routes therefore land the bytes in that directory under the SAME
 * content-hash filename imageStorageService uses for attachments, so a picture
 * that arrives twice — generated live, then restored on reload — resolves to
 * one file and one URL.
 *
 * The write is SYNCHRONOUS on purpose. The live caller runs inside the codex
 * notification handler and emits the tool result immediately afterwards; an
 * async write still in flight would let the client request a URL whose file
 * does not exist yet, and a failed <img> never retries. Deduplication means the
 * cost is one write per distinct image, not per render. Thumbnails stay
 * best-effort async — a missing thumbnail simply falls back to the full-size
 * URL, which is a degradation nobody sees.
 */

import { existsSync, writeFileSync, mkdirSync, readFileSync, renameSync, rmSync } from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import sharp from 'sharp';
import type { ImageRef } from '@hammoc/shared';
import {
  buildImageFilename,
  buildThumbnailFilename,
  buildImageUrl,
  getImageDir,
} from './imageUtils.js';
import { createLogger } from './logger.js';

const log = createLogger('codexImageRef');

const THUMBNAIL_MAX_WIDTH = 400;
const THUMBNAIL_MAX_HEIGHT = 300;

/** `data:<mime>;base64,<payload>` — the rollout's inline image carrier. */
const DATA_URL_RE = /^data:([^;,]+);base64,(.+)$/s;

/**
 * Project context for image materialization — the caller resolves the on-disk
 * project directory, which keeps this module free of a sessionService import
 * and lets tests point at a temp dir.
 */
export interface CodexImageContext {
  projectSlug: string;
  projectDir: string;
}

/** A unique temp name next to `target` (same directory → rename is atomic). */
function tempSibling(target: string): string {
  return `${target}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Store base64 image bytes under the session's image directory and return the
 * URL reference the UI renders. Returns null when the mime type has no image
 * extension (nothing renderable to restore) or the write fails.
 */
export function codexImageRefFromBase64(
  data: string,
  mimeType: string,
  name: string,
  ctx: CodexImageContext,
  sessionId: string
): ImageRef | null {
  if (!data) return null;
  const filename = buildImageFilename(data, mimeType);
  if (!filename) return null; // non-image mime — nothing renderable to restore
  try {
    const thumbFilename = buildThumbnailFilename(data, mimeType);
    const imageDir = getImageDir(ctx.projectDir, sessionId);
    const filePath = path.join(imageDir, filename);
    const thumbPath = thumbFilename ? path.join(imageDir, thumbFilename) : null;

    // Existence IS the dedupe key, so a file only ever appears under its final
    // name complete: bytes go to a temp name and are renamed into place. A write
    // cut short (ENOSPC, crash) leaves no file, and the next call writes again
    // instead of serving the truncated one forever (RU-08 v2 #12).
    if (!existsSync(filePath)) {
      mkdirSync(imageDir, { recursive: true });
      const tmpPath = tempSibling(filePath);
      try {
        writeFileSync(tmpPath, Buffer.from(data, 'base64'));
        renameSync(tmpPath, filePath);
      } catch (err) {
        rmSync(tmpPath, { force: true });
        // Another process renamed the same content-hash file in first — done.
        if (!existsSync(filePath)) throw err;
      }
    }
    if (thumbPath && !existsSync(thumbPath)) {
      // Best-effort, off the critical path: the ref below only advertises a
      // thumbnail that already exists, so a slow or failed resize costs nothing.
      const thumbTmp = tempSibling(thumbPath);
      fsp
        .readFile(filePath)
        .then((buffer) => sharp(buffer).resize(THUMBNAIL_MAX_WIDTH, THUMBNAIL_MAX_HEIGHT, { fit: 'inside' }).toBuffer())
        .then((thumb) => fsp.writeFile(thumbTmp, thumb))
        .then(() => fsp.rename(thumbTmp, thumbPath))
        .catch((err) => {
          void fsp.rm(thumbTmp, { force: true });
          log.warn(`Codex thumbnail backfill failed for ${filename}: ${err}`);
        });
    }

    const thumbnailUrl =
      thumbPath && existsSync(thumbPath) ? buildImageUrl(ctx.projectSlug, sessionId, thumbFilename!) : undefined;
    return {
      url: buildImageUrl(ctx.projectSlug, sessionId, filename),
      ...(thumbnailUrl ? { thumbnailUrl } : {}),
      mimeType,
      name,
    };
  } catch (err) {
    log.warn(`Failed to materialize codex image (${name}): ${err}`);
    return null;
  }
}

/** Extension → mime for the path-borne route below. Kept in lockstep with
 *  imageUtils' MIME_TO_EXT — an extension outside this set has no hash filename
 *  either, so there is nothing servable to build. */
const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

/**
 * Same, from a LOCAL FILE PATH instead of inline bytes — the `imageView` live
 * item's only payload ({type,id,path}, probe [observed] 0.153.4). The bytes the
 * item refers to exist on this machine's disk but never ride the live stream;
 * they appear later in the rollout's tool-output blocks as base64 of the SAME
 * original file bytes. Routing through codexImageRefFromBase64 keeps the hash
 * filename identical on both routes, so the live copy and the post-turn restore
 * resolve to one file. Copying at view time also survives the source being a
 * temp file deleted after the turn. Missing/unreadable path → null (no preview,
 * nothing broken).
 */
export function codexImageRefFromFile(
  filePath: string,
  name: string,
  ctx: CodexImageContext,
  sessionId: string
): ImageRef | null {
  const mimeType = EXT_TO_MIME[path.extname(filePath).toLowerCase()];
  if (!mimeType) return null;
  try {
    const data = readFileSync(filePath).toString('base64');
    return codexImageRefFromBase64(data, mimeType, name, ctx, sessionId);
  } catch (err) {
    log.warn(`Failed to read codex-viewed image at ${filePath}: ${err}`);
    return null;
  }
}

/**
 * A Codex rollout's attachment wrapper (`<image name=… path="…">`) whose picture
 * the engine dropped — no `input_image` block followed (RU-08 v2 #28). The path
 * is where Hammoc stored the attachment at send time: under the project's image
 * root, possibly in a pre-allocated session directory other than the thread's.
 * A file there is restored through codexImageRefFromFile (same hash filename,
 * copied into this session's directory); any other path is never read — it
 * stays a name-only chip. Either way the chip is marked unread by the engine.
 */
export function codexUnreadImageRef(
  wrapperPath: string,
  name: string,
  ctx: CodexImageContext,
  sessionId: string
): ImageRef {
  const imageRoot = path.resolve(ctx.projectDir, 'images');
  const rel = path.relative(imageRoot, path.resolve(wrapperPath));
  const insideImageRoot = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  const stored = insideImageRoot ? codexImageRefFromFile(wrapperPath, name, ctx, sessionId) : null;
  const ext = path.extname(wrapperPath).toLowerCase();
  const mimeType = EXT_TO_MIME[ext] ?? (ext === '.pdf' ? 'application/pdf' : 'application/octet-stream');
  return { ...(stored ?? { url: '', mimeType, name }), unreadableByEngine: true };
}

/** Same, for the `data:<mime>;base64,…` form the rollout and the MCP/dynamic
 *  tool content blocks use. Non-data-URL strings (e.g. an http link) return
 *  null — this module only owns bytes it can put on disk. */
export function codexImageRefFromDataUrl(
  dataUrl: string,
  name: string,
  ctx: CodexImageContext,
  sessionId: string
): ImageRef | null {
  const m = dataUrl.match(DATA_URL_RE);
  if (!m) return null;
  const [, mimeType, data] = m;
  return codexImageRefFromBase64(data, mimeType, name, ctx, sessionId);
}
