/**
 * File System Controller
 * HTTP handlers for file system read and write endpoints.
 * [Source: Story 11.1 - Task 5, Story 11.2 - Task 4]
 */

import { Request, Response } from 'express';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import { FILE_SYSTEM_ERRORS, resolveLargeFileThresholdMb } from '@hammoc/shared';
import type { HtmlPreviewAccess } from '@hammoc/shared';
import { BlockList, isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isSecurityOverrideOn } from '../services/securityOverride.js';
import { grantNetworkShare, networkSharePath } from '../utils/networkShareGrants.js';
import { projectService } from '../services/projectService.js';
import { preferencesService } from '../services/preferencesService.js';
import { fileSystemService } from '../services/fileSystemService.js';
import { SENSITIVE_HOME_ENTRIES, grantHtmlPreviewFolder, htmlPreviewAssetBase, revokeHtmlPreviewGrants } from '../services/htmlPreviewAssetService.js';
import { validateReadPathOnDisk } from '../middleware/pathGuard.js';

/** BS-49: the external image relay's limits. */
const EXTERNAL_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const EXTERNAL_IMAGE_TIMEOUT_MS = 15_000;
const EXTERNAL_IMAGE_MAX_REDIRECTS = 3;

/**
 * Addresses the relay never reaches past the person's approval: loopback, private (RFC 1918 /
 * ULA), link-local (incl. cloud metadata), CGNAT, "this network", IETF protocol, benchmarking,
 * documentation, multicast and reserved ranges. Judged by value (BlockList), not spelling.
 */
const NON_PUBLIC = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) NON_PUBLIC.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32],
] as const) NON_PUBLIC.addSubnet(net, prefix, 'ipv6');

/** The eight 16-bit groups of an IPv6 address (any spelling, incl. an embedded dotted IPv4). */
function ipv6Groups(address: string): number[] {
  let text = address.toLowerCase().split('%')[0];
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    text = text.slice(0, dotted.index) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16);
  }
  const [head, tail] = text.includes('::') ? text.split('::') : [text, undefined];
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const fill = tail === undefined ? [] : new Array(8 - left.length - right.length).fill('0');
  return [...left, ...fill, ...right].map((g) => parseInt(g || '0', 16));
}

/** The IPv4 address an IPv6 one carries (mapped, compatible, NAT64, 6to4), or null. */
function embeddedIpv4(groups: number[]): string | null {
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  const zero = (from: number, to: number) => groups.slice(from, to).every((g) => g === 0);
  if (zero(0, 5) && groups[5] === 0xffff) return v4(groups[6], groups[7]); // ::ffff:a.b.c.d
  if (zero(0, 6) && (groups[6] !== 0 || groups[7] > 1)) return v4(groups[6], groups[7]); // ::a.b.c.d
  if (groups[0] === 0x64 && groups[1] === 0xff9b && zero(2, 6)) return v4(groups[6], groups[7]); // 64:ff9b::/96
  if (groups[0] === 0x2002) return v4(groups[1], groups[2]); // 2002::/16 (6to4)
  return null;
}

/** Is `address` this machine (127.0.0.0/8, ::1, or IPv4 loopback carried in IPv6)? */
function isLoopbackAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return address.startsWith('127.');
  if (kind !== 6) return false;
  const groups = ipv6Groups(address);
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true;
  const carried = embeddedIpv4(groups);
  return carried !== null && carried.startsWith('127.');
}

/** Is `address` one the relay must not reach on its own (see NON_PUBLIC)? Unparsable → yes. */
export function isNonPublicAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return NON_PUBLIC.check(address, 'ipv4');
  if (kind !== 6) return true;
  if (NON_PUBLIC.check(address, 'ipv6')) return true;
  const carried = embeddedIpv4(ipv6Groups(address));
  return carried !== null && NON_PUBLIC.check(carried, 'ipv4');
}

/**
 * Fetch `approved` for the relay, following up to three redirects by hand. Every hop's host is
 * resolved: one that reaches a non-public address is refused unless it is the IP address the
 * person approved (they read it in the warning — a name they approved is still resolved). DNS
 * answers may change between this check and the connection — the check narrows, it is not a
 * guarantee.
 */
