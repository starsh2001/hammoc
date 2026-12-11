/**
 * RU-09.1.1 v2 #90 (verify104, owner answer Q78 ⓐ): a 1.9.0 screen still open after the upgrade
 * calls the project routes under the POSIX project's old name (`root-…`); after the engine-name
 * rename no folder has that name and the routes answered 404 `Project not found`. Mounted ahead of
 * the relocation guard, the rewrite hands the guard and every router the project's current name.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { legacyProjectSlugRoute } from '../legacyProjectSlug.js';
import { relocationProjectRouteGuard } from '../relocationGuard.js';
import { relocationGate } from '../../services/projectRelocationGate.js';
import { resetLegacySlugAliasesForTests, setLegacySlugAliases, setLegacySlugScan } from '../../utils/legacySlugAliases.js';
import { projectSlugKey } from '../../utils/claudeProjectSlug.js';

const OLD = 'root-projects-upg-main';
const CURRENT = '-root-projects-upg-main';

function app() {
  const a = express();
  a.use('/api/projects', legacyProjectSlugRoute);
  a.use('/api/projects/:projectSlug', relocationProjectRouteGuard);
  const router = express.Router();
  router.post('/validate-path', (_req, res) => res.json({ route: 'validate-path' }));
  router.get('/:projectSlug/prompt-history', (req, res) => res.json({ slug: req.params.projectSlug, q: req.query.x ?? null }));
  router.post('/:projectSlug/settings', (req, res) => res.json({ slug: req.params.projectSlug }));
  a.use('/api/projects', router);
  return a;
}

beforeEach(() => {
  resetLegacySlugAliasesForTests();
  relocationGate.resetForTests();
});

afterEach(() => {
  resetLegacySlugAliasesForTests();
  relocationGate.resetForTests();
});

describe('legacyProjectSlugRoute (#90)', () => {
  it('hands the routers the current name for an old one, sub-path and query kept', async () => {
    setLegacySlugAliases(new Map([[projectSlugKey(OLD), CURRENT]]));
    const res = await request(app()).get(`/api/projects/${OLD}/prompt-history?x=1`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ slug: CURRENT, q: '1' });
  });

  it('the relocation guard judges the current name: a moving project refuses the old name\'s writes', async () => {
    setLegacySlugAliases(new Map([[projectSlugKey(OLD), CURRENT]]));
    relocationGate.enter({ relocationId: 'r', slugs: [CURRENT], paths: ['/root/projects/upg-main'] });
    const res = await request(app()).post(`/api/projects/${OLD}/settings`).send({});
    expect(res.status).toBe(409);
  });

  it('leaves a current name, an unknown one and the routes that name no project as they are', async () => {
    setLegacySlugAliases(new Map([[projectSlugKey(OLD), CURRENT], [projectSlugKey('validate-path'), '-validate-path']]));
    expect((await request(app()).get(`/api/projects/${CURRENT}/prompt-history`)).body.slug).toBe(CURRENT);
    expect((await request(app()).get('/api/projects/other/prompt-history')).body.slug).toBe('other');
    expect((await request(app()).post('/api/projects/validate-path').send({})).body).toEqual({ route: 'validate-path' });
  });

  it('with no list read yet, scans once and then answers', async () => {
    let scans = 0;
    setLegacySlugScan(async () => {
      scans += 1;
      setLegacySlugAliases(new Map([[projectSlugKey(OLD), CURRENT]]));
    });
    const res = await request(app()).get(`/api/projects/${OLD}/prompt-history`);
    expect(res.body.slug).toBe(CURRENT);
    await request(app()).get(`/api/projects/${OLD}/prompt-history`);
    expect(scans).toBe(1);
  });
});
