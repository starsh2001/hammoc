/**
 * HTML preview relative assets — RU-12.2 v2 #22 (owner decision 2026-10-27).
 *
 * The preview iframe is an opaque-origin sandbox, so its requests carry no
 * session cookie. Relative `./style.css`/`./logo.png` resolve against a
 * short-lived, read-only token for the previewed file's folder. These tests pin
 * the token's scope (that folder only, no traversal, no link escape), its
 * lifetime, and that the real app serves it without a session.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

vi.mock('../../services/authConfigService.js', () => ({
  getCurrentSecretVersion: () => 1,
  AuthConfigService: vi.fn().mockImplementation(() => ({
    getSessionSecret: vi.fn().mockResolvedValue('test-secret-key-for-html-preview-tests'),
    verifyPassword: vi.fn().mockResolvedValue(false),
  })),
}));

const projectRootRef = vi.hoisted(() => ({ value: '' }));
vi.mock('../../services/projectService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/projectService.js')>();
  return {
    ...actual,
    projectService: new Proxy(actual.projectService, {
      get(target, prop, receiver) {
        if (prop === 'resolveOriginalPath') return async () => projectRootRef.value;
        return Reflect.get(target, prop, receiver);
      },
    }),
  };
});

import { fileSystemController } from '../../controllers/fileSystemController.js';
import htmlPreviewAssetRoutes from '../htmlPreviewAssets.js';
import {
  HTML_PREVIEW_ASSET_MAX_GRANTS,
  HTML_PREVIEW_ASSET_ROUTE,
  HTML_PREVIEW_ASSET_TTL_MS,
  grantHtmlPreviewFolder,
  resetHtmlPreviewGrantsForTests,
  resolveHtmlPreviewAsset,
} from '../../services/htmlPreviewAssetService.js';

let tmp: string;
let project: string;
let site: string;

beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ru122-html-')));
  project = path.join(tmp, 'project');
  site = path.join(project, 'site');
  await fs.mkdir(path.join(site, 'img'), { recursive: true });
  await fs.writeFile(path.join(site, 'index.html'), '<html><head></head><body><link rel="stylesheet" href="./style.css"></body></html>');
  await fs.writeFile(path.join(site, 'style.css'), 'body { color: red; }');
  await fs.writeFile(path.join(site, 'img', 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  await fs.writeFile(path.join(project, 'secret.txt'), 'project secret');
  await fs.writeFile(path.join(tmp, 'outside.txt'), 'outside secret');
  // A link inside the folder that leads out of it.
  await fs.symlink(tmp, path.join(site, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  // RU-12.2 v2 verify5 new-1: secrets and data next to the page, plus a visible link to a hidden folder.
  await fs.mkdir(path.join(site, '.git'), { recursive: true });
  await fs.writeFile(path.join(site, '.env'), 'OPENAI_API_KEY=sk-test');
  await fs.writeFile(path.join(site, '.git', 'config'), '[remote "origin"]\n\turl = https://user:token@example.com/r.git');
  await fs.writeFile(path.join(site, 'data.json'), '{"secret":true}');
  await fs.writeFile(path.join(site, 'probe.woff2'), 'wOF2');
  await fs.symlink(path.join(site, '.git'), path.join(site, 'cfg'), process.platform === 'win32' ? 'junction' : 'dir');
  projectRootRef.value = project;
});

afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  resetHtmlPreviewGrantsForTests();
});

function previewApp() {
  const app = express();
  app.post('/api/projects/:projectSlug/fs/html-preview', express.urlencoded({ extended: false }), fileSystemController.htmlPreview);
  app.use(HTML_PREVIEW_ASSET_ROUTE, htmlPreviewAssetRoutes);
  return app;
}

async function previewBase(app: express.Express, filePath = 'site/index.html', content = '<html><head><title>t</title></head><body></body></html>') {
  const res = await request(app).post('/api/projects/demo/fs/html-preview').type('form').send({ content, path: filePath });
  expect(res.status).toBe(200);
  const match = /<base href="([^"]+)"/.exec(res.text);
  return { res, base: match?.[1] };
}

describe('HTML preview base URL (RU-12.2 v2 #22)', () => {
  it('points relative references at a token for the previewed file\'s folder', async () => {
    const app = previewApp();
    const { base } = await previewBase(app);
    expect(base).toMatch(new RegExp(`^${HTML_PREVIEW_ASSET_ROUTE}/[A-Za-z0-9_-]{20,}/$`));

    const css = await request(app).get(`${base}style.css`);
    expect(css.status).toBe(200);
    expect(css.text).toBe('body { color: red; }');
    expect(css.headers['content-type']).toMatch(/text\/css/);

    const nested = await request(app).get(`${base}img/logo.svg`);
    expect(nested.status).toBe(200);
    // A document type opened on its own must not run with the app's origin.
    expect(nested.headers['content-security-policy']).toBe('sandbox');
  });

  // RU-12.2 v2 verify13 #31: the preview must stay sandboxed even when it lands outside the
  // editor's iframe (a popup the previewed document opened under the iframe's name).
  it('sandboxes the preview response itself, without same-origin access', async () => {
    const { res } = await previewBase(previewApp());
    const directives = String(res.headers['content-security-policy']).split(';').map((d) => d.trim().split(/\s+/));
    const sandbox = directives.find((d) => d[0] === 'sandbox');
    expect(sandbox).toBeDefined();
    expect(sandbox!.slice(1).sort()).toEqual(['allow-forms', 'allow-popups', 'allow-popups-to-escape-sandbox', 'allow-scripts']);
  });

  it('adds the base to a document without a head', async () => {
    const app = previewApp();
    const res = await request(app).post('/api/projects/demo/fs/html-preview').type('form').send({ content: '<p>hi</p>', path: 'site/index.html' });
    expect(res.text.startsWith('<base href="')).toBe(true);
  });

  // RU-12.2 v2 verify3 #22 ②: `<header>` is a body element, not the head.
  it('does not mistake <header> for the head', async () => {
    const content = '<!DOCTYPE html><title>t</title><link rel="stylesheet" href="./style.css"><body><header>top</header></body>';
    const { res, base } = await previewBase(previewApp(), 'site/index.html', content);
    expect(base).toBeDefined();
    expect(res.text.indexOf('<base href=')).toBeLessThan(res.text.indexOf('<link rel="stylesheet"'));
    expect(res.text).toContain('<header>top</header>');
  });

  // RU-12.2 v2 verify3 new-1: nothing may precede the doctype, or the preview renders in quirks mode.
  it('keeps the doctype first in a document that omits <head>', async () => {
    const app = previewApp();
    const cases: Array<[string, string]> = [
      ['<!DOCTYPE html><meta charset="utf-8"><body>x</body>', '<!DOCTYPE html><base href="'],
      ['<!doctype html>\n<html lang="en"><body>x</body></html>', '<!doctype html>\n<html lang="en"><base href="'],
      ['﻿<!-- note -->\n<!DOCTYPE html><p>x</p>', '﻿<!-- note -->\n<!DOCTYPE html><base href="'],
    ];
    for (const [content, prefix] of cases) {
      const { res } = await previewBase(app, 'site/index.html', content);
      expect(res.text.startsWith(prefix), content).toBe(true);
    }
  });

  it('keeps in-page #anchors in the document instead of following the asset base', async () => {
    const { res } = await previewBase(previewApp());
    expect(res.text).toContain("raw.charAt(0) === '#'");
  });

  it('gives no asset base when no file path is sent', async () => {
    const res = await request(previewApp())
      .post('/api/projects/demo/fs/html-preview')
      .type('form')
      .send({ content: '<html><head></head></html>' });
    expect(res.text).toContain('<base target="_blank">');
    expect(res.text).not.toContain('<base href=');
  });
});

describe('HTML preview asset token scope (RU-12.2 v2 #22)', () => {
  it('refuses paths that leave the folder', async () => {
    const app = previewApp();
    const { base } = await previewBase(app);
    for (const p of ['..%2Fsecret.txt', '%2E%2E/secret.txt', '..%5Csecret.txt', 'img/..%2F..%2Fsecret.txt']) {
      const res = await request(app).get(`${base}${p}`);
      expect(res.status, p).toBe(404);
    }
    const token = base!.split('/').at(-2)!;
    expect(await resolveHtmlPreviewAsset(token, '../secret.txt')).toBeNull();
    expect(await resolveHtmlPreviewAsset(token, path.join(project, 'secret.txt'))).toBeNull();
    expect(await resolveHtmlPreviewAsset(token, '/etc/passwd')).toBeNull();
    expect(await resolveHtmlPreviewAsset(token, 'C:/Windows/win.ini')).toBeNull();
    expect(await resolveHtmlPreviewAsset(token, 'style.css\0.png')).toBeNull();
  });

  it('refuses a link inside the folder that leads outside it', async () => {
    const app = previewApp();
    const { base } = await previewBase(app);
    const res = await request(app).get(`${base}escape/outside.txt`);
    expect(res.status).toBe(404);
  });

  // RU-12.2 v2 verify5 new-1: the previewed page's scripts could read these and send them out.
  it('never serves hidden entries, however they are named', async () => {
    const app = previewApp();
    const { base } = await previewBase(app);
    for (const p of ['.env', '.git/config', '%2Eenv', '.git%2Fconfig', 'img/../.env', 'cfg/config']) {
      const res = await request(app).get(`${base}${p}`);
      expect(res.status, p).toBe(404);
    }
    const token = base!.split('/').at(-2)!;
    expect(await resolveHtmlPreviewAsset(token, '.git\\config')).toBeNull();
    expect(await resolveHtmlPreviewAsset(token, 'data.json')).not.toBeNull();
  });

  it('refuses unknown tokens, folders and missing files', async () => {
    const app = previewApp();
    const { base } = await previewBase(app);
    expect((await request(app).get(`${HTML_PREVIEW_ASSET_ROUTE}/not-a-token/style.css`)).status).toBe(404);
    expect((await request(app).get(`${base}img`)).status).toBe(404);
    expect((await request(app).get(`${base}missing.css`)).status).toBe(404);
  });

  it('expires after its lifetime', async () => {
    const now = Date.now();
    const token = grantHtmlPreviewFolder(site, now);
    expect(await resolveHtmlPreviewAsset(token, 'style.css', now + HTML_PREVIEW_ASSET_TTL_MS - 1)).not.toBeNull();
    expect(await resolveHtmlPreviewAsset(token, 'style.css', now + HTML_PREVIEW_ASSET_TTL_MS)).toBeNull();
  });

  it('keeps a bounded number of live grants, dropping the oldest', async () => {
    const first = grantHtmlPreviewFolder(site);
    for (let i = 0; i < HTML_PREVIEW_ASSET_MAX_GRANTS; i++) grantHtmlPreviewFolder(site);
    expect(await resolveHtmlPreviewAsset(first, 'style.css')).toBeNull();
  });

  it('is only a read route', async () => {
    const app = previewApp();
    const { base } = await previewBase(app);
    expect((await request(app).put(`${base}style.css`).send('x')).status).toBe(404);
    expect(await fs.readFile(path.join(site, 'style.css'), 'utf8')).toBe('body { color: red; }');
  });
});

describe('HTML preview assets in the real app (RU-12.2 v2 #22)', () => {
  it('serves a token request without a session cookie, and nothing else under /api without one', async () => {
    const { createApp } = await import('../../app.js');
    const app = await createApp();
    const token = grantHtmlPreviewFolder(site);

    const asset = await request(app).get(`${HTML_PREVIEW_ASSET_ROUTE}/${token}/style.css`);
    expect(asset.status).toBe(200);
    expect(asset.text).toBe('body { color: red; }');
    // RU-12.2 v2 verify3 #22 ①: the sandboxed preview is a cross-origin requester — the
    // app-wide `same-origin` resource policy would make the browser drop the response.
    expect(asset.headers['cross-origin-resource-policy']).toBe('cross-origin');

    // RU-12.2 v2 verify4 #22: fonts, module scripts, `crossorigin` links and fetch() go out
    // in CORS mode from the opaque origin — the response needs an allow header, without
    // the credentialed reflection the app-wide CORS middleware gives other routes.
    const corsAsset = await request(app).get(`${HTML_PREVIEW_ASSET_ROUTE}/${token}/style.css`).set('Origin', 'null');
    expect(corsAsset.status).toBe(200);
    expect(corsAsset.headers['access-control-allow-origin']).toBe('*');
    expect(corsAsset.headers['access-control-allow-credentials']).toBeUndefined();

    // RU-12.2 v2 verify5 new-1: only resource types get the allow header — a web font does,
    // a data file does not, so the previewed page's fetch() cannot read it back.
    const font = await request(app).get(`${HTML_PREVIEW_ASSET_ROUTE}/${token}/probe.woff2`).set('Origin', 'null');
    expect(font.status).toBe(200);
    expect(font.headers['access-control-allow-origin']).toBe('*');
    const data = await request(app).get(`${HTML_PREVIEW_ASSET_ROUTE}/${token}/data.json`).set('Origin', 'null');
    expect(data.status).toBe(200);
    expect(data.headers['access-control-allow-origin']).toBeUndefined();
    for (const hidden of ['.env', '.git/config']) {
      const res = await request(app).get(`${HTML_PREVIEW_ASSET_ROUTE}/${token}/${hidden}`).set('Origin', 'null');
      expect(res.status, hidden).toBe(404);
      expect(res.headers['access-control-allow-origin'], hidden).toBeUndefined();
    }

    // The token reaches only this route — the rest of the API still wants a session.
    expect((await request(app).get(`/api/projects/demo/fs/read?path=site/style.css`)).status).toBe(401);
  });

  // The editor posts the HTML to /fs/html-preview with a form. Under `no-referrer` the
  // browser sends that POST with `Origin: null`, the origin guard refuses it, and the
  // refusal's `frame-ancestors 'none'` shows as "localhost refused to connect".
  it('serves the app with a referrer policy that keeps its own form POSTs same-origin', async () => {
    const { createApp } = await import('../../app.js');
    const app = await createApp();
    const res = await request(app).get('/health');
    expect(res.headers['referrer-policy']).toBe('same-origin');
  });
});

// A file opened in full in the editor can be tens of MB (inlined images and video). The
// preview posts that whole text; an over-limit body came back as a JSON 413 under the
// app-wide `frame-ancestors 'none'`, which the browser shows in the frame only as
// "localhost refused to connect".
describe('HTML preview body size', () => {
  it('renders a preview larger than the old 5MB form limit through the real route', async () => {
    const { default: fileSystemRoutes } = await import('../fileSystem.js');
    const app = express();
    app.use('/api/projects', fileSystemRoutes);
    const content = `<html><head></head><body>${'x'.repeat(8 * 1024 * 1024)}</body></html>`;
    const res = await request(app).post('/api/projects/demo/fs/html-preview').type('form').send({ content });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text.length).toBeGreaterThan(8 * 1024 * 1024);
  });
});
