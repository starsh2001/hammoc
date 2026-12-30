/**
 * Story BS-43: supertest coverage for
 * GET /api/projects/:projectSlug/grovespec/review-evidence/:nodeId.
 *
 * Only an unknown project is an HTTP error; every expected failure answers 200
 * with a `reason` so the evidence block renders it in place. The evidence
 * service is the real one over a temp folder — only project resolution and
 * methodology detection are stubbed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';

const stub = vi.hoisted(() => ({
  root: '' as string,
  methodology: 'grovespec' as string,
}));

vi.mock('../../services/projectService.js', () => ({
  projectService: {
    resolveOriginalPath: vi.fn(async (slug: string) => {
      if (slug === 'missing') throw Object.assign(new Error('nope'), { code: 'PROJECT_NOT_FOUND' });
      return stub.root;
    }),
    readProjectSettings: vi.fn(async () => ({})),
  },
}));

vi.mock('../../services/methodologyRegistry.js', () => ({
  resolveMethodology: vi.fn(async () => stub.methodology),
  // pathUtils reads the markers at load (reached through the GroveSpec upgrade offer, BS-52).
  getMethodologyMarkers: () => [],
}));

import methodologyStatusRoutes from '../methodologyStatus.js';

function app() {
  const a = express();
  a.use((req, _res, next) => {
    req.t = ((key: string) => key) as never;
    next();
  });
  a.use('/api/projects', methodologyStatusRoutes);
  return a;
}

beforeEach(async () => {
  stub.root = await fs.mkdtemp(path.join(os.tmpdir(), 'grovespec-evidence-route-'));
  stub.methodology = 'grovespec';
  await fs.mkdir(path.join(stub.root, '.grovespec'), { recursive: true });
  await fs.writeFile(path.join(stub.root, '.grovespec/config.yaml'), 'version: 1\n');
});

afterEach(async () => {
  await fs.rm(stub.root, { recursive: true, force: true });
});

describe('GET /api/projects/:slug/grovespec/review-evidence/:nodeId', () => {
  it('404s only for an unknown project', async () => {
    const res = await request(app()).get('/api/projects/missing/grovespec/review-evidence/TASK-1');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('PROJECT_NOT_FOUND');
  });

  it('answers a malformed node id with 200 + reason', async () => {
    const res = await request(app()).get('/api/projects/p/grovespec/review-evidence/not-a-task');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ nodeId: 'not-a-task', reason: 'invalid-node', test: null });
  });

  it('answers a missing record with 200 + reason', async () => {
    const res = await request(app()).get('/api/projects/p/grovespec/review-evidence/TASK-1');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ reason: 'no-record', test: null });
  });

  it('answers a non-GroveSpec project with 200 + reason', async () => {
    stub.methodology = 'bmad';
    const res = await request(app()).get('/api/projects/p/grovespec/review-evidence/TASK-1');
    expect(res.status).toBe(200);
    expect(res.body.reason).toBe('not-grovespec');
  });

  it('answers a record outside any repository with 200 + reason and the test record', async () => {
    await fs.mkdir(path.join(stub.root, '.grovespec/review'), { recursive: true });
    await fs.writeFile(
      path.join(stub.root, '.grovespec/review/TASK-1.review.yaml'),
      `status: passed\nreviewed_commit: ${'a'.repeat(40)}\nlast_test:\n  exit: 1\n`,
    );
    const res = await request(app()).get('/api/projects/p/grovespec/review-evidence/TASK-1');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ reason: 'not-repo', test: { lastTest: { exit: 1 } } });
  });
});
