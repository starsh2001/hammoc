/**
 * Same-origin guard for browser requests that act.
 *
 * The session cookie is SameSite=Lax, which keeps OTHER sites from riding a
 * signed-in browser — but "site" ignores ports and subdomains. A page on
 * http://localhost:5173 (any dev server an agent starts) is the same site as
 * Hammoc on http://localhost:3000, so its requests carry Hammoc's cookie:
 * a form POST or no-cors fetch needs no CORS preflight, and WebSocket
 * handshakes are not subject to CORS at all. From there one socket message
 * runs a shell command.
 *
 * Browsers always send Origin on those requests and pages cannot forge it, so
 * the server checks it: state-changing API requests and WebSocket handshakes
 * must come from Hammoc's own origin (or the configured CORS_ORIGIN). Requests
 * without an Origin header — CLI tools, the launcher, scripts — have no
 * browser cookie to abuse and pass.
 *
 * `Origin: null` hides where a request came from — sandboxed frames, `data:`
 * and `file:` documents, cross-origin redirects, and any page that sets its own
 * referrer policy to `no-referrer` (so a same-site page can wear it for free).
 * It is refused unless the browser's Fetch Metadata says the request started
 * from Hammoc's own origin (`Sec-Fetch-Site: same-origin`): a Hammoc document
 * still carrying an older `no-referrer` policy (a 1.9.0 tab left open across an
 * upgrade) sends its own form POSTs as `null`. Pages cannot set `Sec-` headers,
 * and every masked attacker path reads `same-site` or `cross-site` there.
 */

import type { IncomingHttpHeaders, IncomingMessage } from 'http';
import type { Request, Response, NextFunction } from 'express';
import { config } from '../config/index.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('origin');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function firstHeader(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const first = raw?.split(',')[0]?.trim();
  return first ? first : undefined;
}

/** Lowercase host[:port] with the scheme's default port dropped (as in an Origin). */
function normalizeHost(host: string, protocol: string): string {
  const lower = host.toLowerCase();
  const defaultPort = protocol === 'https:' ? ':443' : protocol === 'http:' ? ':80' : '';
  return defaultPort && lower.endsWith(defaultPort) ? lower.slice(0, -defaultPort.length) : lower;
}

/**
 * Whether a request's Origin is Hammoc's own. Same-origin means the Origin's
 * host matches the Host the browser connected to — or X-Forwarded-Host, which
 * proxies that rewrite Host set and a page cannot (browsers do not let scripts
 * set either header). CORS_ORIGIN covers a proxy that rewrites Host without
 * saying where the request was addressed. Development reflects every origin
 * (the Vite client talks to the server cross-origin), as CORS does.
 */
export function isAllowedRequestOrigin(headers: IncomingHttpHeaders): boolean {
  const origin = firstHeader(headers.origin);
  if (!origin) return true;
  if (config.cors.origin === true) return true;

  if (origin.toLowerCase() === 'null') {
    // The origin was masked; only the browser's own record of where the request
    // started can tell Hammoc's document apart from everything else.
    return firstHeader(headers['sec-fetch-site'])?.toLowerCase() === 'same-origin';
  }

  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false; // malformed
  }

  if (typeof config.cors.origin === 'string') {
    const allowed = config.cors.origin.trim().replace(/\/+$/, '').toLowerCase();
    if (allowed && allowed === url.origin.toLowerCase()) return true;
  }

  const originHost = normalizeHost(url.host, url.protocol);
  for (const candidate of [firstHeader(headers.host), firstHeader(headers['x-forwarded-host'])]) {
    if (candidate && normalizeHost(candidate, url.protocol) === originHost) return true;
  }
  return false;
}

const warnedOrigins = new Set<string>();
const MAX_WARNED_ORIGINS = 20;

function warnRejected(headers: IncomingHttpHeaders): void {
  const origin = firstHeader(headers.origin) ?? '';
  if (warnedOrigins.has(origin) || warnedOrigins.size >= MAX_WARNED_ORIGINS) return;
  warnedOrigins.add(origin);
  if (origin.toLowerCase() === 'null') {
    // A proxy setting cannot help here: the browser hid the requester's origin.
    log.warn(
      `Blocked a browser request with a hidden origin (Origin: null, Host: ${firstHeader(headers.host) ?? '-'}) — ` +
      'it came from a sandboxed frame, a local file, or a page that hides its origin. ' +
      'If this was a Hammoc tab opened before an upgrade, reload it.'
    );
    return;
  }
  log.warn(
    `Blocked a browser request from ${origin} (Host: ${firstHeader(headers.host) ?? '-'}). ` +
    'If Hammoc is served through a reverse proxy at that address, start it with ' +
    `--cors-origin ${origin} (CORS_ORIGIN), or have the proxy pass the original Host header.`
  );
}

/** REST: refuse state-changing API requests from another origin. */
export function originGuard(req: Request, res: Response, next: NextFunction): void {
  if (SAFE_METHODS.has(req.method) || !req.path.toLowerCase().startsWith('/api/')) {
    next();
    return;
  }
  if (isAllowedRequestOrigin(req.headers)) {
    next();
    return;
  }
  warnRejected(req.headers);
  res.status(403).json({
    error: {
      code: 'ORIGIN_NOT_ALLOWED',
      message: req.t ? req.t('auth.origin.notAllowed') : 'Request origin is not allowed',
    },
  });
}

/** Socket.IO `allowRequest`: refuse WebSocket/polling handshakes from another origin. */
export function allowSocketRequest(
  req: IncomingMessage,
  callback: (err: string | null | undefined, success: boolean) => void,
): void {
  if (isAllowedRequestOrigin(req.headers)) {
    callback(null, true);
    return;
  }
  warnRejected(req.headers);
  callback('Origin not allowed', false);
}

/** Test seam: re-arm the once-per-origin warnings. */
export function resetOriginWarningsForTests(): void {
  warnedOrigins.clear();
}
