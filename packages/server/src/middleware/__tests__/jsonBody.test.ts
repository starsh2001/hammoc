/**
 * RU-13.1 v2 #3: the app-wide JSON parser (100KB) ran ahead of the routers, and body-parser
 * skips an already-parsed body — so the 5MB file / snippet / harness write parsers never saw a
 * request: a 150KB file save answered 413. The global parser now leaves the self-sizing routes
 * to their own parsers.
 */
import { describe, it, expect } from 'vitest';
import express, { type Request, type Response } from 'express';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { globalJsonParser } from '../jsonBody.js';

const SERVER_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p: string[]) => readFileSync(path.join(SERVER_SRC, ...p), 'utf-8');

/** The app's parser order: global first, then a router with its own route-level parser. */
function makeApp() {
  const app = express();
  app.use(globalJsonParser);
  const echo = (req: Request, res: Response) => res.json({ size: JSON.stringify(req.body ?? null).length });
  const fsRouter = express.Router();
  fsRouter.put('/:projectSlug/fs/write', express.json({ limit: '5mb' }), echo);
  fsRouter.patch('/:projectSlug/fs/rename', echo);
  app.use('/api/projects', fsRouter);
  const snippets = express.Router();
  snippets.put('/:scope/:name', express.json({ limit: '5mb' }), echo);
  snippets.post('/copy', express.json({ limit: '64kb' }), echo);
  app.use('/api/snippets', snippets);
  const harness = express.Router();
  harness.put('/write', express.json({ limit: '5mb' }), echo);
  app.use('/api/harness', harness);
  app.post('/api/other', echo);
  return app;
}

const bodyOf = (kb: number) => ({ content: 'x'.repeat(kb * 1024) });

describe('globalJsonParser', () => {
  it('lets the 5MB route parsers take a body over 100KB (file write, snippet, harness)', async () => {
    const app = makeApp();
    for (const [method, url] of [
      ['put', '/api/projects/p1/fs/write'],
      ['put', '/API/Snippets/user/big'],
      ['put', '/api/harness/write'],
    ] as const) {
      const res = await request(app)[method](url).send(bodyOf(150));
      expect(res.status, url).toBe(200);
      expect(res.body.size, url).toBeGreaterThan(150 * 1024);
    }
  });

  it('a route-level small cap now applies (it was dead behind the global parser)', async () => {
    const res = await request(makeApp()).post('/api/snippets/copy').send(bodyOf(80));
    expect(res.status).toBe(413);
  });

  it('every other route keeps the 100KB default and a parsed body', async () => {
    const app = makeApp();
    expect((await request(app).post('/api/other').send(bodyOf(150))).status).toBe(413);
    const small = await request(app).patch('/api/projects/p1/fs/rename').send({ from: 'a', to: 'b' });
    expect(small.status).toBe(200);
    expect(small.body.size).toBe(JSON.stringify({ from: 'a', to: 'b' }).length);
  });

  it('app.ts mounts it instead of a bare global express.json()', () => {
    const app = read('app.ts');
    expect(app).toMatch(/app\.use\(globalJsonParser\)/);
    expect(app).not.toMatch(/app\.use\(express\.json\(/);
  });

  it('every body-carrying harness / snippets route declares its own parser (the global one skips them)', () => {
    for (const file of ['harness.ts', 'snippets.ts']) {
      const src = read('routes', file);
      const routes = src.match(/router\.(post|put|patch|delete)\([\s\S]*?\);/g) ?? [];
      expect(routes.length, file).toBeGreaterThan(0);
      for (const route of routes) {
        expect(route, `${file}: ${route.split('\n')[0]}`).toMatch(/BodyParser|express\.json\(|handle\w*Upload/);
      }
    }
  });
});
