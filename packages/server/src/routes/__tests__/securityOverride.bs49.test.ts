/**
 * Story BS-49 — openings past a security block, after the person's warning dialog. Every
 * one is refused while the security-override switch is off (the server judges, not the
 * screen); with it on: the HTML preview's access levels, a network share grant, and the
 * external image relay.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const overrideOn = vi.hoisted(() => ({ value: false }));
vi.mock('../../services/securityOverride.js', () => ({ isSecurityOverrideOn: async () => overrideOn.value }));

// DNS without the network: one public-looking name that points at loopback, everything else public.
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (host: string) => {
    const answers: Record<string, string> = {
      'loopback.example': '127.0.0.1',
      localhost: '127.0.0.1',
      'app.localhost': '127.0.0.1',
      'admin.localhost': '10.0.0.7', // a resolver answering a *.localhost name with something else
    };
    return [{ address: answers[host] ?? '93.184.216.34', family: 4 }];
  }),
}));

const projectRootRef = vi.hoisted(() => ({ value: '' }));
vi.mock('../../services/projectService.js', () => ({
  projectService: { resolveOriginalPath: async () => projectRootRef.value },
}));

import fileSystemRoutes from '../fileSystem.js';
import htmlPreviewAssetRoutes from '../htmlPreviewAssets.js';
import { HTML_PREVIEW_ASSET_ROUTE, resetHtmlPreviewGrantsForTests, revokeHtmlPreviewGrants } from '../../services/htmlPreviewAssetService.js';
import { validateReadPath } from '../../middleware/pathGuard.js';
import {
  grantNetworkShare,
  isGrantableNetworkShare,
  isGrantedNetworkShare,
  resetNetworkShareGrantsForTests,
  revokeNetworkShareGrants,
} from '../../utils/networkShareGrants.js';
import { isNonPublicAddress } from '../../controllers/fileSystemController.js';

let tmp: string;
let project: string;
let app: express.Application;

beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bs49-')));
  project = path.join(tmp, 'project');
  await fs.mkdir(path.join(project, 'site'), { recursive: true });
  await fs.writeFile(path.join(project, 'site', 'index.html'), '<html><head></head><body></body></html>');
  await fs.writeFile(path.join(project, 'site', 'data.json'), '{"ok":1}');
  await fs.writeFile(path.join(project, 'site', '.env'), 'KEY=secret');
  await fs.writeFile(path.join(project, 'shared.css'), 'body{}');
  projectRootRef.value = project;
  app = express();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app.use((req: any, _res: any, next: any) => { req.t = (k: string) => k; next(); });
  app.use(HTML_PREVIEW_ASSET_ROUTE, htmlPreviewAssetRoutes);
  app.use('/api/projects', fileSystemRoutes);
});

afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  overrideOn.value = false;
  resetHtmlPreviewGrantsForTests();
  resetNetworkShareGrantsForTests();
  vi.unstubAllGlobals();
});

async function preview(access?: string) {
  const res = await request(app)
    .post('/api/projects/p/fs/html-preview')
    .type('form')
    .send({ content: '<html><head></head><body>x</body></html>', path: 'site/index.html', ...(access ? { access } : {}) });
  const base = /<base href="([^"]+)"/.exec(res.text)?.[1] ?? '';
  return { res, base };
}

describe('HTML preview access levels', () => {
  it('stays sandboxed and folder-only when the switch is off, whatever is asked', async () => {
    const { res, base } = await preview('full');
    expect(res.headers['content-security-policy']).toMatch(/^sandbox /);
    expect(base).not.toContain('/abs/');
    const data = await request(app).get(`${base}data.json`);
    expect(data.status).toBe(200);
    expect(data.headers['access-control-allow-origin']).toBeUndefined();
    expect((await request(app).get(`${base}.env`)).status).toBe(404);
  });

  it('puts the storage stand-in and the blocked-request report at the top of every preview', async () => {
    const { res } = await preview();
    const head = res.text.slice(0, res.text.indexOf('<body>'));
    expect(head).toContain("'localStorage', 'sessionStorage'");
    expect(head).toContain('hammocPreviewBlocked');
  });

  it('data: every file in the folder is readable by scripts, hidden ones still not', async () => {
    overrideOn.value = true;
    const { res, base } = await preview('data');
    expect(res.headers['content-security-policy']).toMatch(/^sandbox /);
    const data = await request(app).get(`${base}data.json`);
    expect(data.headers['access-control-allow-origin']).toBe('*');
    expect((await request(app).get(`${base}.env`)).status).toBe(404);
  });

  it('outside: the base spells the absolute folder, so parents and hidden files are served', async () => {
    overrideOn.value = true;
    const { base } = await preview('outside');
    expect(base).toContain('/abs/');
    const hidden = await request(app).get(`${base}.env`).buffer(true).parse((r, cb) => { const c: Buffer[] = []; r.on('data', (x: Buffer) => c.push(x)); r.on('end', () => cb(null, Buffer.concat(c))); });
    expect(hidden.status).toBe(200);
    expect(String(hidden.body)).toBe('KEY=secret');
    // `../shared.css` as the browser resolves it against the absolute-path base
    const parent = new URL('../shared.css', `http://h${base}`).pathname;
    const res = await request(app).get(parent);
    expect(res.status).toBe(200);
    expect(res.text).toBe('body{}');
  });

  it('full: served without the sandbox', async () => {
    overrideOn.value = true;
    const { res } = await preview('full');
    expect(res.headers['content-security-policy']).not.toMatch(/sandbox/);
  });
});

describe('network share grant', () => {
  it('is refused while the switch is off, and reads stay refused', async () => {
    const res = await request(app).post('/api/projects/p/fs/network-grant').send({ path: '\\\\nas\\share\\a.txt' });
    expect(res.status).toBe(403);
    expect(() => validateReadPath(project, '\\\\nas\\share\\a.txt')).toThrow();
  });

  it.runIf(process.platform === 'win32')('with the switch on opens that path (and below it) for reading, never a device path', async () => {
    overrideOn.value = true;
    expect((await request(app).post('/api/projects/p/fs/network-grant').send({ path: '//nas/share/docs' })).status).toBe(200);
    expect(validateReadPath(project, '\\\\nas\\share\\docs\\a.txt')).toBe('\\\\nas\\share\\docs\\a.txt');
    expect(() => validateReadPath(project, '\\\\nas\\other\\a.txt')).toThrow();
    expect((await request(app).post('/api/projects/p/fs/network-grant').send({ path: '\\\\?\\C:\\x' })).status).toBe(400);
    expect((await request(app).post('/api/projects/p/fs/network-grant').send({ path: 'D:/repo/x' })).status).toBe(400);
  });

  it('never grants a pipe, mailslot or IPC share, nor any share off Windows (QA SEC-006, REL-001)', async () => {
    for (const p of ['\\\\localhost\\pipe\\x', '//host/MAILSLOT/x', '\\\\host\\IPC$\\x']) {
      expect(isGrantableNetworkShare(p, 'win32'), p).toBe(false);
    }
    expect(isGrantableNetworkShare('\\\\nas\\share\\a.txt', 'win32')).toBe(true);
    expect(isGrantableNetworkShare('\\\\nas\\share\\a.txt', 'linux')).toBe(false);
    overrideOn.value = true;
    expect((await request(app).post('/api/projects/p/fs/network-grant').send({ path: '\\\\localhost\\pipe\\x' })).status).toBe(400);
  });

  it('switch off takes every grant back at once (QA SEC-001)', () => {
    grantNetworkShare('\\\\nas\\share\\a.txt');
    revokeNetworkShareGrants();
    expect(isGrantedNetworkShare('\\\\nas\\share\\a.txt')).toBe(false);
  });
});

describe('preview grants are taken back', () => {
  it('by the preview they were minted for, and all elevated ones at switch-off (QA SEC-001)', async () => {
    overrideOn.value = true;
    const send = (access: string, previewId: string) => request(app).post('/api/projects/p/fs/html-preview').type('form')
      .send({ content: '<html><head></head><body></body></html>', path: 'site/index.html', access, previewId });
    const base = async (access: string, id: string) => /<base href="([^"]+)"/.exec((await send(access, id)).text)![1];
    const a = await base('data', 'hammoc-html-preview-a');
    const b = await base('standard', 'hammoc-html-preview-b');
    const c = await base('outside', 'hammoc-html-preview-c');
    expect((await request(app).post('/api/projects/p/fs/html-preview/revoke').send({ previewId: 'hammoc-html-preview-a' })).status).toBe(200);
    expect((await request(app).get(`${a}data.json`)).status).toBe(404);
    expect((await request(app).get(`${b}data.json`)).status).toBe(200);
    revokeHtmlPreviewGrants('elevated');
    expect((await request(app).get(`${c}data.json`)).status).toBe(404);
    expect((await request(app).get(`${b}data.json`)).status).toBe(200);
  });

  it("outside never reads Hammoc's own data folder (QA SEC-005)", async () => {
    overrideOn.value = true;
    const home = path.join(tmp, 'home');
    await fs.mkdir(path.join(home, '.hammoc'), { recursive: true });
    await fs.writeFile(path.join(home, '.hammoc', 'config.json'), '{"secret":1}');
    const before = process.env.HAMMOC_HOME_OVERRIDE;
    process.env.HAMMOC_HOME_OVERRIDE = home;
    try {
      const res = await request(app).post('/api/projects/p/fs/html-preview').type('form')
        .send({ content: '<html><head></head><body></body></html>', path: 'site/index.html', access: 'outside' });
      const assetBase = /<base href="([^"]+)"/.exec(res.text)![1];
      const token = assetBase.split('/')[3];
      const abs = path.join(home, '.hammoc', 'config.json').split(/[\\/]/).filter(Boolean).join('/');
      expect((await request(app).get(`${HTML_PREVIEW_ASSET_ROUTE}/${token}/abs/${abs}`)).status).toBe(404);
      // An HTML file inside Hammoc's data, previewed at the data level, reads nothing there either (QA SEC-009).
      await fs.writeFile(path.join(home, '.hammoc', 'page.html'), '<html></html>');
      projectRootRef.value = home;
      try {
        const inside = await request(app).post('/api/projects/p/fs/html-preview').type('form')
          .send({ content: '<html><head></head><body></body></html>', path: path.join(home, '.hammoc', 'page.html'), access: 'data' });
        const insideBase = /<base href="([^"]+)"/.exec(inside.text)![1];
        expect((await request(app).get(`${insideBase}config.json`)).status).toBe(404);
      } finally {
        projectRootRef.value = project;
      }
    } finally {
      if (before === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
      else process.env.HAMMOC_HOME_OVERRIDE = before;
    }
  });

  // Owner decision 2026-12-23: what is better blocked stays blocked by default — the warning's
  // "sensitive files" level opens it.
  it('sensitive places stay blocked at outside and open only at the secrets level', async () => {
    overrideOn.value = true;
    const home = path.join(tmp, 'home2');
    await fs.mkdir(path.join(home, '.ssh'), { recursive: true });
    await fs.mkdir(path.join(home, '.hammoc'), { recursive: true });
    await fs.writeFile(path.join(home, '.ssh', 'id_rsa'), 'KEY');
    await fs.writeFile(path.join(home, '.hammoc', 'config.json'), '{"secret":1}');
    const before = process.env.HAMMOC_HOME_OVERRIDE;
    process.env.HAMMOC_HOME_OVERRIDE = home;
    const asset = async (access: string, file: string) => {
      const res = await request(app).post('/api/projects/p/fs/html-preview').type('form')
        .send({ content: '<html><head></head><body></body></html>', path: 'site/index.html', access });
      const token = /<base href="([^"]+)"/.exec(res.text)![1].split('/')[3];
      return request(app).get(`${HTML_PREVIEW_ASSET_ROUTE}/${token}/abs/${file.split(/[\\/]/).filter(Boolean).join('/')}`);
    };
    try {
      for (const file of [path.join(home, '.ssh', 'id_rsa'), path.join(home, '.hammoc', 'config.json')]) {
        expect((await asset('outside', file)).status, file).toBe(404);
        expect((await asset('secrets', file)).status, file).toBe(200);
      }
      // The secrets level still asks the switch.
      overrideOn.value = false;
      expect((await asset('secrets', path.join(home, '.ssh', 'id_rsa'))).status).toBe(404);
    } finally {
      if (before === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
      else process.env.HAMMOC_HOME_OVERRIDE = before;
    }
  });
});

describe('external image relay', () => {
  const relay = (url: string, headers: Record<string, string> = { 'X-Hammoc-Relay': '1' }) => {
    const req = request(app).get(`/api/projects/p/external-image?url=${encodeURIComponent(url)}`);
    for (const [k, v] of Object.entries(headers)) req.set(k, v);
    return req;
  };
  const binary = (req: request.Test) => req.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });

  it('is refused while the switch is off', async () => {
    expect((await relay('https://example.com/a.png')).status).toBe(403);
  });

  it("answers only Hammoc's own screen: no relay header, or a cross-site/same-site page, is refused (QA SEC-002)", async () => {
    overrideOn.value = true;
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    expect((await relay('https://example.com/a.png', {})).status).toBe(403);
    expect((await relay('https://example.com/a.png', { 'X-Hammoc-Relay': '1', 'Sec-Fetch-Site': 'same-site' })).status).toBe(403);
    expect((await relay('https://example.com/a.png', { 'X-Hammoc-Relay': '1', 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('relays an image, refuses a non-image or a non-http address', async () => {
    overrideOn.value = true;
    vi.stubGlobal('fetch', vi.fn(async (u: URL) => (String(u).endsWith('.png')
      ? new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } })
      : new Response('<html>', { headers: { 'content-type': 'text/html' } }))));
    const ok = await binary(relay('https://93.184.216.34/a.png', { 'X-Hammoc-Relay': '1', 'Sec-Fetch-Site': 'same-origin' }));
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toBe('image/png');
    expect(ok.headers['content-security-policy']).toBe('sandbox');
    expect([...(ok.body as Buffer)]).toEqual([1, 2, 3]);
    expect((await relay('https://93.184.216.34/page')).status).toBe(415);
    expect((await relay('file:///etc/passwd')).status).toBe(400);
  });

  it('follows a redirect to a public address, refuses one to a private, loopback or metadata address (QA SEC-003)', async () => {
    overrideOn.value = true;
    const hops: Record<string, string> = {
      'https://93.184.216.34/pub': 'https://93.184.216.35/a.png',
      'https://93.184.216.34/meta': 'http://169.254.169.254/latest/meta-data',
      'https://93.184.216.34/lan': 'http://10.0.0.5/x.png',
      'https://93.184.216.34/loop': 'http://127.0.0.1:3000/x.png',
    };
    vi.stubGlobal('fetch', vi.fn(async (u: URL) => {
      const next = hops[String(u)];
      if (next) return new Response(null, { status: 302, headers: { location: next } });
      return new Response(new Uint8Array([9]), { headers: { 'content-type': 'image/png' } });
    }));
    expect((await binary(relay('https://93.184.216.34/pub'))).status).toBe(200);
    for (const p of ['meta', 'lan', 'loop']) expect((await relay(`https://93.184.216.34/${p}`)).status, p).toBe(502);
  });

  it('refuses an image announced or streamed past 20 MB (AC 6)', async () => {
    overrideOn.value = true;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1]), {
      headers: { 'content-type': 'image/png', 'content-length': String(21 * 1024 * 1024) },
    })));
    expect((await relay('https://93.184.216.34/big.png')).status).toBe(415);
  });

  it('classifies addresses by value, in any spelling (QA SEC-003 re-review)', () => {
    for (const a of [
      '10.1.2.3', '172.16.0.1', '192.168.1.1', '127.0.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
      '198.18.0.1', '192.0.0.8', '224.0.0.1', '240.0.0.1', '255.255.255.255',
      '::1', '::', 'fd00::1', 'fe80::1', 'ff02::1',
      // IPv4 carried in IPv6 — dotted and hex (the URL parser rewrites the former to the latter)
      '::ffff:10.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '::127.0.0.1', '::7f00:1',
      '64:ff9b::7f00:1', '64:ff9b::a9fe:a9fe', '2002:7f00:1::', '2002:a9fe:a9fe::1',
    ]) {
      expect(isNonPublicAddress(a), a).toBe(true);
    }
    for (const a of ['93.184.216.34', '8.8.8.8', '2606:4700::1111', '::ffff:5db8:d822', '2002:5db8:d822::1']) {
      expect(isNonPublicAddress(a), a).toBe(false);
    }
  });

  it('refuses a redirect to a hex-spelled mapped loopback (QA SEC-003 re-review)', async () => {
    overrideOn.value = true;
    vi.stubGlobal('fetch', vi.fn(async (u: URL) => (String(u) === 'https://93.184.216.34/hop'
      ? new Response(null, { status: 302, headers: { location: 'http://[::ffff:127.0.0.1]:3000/x.png' } })
      : new Response(new Uint8Array([9]), { headers: { 'content-type': 'image/png' } }))));
    expect((await relay('https://93.184.216.34/hop')).status).toBe(502);
  });

  it('resolves an approved name too — a public-looking one pointing at loopback is refused (QA SEC-010)', async () => {
    overrideOn.value = true;
    const fetchSpy = vi.fn(async () => new Response(new Uint8Array([9]), { headers: { 'content-type': 'image/png' } }));
    vi.stubGlobal('fetch', fetchSpy);
    expect((await relay('http://loopback.example/a.png')).status).toBe(502);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('relays an approved localhost image — the warning showed it is this machine (owner 2026-12-23)', async () => {
    overrideOn.value = true;
    vi.stubGlobal('fetch', vi.fn(async (u: URL) => (String(u) === 'http://localhost:5173/hop'
      ? new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9/elsewhere.png' } })
      : new Response(new Uint8Array([9]), { headers: { 'content-type': 'image/png' } }))));
    expect((await relay('http://localhost:5173/a.png')).status).toBe(200);
    expect((await relay('http://app.localhost:3000/a.png')).status).toBe(200);
    // A redirect from it to another non-public host is still refused.
    expect((await relay('http://localhost:5173/hop')).status).toBe(502);
    // A *.localhost name a resolver points elsewhere is checked like any name (QA SEC-012).
    expect((await relay('http://admin.localhost/x.png')).status).toBe(502);
  });

  it('refuses an SVG (QA SEC-008)', async () => {
    overrideOn.value = true;
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } })));
    expect((await relay('https://93.184.216.34/a.svg')).status).toBe(415);
  });
});

describe('preview support script (AC 3, 5)', () => {
  it('gives the page a working localStorage and reports a refused script read to the editor', async () => {
    const { JSDOM } = await import('jsdom');
    const res = await request(app).post('/api/projects/p/fs/html-preview').type('form')
      .send({ content: '<html><head></head><body></body></html>', path: 'site/index.html' });
    const base = /<base href="([^"]+)"/.exec(res.text)![1];
    const dom = new JSDOM(res.text, { url: 'http://h/api/projects/p/fs/html-preview', runScripts: 'dangerously' });
    const w = dom.window as unknown as Window & typeof globalThis;
    w.localStorage.setItem('k', 'v');
    expect(w.localStorage.getItem('k')).toBe('v');
    const posted: unknown[] = [];
    w.parent.postMessage = ((m: unknown) => posted.push(m)) as typeof w.postMessage;
    // A fetch the browser refuses (CORS) rejects — the wrapper reports it by kind.
    (w as unknown as { fetch: typeof fetch }).fetch = (() => Promise.reject(new TypeError('cors'))) as typeof fetch;
    dom.window.eval(res.text.match(/<script>\(function \(\) \{[\s\S]*?\}\)\(\);<\/script>/)![0].replace(/^<script>|<\/script>$/g, ''));
    await w.fetch('data.json').catch(() => undefined);
    await w.fetch('../secret.txt').catch(() => undefined);
    await w.fetch('/api/html-preview-assets/t/abs/home/u/.ssh/id_rsa').catch(() => undefined);
    // Windows spells names in any case; a malformed escape must not break the page's own error.
    await w.fetch('/api/html-preview-assets/t/abs/C:/Users/u/AppData/Roaming/GCloud/creds.db').catch(() => undefined);
    await w.fetch('/api/html-preview-assets/t/abs/C:/Users/u/%E0%A4%A/x').catch((e: Error) => posted.push(`page error: ${e.message}`));
    // A page asset (an <img>) refused at a sensitive place is reported too (QA UX-002).
    const img = w.document.createElement('img');
    img.src = '/api/html-preview-assets/t/abs/home/u/.SSH/known.png';
    w.document.body.appendChild(img);
    img.dispatchEvent(new w.Event('error'));
    // (The page already ran the script once and the test ran it again, so the window-level
    // error listener is there twice — the asset report is checked by presence, not count.)
    expect(posted.slice(0, 6)).toEqual([
      { hammocPreviewBlocked: 'data', url: 'data.json' },
      { hammocPreviewBlocked: 'outside', url: '../secret.txt' },
      { hammocPreviewBlocked: 'secrets', url: '/api/html-preview-assets/t/abs/home/u/.ssh/id_rsa' },
      { hammocPreviewBlocked: 'secrets', url: '/api/html-preview-assets/t/abs/C:/Users/u/AppData/Roaming/GCloud/creds.db' },
      { hammocPreviewBlocked: 'outside', url: '/api/html-preview-assets/t/abs/C:/Users/u/%E0%A4%A/x' },
      'page error: cors',
    ]);
    expect(posted.slice(6)).toContainEqual({ hammocPreviewBlocked: 'secrets', url: 'http://h/api/html-preview-assets/t/abs/home/u/.SSH/known.png' });
    expect(base).toContain('/api/html-preview-assets/');
    dom.window.close();
  });
});
