/**
 * HTML preview asset route (RU-12.2 v2 #22).
 *
 * GET /api/html-preview-assets/:token/<path inside the previewed file's folder>
 *
 * Mounted ahead of the session check: the requests come from the preview's
 * opaque-origin sandbox and carry no cookie — the short-lived token is the
 * credential (htmlPreviewAssetService). Read-only.
 */

import { Router, Request, Response } from 'express';
import { createReadStream } from 'fs';
import path from 'path';
import { getMimeType } from '../utils/pathUtils.js';
import { htmlPreviewGrantReadsAll, resolveHtmlPreviewAsset } from '../services/htmlPreviewAssetService.js';

const router = Router();

/** Types a browser would run as a document if this URL were opened on its own. */
const SCRIPTABLE_TYPES = ['text/html', 'application/xhtml+xml', 'image/svg+xml', 'text/xml', 'application/xml'];

/**
 * Files a page loads as a resource — stylesheets, scripts, fonts, images. Only these
 * may be read back across origins; anything else in the folder stays opaque to the
 * previewed page's own scripts (RU-12.2 v2 verify5 new-1).
 */
const CORS_ASSET_EXTENSIONS = new Set([
  '.css', '.js', '.mjs',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.avif', '.ico', '.bmp',
]);

router.get('/:token/*', async (req: Request, res: Response) => {
  const relativePath = (req.params as Record<string, string>)[0] ?? '';
  const file = await resolveHtmlPreviewAsset(req.params.token, relativePath);
  if (!file) {
    res.status(404).end();
    return;
  }

  const mimeType = getMimeType(file);
  res.setHeader('Content-Type', mimeType);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // The opaque-origin sandbox is never same-origin with this server, so the app-wide
  // `Cross-Origin-Resource-Policy: same-origin` (helmet) would make the browser drop
  // every asset. The token, not the origin, is what admits the request.
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  // Fonts, module scripts and `crossorigin` links are CORS-mode requests sent with
  // `Origin: null`; without an allow header the browser discards the response. No
  // credentials ride on these requests, so `*` replaces whatever the app-wide CORS
  // middleware set (off in production, credentialed origin reflection in dev). Other
  // files get no allow header, so a script's fetch() of them stays unreadable.
  res.removeHeader('Access-Control-Allow-Credentials');
  // BS-49: a preview the person let read its data (after a warning) gets every file.
  if (htmlPreviewGrantReadsAll(req.params.token) || CORS_ASSET_EXTENSIONS.has(path.extname(file).toLowerCase())) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else {
    res.removeHeader('Access-Control-Allow-Origin');
  }
  // A linked page opened on its own must not run with this origin (same rule as fs/raw).
  if (SCRIPTABLE_TYPES.some((t) => mimeType.toLowerCase().startsWith(t))) {
    res.setHeader('Content-Security-Policy', 'sandbox');
  }

  const stream = createReadStream(file);
  stream.on('error', () => {
    stream.destroy();
    if (!res.headersSent) res.status(404).end();
    else res.destroy();
  });
  stream.pipe(res);
});

export default router;
