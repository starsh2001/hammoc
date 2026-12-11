/**
 * StoryCatalogController Tests — migrated from the retired
 * queueTemplateController suite in Story 55.5 (extraction handler moved to
 * the bmad-status namespace; the template CRUD half retired with the queue).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

vi.mock('../../services/projectService.js', () => ({
  projectService: {
    resolveOriginalPath: vi.fn().mockResolvedValue('/mock/project/path'),
  },
}));

vi.mock('fs/promises', () => ({
  default: {
    readFile: vi.fn(),
    readdir: vi.fn(),
  },
}));

vi.mock('js-yaml', () => ({
  default: {
    load: vi.fn(),
  },
}));

import { getStoryCatalog } from '../storyCatalogController.js';
import fs from 'fs/promises';
import yaml from 'js-yaml';

function createMockReq(params: Record<string, string> = {}, body: Record<string, unknown> = {}): Request {
  return { params, body, t: (key: string) => key, language: 'en' } as unknown as Request;
}

function createMockRes(): Response & { _status: number; _json: unknown } {
  const res = {
    _status: 0,
    _json: null as unknown,
    status(code: number) { res._status = code; return res; },
    json(data: unknown) { res._json = data; return res; },
    send() { return res; },
  };
  return res as unknown as Response & { _status: number; _json: unknown };
}

describe('storyCatalogController.getStoryCatalog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // TC-QT-24 (migrated)
  it('GET /story-catalog returns 200 with extracted stories', async () => {
    const mockReadFile = vi.mocked(fs.readFile);
    const mockYamlLoad = vi.mocked(yaml.load);

    mockYamlLoad.mockReturnValue({
      prd: { prdSharded: true, prdShardedLocation: 'docs/prd', epicFilePattern: 'epic-{n}*.md' },
    });
    mockReadFile.mockResolvedValue('yaml content');

    const mockReaddir = vi.mocked(fs.readdir);
    mockReaddir.mockResolvedValue(['6-epic-details.md'] as unknown as ReturnType<typeof fs.readdir> extends Promise<infer U> ? U : never);
    // The second readFile call (for the epic file) returns story headers
    mockReadFile
      .mockResolvedValueOnce('yaml content') // config file
      .mockResolvedValueOnce('### Story 1.1: Auth Setup\n### Story 1.2: Login\n### Story 2.1: Dashboard\n'); // PRD content

    const req = createMockReq({ projectSlug: 'test-project' });
    const res = createMockRes();
    await getStoryCatalog(req, res as unknown as Response);

    expect(res._status).toBe(200);
    const json = res._json as { stories: unknown[] };
    expect(json.stories).toBeDefined();
  });

  // TC-QT-25a (migrated)
  it('GET /story-catalog returns 200 with empty array and error when PRD file not found', async () => {
    const mockReadFile = vi.mocked(fs.readFile);
    const mockYamlLoad = vi.mocked(yaml.load);

    mockYamlLoad.mockReturnValue({
      prd: { prdFile: 'docs/nonexistent.md' },
    });
    mockReadFile
      .mockResolvedValueOnce('yaml content') // config read succeeds
      .mockRejectedValueOnce(new Error('ENOENT')); // PRD read fails

    const req = createMockReq({ projectSlug: 'test-project' });
    const res = createMockRes();
    await getStoryCatalog(req, res as unknown as Response);

    expect(res._status).toBe(200);
    const json = res._json as { stories: unknown[]; error?: string };
    expect(json.stories).toEqual([]);
    expect(json.error).toBe('storyCatalog.error.prdNotFound');
  });

  // TC-QT-25b (migrated)
  it('GET /story-catalog returns 404 when bmad-config not found', async () => {
    const mockReadFile = vi.mocked(fs.readFile);
    mockReadFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

    const req = createMockReq({ projectSlug: 'test-project' });
    const res = createMockRes();
    await getStoryCatalog(req, res as unknown as Response);

    expect(res._status).toBe(404);
    expect(res._json).toEqual({
      error: { code: 'BMAD_CONFIG_NOT_FOUND', message: 'storyCatalog.error.bmadConfigNotFound' },
    });
  });

  // RU-15.1 verify11 new-A — an unparseable config is not a missing one.
  it('GET /story-catalog answers an unparseable core-config as unreadable, not not-found', async () => {
    vi.mocked(fs.readFile).mockResolvedValueOnce('prd:\n  prdSharded: [\n');
    vi.mocked(yaml.load).mockImplementationOnce(() => {
      throw new Error('unexpected end of the stream within a flow collection (3:1)\n\n 1 | prd:');
    });

    const req = createMockReq({ projectSlug: 'test-project' });
    const res = createMockRes();
    await getStoryCatalog(req, res as unknown as Response);

    expect(res._status).toBe(500);
    expect(res._json).toEqual({
      error: { code: 'CONFIG_UNREADABLE', message: 'storyCatalog.error.configUnreadable' },
    });
  });

  // RU-15.2 verify12 new-A — failures carry the shared `{ error: { code, message } }` body
  // the client's API layer reads; a bare string body was replaced by a generic status line.
  it('GET /story-catalog answers project lookup failures with the shared error body', async () => {
    const { projectService } = await import('../../services/projectService.js');
    const resolve = vi.mocked(projectService.resolveOriginalPath);

    resolve.mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'PROJECT_NOT_FOUND' }));
    const notFound = createMockRes();
    await getStoryCatalog(createMockReq({ projectSlug: 'gone' }), notFound as unknown as Response);
    expect(notFound._status).toBe(404);
    expect(notFound._json).toEqual({ error: { code: 'PROJECT_NOT_FOUND', message: 'project.error.notFound' } });

    resolve.mockRejectedValueOnce(new Error('EACCES'));
    const failed = createMockRes();
    await getStoryCatalog(createMockReq({ projectSlug: 'p' }), failed as unknown as Response);
    expect(failed._status).toBe(500);
    expect(failed._json).toEqual({
      error: { code: 'PROJECT_PATH_FAILED', message: 'storyCatalog.error.projectPathFailed' },
    });
  });
});