async function fetchImageFollowingSafeRedirects(approved: URL): Promise<globalThis.Response> {
  const signal = AbortSignal.timeout(EXTERNAL_IMAGE_TIMEOUT_MS);
  let current = approved;
  for (let hop = 0; ; hop++) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') throw new Error('protocol');
    const host = current.hostname.replace(/^\[|\]$/g, '');
    // Only a host the person could read as what it is goes past the address check: an IP literal
    // they approved, or a loopback name they approved (`localhost`, `*.localhost` — the warning
    // showed this machine) whose addresses really are all loopback; a resolver may answer such a
    // name with anything (QA SEC-012). Any other name is resolved every hop (QA SEC-010): a
    // public-looking name can point at loopback, and DNS can change between hops.
    const isApprovedHost = host === approved.hostname.replace(/^\[|\]$/g, '');
    const addresses = isIP(host) ? [host] : (await dnsLookup(host, { all: true })).map((a) => a.address);
    const loopbackName = host === 'localhost' || host.endsWith('.localhost');
    const approvedAddress = isApprovedHost && (isIP(host) !== 0
      || (loopbackName && addresses.length > 0 && addresses.every(isLoopbackAddress)));
    if (!approvedAddress && (addresses.length === 0 || addresses.some(isNonPublicAddress))) {
      throw new Error('non-public address');
    }
    const response = await fetch(current, { signal, redirect: 'manual' });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel().catch(() => undefined);
      if (hop >= EXTERNAL_IMAGE_MAX_REDIRECTS) throw new Error('too many redirects');
      current = new URL(location, current);
      continue;
    }
    return response;
  }
}

/**
 * BS-49: put at the top of every HTML preview.
 * - Storage stand-in: the sandbox's opaque origin makes `localStorage`/`sessionStorage`
 *   throw; an in-memory stand-in (kept for the preview's life) lets such pages run. It
 *   carries no risk, so every preview gets it. A preview run as Hammoc itself (`full`) gets
 *   it too, so its own `localStorage` calls do not land in Hammoc's — though such a page,
 *   same-origin with Hammoc, can still reach Hammoc's storage through its parent window.
 * - Blocked-request report: a script read (fetch / XHR) of a file the preview may not read,
 *   or a page asset outside its folder, is told to the editor (`postMessage`), which offers
 *   to let the preview read more (after a warning). `data` = a file in the folder a script
 *   could not read; `outside` = a parent-folder or hidden file; `secrets` = a sensitive place
 *   (credentials, keys, Hammoc's data — SENSITIVE_HOME_ENTRIES), refused below that level.
 */
const HTML_PREVIEW_SUPPORT_SCRIPT = `<script>(function () {
  function memoryStorage() {
    var d = Object.create(null);
    return {
      getItem: function (k) { k = String(k); return k in d ? d[k] : null; },
      setItem: function (k, v) { d[String(k)] = String(v); },
      removeItem: function (k) { delete d[String(k)]; },
      clear: function () { d = Object.create(null); },
      key: function (i) { return Object.keys(d)[i] || null; },
      get length() { return Object.keys(d).length; }
    };
  }
  ['localStorage', 'sessionStorage'].forEach(function (n) {
    try { Object.defineProperty(window, n, { value: memoryStorage(), configurable: true }); } catch (e) {}
  });
  var base = document.baseURI;
  var host;
  try { host = new URL(base).host; } catch (e) { return; }
  var sensitive = ${JSON.stringify(SENSITIVE_HOME_ENTRIES.map((entry) => entry.toLowerCase()))};
  function kind(u) {
    var a;
    try { a = new URL(String(u), base); } catch (e) { return null; }
    if (a.host !== host) return null;
    var p;
    try { p = decodeURIComponent(a.pathname).toLowerCase(); } catch (e) { p = a.pathname.toLowerCase(); }
    for (var i = 0; i < sensitive.length; i++) {
      if (p.indexOf('/' + sensitive[i] + '/') >= 0 || p.slice(-sensitive[i].length - 1) === '/' + sensitive[i]) return 'secrets';
    }
    if (a.href.indexOf(base) !== 0) return 'outside';
    return /(^|\\/)\\./.test(a.pathname.slice(new URL(base).pathname.length)) ? 'outside' : 'data';
  }
  var told = {};
  function report(k, u) {
    if (!k || told[k + u]) return;
    told[k + u] = 1;
    try { parent.postMessage({ hammocPreviewBlocked: k, url: String(u) }, '*'); } catch (e) {}
  }
  var nativeFetch = window.fetch;
  if (nativeFetch) {
    window.fetch = function (input) {
      var u = typeof input === 'string' ? input : (input && input.url) || '';
      return nativeFetch.apply(this, arguments).catch(function (e) { report(kind(u), u); throw e; });
    };
  }
  var open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (m, u) {
    this.addEventListener('error', function () { report(kind(u), u); });
    return open.apply(this, arguments);
  };
  window.addEventListener('error', function (e) {
    var t = e.target;
    var u = t && t !== window && (t.src || t.href);
    var k = u ? kind(u) : null;
    if (k === 'outside' || k === 'secrets') report(k, u);
  }, true);
})();</script>`;

export const fileSystemController = {
  /**
   * GET /api/projects/:projectSlug/fs/read?path=[&full=1]
   * Read file content within a project. `full=1` returns a large text file's whole
   * text instead of metadata only.
   */
  async readFile(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const filePath = req.query.path as string;

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }
      if (!filePath) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.pathRequired') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      // The large-file threshold is the user's setting, read on every request so a change applies at once
      const thresholdMb = resolveLargeFileThresholdMb((await preferencesService.readPreferences()).largeFileThresholdMb);
      const result = await fileSystemService.readFile(projectRoot, filePath, {
        largeAtBytes: Math.round(thresholdMb * 1024 * 1024),
        full: req.query.full === '1',
      });
      res.json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.code, message: req.t!('fs.error.fileNotFound') },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_READ_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_READ_ERROR.code, message: req.t!('fs.error.readError') },
      });
    }
  },

  /**
   * GET /api/projects/:projectSlug/fs/raw?path=
   * Serve raw file content with appropriate Content-Type header.
   */
  async readFileRaw(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const filePath = req.query.path as string;

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }
      if (!filePath) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.pathRequired') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const { size, mimeType, open } = await fileSystemService.readFileRaw(projectRoot, filePath);

      // HTTP Range (Story BS-48): media players seek with byte ranges, and iOS Safari
      // refuses to play a video whose server does not answer one with 206. A single
      // range is served; a malformed or multi-range header is ignored (a full 200 is a
      // valid answer to any Range request), an empty file has no ranges to give.
      const ranges = size > 0 ? req.range(size, { combine: true }) : undefined;
      if (ranges === -1) {
        res.status(416).setHeader('Content-Range', `bytes */${size}`);
        res.end();
        return;
      }
      const range = Array.isArray(ranges) && ranges.type === 'bytes' && ranges.length === 1 ? ranges[0] : undefined;
      const stream = open(range);

      res.setHeader('Accept-Ranges', 'bytes');
      if (range) {
        res.status(206);
        res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
      }
      res.setHeader('Content-Type', mimeType);
      res.setHeader('Content-Length', range ? range.end - range.start + 1 : size);
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('X-Content-Type-Options', 'nosniff');

      // Scriptable document types get a sandbox CSP: a repo-controlled
      // .html/.svg opened top-level on this URL would otherwise execute with
      // the Hammoc origin's cookies and could call every authenticated API.
      // `sandbox` puts the document in a unique origin with scripts disabled;
      // it does not affect <img>/<video>/fetch consumers of the same bytes.
      const scriptableTypes = ['text/html', 'application/xhtml+xml', 'image/svg+xml', 'text/xml', 'application/xml'];
      if (scriptableTypes.some((t) => mimeType.toLowerCase().startsWith(t))) {
        res.setHeader('Content-Security-Policy', 'sandbox');
      }

      // Support download mode with Content-Disposition header (RFC 5987)
      if (req.query.download === 'true') {
        const fileName = filePath.split('/').pop() || 'download';
        // Escape backslashes and quotes for the ASCII fallback filename
        const asciiName = fileName.replace(/[^\x20-\x7E]/g, '_').replace(/[\\"]/g, '_');
        const encodedName = encodeURIComponent(fileName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
        res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`);
      }

      stream.on('error', (err) => {
        stream.destroy();
        if (!res.headersSent && !res.destroyed) {
          // Clear file-specific headers before sending JSON error
          res.removeHeader('Content-Disposition');
          res.removeHeader('Content-Length');
          res.removeHeader('Content-Range');
          res.removeHeader('Accept-Ranges');
          res.setHeader('Content-Type', 'application/json');
          res.status(FILE_SYSTEM_ERRORS.FS_READ_ERROR.httpStatus).json({
            error: { code: FILE_SYSTEM_ERRORS.FS_READ_ERROR.code, message: req.t!('fs.error.readError') },
          });
        } else if (!res.destroyed) {
          // Headers already sent — force-close the socket so client sees a network error
          res.destroy(err);
        }
        // If res is already destroyed (client disconnected), do nothing
      });
      // Clean up the file stream if the client disconnects mid-download
      res.on('close', () => { if (!stream.destroyed) stream.destroy(); });
      stream.pipe(res);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.code, message: req.t!('fs.error.fileNotFound') },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_READ_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_READ_ERROR.code, message: req.t!('fs.error.readError') },
      });
    }
  },

  /**
   * GET /api/projects/:projectSlug/fs/list?path=
   * List directory entries within a project.
   */
  async listDirectory(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const dirPath = (req.query.path as string) || '.';

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const result = await fileSystemService.listDirectory(projectRoot, dirPath);
      res.json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.code, message: req.t!('fs.error.directoryNotFound') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.NOT_A_DIRECTORY.code) {
        res.status(FILE_SYSTEM_ERRORS.NOT_A_DIRECTORY.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.NOT_A_DIRECTORY.code, message: req.t!('fs.error.notADirectory') },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_READ_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_READ_ERROR.code, message: req.t!('fs.error.readError') },
      });
    }
  },

  /**
   * GET /api/projects/:projectSlug/fs/locate?path=
   * Where a link's path points (relative to the project, absolute or `~`) and whether
   * a file or a folder is there (Story BS-48).
   */
  async locatePath(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const target = req.query.path as string;
      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }
      if (!target) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.pathRequired') } });
        return;
      }
      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      res.json(await fileSystemService.locatePath(projectRoot, target));
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_READ_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_READ_ERROR.code, message: req.t!('fs.error.readError') },
      });
    }
  },

  /**
   * POST /api/projects/:projectSlug/fs/html-preview/revoke  { previewId }
   * BS-49: the editor takes back the asset grant of a preview it closed, re-rendered or
   * changed the level of — a page's token must not outlive the preview it was minted for.
   */
  async revokeHtmlPreview(req: Request, res: Response): Promise<void> {
    const previewId = req.body?.previewId;
    if (typeof previewId === 'string' && previewId) revokeHtmlPreviewGrants({ previewId });
    res.json({ revoked: true });
  },

  /**
   * POST /api/projects/:projectSlug/fs/network-grant  { path }
   * BS-49: open one network share path for a while, after the person's warning dialog —
   * refused unless the security-override switch is on.
   */
  async grantNetworkPath(req: Request, res: Response): Promise<void> {
    if (!(await isSecurityOverrideOn())) {
      res.status(403).json({ error: { code: 'SECURITY_OVERRIDE_OFF', message: req.t!('fs.error.securityOverrideOff') } });
      return;
    }
    const target = req.body?.path;
    if (typeof target !== 'string' || !networkSharePath(target)) {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.error.notNetworkPath') } });
      return;
    }
    // Shares are Windows paths: elsewhere a grant would only open a file of the same odd name.
    if (process.platform !== 'win32') {
      res.status(400).json({ error: { code: 'NETWORK_PATH_UNSUPPORTED', message: req.t!('fs.error.networkPathUnsupported') } });
      return;
    }
    if (!grantNetworkShare(target)) {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.error.notNetworkPath') } });
      return;
    }
    res.json({ granted: true });
  },

  /**
   * GET /api/projects/:projectSlug/external-image?url=
   * BS-49: relay one external image the app's CSP keeps out of the page, after the person's
   * warning dialog — refused unless the security-override switch is on. http(s) only, an
   * image type only, at most 20 MB in 15 s; an SVG opened on its own runs no script.
   *
   * Only Hammoc's own screen may ask (BS-49 QA SEC-002): the request must carry the
   * `X-Hammoc-Relay` header — an `<img>` on another page, even a same-site one (another port
   * on localhost) that rides the sign-in cookie, cannot — and a browser-stated
   * `Sec-Fetch-Site` must be `same-origin`. Redirects are followed by hand (SEC-003): a hop
   * to a loopback, private or link-local address is refused unless it is the very IP address
   * the person approved (SEC-010: names are always resolved and checked).
   */
  async relayExternalImage(req: Request, res: Response): Promise<void> {
    const site = req.get('sec-fetch-site');
    if (req.get('x-hammoc-relay') !== '1' || (site !== undefined && site !== 'same-origin')) {
      res.status(403).json({ error: { code: 'RELAY_SCREEN_ONLY', message: req.t!('fs.error.externalImageFailed') } });
      return;
    }
    if (!(await isSecurityOverrideOn())) {
      res.status(403).json({ error: { code: 'SECURITY_OVERRIDE_OFF', message: req.t!('fs.error.securityOverrideOff') } });
      return;
    }
    let url: URL;
    try {
      url = new URL(String(req.query.url ?? ''));
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocol');
    } catch {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.error.externalImageFailed') } });
      return;
    }
    const failed = (status: number) =>
      res.status(status).json({ error: { code: 'EXTERNAL_IMAGE_FAILED', message: req.t!('fs.error.externalImageFailed') } });
    let upstream: globalThis.Response;
    try {
      upstream = await fetchImageFollowingSafeRedirects(url);
    } catch {
      failed(502);
      return;
    }
    const type = upstream.headers.get('content-type') ?? '';
    const length = Number(upstream.headers.get('content-length') ?? 0);
    // No SVG: the screen shows the relayed bytes from a same-origin object URL, and an SVG
    // opened from there would run as a Hammoc document (BS-49 QA SEC-008).
    const lowerType = type.toLowerCase();
    if (!upstream.ok || !upstream.body || !lowerType.startsWith('image/') || lowerType.startsWith('image/svg')
      || length > EXTERNAL_IMAGE_MAX_BYTES) {
      await upstream.body?.cancel().catch(() => undefined);
      failed(upstream.ok ? 415 : 502);
      return;
    }
    res.setHeader('Content-Type', type);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', 'sandbox');
    res.setHeader('Cache-Control', 'private, max-age=300');
    let received = 0;
    const reader = upstream.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > EXTERNAL_IMAGE_MAX_BYTES) {
          await reader.cancel().catch(() => undefined);
          res.destroy();
          return;
        }
        res.write(value);
      }
      res.end();
    } catch {
      if (!res.headersSent) failed(502);
      else res.destroy();
    }
  },

  /**
   * GET /api/projects/:projectSlug/fs/tree?path=
   * Get full recursive directory tree within a project.
   */
  async listDirectoryTree(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const dirPath = (req.query.path as string) || '.';

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const result = await fileSystemService.listDirectoryTree(projectRoot, dirPath);
      res.json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.code, message: req.t!('fs.error.directoryNotFound') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.NOT_A_DIRECTORY.code) {
        res.status(FILE_SYSTEM_ERRORS.NOT_A_DIRECTORY.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.NOT_A_DIRECTORY.code, message: req.t!('fs.error.notADirectory') },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_READ_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_READ_ERROR.code, message: req.t!('fs.error.readError') },
      });
    }
  },

  /**
   * GET /api/projects/:projectSlug/fs/search?query=
   * Search files and directories by name within a project.
   */
  async searchFiles(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const query = req.query.query as string;

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }
      if (!query || !query.trim()) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.queryRequired') } });
        return;
      }

      const includeHidden = req.query.includeHidden === 'true';
      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      // A client that typed on aborts the request; stop walking the tree for it.
      const abort = new AbortController();
      res.on('close', () => { if (!res.writableFinished) abort.abort(); });
      const result = await fileSystemService.searchFiles(projectRoot, query.trim(), 100, includeHidden, abort.signal);
      if (abort.signal.aborted) return;
      res.json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_READ_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_READ_ERROR.code, message: req.t!('fs.error.readError') },
      });
    }
  },

  /**
   * PUT /api/projects/:projectSlug/fs/write?path=
   * Write content to a file within a project.
   * Body: { content: string; expectedMtime?: string; expectedVersion?: string }
   *   expectedMtime / expectedVersion — the ISO 8601 mtime and the content version the
   *   client last observed. When supplied and the file has been modified on disk since
   *   (the version also catches a write that kept the mtime — RU-15.1 v2 #3), the
   *   controller returns 409 STALE_WRITE (with the current mtime and version) so the
   *   UI can surface a conflict dialog.
   */
  async writeFile(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const filePath = req.query.path as string;
      const { content, expectedMtime, expectedVersion } = req.body || {};

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }
      if (!filePath) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.pathRequired') } });
        return;
      }
      if (content === undefined || content === null || typeof content !== 'string') {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.contentRequired') } });
        return;
      }
      if (expectedMtime !== undefined && typeof expectedMtime !== 'string') {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.expectedMtimeType') } });
        return;
      }
      if (expectedVersion !== undefined && typeof expectedVersion !== 'string') {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('auth.validation.invalidRequest') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const originSocketId = req.header('x-hammoc-socket-id')?.trim() || undefined;
      const result = await fileSystemService.writeFile(
        projectRoot,
        filePath,
        content,
        {
          ...(expectedMtime !== undefined ? { expectedMtime } : {}),
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        },
        originSocketId,
      );
      res.json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException & { currentMtime?: string; currentVersion?: string };
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === 'INVALID_FILE_NAME') {
        res.status(400).json({ error: { code: 'INVALID_FILE_NAME', message: req.t!('fs.error.invalidFileName') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.code, message: req.t!('fs.error.parentNotFound') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.STALE_WRITE.code) {
        res.status(FILE_SYSTEM_ERRORS.STALE_WRITE.httpStatus).json({
          error: {
            code: FILE_SYSTEM_ERRORS.STALE_WRITE.code,
            message: req.t!('fs.error.staleWrite'),
            details: {
              currentMtime: nodeError.currentMtime ?? '',
              ...(nodeError.currentVersion !== undefined ? { currentVersion: nodeError.currentVersion } : {}),
            },
          },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.code, message: req.t!('fs.error.writeError') },
      });
    }
  },

  /**
   * POST /api/projects/:projectSlug/fs/create?path=
   * Create a file or directory within a project.
   */
  async createEntry(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const entryPath = req.query.path as string;
      const { type } = req.body || {};
      const entryType = type || 'file';

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }
      if (!entryPath) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.pathRequired') } });
        return;
      }
      if (type !== undefined && type !== 'file' && type !== 'directory') {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.typeRequired') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const result = await fileSystemService.createEntry(projectRoot, entryPath, entryType);
      res.status(201).json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === 'INVALID_FILE_NAME') {
        res.status(400).json({ error: { code: 'INVALID_FILE_NAME', message: req.t!('fs.error.invalidFileName') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.FILE_ALREADY_EXISTS.code) {
        res.status(FILE_SYSTEM_ERRORS.FILE_ALREADY_EXISTS.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.FILE_ALREADY_EXISTS.code, message: req.t!('fs.error.fileAlreadyExists') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.code, message: req.t!('fs.error.parentNotFound') },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.code, message: req.t!('fs.error.writeError') },
      });
    }
  },

  /**
   * DELETE /api/projects/:projectSlug/fs/delete?path=&force=
   * Delete a file or directory within a project.
   */
  async deleteEntry(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const entryPath = req.query.path as string;
      const force = req.query.force === 'true';

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }
      if (!entryPath) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.pathRequired') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const result = await fileSystemService.deleteEntry(projectRoot, entryPath, force);
      res.json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.code, message: req.t!('fs.error.fileNotFound') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PROTECTED_PATH.code) {
        res.status(FILE_SYSTEM_ERRORS.PROTECTED_PATH.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PROTECTED_PATH.code, message: req.t!('fs.error.protectedPath') },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.code, message: req.t!('fs.error.writeError') },
      });
    }
  },

  /**
   * POST /api/projects/:projectSlug/fs/copy?sourcePath=&destinationPath=
   * Copy a file or directory within a project.
   */
  async copyEntry(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const sourcePath = req.query.sourcePath as string;
      const destinationPath = req.query.destinationPath as string;

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }
      if (!sourcePath) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.pathRequired') } });
        return;
      }
      if (!destinationPath) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.newPathRequired') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const result = await fileSystemService.copyEntry(projectRoot, sourcePath, destinationPath);
      res.status(201).json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === 'INVALID_FILE_NAME') {
        res.status(400).json({ error: { code: 'INVALID_FILE_NAME', message: req.t!('fs.error.invalidFileName') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.code, message: req.t!('fs.error.fileNotFound') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.COPY_TARGET_EXISTS.code) {
        res.status(FILE_SYSTEM_ERRORS.COPY_TARGET_EXISTS.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.COPY_TARGET_EXISTS.code, message: req.t!('fs.error.copyTargetExists') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.COPY_TOO_LARGE.code) {
        res.status(FILE_SYSTEM_ERRORS.COPY_TOO_LARGE.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.COPY_TOO_LARGE.code, message: req.t!('fs.error.copyTooLarge') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.code, message: req.t!('fs.error.parentNotFound') },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.code, message: req.t!('fs.error.writeError') },
      });
    }
  },

  /**
   * POST /api/projects/:projectSlug/fs/upload?path=
   * Upload files to a directory within a project.
   */
  async uploadFiles(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const targetDir = (req.query.path as string) || '.';

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }

      const files = req.files as Express.Multer.File[] | undefined;
      if (!files || files.length === 0) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.filesRequired') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const result = await fileSystemService.uploadFiles(projectRoot, targetDir, files);
      res.status(201).json(result);
    } catch (error) {
      // Multer already wrote the temp files before this handler ran; the
      // service's own cleanup only runs when it is reached. An error before
      // or inside the service must not strand up to 10×10MB in the OS temp
      // dir — unlink best-effort (ENOENT after the service's cleanup is fine).
      const uploaded = (req.files as Express.Multer.File[] | undefined) ?? [];
      await Promise.allSettled(
        uploaded.filter((f) => f.path).map((f) => fsPromises.unlink(f.path).catch(() => {})),
      );
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === 'INVALID_FILE_NAME') {
        res.status(400).json({ error: { code: 'INVALID_FILE_NAME', message: req.t!('fs.error.invalidFileName') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.FILE_ALREADY_EXISTS.code) {
        res.status(FILE_SYSTEM_ERRORS.FILE_ALREADY_EXISTS.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.FILE_ALREADY_EXISTS.code, message: req.t!('fs.error.fileAlreadyExists') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.code, message: req.t!('fs.error.directoryNotFound') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.NOT_A_DIRECTORY.code) {
        res.status(FILE_SYSTEM_ERRORS.NOT_A_DIRECTORY.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.NOT_A_DIRECTORY.code, message: req.t!('fs.error.notADirectory') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.UPLOAD_ERROR.code) {
        res.status(FILE_SYSTEM_ERRORS.UPLOAD_ERROR.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.UPLOAD_ERROR.code, message: req.t!('fs.error.uploadError') },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.code, message: req.t!('fs.error.writeError') },
      });
    }
  },

  /**
   * PATCH /api/projects/:projectSlug/fs/rename?path=&newPath=
   * Rename a file or directory within a project.
   */
  async renameEntry(req: Request, res: Response): Promise<void> {
    try {
      const { projectSlug } = req.params;
      const entryPath = req.query.path as string;
      const newPath = req.query.newPath as string;

      if (!projectSlug) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.slugRequired') } });
        return;
      }
      if (!entryPath) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.pathRequired') } });
        return;
      }
      if (!newPath) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: req.t!('fs.validation.newPathRequired') } });
        return;
      }

      const projectRoot = await projectService.resolveOriginalPath(projectSlug);
      const result = await fileSystemService.renameEntry(projectRoot, entryPath, newPath);
      res.json(result);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'PROJECT_NOT_FOUND') {
        res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: req.t!('project.error.notFound') } });
        return;
      }
      if (nodeError.code === 'INVALID_FILE_NAME') {
        res.status(400).json({ error: { code: 'INVALID_FILE_NAME', message: req.t!('fs.error.invalidFileName') } });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code) {
        res.status(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: req.t!('fs.error.pathTraversal') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.FILE_NOT_FOUND.code, message: req.t!('fs.error.fileNotFound') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.RENAME_TARGET_EXISTS.code) {
        res.status(FILE_SYSTEM_ERRORS.RENAME_TARGET_EXISTS.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.RENAME_TARGET_EXISTS.code, message: req.t!('fs.error.renameTargetExists') },
        });
        return;
      }
      if (nodeError.code === FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.code) {
        res.status(FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.httpStatus).json({
          error: { code: FILE_SYSTEM_ERRORS.PARENT_NOT_FOUND.code, message: req.t!('fs.error.parentNotFound') },
        });
        return;
      }
      res.status(FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.httpStatus).json({
        error: { code: FILE_SYSTEM_ERRORS.FS_WRITE_ERROR.code, message: req.t!('fs.error.writeError') },
      });
    }
  },

  /**
   * POST /api/projects/:projectSlug/fs/html-preview
   * Echo HTML content back with a relaxed CSP so external resources
   * (Google Fonts, CDN scripts/stylesheets) load inside a sandboxed iframe.
   * With the previewed file's `path`, relative references (`./style.css`,
   * `./logo.png`) resolve against a short-lived, read-only token for that file's
   * folder (RU-12.2 v2 #22) — the sandbox has no origin, so no cookie would let
   * them through.
   */
  async htmlPreview(req: Request, res: Response): Promise<void> {
    const content = req.body?.content;
    if (typeof content !== 'string') {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'content field required' } });
      return;
    }

    // BS-49: how far the person let this preview out of its isolation, after a warning —
    // honoured only while the security-override switch is on; otherwise the standard sandbox.
    const requested = req.body?.access;
    const access: HtmlPreviewAccess =
      (requested === 'data' || requested === 'outside' || requested === 'secrets' || requested === 'full') && (await isSecurityOverrideOn())
        ? requested
        : 'standard';
    // The editor's id for this preview (its frame name) — lets it take the grant back later.
    const rawPreviewId = req.body?.previewId;
    const previewId = typeof rawPreviewId === 'string' && /^[\w-]{1,100}$/.test(rawPreviewId) ? rawPreviewId : undefined;
    const scope = {
      data: access !== 'standard',
      outside: access === 'outside' || access === 'secrets' || access === 'full',
      secrets: access === 'secrets' || access === 'full',
      previewId,
    };

    let assetBase: string | null = null;
    const filePath = req.body?.path;
    if (typeof filePath === 'string' && filePath) {
      try {
        const projectRoot = await projectService.resolveOriginalPath(req.params.projectSlug);
        // Same rules as reading the file itself.
        const absolutePath = await validateReadPathOnDisk(projectRoot, filePath);
        // A file on a network share (opened after a warning) gets no folder grant: that
        // warning opened the file, not its share folder for a page's assets (BS-49 QA SEC-007).
        if (!networkSharePath(absolutePath)) {
          const folder = path.dirname(absolutePath);
          assetBase = htmlPreviewAssetBase(grantHtmlPreviewFolder(folder, Date.now(), scope), scope.outside ? folder : undefined);
        }
      } catch {
        // Unknown project or a refused path — the preview still renders, without local assets.
      }
    }

    const baseTag = (assetBase ? `<base href="${assetBase}" target="_blank">` : '<base target="_blank">') + HTML_PREVIEW_SUPPORT_SCRIPT;
    let result = content;
    // `<head>` only — not `<header>`, which lives in the body.
    const headTag = /<head(?:\s[^>]*)?>/i;
    if (headTag.test(result)) {
      result = result.replace(headTag, (tag) => tag + baseTag);
    } else {
      // `<head>` may be omitted: the parser opens the implied head for a <base>.
      // Insert it after the prolog (BOM, comments, doctype) and the <html> start tag —
      // anything ahead of the doctype would put the preview in quirks mode.
      const prolog = /^\uFEFF?(?:\s|<!--[\s\S]*?-->)*(?:<!doctype[^>]*>)?(?:\s|<!--[\s\S]*?-->)*(?:<html(?:\s[^>]*)?>)?/i;
      const at = prolog.exec(result)![0].length;
      result = result.slice(0, at) + baseTag + result.slice(at);
    }

    result += `<script>
document.addEventListener('click', function(e) {
  var el = e.target;
  while (el && el.tagName !== 'A') el = el.parentElement;
  if (!el || !el.href) return;
  var raw = el.getAttribute('href') || '';
  if (raw.charAt(0) === '#') {
    // In-page link: the base URL points at the asset folder, so let it scroll here instead.
    e.preventDefault();
    var id = decodeURIComponent(raw.slice(1));
    var target = id ? (document.getElementById(id) || document.getElementsByName(id)[0]) : document.body;
    if (target) target.scrollIntoView();
    return;
  }
  if (el.protocol === location.protocol && el.hostname === location.hostname
      && el.pathname === location.pathname) return;
  e.preventDefault();
  e.stopPropagation();
  window.open(el.href, '_blank', 'noopener');
}, true);
</script>`;

    // The response carries its own sandbox (same flags as the editor's iframe, never
    // allow-same-origin): the iframe's sandbox only holds if the response lands in that iframe,
    // and the previewed document can hand the iframe's name to another same-origin window
    // (RU-12.2 v2 verify13 #31).
    // BS-49: `full` — the person let this preview run as Hammoc itself, after a warning — is
    // the one case served without the sandbox (the editor's iframe adds allow-same-origin).
    res.setHeader('Content-Security-Policy',
      (access === 'full' ? '' : 'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms; ') +
      "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:; " +
      "font-src * data:; style-src * 'unsafe-inline'; " +
      "img-src * data: blob:; script-src * 'unsafe-inline' 'unsafe-eval'");
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(result);
  },
};
